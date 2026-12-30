package store

import (
	"errors"
	"testing"
)

func seedFileRow(t *testing.T, st *Store, vaultID, fileID string, nowMs int64) {
	t.Helper()
	if _, err := st.db.Exec(`INSERT OR IGNORE INTO files(file_id, vault_id, created_at) VALUES (?, ?, ?)`,
		fileID, vaultID, nowMs); err != nil {
		t.Fatalf("seed file %s: %v", fileID, err)
	}
}

func TestDocInitAndGetDocInfo(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()
	now := int64(1_000_000_000_000)
	seedFileRow(t, st, "v1", "f1", now)
	seedFileRow(t, st, "v1", "f2", now)
	seedFileRow(t, st, "v2", "f-other", now)

	maxSeq, latest, initialized, err := st.GetDocInfo("v1", "f1")
	if err != nil || initialized || latest != nil || maxSeq != 0 {
		t.Fatalf("GetDocInfo fresh = (%d, %+v, %v, %v)", maxSeq, latest, initialized, err)
	}
	if _, _, _, err := st.GetDocInfo("v1", "missing"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("GetDocInfo missing err = %v, want ErrNotFound", err)
	}
	if _, _, _, err := st.GetDocInfo("v1", "f-other"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("GetDocInfo cross-vault err = %v, want ErrNotFound", err)
	}
	if err := st.InitDocSnapshot("v1", "f2", "dev-1", DocSnapshotInput{
		SnapshotID: "snap-bad", BlobID: "b", CoveredSeq: 3, CiphertextBytes: 1,
	}, now); !errors.Is(err, ErrCoveredSeqNotZero) {
		t.Fatalf("init with coveredSeq=3 err = %v, want ErrCoveredSeqNotZero", err)
	}

	if err := st.InitDocSnapshot("v1", "f1", "dev-1", DocSnapshotInput{
		SnapshotID: "snap-1", BlobID: "doc-blob-1", CoveredSeq: 0, CiphertextBytes: 234,
	}, now); err != nil {
		t.Fatalf("InitDocSnapshot: %v", err)
	}
	maxSeq, latest, initialized, err = st.GetDocInfo("v1", "f1")
	if err != nil || !initialized || latest == nil {
		t.Fatalf("GetDocInfo after init = (%d, %+v, %v, %v)", maxSeq, latest, initialized, err)
	}
	if latest.SnapshotID != "snap-1" || latest.CoveredSeq != 0 || latest.BlobID != "doc-blob-1" ||
		latest.CiphertextBytes != 234 || latest.DeviceID != "dev-1" || latest.CreatedAt != now {
		t.Fatalf("latest = %+v", latest)
	}
	if err := st.InitDocSnapshot("v1", "f1", "dev-2", DocSnapshotInput{
		SnapshotID: "snap-2", BlobID: "doc-blob-2", CoveredSeq: 0, CiphertextBytes: 1,
	}, now+1); !errors.Is(err, ErrDocExists) {
		t.Fatalf("re-init err = %v, want ErrDocExists", err)
	}
}

func TestAppendDocUpdateIdempotentAndConflicts(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()
	now := int64(1_000_000_000_000)
	seedFileRow(t, st, "v1", "f1", now)
	seedFileRow(t, st, "v1", "f2", now)

	seq1, created, err := st.AppendDocUpdate("v1", "f1", "dev-1", DocUpdateInput{
		UpdateID: "upd-1", BlobID: "blob-a", CiphertextBytes: 120,
	}, now)
	if err != nil || !created || seq1 <= 0 {
		t.Fatalf("AppendDocUpdate = (%d, %v, %v)", seq1, created, err)
	}

	// events 行与更新同 seq，且带 update_id。
	var evSeq int64
	var evKind string
	var evUpdateID *string
	var evFileID, evDeviceID *string
	if err := st.db.QueryRow(`SELECT seq, kind, file_id, device_id, update_id FROM events WHERE seq = ?`, seq1).
		Scan(&evSeq, &evKind, &evFileID, &evDeviceID, &evUpdateID); err != nil {
		t.Fatalf("read event: %v", err)
	}
	if evKind != "doc_update" || evUpdateID == nil || *evUpdateID != "upd-1" ||
		evFileID == nil || *evFileID != "f1" || evDeviceID == nil || *evDeviceID != "dev-1" {
		t.Fatalf("event = kind=%q update_id=%v file=%v device=%v", evKind, evUpdateID, evFileID, evDeviceID)
	}
	page, err := st.ListEvents("v1", 0, 100)
	if err != nil || len(page.Events) != 1 || page.Events[0].UpdateID == nil || *page.Events[0].UpdateID != "upd-1" {
		t.Fatalf("ListEvents = (%+v, %v)", page, err)
	}

	// 同一 payload 重放：同 seq、created=false、不新增事件。
	seqAgain, created, err := st.AppendDocUpdate("v1", "f1", "dev-2", DocUpdateInput{
		UpdateID: "upd-1", BlobID: "blob-a", CiphertextBytes: 120,
	}, now+10)
	if err != nil || created || seqAgain != seq1 {
		t.Fatalf("replay = (%d, %v, %v), want (%d, false, nil)", seqAgain, created, err, seq1)
	}
	var eventCount int
	_ = st.db.QueryRow(`SELECT COUNT(*) FROM events WHERE kind = 'doc_update'`).Scan(&eventCount)
	if eventCount != 1 {
		t.Fatalf("doc_update events after replay = %d, want 1", eventCount)
	}

	// 同 update_id 不同 blob → 冲突；跨文件占用同 update_id → 冲突。
	if _, _, err := st.AppendDocUpdate("v1", "f1", "dev-1", DocUpdateInput{
		UpdateID: "upd-1", BlobID: "blob-other", CiphertextBytes: 120,
	}, now+11); !errors.Is(err, ErrUpdateConflict) {
		t.Fatalf("same id different blob err = %v, want ErrUpdateConflict", err)
	}
	if _, _, err := st.AppendDocUpdate("v1", "f2", "dev-1", DocUpdateInput{
		UpdateID: "upd-1", BlobID: "blob-a", CiphertextBytes: 120,
	}, now+12); !errors.Is(err, ErrUpdateConflict) {
		t.Fatalf("cross-file update id err = %v, want ErrUpdateConflict", err)
	}

	seq2, created, err := st.AppendDocUpdate("v1", "f1", "dev-1", DocUpdateInput{
		UpdateID: "upd-2", BlobID: "blob-b", CiphertextBytes: 50,
	}, now+13)
	if err != nil || !created || seq2 <= seq1 {
		t.Fatalf("second update = (%d, %v, %v)", seq2, created, err)
	}
	if _, _, err := st.AppendDocUpdate("v1", "missing", "dev-1", DocUpdateInput{
		UpdateID: "upd-3", BlobID: "blob-c",
	}, now+14); !errors.Is(err, ErrNotFound) {
		t.Fatalf("unknown file err = %v, want ErrNotFound", err)
	}
}

func TestListDocUpdatesPagination(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()
	now := int64(1_000_000_000_000)
	seedFileRow(t, st, "v1", "f1", now)

	seqs := make([]int64, 0, 5)
	for i := 1; i <= 5; i++ {
		seq, _, err := st.AppendDocUpdate("v1", "f1", "dev-1", DocUpdateInput{
			UpdateID: "upd-" + string(rune('0'+i)), BlobID: "blob-" + string(rune('0'+i)), CiphertextBytes: int64(i),
		}, now+int64(i))
		if err != nil {
			t.Fatalf("append %d: %v", i, err)
		}
		seqs = append(seqs, seq)
	}

	page, hasMore, err := st.ListDocUpdates("v1", "f1", 0, 2)
	if err != nil || !hasMore || len(page) != 2 {
		t.Fatalf("limit 2 = (%d items, hasMore=%v, %v)", len(page), hasMore, err)
	}
	if page[0].UpdateID != "upd-1" || page[1].UpdateID != "upd-2" {
		t.Fatalf("page = %+v", page)
	}
	if page[0].DeviceID != "dev-1" || page[0].CiphertextBytes != 1 || page[0].CreatedAt != now+1 {
		t.Fatalf("update fields = %+v", page[0])
	}

	rest, hasMore, err := st.ListDocUpdates("v1", "f1", seqs[1], 200)
	if err != nil || hasMore || len(rest) != 3 || rest[0].UpdateID != "upd-3" || rest[2].UpdateID != "upd-5" {
		t.Fatalf("since 2 = (%+v, hasMore=%v, %v)", rest, hasMore, err)
	}

	empty, hasMore, err := st.ListDocUpdates("v1", "f1", seqs[4], 200)
	if err != nil || hasMore || len(empty) != 0 {
		t.Fatalf("since last = (%d items, hasMore=%v, %v)", len(empty), hasMore, err)
	}
	all, hasMore, err := st.ListDocUpdates("v1", "f1", 0, 0)
	if err != nil || hasMore || len(all) != 5 {
		t.Fatalf("default limit = (%d items, hasMore=%v, %v)", len(all), hasMore, err)
	}
	if _, _, err := st.ListDocUpdates("v1", "missing", 0, 10); !errors.Is(err, ErrNotFound) {
		t.Fatalf("unknown file err = %v, want ErrNotFound", err)
	}
}

func TestAddDocSnapshotBoundsAndLatest(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()
	now := int64(1_000_000_000_000)
	seedFileRow(t, st, "v1", "f1", now)

	if err := st.AddDocSnapshot("v1", "f1", "dev-1", DocSnapshotInput{
		SnapshotID: "snap-neg", BlobID: "b0", CoveredSeq: -1, CiphertextBytes: 1,
	}, now); !errors.Is(err, ErrCoveredSeqTooHigh) {
		t.Fatalf("negative covered seq err = %v, want ErrCoveredSeqTooHigh", err)
	}
	if err := st.AddDocSnapshot("v1", "f1", "dev-1", DocSnapshotInput{
		SnapshotID: "snap-0", BlobID: "b0", CoveredSeq: 0, CiphertextBytes: 1,
	}, now); err != nil {
		t.Fatalf("snapshot coveredSeq=0 before updates: %v", err)
	}

	seq1, _, err := st.AppendDocUpdate("v1", "f1", "dev-1", DocUpdateInput{
		UpdateID: "u1", BlobID: "b1", CiphertextBytes: 10,
	}, now+1)
	if err != nil {
		t.Fatalf("append u1: %v", err)
	}
	if err := st.AddDocSnapshot("v1", "f1", "dev-1", DocSnapshotInput{
		SnapshotID: "snap-too-high", BlobID: "b1", CoveredSeq: seq1 + 5, CiphertextBytes: 1,
	}, now+2); !errors.Is(err, ErrCoveredSeqTooHigh) {
		t.Fatalf("coveredSeq above max err = %v, want ErrCoveredSeqTooHigh", err)
	}
	if err := st.AddDocSnapshot("v1", "f1", "dev-1", DocSnapshotInput{
		SnapshotID: "snap-1", BlobID: "b1", CoveredSeq: seq1, CiphertextBytes: 10,
	}, now+3); err != nil {
		t.Fatalf("snapshot at max: %v", err)
	}
	if err := st.AddDocSnapshot("v1", "f1", "dev-1", DocSnapshotInput{
		SnapshotID: "snap-1", BlobID: "b1", CoveredSeq: seq1, CiphertextBytes: 10,
	}, now+4); !errors.Is(err, ErrSnapshotExists) {
		t.Fatalf("duplicate snapshot err = %v, want ErrSnapshotExists", err)
	}

	// latest 取 covered_seq 最大；并列取 created_at 最大（同 covered_seq 再来一个更晚的）。
	if err := st.AddDocSnapshot("v1", "f1", "dev-2", DocSnapshotInput{
		SnapshotID: "snap-1b", BlobID: "b1", CoveredSeq: seq1, CiphertextBytes: 10,
	}, now+5); err != nil {
		t.Fatalf("snapshot tie: %v", err)
	}
	_, latest, _, err := st.GetDocInfo("v1", "f1")
	if err != nil || latest == nil || latest.SnapshotID != "snap-1b" || latest.CoveredSeq != seq1 {
		t.Fatalf("latest = (%+v, %v), want snap-1b", latest, err)
	}
}

func TestGCAccountsDocBlobRefcountsAndDeleteVault(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()
	now := int64(1_000_000_000_000)
	seedFileRow(t, st, "v1", "f1", now)
	seedGCBlob(t, st, "doc-upd-blob", "v1", 0)
	seedGCBlob(t, st, "doc-snap-blob", "v1", 0)
	seedGCBlob(t, st, "doc-orphan", "v1", 0)

	if err := st.InitDocSnapshot("v1", "f1", "dev-1", DocSnapshotInput{
		SnapshotID: "s1", BlobID: "doc-snap-blob", CoveredSeq: 0, CiphertextBytes: 20,
	}, now); err != nil {
		t.Fatalf("init doc snapshot: %v", err)
	}
	if _, _, err := st.AppendDocUpdate("v1", "f1", "dev-1", DocUpdateInput{
		UpdateID: "u1", BlobID: "doc-upd-blob", CiphertextBytes: 10,
	}, now); err != nil {
		t.Fatalf("append doc update: %v", err)
	}

	counts, deleted, err := st.GC(now+10*3600*1000,
		RetentionPolicy{WindowDays: 30, MaxRevisionsPerFile: 50, BlobGraceHours: 1},
		EventsPolicy{})
	if err != nil {
		t.Fatalf("gc: %v", err)
	}
	for _, b := range deleted {
		if b.BlobID == "doc-upd-blob" || b.BlobID == "doc-snap-blob" {
			t.Fatalf("doc blob %q was deleted by gc", b.BlobID)
		}
	}
	if len(deleted) != 1 || deleted[0].BlobID != "doc-orphan" || counts.Blobs != 1 {
		t.Fatalf("deleted = %+v counts.Blobs=%d, want only doc-orphan", deleted, counts.Blobs)
	}
	for _, id := range []string{"doc-upd-blob", "doc-snap-blob"} {
		var refcount int
		if err := st.db.QueryRow(`SELECT refcount FROM blobs WHERE blob_id = ?`, id).Scan(&refcount); err != nil || refcount != 1 {
			t.Fatalf("%s refcount = (%d, %v), want 1", id, refcount, err)
		}
	}

	if err := st.CreateVault("v1", "", now); err != nil {
		t.Fatalf("CreateVault: %v", err)
	}
	dc, err := st.DeleteVault("v1")
	if err != nil {
		t.Fatalf("DeleteVault: %v", err)
	}
	if dc.DocUpdates != 1 || dc.DocSnapshots != 1 || dc.Files != 1 || dc.Blobs != 2 {
		t.Fatalf("DeleteVault counts = %+v", dc)
	}
	var left int
	_ = st.db.QueryRow(`SELECT (SELECT COUNT(*) FROM doc_updates) + (SELECT COUNT(*) FROM doc_snapshots)`).Scan(&left)
	if left != 0 {
		t.Fatalf("doc rows after DeleteVault = %d, want 0", left)
	}
}

func TestGCDocLayerPruneKeepsLatestSnapshot(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()
	t0 := int64(1_700_000_000_000)
	const hour = int64(3_600_000)
	const halfHour = int64(1_800_000)
	seedFileRow(t, st, "v1", "f1", t0)
	seedFileRow(t, st, "v1", "f2", t0)
	for _, id := range []string{"s0-blob", "s1-blob", "s2-blob", "u1-blob", "u2-blob", "u3-blob", "u4-blob", "f2-snap-blob"} {
		seedGCBlob(t, st, id, "v1", 0)
	}
	if err := st.InitDocSnapshot("v1", "f1", "d1", DocSnapshotInput{SnapshotID: "s0", BlobID: "s0-blob", CoveredSeq: 0, CiphertextBytes: 1}, t0); err != nil {
		t.Fatalf("init f1 snapshot: %v", err)
	}
	if err := st.InitDocSnapshot("v1", "f2", "d1", DocSnapshotInput{SnapshotID: "f2-s0", BlobID: "f2-snap-blob", CoveredSeq: 0, CiphertextBytes: 1}, t0); err != nil {
		t.Fatalf("init f2 snapshot: %v", err)
	}
	if _, _, err := st.AppendDocUpdate("v1", "f1", "d1", DocUpdateInput{UpdateID: "u1", BlobID: "u1-blob", CiphertextBytes: 1}, t0+hour); err != nil {
		t.Fatalf("append u1: %v", err)
	}
	seq2, _, err := st.AppendDocUpdate("v1", "f1", "d1", DocUpdateInput{UpdateID: "u2", BlobID: "u2-blob", CiphertextBytes: 1}, t0+2*hour)
	if err != nil {
		t.Fatalf("append u2: %v", err)
	}
	if err := st.AddDocSnapshot("v1", "f1", "d1", DocSnapshotInput{SnapshotID: "s1", BlobID: "s1-blob", CoveredSeq: seq2, CiphertextBytes: 1}, t0+2*hour+halfHour); err != nil {
		t.Fatalf("add s1: %v", err)
	}
	seq3, _, err := st.AppendDocUpdate("v1", "f1", "d1", DocUpdateInput{UpdateID: "u3", BlobID: "u3-blob", CiphertextBytes: 1}, t0+3*hour)
	if err != nil {
		t.Fatalf("append u3: %v", err)
	}
	if err := st.AddDocSnapshot("v1", "f1", "d1", DocSnapshotInput{SnapshotID: "s2", BlobID: "s2-blob", CoveredSeq: seq3, CiphertextBytes: 1}, t0+3*hour+halfHour); err != nil {
		t.Fatalf("add s2: %v", err)
	}
	if _, _, err := st.AppendDocUpdate("v1", "f1", "d1", DocUpdateInput{UpdateID: "u4", BlobID: "u4-blob", CiphertextBytes: 1}, t0+30*hour); err != nil {
		t.Fatalf("append u4: %v", err)
	}
	now := t0 + 50*hour
	baseRetention := RetentionPolicy{WindowDays: 30, MaxRevisionsPerFile: 50, BlobGraceHours: 1}

	// DocGraceHours <= 0 时不做文档层清理。
	noDoc, noDocDeleted, err := st.GC(now, baseRetention, EventsPolicy{})
	if err != nil {
		t.Fatalf("gc with doc grace 0: %v", err)
	}
	if noDoc.DocUpdates != 0 || noDoc.DocSnapshots != 0 || len(noDocDeleted) != 0 {
		t.Fatalf("gc with doc grace 0 = %+v deleted=%v, want no doc pruning", noDoc, noDocDeleted)
	}

	prune := baseRetention
	prune.DocGraceHours = 24
	counts, deleted, err := st.GC(now, prune, EventsPolicy{})
	if err != nil {
		t.Fatalf("gc with doc grace 24: %v", err)
	}
	if counts.DocUpdates != 3 || counts.DocSnapshots != 2 {
		t.Fatalf("doc counts = %+v, want DocUpdates=3 DocSnapshots=2", counts)
	}
	// 被裁掉的 update/快照占用的 blob 变孤儿并按 blob 保护期删除；保留行引用的 blob 保持 refcount=1。
	deletedIDs := make(map[string]bool)
	for _, b := range deleted {
		deletedIDs[b.BlobID] = true
	}
	for _, id := range []string{"s0-blob", "s1-blob", "u1-blob", "u2-blob", "u3-blob"} {
		if !deletedIDs[id] {
			t.Fatalf("orphan blob %q not deleted; deleted=%v", id, deleted)
		}
	}
	for _, id := range []string{"s2-blob", "u4-blob", "f2-snap-blob"} {
		if deletedIDs[id] {
			t.Fatalf("referenced blob %q was deleted", id)
		}
		var refcount int
		if err := st.db.QueryRow(`SELECT refcount FROM blobs WHERE blob_id = ?`, id).Scan(&refcount); err != nil || refcount != 1 {
			t.Fatalf("%s refcount = (%d, %v), want 1", id, refcount, err)
		}
	}

	var f1Updates, f1Snaps, totalSnaps int
	if err := st.db.QueryRow(`SELECT COUNT(*) FROM doc_updates WHERE vault_id = 'v1' AND file_id = 'f1'`).Scan(&f1Updates); err != nil {
		t.Fatalf("count f1 updates: %v", err)
	}
	if err := st.db.QueryRow(`SELECT COUNT(*) FROM doc_snapshots WHERE vault_id = 'v1' AND file_id = 'f1'`).Scan(&f1Snaps); err != nil {
		t.Fatalf("count f1 snapshots: %v", err)
	}
	if err := st.db.QueryRow(`SELECT COUNT(*) FROM doc_snapshots`).Scan(&totalSnaps); err != nil {
		t.Fatalf("count snapshots: %v", err)
	}
	if f1Updates != 1 || f1Snaps != 1 || totalSnaps != 2 {
		t.Fatalf("remaining rows = updates(f1)=%d snaps(f1)=%d totalSnaps=%d, want 1/1/2", f1Updates, f1Snaps, totalSnaps)
	}
	_, latest, initialized, err := st.GetDocInfo("v1", "f1")
	if err != nil || !initialized || latest == nil || latest.SnapshotID != "s2" || latest.CoveredSeq != seq3 {
		t.Fatalf("latest snapshot after gc = (%+v, %v)", latest, err)
	}
	_, latest2, _, err := st.GetDocInfo("v1", "f2")
	if err != nil || latest2 == nil || latest2.SnapshotID != "f2-s0" {
		t.Fatalf("f2 snapshot after gc = (%+v, %v), want kept latest", latest2, err)
	}
}
