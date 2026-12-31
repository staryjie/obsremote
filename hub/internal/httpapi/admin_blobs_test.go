package httpapi

import (
	"net/http"
	"strings"
	"testing"
	"time"
)

// 管理界面残留密文清理接口：需要会话与 CSRF 头，只删除数据库里已无记录的密文文件。
func TestAdminBlobPrune(t *testing.T) {
	a := newAdminTestEnv(t, nil)
	cookie := a.login(t)
	const vaultID = "vault-prune-1"
	if err := a.store.CreateVault(vaultID, "", time.Now().UnixMilli()); err != nil {
		t.Fatalf("create vault: %v", err)
	}
	known := strings.Repeat("a", 32)
	orphan := strings.Repeat("b", 32)
	if err := a.store.UpsertBlob(vaultID, known, 3, time.Now().UnixMilli()); err != nil {
		t.Fatalf("upsert blob: %v", err)
	}
	if _, err := a.blob.Put(vaultID, known, []byte("abc")); err != nil {
		t.Fatalf("put known: %v", err)
	}
	if _, err := a.blob.Put(vaultID, orphan, []byte("orphan")); err != nil {
		t.Fatalf("put orphan: %v", err)
	}

	if w := a.do(http.MethodPost, "/admin/api/blobs/prune", cookie, nil, false); w.Code != http.StatusForbidden {
		t.Fatalf("without csrf = %d, want 403", w.Code)
	}
	if w := a.do(http.MethodPost, "/admin/api/blobs/prune", "", nil, true); w.Code != http.StatusUnauthorized {
		t.Fatalf("without cookie = %d, want 401", w.Code)
	}

	w := a.do(http.MethodPost, "/admin/api/blobs/prune", cookie, nil, true)
	if w.Code != http.StatusOK {
		t.Fatalf("prune = %d body = %s", w.Code, w.Body.String())
	}
	var res struct {
		BlobRows     int   `json:"blobRows"`
		BlobFiles    int   `json:"blobFiles"`
		OrphanFiles  int   `json:"orphanFiles"`
		Deleted      int   `json:"deleted"`
		DeletedBytes int64 `json:"deletedBytes"`
		Failed       int   `json:"failed"`
	}
	decodeJSON(t, w, &res)
	if res.BlobRows != 1 || res.BlobFiles != 2 || res.OrphanFiles != 1 || res.Deleted != 1 || res.DeletedBytes != 6 || res.Failed != 0 {
		t.Fatalf("result = %+v", res)
	}
	if _, err := a.blob.Stat(vaultID, orphan); err == nil {
		t.Fatalf("orphan should be removed")
	}
	if _, err := a.blob.Stat(vaultID, known); err != nil {
		t.Fatalf("known blob should remain: %v", err)
	}
}
