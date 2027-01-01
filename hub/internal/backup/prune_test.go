package backup

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func writePruneBackup(t *testing.T, dataDir, name string, size int) {
	t.Helper()
	dir := filepath.Join(dataDir, "backups")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatalf("mkdir backups: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, name), make([]byte, size), 0o644); err != nil {
		t.Fatalf("write backup %s: %v", name, err)
	}
}

func pruneBackupExists(dataDir, name string) bool {
	_, err := os.Stat(filepath.Join(dataDir, "backups", name))
	return err == nil
}

func TestPruneBackupsByDays(t *testing.T) {
	dir := t.TempDir()
	now := time.Date(2027, 1, 10, 12, 0, 0, 0, time.UTC)
	names := []string{
		"backup-20270101-100000.tar.gz", // 9 天前：超期
		"backup-20270105-100000.tar.gz",
		"backup-20270106-100000.tar.gz",
		"backup-20270107-100000.tar.gz",
		"backup-20270108-100000.tar.gz",
		"backup-20270109-100000.tar.gz",
	}
	for _, n := range names {
		writePruneBackup(t, dir, n, 10)
	}

	res, err := Prune(dir, 7, 0, now, PruneOptions{})
	if err != nil {
		t.Fatalf("Prune: %v", err)
	}
	if len(res.Removed) != 1 || res.Removed[0] != names[0] || res.RemovedBytes != 10 || res.Kept != 5 || res.Failed != 0 {
		t.Fatalf("result = %+v", res)
	}
	if pruneBackupExists(dir, names[0]) {
		t.Fatalf("expired backup should be deleted")
	}
	for _, n := range names[1:] {
		if !pruneBackupExists(dir, n) {
			t.Fatalf("recent backup missing: %s", n)
		}
	}
}

func TestPruneBackupsByCount(t *testing.T) {
	dir := t.TempDir()
	now := time.Date(2027, 1, 10, 12, 0, 0, 0, time.UTC)
	names := []string{
		"backup-20270101-100000.tar.gz",
		"backup-20270105-100000.tar.gz",
		"backup-20270106-100000.tar.gz",
		"backup-20270107-100000.tar.gz",
		"backup-20270108-100000.tar.gz",
		"backup-20270109-100000.tar.gz",
	}
	for _, n := range names {
		writePruneBackup(t, dir, n, 7)
	}

	res, err := Prune(dir, 0, 3, now, PruneOptions{})
	if err != nil {
		t.Fatalf("Prune: %v", err)
	}
	if len(res.Removed) != 3 || res.Removed[0] != names[0] || res.Removed[1] != names[1] || res.Removed[2] != names[2] || res.Kept != 3 {
		t.Fatalf("result = %+v", res)
	}
	for _, n := range names[:3] {
		if pruneBackupExists(dir, n) {
			t.Fatalf("old backup should be deleted: %s", n)
		}
	}
	for _, n := range names[3:] {
		if !pruneBackupExists(dir, n) {
			t.Fatalf("new backup missing: %s", n)
		}
	}
}

func TestPruneBackupsAlwaysKeepsNewest(t *testing.T) {
	dir := t.TempDir()
	now := time.Date(2027, 1, 10, 12, 0, 0, 0, time.UTC)
	names := []string{"backup-20200101-000000.tar.gz", "backup-20200102-000000.tar.gz"}
	for _, n := range names {
		writePruneBackup(t, dir, n, 1)
	}
	res, err := Prune(dir, 7, 1, now, PruneOptions{})
	if err != nil {
		t.Fatalf("Prune: %v", err)
	}
	if len(res.Removed) != 1 || res.Removed[0] != names[0] || res.Kept != 1 {
		t.Fatalf("result = %+v", res)
	}
	if !pruneBackupExists(dir, names[1]) {
		t.Fatalf("newest backup must be kept")
	}
}

func TestPruneBackupsKeepsPendingRestore(t *testing.T) {
	dir := t.TempDir()
	now := time.Date(2027, 1, 10, 12, 0, 0, 0, time.UTC)
	names := []string{
		"backup-20270101-100000.tar.gz",
		"backup-20270102-100000.tar.gz",
		"backup-20270103-100000.tar.gz",
		"backup-20270104-100000.tar.gz",
	}
	for _, n := range names {
		writePruneBackup(t, dir, n, 1)
	}
	req := `{"backup":"` + names[0] + `","requestedAt":"2027-01-01T00:00:00Z"}`
	if err := os.WriteFile(filepath.Join(dir, RestoreRequestFile), []byte(req), 0o644); err != nil {
		t.Fatalf("write restore request: %v", err)
	}

	res, err := Prune(dir, 0, 2, now, PruneOptions{})
	if err != nil {
		t.Fatalf("Prune: %v", err)
	}
	if len(res.Removed) != 2 || res.Removed[0] != names[1] || res.Removed[1] != names[2] || res.Kept != 2 {
		t.Fatalf("result = %+v", res)
	}
	if !pruneBackupExists(dir, names[0]) {
		t.Fatalf("pending restore backup must be kept")
	}
	if !pruneBackupExists(dir, names[3]) {
		t.Fatalf("newest backup must be kept")
	}
}

func TestPruneBackupsDryRun(t *testing.T) {
	dir := t.TempDir()
	now := time.Date(2027, 1, 10, 12, 0, 0, 0, time.UTC)
	names := []string{"backup-20200101-000000.tar.gz", "backup-20270109-100000.tar.gz"}
	for _, n := range names {
		writePruneBackup(t, dir, n, 4)
	}
	res, err := Prune(dir, 7, 1, now, PruneOptions{DryRun: true})
	if err != nil {
		t.Fatalf("Prune: %v", err)
	}
	if len(res.Removed) != 1 || res.Removed[0] != names[0] || res.RemovedBytes != 4 || res.Kept != 1 {
		t.Fatalf("result = %+v", res)
	}
	if !pruneBackupExists(dir, names[0]) || !pruneBackupExists(dir, names[1]) {
		t.Fatalf("dry-run must not delete files")
	}
}

func TestPruneBackupsNoLimitsOrNoDir(t *testing.T) {
	dir := t.TempDir()
	if res, err := Prune(dir, 7, 5, time.Now(), PruneOptions{}); err != nil || len(res.Removed) != 0 || res.Kept != 0 {
		t.Fatalf("missing dir: res=%+v err=%v", res, err)
	}
	writePruneBackup(t, dir, "backup-20200101-000000.tar.gz", 2)
	writePruneBackup(t, dir, "backup-20200102-000000.tar.gz", 2)
	if res, err := Prune(dir, 0, 0, time.Now(), PruneOptions{}); err != nil || len(res.Removed) != 0 || res.Kept != 2 {
		t.Fatalf("no limits: res=%+v err=%v", res, err)
	}
}
