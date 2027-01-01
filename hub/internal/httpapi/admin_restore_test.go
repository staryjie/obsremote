package httpapi

import (
	"bytes"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"obsremote/hub/internal/backup"
)

// uploadBackup 以 multipart 上传备份文件。
func (a *adminTestEnv) uploadBackup(t *testing.T, cookie, filename string, content []byte, withCSRF bool) *httptest.ResponseRecorder {
	t.Helper()
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	fw, err := mw.CreateFormFile("file", filename)
	if err != nil {
		t.Fatalf("create form file: %v", err)
	}
	if _, err := fw.Write(content); err != nil {
		t.Fatalf("write form file: %v", err)
	}
	if err := mw.Close(); err != nil {
		t.Fatalf("close multipart writer: %v", err)
	}
	req := httptest.NewRequest(http.MethodPost, "/admin/api/backups/upload", &buf)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	if cookie != "" {
		req.AddCookie(&http.Cookie{Name: adminSessionCookie, Value: cookie})
	}
	if withCSRF {
		req.Header.Set("X-Obsremote-Request", "1")
	}
	w := httptest.NewRecorder()
	a.router.ServeHTTP(w, req)
	return w
}

func TestAdminBackupUploadAndRestoreRequest(t *testing.T) {
	restarts := 0
	a := newAdminTestEnv(t, func(d *Deps) {
		d.BackupKeepDays = 7
		d.BackupKeepMax = 5
		d.RequestRestart = func() { restarts++ }
	})
	cookie := a.login(t)

	w := a.do(http.MethodPost, "/admin/api/backups", cookie, nil, true)
	if w.Code != http.StatusCreated {
		t.Fatalf("create backup = %d %s", w.Code, w.Body.String())
	}
	var created struct {
		Name string `json:"name"`
	}
	decodeJSON(t, w, &created)

	// 列表返回 restore 状态（初始为空）。
	w = a.do(http.MethodGet, "/admin/api/backups", cookie, nil, false)
	if w.Code != http.StatusOK {
		t.Fatalf("list backups = %d %s", w.Code, w.Body.String())
	}
	var list struct {
		Backups []struct {
			Name string `json:"name"`
		} `json:"backups"`
		Restore struct {
			Pending *backup.RestoreRequest `json:"pending"`
			Last    *backup.RestoreResult  `json:"last"`
		} `json:"restore"`
		Retention struct {
			KeepDays int `json:"keepDays"`
			KeepMax  int `json:"keepMax"`
		} `json:"retention"`
	}
	decodeJSON(t, w, &list)
	if len(list.Backups) != 1 || list.Backups[0].Name != created.Name {
		t.Fatalf("backups = %+v", list.Backups)
	}
	if list.Restore.Pending != nil || list.Restore.Last != nil {
		t.Fatalf("restore should be empty: %+v", list.Restore)
	}
	if list.Retention.KeepDays != 7 || list.Retention.KeepMax != 5 {
		t.Fatalf("retention = %+v", list.Retention)
	}

	// 登记恢复：CSRF 校验、确认名不一致、备份不存在。
	w = a.do(http.MethodPost, "/admin/api/backups/restore", cookie, map[string]any{"name": created.Name, "confirm": created.Name}, false)
	if w.Code != http.StatusForbidden || errorCode(t, w) != "csrf_required" {
		t.Fatalf("restore without CSRF = %d %s", w.Code, w.Body.String())
	}
	w = a.do(http.MethodPost, "/admin/api/backups/restore", cookie, map[string]any{"name": created.Name, "confirm": "wrong"}, true)
	if w.Code != http.StatusBadRequest || errorCode(t, w) != "invalid_request" {
		t.Fatalf("restore wrong confirm = %d %s", w.Code, w.Body.String())
	}
	w = a.do(http.MethodPost, "/admin/api/backups/restore", cookie, map[string]any{"name": "missing.tar.gz", "confirm": "missing.tar.gz"}, true)
	if w.Code != http.StatusNotFound {
		t.Fatalf("restore missing backup = %d %s", w.Code, w.Body.String())
	}

	// 正常登记。
	w = a.do(http.MethodPost, "/admin/api/backups/restore", cookie, map[string]any{"name": created.Name, "confirm": created.Name}, true)
	if w.Code != http.StatusAccepted {
		t.Fatalf("restore request = %d %s", w.Code, w.Body.String())
	}
	if restarts != 1 {
		t.Fatalf("RequestRestart calls = %d, want 1", restarts)
	}
	var accepted struct {
		Status      string `json:"status"`
		Backup      string `json:"backup"`
		RequestedAt string `json:"requestedAt"`
	}
	decodeJSON(t, w, &accepted)
	if accepted.Status != "pending" || accepted.Backup != created.Name || accepted.RequestedAt == "" {
		t.Fatalf("restore response = %+v", accepted)
	}
	pending, err := backup.PendingRestore(a.dir)
	if err != nil || pending == nil || pending.Backup != created.Name {
		t.Fatalf("pending request = %+v, %v", pending, err)
	}
	w = a.do(http.MethodGet, "/admin/api/backups", cookie, nil, false)
	decodeJSON(t, w, &list)
	if list.Restore.Pending == nil || list.Restore.Pending.Backup != created.Name {
		t.Fatalf("list restore pending = %+v", list.Restore.Pending)
	}

	// 取消待恢复。
	w = a.do(http.MethodDelete, "/admin/api/backups/restore", cookie, nil, true)
	if w.Code != http.StatusNoContent {
		t.Fatalf("cancel restore = %d %s", w.Code, w.Body.String())
	}
	if pending, _ := backup.PendingRestore(a.dir); pending != nil {
		t.Fatalf("pending not cleared: %+v", pending)
	}

	// 上传有效备份。
	data, err := os.ReadFile(filepath.Join(a.dir, "backups", created.Name))
	if err != nil {
		t.Fatalf("read backup: %v", err)
	}
	w = a.uploadBackup(t, cookie, "uploaded-backup.tar.gz", data, true)
	if w.Code != http.StatusCreated {
		t.Fatalf("upload backup = %d %s", w.Code, w.Body.String())
	}
	var uploaded struct {
		Name      string `json:"name"`
		SizeBytes int64  `json:"sizeBytes"`
		Files     int    `json:"files"`
		Schema    int    `json:"schema"`
	}
	decodeJSON(t, w, &uploaded)
	manifest, err := backup.Validate(a.dir, filepath.Join(a.dir, "backups", "uploaded-backup.tar.gz"))
	if err != nil {
		t.Fatalf("validate uploaded backup: %v", err)
	}
	uploadedSchema := manifest.SchemaVersion
	uploadedFiles := len(manifest.Files)
	decodeJSON(t, w, &uploaded)
	if uploaded.Name != "uploaded-backup.tar.gz" || uploaded.SizeBytes != int64(len(data)) || uploaded.Files != uploadedFiles || uploaded.Schema != uploadedSchema {
		t.Fatalf("upload response = %+v", uploaded)
	}
	if _, err := os.Stat(filepath.Join(a.dir, "backups", "uploaded-backup.tar.gz")); err != nil {
		t.Fatalf("uploaded file missing: %v", err)
	}

	// 同名上传冲突。
	w = a.uploadBackup(t, cookie, "uploaded-backup.tar.gz", data, true)
	if w.Code != http.StatusConflict || errorCode(t, w) != "backup_exists" {
		t.Fatalf("duplicate upload = %d %s", w.Code, w.Body.String())
	}
	// 无效包被拒绝且不落盘。
	w = a.uploadBackup(t, cookie, "bad.tar.gz", []byte("garbage"), true)
	if w.Code != http.StatusBadRequest || errorCode(t, w) != "invalid_backup" {
		t.Fatalf("bad upload = %d %s", w.Code, w.Body.String())
	}
	if _, err := os.Stat(filepath.Join(a.dir, "backups", "bad.tar.gz")); !os.IsNotExist(err) {
		t.Fatalf("bad upload should not be saved: %v", err)
	}
	// 非法文件名、缺少 CSRF。
	w = a.uploadBackup(t, cookie, "bad.txt", data, true)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("upload bad name = %d %s", w.Code, w.Body.String())
	}
	w = a.uploadBackup(t, cookie, "x.tar.gz", data, false)
	if w.Code != http.StatusForbidden || errorCode(t, w) != "csrf_required" {
		t.Fatalf("upload without CSRF = %d %s", w.Code, w.Body.String())
	}

	// 上传后的备份同样可以登记恢复。
	w = a.do(http.MethodPost, "/admin/api/backups/restore", cookie, map[string]any{"name": "uploaded-backup.tar.gz", "confirm": "uploaded-backup.tar.gz"}, true)
	if w.Code != http.StatusAccepted {
		t.Fatalf("restore uploaded backup = %d %s", w.Code, w.Body.String())
	}
	if restarts != 2 {
		t.Fatalf("RequestRestart calls = %d, want 2", restarts)
	}
}
