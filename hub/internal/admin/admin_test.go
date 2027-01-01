package admin

import (
	"bytes"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"obsremote/hub/internal/auth"
	"obsremote/hub/internal/blob"
	"obsremote/hub/internal/store"
)

func writeConfig(t *testing.T) (cfgPath, dataDir string) {
	t.Helper()
	dir := t.TempDir()
	dataDir = filepath.Join(dir, "data")
	cfgPath = filepath.Join(dir, "config.yaml")
	content := fmt.Sprintf("data_dir: %s\nlisten: 127.0.0.1:0\nauth:\n  pairing_ttl_seconds: 600\n", strings.ReplaceAll(dataDir, `\`, `/`))
	if err := os.WriteFile(cfgPath, []byte(content), 0o600); err != nil {
		t.Fatalf("write config: %v", err)
	}
	return cfgPath, dataDir
}

func parseKV(t *testing.T, out string) map[string]string {
	t.Helper()
	m := make(map[string]string)
	for _, line := range strings.Split(strings.TrimSpace(out), "\n") {
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			t.Fatalf("unexpected output line %q", line)
		}
		m[k] = v
	}
	return m
}

func openAdminStore(t *testing.T, dataDir string) *store.Store {
	t.Helper()
	st, err := store.Open(filepath.Join(dataDir, "db", "obsremote.sqlite"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return st
}

func TestRunVaultCreate(t *testing.T) {
	cfgPath, dataDir := writeConfig(t)
	var out, errBuf bytes.Buffer
	code := Run([]string{"vault", "create", "-config", cfgPath, "-ttl", "120", "-name", " Aio 笔记库 "}, &out, &errBuf)
	if code != 0 {
		t.Fatalf("exit = %d stderr = %s", code, errBuf.String())
	}
	kv := parseKV(t, out.String())
	if len(kv["vault_id"]) < 32 {
		t.Fatalf("vault_id = %q", kv["vault_id"])
	}
	if kv["name"] != "Aio 笔记库" {
		t.Fatalf("name = %q, want trimmed 名称", kv["name"])
	}
	if len(kv["pairing_code"]) != 11 || kv["pairing_code"][5] != '-' {
		t.Fatalf("pairing_code = %q", kv["pairing_code"])
	}
	exp, err := time.Parse(time.RFC3339, kv["pairing_expires_at"])
	if err != nil {
		t.Fatalf("expires_at = %q: %v", kv["pairing_expires_at"], err)
	}
	if d := time.Until(exp); d < 60*time.Second || d > 130*time.Second {
		t.Fatalf("ttl = %v", d)
	}

	st := openAdminStore(t, dataDir)
	vault, err := st.GetVault(kv["vault_id"])
	if err != nil {
		t.Fatalf("vault not in store: %v", err)
	}
	if vault.Name != "Aio 笔记库" {
		t.Fatalf("stored vault name = %q", vault.Name)
	}
	vaultID, err := st.ConsumePairingCode(auth.HashCode(kv["pairing_code"]), time.Now().UnixMilli())
	if err != nil || vaultID != kv["vault_id"] {
		t.Fatalf("consume = (%q, %v)", vaultID, err)
	}

	// 再发一个配对码
	out.Reset()
	errBuf.Reset()
	if code := Run([]string{"pairing", "create", "-config", cfgPath, "-vault", kv["vault_id"]}, &out, &errBuf); code != 0 {
		t.Fatalf("pairing create exit = %d stderr = %s", code, errBuf.String())
	}
	kv2 := parseKV(t, out.String())
	vaultID, err = st.ConsumePairingCode(auth.HashCode(kv2["pairing_code"]), time.Now().UnixMilli())
	if err != nil || vaultID != kv["vault_id"] {
		t.Fatalf("consume second = (%q, %v)", vaultID, err)
	}
}

func TestRunPairingCreateUnknownVault(t *testing.T) {
	cfgPath, _ := writeConfig(t)
	var out, errBuf bytes.Buffer
	if code := Run([]string{"pairing", "create", "-config", cfgPath, "-vault", "nope"}, &out, &errBuf); code != 1 {
		t.Fatalf("exit = %d", code)
	}
	if !strings.Contains(errBuf.String(), "vault not found") {
		t.Fatalf("stderr = %q", errBuf.String())
	}
}

func TestRunVaultRename(t *testing.T) {
	cfgPath, dataDir := writeConfig(t)
	var out, errBuf bytes.Buffer
	if code := Run([]string{"vault", "create", "-config", cfgPath}, &out, &errBuf); code != 0 {
		t.Fatalf("create exit = %d stderr = %s", code, errBuf.String())
	}
	vaultID := parseKV(t, out.String())["vault_id"]

	out.Reset()
	errBuf.Reset()
	if code := Run([]string{"vault", "rename", "-config", cfgPath, "-vault", vaultID, "-name", "Obsidian 主库"}, &out, &errBuf); code != 0 {
		t.Fatalf("rename exit = %d stderr = %s", code, errBuf.String())
	}
	kv := parseKV(t, out.String())
	if kv["vault_id"] != vaultID || kv["name"] != "Obsidian 主库" {
		t.Fatalf("rename stdout = %+v", kv)
	}
	st := openAdminStore(t, dataDir)
	vault, err := st.GetVault(vaultID)
	if err != nil || vault.Name != "Obsidian 主库" {
		t.Fatalf("stored vault = (%+v, %v)", vault, err)
	}

	// vault 列表应带出名称。
	out.Reset()
	errBuf.Reset()
	if code := Run([]string{"vault", "list", "-config", cfgPath}, &out, &errBuf); code != 0 {
		t.Fatalf("list exit = %d stderr = %s", code, errBuf.String())
	}
	if !strings.Contains(out.String(), "name=Obsidian 主库 ") {
		t.Fatalf("list stdout = %q", out.String())
	}

	// 缺少 -vault → 2；不存在 → 1；非法名称（过长）→ 2。
	out.Reset()
	errBuf.Reset()
	if code := Run([]string{"vault", "rename", "-config", cfgPath, "-name", "x"}, &out, &errBuf); code != 2 {
		t.Fatalf("rename without vault exit = %d", code)
	}
	out.Reset()
	errBuf.Reset()
	if code := Run([]string{"vault", "rename", "-config", cfgPath, "-vault", "missing", "-name", "x"}, &out, &errBuf); code != 1 {
		t.Fatalf("rename missing exit = %d", code)
	}
	if !strings.Contains(errBuf.String(), "vault not found") {
		t.Fatalf("rename missing stderr = %q", errBuf.String())
	}
	out.Reset()
	errBuf.Reset()
	if code := Run([]string{"vault", "rename", "-config", cfgPath, "-vault", vaultID, "-name", strings.Repeat("库", 65)}, &out, &errBuf); code != 2 {
		t.Fatalf("rename long name exit = %d stderr = %s", code, errBuf.String())
	}
}

func TestRunDeviceRevoke(t *testing.T) {
	cfgPath, dataDir := writeConfig(t)
	st := openAdminStore(t, dataDir)
	token, tokenHash, err := auth.GenerateDeviceToken()
	if err != nil {
		t.Fatalf("token: %v", err)
	}
	_ = token
	if err := st.CreateDevice("dev-1", "vault-1", tokenHash, time.Now().UnixMilli(), sql.NullInt64{}); err != nil {
		t.Fatalf("create device: %v", err)
	}

	var out, errBuf bytes.Buffer
	if code := Run([]string{"device", "revoke", "-config", cfgPath, "-device-id", "dev-1"}, &out, &errBuf); code != 0 {
		t.Fatalf("exit = %d stderr = %s", code, errBuf.String())
	}
	if !strings.Contains(out.String(), "revoked=1") {
		t.Fatalf("stdout = %q", out.String())
	}
	out.Reset()
	errBuf.Reset()
	if code := Run([]string{"device", "revoke", "-config", cfgPath, "-device-id", "dev-1"}, &out, &errBuf); code != 1 {
		t.Fatalf("second revoke exit = %d", code)
	}
	if !strings.Contains(errBuf.String(), "device not found") {
		t.Fatalf("stderr = %q", errBuf.String())
	}
}

func TestRunGcAndUsage(t *testing.T) {
	cfgPath, _ := writeConfig(t)
	var out, errBuf bytes.Buffer
	if code := Run([]string{"gc", "-config", cfgPath}, &out, &errBuf); code != 0 {
		t.Fatalf("gc exit = %d stderr = %s", code, errBuf.String())
	}
	if out.String() != "revisions=0 revision_parents=0 revision_chunks=0 blobs=0 events=0 doc_updates=0 doc_snapshots=0 blob_files_deleted=0 blob_file_errors=0\n" {
		t.Fatalf("gc stdout = %q", out.String())
	}

	// 覆盖参数能正常解析
	out.Reset()
	errBuf.Reset()
	if code := Run([]string{"gc", "-config", cfgPath,
		"-window-days", "7", "-max-revisions-per-file", "-1",
		"-events-retention-days", "0", "-max-events-per-vault", "100"}, &out, &errBuf); code != 0 {
		t.Fatalf("gc with flags exit = %d stderr = %s", code, errBuf.String())
	}
	if out.String() != "revisions=0 revision_parents=0 revision_chunks=0 blobs=0 events=0 doc_updates=0 doc_snapshots=0 blob_files_deleted=0 blob_file_errors=0\n" {
		t.Fatalf("gc with flags stdout = %q", out.String())
	}

	errBuf.Reset()
	if code := Run([]string{"gc", "-nope"}, &out, &errBuf); code != 2 {
		t.Fatalf("gc bad flag exit = %d", code)
	}
	errBuf.Reset()
	out.Reset()
	if code := Run(nil, &out, &errBuf); code != 2 {
		t.Fatalf("no args exit = %d", code)
	}
	if !strings.Contains(errBuf.String(), "用法") {
		t.Fatalf("usage stderr = %q", errBuf.String())
	}
}

func TestRunVaultListAndDelete(t *testing.T) {
	cfgPath, dataDir := writeConfig(t)
	var out, errBuf bytes.Buffer
	if code := Run([]string{"vault", "create", "-config", cfgPath}, &out, &errBuf); code != 0 {
		t.Fatalf("create exit = %d stderr = %s", code, errBuf.String())
	}
	kv := parseKV(t, out.String())
	vaultID := kv["vault_id"]

	out.Reset()
	errBuf.Reset()
	if code := Run([]string{"vault", "list", "-config", cfgPath}, &out, &errBuf); code != 0 {
		t.Fatalf("list exit = %d stderr = %s", code, errBuf.String())
	}
	if !strings.Contains(out.String(), "vault_id="+vaultID) ||
		!strings.Contains(out.String(), "key=no devices=0 active_devices=0 pending_pairings=1") {
		t.Fatalf("list stdout = %q", out.String())
	}

	// 没有 -yes 必须拒绝
	out.Reset()
	errBuf.Reset()
	if code := Run([]string{"vault", "delete", "-config", cfgPath, "-vault", vaultID}, &out, &errBuf); code != 2 {
		t.Fatalf("delete without -yes exit = %d", code)
	}
	if !strings.Contains(errBuf.String(), "-yes") {
		t.Fatalf("delete without -yes stderr = %q", errBuf.String())
	}
	out.Reset()
	errBuf.Reset()
	if code := Run([]string{"vault", "delete", "-config", cfgPath, "-vault", "missing", "-yes"}, &out, &errBuf); code != 1 {
		t.Fatalf("delete missing exit = %d", code)
	}
	if !strings.Contains(errBuf.String(), "vault not found") {
		t.Fatalf("delete missing stderr = %q", errBuf.String())
	}

	// 消费配对码并建设备后重新 list
	st := openAdminStore(t, dataDir)
	now := time.Now().UnixMilli()
	if _, err := st.ConsumePairingCode(auth.HashCode(kv["pairing_code"]), now); err != nil {
		t.Fatalf("consume: %v", err)
	}
	if err := st.CreateDevice("dev-1", vaultID, []byte("token-hash"), now, sql.NullInt64{}); err != nil {
		t.Fatalf("create device: %v", err)
	}
	out.Reset()
	if code := Run([]string{"vault", "list", "-config", cfgPath}, &out, &errBuf); code != 0 {
		t.Fatalf("list exit = %d stderr = %s", code, errBuf.String())
	}
	if !strings.Contains(out.String(), "key=no devices=1 active_devices=1 pending_pairings=0") {
		t.Fatalf("list stdout = %q", out.String())
	}

	// 放一个密文块，验证 vault delete 会把它所在的密文目录一起删掉
	bl, err := blob.Open(filepath.Join(dataDir, "blobs"))
	if err != nil {
		t.Fatalf("open blob store: %v", err)
	}
	blobID := strings.Repeat("a", 32)
	if _, err := bl.Put(vaultID, blobID, []byte("cipher")); err != nil {
		t.Fatalf("put blob: %v", err)
	}

	out.Reset()
	errBuf.Reset()
	if code := Run([]string{"vault", "delete", "-config", cfgPath, "-vault", vaultID, "-yes"}, &out, &errBuf); code != 0 {
		t.Fatalf("delete exit = %d stderr = %s", code, errBuf.String())
	}
	if !strings.Contains(out.String(), "deleted=1 devices=1 pairing_codes=1") {
		t.Fatalf("delete stdout = %q", out.String())
	}
	if _, err := st.GetVault(vaultID); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("vault still exists: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dataDir, "blobs", vaultID)); !os.IsNotExist(err) {
		t.Fatalf("vault blob dir still exists: %v", err)
	}
}

func TestRunGcDeletesOrphanBlobFiles(t *testing.T) {
	cfgPath, dataDir := writeConfig(t)
	var out, errBuf bytes.Buffer
	if code := Run([]string{"vault", "create", "-config", cfgPath}, &out, &errBuf); code != 0 {
		t.Fatalf("create exit = %d stderr = %s", code, errBuf.String())
	}
	vaultID := parseKV(t, out.String())["vault_id"]
	st := openAdminStore(t, dataDir)
	blobID := strings.Repeat("b", 32)
	// created_at 设在保护期（默认 24h）之前，GC 才会回收
	if err := st.UpsertBlob(vaultID, blobID, 6, time.Now().Add(-48*time.Hour).UnixMilli()); err != nil {
		t.Fatalf("upsert blob: %v", err)
	}
	bl, err := blob.Open(filepath.Join(dataDir, "blobs"))
	if err != nil {
		t.Fatalf("open blob store: %v", err)
	}
	if _, err := bl.Put(vaultID, blobID, []byte("cipher")); err != nil {
		t.Fatalf("put blob: %v", err)
	}

	out.Reset()
	errBuf.Reset()
	if code := Run([]string{"gc", "-config", cfgPath}, &out, &errBuf); code != 0 {
		t.Fatalf("gc exit = %d stderr = %s", code, errBuf.String())
	}
	if !strings.Contains(out.String(), "blobs=1") || !strings.Contains(out.String(), "blob_files_deleted=1") {
		t.Fatalf("gc stdout = %q", out.String())
	}
	if _, err := bl.Stat(vaultID, blobID); !errors.Is(err, blob.ErrNotFound) {
		t.Fatalf("orphan blob file should be deleted: %v", err)
	}
}

func TestRunPairingListStatuses(t *testing.T) {
	cfgPath, dataDir := writeConfig(t)
	var out, errBuf bytes.Buffer
	if code := Run([]string{"vault", "create", "-config", cfgPath}, &out, &errBuf); code != 0 {
		t.Fatalf("create exit = %d stderr = %s", code, errBuf.String())
	}
	kv := parseKV(t, out.String())
	vaultID := kv["vault_id"]

	out.Reset()
	errBuf.Reset()
	if code := Run([]string{"pairing", "list", "-config", cfgPath, "-vault", vaultID}, &out, &errBuf); code != 0 {
		t.Fatalf("list exit = %d stderr = %s", code, errBuf.String())
	}
	if !strings.Contains(out.String(), "vault_id="+vaultID) || !strings.Contains(out.String(), "status=active") ||
		!strings.Contains(out.String(), "used_at=-") {
		t.Fatalf("active list stdout = %q", out.String())
	}

	st := openAdminStore(t, dataDir)
	now := time.Now().UnixMilli()
	if _, err := st.ConsumePairingCode(auth.HashCode(kv["pairing_code"]), now); err != nil {
		t.Fatalf("consume: %v", err)
	}
	if err := st.CreatePairingCode(auth.HashCode("EXPIRED-CODE"), "EXPIRED-CODE", vaultID, now-2000, now-1000); err != nil {
		t.Fatalf("create expired: %v", err)
	}
	out.Reset()
	if code := Run([]string{"pairing", "list", "-config", cfgPath, "-vault", vaultID}, &out, &errBuf); code != 0 {
		t.Fatalf("list exit = %d stderr = %s", code, errBuf.String())
	}
	text := out.String()
	if !strings.Contains(text, "status=used") || !strings.Contains(text, "status=expired") {
		t.Fatalf("list stdout = %q", text)
	}
	// 不存在的 vault 过滤应为空
	out.Reset()
	if code := Run([]string{"pairing", "list", "-config", cfgPath, "-vault", "nope"}, &out, &errBuf); code != 0 {
		t.Fatalf("list nope exit = %d stderr = %s", code, errBuf.String())
	}
	if strings.TrimSpace(out.String()) != "" {
		t.Fatalf("list nope stdout = %q", out.String())
	}
}

func TestRunDeviceList(t *testing.T) {
	cfgPath, dataDir := writeConfig(t)
	st := openAdminStore(t, dataDir)
	now := time.Now().UnixMilli()
	if err := st.CreateDevice("dev-x", "vault-1", []byte("th-x"), now, sql.NullInt64{}); err != nil {
		t.Fatalf("create device: %v", err)
	}
	var out, errBuf bytes.Buffer
	if code := Run([]string{"device", "list", "-config", cfgPath, "-vault", "vault-1"}, &out, &errBuf); code != 0 {
		t.Fatalf("list exit = %d stderr = %s", code, errBuf.String())
	}
	text := out.String()
	if !strings.Contains(text, "device_id=dev-x") || !strings.Contains(text, "status=active") ||
		!strings.Contains(text, "last_seen_at=-") || !strings.Contains(text, "revoked_at=-") {
		t.Fatalf("device list stdout = %q", text)
	}
	out.Reset()
	errBuf.Reset()
	if code := Run([]string{"device", "revoke", "-config", cfgPath, "-device-id", "dev-x"}, &out, &errBuf); code != 0 {
		t.Fatalf("revoke exit = %d stderr = %s", code, errBuf.String())
	}
	out.Reset()
	if code := Run([]string{"device", "list", "-config", cfgPath, "-vault", "vault-1"}, &out, &errBuf); code != 0 {
		t.Fatalf("list exit = %d stderr = %s", code, errBuf.String())
	}
	text = out.String()
	if !strings.Contains(text, "status=revoked") || strings.Contains(text, "revoked_at=-") {
		t.Fatalf("revoked device list stdout = %q", text)
	}
}

func TestRunDeviceRenewAndExpiredList(t *testing.T) {
	cfgPath, dataDir := writeConfig(t)
	st := openAdminStore(t, dataDir)
	now := time.Now().UnixMilli()
	if err := st.CreateDevice("dev-old", "vault-1", []byte("th-old"), now, sql.NullInt64{Int64: now - 1000, Valid: true}); err != nil {
		t.Fatalf("create device: %v", err)
	}
	var out, errBuf bytes.Buffer
	if code := Run([]string{"device", "list", "-config", cfgPath, "-vault", "vault-1"}, &out, &errBuf); code != 0 {
		t.Fatalf("list exit = %d stderr = %s", code, errBuf.String())
	}
	text := out.String()
	if !strings.Contains(text, "status=expired") || strings.Contains(text, "expires_at=-") {
		t.Fatalf("expired device list stdout = %q", text)
	}

	out.Reset()
	errBuf.Reset()
	if code := Run([]string{"device", "renew", "-config", cfgPath, "-device-id", "dev-old"}, &out, &errBuf); code != 0 {
		t.Fatalf("renew exit = %d stderr = %s", code, errBuf.String())
	}
	kv := parseKV(t, out.String())
	if kv["renewed"] != "1" || kv["expires_at"] == "-" || kv["expires_at"] == "" {
		t.Fatalf("renew stdout = %q", out.String())
	}

	out.Reset()
	errBuf.Reset()
	if code := Run([]string{"device", "list", "-config", cfgPath, "-vault", "vault-1"}, &out, &errBuf); code != 0 {
		t.Fatalf("list exit = %d stderr = %s", code, errBuf.String())
	}
	if !strings.Contains(out.String(), "status=active") {
		t.Fatalf("renewed device list stdout = %q", out.String())
	}

	out.Reset()
	errBuf.Reset()
	if code := Run([]string{"device", "renew", "-config", cfgPath, "-device-id", "nope"}, &out, &errBuf); code != 1 {
		t.Fatalf("renew unknown exit = %d stderr = %s", code, errBuf.String())
	}
	if !strings.Contains(errBuf.String(), "device not found or revoked") {
		t.Fatalf("renew unknown stderr = %q", errBuf.String())
	}
}

func TestRunBackupAndRestore(t *testing.T) {
	cfgPath, dataDir := writeConfig(t)
	st := openAdminStore(t, dataDir)
	now := time.Now().UnixMilli()
	if err := st.CreateVault("vault-b", "", now); err != nil {
		t.Fatalf("create vault: %v", err)
	}
	_ = st.Close()
	bl, err := blob.Open(filepath.Join(dataDir, "blobs"))
	if err != nil {
		t.Fatalf("open blob: %v", err)
	}
	if _, err := bl.Put("vault-b", "abcabcabcabcabcabcabcabcabcabcab", []byte("blob-data")); err != nil {
		t.Fatalf("put blob: %v", err)
	}

	backupPath := filepath.Join(filepath.Dir(cfgPath), "backups", "snap.tar.gz")
	var out, errBuf bytes.Buffer
	if code := Run([]string{"backup", "-config", cfgPath, "-out", backupPath}, &out, &errBuf); code != 0 {
		t.Fatalf("backup exit = %d stderr = %s", code, errBuf.String())
	}
	kv := parseKV(t, out.String())
	if kv["out"] != backupPath {
		t.Fatalf("out = %q", kv["out"])
	}
	if kv["files"] != "2" || kv["blobs"] != "1" || kv["schema"] != "9" {
		t.Fatalf("unexpected backup summary: %v", kv)
	}
	if _, err := os.Stat(backupPath); err != nil {
		t.Fatalf("backup file missing: %v", err)
	}

	// 缺 -out 为参数错误
	out.Reset()
	errBuf.Reset()
	if code := Run([]string{"backup", "-config", cfgPath}, &out, &errBuf); code != 2 {
		t.Fatalf("backup without -out exit = %d", code)
	}

	// 恢复后数据仍可读
	out.Reset()
	errBuf.Reset()
	if code := Run([]string{"restore", "-config", cfgPath, "-from", backupPath, "-yes"}, &out, &errBuf); code != 0 {
		t.Fatalf("restore exit = %d stderr = %s", code, errBuf.String())
	}
	kv = parseKV(t, out.String())
	if kv["restored_files"] != "2" || kv["schema"] != "9" || kv["previous_db"] == "-" || !strings.Contains(kv["previous_db"], "db.pre-restore-") {
		t.Fatalf("unexpected restore summary: %v", kv)
	}
	if !strings.Contains(kv["previous_blobs"], "blobs.pre-restore-") {
		t.Fatalf("unexpected restore summary: %v", kv)
	}

	st = openAdminStore(t, dataDir)
	defer func() { _ = st.Close() }()
	if _, err := st.GetVault("vault-b"); err != nil {
		t.Fatalf("vault missing after restore: %v", err)
	}
	data, err := bl.Get("vault-b", "abcabcabcabcabcabcabcabcabcabcab")
	if err != nil || string(data) != "blob-data" {
		t.Fatalf("blob after restore: %q err=%v", data, err)
	}
}

func TestRunRestoreRequiresYes(t *testing.T) {
	cfgPath, dataDir := writeConfig(t)
	st := openAdminStore(t, dataDir)
	if err := st.CreateVault("vault-k", "", time.Now().UnixMilli()); err != nil {
		t.Fatalf("create vault: %v", err)
	}
	_ = st.Close()
	backupPath := filepath.Join(filepath.Dir(cfgPath), "snap.tar.gz")
	if code := Run([]string{"backup", "-config", cfgPath, "-out", backupPath}, &bytes.Buffer{}, &bytes.Buffer{}); code != 0 {
		t.Fatalf("backup exit = %d", code)
	}
	var out, errBuf bytes.Buffer
	if code := Run([]string{"restore", "-config", cfgPath, "-from", backupPath}, &out, &errBuf); code != 2 {
		t.Fatalf("restore without -yes exit = %d stderr = %s", code, errBuf.String())
	}
	if !strings.Contains(errBuf.String(), "-yes") {
		t.Fatalf("stderr = %q", errBuf.String())
	}
	entries, err := os.ReadDir(dataDir)
	if err != nil {
		t.Fatalf("read data dir: %v", err)
	}
	for _, e := range entries {
		if strings.Contains(e.Name(), "pre-restore") {
			t.Fatalf("restore without -yes must not touch data dir, found %s", e.Name())
		}
	}
	out.Reset()
	errBuf.Reset()
	if code := Run([]string{"restore", "-config", cfgPath, "-yes"}, &out, &errBuf); code != 2 {
		t.Fatalf("restore without -from exit = %d", code)
	}
}

func TestRunBackupPrune(t *testing.T) {
	cfgPath, dataDir := writeConfig(t)
	content := fmt.Sprintf("data_dir: %s\nretention:\n  backup_keep_days: 3\n  backup_keep_max: 2\n",
		strings.ReplaceAll(dataDir, `\`, `/`))
	if err := os.WriteFile(cfgPath, []byte(content), 0o600); err != nil {
		t.Fatalf("write config: %v", err)
	}
	dir := filepath.Join(dataDir, "backups")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatalf("mkdir backups: %v", err)
	}
	names := []string{
		"backup-20200101-000000.tar.gz",
		"backup-20200102-000000.tar.gz",
		"backup-20200103-000000.tar.gz",
	}
	for _, name := range names {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("data"), 0o644); err != nil {
			t.Fatalf("write backup %s: %v", name, err)
		}
	}

	var out, errBuf bytes.Buffer
	if code := Run([]string{"backup", "prune", "-config", cfgPath, "-dry-run"}, &out, &errBuf); code != 0 {
		t.Fatalf("backup prune -dry-run exit = %d stderr = %s", code, errBuf.String())
	}
	kv := parseKV(t, out.String())
	if kv["removed"] != "2" || kv["removed_bytes"] != "8" || kv["kept"] != "1" || kv["failed"] != "0" {
		t.Fatalf("dry-run output = %v", kv)
	}
	for _, name := range names {
		if _, err := os.Stat(filepath.Join(dir, name)); err != nil {
			t.Fatalf("dry-run must not delete %s: %v", name, err)
		}
	}

	out.Reset()
	errBuf.Reset()
	if code := Run([]string{"backup", "prune", "-config", cfgPath}, &out, &errBuf); code != 0 {
		t.Fatalf("backup prune exit = %d stderr = %s", code, errBuf.String())
	}
	kv = parseKV(t, out.String())
	if kv["removed"] != "2" || kv["kept"] != "1" {
		t.Fatalf("prune output = %v", kv)
	}
	if _, err := os.Stat(filepath.Join(dir, names[0])); !os.IsNotExist(err) {
		t.Fatalf("oldest backup should be deleted, err=%v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, names[2])); err != nil {
		t.Fatalf("newest backup should be kept: %v", err)
	}
}

func TestRunDeviceDisableEnableDeleteAndPrune(t *testing.T) {
	cfgPath, dataDir := writeConfig(t)
	st := openAdminStore(t, dataDir)
	now := time.Now().UnixMilli()
	for _, id := range []string{"dev-a", "dev-b", "dev-c"} {
		if err := st.CreateDevice(id, "vault-1", []byte("th-"+id), now, sql.NullInt64{}); err != nil {
			t.Fatalf("create %s: %v", id, err)
		}
	}
	var out, errBuf bytes.Buffer
	if code := Run([]string{"device", "disable", "-config", cfgPath, "-device-id", "dev-a"}, &out, &errBuf); code != 0 {
		t.Fatalf("disable exit = %d stderr = %s", code, errBuf.String())
	}
	if kv := parseKV(t, out.String()); kv["disabled"] != "1" {
		t.Fatalf("disable output = %v", kv)
	}
	out.Reset()
	errBuf.Reset()
	if code := Run([]string{"device", "list", "-config", cfgPath, "-vault", "vault-1"}, &out, &errBuf); code != 0 {
		t.Fatalf("list exit = %d stderr = %s", code, errBuf.String())
	}
	lines := strings.Split(strings.TrimSpace(out.String()), "\n")
	foundDisabled := false
	for _, line := range lines {
		if strings.Contains(line, "device_id=dev-a") {
			if !strings.Contains(line, "status=disabled") || strings.Contains(line, "disabled_at=-") {
				t.Fatalf("disabled device line = %q", line)
			}
			foundDisabled = true
		}
	}
	if !foundDisabled {
		t.Fatalf("dev-a not in list: %s", out.String())
	}
	out.Reset()
	errBuf.Reset()
	if code := Run([]string{"device", "disable", "-config", cfgPath, "-device-id", "dev-a"}, &out, &errBuf); code != 1 {
		t.Fatalf("disable again exit = %d", code)
	}
	out.Reset()
	errBuf.Reset()
	if code := Run([]string{"device", "enable", "-config", cfgPath, "-device-id", "dev-a"}, &out, &errBuf); code != 0 {
		t.Fatalf("enable exit = %d stderr = %s", code, errBuf.String())
	}
	if kv := parseKV(t, out.String()); kv["enabled"] != "1" {
		t.Fatalf("enable output = %v", kv)
	}
	out.Reset()
	errBuf.Reset()
	if code := Run([]string{"device", "delete", "-config", cfgPath, "-device-id", "dev-b"}, &out, &errBuf); code != 0 {
		t.Fatalf("delete exit = %d stderr = %s", code, errBuf.String())
	}
	if kv := parseKV(t, out.String()); kv["deleted"] != "1" {
		t.Fatalf("delete output = %v", kv)
	}
	if _, err := st.GetDevice("dev-b"); err == nil {
		t.Fatal("dev-b still exists after delete")
	}
	if _, err := st.RevokeDevice("dev-c", now); err != nil {
		t.Fatalf("revoke dev-c: %v", err)
	}
	out.Reset()
	errBuf.Reset()
	if code := Run([]string{"device", "prune", "-config", cfgPath}, &out, &errBuf); code != 0 {
		t.Fatalf("prune exit = %d stderr = %s", code, errBuf.String())
	}
	if kv := parseKV(t, out.String()); kv["deleted"] != "1" {
		t.Fatalf("prune output = %v", kv)
	}
	if _, err := st.GetDevice("dev-c"); err == nil {
		t.Fatal("dev-c still exists after prune")
	}
	if _, err := st.GetDevice("dev-a"); err != nil {
		t.Fatalf("dev-a should survive prune: %v", err)
	}
}
