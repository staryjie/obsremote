package store

import (
	"database/sql"
	"errors"
	"fmt"
	"strings"
)

// ---------- M8：笔记级 CRDT 文档日志 ----------

var (
	// ErrDocExists 表示该文件的 CRDT 文档已经被初始化过（初始化 CAS 失败）。
	ErrDocExists = errors.New("document already initialized")
	// ErrUpdateConflict 表示 update_id 已被占用，但 payload（blob_id）不同。
	ErrUpdateConflict = errors.New("update id already used with a different blob")
	// ErrSnapshotExists 表示 snapshot_id 已存在。
	ErrSnapshotExists = errors.New("snapshot id already exists")
	// ErrCoveredSeqTooHigh 表示快照的 covered_seq 超过了该文件当前最大更新序号。
	ErrCoveredSeqTooHigh = errors.New("covered seq exceeds max update seq")
	// ErrCoveredSeqNotZero 表示初始化快照的 covered_seq 必须为 0。
	ErrCoveredSeqNotZero = errors.New("covered seq must be zero for initialization")
)

// DocSnapshot 是一次文档快照（覆盖到 covered_seq 的完整 Yjs 状态）。
type DocSnapshot struct {
	SnapshotID      string
	VaultID         string
	FileID          string
	DeviceID        string
	CoveredSeq      int64
	BlobID          string
	CiphertextBytes int64
	CreatedAt       int64
}

// DocSnapshotInput 是客户端提交的快照元数据。
type DocSnapshotInput struct {
	SnapshotID      string
	BlobID          string
	CoveredSeq      int64
	CiphertextBytes int64
}

// DocUpdate 是一条 CRDT 更新（按 seq 递增的增量）。
type DocUpdate struct {
	Seq             int64
	UpdateID        string
	VaultID         string
	FileID          string
	DeviceID        string
	BlobID          string
	CiphertextBytes int64
	CreatedAt       int64
}

// DocUpdateInput 是客户端提交的更新元数据。
type DocUpdateInput struct {
	UpdateID        string
	BlobID          string
	CiphertextBytes int64
}

const docUpdateColumns = `seq, update_id, vault_id, file_id, device_id, blob_id, ciphertext_bytes, created_at`

const docSnapshotColumns = `snapshot_id, vault_id, file_id, device_id, covered_seq, blob_id, ciphertext_bytes, created_at`

// checkFileVault 确认 file_id 属于该 vault（否则 ErrNotFound）。
func checkFileVault(q queryer, vaultID, fileID string) error {
	var owner string
	err := q.QueryRow(`SELECT vault_id FROM files WHERE file_id = ?`, fileID).Scan(&owner)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return fmt.Errorf("check file: %w", err)
	}
	if owner != vaultID {
		return ErrNotFound
	}
	return nil
}

// GetDocInfo 返回某文件的 CRDT 文档状态：最大更新序号、最新快照（可能为 nil）与是否已初始化。
// 文件不存在或不属于该 vault 时返回 ErrNotFound。
func (s *Store) GetDocInfo(vaultID, fileID string) (int64, *DocSnapshot, bool, error) {
	if err := checkFileVault(s.db, vaultID, fileID); err != nil {
		return 0, nil, false, err
	}
	var maxSeq int64
	if err := s.db.QueryRow(`SELECT COALESCE(MAX(seq), 0) FROM doc_updates WHERE vault_id = ? AND file_id = ?`,
		vaultID, fileID).Scan(&maxSeq); err != nil {
		return 0, nil, false, fmt.Errorf("doc max update seq: %w", err)
	}
	var hasUpdates int
	if err := s.db.QueryRow(`SELECT COUNT(*) FROM doc_updates WHERE vault_id = ? AND file_id = ?`,
		vaultID, fileID).Scan(&hasUpdates); err != nil {
		return 0, nil, false, fmt.Errorf("doc update count: %w", err)
	}
	var snap DocSnapshot
	err := s.db.QueryRow(`SELECT `+docSnapshotColumns+` FROM doc_snapshots
		WHERE vault_id = ? AND file_id = ? ORDER BY covered_seq DESC, created_at DESC, snapshot_id DESC LIMIT 1`,
		vaultID, fileID).Scan(&snap.SnapshotID, &snap.VaultID, &snap.FileID, &snap.DeviceID,
		&snap.CoveredSeq, &snap.BlobID, &snap.CiphertextBytes, &snap.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return maxSeq, nil, hasUpdates > 0, nil
	}
	if err != nil {
		return 0, nil, false, fmt.Errorf("doc latest snapshot: %w", err)
	}
	return maxSeq, &snap, true, nil
}

// InitDocSnapshot 初始化一个文件的 CRDT 文档（CAS）：只有文档未初始化时才写入首个快照。
// 已有快照或更新行时返回 ErrDocExists；covered_seq 必须为 0。
func (s *Store) InitDocSnapshot(vaultID, fileID, deviceID string, in DocSnapshotInput, nowMs int64) error {
	tx, err := s.db.Begin()
	if err != nil {
		return fmt.Errorf("begin init doc: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	if err := checkFileVault(tx, vaultID, fileID); err != nil {
		return err
	}
	if in.CoveredSeq != 0 {
		return ErrCoveredSeqNotZero
	}
	var existing int
	if err := tx.QueryRow(`SELECT (SELECT COUNT(*) FROM doc_snapshots WHERE vault_id = ? AND file_id = ?)
		+ (SELECT COUNT(*) FROM doc_updates WHERE vault_id = ? AND file_id = ?)`,
		vaultID, fileID, vaultID, fileID).Scan(&existing); err != nil {
		return fmt.Errorf("check doc initialized: %w", err)
	}
	if existing > 0 {
		return ErrDocExists
	}
	if _, err := tx.Exec(`INSERT INTO doc_snapshots(snapshot_id, vault_id, file_id, device_id, covered_seq, blob_id, ciphertext_bytes, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		in.SnapshotID, vaultID, fileID, deviceID, in.CoveredSeq, in.BlobID, in.CiphertextBytes, nowMs); err != nil {
		if strings.Contains(err.Error(), "UNIQUE constraint failed") {
			return ErrSnapshotExists
		}
		return fmt.Errorf("insert doc snapshot: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit init doc: %w", err)
	}
	return nil
}

// AppendDocUpdate 追加一条 CRDT 更新。同 update_id 且同 blob_id 视为重放（返回既有 seq、created=false）；
// 同 update_id 不同 blob_id 返回 ErrUpdateConflict。创建时与 events(kind='doc_update', update_id) 同事务，
// doc_updates.seq 与事件 seq 相同（events.seq AUTOINCREMENT）。
func (s *Store) AppendDocUpdate(vaultID, fileID, deviceID string, in DocUpdateInput, nowMs int64) (int64, bool, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return 0, false, fmt.Errorf("begin append doc update: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	if err := checkFileVault(tx, vaultID, fileID); err != nil {
		return 0, false, err
	}

	var existingSeq int64
	var existingVault, existingFile, existingBlob string
	err = tx.QueryRow(`SELECT seq, vault_id, file_id, blob_id FROM doc_updates WHERE update_id = ?`,
		in.UpdateID).Scan(&existingSeq, &existingVault, &existingFile, &existingBlob)
	if err == nil {
		if existingVault != vaultID || existingFile != fileID || existingBlob != in.BlobID {
			return 0, false, ErrUpdateConflict
		}
		return existingSeq, false, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return 0, false, fmt.Errorf("check doc update: %w", err)
	}

	res, err := tx.Exec(`INSERT INTO events(kind, vault_id, file_id, device_id, update_id, created_at)
		VALUES ('doc_update', ?, ?, ?, ?, ?)`, vaultID, fileID, deviceID, in.UpdateID, nowMs)
	if err != nil {
		return 0, false, fmt.Errorf("insert doc update event: %w", err)
	}
	seq, err := res.LastInsertId()
	if err != nil {
		return 0, false, fmt.Errorf("doc update event seq: %w", err)
	}

	_, err = tx.Exec(`INSERT INTO doc_updates(seq, update_id, vault_id, file_id, device_id, blob_id, ciphertext_bytes, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		seq, in.UpdateID, vaultID, fileID, deviceID, in.BlobID, in.CiphertextBytes, nowMs)
	if err != nil {
		if strings.Contains(err.Error(), "UNIQUE constraint failed") {
			_ = tx.Rollback()
			var racedSeq int64
			var racedVault, racedFile, racedBlob string
			gerr := s.db.QueryRow(`SELECT seq, vault_id, file_id, blob_id FROM doc_updates WHERE update_id = ?`,
				in.UpdateID).Scan(&racedSeq, &racedVault, &racedFile, &racedBlob)
			if gerr == nil {
				if racedVault == vaultID && racedFile == fileID && racedBlob == in.BlobID {
					return racedSeq, false, nil
				}
				return 0, false, ErrUpdateConflict
			}
			return 0, false, fmt.Errorf("insert doc update: %w", err)
		}
		return 0, false, fmt.Errorf("insert doc update: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return 0, false, fmt.Errorf("commit append doc update: %w", err)
	}
	return seq, true, nil
}

// ListDocUpdates 按 seq 升序列出 since 之后的更新。limit 缺省 200、上限 500；
// 返回值 hasMore 表示是否还有更多（多取一条判断）。文件不属于 vault 返回 ErrNotFound。
func (s *Store) ListDocUpdates(vaultID, fileID string, since int64, limit int) ([]DocUpdate, bool, error) {
	if limit <= 0 {
		limit = 200
	}
	if limit > 500 {
		limit = 500
	}
	if err := checkFileVault(s.db, vaultID, fileID); err != nil {
		return nil, false, err
	}
	rows, err := s.db.Query(`SELECT `+docUpdateColumns+` FROM doc_updates
		WHERE vault_id = ? AND file_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`,
		vaultID, fileID, since, limit+1)
	if err != nil {
		return nil, false, fmt.Errorf("list doc updates: %w", err)
	}
	defer func() { _ = rows.Close() }()
	out := make([]DocUpdate, 0, limit+1)
	for rows.Next() {
		var u DocUpdate
		if err := rows.Scan(&u.Seq, &u.UpdateID, &u.VaultID, &u.FileID, &u.DeviceID,
			&u.BlobID, &u.CiphertextBytes, &u.CreatedAt); err != nil {
			return nil, false, fmt.Errorf("scan doc update: %w", err)
		}
		out = append(out, u)
	}
	if err := rows.Err(); err != nil {
		return nil, false, fmt.Errorf("list doc updates: %w", err)
	}
	hasMore := false
	if len(out) > limit {
		hasMore = true
		out = out[:limit]
	}
	return out, hasMore, nil
}

// AddDocSnapshot 追加一个快照。snapshot_id 重复返回 ErrSnapshotExists；
// covered_seq 必须在 [0, 该文件当前最大 update seq] 内，否则 ErrCoveredSeqTooHigh。
func (s *Store) AddDocSnapshot(vaultID, fileID, deviceID string, in DocSnapshotInput, nowMs int64) error {
	tx, err := s.db.Begin()
	if err != nil {
		return fmt.Errorf("begin add doc snapshot: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	if err := checkFileVault(tx, vaultID, fileID); err != nil {
		return err
	}
	var exists int
	if err := tx.QueryRow(`SELECT COUNT(*) FROM doc_snapshots WHERE snapshot_id = ?`, in.SnapshotID).Scan(&exists); err != nil {
		return fmt.Errorf("check doc snapshot: %w", err)
	}
	if exists > 0 {
		return ErrSnapshotExists
	}
	var maxSeq int64
	if err := tx.QueryRow(`SELECT COALESCE(MAX(seq), 0) FROM doc_updates WHERE vault_id = ? AND file_id = ?`,
		vaultID, fileID).Scan(&maxSeq); err != nil {
		return fmt.Errorf("doc max update seq: %w", err)
	}
	if in.CoveredSeq < 0 || in.CoveredSeq > maxSeq {
		return ErrCoveredSeqTooHigh
	}
	if _, err := tx.Exec(`INSERT INTO doc_snapshots(snapshot_id, vault_id, file_id, device_id, covered_seq, blob_id, ciphertext_bytes, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		in.SnapshotID, vaultID, fileID, deviceID, in.CoveredSeq, in.BlobID, in.CiphertextBytes, nowMs); err != nil {
		if strings.Contains(err.Error(), "UNIQUE constraint failed") {
			return ErrSnapshotExists
		}
		return fmt.Errorf("insert doc snapshot: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit add doc snapshot: %w", err)
	}
	return nil
}
