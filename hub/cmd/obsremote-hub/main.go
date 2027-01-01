package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"go.uber.org/zap"

	"obsremote/hub/internal/admin"
	"obsremote/hub/internal/backup"
	"obsremote/hub/internal/blob"
	"obsremote/hub/internal/config"
	"obsremote/hub/internal/events"
	"obsremote/hub/internal/httpapi"
	"obsremote/hub/internal/realtime"
	"obsremote/hub/internal/store"
	appversion "obsremote/hub/internal/version"
)

var version = appversion.Version

func main() {
	if len(os.Args) > 1 && os.Args[1] == "admin" {
		admin.Version = version
		os.Exit(admin.Run(os.Args[2:], os.Stdout, os.Stderr))
	}

	cfgPath := flag.String("config", "", "config yaml path")
	flag.Parse()

	cfg, err := config.Load(*cfgPath)
	if err != nil {
		fmt.Fprintf(os.Stderr, "load config: %v\n", err)
		os.Exit(1)
	}
	adminToken := strings.TrimSpace(cfg.Admin.Token)
	if adminToken != "" && len(adminToken) < config.MinAdminTokenLength {
		fmt.Fprintf(os.Stderr, "admin.token 至少需要 %d 个字符（当前 %d）\n", config.MinAdminTokenLength, len(adminToken))
		os.Exit(1)
	}

	logger, err := zap.NewProduction()
	if err != nil {
		fmt.Fprintf(os.Stderr, "logger: %v\n", err)
		os.Exit(1)
	}
	defer func() { _ = logger.Sync() }()

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	// 管理会话保存在进程内并在内部重启时保留：执行恢复后管理页不需要重新登录。
	adminSessions := httpapi.NewAdminSessions(0, time.Now)

	for {
		restart := runHub(ctx, cfg, logger, adminToken, adminSessions)
		if !restart || ctx.Err() != nil {
			break
		}
		logger.Info("restarting hub")
	}
}

// runHub 运行一次 Hub 服务循环；返回 true 表示管理页登记了恢复请求，需在进程内重启并执行恢复。
func runHub(ctx context.Context, cfg *config.Config, logger *zap.Logger, adminToken string, adminSessions *httpapi.AdminSessions) bool {
	// 管理页登记的恢复请求：必须在打开数据库之前执行（会替换 db 与 blobs）。
	result, restoreErr := backup.ApplyPendingRestore(cfg.DataDir, time.Now())
	if restoreErr != nil {
		name := ""
		if result != nil {
			name = result.Backup
		}
		logger.Error("pending restore failed", zap.String("backup", name), zap.Error(restoreErr))
	} else if result != nil {
		logger.Info("pending restore applied", zap.String("backup", result.Backup))
	}

	// 启动后立即清理一次旧备份，避免 backups 目录无限增长（失败只记日志）。
	pruneBackups(cfg, logger)

	st, err := store.Open(filepath.Join(cfg.DataDir, "db", "obsremote.sqlite"))
	if err != nil {
		fmt.Fprintf(os.Stderr, "open store: %v\n", err)
		os.Exit(1)
	}
	defer func() { _ = st.Close() }()

	redeemPerMinute := cfg.Auth.RedeemPerMinute
	if redeemPerMinute <= 0 {
		redeemPerMinute = httpapi.DefaultRedeemPerMinute
	}
	blobs, err := blob.Open(filepath.Join(cfg.DataDir, "blobs"))
	if err != nil {
		fmt.Fprintf(os.Stderr, "open blob store: %v\n", err)
		os.Exit(1)
	}
	broker := events.NewBroker()
	defer broker.Close()
	realtimeBroker := realtime.NewBroker()
	defer realtimeBroker.Close()
	adminEvents := httpapi.NewAdminEventBus()
	defer adminEvents.Close()
	restartCh := make(chan struct{}, 1)
	router := httpapi.NewRouter(httpapi.Deps{
		Version:            version,
		Logger:             logger,
		Store:              st,
		Blob:               blobs,
		MaxBlobBytes:       cfg.Limits.MaxBlobBytes,
		Now:                time.Now,
		RedeemLimiter:      httpapi.NewLimiter(redeemPerMinute, time.Minute, time.Now),
		Broker:             broker,
		Realtime:           realtimeBroker,
		AdminToken:         adminToken,
		AdminEvents:        adminEvents,
		AdminSessions:      adminSessions,
		DataDir:            cfg.DataDir,
		PairingTTLSeconds:  cfg.Auth.PairingTTLSeconds,
		DeviceTokenTTLDays: cfg.Auth.DeviceTokenTTLDays,
		BackupKeepDays:     cfg.Retention.BackupKeepDays,
		BackupKeepMax:      cfg.Retention.BackupKeepMax,
		Retention: store.RetentionPolicy{
			WindowDays:          cfg.Retention.WindowDays,
			MaxRevisionsPerFile: cfg.Retention.MaxRevisionsPerFile,
			BlobGraceHours:      cfg.Retention.BlobGraceHours,
			DocGraceHours:       cfg.Retention.DocGraceHours,
		},
		EventsPolicy: store.EventsPolicy{
			RetentionDays:     cfg.Events.RetentionDays,
			MaxEventsPerVault: cfg.Events.MaxEventsPerVault,
		},
		RequestRestart: func() {
			select {
			case restartCh <- struct{}{}:
			default:
			}
		},
	})
	srv := &http.Server{
		Addr:              cfg.Listen,
		Handler:           router,
		ReadHeaderTimeout: 10 * time.Second,
	}

	// 每日自动 GC：清理过期历史修订、孤立 blob 元数据与过期事件。
	retention := store.RetentionPolicy{
		WindowDays:          cfg.Retention.WindowDays,
		MaxRevisionsPerFile: cfg.Retention.MaxRevisionsPerFile,
		BlobGraceHours:      cfg.Retention.BlobGraceHours,
		DocGraceHours:       cfg.Retention.DocGraceHours,
	}
	eventsPolicy := store.EventsPolicy{
		RetentionDays:     cfg.Events.RetentionDays,
		MaxEventsPerVault: cfg.Events.MaxEventsPerVault,
	}
	gcCtx, cancelGC := context.WithCancel(ctx)
	defer cancelGC()
	var gcWG sync.WaitGroup
	gcWG.Add(1)
	go func() {
		defer gcWG.Done()
		ticker := time.NewTicker(24 * time.Hour)
		defer ticker.Stop()
		for {
			select {
			case <-gcCtx.Done():
				return
			case <-ticker.C:
				counts, deleted, err := st.GC(time.Now().UnixMilli(), retention, eventsPolicy)
				if err != nil {
					logger.Error("daily gc failed", zap.Error(err))
					continue
				}
				failed := 0
				for _, b := range deleted {
					if err := blobs.Delete(b.VaultID, b.BlobID); err != nil {
						failed++
						logger.Error("daily gc delete blob file", zap.String("vault_id", b.VaultID), zap.String("blob_id", b.BlobID), zap.Error(err))
					}
				}
				logger.Info("daily gc done",
					zap.Int64("revisions", counts.Revisions),
					zap.Int64("revision_parents", counts.RevisionParents),
					zap.Int64("blobs", counts.Blobs),
					zap.Int64("events", counts.Events),
					zap.Int("blob_file_errors", failed))
				pruneBackups(cfg, logger)
			}
		}
	}()

	errc := make(chan error, 1)
	go func() {
		logger.Info("hub listening", zap.String("addr", cfg.Listen), zap.String("data_dir", cfg.DataDir),
			zap.Bool("admin_ui", adminToken != ""))
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errc <- err
		}
	}()

	restart := false
	select {
	case <-ctx.Done():
		logger.Info("shutting down")
	case <-restartCh:
		logger.Info("restarting for pending restore")
		restart = true
	case err := <-errc:
		logger.Fatal("server error", zap.Error(err))
	}

	// 先停后台 GC，再结束长连接（SSE/WS），最后关闭 HTTP 与数据库，保证重建时不残留访问。
	cancelGC()
	gcWG.Wait()
	adminEvents.Close()
	realtimeBroker.Close()
	broker.Close()
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := srv.Shutdown(shutdownCtx); err != nil {
		logger.Error("shutdown", zap.Error(err))
	}
	return restart
}

// pruneBackups 按 retention.backup_keep_days / backup_keep_max 清理 data/backups 下的旧备份；
// 清理失败不影响 Hub 启动与每日 GC 的其它部分。
func pruneBackups(cfg *config.Config, logger *zap.Logger) {
	res, err := backup.Prune(cfg.DataDir, cfg.Retention.BackupKeepDays, cfg.Retention.BackupKeepMax, time.Now(), backup.PruneOptions{})
	if err != nil {
		logger.Error("backup prune failed", zap.Error(err))
		return
	}
	if len(res.Removed) == 0 && res.Failed == 0 {
		return
	}
	logger.Info("backup prune done",
		zap.Int("removed", len(res.Removed)),
		zap.Int64("removed_bytes", res.RemovedBytes),
		zap.Int("kept", res.Kept),
		zap.Int("failed", res.Failed))
}
