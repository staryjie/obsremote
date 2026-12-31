// Package backup 实现 Hub 数据目录的备份与恢复（单个 tar.gz + manifest.json）。
//
// 备份内容：SQLite 一致性快照（VACUUM INTO）+ blobs 目录原样拷贝。
// 恢复时先完整校验（路径白名单、sha256、完整性检查、schema_migrations），
// 通过后再把现有 db/blobs 改名为 *.pre-restore-<时间> 保留，然后替换。
package backup

import (
	"archive/tar"
	"compress/gzip"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

// FormatVersion 是当前备份格式版本。
const FormatVersion = 1

const (
	manifestName = "manifest.json"
	dbEntry      = "db/obsremote.sqlite"
	blobsPrefix  = "blobs/"
)

// ManifestFile 描述备份内的一个文件。
type ManifestFile struct {
	Path   string `json:"path"`
	SHA256 string `json:"sha256"`
	Size   int64  `json:"size"`
}

// Manifest 是备份包的元数据（tar 根的 manifest.json）。
type Manifest struct {
	Format        int            `json:"format"`
	CreatedAt     string         `json:"createdAt"`
	AppVersion    string         `json:"appVersion"`
	SchemaVersion int            `json:"schemaVersion"`
	Files         []ManifestFile `json:"files"`
	TotalBytes    int64          `json:"totalBytes"`
}

// CreateSummary 汇总一次备份的结果。
type CreateSummary struct {
	OutPath    string
	SizeBytes  int64
	Files      int
	DBBytes    int64
	BlobFiles  int
	SchemaVer  int
	ManifestAt string
}

// RestoreSummary 汇总一次恢复的结果。
type RestoreSummary struct {
	RestoredFiles int    `json:"restoredFiles"`
	TotalBytes    int64  `json:"totalBytes"`
	SchemaVersion int    `json:"schemaVersion"`
	PreviousDB    string `json:"previousDb"`
	PreviousBlobs string `json:"previousBlobs"`
}

// Create 把 dataDir 的 db 与 blobs 打包到 outPath（tar.gz）。
func Create(dataDir, outPath string, now time.Time, appVersion string) (CreateSummary, error) {
	absData, err := filepath.Abs(dataDir)
	if err != nil {
		return CreateSummary{}, fmt.Errorf("resolve data dir: %w", err)
	}
	dbPath := filepath.Join(absData, "db", "obsremote.sqlite")
	info, err := os.Stat(dbPath)
	if err != nil || !info.Mode().IsRegular() {
		return CreateSummary{}, fmt.Errorf("hub database not found: %s", dbPath)
	}

	tmp, err := os.MkdirTemp("", "obsremote-backup-*")
	if err != nil {
		return CreateSummary{}, fmt.Errorf("create temp dir: %w", err)
	}
	defer func() { _ = os.RemoveAll(tmp) }()

	if err := os.MkdirAll(filepath.Join(tmp, "db"), 0o755); err != nil {
		return CreateSummary{}, err
	}
	snapshotPath := filepath.Join(tmp, "db", "obsremote.sqlite")
	if err := snapshotSQLite(dbPath, snapshotPath); err != nil {
		return CreateSummary{}, fmt.Errorf("snapshot sqlite: %w", err)
	}
	schemaVersion, err := checkHubDatabase(snapshotPath)
	if err != nil {
		return CreateSummary{}, fmt.Errorf("validate sqlite snapshot: %w", err)
	}

	blobCount, err := copyDir(filepath.Join(absData, "blobs"), filepath.Join(tmp, "blobs"))
	if err != nil {
		return CreateSummary{}, fmt.Errorf("copy blobs: %w", err)
	}

	files, totalBytes, err := describeTree(tmp)
	if err != nil {
		return CreateSummary{}, err
	}
	manifest := Manifest{
		Format:        FormatVersion,
		CreatedAt:     now.UTC().Format(time.RFC3339),
		AppVersion:    appVersion,
		SchemaVersion: schemaVersion,
		Files:         files,
		TotalBytes:    totalBytes,
	}
	raw, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		return CreateSummary{}, err
	}
	if err := os.WriteFile(filepath.Join(tmp, manifestName), raw, 0o644); err != nil {
		return CreateSummary{}, err
	}

	absOut, err := filepath.Abs(outPath)
	if err != nil {
		return CreateSummary{}, fmt.Errorf("resolve output path: %w", err)
	}
	if err := os.MkdirAll(filepath.Dir(absOut), 0o755); err != nil {
		return CreateSummary{}, fmt.Errorf("create output dir: %w", err)
	}
	if err := writeTarGz(tmp, absOut, now); err != nil {
		return CreateSummary{}, err
	}
	outInfo, err := os.Stat(absOut)
	if err != nil {
		return CreateSummary{}, err
	}
	dbInfo, err := os.Stat(snapshotPath)
	if err != nil {
		return CreateSummary{}, err
	}
	return CreateSummary{
		OutPath:    absOut,
		SizeBytes:  outInfo.Size(),
		Files:      len(files),
		DBBytes:    dbInfo.Size(),
		BlobFiles:  blobCount,
		SchemaVer:  schemaVersion,
		ManifestAt: manifestName,
	}, nil
}

// Restore 从 inPath 恢复数据到 dataDir。
func Restore(dataDir, inPath string, now time.Time) (RestoreSummary, error) {
	absData, err := filepath.Abs(dataDir)
	if err != nil {
		return RestoreSummary{}, fmt.Errorf("resolve data dir: %w", err)
	}
	absIn, err := filepath.Abs(inPath)
	if err != nil {
		return RestoreSummary{}, fmt.Errorf("resolve backup path: %w", err)
	}
	if err := os.MkdirAll(absData, 0o755); err != nil {
		return RestoreSummary{}, err
	}

	tmp, manifest, schemaVersion, err := extractAndValidate(absData, absIn)
	if err != nil {
		return RestoreSummary{}, err
	}
	defer func() { _ = os.RemoveAll(tmp) }()

	stamp := now.UTC().Format("20060102-150405")
	previousDB, mvErr := moveAside(absData, "db", "db.pre-restore-"+stamp)
	if mvErr != nil {
		return RestoreSummary{}, mvErr
	}
	previousBlobs, mvErr := moveAside(absData, "blobs", "blobs.pre-restore-"+stamp)
	if mvErr != nil {
		_ = restoreAside(absData, previousDB, "db")
		return RestoreSummary{}, mvErr
	}

	rollback := func() {
		_ = os.RemoveAll(filepath.Join(absData, "db"))
		_ = os.RemoveAll(filepath.Join(absData, "blobs"))
		_ = restoreAside(absData, previousDB, "db")
		_ = restoreAside(absData, previousBlobs, "blobs")
	}
	if err := os.Rename(filepath.Join(tmp, "db"), filepath.Join(absData, "db")); err != nil {
		rollback()
		return RestoreSummary{}, fmt.Errorf("install restored db: %w", err)
	}
	restoredBlobs := filepath.Join(tmp, "blobs")
	if _, err := os.Stat(restoredBlobs); errors.Is(err, os.ErrNotExist) {
		if err := os.MkdirAll(filepath.Join(absData, "blobs"), 0o755); err != nil {
			rollback()
			return RestoreSummary{}, err
		}
	} else if err := os.Rename(restoredBlobs, filepath.Join(absData, "blobs")); err != nil {
		rollback()
		return RestoreSummary{}, fmt.Errorf("install restored blobs: %w", err)
	}

	return RestoreSummary{
		RestoredFiles: len(manifest.Files),
		TotalBytes:    manifest.TotalBytes,
		SchemaVersion: schemaVersion,
		PreviousDB:    previousDB,
		PreviousBlobs: previousBlobs,
	}, nil
}

// Validate 校验 inPath 备份包可恢复到 dataDir：解压到 dataDir 内临时目录并完成
// manifest、sha256/size、SQLite 完整性与 schema 一致性检查，不改动现有数据。
func Validate(dataDir, inPath string) (Manifest, error) {
	absData, err := filepath.Abs(dataDir)
	if err != nil {
		return Manifest{}, fmt.Errorf("resolve data dir: %w", err)
	}
	absIn, err := filepath.Abs(inPath)
	if err != nil {
		return Manifest{}, fmt.Errorf("resolve backup path: %w", err)
	}
	if info, err := os.Stat(absData); err != nil || !info.IsDir() {
		return Manifest{}, fmt.Errorf("data dir not found: %s", absData)
	}
	tmp, manifest, _, err := extractAndValidate(absData, absIn)
	if err != nil {
		return Manifest{}, err
	}
	_ = os.RemoveAll(tmp)
	return manifest, nil
}

// extractAndValidate 把备份解压到 dataDir 内的临时目录并完成全部校验；调用方负责删除返回的临时目录。
func extractAndValidate(absData, absIn string) (tmp string, manifest Manifest, schemaVersion int, err error) {
	// 临时目录必须放在 data_dir 内：容器里 data_dir=/data 的父目录（/）对 app 用户不可写。
	tmp, err = os.MkdirTemp(absData, ".obsremote-restore-*")
	if err != nil {
		return "", Manifest{}, 0, fmt.Errorf("create restore temp dir: %w", err)
	}
	cleanup := func(e error) (string, Manifest, int, error) {
		_ = os.RemoveAll(tmp)
		return "", Manifest{}, 0, e
	}
	extracted, err := extractTarGz(absIn, tmp)
	if err != nil {
		return cleanup(err)
	}
	manifest, err = readManifest(filepath.Join(tmp, manifestName))
	if err != nil {
		return cleanup(err)
	}
	if err := verifyExtracted(tmp, manifest, extracted); err != nil {
		return cleanup(err)
	}
	schemaVersion, err = checkHubDatabase(filepath.Join(tmp, dbEntry))
	if err != nil {
		return cleanup(fmt.Errorf("validate sqlite backup: %w", err))
	}
	if schemaVersion != manifest.SchemaVersion {
		return cleanup(fmt.Errorf("schema version mismatch: manifest=%d sqlite=%d", manifest.SchemaVersion, schemaVersion))
	}
	return tmp, manifest, schemaVersion, nil
}

// snapshotSQLite 用 VACUUM INTO 生成一致性快照（目标文件不能已存在）。
func snapshotSQLite(src, dst string) error {
	if _, err := os.Stat(dst); err == nil {
		return fmt.Errorf("snapshot target already exists: %s", dst)
	}
	db, err := sql.Open("sqlite", src)
	if err != nil {
		return err
	}
	defer func() { _ = db.Close() }()
	if _, err := db.Exec("PRAGMA busy_timeout = 10000"); err != nil {
		return err
	}
	quoted := strings.ReplaceAll(dst, "'", "''")
	if _, err := db.Exec("VACUUM INTO '" + quoted + "'"); err != nil {
		return err
	}
	return nil
}

// checkHubDatabase 验证是 Hub 的 SQLite 库：integrity_check=ok 且存在 schema_migrations。
func checkHubDatabase(dbPath string) (int, error) {
	info, err := os.Stat(dbPath)
	if err != nil || !info.Mode().IsRegular() {
		return 0, fmt.Errorf("sqlite file missing: %s", dbPath)
	}
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		return 0, err
	}
	defer func() { _ = db.Close() }()
	rows, err := db.Query("PRAGMA integrity_check")
	if err != nil {
		return 0, err
	}
	var results []string
	for rows.Next() {
		var line string
		if err := rows.Scan(&line); err != nil {
			_ = rows.Close()
			return 0, err
		}
		results = append(results, line)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return 0, err
	}
	_ = rows.Close()
	if len(results) != 1 || results[0] != "ok" {
		return 0, fmt.Errorf("sqlite integrity_check failed: %s", strings.Join(results, "; "))
	}
	var latest string
	if err := db.QueryRow("SELECT COALESCE(MAX(version), '') FROM schema_migrations").Scan(&latest); err != nil {
		return 0, fmt.Errorf("not a hub database (schema_migrations missing): %w", err)
	}
	if latest == "" {
		return 0, fmt.Errorf("not a hub database (schema_migrations has no rows)")
	}
	prefix := latest
	if i := strings.IndexByte(latest, '_'); i >= 0 {
		prefix = latest[:i]
	}
	version, err := strconv.Atoi(prefix)
	if err != nil {
		return 0, fmt.Errorf("unexpected migration version %q: %w", latest, err)
	}
	return version, nil
}

// copyDir 复制 src 下的全部普通文件到 dst，返回复制文件数；src 不存在视为空。
func copyDir(src, dst string) (int, error) {
	if _, err := os.Stat(src); errors.Is(err, os.ErrNotExist) {
		return 0, nil
	} else if err != nil {
		return 0, err
	}
	count := 0
	err := filepath.WalkDir(src, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			return nil
		}
		if !d.Type().IsRegular() {
			return nil
		}
		rel, err := filepath.Rel(src, p)
		if err != nil {
			return err
		}
		target := filepath.Join(dst, rel)
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return err
		}
		if err := copyFile(p, target); err != nil {
			return err
		}
		count++
		return nil
	})
	return count, err
}

func copyFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer func() { _ = in.Close() }()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		return err
	}
	return out.Close()
}

func hashFile(path string) (string, int64, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", 0, err
	}
	defer func() { _ = f.Close() }()
	h := sha256.New()
	n, err := io.Copy(h, f)
	if err != nil {
		return "", 0, err
	}
	return hex.EncodeToString(h.Sum(nil)), n, nil
}

// describeTree 列出目录下全部普通文件（不含 manifest.json），按路径排序。
func describeTree(dir string) ([]ManifestFile, int64, error) {
	var files []ManifestFile
	var total int64
	err := filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() || !d.Type().IsRegular() {
			return nil
		}
		rel, err := filepath.Rel(dir, p)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		if rel == manifestName {
			return nil
		}
		sum, size, err := hashFile(p)
		if err != nil {
			return err
		}
		files = append(files, ManifestFile{Path: rel, SHA256: sum, Size: size})
		total += size
		return nil
	})
	if err != nil {
		return nil, 0, err
	}
	sort.Slice(files, func(i, j int) bool { return files[i].Path < files[j].Path })
	return files, total, nil
}

// writeTarGz 把 dir 下全部普通文件打成 tar.gz（manifest.json 排第一）。
func writeTarGz(dir, outPath string, now time.Time) error {
	f, err := os.OpenFile(outPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return fmt.Errorf("create backup file: %w", err)
	}
	defer func() { _ = f.Close() }()
	gz := gzip.NewWriter(f)
	tw := tar.NewWriter(gz)
	var paths []string
	if err := filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() || !d.Type().IsRegular() {
			return nil
		}
		rel, err := filepath.Rel(dir, p)
		if err != nil {
			return err
		}
		paths = append(paths, filepath.ToSlash(rel))
		return nil
	}); err != nil {
		return err
	}
	sort.Slice(paths, func(i, j int) bool {
		if paths[i] == manifestName {
			return true
		}
		if paths[j] == manifestName {
			return false
		}
		return paths[i] < paths[j]
	})
	for _, rel := range paths {
		abs := filepath.Join(dir, filepath.FromSlash(rel))
		info, err := os.Stat(abs)
		if err != nil {
			return err
		}
		hdr := &tar.Header{
			Name:     rel,
			Mode:     0o644,
			Size:     info.Size(),
			ModTime:  now.UTC(),
			Typeflag: tar.TypeReg,
		}
		if err := tw.WriteHeader(hdr); err != nil {
			return err
		}
		in, err := os.Open(abs)
		if err != nil {
			return err
		}
		if _, err := io.Copy(tw, in); err != nil {
			_ = in.Close()
			return err
		}
		if err := in.Close(); err != nil {
			return err
		}
	}
	if err := tw.Close(); err != nil {
		return err
	}
	if err := gz.Close(); err != nil {
		return err
	}
	return f.Close()
}

// allowedEntry 判断 tar 内的相对路径是否属于白名单。
func allowedEntry(name string) bool {
	if name == "" || strings.HasPrefix(name, "/") || strings.Contains(name, "\\") {
		return false
	}
	if path.Clean(name) != name {
		return false
	}
	if strings.Contains(name, "..") {
		return false
	}
	if name == manifestName || name == dbEntry {
		return true
	}
	return strings.HasPrefix(name, blobsPrefix) && len(name) > len(blobsPrefix)
}

// extractTarGz 解包到 dir，只允许白名单内的普通文件，返回被写出的条目名集合。
func extractTarGz(inPath, dir string) (map[string]bool, error) {
	f, err := os.Open(inPath)
	if err != nil {
		return nil, fmt.Errorf("open backup: %w", err)
	}
	defer func() { _ = f.Close() }()
	gz, err := gzip.NewReader(f)
	if err != nil {
		return nil, fmt.Errorf("read backup gzip: %w", err)
	}
	defer func() { _ = gz.Close() }()
	tr := tar.NewReader(gz)
	extracted := map[string]bool{}
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("read backup tar: %w", err)
		}
		if hdr.Typeflag == tar.TypeDir {
			continue
		}
		if hdr.Typeflag != tar.TypeReg {
			return nil, fmt.Errorf("unsupported tar entry type for %q", hdr.Name)
		}
		if !allowedEntry(hdr.Name) {
			return nil, fmt.Errorf("unsafe entry path in backup: %q", hdr.Name)
		}
		if extracted[hdr.Name] {
			return nil, fmt.Errorf("duplicate entry in backup: %q", hdr.Name)
		}
		target := filepath.Join(dir, filepath.FromSlash(hdr.Name))
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return nil, err
		}
		out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
		if err != nil {
			return nil, err
		}
		if _, err := io.Copy(out, tr); err != nil {
			_ = out.Close()
			return nil, err
		}
		if err := out.Close(); err != nil {
			return nil, err
		}
		extracted[hdr.Name] = true
	}
	if len(extracted) == 0 {
		return nil, fmt.Errorf("backup is empty")
	}
	return extracted, nil
}

func readManifest(path string) (Manifest, error) {
	var m Manifest
	raw, err := os.ReadFile(path)
	if err != nil {
		return m, fmt.Errorf("backup manifest missing: %w", err)
	}
	if err := json.Unmarshal(raw, &m); err != nil {
		return m, fmt.Errorf("backup manifest invalid: %w", err)
	}
	if m.Format != FormatVersion {
		return m, fmt.Errorf("unsupported backup format: %d (want %d)", m.Format, FormatVersion)
	}
	if len(m.Files) == 0 {
		return m, fmt.Errorf("backup manifest lists no files")
	}
	return m, nil
}

// verifyExtracted 校验 manifest 与解包结果：文件集合一致、sha256/size 一致、必含数据库。
func verifyExtracted(dir string, m Manifest, extracted map[string]bool) error {
	if !extracted[dbEntry] {
		return fmt.Errorf("backup is missing %s", dbEntry)
	}
	listed := map[string]bool{}
	for _, f := range m.Files {
		if !allowedEntry(f.Path) {
			return fmt.Errorf("unsafe path in manifest: %q", f.Path)
		}
		if listed[f.Path] {
			return fmt.Errorf("duplicate path in manifest: %q", f.Path)
		}
		listed[f.Path] = true
		if !extracted[f.Path] {
			return fmt.Errorf("file listed in manifest is missing: %q", f.Path)
		}
		sum, size, err := hashFile(filepath.Join(dir, filepath.FromSlash(f.Path)))
		if err != nil {
			return err
		}
		if size != f.Size {
			return fmt.Errorf("size mismatch for %q: manifest=%d actual=%d", f.Path, f.Size, size)
		}
		if sum != f.SHA256 {
			return fmt.Errorf("sha256 mismatch for %q", f.Path)
		}
	}
	for name := range extracted {
		if name == manifestName {
			continue
		}
		if !listed[name] {
			return fmt.Errorf("unexpected file in backup: %q", name)
		}
	}
	if !listed[dbEntry] {
		return fmt.Errorf("manifest does not list %s", dbEntry)
	}
	return nil
}

// moveAside 把 dataDir/name 改名为 dataDir/<target> 保留；不存在时返回空串。
func moveAside(dataDir, name, target string) (string, error) {
	src := filepath.Join(dataDir, name)
	if _, err := os.Stat(src); errors.Is(err, os.ErrNotExist) {
		return "", nil
	} else if err != nil {
		return "", err
	}
	dst := filepath.Join(dataDir, target)
	for i := 1; ; i++ {
		if _, err := os.Stat(dst); errors.Is(err, os.ErrNotExist) {
			break
		}
		dst = filepath.Join(dataDir, fmt.Sprintf("%s-%d", target, i))
	}
	if err := os.Rename(src, dst); err != nil {
		return "", fmt.Errorf("preserve existing %s: %w", name, err)
	}
	return dst, nil
}

func restoreAside(dataDir, aside, name string) error {
	if aside == "" {
		return nil
	}
	return os.Rename(aside, filepath.Join(dataDir, name))
}
