package backup

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"obsremote/hub/internal/blob"
	"obsremote/hub/internal/store"
)

const testSchemaVersion = 8

func seedData(t *testing.T, dataDir string) (*store.Store, *blob.Store) {
	t.Helper()
	st, err := store.Open(filepath.Join(dataDir, "db", "obsremote.sqlite"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	if err := st.CreateVault("vault-1", "", 1000); err != nil {
		t.Fatalf("create vault: %v", err)
	}
	bl, err := blob.Open(filepath.Join(dataDir, "blobs"))
	if err != nil {
		t.Fatalf("open blob: %v", err)
	}
	if _, err := bl.Put("vault-1", "abc123def456abc123def456abc12345", []byte("ciphertext-1")); err != nil {
		t.Fatalf("put blob 1: %v", err)
	}
	if _, err := bl.Put("vault-1", "0123456789abcdef0123456789abcdef", []byte("ciphertext-2-longer")); err != nil {
		t.Fatalf("put blob 2: %v", err)
	}
	return st, bl
}

func TestCreateRestoreRoundTrip(t *testing.T) {
	root := t.TempDir()
	oldData := filepath.Join(root, "data")
	st, _ := seedData(t, oldData)
	_ = st.Close()

	backupPath := filepath.Join(root, "backups", "obsremote-test.tar.gz")
	now := time.Date(2026, 12, 30, 16, 0, 0, 0, time.UTC)
	sum, err := Create(oldData, backupPath, now, "0.0.9-test")
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	if sum.Files != 3 || sum.BlobFiles != 2 || sum.SchemaVer != testSchemaVersion {
		t.Fatalf("unexpected summary: %+v", sum)
	}
	if _, err := os.Stat(backupPath); err != nil {
		t.Fatalf("backup missing: %v", err)
	}

	entries := readTarEntries(t, backupPath)
	if len(entries) != 4 {
		t.Fatalf("want 4 tar entries, got %d: %v", len(entries), keys(entries))
	}
	var m Manifest
	if err := json.Unmarshal(entries[manifestName], &m); err != nil {
		t.Fatalf("manifest invalid: %v", err)
	}
	if m.Format != FormatVersion || m.AppVersion != "0.0.9-test" || m.SchemaVersion != testSchemaVersion {
		t.Fatalf("unexpected manifest: %+v", m)
	}
	if len(m.Files) != 3 {
		t.Fatalf("want 3 manifest files, got %d", len(m.Files))
	}
	if m.CreatedAt != "2026-12-30T16:00:00Z" {
		t.Fatalf("createdAt = %q", m.CreatedAt)
	}

	newData := filepath.Join(root, "data-restored")
	rsum, err := Restore(newData, backupPath, now.Add(time.Hour))
	if err != nil {
		t.Fatalf("Restore: %v", err)
	}
	if rsum.RestoredFiles != 3 || rsum.SchemaVersion != testSchemaVersion || rsum.PreviousDB != "" {
		t.Fatalf("unexpected restore summary: %+v", rsum)
	}
	checkRestored(t, newData)
}

func TestRestorePreservesPreviousData(t *testing.T) {
	root := t.TempDir()
	oldData := filepath.Join(root, "data")
	st, _ := seedData(t, oldData)
	_ = st.Close()
	backupPath := filepath.Join(root, "b.tar.gz")
	now := time.Date(2026, 12, 30, 16, 0, 0, 0, time.UTC)
	if _, err := Create(oldData, backupPath, now, "test"); err != nil {
		t.Fatalf("Create: %v", err)
	}

	bl, err := blob.Open(filepath.Join(oldData, "blobs"))
	if err != nil {
		t.Fatalf("open blob: %v", err)
	}
	if _, err := bl.Put("vault-1", "ffffffffffffffffffffffffffffffff", []byte("new-after-backup")); err != nil {
		t.Fatalf("put late blob: %v", err)
	}

	rsum, err := Restore(oldData, backupPath, now.Add(2*time.Hour))
	if err != nil {
		t.Fatalf("Restore: %v", err)
	}
	if rsum.PreviousDB == "" || rsum.PreviousBlobs == "" {
		t.Fatalf("previous dirs not preserved: %+v", rsum)
	}
	if !strings.Contains(rsum.PreviousDB, "db.pre-restore-") || !strings.Contains(rsum.PreviousBlobs, "blobs.pre-restore-") {
		t.Fatalf("unexpected previous dir names: %+v", rsum)
	}
	if _, err := os.Stat(rsum.PreviousDB); err != nil {
		t.Fatalf("previous db dir missing: %v", err)
	}
	if _, err := os.Stat(filepath.Join(rsum.PreviousBlobs, "vault-1", "ff", "ffffffffffffffffffffffffffffffff")); err != nil {
		t.Fatalf("previous blobs dir does not hold late blob: %v", err)
	}
	checkRestored(t, oldData)
	if _, err := os.Stat(filepath.Join(oldData, "blobs", "vault-1", "ff", "ffffffffffffffffffffffffffffffff")); !os.IsNotExist(err) {
		t.Fatalf("late blob should not be in restored blobs, err=%v", err)
	}
}

func TestRestorePreservesPreviousAsNumberedWhenSameStamp(t *testing.T) {
	root := t.TempDir()
	oldData := filepath.Join(root, "data")
	st, _ := seedData(t, oldData)
	_ = st.Close()
	backupPath := filepath.Join(root, "b.tar.gz")
	now := time.Date(2026, 12, 30, 16, 0, 0, 0, time.UTC)
	if _, err := Create(oldData, backupPath, now, "test"); err != nil {
		t.Fatalf("Create: %v", err)
	}
	if _, err := Restore(oldData, backupPath, now.Add(time.Hour)); err != nil {
		t.Fatalf("first restore: %v", err)
	}
	rsum, err := Restore(oldData, backupPath, now.Add(time.Hour))
	if err != nil {
		t.Fatalf("second restore: %v", err)
	}
	if !strings.HasSuffix(rsum.PreviousDB, ".pre-restore-20261230-170000-1") {
		t.Fatalf("expected numbered previous dir, got %q", rsum.PreviousDB)
	}
}

func checkRestored(t *testing.T, dataDir string) {
	t.Helper()
	st, err := store.Open(filepath.Join(dataDir, "db", "obsremote.sqlite"))
	if err != nil {
		t.Fatalf("open restored store: %v", err)
	}
	defer func() { _ = st.Close() }()
	v, err := st.GetVault("vault-1")
	if err != nil {
		t.Fatalf("get restored vault: %v", err)
	}
	if v.VaultID != "vault-1" {
		t.Fatalf("unexpected vault: %+v", v)
	}
	bl, err := blob.Open(filepath.Join(dataDir, "blobs"))
	if err != nil {
		t.Fatalf("open restored blobs: %v", err)
	}
	data, err := bl.Get("vault-1", "abc123def456abc123def456abc12345")
	if err != nil {
		t.Fatalf("get restored blob 1: %v", err)
	}
	if string(data) != "ciphertext-1" {
		t.Fatalf("unexpected blob content: %q", data)
	}
	data2, err := bl.Get("vault-1", "0123456789abcdef0123456789abcdef")
	if err != nil {
		t.Fatalf("get restored blob 2: %v", err)
	}
	if string(data2) != "ciphertext-2-longer" {
		t.Fatalf("unexpected blob content: %q", data2)
	}
}

func TestCreateRejectsMissingDatabase(t *testing.T) {
	root := t.TempDir()
	_, err := Create(filepath.Join(root, "nope"), filepath.Join(root, "b.tar.gz"), time.Now(), "test")
	if err == nil || !strings.Contains(err.Error(), "hub database not found") {
		t.Fatalf("want hub database not found, got %v", err)
	}
}

func TestCreateWithEmptyBlobs(t *testing.T) {
	root := t.TempDir()
	oldData := filepath.Join(root, "data")
	st, err := store.Open(filepath.Join(oldData, "db", "obsremote.sqlite"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	_ = st.Close()
	backupPath := filepath.Join(root, "b.tar.gz")
	sum, err := Create(oldData, backupPath, time.Now(), "test")
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	if sum.BlobFiles != 0 {
		t.Fatalf("want 0 blob files, got %d", sum.BlobFiles)
	}
	newData := filepath.Join(root, "restored")
	if _, err := Restore(newData, backupPath, time.Now()); err != nil {
		t.Fatalf("Restore: %v", err)
	}
	if info, err := os.Stat(filepath.Join(newData, "blobs")); err != nil || !info.IsDir() {
		t.Fatalf("restored blobs dir missing: %v", err)
	}
}

func TestRestoreRejectsTamperedManifest(t *testing.T) {
	root := t.TempDir()
	oldData := filepath.Join(root, "data")
	st, _ := seedData(t, oldData)
	_ = st.Close()
	good := filepath.Join(root, "good.tar.gz")
	now := time.Date(2026, 12, 30, 16, 0, 0, 0, time.UTC)
	if _, err := Create(oldData, good, now, "test"); err != nil {
		t.Fatalf("Create: %v", err)
	}
	entries := readTarEntries(t, good)
	var m Manifest
	if err := json.Unmarshal(entries[manifestName], &m); err != nil {
		t.Fatalf("manifest invalid: %v", err)
	}
	for i := range m.Files {
		if m.Files[i].Path == dbEntry {
			m.Files[i].SHA256 = strings.Repeat("0", 64)
		}
	}
	raw, _ := json.Marshal(m)
	entries[manifestName] = raw
	bad := filepath.Join(root, "bad.tar.gz")
	writeTestTarGz(t, bad, entries)

	bl, _ := blob.Open(filepath.Join(oldData, "blobs"))
	_, _ = bl.Put("vault-1", "99999999999999999999999999999999", []byte("keep-me"))

	_, err := Restore(oldData, bad, now)
	if err == nil || !strings.Contains(err.Error(), "sha256 mismatch") {
		t.Fatalf("want sha256 mismatch, got %v", err)
	}
	if _, err := os.Stat(filepath.Join(oldData, "blobs", "vault-1", "99", "99999999999999999999999999999999")); err != nil {
		t.Fatalf("existing data changed by failed restore: %v", err)
	}
	if _, err := os.Stat(filepath.Join(oldData, "db.pre-restore-20261230-160000")); !os.IsNotExist(err) {
		t.Fatalf("failed restore must not create .pre-restore dir, err=%v", err)
	}
}

func TestRestoreRejectsUnsafePaths(t *testing.T) {
	root := t.TempDir()
	st, err := store.Open(filepath.Join(root, "seed", "db", "obsremote.sqlite"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	_ = st.Close()
	dbBytes, err := os.ReadFile(filepath.Join(root, "seed", "db", "obsremote.sqlite"))
	if err != nil {
		t.Fatalf("read db: %v", err)
	}
	m := Manifest{Format: FormatVersion, SchemaVersion: testSchemaVersion, Files: []ManifestFile{
		{Path: dbEntry, SHA256: sha256Hex(dbBytes), Size: int64(len(dbBytes))},
	}}
	raw, _ := json.Marshal(m)
	for _, bad := range []string{"../evil.txt", "blobs/../../evil", "/etc/passwd", "blobs/x/./y"} {
		entries := map[string][]byte{manifestName: raw, dbEntry: dbBytes, bad: []byte("x")}
		p := filepath.Join(root, "bad.tar.gz")
		writeTestTarGz(t, p, entries)
		_, err := Restore(filepath.Join(root, "data"), p, time.Now())
		if err == nil || !strings.Contains(err.Error(), "unsafe entry path") {
			t.Fatalf("path %q: want unsafe entry path, got %v", bad, err)
		}
	}
	entries := map[string][]byte{manifestName: raw, dbEntry: dbBytes, "blobs/x": []byte("x")}
	p := filepath.Join(root, "extra.tar.gz")
	writeTestTarGz(t, p, entries)
	if _, err := Restore(filepath.Join(root, "data"), p, time.Now()); err == nil || !strings.Contains(err.Error(), "unexpected file") {
		t.Fatalf("want unexpected file, got %v", err)
	}
}

func TestRestoreRejectsNonHubDatabase(t *testing.T) {
	root := t.TempDir()
	dbPath := filepath.Join(root, "other.sqlite")
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	if _, err := db.Exec("CREATE TABLE other (id INTEGER PRIMARY KEY)"); err != nil {
		t.Fatalf("create table: %v", err)
	}
	_ = db.Close()
	dbBytes, _ := os.ReadFile(dbPath)
	m := Manifest{Format: FormatVersion, SchemaVersion: 1, Files: []ManifestFile{
		{Path: dbEntry, SHA256: sha256Hex(dbBytes), Size: int64(len(dbBytes))},
	}}
	raw, _ := json.Marshal(m)
	p := filepath.Join(root, "bad.tar.gz")
	writeTestTarGz(t, p, map[string][]byte{manifestName: raw, dbEntry: dbBytes})
	_, err = Restore(filepath.Join(root, "data"), p, time.Now())
	if err == nil || !strings.Contains(err.Error(), "schema_migrations missing") {
		t.Fatalf("want schema_migrations missing, got %v", err)
	}
}

func TestRestoreRejectsGarbageAndMissingManifest(t *testing.T) {
	root := t.TempDir()
	garbage := []byte("this is not sqlite")
	m := Manifest{Format: FormatVersion, SchemaVersion: 1, Files: []ManifestFile{
		{Path: dbEntry, SHA256: sha256Hex(garbage), Size: int64(len(garbage))},
	}}
	raw, _ := json.Marshal(m)
	p := filepath.Join(root, "garbage.tar.gz")
	writeTestTarGz(t, p, map[string][]byte{manifestName: raw, dbEntry: garbage})
	if _, err := Restore(filepath.Join(root, "data"), p, time.Now()); err == nil || !strings.Contains(err.Error(), "sqlite") {
		t.Fatalf("want sqlite error, got %v", err)
	}

	p2 := filepath.Join(root, "nomanifest.tar.gz")
	writeTestTarGz(t, p2, map[string][]byte{dbEntry: garbage})
	if _, err := Restore(filepath.Join(root, "data"), p2, time.Now()); err == nil || !strings.Contains(err.Error(), "manifest") {
		t.Fatalf("want manifest error, got %v", err)
	}

	p3 := filepath.Join(root, "corrupt.tar.gz")
	if err := os.WriteFile(p3, []byte("not a tar"), 0o600); err != nil {
		t.Fatalf("write: %v", err)
	}
	if _, err := Restore(filepath.Join(root, "data"), p3, time.Now()); err == nil || !strings.Contains(err.Error(), "gzip") {
		t.Fatalf("want gzip error, got %v", err)
	}

	bad := Manifest{Format: 99}
	raw, _ = json.Marshal(bad)
	p4 := filepath.Join(root, "badformat.tar.gz")
	writeTestTarGz(t, p4, map[string][]byte{manifestName: raw, dbEntry: garbage})
	if _, err := Restore(filepath.Join(root, "data"), p4, time.Now()); err == nil || !strings.Contains(err.Error(), "unsupported backup format") {
		t.Fatalf("want unsupported format, got %v", err)
	}
}

func TestRestoreRejectsMissingFileListed(t *testing.T) {
	root := t.TempDir()
	st, err := store.Open(filepath.Join(root, "seed", "db", "obsremote.sqlite"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	_ = st.Close()
	dbBytes, _ := os.ReadFile(filepath.Join(root, "seed", "db", "obsremote.sqlite"))
	m := Manifest{Format: FormatVersion, SchemaVersion: testSchemaVersion, Files: []ManifestFile{
		{Path: dbEntry, SHA256: sha256Hex(dbBytes), Size: int64(len(dbBytes))},
		{Path: "blobs/vault-1/aa/aabb", SHA256: sha256Hex([]byte("x")), Size: 1},
	}}
	raw, _ := json.Marshal(m)
	p := filepath.Join(root, "missing.tar.gz")
	writeTestTarGz(t, p, map[string][]byte{manifestName: raw, dbEntry: dbBytes})
	if _, err := Restore(filepath.Join(root, "data"), p, time.Now()); err == nil || !strings.Contains(err.Error(), "missing") {
		t.Fatalf("want missing file error, got %v", err)
	}
}

func readTarEntries(t *testing.T, path string) map[string][]byte {
	t.Helper()
	f, err := os.Open(path)
	if err != nil {
		t.Fatalf("open %s: %v", path, err)
	}
	defer func() { _ = f.Close() }()
	gz, err := gzip.NewReader(f)
	if err != nil {
		t.Fatalf("gzip: %v", err)
	}
	defer func() { _ = gz.Close() }()
	tr := tar.NewReader(gz)
	out := map[string][]byte{}
	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatalf("tar: %v", err)
		}
		data, err := io.ReadAll(tr)
		if err != nil {
			t.Fatalf("tar read: %v", err)
		}
		out[hdr.Name] = data
	}
	return out
}

func writeTestTarGz(t *testing.T, path string, entries map[string][]byte) {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	for name, data := range entries {
		if err := tw.WriteHeader(&tar.Header{Name: name, Mode: 0o644, Size: int64(len(data)), Typeflag: tar.TypeReg}); err != nil {
			t.Fatalf("write header: %v", err)
		}
		if _, err := tw.Write(data); err != nil {
			t.Fatalf("write entry: %v", err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatalf("close tar: %v", err)
	}
	if err := gz.Close(); err != nil {
		t.Fatalf("close gzip: %v", err)
	}
	if err := os.WriteFile(path, buf.Bytes(), 0o600); err != nil {
		t.Fatalf("write file: %v", err)
	}
}

func keys(m map[string][]byte) []string {
	var out []string
	for k := range m {
		out = append(out, k)
	}
	return out
}

func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// 回归测试：容器里 data_dir=/data，其父目录 / 不可写；恢复临时目录不能建在父目录。
func TestRestoreWorksWhenParentDirIsNotWritable(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("需要非 root 且支持 chmod 的 Unix 环境")
	}
	root := t.TempDir()
	dataDir := filepath.Join(root, "data")
	st, _ := seedData(t, dataDir)
	_ = st.Close()
	now := time.Date(2026, 12, 30, 16, 0, 0, 0, time.UTC)
	backupPath := filepath.Join(root, "b.tar.gz")
	if _, err := Create(dataDir, backupPath, now, "test"); err != nil {
		t.Fatalf("Create: %v", err)
	}
	if err := os.Chmod(root, 0o555); err != nil {
		t.Fatalf("chmod parent: %v", err)
	}
	t.Cleanup(func() { _ = os.Chmod(root, 0o755) })
	if _, err := Restore(dataDir, backupPath, now.Add(time.Hour)); err != nil {
		t.Fatalf("Restore must not create temp dirs in the parent of data_dir: %v", err)
	}
	checkRestored(t, dataDir)
}
