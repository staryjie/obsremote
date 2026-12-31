package admin

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"obsremote/hub/internal/blob"
)

func TestRunBlobsPrune(t *testing.T) {
	cfgPath, dataDir := writeConfig(t)
	st := openAdminStore(t, dataDir)
	const vaultID = "vault-prune-1"
	if err := st.CreateVault(vaultID, "", time.Now().UnixMilli()); err != nil {
		t.Fatalf("create vault: %v", err)
	}
	known := strings.Repeat("a", 32)
	orphan := strings.Repeat("b", 32)
	if err := st.UpsertBlob(vaultID, known, 3, time.Now().UnixMilli()); err != nil {
		t.Fatalf("upsert blob: %v", err)
	}
	bl, err := blob.Open(filepath.Join(dataDir, "blobs"))
	if err != nil {
		t.Fatalf("open blob: %v", err)
	}
	if _, err := bl.Put(vaultID, known, []byte("abc")); err != nil {
		t.Fatalf("put known: %v", err)
	}
	if _, err := bl.Put(vaultID, orphan, []byte("orphan")); err != nil {
		t.Fatalf("put orphan: %v", err)
	}
	// 临时文件与不合法的命名应被忽略。
	shardDir := filepath.Join(dataDir, "blobs", vaultID, orphan[:2])
	if err := os.WriteFile(filepath.Join(shardDir, ".tmp-123"), []byte("tmp"), 0o600); err != nil {
		t.Fatalf("write tmp: %v", err)
	}

	var out, errBuf bytes.Buffer
	if code := Run([]string{"blobs", "prune", "-config", cfgPath, "-dry-run"}, &out, &errBuf); code != 0 {
		t.Fatalf("dry-run exit = %d stderr = %s", code, errBuf.String())
	}
	kv := parseKV(t, out.String())
	if kv["blob_rows"] != "1" || kv["blob_files"] != "2" || kv["orphan_files"] != "1" || kv["deleted"] != "0" {
		t.Fatalf("dry-run output = %v", kv)
	}
	if _, err := bl.Stat(vaultID, orphan); err != nil {
		t.Fatalf("dry-run should keep orphan: %v", err)
	}

	out.Reset()
	errBuf.Reset()
	if code := Run([]string{"blobs", "prune", "-config", cfgPath}, &out, &errBuf); code != 0 {
		t.Fatalf("prune exit = %d stderr = %s", code, errBuf.String())
	}
	kv = parseKV(t, out.String())
	if kv["orphan_files"] != "1" || kv["deleted"] != "1" || kv["failed"] != "0" || kv["deleted_bytes"] != "6" {
		t.Fatalf("prune output = %v", kv)
	}
	if _, err := bl.Stat(vaultID, orphan); err == nil {
		t.Fatalf("orphan should be removed")
	}
	if _, err := bl.Stat(vaultID, known); err != nil {
		t.Fatalf("known blob should remain: %v", err)
	}
}
