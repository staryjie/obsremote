package store

import (
	"errors"
	"testing"
)

func strPtr(s string) *string { return &s }

func seedBlobAt(t *testing.T, st *Store, blobID, vaultID string, createdAt int64, refcount int) {
	t.Helper()
	if _, err := st.db.Exec(`INSERT INTO blobs(blob_id, vault_id, size, created_at, refcount) VALUES (?,?,10,?,?)`,
		blobID, vaultID, createdAt, refcount); err != nil {
		t.Fatalf("seed blob %s: %v", blobID, err)
	}
}

func TestCreateRevisionCreatesFileEventAndRefcounts(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()
	now := int64(1_000_000_000_000)

	if err := st.UpsertBlob("v1", "blob-content", 12, now); err != nil {
		t.Fatalf("UpsertBlob content: %v", err)
	}
	if err := st.UpsertBlob("v1", "blob-manifest", 34, now); err != nil {
		t.Fatalf("UpsertBlob manifest: %v", err)
	}

	rev, created, err := st.CreateRevision("v1", RevisionInput{
		RevID:           "rev-1",
		FileID:          "file-1",
		BlobID:          strPtr("blob-content"),
		ManifestBlobID:  "blob-manifest",
		CiphertextBytes: 40,
	}, "dev-1", now)
	if err != nil {
		t.Fatalf("CreateRevision: %v", err)
	}
	if !created {
		t.Fatal("created = false, want true")
	}
	if rev.Seq <= 0 || rev.VaultID != "v1" || rev.FileID != "file-1" || rev.DeviceID != "dev-1" {
		t.Fatalf("revision = %+v", rev)
	}
	if rev.BlobID == nil || *rev.BlobID != "blob-content" || len(rev.Parents) != 0 {
		t.Fatalf("revision = %+v", rev)
	}

	var files int
	if err := st.db.QueryRow(`SELECT COUNT(*) FROM files WHERE file_id = 'file-1' AND vault_id = 'v1'`).Scan(&files); err != nil || files != 1 {
		t.Fatalf("files row = (%d, %v)", files, err)
	}
	var eventSeq int64
	var kind string
	if err := st.db.QueryRow(`SELECT seq, kind FROM events WHERE rev_id = 'rev-1'`).Scan(&eventSeq, &kind); err != nil {
		t.Fatalf("event row: %v", err)
	}
	if eventSeq != rev.Seq || kind != "revision" {
		t.Fatalf("event = (seq %d, kind %q), want seq %d kind revision", eventSeq, kind, rev.Seq)
	}
	for _, id := range []string{"blob-content", "blob-manifest"} {
		var refcount int
		if err := st.db.QueryRow(`SELECT refcount FROM blobs WHERE blob_id = ?`, id).Scan(&refcount); err != nil || refcount != 1 {
			t.Fatalf("%s refcount = (%d, %v), want 1", id, refcount, err)
		}
	}
}

func TestCreateRevisionReplayIsIdempotent(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()
	now := int64(1_000_000_000_000)
	_ = st.UpsertBlob("v1", "blob-m", 1, now)
	in := RevisionInput{RevID: "rev-1", FileID: "file-1", ManifestBlobID: "blob-m", CiphertextBytes: 0}

	first, created, err := st.CreateRevision("v1", in, "dev-1", now)
	if err != nil || !created {
		t.Fatalf("first CreateRevision = (%+v, %v, %v)", first, created, err)
	}
	again, created, err := st.CreateRevision("v1", in, "dev-2", now+5)
	if err != nil {
		t.Fatalf("replay CreateRevision: %v", err)
	}
	if created {
		t.Fatal("replay created = true, want false")
	}
	if again.Seq != first.Seq || again.DeviceID != "dev-1" || again.CreatedAt != first.CreatedAt {
		t.Fatalf("replay revision = %+v, want original %+v", again, first)
	}
	var events, revs int
	_ = st.db.QueryRow(`SELECT COUNT(*) FROM events WHERE rev_id = 'rev-1'`).Scan(&events)
	_ = st.db.QueryRow(`SELECT COUNT(*) FROM revisions WHERE rev_id = 'rev-1'`).Scan(&revs)
	if events != 1 || revs != 1 {
		t.Fatalf("events=%d revisions=%d, want 1/1", events, revs)
	}
	var refcount int
	_ = st.db.QueryRow(`SELECT refcount FROM blobs WHERE blob_id = 'blob-m'`).Scan(&refcount)
	if refcount != 1 {
		t.Fatalf("manifest refcount = %d, want 1", refcount)
	}
}

func TestCreateRevisionValidatesParents(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()
	now := int64(1_000_000_000_000)
	_ = st.UpsertBlob("v1", "blob-m1", 1, now)
	_ = st.UpsertBlob("v1", "blob-m2", 1, now)
	_ = st.UpsertBlob("v2", "blob-m3", 1, now)

	if _, _, err := st.CreateRevision("v1", RevisionInput{RevID: "base", FileID: "f1", ManifestBlobID: "blob-m1"}, "d", now); err != nil {
		t.Fatalf("base revision: %v", err)
	}
	if _, _, err := st.CreateRevision("v1", RevisionInput{RevID: "other-file", FileID: "f2", ManifestBlobID: "blob-m2"}, "d", now); err != nil {
		t.Fatalf("other file revision: %v", err)
	}
	if _, _, err := st.CreateRevision("v2", RevisionInput{RevID: "other-vault", FileID: "f9", ManifestBlobID: "blob-m3"}, "d", now); err != nil {
		t.Fatalf("other vault revision: %v", err)
	}

	cases := []struct {
		name   string
		parent string
	}{
		{"missing", "nope"},
		{"other file", "other-file"},
		{"other vault", "other-vault"},
	}
	for _, tc := range cases {
		_, _, err := st.CreateRevision("v1", RevisionInput{RevID: "rev-" + tc.name, FileID: "f1", Parents: []string{tc.parent}, ManifestBlobID: "blob-m1"}, "d", now)
		if !errors.Is(err, ErrParentNotFound) {
			t.Fatalf("%s parent: err = %v, want ErrParentNotFound", tc.name, err)
		}
	}
}

func TestCreateRevisionValidatesBlobs(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()
	now := int64(1_000_000_000_000)
	_ = st.UpsertBlob("v1", "blob-m", 1, now)
	_ = st.UpsertBlob("v2", "blob-other-vault", 1, now)

	if _, _, err := st.CreateRevision("v1", RevisionInput{RevID: "r1", FileID: "f1", ManifestBlobID: "blob-missing"}, "d", now); !errors.Is(err, ErrBlobNotFound) {
		t.Fatalf("missing manifest blob: err = %v, want ErrBlobNotFound", err)
	}
	if _, _, err := st.CreateRevision("v1", RevisionInput{RevID: "r2", FileID: "f1", BlobID: strPtr("blob-missing"), ManifestBlobID: "blob-m"}, "d", now); !errors.Is(err, ErrBlobNotFound) {
		t.Fatalf("missing content blob: err = %v, want ErrBlobNotFound", err)
	}
	if _, _, err := st.CreateRevision("v1", RevisionInput{RevID: "r3", FileID: "f1", ManifestBlobID: "blob-other-vault"}, "d", now); !errors.Is(err, ErrBlobNotFound) {
		t.Fatalf("other vault blob: err = %v, want ErrBlobNotFound", err)
	}
	// 失败的尝试不应留下 file 行或事件行。
	var files, events int
	_ = st.db.QueryRow(`SELECT COUNT(*) FROM files`).Scan(&files)
	_ = st.db.QueryRow(`SELECT COUNT(*) FROM events`).Scan(&events)
	if files != 0 || events != 0 {
		t.Fatalf("failed attempts left files=%d events=%d", files, events)
	}
}

func TestCreateRevisionDeleteHasNullBlob(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()
	now := int64(1_000_000_000_000)
	_ = st.UpsertBlob("v1", "blob-m", 1, now)

	rev, created, err := st.CreateRevision("v1", RevisionInput{RevID: "r1", FileID: "f1", ManifestBlobID: "blob-m"}, "d", now)
	if err != nil || !created {
		t.Fatalf("CreateRevision = (%v, %v)", created, err)
	}
	if rev.BlobID != nil {
		t.Fatalf("BlobID = %v, want nil", *rev.BlobID)
	}
	var storedBlob *string
	if err := st.db.QueryRow(`SELECT blob_id FROM revisions WHERE rev_id = 'r1'`).Scan(&storedBlob); err != nil {
		t.Fatalf("read blob_id: %v", err)
	}
	if storedBlob != nil {
		t.Fatalf("stored blob_id = %q, want NULL", *storedBlob)
	}
	var refcount int
	_ = st.db.QueryRow(`SELECT refcount FROM blobs WHERE blob_id = 'blob-m'`).Scan(&refcount)
	if refcount != 1 {
		t.Fatalf("manifest refcount = %d, want 1", refcount)
	}
}

func TestCreateRevisionRejectsCrossVaultFileAndRev(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()
	now := int64(1_000_000_000_000)
	_ = st.UpsertBlob("v1", "blob-m1", 1, now)
	_ = st.UpsertBlob("v2", "blob-m2", 1, now)

	if _, _, err := st.CreateRevision("v1", RevisionInput{RevID: "rev-1", FileID: "f1", ManifestBlobID: "blob-m1"}, "d", now); err != nil {
		t.Fatalf("v1 revision: %v", err)
	}
	if _, _, err := st.CreateRevision("v2", RevisionInput{RevID: "rev-2", FileID: "f1", ManifestBlobID: "blob-m2"}, "d", now); !errors.Is(err, ErrFileConflict) {
		t.Fatalf("file in other vault: err = %v, want ErrFileConflict", err)
	}
	if _, _, err := st.CreateRevision("v2", RevisionInput{RevID: "rev-1", FileID: "f2", ManifestBlobID: "blob-m2"}, "d", now); !errors.Is(err, ErrRevConflict) {
		t.Fatalf("rev in other vault: err = %v, want ErrRevConflict", err)
	}
}

func TestListFileHeadsSingleAndMultipleHeads(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()
	now := int64(1_000_000_000_000)
	_ = st.UpsertBlob("v1", "blob-m", 1, now)

	// f1: r1 → r2（链）
	_, _, _ = st.CreateRevision("v1", RevisionInput{RevID: "r1", FileID: "f1", ManifestBlobID: "blob-m"}, "d", now)
	_, _, _ = st.CreateRevision("v1", RevisionInput{RevID: "r2", FileID: "f1", Parents: []string{"r1"}, ManifestBlobID: "blob-m"}, "d", now)
	// f2: r3、r4 两个并行 head
	_, _, _ = st.CreateRevision("v1", RevisionInput{RevID: "r3", FileID: "f2", ManifestBlobID: "blob-m"}, "d", now)
	_, _, _ = st.CreateRevision("v1", RevisionInput{RevID: "r4", FileID: "f2", ManifestBlobID: "blob-m"}, "d", now)
	// v2 的文件不应出现
	_ = st.UpsertBlob("v2", "blob-m2", 1, now)
	_, _, _ = st.CreateRevision("v2", RevisionInput{RevID: "rv", FileID: "f3", ManifestBlobID: "blob-m2"}, "d", now)

	heads, err := st.ListFileHeads("v1")
	if err != nil {
		t.Fatalf("ListFileHeads: %v", err)
	}
	if len(heads) != 2 || heads[0].FileID != "f1" || heads[1].FileID != "f2" {
		t.Fatalf("files = %+v", heads)
	}
	if len(heads[0].Heads) != 1 || heads[0].Heads[0].RevID != "r2" || len(heads[0].Heads[0].Parents) != 1 || heads[0].Heads[0].Parents[0] != "r1" {
		t.Fatalf("f1 heads = %+v", heads[0].Heads)
	}
	if len(heads[1].Heads) != 2 {
		t.Fatalf("f2 heads = %+v, want 2", heads[1].Heads)
	}
	got := []string{heads[1].Heads[0].RevID, heads[1].Heads[1].RevID}
	if got[0] != "r3" || got[1] != "r4" {
		t.Fatalf("f2 head order = %v, want [r3 r4] (seq asc)", got)
	}
}

func TestGetFileHeadsSingleFile(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()
	now := int64(1_000_000_000_000)
	_ = st.UpsertBlob("v1", "blob-m", 1, now)

	_, _, _ = st.CreateRevision("v1", RevisionInput{RevID: "r1", FileID: "f1", ManifestBlobID: "blob-m"}, "d", now)
	_, _, _ = st.CreateRevision("v1", RevisionInput{RevID: "r2", FileID: "f1", Parents: []string{"r1"}, ManifestBlobID: "blob-m"}, "d", now)
	_, _, _ = st.CreateRevision("v1", RevisionInput{RevID: "r3", FileID: "f2", ManifestBlobID: "blob-m"}, "d", now)
	_, _, _ = st.CreateRevision("v1", RevisionInput{RevID: "r4", FileID: "f2", ManifestBlobID: "blob-m"}, "d", now)

	heads, ok, err := st.GetFileHeads("v1", "f1")
	if err != nil || !ok {
		t.Fatalf("GetFileHeads f1 = (%v, %v, %v)", heads, ok, err)
	}
	if len(heads) != 1 || heads[0].RevID != "r2" || len(heads[0].Parents) != 1 || heads[0].Parents[0] != "r1" {
		t.Fatalf("f1 heads = %+v", heads)
	}
	heads, ok, err = st.GetFileHeads("v1", "f2")
	if err != nil || !ok || len(heads) != 2 {
		t.Fatalf("GetFileHeads f2 = (%+v, %v, %v)", heads, ok, err)
	}
	if _, ok, err := st.GetFileHeads("v1", "missing"); err != nil || ok {
		t.Fatalf("missing file = (ok=%v, err=%v), want not found", ok, err)
	}
	if _, ok, err := st.GetFileHeads("v2", "f1"); err != nil || ok {
		t.Fatalf("other vault = (ok=%v, err=%v), want not found", ok, err)
	}
}

func TestListRevisionsCursorAndLimit(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()
	now := int64(1_000_000_000_000)
	_ = st.UpsertBlob("v1", "blob-m", 1, now)

	prev := ""
	var seqs []int64
	for _, id := range []string{"r1", "r2", "r3", "r4", "r5"} {
		in := RevisionInput{RevID: id, FileID: "f1", ManifestBlobID: "blob-m"}
		if prev != "" {
			in.Parents = []string{prev}
		}
		rev, _, err := st.CreateRevision("v1", in, "d", now)
		if err != nil {
			t.Fatalf("create %s: %v", id, err)
		}
		seqs = append(seqs, rev.Seq)
		prev = id
	}

	got, err := st.ListRevisions("v1", "f1", 2, 0)
	if err != nil {
		t.Fatalf("ListRevisions: %v", err)
	}
	if len(got) != 2 || got[0].RevID != "r5" || got[1].RevID != "r4" {
		t.Fatalf("first page = %+v", got)
	}
	if len(got[0].Parents) != 1 || got[0].Parents[0] != "r4" {
		t.Fatalf("r5 parents = %+v", got[0].Parents)
	}

	got, err = st.ListRevisions("v1", "f1", 2, seqs[3]) // before r4's seq → 含 r3, r2
	if err != nil {
		t.Fatalf("ListRevisions cursor: %v", err)
	}
	if len(got) != 2 || got[0].RevID != "r3" || got[1].RevID != "r2" {
		t.Fatalf("second page = %+v", got)
	}
	if got[0].Seq >= seqs[3] || got[1].Seq >= seqs[3] {
		t.Fatalf("cursor not respected: seqs %+v", seqs)
	}

	// limit 缺省与上限
	got, err = st.ListRevisions("v1", "f1", 0, 0)
	if err != nil || len(got) != 5 {
		t.Fatalf("default limit = (%d, %v), want 5", len(got), err)
	}
	// 其它文件 / 其它 vault 查不到
	other, err := st.ListRevisions("v1", "f2", 10, 0)
	if err != nil || len(other) != 0 {
		t.Fatalf("other file = %+v", other)
	}
	crossVault, err := st.ListRevisions("v2", "f1", 10, 0)
	if err != nil || len(crossVault) != 0 {
		t.Fatalf("cross vault = %+v", crossVault)
	}
}

func TestGCBlobGraceProtectsFreshOrphans(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()
	now := int64(1_000_000_000_000)

	seedBlobAt(t, st, "blob-fresh-orphan", "v1", now-1*3600*1000, 0)
	seedBlobAt(t, st, "blob-old-orphan", "v1", now-50*3600*1000, 0)

	counts, deleted, err := st.GC(now,
		RetentionPolicy{WindowDays: 30, MaxRevisionsPerFile: 50, BlobGraceHours: 24},
		EventsPolicy{})
	if err != nil {
		t.Fatalf("GC: %v", err)
	}
	if counts.Blobs != 1 || len(deleted) != 1 || deleted[0].BlobID != "blob-old-orphan" {
		t.Fatalf("counts=%+v deleted=%+v", counts, deleted)
	}
	var fresh int
	if err := st.db.QueryRow(`SELECT COUNT(*) FROM blobs WHERE blob_id = 'blob-fresh-orphan'`).Scan(&fresh); err != nil || fresh != 1 {
		t.Fatalf("fresh orphan should survive grace window: (%d, %v)", fresh, err)
	}
}

func TestGCGraceZeroDeletesNewOrphansImmediately(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()
	now := int64(1_000_000_000_000)
	seedBlobAt(t, st, "blob-fresh-orphan", "v1", now-1000, 0)

	counts, deleted, err := st.GC(now, RetentionPolicy{WindowDays: 30, MaxRevisionsPerFile: 50}, EventsPolicy{})
	if err != nil {
		t.Fatalf("GC: %v", err)
	}
	if counts.Blobs != 1 || len(deleted) != 1 {
		t.Fatalf("counts=%+v deleted=%+v, want orphan deleted with grace 0", counts, deleted)
	}
}

func TestGCUnreferencesBlobOfPrunedRevision(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()
	now := int64(1_000_000_000_000)

	// 旧修订 r1 引用的内容 blob 只被 r1 引用；r1 被窗口淘汰后 blob 应死。
	_ = st.UpsertBlob("v1", "blob-m1", 1, now-40*gcDay)
	_ = st.UpsertBlob("v1", "blob-c1", 1, now-40*gcDay)
	_ = st.UpsertBlob("v1", "blob-m2", 1, now)
	if _, _, err := st.CreateRevision("v1", RevisionInput{RevID: "r1", FileID: "f1", BlobID: strPtr("blob-c1"), ManifestBlobID: "blob-m1"}, "d", now-40*gcDay); err != nil {
		t.Fatalf("r1: %v", err)
	}
	// 把根修订 r1 的 created_at 往前挪，保证它落在窗口外。
	if _, err := st.db.Exec(`UPDATE revisions SET created_at = ? WHERE rev_id = 'r1'`, now-40*gcDay); err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.CreateRevision("v1", RevisionInput{RevID: "r2", FileID: "f1", Parents: []string{"r1"}, ManifestBlobID: "blob-m2"}, "d", now); err != nil {
		t.Fatalf("r2: %v", err)
	}

	counts, deleted, err := st.GC(now, RetentionPolicy{WindowDays: 30, MaxRevisionsPerFile: 50}, EventsPolicy{})
	if err != nil {
		t.Fatalf("GC: %v", err)
	}
	// r1 是 r2 的父（非 head）且超窗口 → 被删；r2 head 保留。
	if counts.Revisions != 1 {
		t.Fatalf("counts = %+v, want 1 revision pruned", counts)
	}
	// r1 删除后 blob-c1 与 blob-m1 均 0 引用，且创建已超 24h 保护期 → 删；r2 的 blob-m2 保留。
	if counts.Blobs != 2 || len(deleted) != 2 {
		t.Fatalf("counts = %+v, deleted = %+v, want blob-c1 + blob-m1 deleted", counts, deleted)
	}
	var keep int
	if err := st.db.QueryRow(`SELECT COUNT(*) FROM blobs WHERE blob_id = 'blob-m2'`).Scan(&keep); err != nil || keep != 1 {
		t.Fatalf("manifest of head should remain: (%d, %v)", keep, err)
	}
}
