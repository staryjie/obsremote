package httpapi

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"go.uber.org/zap"

	"obsremote/hub/internal/blob"
	"obsremote/hub/internal/store"
)

type syncEnv struct {
	*testEnv
	blob *blob.Store
}

func newSyncEnv(t *testing.T, maxBlobBytes int64) *syncEnv {
	t.Helper()
	st, err := store.Open(filepath.Join(t.TempDir(), "db", "obsremote.sqlite"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	bl, err := blob.Open(filepath.Join(t.TempDir(), "blobs"))
	if err != nil {
		t.Fatalf("open blob store: %v", err)
	}
	env := &syncEnv{
		testEnv: &testEnv{
			router: NewRouter(Deps{Version: "test", Logger: zap.NewNop(), Store: st, Blob: bl, MaxBlobBytes: maxBlobBytes}),
			store:  st,
		},
		blob: bl,
	}
	return env
}

func (e *syncEnv) auth(t *testing.T, vaultID string) string {
	t.Helper()
	code := e.seedVault(t, vaultID)
	token, gotVault, _ := e.redeem(t, code)
	if gotVault != vaultID {
		t.Fatalf("redeem vault = %q, want %q", gotVault, vaultID)
	}
	return token
}

func (e *syncEnv) putBlob(t *testing.T, token, vaultID, blobID string, data []byte) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodPut, "/api/v1/vaults/"+vaultID+"/blobs/"+blobID, bytes.NewReader(data))
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/octet-stream")
	w := httptest.NewRecorder()
	e.router.ServeHTTP(w, req)
	return w
}

func (e *syncEnv) headBlob(t *testing.T, token, vaultID, blobID string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodHead, "/api/v1/vaults/"+vaultID+"/blobs/"+blobID, nil)
	req.Header.Set("Authorization", "Bearer "+token)
	w := httptest.NewRecorder()
	e.router.ServeHTTP(w, req)
	return w
}

func (e *syncEnv) getBlob(t *testing.T, token, vaultID, blobID string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/vaults/"+vaultID+"/blobs/"+blobID, nil)
	req.Header.Set("Authorization", "Bearer "+token)
	w := httptest.NewRecorder()
	e.router.ServeHTTP(w, req)
	return w
}

const (
	syncVault = "v1"
	// 合法 blob_id：32 个 hex 字符（M2 客户端 keyed hash 的输出）。
	blobA = "0123456789abcdef0123456789abcdef"
	blobB = "fedcba9876543210fedcba9876543210"
	// 合法的 UUIDv4 形态 rev_id / file_id。
	revID1  = "11111111-1111-4111-8111-111111111111"
	revID2  = "22222222-2222-4222-8222-222222222222"
	fileID1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
)

func TestSyncBlobRoundTripAndIdempotency(t *testing.T) {
	e := newSyncEnv(t, 1024)
	token := e.auth(t, syncVault)

	// 第一次 PUT → 201 新建
	if w := e.putBlob(t, token, syncVault, blobA, []byte("cipher-a")); w.Code != http.StatusCreated {
		t.Fatalf("put blob = %d %s", w.Code, w.Body.String())
	} else {
		var body struct {
			OK   bool `json:"ok"`
			Size int  `json:"size"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil || !body.OK || body.Size != 8 {
			t.Fatalf("put body = %s (%v)", w.Body.String(), err)
		}
	}
	// 重复 PUT → 200（已存在，不覆盖）
	if w := e.putBlob(t, token, syncVault, blobA, []byte("overwritten")); w.Code != http.StatusOK {
		t.Fatalf("second put = %d %s", w.Code, w.Body.String())
	}
	// HEAD 返回 200 + Content-Length
	if w := e.headBlob(t, token, syncVault, blobA); w.Code != http.StatusOK || w.Header().Get("Content-Length") != "8" {
		t.Fatalf("head = %d cl=%q", w.Code, w.Header().Get("Content-Length"))
	}
	// GET 返回原始密文字节（未被覆盖）
	if w := e.getBlob(t, token, syncVault, blobA); w.Code != http.StatusOK || w.Body.String() != "cipher-a" {
		t.Fatalf("get = %d %q", w.Code, w.Body.String())
	}
	// 不存在的 blob：HEAD 404 空体，GET 404 blob_not_found
	missing := strings.Repeat("c", 32)
	if w := e.headBlob(t, token, syncVault, missing); w.Code != http.StatusNotFound {
		t.Fatalf("head missing = %d", w.Code)
	}
	if w := e.getBlob(t, token, syncVault, missing); w.Code != http.StatusNotFound || errorCode(t, w) != "blob_not_found" {
		t.Fatalf("get missing = %d %s", w.Code, w.Body.String())
	}
	// 密文文件已落盘且大小保持第一次写入的 8 字节
	if size, err := e.blob.Stat(syncVault, blobA); err != nil || size != 8 {
		t.Fatalf("blob file = (%d, %v)", size, err)
	}
}

func TestSyncBlobValidationAndLimit(t *testing.T) {
	e := newSyncEnv(t, 8)
	token := e.auth(t, syncVault)

	// 超过 MaxBlobBytes → 413 payload_too_large
	big := httptest.NewRequest(http.MethodPut, "/api/v1/vaults/"+syncVault+"/blobs/"+blobA, bytes.NewReader([]byte("123456789")))
	big.Header.Set("Authorization", "Bearer "+token)
	w := httptest.NewRecorder()
	e.router.ServeHTTP(w, big)
	if w.Code != http.StatusRequestEntityTooLarge || errorCode(t, w) != "payload_too_large" {
		t.Fatalf("too large = %d %s", w.Code, w.Body.String())
	}
	// 上限以内 → 201
	if w := e.putBlob(t, token, syncVault, blobA, []byte("12345678")); w.Code != http.StatusCreated {
		t.Fatalf("within limit = %d %s", w.Code, w.Body.String())
	}
	// 非法 blob_id → 400
	if w := e.putBlob(t, token, syncVault, "XYZ", []byte("x")); w.Code != http.StatusBadRequest || errorCode(t, w) != "invalid_request" {
		t.Fatalf("bad blob id = %d %s", w.Code, w.Body.String())
	}
	// 未带 token → 401
	if w := e.headBlob(t, "", syncVault, blobA); w.Code != http.StatusUnauthorized {
		t.Fatalf("no token = %d", w.Code)
	}
	// 跨 vault → 403
	if w := e.headBlob(t, token, "other", blobA); w.Code != http.StatusForbidden {
		t.Fatalf("cross vault = %d", w.Code)
	}
}

func TestSyncRevisionFlowAndHeads(t *testing.T) {
	e := newSyncEnv(t, 1024)
	token := e.auth(t, syncVault)

	// 先放内容 blob 与 manifest blob
	if w := e.putBlob(t, token, syncVault, blobA, []byte("content-1")); w.Code != http.StatusCreated {
		t.Fatalf("put content = %d", w.Code)
	}
	if w := e.putBlob(t, token, syncVault, blobB, []byte("manifest-1")); w.Code != http.StatusCreated {
		t.Fatalf("put manifest = %d", w.Code)
	}
	rev := map[string]any{
		"revId":           revID1,
		"fileId":          fileID1,
		"parents":         []string{},
		"blobId":          blobA,
		"manifestBlobId":  blobB,
		"ciphertextBytes": 9,
	}
	// 首写 → 201 created:true
	w := e.doJSON(http.MethodPost, "/api/v1/vaults/"+syncVault+"/revisions", token, rev)
	if w.Code != http.StatusCreated {
		t.Fatalf("create revision = %d %s", w.Code, w.Body.String())
	}
	var created struct {
		RevID   string `json:"revId"`
		Seq     int64  `json:"seq"`
		Created bool   `json:"created"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &created); err != nil || !created.Created || created.Seq <= 0 || created.RevID != revID1 {
		t.Fatalf("create body = %s (%v)", w.Body.String(), err)
	}
	// 重放 → 200 created:false，seq 不变
	w = e.doJSON(http.MethodPost, "/api/v1/vaults/"+syncVault+"/revisions", token, rev)
	if w.Code != http.StatusOK {
		t.Fatalf("replay = %d %s", w.Code, w.Body.String())
	}
	var replayed struct {
		Seq     int64 `json:"seq"`
		Created bool  `json:"created"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &replayed); err != nil || replayed.Created || replayed.Seq != created.Seq {
		t.Fatalf("replay body = %s (%v)", w.Body.String(), err)
	}

	// GET /files → 一个文件一个 head
	w = e.doJSON(http.MethodGet, "/api/v1/vaults/"+syncVault+"/files", token, nil)
	if w.Code != http.StatusOK {
		t.Fatalf("list files = %d %s", w.Code, w.Body.String())
	}
	var files struct {
		Files []struct {
			FileID string           `json:"fileId"`
			Heads  []map[string]any `json:"heads"`
		} `json:"files"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &files); err != nil || len(files.Files) != 1 || files.Files[0].FileID != fileID1 || len(files.Files[0].Heads) != 1 {
		t.Fatalf("files body = %s (%v)", w.Body.String(), err)
	}
	head := files.Files[0].Heads[0]
	if head["revId"] != revID1 || head["blobId"] != blobA || head["manifestBlobId"] != blobB {
		t.Fatalf("head = %v", head)
	}
	if parents, ok := head["parents"].([]any); !ok || len(parents) != 0 {
		t.Fatalf("head parents = %v", head["parents"])
	}

	// GET /revisions?file_id=... → 1 条
	w = e.doJSON(http.MethodGet, "/api/v1/vaults/"+syncVault+"/revisions?file_id="+fileID1, token, nil)
	if w.Code != http.StatusOK {
		t.Fatalf("list revisions = %d %s", w.Code, w.Body.String())
	}
	var revs struct {
		Revisions []map[string]any `json:"revisions"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &revs); err != nil || len(revs.Revisions) != 1 || revs.Revisions[0]["revId"] != revID1 {
		t.Fatalf("revisions body = %s (%v)", w.Body.String(), err)
	}

	// 第二个修订（parent=revID1），删除式：blobId=null、ciphertextBytes=0，带新 manifest blob
	if w := e.putBlob(t, token, syncVault, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", []byte("manifest-del")); w.Code != http.StatusCreated {
		t.Fatalf("put del manifest = %d", w.Code)
	}
	rev2 := map[string]any{
		"revId":           revID2,
		"fileId":          fileID1,
		"parents":         []string{revID1},
		"blobId":          nil,
		"manifestBlobId":  "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		"ciphertextBytes": 0,
	}
	if w = e.doJSON(http.MethodPost, "/api/v1/vaults/"+syncVault+"/revisions", token, rev2); w.Code != http.StatusCreated {
		t.Fatalf("create rev2 = %d %s", w.Code, w.Body.String())
	}
	// 现在 head 是 rev2，revID1 成为历史
	w = e.doJSON(http.MethodGet, "/api/v1/vaults/"+syncVault+"/files", token, nil)
	if err := json.Unmarshal(w.Body.Bytes(), &files); err != nil || len(files.Files) != 1 || len(files.Files[0].Heads) != 1 {
		t.Fatalf("files after rev2 = %s", w.Body.String())
	}
	if files.Files[0].Heads[0]["revId"] != revID2 || files.Files[0].Heads[0]["blobId"] != nil {
		t.Fatalf("head after rev2 = %v", files.Files[0].Heads[0])
	}
	// 历史列表 2 条，seq 降序
	w = e.doJSON(http.MethodGet, "/api/v1/vaults/"+syncVault+"/revisions?file_id="+fileID1, token, nil)
	if err := json.Unmarshal(w.Body.Bytes(), &revs); err != nil || len(revs.Revisions) != 2 || revs.Revisions[0]["revId"] != revID2 {
		t.Fatalf("revisions after rev2 = %s (%v)", w.Body.String(), err)
	}
}

func TestSyncRevisionValidationAndErrors(t *testing.T) {
	e := newSyncEnv(t, 1024)
	token := e.auth(t, syncVault)
	if w := e.putBlob(t, token, syncVault, blobA, []byte("content")); w.Code != http.StatusCreated {
		t.Fatal("seed content blob failed")
	}
	if w := e.putBlob(t, token, syncVault, blobB, []byte("manifest")); w.Code != http.StatusCreated {
		t.Fatal("seed manifest blob failed")
	}
	base := func() map[string]any {
		return map[string]any{
			"revId":           revID1,
			"fileId":          fileID1,
			"parents":         []string{},
			"blobId":          blobA,
			"manifestBlobId":  blobB,
			"ciphertextBytes": 7,
		}
	}
	path := "/api/v1/vaults/" + syncVault + "/revisions"

	cases := []struct {
		name string
		body map[string]any
		want int
		code string
	}{
		{"bad revId", func() map[string]any { b := base(); b["revId"] = "not-a-uuid"; return b }(), 400, "invalid_request"},
		{"bad fileId", func() map[string]any { b := base(); b["fileId"] = "x"; return b }(), 400, "invalid_request"},
		{"bad parent uuid", func() map[string]any { b := base(); b["parents"] = []string{"nope"}; return b }(), 400, "invalid_request"},
		{"bad manifest blob", func() map[string]any { b := base(); b["manifestBlobId"] = "ABC"; return b }(), 400, "invalid_request"},
		{"bad blob id", func() map[string]any { b := base(); b["blobId"] = "123"; return b }(), 400, "invalid_request"},
		{"negative bytes", func() map[string]any { b := base(); b["ciphertextBytes"] = -1; return b }(), 400, "invalid_request"},
		{"unknown manifest blob", func() map[string]any { b := base(); b["manifestBlobId"] = strings.Repeat("9", 32); return b }(), 400, "blob_missing"},
		{"unknown content blob", func() map[string]any { b := base(); b["blobId"] = strings.Repeat("8", 32); return b }(), 400, "blob_missing"},
		{"unknown parent", func() map[string]any {
			b := base()
			b["parents"] = []string{"33333333-3333-4333-8333-333333333333"}
			return b
		}(), 400, "parent_missing"},
	}
	for _, tc := range cases {
		w := e.doJSON(http.MethodPost, path, token, tc.body)
		if w.Code != tc.want || errorCode(t, w) != tc.code {
			t.Errorf("%s: got %d %s, want %d %s", tc.name, w.Code, w.Body.String(), tc.want, tc.code)
		}
	}
	// 请求体超过 64 KiB → 400 invalid_request
	huge := strings.Repeat("x", maxRevisionBodyBytes+100)
	req := httptest.NewRequest(http.MethodPost, path, bytes.NewReader([]byte(huge)))
	req.Header.Set("Authorization", "Bearer "+token)
	w := httptest.NewRecorder()
	e.router.ServeHTTP(w, req)
	if w.Code != http.StatusBadRequest || errorCode(t, w) != "invalid_request" {
		t.Fatalf("huge body = %d %s", w.Code, w.Body.String())
	}
	// /files 跨 vault → 403；/revisions 参数非法 → 400
	if w := e.doJSON(http.MethodGet, "/api/v1/vaults/other/files", token, nil); w.Code != http.StatusForbidden {
		t.Fatalf("cross vault files = %d", w.Code)
	}
	if w := e.doJSON(http.MethodGet, "/api/v1/vaults/"+syncVault+"/revisions?file_id=nope", token, nil); w.Code != http.StatusBadRequest {
		t.Fatalf("bad file_id = %d", w.Code)
	}
	if w := e.doJSON(http.MethodGet, "/api/v1/vaults/"+syncVault+"/revisions?file_id="+fileID1+"&limit=0", token, nil); w.Code != http.StatusBadRequest {
		t.Fatalf("bad limit = %d", w.Code)
	}
	if w := e.doJSON(http.MethodGet, "/api/v1/vaults/"+syncVault+"/revisions?file_id="+fileID1+"&before=-5", token, nil); w.Code != http.StatusBadRequest {
		t.Fatalf("bad before = %d", w.Code)
	}
}

func TestRevisionFileMismatchReturnsConflict(t *testing.T) {
	e := newSyncEnv(t, 1024)
	token := e.auth(t, syncVault)
	if w := e.putBlob(t, token, syncVault, blobA, []byte("content")); w.Code != http.StatusCreated {
		t.Fatal("seed content blob failed")
	}
	if w := e.putBlob(t, token, syncVault, blobB, []byte("manifest")); w.Code != http.StatusCreated {
		t.Fatal("seed manifest blob failed")
	}
	path := "/api/v1/vaults/" + syncVault + "/revisions"
	mk := func(revID, fileID string, parents []string) map[string]any {
		return map[string]any{
			"revId":           revID,
			"fileId":          fileID,
			"parents":         parents,
			"blobId":          blobA,
			"manifestBlobId":  blobB,
			"ciphertextBytes": 7,
		}
	}
	if w := e.doJSON(http.MethodPost, path, token, mk(revID1, fileID1, []string{})); w.Code != http.StatusCreated {
		t.Fatalf("create = %d %s", w.Code, w.Body.String())
	}
	// 同 revId 不同 fileId → 409 conflict
	if w := e.doJSON(http.MethodPost, path, token, mk(revID1, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", []string{})); w.Code != http.StatusConflict || errorCode(t, w) != "conflict" {
		t.Fatalf("same rev different file = %d %s", w.Code, w.Body.String())
	}
	// 父修订属于另一个文件 → 400 parent_missing
	if w := e.doJSON(http.MethodPost, path, token, mk(revID2, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", []string{revID1})); w.Code != http.StatusBadRequest || errorCode(t, w) != "parent_missing" {
		t.Fatalf("parent from other file = %d %s", w.Code, w.Body.String())
	}
}

func TestGetFileHeadsByID(t *testing.T) {
	e := newSyncEnv(t, 1024)
	token := e.auth(t, syncVault)
	if w := e.putBlob(t, token, syncVault, blobA, []byte("content-1")); w.Code != http.StatusCreated {
		t.Fatalf("put content = %d", w.Code)
	}
	if w := e.putBlob(t, token, syncVault, blobB, []byte("manifest-1")); w.Code != http.StatusCreated {
		t.Fatalf("put manifest = %d", w.Code)
	}
	path := "/api/v1/vaults/" + syncVault + "/revisions"
	rev := map[string]any{
		"revId":           revID1,
		"fileId":          fileID1,
		"parents":         []string{},
		"blobId":          blobA,
		"manifestBlobId":  blobB,
		"ciphertextBytes": 9,
	}
	if w := e.doJSON(http.MethodPost, path, token, rev); w.Code != http.StatusCreated {
		t.Fatalf("create revision = %d %s", w.Code, w.Body.String())
	}

	// 单文件 heads
	w := e.doJSON(http.MethodGet, "/api/v1/vaults/"+syncVault+"/files/"+fileID1, token, nil)
	if w.Code != http.StatusOK {
		t.Fatalf("get file heads = %d %s", w.Code, w.Body.String())
	}
	var body struct {
		FileID string           `json:"fileId"`
		Heads  []map[string]any `json:"heads"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil || body.FileID != fileID1 || len(body.Heads) != 1 || body.Heads[0]["revId"] != revID1 {
		t.Fatalf("file heads body = %s (%v)", w.Body.String(), err)
	}
	// 未知 fileId → 404 file_not_found
	if w := e.doJSON(http.MethodGet, "/api/v1/vaults/"+syncVault+"/files/ffffffff-ffff-4fff-8fff-fffffffffffe", token, nil); w.Code != http.StatusNotFound || errorCode(t, w) != "file_not_found" {
		t.Fatalf("unknown file = %d %s", w.Code, w.Body.String())
	}
	// 非法 fileId → 400 invalid_request
	if w := e.doJSON(http.MethodGet, "/api/v1/vaults/"+syncVault+"/files/not-a-uuid", token, nil); w.Code != http.StatusBadRequest || errorCode(t, w) != "invalid_request" {
		t.Fatalf("bad file id = %d %s", w.Code, w.Body.String())
	}
	// 跨 vault → 403；无 token → 401
	if w := e.doJSON(http.MethodGet, "/api/v1/vaults/other/files/"+fileID1, token, nil); w.Code != http.StatusForbidden {
		t.Fatalf("cross vault = %d", w.Code)
	}
	if w := e.doJSON(http.MethodGet, "/api/v1/vaults/"+syncVault+"/files/"+fileID1, "", nil); w.Code != http.StatusUnauthorized {
		t.Fatalf("no token = %d", w.Code)
	}
}
