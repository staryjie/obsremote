package backup

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"obsremote/hub/internal/store"
)

func TestValidateBackup(t *testing.T) {
	root := t.TempDir()
	dataDir := filepath.Join(root, "data")
	st, _ := seedData(t, dataDir)
	_ = st.Close()
	now := time.Date(2027, 1, 1, 12, 0, 0, 0, time.UTC)
	backupPath := filepath.Join(dataDir, "backups", "b1.tar.gz")
	if _, err := Create(dataDir, backupPath, now, "test"); err != nil {
		t.Fatalf("Create: %v", err)
	}
	manifest, err := Validate(dataDir, backupPath)
	if err != nil {
		t.Fatalf("Validate: %v", err)
	}
	if manifest.SchemaVersion != testSchemaVersion || len(manifest.Files) != 3 {
		t.Fatalf("unexpected manifest: %+v", manifest)
	}
	// Validate 不应改动现有数据。
	if _, err := os.Stat(filepath.Join(dataDir, "db", "obsremote.sqlite")); err != nil {
		t.Fatalf("data changed: %v", err)
	}
	// 损坏文件应被拒绝。
	if err := os.WriteFile(filepath.Join(dataDir, "backups", "bad.tar.gz"), []byte("not a tar"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := Validate(dataDir, filepath.Join(dataDir, "backups", "bad.tar.gz")); err == nil {
		t.Fatal("Validate accepted garbage archive")
	}
}

func TestRequestAndApplyPendingRestore(t *testing.T) {
	root := t.TempDir()
	dataDir := filepath.Join(root, "data")
	st, _ := seedData(t, dataDir)
	_ = st.Close()
	now := time.Date(2027, 1, 1, 12, 0, 0, 0, time.UTC)
	backupPath := filepath.Join(dataDir, "backups", "b1.tar.gz")
	if _, err := Create(dataDir, backupPath, now, "test"); err != nil {
		t.Fatalf("Create: %v", err)
	}
	// 备份之后再加一个文件，恢复后应消失（整目录替换）。
	marker := filepath.Join(dataDir, "blobs", "marker.txt")
	if err := os.WriteFile(marker, []byte("after-backup"), 0o644); err != nil {
		t.Fatal(err)
	}

	req, err := RequestRestore(dataDir, "b1.tar.gz", now)
	if err != nil {
		t.Fatalf("RequestRestore: %v", err)
	}
	if req.Backup != "b1.tar.gz" || req.RequestedAt == "" {
		t.Fatalf("unexpected request: %+v", req)
	}
	pending, err := PendingRestore(dataDir)
	if err != nil || pending == nil || pending.Backup != "b1.tar.gz" {
		t.Fatalf("PendingRestore = %+v, %v", pending, err)
	}

	res, err := ApplyPendingRestore(dataDir, now)
	if err != nil {
		t.Fatalf("ApplyPendingRestore: %v", err)
	}
	if !res.OK || res.Summary == nil || res.Summary.RestoredFiles != 3 {
		t.Fatalf("unexpected result: %+v", res)
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatalf("marker still exists after restore: %v", err)
	}
	if pending, _ := PendingRestore(dataDir); pending != nil {
		t.Fatalf("request not removed: %+v", pending)
	}
	last, err := LastRestoreResult(dataDir)
	if err != nil || last == nil || !last.OK || last.Backup != "b1.tar.gz" {
		t.Fatalf("LastRestoreResult = %+v, %v", last, err)
	}
}

func TestRequestRestoreRejectsInvalid(t *testing.T) {
	root := t.TempDir()
	dataDir := filepath.Join(root, "data")
	st, _ := seedData(t, dataDir)
	_ = st.Close()
	if _, err := RequestRestore(dataDir, "../evil.tar.gz", time.Now()); err == nil {
		t.Fatal("accepted invalid name")
	}
	if _, err := RequestRestore(dataDir, "missing.tar.gz", time.Now()); err == nil {
		t.Fatal("accepted missing backup")
	}
	if err := os.MkdirAll(filepath.Join(dataDir, "backups"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dataDir, "backups", "bad.tar.gz"), []byte("not a tar"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := RequestRestore(dataDir, "bad.tar.gz", time.Now()); err == nil {
		t.Fatal("accepted invalid archive")
	}
	if pending, _ := PendingRestore(dataDir); pending != nil {
		t.Fatalf("failed request should not be recorded: %+v", pending)
	}
}

func TestApplyPendingRestoreFailureKeepsData(t *testing.T) {
	root := t.TempDir()
	dataDir := filepath.Join(root, "data")
	st, _ := seedData(t, dataDir)
	_ = st.Close()
	now := time.Date(2027, 1, 1, 12, 0, 0, 0, time.UTC)
	backupPath := filepath.Join(dataDir, "backups", "b1.tar.gz")
	if _, err := Create(dataDir, backupPath, now, "test"); err != nil {
		t.Fatalf("Create: %v", err)
	}
	if _, err := RequestRestore(dataDir, "b1.tar.gz", now); err != nil {
		t.Fatalf("RequestRestore: %v", err)
	}
	// 请求登记后备份文件损坏：启动时应记录失败、保留旧数据、移除请求。
	if err := os.WriteFile(backupPath, []byte("garbage"), 0o644); err != nil {
		t.Fatal(err)
	}
	res, err := ApplyPendingRestore(dataDir, now)
	if err == nil || res == nil || res.OK || res.Error == "" {
		t.Fatalf("ApplyPendingRestore = %+v, %v", res, err)
	}
	if pending, _ := PendingRestore(dataDir); pending != nil {
		t.Fatalf("request not removed after failure: %+v", pending)
	}
	last, err := LastRestoreResult(dataDir)
	if err != nil || last == nil || last.OK || last.Error == "" {
		t.Fatalf("LastRestoreResult = %+v, %v", last, err)
	}
	st2, err := store.Open(filepath.Join(dataDir, "db", "obsremote.sqlite"))
	if err != nil {
		t.Fatalf("open store after failed restore: %v", err)
	}
	defer func() { _ = st2.Close() }()
	if _, err := st2.GetVault("vault-1"); err != nil {
		t.Fatalf("old data lost: %v", err)
	}
}

func TestCancelPendingRestore(t *testing.T) {
	root := t.TempDir()
	dataDir := filepath.Join(root, "data")
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := CancelPendingRestore(dataDir); err != nil {
		t.Fatalf("cancel without request: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dataDir, RestoreRequestFile), []byte(`{"backup":"x.tar.gz"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := CancelPendingRestore(dataDir); err != nil {
		t.Fatalf("cancel: %v", err)
	}
	if pending, _ := PendingRestore(dataDir); pending != nil {
		t.Fatalf("pending not cleared: %+v", pending)
	}
}
