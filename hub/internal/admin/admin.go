// Package admin 实现 obsremote-hub 的 admin 子命令（离线操作数据库）。
package admin

import (
	"database/sql"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"io"
	"path/filepath"
	"time"

	"github.com/google/uuid"

	"obsremote/hub/internal/auth"
	"obsremote/hub/internal/backup"
	"obsremote/hub/internal/blob"
	"obsremote/hub/internal/config"
	"obsremote/hub/internal/store"
	appversion "obsremote/hub/internal/version"
)

// Version 由 main 注入（当前二进制版本），写入备份 manifest。
var Version = appversion.Version

const usageText = `用法:
  obsremote-hub admin vault create   [-config path] [-name text] [-ttl seconds]
  obsremote-hub admin vault list     [-config path]
  obsremote-hub admin vault rename   [-config path] -vault <vault_id> -name <text>
  obsremote-hub admin vault delete   [-config path] -vault <vault_id> -yes
  obsremote-hub admin pairing create [-config path] -vault <vault_id> [-ttl seconds]
  obsremote-hub admin pairing list   [-config path] [-vault <vault_id>]
  obsremote-hub admin device list    [-config path] [-vault <vault_id>]
  obsremote-hub admin device revoke  [-config path] -device-id <device_id>
  obsremote-hub admin device renew   [-config path] -device-id <device_id>
  obsremote-hub admin device disable [-config path] -device-id <device_id>
  obsremote-hub admin device enable  [-config path] -device-id <device_id>
  obsremote-hub admin device delete  [-config path] -device-id <device_id>
  obsremote-hub admin device prune   [-config path]
  obsremote-hub admin gc             [-config path] [-window-days N] [-max-revisions-per-file N]
                                     [-events-retention-days N] [-max-events-per-vault N]
  obsremote-hub admin backup         [-config path] -out <file.tar.gz>
  obsremote-hub admin backup prune   [-config path] [-dry-run]
  obsremote-hub admin restore        [-config path] -from <file.tar.gz> -yes
  obsremote-hub admin blobs prune    [-config path] [-dry-run]
`

// Run 执行 admin 子命令并返回进程退出码。
func Run(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		fmt.Fprint(stderr, usageText)
		return 2
	}
	switch args[0] {
	case "vault":
		return runVault(args[1:], stdout, stderr)
	case "pairing":
		return runPairing(args[1:], stdout, stderr)
	case "device":
		return runDevice(args[1:], stdout, stderr)
	case "gc":
		return runGC(args[1:], stdout, stderr)
	case "backup":
		if len(args) > 1 && args[1] == "prune" {
			return runBackupPrune(args[2:], stdout, stderr)
		}
		return runBackup(args[1:], stdout, stderr)
	case "restore":
		return runRestore(args[1:], stdout, stderr)
	case "blobs":
		return runBlobs(args[1:], stdout, stderr)
	default:
		fmt.Fprint(stderr, usageText)
		return 2
	}
}

// runBackup 备份 data_dir 的数据库与 blobs 到单个 tar.gz。
func runBackup(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("backup", flag.ContinueOnError)
	fs.SetOutput(stderr)
	configPath := fs.String("config", "", "config yaml path")
	out := fs.String("out", "", "backup file path (tar.gz)")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if *out == "" {
		fmt.Fprintln(stderr, "backup: -out is required")
		return 2
	}
	cfg, err := config.Load(*configPath)
	if err != nil {
		fmt.Fprintf(stderr, "load config: %v\n", err)
		return 1
	}
	sum, err := backup.Create(cfg.DataDir, *out, time.Now(), Version)
	if err != nil {
		fmt.Fprintf(stderr, "backup: %v\n", err)
		return 1
	}
	fmt.Fprintf(stdout, "out=%s\nsize_bytes=%d\nfiles=%d\ndb_bytes=%d\nschema=%d\nblobs=%d\n",
		sum.OutPath, sum.SizeBytes, sum.Files, sum.DBBytes, sum.SchemaVer, sum.BlobFiles)
	return 0
}

// runBackupPrune 按保留策略清理 data/backups 下的旧备份（最新一份与待恢复备份始终保留）。
func runBackupPrune(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("backup prune", flag.ContinueOnError)
	fs.SetOutput(stderr)
	configPath := fs.String("config", "", "config yaml path")
	dryRun := fs.Bool("dry-run", false, "只列出将被删除的备份，不删除")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	cfg, err := config.Load(*configPath)
	if err != nil {
		fmt.Fprintf(stderr, "load config: %v\n", err)
		return 1
	}
	res, err := backup.Prune(cfg.DataDir, cfg.Retention.BackupKeepDays, cfg.Retention.BackupKeepMax, time.Now(), backup.PruneOptions{DryRun: *dryRun})
	if err != nil {
		fmt.Fprintf(stderr, "backup prune: %v\n", err)
		return 1
	}
	fmt.Fprintf(stdout, "removed=%d\nremoved_bytes=%d\nkept=%d\nfailed=%d\n",
		len(res.Removed), res.RemovedBytes, res.Kept, res.Failed)
	return 0
}

// runRestore 用备份包替换 data_dir 的数据库与 blobs（必须先停 Hub）。
func runRestore(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("restore", flag.ContinueOnError)
	fs.SetOutput(stderr)
	configPath := fs.String("config", "", "config yaml path")
	from := fs.String("from", "", "backup file path (tar.gz)")
	yes := fs.Bool("yes", false, "confirm replacing current data")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if *from == "" {
		fmt.Fprintln(stderr, "restore: -from is required")
		return 2
	}
	if !*yes {
		fmt.Fprintln(stderr, "restore: 拒绝执行：需要加 -yes 明确确认（会替换 data_dir 下的 db 与 blobs；旧目录改名为 *.pre-restore-<时间> 保留）")
		return 2
	}
	cfg, err := config.Load(*configPath)
	if err != nil {
		fmt.Fprintf(stderr, "load config: %v\n", err)
		return 1
	}
	sum, err := backup.Restore(cfg.DataDir, *from, time.Now())
	if err != nil {
		fmt.Fprintf(stderr, "restore: %v\n", err)
		return 1
	}
	previousDB := sum.PreviousDB
	if previousDB == "" {
		previousDB = "-"
	}
	previousBlobs := sum.PreviousBlobs
	if previousBlobs == "" {
		previousBlobs = "-"
	}
	fmt.Fprintf(stdout, "restored_files=%d\nschema=%d\nbytes=%d\nprevious_db=%s\nprevious_blobs=%s\n",
		sum.RestoredFiles, sum.SchemaVersion, sum.TotalBytes, previousDB, previousBlobs)
	return 0
}

// runGC 按保留策略清理过期修订、孤立 blob 元数据与过期事件。
// 各 -xxx 覆盖项为 0 时使用配置文件里的值；为负数时表示该项不限制。
func runGC(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("gc", flag.ContinueOnError)
	fs.SetOutput(stderr)
	configPath := fs.String("config", "", "config yaml path")
	windowDays := fs.Int("window-days", 0, "修订保留窗口天数（0=用配置，负数=不限制）")
	maxRevisions := fs.Int("max-revisions-per-file", 0, "每文件最多保留的历史修订数（0=用配置，负数=不限制）")
	eventsRetention := fs.Int("events-retention-days", 0, "事件保留天数（0=用配置，负数=不限制）")
	maxEvents := fs.Int("max-events-per-vault", 0, "每 vault 事件数上限（0=用配置，负数=不限制）")
	docGrace := fs.Int("doc-grace-hours", 0, "CRDT 文档层清理宽限期小时数（0=用配置，负数=不清理）")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	st, cfg, err := openStore(*configPath)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	defer func() { _ = st.Close() }()
	retention := store.RetentionPolicy{
		WindowDays:          cfg.Retention.WindowDays,
		MaxRevisionsPerFile: cfg.Retention.MaxRevisionsPerFile,
		BlobGraceHours:      cfg.Retention.BlobGraceHours,
		DocGraceHours:       cfg.Retention.DocGraceHours,
	}
	if *windowDays != 0 {
		retention.WindowDays = *windowDays
	}
	if *maxRevisions != 0 {
		retention.MaxRevisionsPerFile = *maxRevisions
	}
	if *docGrace != 0 {
		retention.DocGraceHours = *docGrace
	}
	events := store.EventsPolicy{
		RetentionDays:     cfg.Events.RetentionDays,
		MaxEventsPerVault: cfg.Events.MaxEventsPerVault,
	}
	if *eventsRetention != 0 {
		events.RetentionDays = *eventsRetention
	}
	if *maxEvents != 0 {
		events.MaxEventsPerVault = *maxEvents
	}
	counts, deleted, err := st.GC(time.Now().UnixMilli(), retention, events)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	bl, err := blob.Open(filepath.Join(cfg.DataDir, "blobs"))
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	removed, failed := 0, 0
	for _, b := range deleted {
		if err := bl.Delete(b.VaultID, b.BlobID); err != nil {
			failed++
			fmt.Fprintf(stderr, "delete blob file %s/%s: %v\n", b.VaultID, b.BlobID, err)
			continue
		}
		removed++
	}
	fmt.Fprintf(stdout, "revisions=%d revision_parents=%d revision_chunks=%d blobs=%d events=%d doc_updates=%d doc_snapshots=%d blob_files_deleted=%d blob_file_errors=%d\n",
		counts.Revisions, counts.RevisionParents, counts.RevisionChunks, counts.Blobs, counts.Events, counts.DocUpdates, counts.DocSnapshots, removed, failed)
	return 0
}

func openStore(configPath string) (*store.Store, *config.Config, error) {
	cfg, err := config.Load(configPath)
	if err != nil {
		return nil, nil, fmt.Errorf("load config: %w", err)
	}
	st, err := store.Open(filepath.Join(cfg.DataDir, "db", "obsremote.sqlite"))
	if err != nil {
		return nil, nil, err
	}
	return st, cfg, nil
}

func formatMillis(ms int64) string {
	return time.UnixMilli(ms).UTC().Format(time.RFC3339)
}

func formatNullMillis(v sql.NullInt64) string {
	if !v.Valid {
		return "-"
	}
	return formatMillis(v.Int64)
}

func issuePairingCode(st *store.Store, vaultID string, now time.Time, ttl time.Duration) (string, time.Time, error) {
	expiresAt := now.Add(ttl)
	for attempt := 0; attempt < 3; attempt++ {
		code, err := auth.GenerateCode()
		if err != nil {
			return "", time.Time{}, err
		}
		err = st.CreatePairingCode(auth.HashCode(code), code, vaultID, now.UnixMilli(), expiresAt.UnixMilli())
		if errors.Is(err, store.ErrCodeTaken) {
			continue
		}
		if err != nil {
			return "", time.Time{}, err
		}
		return code, expiresAt, nil
	}
	return "", time.Time{}, store.ErrCodeTaken
}

func runVault(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		fmt.Fprint(stderr, usageText)
		return 2
	}
	switch args[0] {
	case "create":
		return runVaultCreate(args[1:], stdout, stderr)
	case "list":
		return runVaultList(args[1:], stdout, stderr)
	case "rename":
		return runVaultRename(args[1:], stdout, stderr)
	case "delete":
		return runVaultDelete(args[1:], stdout, stderr)
	default:
		fmt.Fprint(stderr, usageText)
		return 2
	}
}

func runVaultCreate(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("vault create", flag.ContinueOnError)
	fs.SetOutput(stderr)
	configPath := fs.String("config", "", "config yaml path")
	ttlSec := fs.Int("ttl", 0, "pairing code ttl in seconds (0 = config default)")
	nameFlag := fs.String("name", "", "human readable vault name (optional, for admin UI only)")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	name, err := store.NormalizeVaultName(*nameFlag)
	if err != nil {
		fmt.Fprintf(stderr, "vault create: %v\n", err)
		return 2
	}
	st, cfg, err := openStore(*configPath)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	defer func() { _ = st.Close() }()
	ttl := *ttlSec
	if ttl <= 0 {
		ttl = cfg.Auth.PairingTTLSeconds
	}
	vaultID := uuid.NewString()
	now := time.Now()
	if err := st.CreateVault(vaultID, name, now.UnixMilli()); err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	code, expiresAt, err := issuePairingCode(st, vaultID, now, time.Duration(ttl)*time.Second)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	fmt.Fprintf(stdout, "vault_id=%s\nname=%s\npairing_code=%s\npairing_expires_at=%s\n",
		vaultID, name, code, expiresAt.UTC().Format(time.RFC3339))
	return 0
}

func runVaultList(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("vault list", flag.ContinueOnError)
	fs.SetOutput(stderr)
	configPath := fs.String("config", "", "config yaml path")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	st, _, err := openStore(*configPath)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	defer func() { _ = st.Close() }()
	items, err := st.ListVaults(time.Now().UnixMilli())
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	for _, it := range items {
		key := "no"
		if it.Vault.HasKey() {
			key = "yes"
		}
		fmt.Fprintf(stdout, "vault_id=%s name=%s created_at=%s key=%s devices=%d active_devices=%d pending_pairings=%d\n",
			it.Vault.VaultID, it.Vault.Name, formatMillis(it.Vault.CreatedAt), key, it.Devices, it.ActiveDevices, it.PendingPairings)
	}
	return 0
}

// runVaultRename 修改 vault 名称：名称只用于管理界面识别，不影响 vault_id 与同步协议。
func runVaultRename(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("vault rename", flag.ContinueOnError)
	fs.SetOutput(stderr)
	configPath := fs.String("config", "", "config yaml path")
	vaultID := fs.String("vault", "", "vault id")
	nameFlag := fs.String("name", "", "new human readable vault name")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if *vaultID == "" {
		fmt.Fprintln(stderr, "vault rename: -vault is required")
		return 2
	}
	name, err := store.NormalizeVaultName(*nameFlag)
	if err != nil {
		fmt.Fprintf(stderr, "vault rename: %v\n", err)
		return 2
	}
	st, _, err := openStore(*configPath)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	defer func() { _ = st.Close() }()
	if err := st.RenameVault(*vaultID, name); err != nil {
		if errors.Is(err, store.ErrNotFound) {
			fmt.Fprintln(stderr, "vault rename: vault not found")
			return 1
		}
		fmt.Fprintln(stderr, err)
		return 1
	}
	fmt.Fprintf(stdout, "vault_id=%s\nname=%s\n", *vaultID, name)
	return 0
}

func runVaultDelete(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("vault delete", flag.ContinueOnError)
	fs.SetOutput(stderr)
	configPath := fs.String("config", "", "config yaml path")
	vaultID := fs.String("vault", "", "vault id")
	yes := fs.Bool("yes", false, "confirm deletion")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if *vaultID == "" {
		fmt.Fprintln(stderr, "vault delete: -vault is required")
		return 2
	}
	if !*yes {
		fmt.Fprintln(stderr, "vault delete: 拒绝执行：需要加 -yes 明确确认（会删除该 vault 的密钥包裹、设备、配对码、文件/修订/事件记录）")
		return 2
	}
	st, cfg, err := openStore(*configPath)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	defer func() { _ = st.Close() }()
	counts, err := st.DeleteVault(*vaultID)
	if errors.Is(err, store.ErrNotFound) {
		fmt.Fprintf(stderr, "vault not found: %s\n", *vaultID)
		return 1
	}
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	bl, err := blob.Open(filepath.Join(cfg.DataDir, "blobs"))
	if err == nil {
		err = bl.RemoveVault(*vaultID)
	}
	if err != nil {
		fmt.Fprintf(stderr, "数据库记录已删除，但删除密文目录失败：%v；请手动删除 data/blobs/%s\n", err, *vaultID)
		return 1
	}
	fmt.Fprintf(stdout, "deleted=1 devices=%d pairing_codes=%d files=%d revisions=%d revision_parents=%d revision_chunks=%d doc_updates=%d doc_snapshots=%d blobs=%d events=%d\n",
		counts.Devices, counts.PairingCodes, counts.Files, counts.Revisions, counts.RevisionParents, counts.RevisionChunks, counts.DocUpdates, counts.DocSnapshots, counts.Blobs, counts.Events)
	return 0
}

func runPairing(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		fmt.Fprint(stderr, usageText)
		return 2
	}
	switch args[0] {
	case "create":
		return runPairingCreate(args[1:], stdout, stderr)
	case "list":
		return runPairingList(args[1:], stdout, stderr)
	default:
		fmt.Fprint(stderr, usageText)
		return 2
	}
}

func runPairingCreate(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("pairing create", flag.ContinueOnError)
	fs.SetOutput(stderr)
	configPath := fs.String("config", "", "config yaml path")
	vaultID := fs.String("vault", "", "vault id")
	ttlSec := fs.Int("ttl", 0, "pairing code ttl in seconds (0 = config default)")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if *vaultID == "" {
		fmt.Fprintln(stderr, "pairing create: -vault is required")
		return 2
	}
	st, cfg, err := openStore(*configPath)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	defer func() { _ = st.Close() }()
	if _, err := st.GetVault(*vaultID); err != nil {
		if errors.Is(err, store.ErrNotFound) {
			fmt.Fprintf(stderr, "vault not found: %s\n", *vaultID)
		} else {
			fmt.Fprintln(stderr, err)
		}
		return 1
	}
	ttl := *ttlSec
	if ttl <= 0 {
		ttl = cfg.Auth.PairingTTLSeconds
	}
	code, expiresAt, err := issuePairingCode(st, *vaultID, time.Now(), time.Duration(ttl)*time.Second)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	fmt.Fprintf(stdout, "pairing_code=%s\npairing_expires_at=%s\n",
		code, expiresAt.UTC().Format(time.RFC3339))
	return 0
}

func runPairingList(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("pairing list", flag.ContinueOnError)
	fs.SetOutput(stderr)
	configPath := fs.String("config", "", "config yaml path")
	vaultID := fs.String("vault", "", "filter by vault id (empty = all)")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	st, _, err := openStore(*configPath)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	defer func() { _ = st.Close() }()
	items, err := st.ListPairingCodes(*vaultID)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	now := time.Now().UnixMilli()
	for _, it := range items {
		id := hex.EncodeToString(it.CodeHash)
		if len(id) > 12 {
			id = id[:12]
		}
		status := "active"
		if it.UsedAt.Valid {
			status = "used"
		} else if it.ExpiresAt <= now {
			status = "expired"
		}
		fmt.Fprintf(stdout, "id=%s vault_id=%s created_at=%s expires_at=%s used_at=%s status=%s\n",
			id, it.VaultID, formatMillis(it.CreatedAt), formatMillis(it.ExpiresAt), formatNullMillis(it.UsedAt), status)
	}
	return 0
}

func runDevice(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		fmt.Fprint(stderr, usageText)
		return 2
	}
	switch args[0] {
	case "revoke":
		return runDeviceRevoke(args[1:], stdout, stderr)
	case "list":
		return runDeviceList(args[1:], stdout, stderr)
	case "renew":
		return runDeviceRenew(args[1:], stdout, stderr)
	case "disable":
		return runDeviceDisable(args[1:], stdout, stderr)
	case "enable":
		return runDeviceEnable(args[1:], stdout, stderr)
	case "delete":
		return runDeviceDelete(args[1:], stdout, stderr)
	case "prune":
		return runDevicePrune(args[1:], stdout, stderr)
	default:
		fmt.Fprint(stderr, usageText)
		return 2
	}
}

func runDeviceRevoke(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("device revoke", flag.ContinueOnError)
	fs.SetOutput(stderr)
	configPath := fs.String("config", "", "config yaml path")
	deviceID := fs.String("device-id", "", "device id")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if *deviceID == "" {
		fmt.Fprintln(stderr, "device revoke: -device-id is required")
		return 2
	}
	st, _, err := openStore(*configPath)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	defer func() { _ = st.Close() }()
	n, err := st.RevokeDevice(*deviceID, time.Now().UnixMilli())
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	if n == 0 {
		fmt.Fprintf(stderr, "device not found or already revoked: %s\n", *deviceID)
		return 1
	}
	fmt.Fprintf(stdout, "revoked=%d\n", n)
	return 0
}

func runDeviceList(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("device list", flag.ContinueOnError)
	fs.SetOutput(stderr)
	configPath := fs.String("config", "", "config yaml path")
	vaultID := fs.String("vault", "", "filter by vault id (empty = all)")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	st, cfg, err := openStore(*configPath)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	defer func() { _ = st.Close() }()
	items, err := st.ListDevices(*vaultID)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	for _, it := range items {
		status := "active"
		if it.RevokedAt.Valid {
			status = "revoked"
		} else if cfg.Auth.DeviceTokenTTLDays > 0 && it.ExpiresAt.Valid && it.ExpiresAt.Int64 <= time.Now().UnixMilli() {
			status = "expired"
		} else if it.DisabledAt.Valid {
			status = "disabled"
		}
		fmt.Fprintf(stdout, "device_id=%s vault_id=%s created_at=%s last_seen_at=%s expires_at=%s revoked_at=%s disabled_at=%s status=%s\n",
			it.DeviceID, it.VaultID, formatMillis(it.CreatedAt), formatNullMillis(it.LastSeenAt),
			formatNullMillis(it.ExpiresAt), formatNullMillis(it.RevokedAt), formatNullMillis(it.DisabledAt), status)
	}
	return 0
}

// runDeviceDisable 禁用设备（可逆）；已吊销或已禁用的设备不重复处理。
func runDeviceDisable(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("device disable", flag.ContinueOnError)
	fs.SetOutput(stderr)
	configPath := fs.String("config", "", "config yaml path")
	deviceID := fs.String("device-id", "", "device id")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if *deviceID == "" {
		fmt.Fprintln(stderr, "device disable: -device-id is required")
		return 2
	}
	st, _, err := openStore(*configPath)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	defer func() { _ = st.Close() }()
	n, err := st.DisableDevice(*deviceID, time.Now().UnixMilli())
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	if n == 0 {
		fmt.Fprintf(stderr, "device not found or already disabled: %s\n", *deviceID)
		return 1
	}
	fmt.Fprintf(stdout, "disabled=%d\n", n)
	return 0
}

// runDeviceEnable 解除禁用。
func runDeviceEnable(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("device enable", flag.ContinueOnError)
	fs.SetOutput(stderr)
	configPath := fs.String("config", "", "config yaml path")
	deviceID := fs.String("device-id", "", "device id")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if *deviceID == "" {
		fmt.Fprintln(stderr, "device enable: -device-id is required")
		return 2
	}
	st, _, err := openStore(*configPath)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	defer func() { _ = st.Close() }()
	n, err := st.EnableDevice(*deviceID)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	if n == 0 {
		fmt.Fprintf(stderr, "device not found or not disabled: %s\n", *deviceID)
		return 1
	}
	fmt.Fprintf(stdout, "enabled=%d\n", n)
	return 0
}

// runDeviceDelete 永久删除设备记录及其同步状态行。
func runDeviceDelete(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("device delete", flag.ContinueOnError)
	fs.SetOutput(stderr)
	configPath := fs.String("config", "", "config yaml path")
	deviceID := fs.String("device-id", "", "device id")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if *deviceID == "" {
		fmt.Fprintln(stderr, "device delete: -device-id is required")
		return 2
	}
	st, _, err := openStore(*configPath)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	defer func() { _ = st.Close() }()
	n, err := st.DeleteDevice(*deviceID)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	if n == 0 {
		fmt.Fprintf(stderr, "device not found: %s\n", *deviceID)
		return 1
	}
	fmt.Fprintf(stdout, "deleted=%d\n", n)
	return 0
}

// runDevicePrune 删除全部已吊销与已过期的设备。
func runDevicePrune(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("device prune", flag.ContinueOnError)
	fs.SetOutput(stderr)
	configPath := fs.String("config", "", "config yaml path")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	st, cfg, err := openStore(*configPath)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	defer func() { _ = st.Close() }()
	deleted, err := st.DeleteInvalidDevices(time.Now().UnixMilli(), cfg.Auth.DeviceTokenTTLDays)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	fmt.Fprintf(stdout, "deleted=%d\n", len(deleted))
	return 0
}

func runDeviceRenew(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("device renew", flag.ContinueOnError)
	fs.SetOutput(stderr)
	configPath := fs.String("config", "", "config yaml path")
	deviceID := fs.String("device-id", "", "device id")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if *deviceID == "" {
		fmt.Fprintln(stderr, "device renew: -device-id is required")
		return 2
	}
	st, cfg, err := openStore(*configPath)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	defer func() { _ = st.Close() }()
	var expiresAt sql.NullInt64
	if cfg.Auth.DeviceTokenTTLDays > 0 {
		expiresAt = sql.NullInt64{
			Int64: time.Now().UnixMilli() + int64(cfg.Auth.DeviceTokenTTLDays)*24*60*60*1000,
			Valid: true,
		}
	}
	n, err := st.SetDeviceExpiry(*deviceID, expiresAt)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	if n == 0 {
		fmt.Fprintf(stderr, "device not found or revoked: %s\n", *deviceID)
		return 1
	}
	fmt.Fprintf(stdout, "renewed=%d\nexpires_at=%s\n", n, formatNullMillis(expiresAt))
	return 0
}
