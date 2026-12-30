package store

import "testing"

func seedRevisionEvent(t *testing.T, st *Store, vaultID, revID, fileID, parents string, now int64) *Revision {
	t.Helper()
	if err := st.UpsertBlob(vaultID, "m-"+revID, 5, now); err != nil {
		t.Fatalf("UpsertBlob manifest %s: %v", revID, err)
	}
	in := RevisionInput{RevID: revID, FileID: fileID, ManifestBlobID: "m-" + revID}
	if parents != "" {
		in.Parents = []string{parents}
	}
	rev, created, err := st.CreateRevision(vaultID, in, "dev-x", now)
	if err != nil {
		t.Fatalf("CreateRevision %s: %v", revID, err)
	}
	if !created {
		t.Fatalf("CreateRevision %s: created=false", revID)
	}
	return rev
}

func TestListEventsEmptyAndVaultIsolation(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()

	page, err := st.ListEvents("v1", 0, 0)
	if err != nil {
		t.Fatalf("ListEvents empty: %v", err)
	}
	if len(page.Events) != 0 || page.LastSeq != 0 || page.ResyncRequired {
		t.Fatalf("empty page = %+v", page)
	}

	seedRevisionEvent(t, st, "v1", "a", "f1", "", 1000)
	seedRevisionEvent(t, st, "v2", "b", "f2", "", 1001)

	page, err = st.ListEvents("v1", 0, 10)
	if err != nil {
		t.Fatalf("ListEvents v1: %v", err)
	}
	if len(page.Events) != 1 || page.Events[0].VaultID != "v1" || page.Events[0].Kind != "revision" {
		t.Fatalf("v1 events = %+v", page.Events)
	}
	if page.Events[0].FileID == nil || *page.Events[0].FileID != "f1" {
		t.Fatalf("v1 event file = %+v", page.Events[0].FileID)
	}
	if page.Events[0].RevID == nil || *page.Events[0].RevID != "a" {
		t.Fatalf("v1 event rev = %+v", page.Events[0].RevID)
	}
	if page.Events[0].DeviceID == nil || *page.Events[0].DeviceID != "dev-x" {
		t.Fatalf("v1 event device = %+v", page.Events[0].DeviceID)
	}
}

func TestListEventsPagination(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()

	a := seedRevisionEvent(t, st, "v1", "a", "f1", "", 1000)
	seedRevisionEvent(t, st, "v2", "x", "fx", "", 1001)
	b := seedRevisionEvent(t, st, "v1", "b", "f1", "a", 1002)
	c := seedRevisionEvent(t, st, "v1", "c", "f2", "", 1003)

	page, err := st.ListEvents("v1", 0, 2)
	if err != nil {
		t.Fatalf("ListEvents page1: %v", err)
	}
	if len(page.Events) != 2 || page.Events[0].Seq != a.Seq || page.Events[1].Seq != b.Seq {
		t.Fatalf("page1 = %+v", page.Events)
	}
	if page.LastSeq != b.Seq || page.ResyncRequired {
		t.Fatalf("page1 lastSeq=%d resync=%v want %d false", page.LastSeq, page.ResyncRequired, b.Seq)
	}

	page, err = st.ListEvents("v1", page.LastSeq, 10)
	if err != nil {
		t.Fatalf("ListEvents page2: %v", err)
	}
	if len(page.Events) != 1 || page.Events[0].Seq != c.Seq || page.LastSeq != c.Seq {
		t.Fatalf("page2 = %+v lastSeq=%d", page.Events, page.LastSeq)
	}

	page, err = st.ListEvents("v1", c.Seq, 10)
	if err != nil {
		t.Fatalf("ListEvents tail: %v", err)
	}
	if len(page.Events) != 0 || page.LastSeq != c.Seq || page.ResyncRequired {
		t.Fatalf("tail = %+v", page)
	}
}

func TestListEventsResyncRequiredAfterGC(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()

	a := seedRevisionEvent(t, st, "v1", "a", "f1", "", 1000)
	b := seedRevisionEvent(t, st, "v1", "b", "f1", "a", 1001)
	c := seedRevisionEvent(t, st, "v1", "c", "f2", "", 1002)

	// 模拟事件 GC：删掉最老的 a 事件行。
	if _, err := st.db.Exec(`DELETE FROM events WHERE seq = ?`, a.Seq); err != nil {
		t.Fatalf("delete old event: %v", err)
	}

	// 游标指向已清理的 seq：必须要求全量对账。
	page, err := st.ListEvents("v1", a.Seq, 10)
	if err != nil {
		t.Fatalf("ListEvents stale cursor: %v", err)
	}
	if !page.ResyncRequired {
		t.Fatalf("resyncRequired = false, want true (since=%d)", a.Seq)
	}
	if len(page.Events) != 2 || page.Events[0].Seq != b.Seq || page.Events[1].Seq != c.Seq {
		t.Fatalf("stale cursor events = %+v", page.Events)
	}

	// since=0 从头回放不算失效。
	page, err = st.ListEvents("v1", 0, 10)
	if err != nil {
		t.Fatalf("ListEvents since=0: %v", err)
	}
	if page.ResyncRequired {
		t.Fatalf("since=0 resyncRequired = true, want false")
	}

	// 指向最新 seq：已追平，不算失效。
	page, err = st.ListEvents("v1", c.Seq, 10)
	if err != nil {
		t.Fatalf("ListEvents at head: %v", err)
	}
	if page.ResyncRequired || len(page.Events) != 0 {
		t.Fatalf("at head = %+v", page)
	}

	// 指向仍保留的 b：正常增量。
	page, err = st.ListEvents("v1", b.Seq, 10)
	if err != nil {
		t.Fatalf("ListEvents valid cursor: %v", err)
	}
	if page.ResyncRequired || len(page.Events) != 1 || page.Events[0].Seq != c.Seq {
		t.Fatalf("valid cursor = %+v", page)
	}
}
