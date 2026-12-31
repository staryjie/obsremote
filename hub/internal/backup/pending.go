package backup

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"time"
)

const (
	// RestoreRequestFile 是 dataDir 下「待执行的恢复请求」文件名。
	RestoreRequestFile = "restore-request.json"
	// RestoreResultFile 是 dataDir 下「最近一次启动时恢复结果」文件名。
	RestoreResultFile = "restore-result.json"
)

var backupNamePattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]*\.tar\.gz$`)

// ValidBackupName 判断备份文件名是否合法（只允许单层文件名，不允许路径分隔符）。
func ValidBackupName(name string) bool { return backupNamePattern.MatchString(name) }

// RestoreRequest 记录通过管理页登记的待恢复请求。
type RestoreRequest struct {
	Backup      string `json:"backup"`
	RequestedAt string `json:"requestedAt"`
}

// RestoreResult 记录 Hub 启动时执行待恢复请求的结果。
type RestoreResult struct {
	OK        bool            `json:"ok"`
	Backup    string          `json:"backup"`
	AppliedAt string          `json:"appliedAt"`
	Summary   *RestoreSummary `json:"summary,omitempty"`
	Error     string          `json:"error,omitempty"`
}

// RequestRestore 校验备份并登记恢复请求；实际替换在 Hub 下次启动、打开数据库之前执行。
func RequestRestore(dataDir, backupName string, now time.Time) (RestoreRequest, error) {
	if !ValidBackupName(backupName) {
		return RestoreRequest{}, fmt.Errorf("invalid backup name: %q", backupName)
	}
	absData, err := filepath.Abs(dataDir)
	if err != nil {
		return RestoreRequest{}, fmt.Errorf("resolve data dir: %w", err)
	}
	inPath := filepath.Join(absData, "backups", backupName)
	info, err := os.Stat(inPath)
	if err != nil || !info.Mode().IsRegular() {
		return RestoreRequest{}, fmt.Errorf("backup not found: %s", backupName)
	}
	if _, err := Validate(absData, inPath); err != nil {
		return RestoreRequest{}, fmt.Errorf("validate backup: %w", err)
	}
	req := RestoreRequest{Backup: backupName, RequestedAt: now.UTC().Format(time.RFC3339)}
	raw, err := json.MarshalIndent(req, "", "  ")
	if err != nil {
		return RestoreRequest{}, err
	}
	if err := writeFileAtomic(filepath.Join(absData, RestoreRequestFile), raw); err != nil {
		return RestoreRequest{}, fmt.Errorf("write restore request: %w", err)
	}
	return req, nil
}

// PendingRestore 读取待执行的恢复请求；没有时返回 nil, nil。
func PendingRestore(dataDir string) (*RestoreRequest, error) {
	raw, err := os.ReadFile(filepath.Join(dataDir, RestoreRequestFile))
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var req RestoreRequest
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, fmt.Errorf("parse restore request: %w", err)
	}
	return &req, nil
}

// CancelPendingRestore 删除待执行的恢复请求（没有时视为成功）。
func CancelPendingRestore(dataDir string) error {
	err := os.Remove(filepath.Join(dataDir, RestoreRequestFile))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

// LastRestoreResult 读取最近一次启动时恢复的结果；没有时返回 nil, nil。
func LastRestoreResult(dataDir string) (*RestoreResult, error) {
	raw, err := os.ReadFile(filepath.Join(dataDir, RestoreResultFile))
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var res RestoreResult
	if err := json.Unmarshal(raw, &res); err != nil {
		return nil, fmt.Errorf("parse restore result: %w", err)
	}
	return &res, nil
}

// ApplyPendingRestore 执行登记的恢复请求（应在 Hub 启动、打开数据库之前调用）。
// 无论成功失败都会记录结果并移除请求；失败时 Restore 自身会保留旧数据，返回错误供调用方记日志。
func ApplyPendingRestore(dataDir string, now time.Time) (*RestoreResult, error) {
	req, err := PendingRestore(dataDir)
	if err != nil {
		return nil, err
	}
	if req == nil {
		return nil, nil
	}
	result := RestoreResult{Backup: req.Backup, AppliedAt: now.UTC().Format(time.RFC3339)}
	var applyErr error
	if !ValidBackupName(req.Backup) {
		applyErr = fmt.Errorf("invalid backup name: %q", req.Backup)
	} else if sum, err := Restore(dataDir, filepath.Join(dataDir, "backups", req.Backup), now); err != nil {
		applyErr = err
	} else {
		result.OK = true
		result.Summary = &sum
	}
	if applyErr != nil {
		result.Error = applyErr.Error()
	}
	raw, err := json.MarshalIndent(result, "", "  ")
	if err == nil {
		if werr := writeFileAtomic(filepath.Join(dataDir, RestoreResultFile), raw); werr != nil {
			err = fmt.Errorf("write restore result: %w", werr)
		}
	}
	_ = os.Remove(filepath.Join(dataDir, RestoreRequestFile))
	if applyErr != nil {
		return &result, applyErr
	}
	return &result, err
}

func writeFileAtomic(path string, data []byte) error {
	dir := filepath.Dir(path)
	tmp, err := os.CreateTemp(dir, ".tmp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer func() { _ = os.Remove(tmpName) }()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	_ = tmp.Chmod(0o644)
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmpName, path)
}
