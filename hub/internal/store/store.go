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
	rows, err := s.db.Query(`SELECT v.vault_id, v.created_at, v.kdf_alg, v.kdf_ops, v.kdf_mem_kib, v.kdf_salt, v.wrapped_key,
		v.wrapped_ver, v.key_version,
		(SELECT COUNT(*) FROM devices d WHERE d.vault_id = v.vault_id),
		(SELECT COUNT(*) FROM devices d WHERE d.vault_id = v.vault_id AND d.revoked_at IS NULL),
		(SELECT COUNT(*) FROM pairing_codes p WHERE p.vault_id = v.vault_id AND p.used_at IS NULL AND p.expires_at > ?)
		FROM vaults v ORDER BY v.created_at, v.vault_id`, nowMs)
	if err != nil {
		return nil, fmt.Errorf("list vaults: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var out []VaultSummary
	for rows.Next() {
		var it VaultSummary
		if err := rows.Scan(&it.Vault.VaultID, &it.Vault.CreatedAt, &it.Vault.KdfAlg, &it.Vault.KdfOps, &it.Vault.KdfMemKib,
			&it.Vault.KdfSalt, &it.Vault.WrappedKey, &it.Vault.WrappedVer, &it.Vault.KeyVersion,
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

// PairingCode 是一条配对码记录（只存哈希，无法还原明文）。
type PairingCode struct {
	CodeHash  []byte
	VaultID   string
	CreatedAt int64
	ExpiresAt int64
	UsedAt    sql.NullInt64
}

// ListPairingCodes 列出配对码；vaultID 为空串表示全部 vault。
func (s *Store) ListPairingCodes(vaultID string) ([]PairingCode, error) {
	rows, err := s.db.Query(`SELECT code_hash, vault_id, created_at, expires_at, used_at FROM pairing_codes
		WHERE (? = '' OR vault_id = ?) ORDER BY created_at, code_hash`, vaultID, vaultID)
	if err != nil {
		return nil, fmt.Errorf("list pairing codes: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var out []PairingCode
	for rows.Next() {
		var c PairingCode
		if err := rows.Scan(&c.CodeHash, &c.VaultID, &c.CreatedAt, &c.ExpiresAt, &c.UsedAt); err != nil {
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
	rows, err := s.db.Query(`SELECT device_id, vault_id, token_hash, created_at, last_seen_at, revoked_at
		FROM devices WHERE (? = '' OR vault_id = ?) ORDER BY created_at, device_id`, vaultID, vaultID)
	if err != nil {
		return nil, fmt.Errorf("list devices: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var out []Device
	for rows.Next() {
		var d Device
		if err := rows.Scan(&d.DeviceID, &d.VaultID, &d.TokenHash, &d.CreatedAt, &d.LastSeenAt, &d.RevokedAt); err != nil {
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
	PairingCodes    int64
	Files           int64
	Revisions       int64
	RevisionParents int64
	Blobs           int64
	Events          int64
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
		{&c.Events, `DELETE FROM events WHERE vault_id = ?`},
		{&c.Blobs, `DELETE FROM blobs WHERE vault_id = ?`},
		{&c.Revisions, `DELETE FROM revisions WHERE vault_id = ?`},
		{&c.Files, `DELETE FROM files WHERE vault_id = ?`},
		{&c.PairingCodes, `DELETE FROM pairing_codes WHERE vault_id = ?`},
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
type RetentionPolicy struct {
	WindowDays          int
	MaxRevisionsPerFile int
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
	Blobs           int64
	Events          int64
}

// GC 按保留策略清理历史修订、孤立 blob 元数据与过期事件。
// 每个文件的 head（不被任何修订作为父的修订）恒保留；其余历史修订只保留窗口内且
// 数量不超过 MaxRevisionsPerFile 的最新若干个（seq 从新到旧计数）。
// 修订删除后会删除指向已删修订的父子边、按引用重算 blobs.refcount 并删除 0 引用的
// blob 元数据行（磁盘上的 blob 文件由 blob 存储层负责，本方法不触碰文件系统）。
// 事件先按 RetentionDays 删过期行，再按 MaxEventsPerVault 每 vault 只保留最新若干条。
func (s *Store) GC(nowMs int64, retention RetentionPolicy, events EventsPolicy) (GCCounts, error) {
	var c GCCounts
	tx, err := s.db.Begin()
	if err != nil {
		return c, fmt.Errorf("begin gc: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	// 先读完全部数据再执行删除（同一事务连接上避免边读边写）。
	headRows, err := tx.Query(`SELECT DISTINCT parent_rev_id FROM revision_parents`)
	if err != nil {
		return c, fmt.Errorf("gc read parents: %w", err)
	}
	// hasChildren 记录被别的修订当作父的修订；不在其中的修订就是 head。
	hasChildren := make(map[string]bool)
	for headRows.Next() {
		var id string
		if err := headRows.Scan(&id); err != nil {
			_ = headRows.Close()
			return c, fmt.Errorf("gc scan parent: %w", err)
		}
		hasChildren[id] = true
	}
	if err := headRows.Err(); err != nil {
		_ = headRows.Close()
		return c, fmt.Errorf("gc read parents: %w", err)
	}
	_ = headRows.Close()

	type revInfo struct {
		revID     string
		seq       int64
		createdAt int64
	}
	revRows, err := tx.Query(`SELECT vault_id, file_id, rev_id, seq, created_at FROM revisions
		ORDER BY vault_id, file_id, seq DESC, rev_id DESC`)
	if err != nil {
		return c, fmt.Errorf("gc read revisions: %w", err)
	}
	groups := make(map[string][]revInfo)
	for revRows.Next() {
		var vaultID, fileID string
		var ri revInfo
		if err := revRows.Scan(&vaultID, &fileID, &ri.revID, &ri.seq, &ri.createdAt); err != nil {
			_ = revRows.Close()
			return c, fmt.Errorf("gc scan revision: %w", err)
		}
		key := vaultID + "\x00" + fileID
		groups[key] = append(groups[key], ri)
	}
	if err := revRows.Err(); err != nil {
		_ = revRows.Close()
		return c, fmt.Errorf("gc read revisions: %w", err)
	}
	_ = revRows.Close()

	cutoff := int64(0)
	if retention.WindowDays > 0 {
		cutoff = nowMs - int64(retention.WindowDays)*dayMillis
	}
	var toDelete []string
	for _, revs := range groups {
		keptNonHead := 0
		for _, r := range revs {
			if !hasChildren[r.revID] {
				continue // head 恒保留
			}
			recent := retention.WindowDays <= 0 || r.createdAt >= cutoff
			if recent && (retention.MaxRevisionsPerFile <= 0 || keptNonHead < retention.MaxRevisionsPerFile) {
				keptNonHead++
				continue
			}
			toDelete = append(toDelete, r.revID)
		}
	}
	for _, id := range toDelete {
		res, err := tx.Exec(`DELETE FROM revisions WHERE rev_id = ?`, id)
		if err != nil {
			return c, fmt.Errorf("gc delete revision: %w", err)
		}
		n, err := res.RowsAffected()
		if err != nil {
			return c, fmt.Errorf("gc delete revision: %w", err)
		}
		c.Revisions += n
	}

	res, err := tx.Exec(`DELETE FROM revision_parents
		WHERE rev_id NOT IN (SELECT rev_id FROM revisions)
		   OR parent_rev_id NOT IN (SELECT rev_id FROM revisions)`)
	if err != nil {
		return c, fmt.Errorf("gc delete revision parents: %w", err)
	}
	if c.RevisionParents, err = res.RowsAffected(); err != nil {
		return c, fmt.Errorf("gc delete revision parents: %w", err)
	}

	if _, err := tx.Exec(`UPDATE blobs SET refcount =
		(SELECT COUNT(*) FROM revisions r WHERE r.blob_id = blobs.blob_id)
		+ (SELECT COUNT(*) FROM revisions r2 WHERE r2.manifest_blob_id = blobs.blob_id)`); err != nil {
		return c, fmt.Errorf("gc recompute refcount: %w", err)
	}
	res, err = tx.Exec(`DELETE FROM blobs WHERE refcount = 0`)
	if err != nil {
		return c, fmt.Errorf("gc delete blobs: %w", err)
	}
	if c.Blobs, err = res.RowsAffected(); err != nil {
		return c, fmt.Errorf("gc delete blobs: %w", err)
	}

	if events.RetentionDays > 0 {
		cut := nowMs - int64(events.RetentionDays)*dayMillis
		res, err = tx.Exec(`DELETE FROM events WHERE created_at < ?`, cut)
		if err != nil {
			return c, fmt.Errorf("gc delete events: %w", err)
		}
		n, err := res.RowsAffected()
		if err != nil {
			return c, fmt.Errorf("gc delete events: %w", err)
		}
		c.Events += n
	}
	if events.MaxEventsPerVault > 0 {
		vaultRows, err := tx.Query(`SELECT DISTINCT vault_id FROM events`)
		if err != nil {
			return c, fmt.Errorf("gc read event vaults: %w", err)
		}
		var vaults []string
		for vaultRows.Next() {
			var v string
			if err := vaultRows.Scan(&v); err != nil {
				_ = vaultRows.Close()
				return c, fmt.Errorf("gc scan event vault: %w", err)
			}
			vaults = append(vaults, v)
		}
		if err := vaultRows.Err(); err != nil {
			_ = vaultRows.Close()
			return c, fmt.Errorf("gc read event vaults: %w", err)
		}
		_ = vaultRows.Close()
		for _, v := range vaults {
			res, err := tx.Exec(`DELETE FROM events WHERE vault_id = ?
				AND seq NOT IN (SELECT seq FROM events WHERE vault_id = ? ORDER BY seq DESC LIMIT ?)`,
				v, v, events.MaxEventsPerVault)
			if err != nil {
				return c, fmt.Errorf("gc cap events: %w", err)
			}
			n, err := res.RowsAffected()
			if err != nil {
				return c, fmt.Errorf("gc cap events: %w", err)
			}
			c.Events += n
		}
	}

	if err := tx.Commit(); err != nil {
		return c, fmt.Errorf("commit gc: %w", err)
	}
	return c, nil
}
