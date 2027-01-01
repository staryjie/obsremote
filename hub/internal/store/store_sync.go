package store

import (
	"database/sql"
	"errors"
	"fmt"
	"strings"
)

// ---------- M2：文件 / 修订 / blob 元数据 ----------

var (
	// ErrParentNotFound 表示某个父修订不存在，或不属于同一 vault / 文件。
	ErrParentNotFound = errors.New("parent revision not found")
	// ErrBlobNotFound 表示修订引用的 blob 元数据不存在或属于别的 vault。
	ErrBlobNotFound = errors.New("blob not found")
	// ErrFileConflict 表示 file_id 已被别的 vault 占用。
	ErrFileConflict = errors.New("file belongs to another vault")
	// ErrRevConflict 表示 rev_id 已被别的 vault / 文件占用。
	ErrRevConflict = errors.New("revision id already used")
	// ErrChunkRefsInvalid 表示分块引用不合法（带了 chunkBlobIds 却没有内容 id）。
	ErrChunkRefsInvalid = errors.New("invalid chunk blob references")
)

// Revision 是一条修订记录（含父修订列表）。
type Revision struct {
	RevID           string
	VaultID         string
	FileID          string
	DeviceID        string
	CreatedAt       int64
	Seq             int64
	BlobID          *string
	ManifestBlobID  string
	CiphertextBytes int64
	Parents         []string
}

// RevisionInput 是客户端提交的新修订（rev_id 由客户端生成，重放幂等）。
type RevisionInput struct {
	RevID           string
	FileID          string
	Parents         []string
	BlobID          *string
	ManifestBlobID  string
	CiphertextBytes int64
	// ChunkBlobIDs 非空表示分块修订：内容由这些 chunk blob 组成，BlobID 只是内容身份，
	// 不要求在 blobs 表里存在。为空时沿用旧语义（BlobID 必须存在并计一次引用）。
	ChunkBlobIDs []string
}

// FileHeads 是某个文件当前的全部 head 修订（正常 1 个，分支/并发时多个）。
type FileHeads struct {
	FileID string
	Heads  []Revision
}

// DeletedBlob 是 GC 删除元数据行后需要调用方从磁盘移除的密文。
type DeletedBlob struct {
	VaultID string
	BlobID  string
}

type queryer interface {
	QueryRow(query string, args ...any) *sql.Row
	Query(query string, args ...any) (*sql.Rows, error)
}

func listParents(q queryer, revID string) ([]string, error) {
	rows, err := q.Query(`SELECT parent_rev_id FROM revision_parents WHERE rev_id = ? ORDER BY parent_rev_id`, revID)
	if err != nil {
		return nil, fmt.Errorf("list revision parents: %w", err)
	}
	defer func() { _ = rows.Close() }()
	parents := make([]string, 0, 1)
	for rows.Next() {
		var p string
		if err := rows.Scan(&p); err != nil {
			return nil, fmt.Errorf("scan revision parent: %w", err)
		}
		parents = append(parents, p)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("list revision parents: %w", err)
	}
	return parents, nil
}

func scanRevision(sc interface{ Scan(dest ...any) error }) (Revision, error) {
	var r Revision
	var blobID sql.NullString
	if err := sc.Scan(&r.RevID, &r.VaultID, &r.FileID, &r.DeviceID, &r.CreatedAt, &r.Seq,
		&blobID, &r.ManifestBlobID, &r.CiphertextBytes); err != nil {
		return r, err
	}
	if blobID.Valid {
		v := blobID.String
		r.BlobID = &v
	}
	return r, nil
}

const revisionColumns = `rev_id, vault_id, file_id, device_id, created_at, seq, blob_id, manifest_blob_id, ciphertext_bytes`

func getRevision(q queryer, revID string) (*Revision, error) {
	row := q.QueryRow(`SELECT `+revisionColumns+` FROM revisions WHERE rev_id = ?`, revID)
	r, err := scanRevision(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("get revision: %w", err)
	}
	parents, err := listParents(q, revID)
	if err != nil {
		return nil, err
	}
	r.Parents = parents
	return &r, nil
}

// UpsertBlob 登记一个已落盘的密文（INSERT OR IGNORE，refcount 从 0 开始）。
func (s *Store) UpsertBlob(vaultID, blobID string, size, nowMs int64) error {
	_, err := s.db.Exec(`INSERT OR IGNORE INTO blobs(blob_id, vault_id, size, created_at, refcount) VALUES (?, ?, ?, ?, 0)`,
		blobID, vaultID, size, nowMs)
	if err != nil {
		return fmt.Errorf("upsert blob: %w", err)
	}
	return nil
}

// ListBlobRefs 返回 blobs 表中的全部引用键（用于清理磁盘上残留的孤立密文）。
func (s *Store) ListBlobRefs() ([]DeletedBlob, error) {
	rows, err := s.db.Query(`SELECT vault_id, blob_id FROM blobs`)
	if err != nil {
		return nil, fmt.Errorf("list blob refs: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var out []DeletedBlob
	for rows.Next() {
		var b DeletedBlob
		if err := rows.Scan(&b.VaultID, &b.BlobID); err != nil {
			return nil, fmt.Errorf("scan blob ref: %w", err)
		}
		out = append(out, b)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("list blob refs: %w", err)
	}
	return out, nil
}

// CreateRevision 在一个事务里创建修订：校验父修订与 blob、按需自建 files 行、
// 写 events（seq 与之对齐）、写 revisions 与 revision_parents、递增被引用 blob 的 refcount。
// rev_id 已存在且同 vault/文件时视为重放：返回既有修订与 created=false。
func (s *Store) CreateRevision(vaultID string, in RevisionInput, deviceID string, nowMs int64) (*Revision, bool, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return nil, false, fmt.Errorf("begin create revision: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	existing, err := getRevision(tx, in.RevID)
	if err == nil {
		if existing.VaultID != vaultID || existing.FileID != in.FileID {
			return nil, false, ErrRevConflict
		}
		return existing, false, nil
	}
	if !errors.Is(err, ErrNotFound) {
		return nil, false, err
	}

	// 父修订：必须存在，且在同一 vault、同一文件。
	for _, p := range in.Parents {
		var pvault, pfile string
		err := tx.QueryRow(`SELECT vault_id, file_id FROM revisions WHERE rev_id = ?`, p).Scan(&pvault, &pfile)
		if errors.Is(err, sql.ErrNoRows) {
			return nil, false, ErrParentNotFound
		}
		if err != nil {
			return nil, false, fmt.Errorf("check parent revision: %w", err)
		}
		if pvault != vaultID || pfile != in.FileID {
			return nil, false, ErrParentNotFound
		}
	}

	// blob 元数据：manifest 必填；内容 blob 仅在非删除修订时填。
	checkBlob := func(id string) error {
		var v string
		err := tx.QueryRow(`SELECT vault_id FROM blobs WHERE blob_id = ?`, id).Scan(&v)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrBlobNotFound
		}
		if err != nil {
			return fmt.Errorf("check blob: %w", err)
		}
		if v != vaultID {
			return ErrBlobNotFound
		}
		return nil
	}
	if err := checkBlob(in.ManifestBlobID); err != nil {
		return nil, false, err
	}
	chunkRefs := make([]string, 0, len(in.ChunkBlobIDs))
	seenChunk := make(map[string]bool, len(in.ChunkBlobIDs))
	for _, id := range in.ChunkBlobIDs {
		if seenChunk[id] {
			continue
		}
		seenChunk[id] = true
		chunkRefs = append(chunkRefs, id)
	}
	if len(chunkRefs) > 0 {
		// 分块修订：内容身份 id 必须带上（可为虚拟 id，不要求在 blobs 表）；每个 chunk 必须存在。
		if in.BlobID == nil {
			return nil, false, ErrChunkRefsInvalid
		}
		for _, id := range chunkRefs {
			if err := checkBlob(id); err != nil {
				return nil, false, err
			}
		}
	} else if in.BlobID != nil {
		if err := checkBlob(*in.BlobID); err != nil {
			return nil, false, err
		}
	}

	// files 行按需自建；已存在则必须属于同一 vault。
	var fileVault string
	err = tx.QueryRow(`SELECT vault_id FROM files WHERE file_id = ?`, in.FileID).Scan(&fileVault)
	if errors.Is(err, sql.ErrNoRows) {
		if _, err := tx.Exec(`INSERT INTO files(file_id, vault_id, created_at) VALUES (?, ?, ?)`,
			in.FileID, vaultID, nowMs); err != nil {
			return nil, false, fmt.Errorf("insert file: %w", err)
		}
	} else if err != nil {
		return nil, false, fmt.Errorf("check file: %w", err)
	} else if fileVault != vaultID {
		return nil, false, ErrFileConflict
	}

	// 事件行与本修订共用 seq（events.seq AUTOINCREMENT）。
	res, err := tx.Exec(`INSERT INTO events(kind, vault_id, file_id, rev_id, device_id, created_at)
		VALUES ('revision', ?, ?, ?, ?, ?)`, vaultID, in.FileID, in.RevID, deviceID, nowMs)
	if err != nil {
		return nil, false, fmt.Errorf("insert revision event: %w", err)
	}
	seq, err := res.LastInsertId()
	if err != nil {
		return nil, false, fmt.Errorf("revision event seq: %w", err)
	}

	var blobArg any
	if in.BlobID != nil {
		blobArg = *in.BlobID
	}
	_, err = tx.Exec(`INSERT INTO revisions(rev_id, vault_id, file_id, device_id, created_at, seq, blob_id, manifest_blob_id, ciphertext_bytes)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		in.RevID, vaultID, in.FileID, deviceID, nowMs, seq, blobArg, in.ManifestBlobID, in.CiphertextBytes)
	if err != nil {
		if strings.Contains(err.Error(), "UNIQUE constraint failed") {
			_ = tx.Rollback()
			raced, gerr := getRevision(s.db, in.RevID)
			if gerr == nil && raced.VaultID == vaultID && raced.FileID == in.FileID {
				return raced, false, nil
			}
			return nil, false, ErrRevConflict
		}
		return nil, false, fmt.Errorf("insert revision: %w", err)
	}

	seen := make(map[string]bool, len(in.Parents))
	parents := make([]string, 0, len(in.Parents))
	for _, p := range in.Parents {
		if seen[p] {
			continue
		}
		seen[p] = true
		if _, err := tx.Exec(`INSERT INTO revision_parents(rev_id, parent_rev_id) VALUES (?, ?)`, in.RevID, p); err != nil {
			return nil, false, fmt.Errorf("insert revision parent: %w", err)
		}
		parents = append(parents, p)
	}

	if len(chunkRefs) > 0 {
		for _, id := range chunkRefs {
			if _, err := tx.Exec(`INSERT INTO revision_chunks(rev_id, blob_id) VALUES (?, ?)`, in.RevID, id); err != nil {
				return nil, false, fmt.Errorf("insert revision chunk: %w", err)
			}
		}
	}
	// 引用计数：manifest 恒计一次；分块修订对每个 chunk 各计一次（内容身份 id 不计）；
	// 旧式修订对内容 blob 计一次。
	refs := make(map[string]bool, len(chunkRefs)+2)
	refs[in.ManifestBlobID] = true
	if len(chunkRefs) > 0 {
		for _, id := range chunkRefs {
			refs[id] = true
		}
	} else if in.BlobID != nil {
		refs[*in.BlobID] = true
	}
	for id := range refs {
		if _, err := tx.Exec(`UPDATE blobs SET refcount = refcount + 1 WHERE blob_id = ?`, id); err != nil {
			return nil, false, fmt.Errorf("increment blob refcount: %w", err)
		}
	}

	if err := tx.Commit(); err != nil {
		return nil, false, fmt.Errorf("commit create revision: %w", err)
	}
	rev := &Revision{
		RevID:           in.RevID,
		VaultID:         vaultID,
		FileID:          in.FileID,
		DeviceID:        deviceID,
		CreatedAt:       nowMs,
		Seq:             seq,
		BlobID:          in.BlobID,
		ManifestBlobID:  in.ManifestBlobID,
		CiphertextBytes: in.CiphertextBytes,
		Parents:         parents,
	}
	return rev, true, nil
}

// ListFileHeads 列出 vault 内全部文件及各自的 head 修订（无子修订者为 head），
// 按 file_id 升序、heads 按 seq 升序。
func (s *Store) ListFileHeads(vaultID string) ([]FileHeads, error) {
	fileRows, err := s.db.Query(`SELECT file_id FROM files WHERE vault_id = ? ORDER BY file_id`, vaultID)
	if err != nil {
		return nil, fmt.Errorf("list files: %w", err)
	}
	var fileIDs []string
	for fileRows.Next() {
		var id string
		if err := fileRows.Scan(&id); err != nil {
			_ = fileRows.Close()
			return nil, fmt.Errorf("scan file: %w", err)
		}
		fileIDs = append(fileIDs, id)
	}
	if err := fileRows.Err(); err != nil {
		_ = fileRows.Close()
		return nil, fmt.Errorf("list files: %w", err)
	}
	_ = fileRows.Close()

	out := make([]FileHeads, 0, len(fileIDs))
	for _, fileID := range fileIDs {
		heads, err := s.fileHeads(vaultID, fileID)
		if err != nil {
			return nil, err
		}
		out = append(out, FileHeads{FileID: fileID, Heads: heads})
	}
	return out, nil
}

// GetFileHeads 查询单个文件的 head 修订（无子修订者为 head，按 seq 升序）。
// 第二个返回值表示该 vault 是否存在这个文件（不存在时 ok=false，heads 为空）。
func (s *Store) GetFileHeads(vaultID, fileID string) (heads []Revision, ok bool, err error) {
	var exists int
	rowErr := s.db.QueryRow(`SELECT 1 FROM files WHERE vault_id = ? AND file_id = ?`, vaultID, fileID).Scan(&exists)
	if errors.Is(rowErr, sql.ErrNoRows) {
		return nil, false, nil
	}
	if rowErr != nil {
		return nil, false, fmt.Errorf("get file: %w", rowErr)
	}
	heads, err = s.fileHeads(vaultID, fileID)
	if err != nil {
		return nil, false, err
	}
	return heads, true, nil
}

// fileHeads 查询某个文件的 head 修订（无子修订者为 head），按 seq 升序。
func (s *Store) fileHeads(vaultID, fileID string) ([]Revision, error) {
	rows, err := s.db.Query(`SELECT `+revisionColumns+` FROM revisions r
		WHERE r.vault_id = ? AND r.file_id = ?
		  AND NOT EXISTS (SELECT 1 FROM revision_parents p WHERE p.parent_rev_id = r.rev_id)
		ORDER BY r.seq`, vaultID, fileID)
	if err != nil {
		return nil, fmt.Errorf("list heads: %w", err)
	}
	heads := make([]Revision, 0, 1)
	for rows.Next() {
		r, err := scanRevision(rows)
		if err != nil {
			_ = rows.Close()
			return nil, fmt.Errorf("scan head: %w", err)
		}
		heads = append(heads, r)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return nil, fmt.Errorf("list heads: %w", err)
	}
	_ = rows.Close()
	for i := range heads {
		parents, err := listParents(s.db, heads[i].RevID)
		if err != nil {
			return nil, err
		}
		heads[i].Parents = parents
	}
	return heads, nil
}

// ListRevisions 按 seq 降序列出某个文件的历史修订；beforeSeq>0 表示不含该游标。
// limit 缺省（<=0）为 50，上限 200。
func (s *Store) ListRevisions(vaultID, fileID string, limit int, beforeSeq int64) ([]Revision, error) {
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	q := `SELECT ` + revisionColumns + ` FROM revisions WHERE vault_id = ? AND file_id = ?`
	args := []any{vaultID, fileID}
	if beforeSeq > 0 {
		q += ` AND seq < ?`
		args = append(args, beforeSeq)
	}
	q += ` ORDER BY seq DESC LIMIT ?`
	args = append(args, limit)
	rows, err := s.db.Query(q, args...)
	if err != nil {
		return nil, fmt.Errorf("list revisions: %w", err)
	}
	out := make([]Revision, 0, limit)
	for rows.Next() {
		r, err := scanRevision(rows)
		if err != nil {
			_ = rows.Close()
			return nil, fmt.Errorf("scan revision: %w", err)
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return nil, fmt.Errorf("list revisions: %w", err)
	}
	_ = rows.Close()
	for i := range out {
		parents, err := listParents(s.db, out[i].RevID)
		if err != nil {
			return nil, err
		}
		out[i].Parents = parents
	}
	return out, nil
}
