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
	"syscall"
	"time"

	"go.uber.org/zap"

	"obsremote/hub/internal/admin"
	"obsremote/hub/internal/config"
	"obsremote/hub/internal/httpapi"
	"obsremote/hub/internal/store"
)

var version = "0.0.1-dev"

func main() {
	if len(os.Args) > 1 && os.Args[1] == "admin" {
		os.Exit(admin.Run(os.Args[2:], os.Stdout, os.Stderr))
	}

	cfgPath := flag.String("config", "", "config yaml path")
	flag.Parse()

	cfg, err := config.Load(*cfgPath)
	if err != nil {
		fmt.Fprintf(os.Stderr, "load config: %v\n", err)
		os.Exit(1)
	}

	logger, err := zap.NewProduction()
	if err != nil {
		fmt.Fprintf(os.Stderr, "logger: %v\n", err)
		os.Exit(1)
	}
	defer func() { _ = logger.Sync() }()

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
	router := httpapi.NewRouter(httpapi.Deps{
		Version:       version,
		Logger:        logger,
		Store:         st,
		Now:           time.Now,
		RedeemLimiter: httpapi.NewLimiter(redeemPerMinute, time.Minute, time.Now),
	})
	srv := &http.Server{
		Addr:              cfg.Listen,
		Handler:           router,
		ReadHeaderTimeout: 10 * time.Second,
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	// 每日自动 GC：清理过期历史修订、孤立 blob 元数据与过期事件。
	retention := store.RetentionPolicy{
		WindowDays:          cfg.Retention.WindowDays,
		MaxRevisionsPerFile: cfg.Retention.MaxRevisionsPerFile,
	}
	events := store.EventsPolicy{
		RetentionDays:     cfg.Events.RetentionDays,
		MaxEventsPerVault: cfg.Events.MaxEventsPerVault,
	}
	go func() {
		ticker := time.NewTicker(24 * time.Hour)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				counts, err := st.GC(time.Now().UnixMilli(), retention, events)
				if err != nil {
					logger.Error("daily gc failed", zap.Error(err))
					continue
				}
				logger.Info("daily gc done",
					zap.Int64("revisions", counts.Revisions),
					zap.Int64("revision_parents", counts.RevisionParents),
					zap.Int64("blobs", counts.Blobs),
					zap.Int64("events", counts.Events))
			}
		}
	}()

	errc := make(chan error, 1)
	go func() {
		logger.Info("hub listening", zap.String("addr", cfg.Listen), zap.String("data_dir", cfg.DataDir))
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errc <- err
		}
	}()

	select {
	case <-ctx.Done():
		logger.Info("shutting down")
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := srv.Shutdown(shutdownCtx); err != nil {
			logger.Error("shutdown", zap.Error(err))
		}
	case err := <-errc:
		logger.Fatal("server error", zap.Error(err))
	}
}
