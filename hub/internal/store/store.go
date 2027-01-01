// Package store 封装 Hub 的 SQLite 存储与迁移。
package store

import (
	"context"
	"database/sql"
	"embed"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	_ "modernc.org/sqlite"
)

//go:embed migrations/*.sql
var migrationsFS embed.FS

var (
	ErrNotFound          = errors.New("not found")
	ErrKeyExists         = errors.New("vault key already exists")
	ErrInvalidCode       = errors.New("invalid pairing code")
	ErrCodeTaken         = errors.New("pairing code already exists")
	ErrInvalidVaultName  = errors.New("invalid vault name")
	ErrInvalidDeviceName = errors.New("invalid device name")
)

type Store struct {
	db *sql.DB
}

// Open 打开（必要时创建）SQLite 文件并应用尚未执行的迁移。
func Open(path string) (*Store, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, fmt.Errorf("mkdir: %w", err)
	}
	// _txlock=immediate：事务一开始就拿写锁（配合 busy_timeout 排队等待），
	// 避免 deferred 事务读后升级写时直接 SQLITE_BUSY（busy_timeout 不生效）。
	dsn := path + "?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)&_pragma=foreign_keys(1)&_txlock=immediate"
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

// Ping 检查数据库连通性（/readyz 用）。
func (s *Store) Ping(ctx context.Context) error {
	return s.db.PingContext(ctx)
}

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
	Name       string
	CreatedAt  int64
	KdfAlg     sql.NullString
	KdfOps     sql.NullInt64
	KdfMemKib  sql.NullInt64
	KdfSalt    []byte
	WrappedKey []byte
	WrappedVer int
	KeyVersion int
	// CrdtEnabled 是 vault 级协同编辑开关，由 Hub 保存、各设备共享。
	CrdtEnabled bool
}

// HasKey 报告 vault 是否已经存有数据密钥。
func (v *Vault) HasKey() bool { return len(v.WrappedKey) > 0 }

// vaultNameMaxRunes 限制 vault 名称长度：它只是管理界面的识别标签，不需要很长。
const vaultNameMaxRunes = 64

// NormalizeVaultName 校验并规整 vault 名称：去首尾空白、禁止控制字符、最长 64 个字符。
// 名称是可选的识别标签，协议与插件仍只用 vault_id，因此允许为空串。
func NormalizeVaultName(raw string) (string, error) {
	name := strings.TrimSpace(raw)
	if utf8.RuneCountInString(name) > vaultNameMaxRunes {
		return "", ErrInvalidVaultName
	}
	for _, r := range name {
		if r < 0x20 || r == 0x7f {
			return "", ErrInvalidVaultName
		}
	}
	return name, nil
}

// CreateVault 新建 vault；name 需已通过 NormalizeVaultName 规整（空串表示未命名）。
func (s *Store) CreateVault(vaultID, name string, createdAt int64) error {
	_, err := s.db.Exec(`INSERT INTO vaults(vault_id, name, created_at) VALUES (?, ?, ?)`, vaultID, name, createdAt)
	if err != nil {
		return fmt.Errorf("create vault: %w", err)
	}
	return nil
}

// RenameVault 修改 vault 名称；name 需已通过 NormalizeVaultName 规整。vault 不存在返回 ErrNotFound。
func (s *Store) RenameVault(vaultID, name string) error {
	if _, err := s.db.Exec(`UPDATE vaults SET name = ? WHERE vault_id = ?`, name, vaultID); err != nil {
		return fmt.Errorf("rename vault: %w", err)
	}
	if _, err := s.GetVault(vaultID); err != nil {
		return err
	}
	return nil
}

// SetVaultCrdtEnabled 设置 vault 级协同编辑开关；vault 不存在返回 ErrNotFound。
func (s *Store) SetVaultCrdtEnabled(vaultID string, enabled bool) error {
	value := 0
	if enabled {
		value = 1
	}
	if _, err := s.db.Exec(`UPDATE vaults SET crdt_enabled = ? WHERE vault_id = ?`, value, vaultID); err != nil {
		return fmt.Errorf("set vault crdt enabled: %w", err)
	}
	if _, err := s.GetVault(vaultID); err != nil {
		return err
	}
	return nil
}

func (s *Store) GetVault(vaultID string) (*Vault, error) {
	row := s.db.QueryRow(`SELECT vault_id, name, created_at, kdf_alg, kdf_ops, kdf_mem_kib, kdf_salt, wrapped_key, wrapped_ver, key_version, crdt_enabled
		FROM vaults WHERE vault_id = ?`, vaultID)
	v := &Vault{}
	err := row.Scan(&v.VaultID, &v.Name, &v.CreatedAt, &v.KdfAlg, &v.KdfOps, &v.KdfMemKib, &v.KdfSalt, &v.WrappedKey, &v.WrappedVer, &v.KeyVersion, &v.CrdtEnabled)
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

// CreatePairingCode 登记配对码：codeHash 用于兑换校验，code 是明文，供管理页在有效期内再次查看。
func (s *Store) CreatePairingCode(codeHash []byte, code, vaultID string, createdAt, expiresAt int64) error {
	_, err := s.db.Exec(`INSERT INTO pairing_codes(code_hash, code, vault_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)`,
		codeHash, code, vaultID, createdAt, expiresAt)
	if err != nil {
		if strings.Contains(err.Error(), "UNIQUE constraint failed") {
			return ErrCodeTaken
		}
		return fmt.Errorf("create pairing code: %w", err)
	}
	return nil
}

// ConsumePairingCode 原子地消费一个未使用且未过期的配对码，返回所属 vault_id；同时清空明文。
func (s *Store) ConsumePairingCode(codeHash []byte, nowMs int64) (string, error) {
	var vaultID string
	err := s.db.QueryRow(`UPDATE pairing_codes SET used_at = ?, code = ''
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
	DeviceID  string
	VaultID   string
	TokenHash []byte
	// Name 是设备上报的展示名（最多 64 个字符，可为空）。
	Name       string
	CreatedAt  int64
	LastSeenAt sql.NullInt64
	RevokedAt  sql.NullInt64
	// ExpiresAt 是设备令牌的到期时间（毫秒）；NULL 表示永不过期。
	ExpiresAt sql.NullInt64
	// DisabledAt 是设备被禁用的时间（毫秒）；NULL 表示未禁用。禁用可逆。
	DisabledAt sql.NullInt64
}

func (s *Store) CreateDevice(deviceID, vaultID string, tokenHash []byte, createdAt int64, expiresAt sql.NullInt64) error {
	_, err := s.db.Exec(`INSERT INTO devices(device_id, vault_id, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?)`,
		deviceID, vaultID, tokenHash, createdAt, expiresAt)
	if err != nil {
		return fmt.Errorf("create device: %w", err)
	}
	return nil
}

func (s *Store) FindDeviceByTokenHash(tokenHash []byte) (*Device, error) {
	row := s.db.QueryRow(`SELECT device_id, vault_id, token_hash, name, created_at, last_seen_at, revoked_at, expires_at, disabled_at
		FROM devices WHERE token_hash = ?`, tokenHash)
	d := &Device{}
	err := row.Scan(&d.DeviceID, &d.VaultID, &d.TokenHash, &d.Name, &d.CreatedAt, &d.LastSeenAt, &d.RevokedAt, &d.ExpiresAt, &d.DisabledAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("find device: %w", err)
	}
	return d, nil
}

// GetDevice 按设备 ID 读取设备记录。
func (s *Store) GetDevice(deviceID string) (*Device, error) {
	row := s.db.QueryRow(`SELECT device_id, vault_id, token_hash, name, created_at, last_seen_at, revoked_at, expires_at, disabled_at
		FROM devices WHERE device_id = ?`, deviceID)
	d := &Device{}
	err := row.Scan(&d.DeviceID, &d.VaultID, &d.TokenHash, &d.Name, &d.CreatedAt, &d.LastSeenAt, &d.RevokedAt, &d.ExpiresAt, &d.DisabledAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("get device: %w", err)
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

// DisableDevice 禁用设备（可逆），返回受影响行数；已吊销或已禁用的设备不受影响。
func (s *Store) DisableDevice(deviceID string, nowMs int64) (int64, error) {
	res, err := s.db.Exec(`UPDATE devices SET disabled_at = ? WHERE device_id = ? AND revoked_at IS NULL AND disabled_at IS NULL`, nowMs, deviceID)
	if err != nil {
		return 0, fmt.Errorf("disable device: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return 0, fmt.Errorf("disable device rows: %w", err)
	}
	return n, nil
}

// EnableDevice 解除禁用，返回受影响行数；未禁用的设备不受影响。
func (s *Store) EnableDevice(deviceID string) (int64, error) {
	res, err := s.db.Exec(`UPDATE devices SET disabled_at = NULL WHERE device_id = ? AND revoked_at IS NULL AND disabled_at IS NOT NULL`, deviceID)
	if err != nil {
		return 0, fmt.Errorf("enable device: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return 0, fmt.Errorf("enable device rows: %w", err)
	}
	return n, nil
}

// DeleteDevice 删除设备记录及其同步状态行，返回受影响行数。
func (s *Store) DeleteDevice(deviceID string) (int64, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return 0, fmt.Errorf("delete device begin: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.Exec(`DELETE FROM device_status WHERE device_id = ?`, deviceID); err != nil {
		return 0, fmt.Errorf("delete device status: %w", err)
	}
	res, err := tx.Exec(`DELETE FROM devices WHERE device_id = ?`, deviceID)
	if err != nil {
		return 0, fmt.Errorf("delete device: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return 0, fmt.Errorf("delete device rows: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return 0, fmt.Errorf("delete device commit: %w", err)
	}
	return n, nil
}

// DeleteInvalidDevices 删除全部已吊销与已过期的设备（ttlDays=0 表示不按过期判断），
// 返回被删除设备的 ID 与所属 vault，便于调用方断开在线连接。
func (s *Store) DeleteInvalidDevices(nowMs int64, ttlDays int) ([]Device, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return nil, fmt.Errorf("delete invalid devices begin: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	rows, err := tx.Query(`SELECT device_id, vault_id FROM devices
		WHERE revoked_at IS NOT NULL OR (? > 0 AND expires_at IS NOT NULL AND expires_at <= ?)`, ttlDays, nowMs)
	if err != nil {
		return nil, fmt.Errorf("list invalid devices: %w", err)
	}
	var out []Device
	for rows.Next() {
		var d Device
		if err := rows.Scan(&d.DeviceID, &d.VaultID); err != nil {
			_ = rows.Close()
			return nil, fmt.Errorf("scan invalid device: %w", err)
		}
		out = append(out, d)
	}
	if err := rows.Close(); err != nil {
		return nil, fmt.Errorf("close invalid devices: %w", err)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate invalid devices: %w", err)
	}
	for _, d := range out {
		if _, err := tx.Exec(`DELETE FROM device_status WHERE device_id = ?`, d.DeviceID); err != nil {
			return nil, fmt.Errorf("delete device status: %w", err)
		}
		if _, err := tx.Exec(`DELETE FROM devices WHERE device_id = ?`, d.DeviceID); err != nil {
			return nil, fmt.Errorf("delete device: %w", err)
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, fmt.Errorf("delete invalid devices commit: %w", err)
	}
	return out, nil
}

func (s *Store) TouchDevice(deviceID string, nowMs int64) error {
	_, err := s.db.Exec(`UPDATE devices SET last_seen_at = ? WHERE device_id = ?`, nowMs, deviceID)
	if err != nil {
		return fmt.Errorf("touch device: %w", err)
	}
	return nil
}

// SetDeviceExpiry 设置未吊销设备的令牌到期时间（NULL 表示永不过期），返回受影响行数。
func (s *Store) SetDeviceExpiry(deviceID string, expiresAt sql.NullInt64) (int64, error) {
	res, err := s.db.Exec(`UPDATE devices SET expires_at = ? WHERE device_id = ? AND revoked_at IS NULL`, expiresAt, deviceID)
	if err != nil {
		return 0, fmt.Errorf("set device expiry: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return 0, fmt.Errorf("set device expiry rows: %w", err)
	}
	return n, nil
}

// ---------- admin 查询与清理 ----------

// VaultSummary 是 vault 管理列表的条目：vault 本体 + 关联数量。
type VaultSummary struct {
	Vault           Vault
	Devices         int
	ActiveDevices   int
	PendingPairings int
}

// ListVaults 列出全部 vault 及设备/待用配对码数量（管理 CLI 用）。
func (s *Store) ListVaults(nowMs int64) ([]VaultSummary, error) {
	rows, err := s.db.Query(`SELECT v.vault_id, v.name, v.created_at, v.kdf_alg, v.kdf_ops, v.kdf_mem_kib, v.kdf_salt, v.wrapped_key,
		v.wrapped_ver, v.key_version, v.crdt_enabled,
		(SELECT COUNT(*) FROM devices d WHERE d.vault_id = v.vault_id),
		(SELECT COUNT(*) FROM devices d WHERE d.vault_id = v.vault_id AND d.revoked_at IS NULL AND d.disabled_at IS NULL),
		(SELECT COUNT(*) FROM pairing_codes p WHERE p.vault_id = v.vault_id AND p.used_at IS NULL AND p.expires_at > ?)
		FROM vaults v ORDER BY v.created_at, v.vault_id`, nowMs)
	if err != nil {
		return nil, fmt.Errorf("list vaults: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var out []VaultSummary
	for rows.Next() {
		var it VaultSummary
		if err := rows.Scan(&it.Vault.VaultID, &it.Vault.Name, &it.Vault.CreatedAt, &it.Vault.KdfAlg, &it.Vault.KdfOps, &it.Vault.KdfMemKib,
			&it.Vault.KdfSalt, &it.Vault.WrappedKey, &it.Vault.WrappedVer, &it.Vault.KeyVersion, &it.Vault.CrdtEnabled,
			&it.Devices, &it.ActiveDevices, &it.PendingPairings); err != nil {
			return nil, fmt.Errorf("scan vault: %w", err)
		}
		out = append(out, it)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("list vaults: %w", err)
	}
	return out, nil
}

// PairingCode 是一条配对码记录：哈希用于兑换校验；明文只保留到被消费或过期，之后由 GC 清空。
type PairingCode struct {
	CodeHash  []byte
	Code      string
	VaultID   string
	CreatedAt int64
	ExpiresAt int64
	UsedAt    sql.NullInt64
}

// ListPairingCodes 列出配对码；vaultID 为空串表示全部 vault。
func (s *Store) ListPairingCodes(vaultID string) ([]PairingCode, error) {
	rows, err := s.db.Query(`SELECT code_hash, code, vault_id, created_at, expires_at, used_at FROM pairing_codes
		WHERE (? = '' OR vault_id = ?) ORDER BY created_at, code_hash`, vaultID, vaultID)
	if err != nil {
		return nil, fmt.Errorf("list pairing codes: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var out []PairingCode
	for rows.Next() {
		var c PairingCode
		if err := rows.Scan(&c.CodeHash, &c.Code, &c.VaultID, &c.CreatedAt, &c.ExpiresAt, &c.UsedAt); err != nil {
			return nil, fmt.Errorf("scan pairing code: %w", err)
		}
		out = append(out, c)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("list pairing codes: %w", err)
	}
	return out, nil
}

// ListDevices 列出设备；vaultID 为空串表示全部 vault。
func (s *Store) ListDevices(vaultID string) ([]Device, error) {
	rows, err := s.db.Query(`SELECT device_id, vault_id, token_hash, name, created_at, last_seen_at, revoked_at, expires_at, disabled_at
		FROM devices WHERE (? = '' OR vault_id = ?) ORDER BY created_at, device_id`, vaultID, vaultID)
	if err != nil {
		return nil, fmt.Errorf("list devices: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var out []Device
	for rows.Next() {
		var d Device
		if err := rows.Scan(&d.DeviceID, &d.VaultID, &d.TokenHash, &d.Name, &d.CreatedAt, &d.LastSeenAt, &d.RevokedAt, &d.ExpiresAt, &d.DisabledAt); err != nil {
			return nil, fmt.Errorf("scan device: %w", err)
		}
		out = append(out, d)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("list devices: %w", err)
	}
	return out, nil
}

// DeleteCounts 是删除 vault 时一并清理的从属记录行数。
type DeleteCounts struct {
	Devices         int64
	DeviceStatuses  int64
	PairingCodes    int64
	Files           int64
	Revisions       int64
	RevisionParents int64
	RevisionChunks  int64
	Blobs           int64
	Events          int64
	DocUpdates      int64
	DocSnapshots    int64
}

// DeleteVault 在一个事务里删除 vault 及其全部从属数据（密钥包裹、设备、配对码、
// 文件/修订/修订父子关系、blob 元数据、事件）。vault 不存在返回 ErrNotFound。
// 注意：blob 磁盘文件（M2 起由 blob 存储写入）不在此处删除，需随数据目录一并清理。
func (s *Store) DeleteVault(vaultID string) (DeleteCounts, error) {
	var c DeleteCounts
	tx, err := s.db.Begin()
	if err != nil {
		return c, fmt.Errorf("begin delete vault: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	var existing int
	if err := tx.QueryRow(`SELECT COUNT(*) FROM vaults WHERE vault_id = ?`, vaultID).Scan(&existing); err != nil {
		return c, fmt.Errorf("check vault: %w", err)
	}
	if existing == 0 {
		return c, ErrNotFound
	}
	exec := func(q string) (int64, error) {
		res, err := tx.Exec(q, vaultID)
		if err != nil {
			return 0, err
		}
		return res.RowsAffected()
	}
	steps := []struct {
		dest *int64
		q    string
	}{
		{&c.RevisionParents, `DELETE FROM revision_parents WHERE rev_id IN (SELECT rev_id FROM revisions WHERE vault_id = ?)`},
		{&c.RevisionChunks, `DELETE FROM revision_chunks WHERE rev_id IN (SELECT rev_id FROM revisions WHERE vault_id = ?)`},
		{&c.DocUpdates, `DELETE FROM doc_updates WHERE vault_id = ?`},
		{&c.DocSnapshots, `DELETE FROM doc_snapshots WHERE vault_id = ?`},
		{&c.Events, `DELETE FROM events WHERE vault_id = ?`},
		{&c.Blobs, `DELETE FROM blobs WHERE vault_id = ?`},
		{&c.Revisions, `DELETE FROM revisions WHERE vault_id = ?`},
		{&c.Files, `DELETE FROM files WHERE vault_id = ?`},
		{&c.PairingCodes, `DELETE FROM pairing_codes WHERE vault_id = ?`},
		{&c.DeviceStatuses, `DELETE FROM device_status WHERE vault_id = ?`},
		{&c.Devices, `DELETE FROM devices WHERE vault_id = ?`},
	}
	for _, step := range steps {
		n, err := exec(step.q)
		if err != nil {
			return c, fmt.Errorf("delete vault data: %w", err)
		}
		*step.dest = n
	}
	if _, err := exec(`DELETE FROM vaults WHERE vault_id = ?`); err != nil {
		return c, fmt.Errorf("delete vault: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return c, fmt.Errorf("commit delete vault: %w", err)
	}
	return c, nil
}

// ---------- 保留策略与 GC ----------

const dayMillis = int64(24 * time.Hour / time.Millisecond)

// RetentionPolicy 描述修订保留策略（对应 config.retention）。
// WindowDays/MaxRevisionsPerFile <= 0 表示该项不设限。
// BlobGraceHours 是孤儿 blob（refcount=0）的保护小时数：创建时间晚于 now-grace 的不删。
// DocGraceHours 是 CRDT 文档层清理宽限期（小时）：只删已被最新快照覆盖且早于 now-grace 的 doc_updates
// 与超期的旧 doc_snapshots（每文件最新快照恒保留）；<= 0 表示不清理该文档层。
type RetentionPolicy struct {
	WindowDays          int
	MaxRevisionsPerFile int
	BlobGraceHours      int
	DocGraceHours       int
}

// EventsPolicy 描述事件保留策略（对应 config.events）。<= 0 表示不设限。
type EventsPolicy struct {
	RetentionDays     int
	MaxEventsPerVault int
}

// GCCounts 是一次 GC 清理的记录行数。
type GCCounts struct {
	Revisions       int64
	RevisionParents int64
	RevisionChunks  int64
	Blobs           int64
	Events          int64
	DocUpdates      int64
	DocSnapshots    int64
}
