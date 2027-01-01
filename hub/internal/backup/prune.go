package backup

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// PruneOptions 控制一次备份目录清理。
type PruneOptions struct {
	// DryRun 为 true 时只统计将被删除的备份，不实际删除文件。
	DryRun bool
}

// PruneResult 汇总一次 data/backups 清理的结果。
type PruneResult struct {
	// Removed 是被删除的备份文件名（DryRun 下为将被删除的文件名）。
	Removed      []string
	RemovedBytes int64
	// Kept 是清理后仍保留的备份份数。
	Kept int
	// Failed 是删除失败的文件数。
	Failed int
}

type pruneEntry struct {
	name string
	at   time.Time
	size int64
}

const backupNameTimeLayout = "20060102-150405"

// backupNameTime 从 backup-YYYYMMDD-HHMMSS*.tar.gz 的名称里解析 UTC 时间；
// 上传的备份名不含时间戳时返回 false，由调用方回退到文件修改时间。
func backupNameTime(name string) (time.Time, bool) {
	base := strings.TrimSuffix(name, ".tar.gz")
	if !strings.HasPrefix(base, "backup-") {
		return time.Time{}, false
	}
	rest := base[len("backup-"):]
	if len(rest) < len(backupNameTimeLayout) {
		return time.Time{}, false
	}
	t, err := time.ParseInLocation(backupNameTimeLayout, rest[:len(backupNameTimeLayout)], time.UTC)
	if err != nil {
		return time.Time{}, false
	}
	return t, true
}

// Prune 按保留策略清理 dataDir/backups 下的备份包。
//
// 规则：按时间从最旧的开始删；keepDays>0 时删除早于 now-keepDays 的备份，
// keepMax>0 时删除多出 keepMax 份的最旧备份；最新一份备份与待执行恢复请求
// 引用的备份始终保留。两项都 <=0 时不删除任何文件。
func Prune(dataDir string, keepDays, keepMax int, now time.Time, opts PruneOptions) (PruneResult, error) {
	var res PruneResult
	dir := filepath.Join(dataDir, "backups")
	entries, err := os.ReadDir(dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return res, nil
		}
		return res, fmt.Errorf("read backups dir: %w", err)
	}

	// 待恢复请求读不出来时宁可不动手，避免删掉恢复要用的备份。
	pending, err := PendingRestore(dataDir)
	if err != nil {
		return res, fmt.Errorf("read pending restore: %w", err)
	}
	pendingName := ""
	if pending != nil {
		pendingName = pending.Backup
	}

	var items []pruneEntry
	for _, entry := range entries {
		if entry.IsDir() || !ValidBackupName(entry.Name()) {
			continue
		}
		info, err := entry.Info()
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		at, ok := backupNameTime(entry.Name())
		if !ok {
			at = info.ModTime().UTC()
		}
		items = append(items, pruneEntry{name: entry.Name(), at: at, size: info.Size()})
	}
	res.Kept = len(items)
	if len(items) == 0 || (keepDays <= 0 && keepMax <= 0) {
		return res, nil
	}

	sort.Slice(items, func(i, j int) bool {
		if !items[i].at.Equal(items[j].at) {
			return items[i].at.Before(items[j].at)
		}
		return items[i].name < items[j].name
	})

	removed := 0
	for i := 0; i < len(items)-1; i++ { // 最新一份永远保留
		it := items[i]
		if it.name == pendingName {
			continue
		}
		remaining := len(items) - removed
		expired := keepDays > 0 && now.Sub(it.at) > time.Duration(keepDays)*24*time.Hour
		over := keepMax > 0 && remaining > keepMax
		if !expired && !over {
			continue
		}
		if !opts.DryRun {
			if err := os.Remove(filepath.Join(dir, it.name)); err != nil {
				res.Failed++
				continue
			}
		}
		removed++
		res.Removed = append(res.Removed, it.name)
		res.RemovedBytes += it.size
		res.Kept = len(items) - removed
	}
	return res, nil
}
