package httpapi

import (
	"net/http"
	"strings"
	"testing"
)

const (
	chunk1 = "11111111111111111111111111111111"
	chunk2 = "22222222222222222222222222222222"
	chunk3 = "33333333333333333333333333333333"
)

func TestChunkedRevisionAccepted(t *testing.T) {
	e := newSyncEnv(t, 1024)
	token := e.auth(t, syncVault)
	for id, data := range map[string]string{chunk1: "chunk-1", chunk2: "chunk-2", chunk3: "manifest"} {
		if w := e.putBlob(t, token, syncVault, id, []byte(data)); w.Code != http.StatusCreated {
			t.Fatalf("put blob %s = %d", id, w.Code)
		}
	}
	// 分块修订：内容身份 id（不在 blobs 表里）+ 两个 chunk + manifest
	rev := map[string]any{
		"revId":           revID1,
		"fileId":          fileID1,
		"parents":         []string{},
		"blobId":          blobA,
		"manifestBlobId":  chunk3,
		"ciphertextBytes": 100,
		"chunkBlobIds":    []string{chunk1, chunk2, chunk1},
	}
	w := e.doJSON(http.MethodPost, "/api/v1/vaults/"+syncVault+"/revisions", token, rev)
	if w.Code != http.StatusCreated {
		t.Fatalf("create chunked revision = %d %s", w.Code, w.Body.String())
	}
	// head 返回的内容 id 仍是虚拟 id
	w = e.doJSON(http.MethodGet, "/api/v1/vaults/"+syncVault+"/files", token, nil)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), blobA) {
		t.Fatalf("files body = %d %s", w.Code, w.Body.String())
	}
}

func TestChunkedRevisionCiphertextMayExceedMaxBlob(t *testing.T) {
	e := newSyncEnv(t, 1024)
	token := e.auth(t, syncVault)
	_ = e.putBlob(t, token, syncVault, chunk1, []byte("chunk-1"))
	_ = e.putBlob(t, token, syncVault, chunk2, []byte("chunk-2"))
	_ = e.putBlob(t, token, syncVault, chunk3, []byte("manifest"))
	_ = e.putBlob(t, token, syncVault, blobB, []byte("content"))

	// 旧式单 blob 修订：ciphertextBytes 超过 max_blob_bytes → 400
	legacy := map[string]any{
		"revId": revID1, "fileId": fileID1, "parents": []string{},
		"blobId": blobB, "manifestBlobId": chunk3, "ciphertextBytes": 4096,
	}
	if w := e.doJSON(http.MethodPost, "/api/v1/vaults/"+syncVault+"/revisions", token, legacy); w.Code != http.StatusBadRequest {
		t.Fatalf("legacy oversized ciphertext = %d %s", w.Code, w.Body.String())
	}
	// 分块修订：同样的 ciphertextBytes 是允许的
	chunked := map[string]any{
		"revId": revID2, "fileId": fileID1, "parents": []string{},
		"blobId": blobA, "manifestBlobId": chunk3, "ciphertextBytes": 4096,
		"chunkBlobIds": []string{chunk1, chunk2},
	}
	if w := e.doJSON(http.MethodPost, "/api/v1/vaults/"+syncVault+"/revisions", token, chunked); w.Code != http.StatusCreated {
		t.Fatalf("chunked oversized ciphertext = %d %s", w.Code, w.Body.String())
	}
}

func TestChunkedRevisionValidationErrors(t *testing.T) {
	e := newSyncEnv(t, 1024)
	token := e.auth(t, syncVault)
	_ = e.putBlob(t, token, syncVault, chunk1, []byte("chunk-1"))
	_ = e.putBlob(t, token, syncVault, chunk3, []byte("manifest"))
	path := "/api/v1/vaults/" + syncVault + "/revisions"

	// chunk 不存在 → blob_missing（400，与旧式内容 blob 缺失一致）
	rev := map[string]any{
		"revId": revID1, "fileId": fileID1, "parents": []string{},
		"blobId": blobA, "manifestBlobId": chunk3, "ciphertextBytes": 10,
		"chunkBlobIds": []string{chunk1, "44444444444444444444444444444444"},
	}
	if w := e.doJSON(http.MethodPost, path, token, rev); w.Code != http.StatusBadRequest || errorCode(t, w) != "blob_missing" {
		t.Fatalf("missing chunk = %d %s", w.Code, w.Body.String())
	}
	// chunk id 格式非法 → invalid_request
	rev["chunkBlobIds"] = []string{"not-a-blob-id"}
	if w := e.doJSON(http.MethodPost, path, token, rev); w.Code != http.StatusBadRequest || errorCode(t, w) != "invalid_request" {
		t.Fatalf("bad chunk id = %d %s", w.Code, w.Body.String())
	}
	// 带 chunk 但没有内容 id（删除式修订）→ invalid_request
	rev["chunkBlobIds"] = []string{chunk1}
	rev["blobId"] = nil
	if w := e.doJSON(http.MethodPost, path, token, rev); w.Code != http.StatusBadRequest || errorCode(t, w) != "invalid_request" {
		t.Fatalf("chunks without blobId = %d %s", w.Code, w.Body.String())
	}
	// chunk 数量超上限 → invalid_request
	many := make([]string, 4097)
	for i := range many {
		many[i] = chunk1
	}
	rev["chunkBlobIds"] = many
	rev["blobId"] = blobA
	if w := e.doJSON(http.MethodPost, path, token, rev); w.Code != http.StatusBadRequest || errorCode(t, w) != "invalid_request" {
		t.Fatalf("too many chunks = %d %s", w.Code, w.Body.String())
	}
}
