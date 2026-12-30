package httpapi

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"obsremote/hub/internal/store"
)

const (
	docSnap1 = "11111111-1111-4111-8111-111111111111"
	docSnap2 = "22222222-2222-4222-8222-222222222222"
	docUpd1  = "33333333-3333-4333-8333-333333333333"
	docUpd2  = "44444444-4444-4444-8444-444444444444"
	docUpd3  = "55555555-5555-4555-8555-555555555555"
)

func seedDocFile(t *testing.T, e *eventsEnv) {
	t.Helper()
	now := time.Now().UnixMilli()
	if err := e.store.UpsertBlob(syncVault, blobA, 8, now); err != nil {
		t.Fatalf("UpsertBlob A: %v", err)
	}
	if err := e.store.UpsertBlob(syncVault, blobB, 8, now); err != nil {
		t.Fatalf("UpsertBlob B: %v", err)
	}
	if _, _, err := e.store.CreateRevision(syncVault, store.RevisionInput{
		RevID: revID1, FileID: fileID1, BlobID: stringPtr(blobA), ManifestBlobID: blobB, CiphertextBytes: 8,
	}, "dev-seed", now); err != nil {
		t.Fatalf("seed revision: %v", err)
	}
}

func docPath(suffix string) string {
	return "/api/v1/vaults/" + syncVault + "/files/" + fileID1 + suffix
}

func TestDocGetAndInitEndpoints(t *testing.T) {
	e := newEventsEnv(t)
	token := e.auth(t, syncVault)
	seedDocFile(t, e)

	if w := e.doJSON(http.MethodGet, docPath("/doc"), "", nil); w.Code != http.StatusUnauthorized {
		t.Fatalf("no auth = %d", w.Code)
	}
	if w := e.doJSON(http.MethodGet, "/api/v1/vaults/other/files/"+fileID1+"/doc", token, nil); w.Code != http.StatusForbidden {
		t.Fatalf("wrong vault = %d", w.Code)
	}
	if w := e.doJSON(http.MethodGet, "/api/v1/vaults/"+syncVault+"/files/ffffffff-ffff-4fff-8fff-fffffffffffe/doc", token, nil); w.Code != http.StatusNotFound {
		t.Fatalf("unknown file = %d body=%s", w.Code, w.Body.String())
	}

	w := e.doJSON(http.MethodGet, docPath("/doc"), token, nil)
	if w.Code != http.StatusOK {
		t.Fatalf("get doc = %d body=%s", w.Code, w.Body.String())
	}
	var info struct {
		FileID         string          `json:"fileId"`
		Initialized    bool            `json:"initialized"`
		LatestSnapshot json.RawMessage `json:"latestSnapshot"`
		MaxUpdateSeq   int64           `json:"maxUpdateSeq"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &info); err != nil {
		t.Fatalf("parse get doc: %v", err)
	}
	if info.FileID != fileID1 || info.Initialized || info.MaxUpdateSeq != 0 || string(info.LatestSnapshot) != "null" {
		t.Fatalf("fresh doc info = %+v (latest=%s)", info, info.LatestSnapshot)
	}

	// 参数校验：坏 blob、coveredSeq≠0。
	if w := e.doJSON(http.MethodPost, docPath("/doc"), token, map[string]any{
		"snapshotId": docSnap1, "blobId": "not-hex", "coveredSeq": 0, "ciphertextBytes": 100,
	}); w.Code != http.StatusBadRequest {
		t.Fatalf("bad blob = %d", w.Code)
	}
	if w := e.doJSON(http.MethodPost, docPath("/doc"), token, map[string]any{
		"snapshotId": docSnap1, "blobId": blobA, "coveredSeq": 5, "ciphertextBytes": 100,
	}); w.Code != http.StatusBadRequest {
		t.Fatalf("coveredSeq=5 = %d", w.Code)
	}
	if w := e.doJSON(http.MethodPost, docPath("/doc"), token, map[string]any{
		"snapshotId": "not-a-uuid", "blobId": blobA, "coveredSeq": 0, "ciphertextBytes": 100,
	}); w.Code != http.StatusBadRequest {
		t.Fatalf("bad snapshot id = %d", w.Code)
	}

	w = e.doJSON(http.MethodPost, docPath("/doc"), token, map[string]any{
		"snapshotId": docSnap1, "blobId": blobA, "coveredSeq": 0, "ciphertextBytes": 100,
	})
	if w.Code != http.StatusCreated {
		t.Fatalf("init doc = %d body=%s", w.Code, w.Body.String())
	}
	var initBody struct {
		SnapshotID string `json:"snapshotId"`
		CoveredSeq int64  `json:"coveredSeq"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &initBody); err != nil || initBody.SnapshotID != docSnap1 || initBody.CoveredSeq != 0 {
		t.Fatalf("init body = %+v err=%v", initBody, err)
	}
	// 重复初始化（不同 snapshotId）→ 409 doc_exists
	if w := e.doJSON(http.MethodPost, docPath("/doc"), token, map[string]any{
		"snapshotId": docSnap2, "blobId": blobA, "coveredSeq": 0, "ciphertextBytes": 100,
	}); w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), "doc_exists") {
		t.Fatalf("re-init = %d body=%s", w.Code, w.Body.String())
	}

	w = e.doJSON(http.MethodGet, docPath("/doc"), token, nil)
	if err := json.Unmarshal(w.Body.Bytes(), &info); err != nil {
		t.Fatalf("parse doc after init: %v", err)
	}
	if !info.Initialized || info.MaxUpdateSeq != 0 {
		t.Fatalf("doc after init = %+v", info)
	}
	var hasSnap bool
	var latest map[string]any
	if err := json.Unmarshal(info.LatestSnapshot, &latest); err != nil {
		t.Fatalf("latestSnapshot parse: %v (%s)", err, info.LatestSnapshot)
	}
	if latest["snapshotId"] == docSnap1 {
		hasSnap = true
	}
	if !hasSnap || latest["coveredSeq"].(float64) != 0 || latest["blobId"] != blobA ||
		latest["ciphertextBytes"].(float64) != 100 || latest["createdAt"].(float64) <= 0 {
		t.Fatalf("latestSnapshot = %+v", latest)
	}
}

func TestDocUpdatesListPaginationAndEvent(t *testing.T) {
	e := newEventsEnv(t)
	token := e.auth(t, syncVault)
	seedDocFile(t, e)

	sub, cancel := e.broker.Subscribe(syncVault)
	defer cancel()

	// 未初始化也能直接追加更新（客户端保证顺序；这里测服务端语义）。
	w := e.doJSON(http.MethodPost, docPath("/updates"), token, map[string]any{
		"updateId": docUpd1, "blobId": blobA, "ciphertextBytes": 120,
	})
	if w.Code != http.StatusCreated {
		t.Fatalf("post update 1 = %d body=%s", w.Code, w.Body.String())
	}
	var updResp struct {
		UpdateID string `json:"updateId"`
		Seq      int64  `json:"seq"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &updResp); err != nil || updResp.UpdateID != docUpd1 || updResp.Seq <= 0 {
		t.Fatalf("update 1 body = %+v err=%v", updResp, err)
	}
	seq1 := updResp.Seq

	select {
	case ev, ok := <-sub.Ch:
		if !ok {
			t.Fatal("broker channel closed")
		}
		if ev.Kind != "doc_update" || ev.UpdateID == nil || *ev.UpdateID != docUpd1 || ev.Seq != seq1 ||
			ev.FileID == nil || *ev.FileID != fileID1 || ev.DeviceID == nil || *ev.DeviceID == "" {
			t.Fatalf("broadcast event = %+v", ev)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("no broadcast for doc_update")
	}

	// 同 payload 重放 → 200 同 seq，且不重复广播。
	w = e.doJSON(http.MethodPost, docPath("/updates"), token, map[string]any{
		"updateId": docUpd1, "blobId": blobA, "ciphertextBytes": 120,
	})
	if w.Code != http.StatusOK {
		t.Fatalf("replay = %d body=%s", w.Code, w.Body.String())
	}
	if err := json.Unmarshal(w.Body.Bytes(), &updResp); err != nil || updResp.Seq != seq1 {
		t.Fatalf("replay body = %+v err=%v", updResp, err)
	}
	select {
	case ev := <-sub.Ch:
		t.Fatalf("unexpected broadcast on replay: %+v", ev)
	case <-time.After(50 * time.Millisecond):
	}

	// 同 updateId 不同 blob → 400 invalid_request
	if w := e.doJSON(http.MethodPost, docPath("/updates"), token, map[string]any{
		"updateId": docUpd1, "blobId": blobB, "ciphertextBytes": 120,
	}); w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "invalid_request") {
		t.Fatalf("conflict = %d body=%s", w.Code, w.Body.String())
	}

	// 第二条更新
	w = e.doJSON(http.MethodPost, docPath("/updates"), token, map[string]any{
		"updateId": docUpd2, "blobId": blobB, "ciphertextBytes": 60,
	})
	if w.Code != http.StatusCreated {
		t.Fatalf("post update 2 = %d body=%s", w.Code, w.Body.String())
	}
	<-sub.Ch // 消费第二条广播，避免通道泄漏

	// 校验：鉴权/越权/坏参数/未知文件/坏 UUID。
	if w := e.doJSON(http.MethodPost, docPath("/updates"), "", map[string]any{}); w.Code != http.StatusUnauthorized {
		t.Fatalf("no auth = %d", w.Code)
	}
	if w := e.doJSON(http.MethodPost, "/api/v1/vaults/other/files/"+fileID1+"/updates", token, map[string]any{}); w.Code != http.StatusForbidden {
		t.Fatalf("wrong vault = %d", w.Code)
	}
	if w := e.doJSON(http.MethodPost, docPath("/updates"), token, map[string]any{
		"updateId": "bad", "blobId": blobA, "ciphertextBytes": 1,
	}); w.Code != http.StatusBadRequest {
		t.Fatalf("bad updateId = %d", w.Code)
	}
	if w := e.doJSON(http.MethodPost, docPath("/updates"), token, map[string]any{
		"updateId": docUpd3, "blobId": blobA, "ciphertextBytes": -1,
	}); w.Code != http.StatusBadRequest {
		t.Fatalf("negative bytes = %d", w.Code)
	}
	if w := e.doJSON(http.MethodPost, "/api/v1/vaults/"+syncVault+"/files/ffffffff-ffff-4fff-8fff-fffffffffffe/updates", token, map[string]any{
		"updateId": docUpd3, "blobId": blobA, "ciphertextBytes": 1,
	}); w.Code != http.StatusNotFound {
		t.Fatalf("unknown file = %d", w.Code)
	}

	// GET updates：分页、hasMore、since、limit 校验。
	type updList struct {
		Updates []struct {
			UpdateID        string `json:"updateId"`
			Seq             int64  `json:"seq"`
			BlobID          string `json:"blobId"`
			CiphertextBytes int64  `json:"ciphertextBytes"`
			DeviceID        string `json:"deviceId"`
			CreatedAt       int64  `json:"createdAt"`
		} `json:"updates"`
		Limit   int  `json:"limit"`
		HasMore bool `json:"hasMore"`
	}
	parse := func(w *httptest.ResponseRecorder) updList {
		t.Helper()
		var out updList
		if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
			t.Fatalf("parse updates: %v body=%s", err, w.Body.String())
		}
		return out
	}
	page := parse(e.doJSON(http.MethodGet, docPath("/updates?since=0&limit=1"), token, nil))
	if len(page.Updates) != 1 || !page.HasMore || page.Limit != 1 || page.Updates[0].UpdateID != docUpd1 {
		t.Fatalf("page1 = %+v", page)
	}
	if page.Updates[0].Seq != seq1 || page.Updates[0].BlobID != blobA || page.Updates[0].CiphertextBytes != 120 ||
		page.Updates[0].DeviceID == "" || page.Updates[0].CreatedAt <= 0 {
		t.Fatalf("page1 entry = %+v", page.Updates[0])
	}
	page = parse(e.doJSON(http.MethodGet, docPath("/updates?since="+strconv.FormatInt(seq1, 10)), token, nil))
	if len(page.Updates) != 1 || page.HasMore || page.Updates[0].UpdateID != docUpd2 || page.Limit != 200 {
		t.Fatalf("page2 = %+v", page)
	}
	page = parse(e.doJSON(http.MethodGet, docPath("/updates?since="+strconv.FormatInt(page.Updates[0].Seq, 10)), token, nil))
	if len(page.Updates) != 0 || page.HasMore {
		t.Fatalf("page3 = %+v", page)
	}
	if w := e.doJSON(http.MethodGet, docPath("/updates?since=abc"), token, nil); w.Code != http.StatusBadRequest {
		t.Fatalf("bad since = %d", w.Code)
	}
	if w := e.doJSON(http.MethodGet, docPath("/updates?limit=0"), token, nil); w.Code != http.StatusBadRequest {
		t.Fatalf("limit 0 = %d", w.Code)
	}
	if w := e.doJSON(http.MethodGet, docPath("/updates?limit=1000"), token, nil); w.Code != http.StatusOK {
		t.Fatalf("limit 1000 = %d", w.Code)
	} else if page := parse(w); page.Limit != 500 {
		t.Fatalf("limit 1000 clamp = %d, want 500", page.Limit)
	}

	// /events 能看到 doc_update 事件并带 updateId。
	w = e.doJSON(http.MethodGet, "/api/v1/vaults/"+syncVault+"/events?since=0", token, nil)
	if w.Code != http.StatusOK {
		t.Fatalf("events = %d", w.Code)
	}
	var evBody struct {
		Events []struct {
			Kind     string  `json:"kind"`
			UpdateID *string `json:"updateId"`
		} `json:"events"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &evBody); err != nil {
		t.Fatalf("parse events: %v", err)
	}
	found := false
	for _, ev := range evBody.Events {
		if ev.Kind == "doc_update" && ev.UpdateID != nil && *ev.UpdateID == docUpd1 {
			found = true
		}
	}
	if !found {
		t.Fatalf("events body has no doc_update event: %s", w.Body.String())
	}
}

func TestDocSnapshotsEndpointBoundsAndLatest(t *testing.T) {
	e := newEventsEnv(t)
	token := e.auth(t, syncVault)
	seedDocFile(t, e)

	// 初始化（= 首个快照）
	if w := e.doJSON(http.MethodPost, docPath("/doc"), token, map[string]any{
		"snapshotId": docSnap1, "blobId": blobA, "coveredSeq": 0, "ciphertextBytes": 90,
	}); w.Code != http.StatusCreated {
		t.Fatalf("init = %d body=%s", w.Code, w.Body.String())
	}
	// 初始化后不能通过 snapshots 端点重复用同一 snapshotId → 409 snapshot_exists
	if w := e.doJSON(http.MethodPost, docPath("/snapshots"), token, map[string]any{
		"snapshotId": docSnap1, "blobId": blobA, "coveredSeq": 0, "ciphertextBytes": 90,
	}); w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), "snapshot_exists") {
		t.Fatalf("dup snapshot = %d body=%s", w.Code, w.Body.String())
	}

	// 追加两条更新并拿 seq
	var seq1, seq2 int64
	for i, id := range []string{docUpd1, docUpd2} {
		w := e.doJSON(http.MethodPost, docPath("/updates"), token, map[string]any{
			"updateId": id, "blobId": blobA, "ciphertextBytes": 10,
		})
		if w.Code != http.StatusCreated {
			t.Fatalf("post update %d = %d body=%s", i, w.Code, w.Body.String())
		}
		var resp struct {
			Seq int64 `json:"seq"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
			t.Fatalf("parse update resp: %v", err)
		}
		if i == 0 {
			seq1 = resp.Seq
		} else {
			seq2 = resp.Seq
		}
	}

	// coveredSeq 超过当前最大 seq → 400
	if w := e.doJSON(http.MethodPost, docPath("/snapshots"), token, map[string]any{
		"snapshotId": docSnap2, "blobId": blobA, "coveredSeq": seq2 + 1, "ciphertextBytes": 90,
	}); w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "invalid_request") {
		t.Fatalf("too high = %d body=%s", w.Code, w.Body.String())
	}
	if w := e.doJSON(http.MethodPost, docPath("/snapshots"), token, map[string]any{
		"snapshotId": docSnap2, "blobId": blobA, "coveredSeq": -1, "ciphertextBytes": 90,
	}); w.Code != http.StatusBadRequest {
		t.Fatalf("negative covered = %d", w.Code)
	}
	// 合法追加
	if w := e.doJSON(http.MethodPost, docPath("/snapshots"), token, map[string]any{
		"snapshotId": docSnap2, "blobId": blobA, "coveredSeq": seq2, "ciphertextBytes": 90,
	}); w.Code != http.StatusCreated {
		t.Fatalf("add snapshot = %d body=%s", w.Code, w.Body.String())
	}
	// 小于上界的中间值也可
	if w := e.doJSON(http.MethodPost, docPath("/snapshots"), token, map[string]any{
		"snapshotId": "66666666-6666-4666-8666-666666666666", "blobId": blobA, "coveredSeq": seq1, "ciphertextBytes": 90,
	}); w.Code != http.StatusCreated {
		t.Fatalf("mid snapshot = %d body=%s", w.Code, w.Body.String())
	}

	// GET doc：maxUpdateSeq=seq2，latestSnapshot 为 covered_seq 最大的那条（docSnap2）。
	w := e.doJSON(http.MethodGet, docPath("/doc"), token, nil)
	var info struct {
		Initialized    bool  `json:"initialized"`
		MaxUpdateSeq   int64 `json:"maxUpdateSeq"`
		LatestSnapshot *struct {
			SnapshotID string `json:"snapshotId"`
			CoveredSeq int64  `json:"coveredSeq"`
		} `json:"latestSnapshot"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &info); err != nil {
		t.Fatalf("parse doc: %v", err)
	}
	if !info.Initialized || info.MaxUpdateSeq != seq2 || info.LatestSnapshot == nil ||
		info.LatestSnapshot.SnapshotID != docSnap2 || info.LatestSnapshot.CoveredSeq != seq2 {
		t.Fatalf("doc info = %+v latest=%+v", info, info.LatestSnapshot)
	}
}
