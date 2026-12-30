package store

import (
	"errors"
	"testing"
)

func TestCreateRevisionChunkedRevisionsAndRefcounts(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()
	now := int64(1_000_000_000_000)

	for _, id := range []string{"man-1", "chunk-1", "chunk-2", "chunk-3"} {
		if err := st.UpsertBlob("v1", id, 10, now); err != nil {
			t.Fatalf("UpsertBlob %s: %v", id, err)
		}
	}

	rev, created, err := st.CreateRevision("v1", RevisionInput{
		RevID:           "rev-1",
		FileID:          "file-1",
		BlobID:          strPtr("virtual-content-id"),
		ManifestBlobID:  "man-1",
		CiphertextBytes: 123,
		ChunkBlobIDs:    []string{"chunk-1", "chunk-2", "chunk-1", "chunk-3"},
	}, "dev-1", now)
	if err != nil || !created {
		t.Fatalf("CreateRevision = (%+v, %v, %v)", rev, created, err)
	}
	if rev.BlobID == nil || *rev.BlobID != "virtual-content-id" {
		t.Fatalf("content id = %v, want virtual-content-id", rev.BlobID)
	}

	var chunkRows int
	if err := st.db.QueryRow(`SELECT COUNT(*) FROM revision_chunks WHERE rev_id = 'rev-1'`).Scan(&chunkRows); err != nil || chunkRows != 3 {
		t.Fatalf("revision_chunks rows = (%d, %v), want 3 (deduped)", chunkRows, err)
	}
	for _, id := range []string{"man-1", "chunk-1", "chunk-2", "chunk-3"} {
		var refcount int
		if err := st.db.QueryRow(`SELECT refcount FROM blobs WHERE blob_id = ?`, id).Scan(&refcount); err != nil || refcount != 1 {
			t.Fatalf("%s refcount = (%d, %v), want 1", id, refcount, err)
		}
	}
	var virtualRows int
	if err := st.db.QueryRow(`SELECT COUNT(*) FROM blobs WHERE blob_id = 'virtual-content-id'`).Scan(&virtualRows); err != nil || virtualRows != 0 {
		t.Fatalf("virtual content blob rows = (%d, %v), want 0", virtualRows, err)
	}
}

func TestCreateRevisionChunkedValidation(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()
	now := int64(1_000_000_000_000)
	_ = st.UpsertBlob("v1", "man-1", 10, now)
	_ = st.UpsertBlob("v1", "chunk-1", 10, now)
	_ = st.UpsertBlob("v2", "chunk-other-vault", 10, now)

	// chunk 不存在
	if _, _, err := st.CreateRevision("v1", RevisionInput{
		RevID: "rev-missing", FileID: "file-1", BlobID: strPtr("vid"),
		ManifestBlobID: "man-1", ChunkBlobIDs: []string{"chunk-1", "chunk-missing"},
	}, "dev-1", now); !errors.Is(err, ErrBlobNotFound) {
		t.Fatalf("missing chunk err = %v, want ErrBlobNotFound", err)
	}
	// chunk 属于别的 vault
	if _, _, err := st.CreateRevision("v1", RevisionInput{
		RevID: "rev-cross", FileID: "file-1", BlobID: strPtr("vid"),
		ManifestBlobID: "man-1", ChunkBlobIDs: []string{"chunk-other-vault"},
	}, "dev-1", now); !errors.Is(err, ErrBlobNotFound) {
		t.Fatalf("cross-vault chunk err = %v, want ErrBlobNotFound", err)
	}
	// 带 chunk 却没有内容 id
	if _, _, err := st.CreateRevision("v1", RevisionInput{
		RevID: "rev-noid", FileID: "file-1", ManifestBlobID: "man-1",
		ChunkBlobIDs: []string{"chunk-1"},
	}, "dev-1", now); !errors.Is(err, ErrChunkRefsInvalid) {
		t.Fatalf("no content id err = %v, want ErrChunkRefsInvalid", err)
	}
	var n int
	if err := st.db.QueryRow(`SELECT COUNT(*) FROM revisions`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("revisions after failed creates = (%d, %v), want 0", n, err)
	}
	if err := st.db.QueryRow(`SELECT COUNT(*) FROM revision_chunks`).Scan(&n); err != nil || n != 0 {
		t.Fatalf("revision_chunks after failed creates = (%d, %v), want 0", n, err)
	}
}

func TestCreateRevisionChunkedReplayIsIdempotent(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()
	now := int64(1_000_000_000_000)
	for _, id := range []string{"man-1", "chunk-1", "chunk-2"} {
		_ = st.UpsertBlob("v1", id, 10, now)
	}
	in := RevisionInput{
		RevID: "rev-1", FileID: "file-1", BlobID: strPtr("vid"),
		ManifestBlobID: "man-1", CiphertextBytes: 5,
		ChunkBlobIDs: []string{"chunk-1", "chunk-2"},
	}
	first, created, err := st.CreateRevision("v1", in, "dev-1", now)
	if err != nil || !created {
		t.Fatalf("first CreateRevision = (%+v, %v, %v)", first, created, err)
	}
	again, created, err := st.CreateRevision("v1", in, "dev-2", now+7)
	if err != nil {
		t.Fatalf("replay CreateRevision: %v", err)
	}
	if created || again.Seq != first.Seq || again.DeviceID != "dev-1" {
		t.Fatalf("replay = (%+v, created=%v), want original %+v created=false", again, created, first)
	}
	var chunkRows int
	_ = st.db.QueryRow(`SELECT COUNT(*) FROM revision_chunks`).Scan(&chunkRows)
	for _, id := range []string{"man-1", "chunk-1", "chunk-2"} {
		var refcount int
		_ = st.db.QueryRow(`SELECT refcount FROM blobs WHERE blob_id = ?`, id).Scan(&refcount)
		if refcount != 1 {
			t.Fatalf("%s refcount = %d, want 1 after replay", id, refcount)
		}
	}
	if chunkRows != 2 {
		t.Fatalf("revision_chunks rows = %d, want 2 after replay", chunkRows)
	}
}

func seedChunkRevision(t *testing.T, st *Store, revID, vaultID, fileID string, seq int, createdAt int64, contentID string, chunkIDs ...string) {
	t.Helper()
	if _, err := st.db.Exec(`INSERT INTO revisions(rev_id, vault_id, file_id, device_id, created_at, seq, blob_id, manifest_blob_id, ciphertext_bytes)
		VALUES (?,?,?,?,?,?,?,?,1)`, revID, vaultID, fileID, "dev-1", createdAt, seq, contentID, "man-"+revID); err != nil {
		t.Fatalf("seed chunk revision %s: %v", revID, err)
	}
	for _, c := range chunkIDs {
		if _, err := st.db.Exec(`INSERT INTO revision_chunks(rev_id, blob_id) VALUES (?, ?)`, revID, c); err != nil {
			t.Fatalf("seed revision_chunks %s/%s: %v", revID, c, err)
		}
	}
}

func TestGCProtectsAndReclaimsChunkBlobs(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()
	now := int64(1_000_000_000_000)

	// f1：r1（过期、分块）→ r2（分块，窗口内）→ r3（head，分块）
	seedChunkRevision(t, st, "r1", "v1", "f1", 1, now-40*gcDay, "ct-1", "c1a")
	seedChunkRevision(t, st, "r2", "v1", "f1", 2, now-20*gcDay, "ct-2", "c2a", "c2b")
	seedChunkRevision(t, st, "r3", "v1", "f1", 3, now-3600*1000, "ct-3", "c3a", "c3b")
	seedGCParent(t, st, "r2", "r1")
	seedGCParent(t, st, "r3", "r2")

	// 全部 blob 行创建于很久以前、refcount 随便写（GC 会重算），以验证保护与回收。
	for _, id := range []string{"man-r1", "c1a", "man-r2", "c2a", "c2b", "ct-2", "man-r3", "c3a", "c3b", "c-orphan"} {
		seedGCBlob(t, st, id, "v1", 1)
	}

	counts, deleted, err := st.GC(now,
		RetentionPolicy{WindowDays: 30, MaxRevisionsPerFile: 50, BlobGraceHours: 1},
		EventsPolicy{})
	if err != nil {
		t.Fatalf("gc: %v", err)
	}
	if counts.Revisions != 1 || counts.RevisionParents != 1 || counts.RevisionChunks != 1 {
		t.Fatalf("counts = %+v, want revisions=1 parents=1 chunks=1", counts)
	}

	wantDeleted := map[string]bool{
		"man-r1":   true, // r1 的 manifest
		"c1a":      true, // r1 的 chunk
		"ct-2":     true, // r2 的“内容身份 id”在 blobs 里恰好有行 → 分块修订不应计数
		"c-orphan": true,
	}
	if len(deleted) != len(wantDeleted) {
		t.Fatalf("deleted blobs = %+v, want %+v", deleted, wantDeleted)
	}
	for _, b := range deleted {
		if !wantDeleted[b.BlobID] {
			t.Fatalf("unexpected deleted blob %q", b.BlobID)
		}
	}

	// 存活修订的 chunk 与 manifest 必须各被计数一次。
	for _, id := range []string{"man-r2", "c2a", "c2b", "man-r3", "c3a", "c3b"} {
		var refcount int
		if err := st.db.QueryRow(`SELECT refcount FROM blobs WHERE blob_id = ?`, id).Scan(&refcount); err != nil || refcount != 1 {
			t.Fatalf("%s refcount = (%d, %v), want 1", id, refcount, err)
		}
	}

	var chunkRows int
	if err := st.db.QueryRow(`SELECT COUNT(*) FROM revision_chunks`).Scan(&chunkRows); err != nil || chunkRows != 4 {
		t.Fatalf("revision_chunks rows = (%d, %v), want 4 (r2:2 + r3:2)", chunkRows, err)
	}
	var blobs int
	if err := st.db.QueryRow(`SELECT COUNT(*) FROM blobs`).Scan(&blobs); err != nil || blobs != 6 {
		t.Fatalf("blobs rows = (%d, %v), want 6", blobs, err)
	}
}
