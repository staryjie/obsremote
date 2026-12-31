// Package blob 负责密文块的落盘、读取与清理。
// 布局：<root>/<vault_id>/<blob_id[:2]>/<blob_id>；blob_id 为 32 位小写 hex。
package blob

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
)

var (
	// ErrInvalidID 表示 vault_id 或 blob_id 的格式不满足落盘要求（防目录穿越）。
	ErrInvalidID = errors.New("invalid blob id")
	// ErrNotFound 表示密文文件不存在。
	ErrNotFound = errors.New("blob not found")
)

var (
	vaultIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
	blobIDPattern  = regexp.MustCompile(`^[0-9a-f]{32}$`)
	shardPattern   = regexp.MustCompile(`^[0-9a-f]{2}$`)
)

// FileInfo 是根目录下扫描到的一个密文文件。
type FileInfo struct {
	VaultID string
	BlobID  string
	Size    int64
}

// Store 管理某个根目录下的密文文件集合。
type Store struct {
	root string
	// mu 让“检查是否存在 → 写临时文件 → rename”串行化，
	// 否则并发 Put 同一 blob 时多个调用都会报告 created=true。
	mu sync.Mutex
}

// Open 创建（必要时）blob 根目录。
func Open(root string) (*Store, error) {
	if err := os.MkdirAll(root, 0o700); err != nil {
		return nil, fmt.Errorf("mkdir blob root: %w", err)
	}
	return &Store{root: root}, nil
}

func validateIDs(vaultID, blobID string) error {
	if !vaultIDPattern.MatchString(vaultID) || !blobIDPattern.MatchString(blobID) {
		return ErrInvalidID
	}
	return nil
}

func (s *Store) pathFor(vaultID, blobID string) string {
	return filepath.Join(s.root, vaultID, blobID[:2], blobID)
}

// Put 写入密文。目标已存在时直接返回 created=false（幂等，不覆盖已有密文）。
// 写入采用临时文件 + fsync + rename，保证读不到半截文件。
func (s *Store) Put(vaultID, blobID string, data []byte) (created bool, err error) {
	if err := validateIDs(vaultID, blobID); err != nil {
		return false, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	target := s.pathFor(vaultID, blobID)
	if _, err := os.Stat(target); err == nil {
		return false, nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return false, fmt.Errorf("stat blob: %w", err)
	}

	if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
		return false, fmt.Errorf("mkdir blob dir: %w", err)
	}
	tmp, err := os.CreateTemp(filepath.Dir(target), ".tmp-*")
	if err != nil {
		return false, fmt.Errorf("create temp blob: %w", err)
	}
	tmpName := tmp.Name()
	cleanup := func() {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
	}
	if _, err := tmp.Write(data); err != nil {
		cleanup()
		return false, fmt.Errorf("write temp blob: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		cleanup()
		return false, fmt.Errorf("sync temp blob: %w", err)
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return false, fmt.Errorf("close temp blob: %w", err)
	}
	if err := os.Rename(tmpName, target); err != nil {
		_ = os.Remove(tmpName)
		// 并发写入同一 blob：对方先落盘时视为已存在。
		if _, statErr := os.Stat(target); statErr == nil {
			return false, nil
		}
		return false, fmt.Errorf("rename blob: %w", err)
	}
	return true, nil
}

// Get 读取密文；不存在返回 ErrNotFound。
func (s *Store) Get(vaultID, blobID string) ([]byte, error) {
	if err := validateIDs(vaultID, blobID); err != nil {
		return nil, err
	}
	data, err := os.ReadFile(s.pathFor(vaultID, blobID))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, ErrNotFound
		}
		return nil, fmt.Errorf("read blob: %w", err)
	}
	return data, nil
}

// Stat 返回密文字节数；不存在返回 ErrNotFound。
func (s *Store) Stat(vaultID, blobID string) (int64, error) {
	if err := validateIDs(vaultID, blobID); err != nil {
		return 0, err
	}
	info, err := os.Stat(s.pathFor(vaultID, blobID))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return 0, ErrNotFound
		}
		return 0, fmt.Errorf("stat blob: %w", err)
	}
	return info.Size(), nil
}

// Delete 删除单个密文；不存在视为成功。
func (s *Store) Delete(vaultID, blobID string) error {
	if err := validateIDs(vaultID, blobID); err != nil {
		return err
	}
	if err := os.Remove(s.pathFor(vaultID, blobID)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("delete blob: %w", err)
	}
	return nil
}

// RemoveVault 删除整个 vault 的密文目录（vault delete 用）。
func (s *Store) RemoveVault(vaultID string) error {
	if !vaultIDPattern.MatchString(vaultID) {
		return ErrInvalidID
	}
	if err := os.RemoveAll(filepath.Join(s.root, vaultID)); err != nil {
		return fmt.Errorf("remove vault blobs: %w", err)
	}
	return nil
}

// List 扫描根目录，返回所有符合布局的密文文件（忽略临时文件与不合法命名的条目）。
func (s *Store) List() ([]FileInfo, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	vaults, err := os.ReadDir(s.root)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, fmt.Errorf("read blob root: %w", err)
	}
	var out []FileInfo
	for _, v := range vaults {
		if !v.IsDir() || !vaultIDPattern.MatchString(v.Name()) {
			continue
		}
		shards, err := os.ReadDir(filepath.Join(s.root, v.Name()))
		if err != nil {
			return nil, fmt.Errorf("read blob vault %s: %w", v.Name(), err)
		}
		for _, sh := range shards {
			if !sh.IsDir() || !shardPattern.MatchString(sh.Name()) {
				continue
			}
			files, err := os.ReadDir(filepath.Join(s.root, v.Name(), sh.Name()))
			if err != nil {
				return nil, fmt.Errorf("read blob shard %s/%s: %w", v.Name(), sh.Name(), err)
			}
			for _, f := range files {
				if !f.Type().IsRegular() || !blobIDPattern.MatchString(f.Name()) || !strings.HasPrefix(f.Name(), sh.Name()) {
					continue
				}
				info, err := f.Info()
				if err != nil {
					return nil, fmt.Errorf("stat blob %s/%s: %w", v.Name(), f.Name(), err)
				}
				out = append(out, FileInfo{VaultID: v.Name(), BlobID: f.Name(), Size: info.Size()})
			}
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].VaultID != out[j].VaultID {
			return out[i].VaultID < out[j].VaultID
		}
		return out[i].BlobID < out[j].BlobID
	})
	return out, nil
}
