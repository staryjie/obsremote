package store

import (
	"fmt"
	"time"
)

// GC 按保留策略清理历史修订、孤立 blob 元数据与过期事件。
// 每个文件的 head（不被任何修订作为父的修订）恒保留；其余历史修订只保留窗口内且
// 数量不超过 MaxRevisionsPerFile 的最新若干个（seq 从新到旧计数）。
// 修订删除后会删除指向已删修订的父子边、按引用重算 blobs.refcount，并删除
// refcount=0 且超过保护期（BlobGraceHours）的 blob 元数据行；返回被删的 blob
// 列表供调用方清理磁盘密文（本方法不触碰文件系统）。
// 保护期避免删掉“已上传、修订尚未提交”的 blob（每日 GC 与上传并发时）。
// 事件先按 RetentionDays 删过期行，再按 MaxEventsPerVault 每 vault 只保留最新若干条。
// CRDT 文档层（D8）：对每个文件保留最新快照；删除已被最新快照覆盖（seq <= covered_seq）
// 且创建时间早于 now-doc_grace 的 doc_updates，以及超过宽限期的旧 doc_snapshots。
// 被删除行占用的 blob 在随后的 refcount 重算中变为孤儿，按 blob 保护期另行清理。
func (s *Store) GC(nowMs int64, retention RetentionPolicy, events EventsPolicy) (GCCounts, []DeletedBlob, error) {
	var c GCCounts
	tx, err := s.db.Begin()
	if err != nil {
		return c, nil, fmt.Errorf("begin gc: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	// 先读完全部数据再执行删除（同一事务连接上避免边读边写）。
	headRows, err := tx.Query(`SELECT DISTINCT parent_rev_id FROM revision_parents`)
	if err != nil {
		return c, nil, fmt.Errorf("gc read parents: %w", err)
	}
	// hasChildren 记录被别的修订当作父的修订；不在其中的修订就是 head。
	hasChildren := make(map[string]bool)
	for headRows.Next() {
		var id string
		if err := headRows.Scan(&id); err != nil {
			_ = headRows.Close()
			return c, nil, fmt.Errorf("gc scan parent: %w", err)
		}
		hasChildren[id] = true
	}
	if err := headRows.Err(); err != nil {
		_ = headRows.Close()
		return c, nil, fmt.Errorf("gc read parents: %w", err)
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
		return c, nil, fmt.Errorf("gc read revisions: %w", err)
	}
	groups := make(map[string][]revInfo)
	for revRows.Next() {
		var vaultID, fileID string
		var ri revInfo
		if err := revRows.Scan(&vaultID, &fileID, &ri.revID, &ri.seq, &ri.createdAt); err != nil {
			_ = revRows.Close()
			return c, nil, fmt.Errorf("gc scan revision: %w", err)
		}
		key := vaultID + "\x00" + fileID
		groups[key] = append(groups[key], ri)
	}
	if err := revRows.Err(); err != nil {
		_ = revRows.Close()
		return c, nil, fmt.Errorf("gc read revisions: %w", err)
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
			return c, nil, fmt.Errorf("gc delete revision: %w", err)
		}
		n, err := res.RowsAffected()
		if err != nil {
			return c, nil, fmt.Errorf("gc delete revision: %w", err)
		}
		c.Revisions += n
	}

	res, err := tx.Exec(`DELETE FROM revision_parents
		WHERE rev_id NOT IN (SELECT rev_id FROM revisions)
		   OR parent_rev_id NOT IN (SELECT rev_id FROM revisions)`)
	if err != nil {
		return c, nil, fmt.Errorf("gc delete revision parents: %w", err)
	}
	if c.RevisionParents, err = res.RowsAffected(); err != nil {
		return c, nil, fmt.Errorf("gc delete revision parents: %w", err)
	}

	res, err = tx.Exec(`DELETE FROM revision_chunks
		WHERE rev_id NOT IN (SELECT rev_id FROM revisions)`)
	if err != nil {
		return c, nil, fmt.Errorf("gc delete revision chunks: %w", err)
	}
	if c.RevisionChunks, err = res.RowsAffected(); err != nil {
		return c, nil, fmt.Errorf("gc delete revision chunks: %w", err)
	}

	if retention.DocGraceHours > 0 {
		docCutoff := nowMs - int64(retention.DocGraceHours)*int64(time.Hour/time.Millisecond)
		snapRows, err := tx.Query(`SELECT vault_id, file_id, snapshot_id, covered_seq FROM doc_snapshots s
			WHERE NOT EXISTS (
				SELECT 1 FROM doc_snapshots s2
				WHERE s2.vault_id = s.vault_id AND s2.file_id = s.file_id
				  AND (s2.covered_seq > s.covered_seq
				    OR (s2.covered_seq = s.covered_seq AND s2.created_at > s.created_at)
				    OR (s2.covered_seq = s.covered_seq AND s2.created_at = s.created_at AND s2.snapshot_id > s.snapshot_id))
			)`)
		if err != nil {
			return c, nil, fmt.Errorf("gc read latest doc snapshots: %w", err)
		}
		type latestSnap struct {
			vaultID, fileID, snapshotID string
			coveredSeq                  int64
		}
		var snaps []latestSnap
		for snapRows.Next() {
			var ls latestSnap
			if err := snapRows.Scan(&ls.vaultID, &ls.fileID, &ls.snapshotID, &ls.coveredSeq); err != nil {
				_ = snapRows.Close()
				return c, nil, fmt.Errorf("gc scan latest doc snapshot: %w", err)
			}
			snaps = append(snaps, ls)
		}
		if err := snapRows.Err(); err != nil {
			_ = snapRows.Close()
			return c, nil, fmt.Errorf("gc read latest doc snapshots: %w", err)
		}
		_ = snapRows.Close()
		for _, ls := range snaps {
			delUpdates, err := tx.Exec(`DELETE FROM doc_updates
				WHERE vault_id = ? AND file_id = ? AND seq <= ? AND created_at < ?`,
				ls.vaultID, ls.fileID, ls.coveredSeq, docCutoff)
			if err != nil {
				return c, nil, fmt.Errorf("gc delete doc updates: %w", err)
			}
			nUpdates, err := delUpdates.RowsAffected()
			if err != nil {
				return c, nil, fmt.Errorf("gc delete doc updates: %w", err)
			}
			c.DocUpdates += nUpdates
			delSnaps, err := tx.Exec(`DELETE FROM doc_snapshots
				WHERE vault_id = ? AND file_id = ? AND snapshot_id <> ? AND created_at < ?`,
				ls.vaultID, ls.fileID, ls.snapshotID, docCutoff)
			if err != nil {
				return c, nil, fmt.Errorf("gc delete doc snapshots: %w", err)
			}
			if n, err := delSnaps.RowsAffected(); err == nil {
				c.DocSnapshots += n
			} else {
				return c, nil, fmt.Errorf("gc delete doc snapshots: %w", err)
			}
		}
	}

	if _, err := tx.Exec(`UPDATE blobs SET refcount =
		(SELECT COUNT(*) FROM revisions r
		   WHERE r.blob_id = blobs.blob_id
		     AND NOT EXISTS (SELECT 1 FROM revision_chunks rc WHERE rc.rev_id = r.rev_id))
		+ (SELECT COUNT(*) FROM revisions r2 WHERE r2.manifest_blob_id = blobs.blob_id)
		+ (SELECT COUNT(*) FROM revision_chunks c2 WHERE c2.blob_id = blobs.blob_id)
		+ (SELECT COUNT(*) FROM doc_updates du WHERE du.blob_id = blobs.blob_id)
		+ (SELECT COUNT(*) FROM doc_snapshots ds WHERE ds.blob_id = blobs.blob_id)`); err != nil {
		return c, nil, fmt.Errorf("gc recompute refcount: %w", err)
	}

	// 孤儿 blob 保护期：只删创建时间早于 now-grace 的 refcount=0 行。
	graceCutoff := nowMs
	if retention.BlobGraceHours > 0 {
		graceCutoff = nowMs - int64(retention.BlobGraceHours)*int64(time.Hour/time.Millisecond)
	}
	orphanRows, err := tx.Query(`SELECT vault_id, blob_id FROM blobs WHERE refcount = 0 AND created_at < ?`, graceCutoff)
	if err != nil {
		return c, nil, fmt.Errorf("gc read orphan blobs: %w", err)
	}
	var orphans []DeletedBlob
	for orphanRows.Next() {
		var b DeletedBlob
		if err := orphanRows.Scan(&b.VaultID, &b.BlobID); err != nil {
			_ = orphanRows.Close()
			return c, nil, fmt.Errorf("gc scan orphan blob: %w", err)
		}
		orphans = append(orphans, b)
	}
	if err := orphanRows.Err(); err != nil {
		_ = orphanRows.Close()
		return c, nil, fmt.Errorf("gc read orphan blobs: %w", err)
	}
	_ = orphanRows.Close()

	var deleted []DeletedBlob
	for _, b := range orphans {
		res, err := tx.Exec(`DELETE FROM blobs WHERE blob_id = ? AND refcount = 0`, b.BlobID)
		if err != nil {
			return c, nil, fmt.Errorf("gc delete blob: %w", err)
		}
		n, err := res.RowsAffected()
		if err != nil {
			return c, nil, fmt.Errorf("gc delete blob rows: %w", err)
		}
		if n > 0 {
			c.Blobs += n
			deleted = append(deleted, b)
		}
	}

	if events.RetentionDays > 0 {
		cut := nowMs - int64(events.RetentionDays)*dayMillis
		res, err = tx.Exec(`DELETE FROM events WHERE created_at < ?`, cut)
		if err != nil {
			return c, nil, fmt.Errorf("gc delete events: %w", err)
		}
		n, err := res.RowsAffected()
		if err != nil {
			return c, nil, fmt.Errorf("gc delete events: %w", err)
		}
		c.Events += n
	}
	if events.MaxEventsPerVault > 0 {
		vaultRows, err := tx.Query(`SELECT DISTINCT vault_id FROM events`)
		if err != nil {
			return c, nil, fmt.Errorf("gc read event vaults: %w", err)
		}
		var vaults []string
		for vaultRows.Next() {
			var v string
			if err := vaultRows.Scan(&v); err != nil {
				_ = vaultRows.Close()
				return c, nil, fmt.Errorf("gc scan event vault: %w", err)
			}
			vaults = append(vaults, v)
		}
		if err := vaultRows.Err(); err != nil {
			_ = vaultRows.Close()
			return c, nil, fmt.Errorf("gc read event vaults: %w", err)
		}
		_ = vaultRows.Close()
		for _, v := range vaults {
			res, err := tx.Exec(`DELETE FROM events WHERE vault_id = ?
				AND seq NOT IN (SELECT seq FROM events WHERE vault_id = ? ORDER BY seq DESC LIMIT ?)`,
				v, v, events.MaxEventsPerVault)
			if err != nil {
				return c, nil, fmt.Errorf("gc cap events: %w", err)
			}
			n, err := res.RowsAffected()
			if err != nil {
				return c, nil, fmt.Errorf("gc cap events: %w", err)
			}
			c.Events += n
		}
	}

	// 已使用或已过期的配对码清空明文，只保留哈希（有效配对码保留明文供管理页再次查看）。
	if _, err := tx.Exec(`UPDATE pairing_codes SET code = ''
		WHERE code <> '' AND (used_at IS NOT NULL OR expires_at <= ?)`, nowMs); err != nil {
		return c, nil, fmt.Errorf("gc clear pairing codes: %w", err)
	}

	if err := tx.Commit(); err != nil {
		return c, nil, fmt.Errorf("commit gc: %w", err)
	}
	return c, deleted, nil
}
