// Package store 封装 Hub 的 SQLite 存储与迁移。
package store

import (
	"database/sql"
	"embed"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

//go:embed migrations/*.sql
var migrationsFS embed.FS

var (
	ErrNotFound    = errors.New("not found")
	ErrKeyExists   = errors.New("vault key already exists")
	ErrInvalidCode = errors.New("invalid pairing code")
	ErrCodeTaken   = errors.New("pairing code already exists")
)

type Store struct {
	db *sql.DB
}

// Open 打开（必要时创建）SQLite 文件并应用尚未执行的迁移。
func Open(path string) (*Store, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, fmt.Errorf("mkdir: %w", err)
	}
	dsn := path + "?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)&_pragma=foreign_keys(1)"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("open sqlite: %w", err)
	}
	if err := db.Ping(); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("ping sqlite: %w", err)
	}
	s := &Store{db: db}
	if err := s.migrate(); err != nil {
		_ = db.Close()
		return nil, err
	}
	return s, nil

}

func (s *Store) Close() error { return s.db.Close() }

func (s *Store) migrate() error {
	if _, err := s.db.Exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
		version TEXT PRIMARY KEY,
		applied_at INTEGER NOT NULL
	)`); err != nil {
		return fmt.Errorf("create schema_migrations: %w", err)
	}
	entries, err := migrationsFS.ReadDir("migrations")
	if err != nil {
		return fmt.Errorf("read migrations: %w", err)
	}
	var names []string
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".sql") {
			names = append(names, e.Name())
		}
	}
	sort.Strings(names)
	for _, name := range names {
		var n int
		if err := s.db.QueryRow(`SELECT COUNT(*) FROM schema_migrations WHERE version = ?`, name).Scan(&n); err != nil {
			return fmt.Errorf("check migration %s: %w", name, err)
		}
		if n > 0 {
			continue
		}
		body, err := migrationsFS.ReadFile("migrations/" + name)
		if err != nil {
			return fmt.Errorf("read migration %s: %w", name, err)
		}
		tx, err := s.db.Begin()
		if err != nil {
			return fmt.Errorf("begin migration %s: %w", name, err)
		}
		if _, err := tx.Exec(string(body)); err != nil {
			_ = tx.Rollback()
			return fmt.Errorf("apply migration %s: %w", name, err)
		}
		if _, err := tx.Exec(`INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)`, name, time.Now().UnixMilli()); err != nil {
			_ = tx.Rollback()
			return fmt.Errorf("record migration %s: %w", name, err)
		}
		if err := tx.Commit(); err != nil {
			return fmt.Errorf("commit migration %s: %w", name, err)
		}
	}
	return nil
}

// ---------- vaults ----------

type Vault struct {
	VaultID    string
	CreatedAt  int64
	KdfAlg     sql.NullString
	KdfOps     sql.NullInt64
	KdfMemKib  sql.NullInt64
	KdfSalt    []byte
	WrappedKey []byte
	WrappedVer int
	KeyVersion int
}

// HasKey 报告 vault 是否已经存有数据密钥。
func (v *Vault) HasKey() bool { return len(v.WrappedKey) > 0 }

func (s *Store) CreateVault(vaultID string, createdAt int64) error {
	_, err := s.db.Exec(`INSERT INTO vaults(vault_id, created_at) VALUES (?, ?)`, vaultID, createdAt)
	if err != nil {
		return fmt.Errorf("create vault: %w", err)
	}
	return nil
}

func (s *Store) GetVault(vaultID string) (*Vault, error) {
	row := s.db.QueryRow(`SELECT vault_id, created_at, kdf_alg, kdf_ops, kdf_mem_kib, kdf_salt, wrapped_key, wrapped_ver, key_version
		FROM vaults WHERE vault_id = ?`, vaultID)
	v := &Vault{}
	err := row.Scan(&v.VaultID, &v.CreatedAt, &v.KdfAlg, &v.KdfOps, &v.KdfMemKib, &v.KdfSalt, &v.WrappedKey, &v.WrappedVer, &v.KeyVersion)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("get vault: %w", err)
	}
	return v, nil
}

// SetVaultKey 仅在 vault 尚无密钥时写入；已有密钥返回 ErrKeyExists，vault 不存在返回 ErrNotFound。
func (s *Store) SetVaultKey(vaultID, kdfAlg string, kdfOps, kdfMemKib int, kdfSalt, wrappedKey []byte, wrappedVer, keyVersion int) error {
	res, err := s.db.Exec(`UPDATE vaults SET kdf_alg = ?, kdf_ops = ?, kdf_mem_kib = ?, kdf_salt = ?, wrapped_key = ?,
		wrapped_ver = ?, key_version = ? WHERE vault_id = ? AND wrapped_key IS NULL`,
		kdfAlg, kdfOps, kdfMemKib, kdfSalt, wrappedKey, wrappedVer, keyVersion, vaultID)
	if err != nil {
		return fmt.Errorf("set vault key: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return fmt.Errorf("set vault key rows: %w", err)
	}
	if n == 1 {
		return nil
	}
	if _, err := s.GetVault(vaultID); err != nil {
		return err
	}
	return ErrKeyExists
}

// ---------- pairing codes ----------

func (s *Store) CreatePairingCode(codeHash []byte, vaultID string, createdAt, expiresAt int64) error {
	_, err := s.db.Exec(`INSERT INTO pairing_codes(code_hash, vault_id, created_at, expires_at) VALUES (?, ?, ?, ?)`,
		codeHash, vaultID, createdAt, expiresAt)
	if err != nil {
		if strings.Contains(err.Error(), "UNIQUE constraint failed") {
			return ErrCodeTaken
		}
		return fmt.Errorf("create pairing code: %w", err)
	}
	return nil
}

// ConsumePairingCode 原子地消费一个未使用且未过期的配对码，返回所属 vault_id。
func (s *Store) ConsumePairingCode(codeHash []byte, nowMs int64) (string, error) {
	var vaultID string
	err := s.db.QueryRow(`UPDATE pairing_codes SET used_at = ?
		WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?
		RETURNING vault_id`, nowMs, codeHash, nowMs).Scan(&vaultID)
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrInvalidCode
	}
	if err != nil {
		return "", fmt.Errorf("consume pairing code: %w", err)
	}
	return vaultID, nil
}

// ---------- devices ----------

type Device struct {
	DeviceID   string
	VaultID    string
	TokenHash  []byte
	CreatedAt  int64
	LastSeenAt sql.NullInt64
	RevokedAt  sql.NullInt64
}

func (s *Store) CreateDevice(deviceID, vaultID string, tokenHash []byte, createdAt int64) error {
	_, err := s.db.Exec(`INSERT INTO devices(device_id, vault_id, token_hash, created_at) VALUES (?, ?, ?, ?)`,
		deviceID, vaultID, tokenHash, createdAt)
	if err != nil {
		return fmt.Errorf("create device: %w", err)
	}
	return nil
}

func (s *Store) FindDeviceByTokenHash(tokenHash []byte) (*Device, error) {
	row := s.db.QueryRow(`SELECT device_id, vault_id, token_hash, created_at, last_seen_at, revoked_at
		FROM devices WHERE token_hash = ?`, tokenHash)
	d := &Device{}
	err := row.Scan(&d.DeviceID, &d.VaultID, &d.TokenHash, &d.CreatedAt, &d.LastSeenAt, &d.RevokedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("find device: %w", err)
	}
	return d, nil
}

func (s *Store) RevokeDevice(deviceID string, nowMs int64) (int64, error) {
	res, err := s.db.Exec(`UPDATE devices SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL`, nowMs, deviceID)
	if err != nil {
		return 0, fmt.Errorf("revoke device: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return 0, fmt.Errorf("revoke device rows: %w", err)
	}
	return n, nil
}

func (s *Store) TouchDevice(deviceID string, nowMs int64) error {
	_, err := s.db.Exec(`UPDATE devices SET last_seen_at = ? WHERE device_id = ?`, nowMs, deviceID)
	if err != nil {
		return fmt.Errorf("touch device: %w", err)
	}
	return nil
}
