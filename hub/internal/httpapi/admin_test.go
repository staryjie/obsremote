package httpapi

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"go.uber.org/zap"

	"obsremote/hub/internal/admin"
	"obsremote/hub/internal/blob"
	"obsremote/hub/internal/store"
)

const adminTestToken = "test-admin-token-0123456789"

type adminTestEnv struct {
	router *gin.Engine
	store  *store.Store
	blob   *blob.Store
	dir    string
}

func newAdminTestEnv(t *testing.T, mutate func(*Deps)) *adminTestEnv {
	t.Helper()
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "db", "obsremote.sqlite"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	bl, err := blob.Open(filepath.Join(dir, "blobs"))
	if err != nil {
		t.Fatalf("open blob store: %v", err)
	}
	deps := Deps{
		Version:    "test-ver",
		Logger:     zap.NewNop(),
		Store:      st,
		Blob:       bl,
		DataDir:    dir,
		AdminToken: adminTestToken,
	}
	if mutate != nil {
		mutate(&deps)
	}
	return &adminTestEnv{router: NewRouter(deps), store: st, blob: bl, dir: dir}
}

// do 发请求；cookie 为空时不带会话；withCSRF 控制写方法所需的 X-Obsremote-Request 头。
func (a *adminTestEnv) do(method, path, cookie string, body any, withCSRF bool) *httptest.ResponseRecorder {
	var reader io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			panic(err)
		}
		reader = bytes.NewReader(b)
	}
	req := httptest.NewRequest(method, path, reader)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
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

func adminCookieOf(t *testing.T, w *httptest.ResponseRecorder) *http.Cookie {
	t.Helper()
	for _, c := range w.Result().Cookies() {
		if c.Name == adminSessionCookie {
			return c
		}
	}
	t.Fatalf("missing %s cookie; headers=%v", adminSessionCookie, w.Header())
	return nil
}

func (a *adminTestEnv) login(t *testing.T) string {
	t.Helper()
	w := a.do(http.MethodPost, "/admin/api/login", "", map[string]any{"token": adminTestToken}, true)
	if w.Code != http.StatusNoContent {
		t.Fatalf("login status = %d body = %s", w.Code, w.Body.String())
	}
	cookie := adminCookieOf(t, w)
	if !cookie.HttpOnly {
		t.Fatalf("cookie is not HttpOnly")
	}
	if cookie.Path != "/admin" {
		t.Fatalf("cookie path = %q", cookie.Path)
	}
	return cookie.Value
}

func decodeJSON(t *testing.T, w *httptest.ResponseRecorder, dst any) {
	t.Helper()
	if err := json.Unmarshal(w.Body.Bytes(), dst); err != nil {
		t.Fatalf("decode body %q: %v", w.Body.String(), err)
	}
}

// A1：未配置令牌时管理面整体 404，健康检查不受影响。
func TestAdminDisabledWithoutToken(t *testing.T) {
	e := newTestEnv(t, nil)
	paths := []string{"/admin/", "/admin/assets/app.js", "/admin/api/status", "/admin/api/vaults", "/admin/api/login"}
	for _, p := range paths {
		w := httptest.NewRecorder()
		e.router.ServeHTTP(w, httptest.NewRequest(http.MethodGet, p, nil))
		if w.Code != http.StatusNotFound {
			t.Fatalf("GET %s = %d, want 404; body=%s", p, w.Code, w.Body.String())
		}
	}
	w := httptest.NewRecorder()
	e.router.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/healthz", nil))
	if w.Code != http.StatusOK {
		t.Fatalf("healthz = %d", w.Code)
	}
}

// A2–A5：页面与安全头、未登录 401、登录错/对、CSRF、创建 vault 与配对码。
func TestAdminLoginAndVaultCreate(t *testing.T) {
	a := newAdminTestEnv(t, nil)

	w := a.do(http.MethodGet, "/admin/", "", nil, false)
	if w.Code != http.StatusOK {
		t.Fatalf("GET /admin/ = %d", w.Code)
	}
	if !strings.Contains(strings.ToLower(w.Body.String()), "<!doctype html>") {
		t.Fatalf("index page missing doctype")
	}
	if csp := w.Header().Get("Content-Security-Policy"); !strings.Contains(csp, "default-src 'self'") {
		t.Fatalf("CSP = %q", csp)
	}
	if got := w.Header().Get("X-Content-Type-Options"); got != "nosniff" {
		t.Fatalf("nosniff = %q", got)
	}
	if w.Body.Len() == 0 {
		t.Fatalf("index page empty")
	}

	w = a.do(http.MethodGet, "/admin/assets/app.js", "", nil, false)
	if w.Code != http.StatusOK {
		t.Fatalf("GET app.js = %d", w.Code)
	}

	w = a.do(http.MethodGet, "/admin/api/status", "", nil, false)
	if w.Code != http.StatusUnauthorized || errorCode(t, w) != "unauthorized" {
		t.Fatalf("status without cookie = %d %s", w.Code, w.Body.String())
	}

	w = a.do(http.MethodGet, "/admin/api/status", "bogus-session", nil, false)
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("status with bogus cookie = %d", w.Code)
	}

	w = a.do(http.MethodPost, "/admin/api/login", "", map[string]any{"token": "wrong-token-xxxxxxxxxx"}, true)
	if w.Code != http.StatusUnauthorized || errorCode(t, w) != "invalid_token" {
		t.Fatalf("wrong token login = %d %s", w.Code, w.Body.String())
	}

	cookie := a.login(t)

	w = a.do(http.MethodGet, "/admin/api/status", cookie, nil, false)
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d %s", w.Code, w.Body.String())
	}
	var status struct {
		Version string `json:"version"`
		Counts  struct {
			Vaults int `json:"vaults"`
		} `json:"counts"`
	}
	decodeJSON(t, w, &status)
	if status.Version != "test-ver" || status.Counts.Vaults != 0 {
		t.Fatalf("status body = %+v", status)
	}

	// 写入必须带自定义头。
	w = a.do(http.MethodPost, "/admin/api/vaults", cookie, map[string]any{"ttlSeconds": 600}, false)
	if w.Code != http.StatusForbidden || errorCode(t, w) != "csrf_required" {
		t.Fatalf("create vault without CSRF = %d %s", w.Code, w.Body.String())
	}

	w = a.do(http.MethodPost, "/admin/api/vaults", cookie, map[string]any{"ttlSeconds": 600}, true)
	if w.Code != http.StatusCreated {
		t.Fatalf("create vault = %d %s", w.Code, w.Body.String())
	}
	var created struct {
		VaultID     string `json:"vaultId"`
		PairingCode string `json:"pairingCode"`
		ExpiresAt   string `json:"expiresAt"`
	}
	decodeJSON(t, w, &created)
	if created.VaultID == "" || created.PairingCode == "" || created.ExpiresAt == "" {
		t.Fatalf("create vault body = %+v", created)
	}
	if _, err := time.Parse(time.RFC3339, created.ExpiresAt); err != nil {
		t.Fatalf("expiresAt = %q: %v", created.ExpiresAt, err)
	}

	// TTL 越界 → 400。
	w = a.do(http.MethodPost, "/admin/api/vaults", cookie, map[string]any{"ttlSeconds": 5}, true)
	if w.Code != http.StatusBadRequest || errorCode(t, w) != "invalid_request" {
		t.Fatalf("bad ttl = %d %s", w.Code, w.Body.String())
	}

	w = a.do(http.MethodGet, "/admin/api/vaults", cookie, nil, false)
	if w.Code != http.StatusOK {
		t.Fatalf("list vaults = %d %s", w.Code, w.Body.String())
	}
	var vaults struct {
		Vaults []struct {
			VaultID         string `json:"vaultId"`
			KeySet          bool   `json:"keySet"`
			Devices         int    `json:"devices"`
			ActiveDevices   int    `json:"activeDevices"`
			PendingPairings int    `json:"pendingPairings"`
		} `json:"vaults"`
	}
	decodeJSON(t, w, &vaults)
	if len(vaults.Vaults) != 1 || vaults.Vaults[0].VaultID != created.VaultID || vaults.Vaults[0].KeySet || vaults.Vaults[0].PendingPairings != 1 {
		t.Fatalf("vaults = %+v", vaults.Vaults)
	}

	// A6：列表不泄露密钥包裹、令牌哈希与配对码哈希完整值。
	if strings.Contains(w.Body.String(), "wrappedKey") || strings.Contains(w.Body.String(), "tokenHash") || strings.Contains(w.Body.String(), "codeHash") {
		t.Fatalf("vault list leaked secret fields: %s", w.Body.String())
	}

	// 生成配对码 + 配对码列表。
	w = a.do(http.MethodPost, "/admin/api/vaults/"+created.VaultID+"/pairings", cookie, map[string]any{"ttlSeconds": 3600}, true)
	if w.Code != http.StatusCreated {
		t.Fatalf("create pairing = %d %s", w.Code, w.Body.String())
	}
	var pairing struct {
		PairingCode string `json:"pairingCode"`
		ExpiresAt   string `json:"expiresAt"`
	}
	decodeJSON(t, w, &pairing)
	if pairing.PairingCode == "" {
		t.Fatalf("pairing missing code")
	}
	// 创建时间附近过期前应可兑换。
	w = a.do(http.MethodGet, "/admin/api/pairings?vault_id="+created.VaultID, cookie, nil, false)
	if w.Code != http.StatusOK {
		t.Fatalf("list pairings = %d %s", w.Code, w.Body.String())
	}
	var pairings struct {
		Pairings []map[string]any `json:"pairings"`
	}
	decodeJSON(t, w, &pairings)
	if len(pairings.Pairings) != 2 {
		t.Fatalf("pairings = %+v", pairings.Pairings)
	}
	for _, p := range pairings.Pairings {
		if p["status"] != "active" {
			t.Fatalf("pairing status = %v", p["status"])
		}
		if id, _ := p["id"].(string); len(id) != 12 {
			t.Fatalf("pairing id = %v (want 12 hex chars)", p["id"])
		}
		if _, hasCode := p["pairingCode"]; hasCode {
			t.Fatalf("pairing list leaked pairingCode")
		}
		if code, _ := p["code"].(string); code == "" {
			t.Fatalf("active pairing missing plaintext code: %+v", p)
		}
	}

	// 登录限速：默认 10 次/分钟，已在上面消耗部分次数，这里换一个独立环境验证。
	t.Run("rate limit", func(t *testing.T) {
		fixed := time.Unix(1000, 0)
		b := newAdminTestEnv(t, func(d *Deps) {
			d.AdminLoginLimiter = NewLimiter(2, time.Minute, func() time.Time { return fixed })
		})
		for i := 0; i < 2; i++ {
			w := b.do(http.MethodPost, "/admin/api/login", "", map[string]any{"token": "bad-token-xxxxxxxxxx"}, true)
			if w.Code != http.StatusUnauthorized {
				t.Fatalf("attempt %d = %d", i, w.Code)
			}
		}
		w := b.do(http.MethodPost, "/admin/api/login", "", map[string]any{"token": "bad-token-xxxxxxxxxx"}, true)
		if w.Code != http.StatusTooManyRequests || errorCode(t, w) != "rate_limited" {
			t.Fatalf("third attempt = %d %s", w.Code, w.Body.String())
		}
	})
}

// 只有仍然有效的配对码才在列表里返回明文；已使用过的只保留哈希。
func TestAdminListPairingsOnlyExposesActiveCode(t *testing.T) {
	a := newAdminTestEnv(t, nil)
	cookie := a.login(t)

	w := a.do(http.MethodPost, "/admin/api/vaults", cookie, map[string]any{"ttlSeconds": 3600}, true)
	var created struct {
		VaultID     string `json:"vaultId"`
		PairingCode string `json:"pairingCode"`
	}
	decodeJSON(t, w, &created)

	w = a.do(http.MethodPost, "/admin/api/vaults/"+created.VaultID+"/pairings", cookie, map[string]any{"ttlSeconds": 3600}, true)
	var second struct {
		PairingCode string `json:"pairingCode"`
	}
	decodeJSON(t, w, &second)

	// 兑换第一个码，使其变为 used。
	w = a.do(http.MethodPost, "/api/v1/pair/redeem", "", map[string]any{"code": created.PairingCode}, false)
	if w.Code != http.StatusOK {
		t.Fatalf("redeem = %d %s", w.Code, w.Body.String())
	}

	w = a.do(http.MethodGet, "/admin/api/pairings?vault_id="+created.VaultID, cookie, nil, false)
	if w.Code != http.StatusOK {
		t.Fatalf("list pairings = %d %s", w.Code, w.Body.String())
	}
	var list struct {
		Pairings []map[string]any `json:"pairings"`
	}
	decodeJSON(t, w, &list)
	if len(list.Pairings) != 2 {
		t.Fatalf("pairings = %+v", list.Pairings)
	}
	sawUsed, sawActive := false, false
	for _, p := range list.Pairings {
		switch p["status"] {
		case "active":
			sawActive = true
			if p["code"] != second.PairingCode {
				t.Fatalf("active pairing code = %v, want %q", p["code"], second.PairingCode)
			}
		case "used":
			sawUsed = true
			if _, ok := p["code"]; ok {
				t.Fatalf("used pairing leaked code: %+v", p)
			}
		}
	}
	if !sawUsed || !sawActive {
		t.Fatalf("expected used and active pairings: %+v", list.Pairings)
	}
}

// A7：删除 vault 需要 confirm 与路径一致，并清理 blob 目录；A8 设备吊销。
func TestAdminDeleteVaultAndDeviceRevoke(t *testing.T) {
	a := newAdminTestEnv(t, nil)
	cookie := a.login(t)

	w := a.do(http.MethodPost, "/admin/api/vaults", cookie, map[string]any{"ttlSeconds": 600}, true)
	var created struct {
		VaultID     string `json:"vaultId"`
		PairingCode string `json:"pairingCode"`
	}
	decodeJSON(t, w, &created)

	// 兑换配对码：得到设备 token（设备 API），顺便验证生成的配对码有效。
	w = a.do(http.MethodPost, "/api/v1/pair/redeem", "", map[string]any{"code": created.PairingCode}, false)
	if w.Code != http.StatusOK {
		t.Fatalf("redeem = %d %s", w.Code, w.Body.String())
	}
	var redeemed struct {
		DeviceID string `json:"deviceId"`
		Token    string `json:"token"`
	}
	decodeJSON(t, w, &redeemed)

	// 设备列表只返回安全字段。
	w = a.do(http.MethodGet, "/admin/api/devices", cookie, nil, false)
	if w.Code != http.StatusOK {
		t.Fatalf("list devices = %d %s", w.Code, w.Body.String())
	}
	if strings.Contains(w.Body.String(), "tokenHash") {
		t.Fatalf("device list leaked tokenHash")
	}
	var devices struct {
		Devices []struct {
			DeviceID string `json:"deviceId"`
			VaultID  string `json:"vaultId"`
			Status   string `json:"status"`
		} `json:"devices"`
	}
	decodeJSON(t, w, &devices)
	if len(devices.Devices) != 1 || devices.Devices[0].Status != "active" || devices.Devices[0].DeviceID != redeemed.DeviceID {
		t.Fatalf("devices = %+v", devices.Devices)
	}

	// 过滤：其他 vault 查不到。
	w = a.do(http.MethodGet, "/admin/api/devices?vault_id=other", cookie, nil, false)
	decodeJSON(t, w, &devices)
	if len(devices.Devices) != 0 {
		t.Fatalf("filtered devices = %+v", devices.Devices)
	}

	// 吊销。
	w = a.do(http.MethodPost, "/admin/api/devices/"+redeemed.DeviceID+"/revoke", cookie, nil, true)
	if w.Code != http.StatusOK {
		t.Fatalf("revoke = %d %s", w.Code, w.Body.String())
	}
	var revoked struct {
		Revoked int64 `json:"revoked"`
	}
	decodeJSON(t, w, &revoked)
	if revoked.Revoked != 1 {
		t.Fatalf("revoked = %d", revoked.Revoked)
	}

	// 吊销后设备 API 立即 401。
	req := httptest.NewRequest(http.MethodGet, "/api/v1/vaults/"+created.VaultID+"/key", nil)
	req.Header.Set("Authorization", "Bearer "+redeemed.Token)
	w2 := httptest.NewRecorder()
	a.router.ServeHTTP(w2, req)
	if w2.Code != http.StatusUnauthorized {
		t.Fatalf("revoked device access = %d %s", w2.Code, w2.Body.String())
	}

	// 重复吊销 → 409 invalid_state。
	w = a.do(http.MethodPost, "/admin/api/devices/"+redeemed.DeviceID+"/revoke", cookie, nil, true)
	if w.Code != http.StatusConflict || errorCode(t, w) != "invalid_state" {
		t.Fatalf("revoke again = %d %s", w.Code, w.Body.String())
	}

	// 放一个密文 blob，删除 vault 时目录应一并删除。
	blobID := strings.Repeat("a", 32)
	if _, err := a.blob.Put(created.VaultID, blobID, []byte("ciphertext")); err != nil {
		t.Fatalf("put blob: %v", err)
	}

	w = a.do(http.MethodDelete, "/admin/api/vaults/"+created.VaultID, cookie, map[string]any{"confirm": "wrong"}, true)
	if w.Code != http.StatusBadRequest || errorCode(t, w) != "confirm_mismatch" {
		t.Fatalf("delete wrong confirm = %d %s", w.Code, w.Body.String())
	}
	if _, err := a.store.GetVault(created.VaultID); err != nil {
		t.Fatalf("vault should still exist: %v", err)
	}

	w = a.do(http.MethodDelete, "/admin/api/vaults/"+created.VaultID, cookie, map[string]any{"confirm": created.VaultID}, true)
	if w.Code != http.StatusOK {
		t.Fatalf("delete vault = %d %s", w.Code, w.Body.String())
	}
	var deleted struct {
		Deleted struct {
			Devices      int64 `json:"devices"`
			PairingCodes int64 `json:"pairingCodes"`
			Blobs        int64 `json:"blobs"`
		} `json:"deleted"`
		BlobDirRemoved bool `json:"blobDirRemoved"`
	}
	decodeJSON(t, w, &deleted)
	// blobs 统计的是数据库里登记的 blob 行；物理密文目录由 blobDirRemoved 反映。
	if deleted.Deleted.Devices != 1 || deleted.Deleted.PairingCodes < 1 || deleted.Deleted.Blobs != 0 || !deleted.BlobDirRemoved {
		t.Fatalf("delete body = %+v", deleted)
	}
	if _, err := a.store.GetVault(created.VaultID); err == nil {
		t.Fatalf("vault still exists after delete")
	}
	if _, err := os.Stat(filepath.Join(a.dir, "blobs", created.VaultID)); !os.IsNotExist(err) {
		t.Fatalf("blob dir still exists: %v", err)
	}

	w = a.do(http.MethodDelete, "/admin/api/vaults/"+created.VaultID, cookie, map[string]any{"confirm": created.VaultID}, true)
	if w.Code != http.StatusNotFound || errorCode(t, w) != "vault_not_found" {
		t.Fatalf("delete again = %d %s", w.Code, w.Body.String())
	}

	// 登出后会话失效。
	w = a.do(http.MethodPost, "/admin/api/logout", cookie, nil, true)
	if w.Code != http.StatusNoContent {
		t.Fatalf("logout = %d", w.Code)
	}
	w = a.do(http.MethodGet, "/admin/api/status", cookie, nil, false)
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("status after logout = %d", w.Code)
	}
}

// A11：设备到期状态与续期。
func TestAdminDeviceExpiryAndRenew(t *testing.T) {
	now := time.UnixMilli(1_700_000_000_000)
	a := newAdminTestEnv(t, func(d *Deps) {
		d.Now = func() time.Time { return now }
		d.DeviceTokenTTLDays = 30
	})
	cookie := a.login(t)

	w := a.do(http.MethodPost, "/admin/api/vaults", cookie, map[string]any{"ttlSeconds": 600}, true)
	var created struct {
		VaultID     string `json:"vaultId"`
		PairingCode string `json:"pairingCode"`
	}
	decodeJSON(t, w, &created)
	w = a.do(http.MethodPost, "/api/v1/pair/redeem", "", map[string]any{"code": created.PairingCode}, false)
	if w.Code != http.StatusOK {
		t.Fatalf("redeem = %d %s", w.Code, w.Body.String())
	}
	var redeemed struct {
		DeviceID string `json:"deviceId"`
		Token    string `json:"token"`
	}
	decodeJSON(t, w, &redeemed)

	if _, err := a.store.SetDeviceExpiry(redeemed.DeviceID, sql.NullInt64{Int64: now.UnixMilli() - 1000, Valid: true}); err != nil {
		t.Fatalf("set expiry: %v", err)
	}
	w = a.do(http.MethodGet, "/admin/api/devices?vault_id="+created.VaultID, cookie, nil, false)
	var devices struct {
		Devices []struct {
			DeviceID  string  `json:"deviceId"`
			Status    string  `json:"status"`
			ExpiresAt *string `json:"expiresAt"`
		} `json:"devices"`
	}
	decodeJSON(t, w, &devices)
	if len(devices.Devices) != 1 || devices.Devices[0].Status != "expired" || devices.Devices[0].ExpiresAt == nil {
		t.Fatalf("expired devices = %+v", devices.Devices)
	}

	// 过期设备的令牌不可用。
	req := httptest.NewRequest(http.MethodGet, "/api/v1/vaults/"+created.VaultID+"/key", nil)
	req.Header.Set("Authorization", "Bearer "+redeemed.Token)
	w2 := httptest.NewRecorder()
	a.router.ServeHTTP(w2, req)
	if w2.Code != http.StatusUnauthorized || errorCode(t, w2) != "token_expired" {
		t.Fatalf("expired device access = %d %s", w2.Code, w2.Body.String())
	}

	// 续期恢复 30 天有效期。
	w = a.do(http.MethodPost, "/admin/api/devices/"+redeemed.DeviceID+"/renew", cookie, nil, true)
	if w.Code != http.StatusOK {
		t.Fatalf("renew = %d %s", w.Code, w.Body.String())
	}
	var renewed struct {
		Renewed   int64   `json:"renewed"`
		ExpiresAt *string `json:"expiresAt"`
	}
	decodeJSON(t, w, &renewed)
	want := now.UnixMilli() + 30*24*60*60*1000
	if renewed.Renewed != 1 || renewed.ExpiresAt == nil || *renewed.ExpiresAt != time.UnixMilli(want).UTC().Format(time.RFC3339) {
		t.Fatalf("renew body = %+v, want expiresAt %d", renewed, want)
	}

	w = a.do(http.MethodGet, "/admin/api/devices?vault_id="+created.VaultID, cookie, nil, false)
	decodeJSON(t, w, &devices)
	if len(devices.Devices) != 1 || devices.Devices[0].Status != "active" {
		t.Fatalf("renewed devices = %+v", devices.Devices)
	}

	// 已吊销的设备不可续期。
	if _, err := a.store.RevokeDevice(redeemed.DeviceID, now.UnixMilli()); err != nil {
		t.Fatalf("revoke: %v", err)
	}
	w = a.do(http.MethodPost, "/admin/api/devices/"+redeemed.DeviceID+"/renew", cookie, nil, true)
	if w.Code != http.StatusNotFound || errorCode(t, w) != "device_not_found" {
		t.Fatalf("renew revoked = %d %s", w.Code, w.Body.String())
	}
}

// A9：备份创建、列表与下载；A10：GC。
func TestAdminBackupAndGC(t *testing.T) {
	a := newAdminTestEnv(t, func(d *Deps) {
		d.Retention = store.RetentionPolicy{WindowDays: 30, MaxRevisionsPerFile: 50, BlobGraceHours: 24}
		d.EventsPolicy = store.EventsPolicy{RetentionDays: 7, MaxEventsPerVault: 100000}
	})
	cookie := a.login(t)

	w := a.do(http.MethodGet, "/admin/api/backups", cookie, nil, false)
	if w.Code != http.StatusOK {
		t.Fatalf("list backups = %d %s", w.Code, w.Body.String())
	}
	var list struct {
		Backups []struct {
			Name      string `json:"name"`
			SizeBytes int64  `json:"sizeBytes"`
		} `json:"backups"`
	}
	decodeJSON(t, w, &list)
	if len(list.Backups) != 0 {
		t.Fatalf("backups should be empty: %+v", list.Backups)
	}

	// 创建一个 vault 让备份有内容。
	w = a.do(http.MethodPost, "/admin/api/vaults", cookie, map[string]any{}, true)
	if w.Code != http.StatusCreated {
		t.Fatalf("create vault = %d %s", w.Code, w.Body.String())
	}

	w = a.do(http.MethodPost, "/admin/api/backups", cookie, nil, true)
	if w.Code != http.StatusCreated {
		t.Fatalf("create backup = %d %s", w.Code, w.Body.String())
	}
	var created struct {
		Name      string `json:"name"`
		SizeBytes int64  `json:"sizeBytes"`
		Schema    int    `json:"schema"`
	}
	decodeJSON(t, w, &created)
	if !strings.HasPrefix(created.Name, "backup-") || !strings.HasSuffix(created.Name, ".tar.gz") {
		t.Fatalf("backup name = %q", created.Name)
	}
	path := filepath.Join(a.dir, "backups", created.Name)
	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("stat backup: %v", err)
	}
	if info.Size() != created.SizeBytes {
		t.Fatalf("backup size = %d on disk, body = %d", info.Size(), created.SizeBytes)
	}

	w = a.do(http.MethodGet, "/admin/api/backups", cookie, nil, false)
	decodeJSON(t, w, &list)
	if len(list.Backups) != 1 || list.Backups[0].Name != created.Name {
		t.Fatalf("backups after create = %+v", list.Backups)
	}

	// 下载字节与文件一致。
	w = a.do(http.MethodGet, "/admin/api/backups/"+created.Name, cookie, nil, false)
	if w.Code != http.StatusOK {
		t.Fatalf("download = %d", w.Code)
	}
	diskBytes, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read backup: %v", err)
	}
	if !bytes.Equal(w.Body.Bytes(), diskBytes) {
		t.Fatalf("download bytes differ from disk (%d vs %d)", w.Body.Len(), len(diskBytes))
	}
	if cd := w.Header().Get("Content-Disposition"); !strings.Contains(cd, "attachment") || !strings.Contains(cd, created.Name) {
		t.Fatalf("Content-Disposition = %q", cd)
	}

	// 非法文件名与不存在的文件。
	w = a.do(http.MethodGet, "/admin/api/backups/not-a-backup.txt", cookie, nil, false)
	if w.Code != http.StatusBadRequest || errorCode(t, w) != "invalid_request" {
		t.Fatalf("bad backup name = %d %s", w.Code, w.Body.String())
	}
	w = a.do(http.MethodGet, "/admin/api/backups/missing.tar.gz", cookie, nil, false)
	if w.Code != http.StatusNotFound {
		t.Fatalf("missing backup = %d", w.Code)
	}

	// 写操作需要 CSRF 头。
	w = a.do(http.MethodPost, "/admin/api/backups", cookie, nil, false)
	if w.Code != http.StatusForbidden || errorCode(t, w) != "csrf_required" {
		t.Fatalf("backup without CSRF = %d %s", w.Code, w.Body.String())
	}

	// GC。
	w = a.do(http.MethodPost, "/admin/api/gc", cookie, nil, true)
	if w.Code != http.StatusOK {
		t.Fatalf("gc = %d %s", w.Code, w.Body.String())
	}
	var gc struct {
		Revisions        int64 `json:"revisions"`
		Events           int64 `json:"events"`
		BlobFilesDeleted int   `json:"blobFilesDeleted"`
		BlobFileErrors   int   `json:"blobFileErrors"`
	}
	decodeJSON(t, w, &gc)
	if gc.BlobFileErrors != 0 || gc.BlobFilesDeleted < 0 {
		t.Fatalf("gc body = %+v", gc)
	}
}

// vault 名称：创建时可选、列表返回、可改名、可清空，非法名称 400，CSRF 与 404 行为。
func TestAdminVaultName(t *testing.T) {
	a := newAdminTestEnv(t, nil)
	cookie := a.login(t)

	w := a.do(http.MethodPost, "/admin/api/vaults", cookie, map[string]any{"ttlSeconds": 600, "name": "  Aio 笔记库 "}, true)
	if w.Code != http.StatusCreated {
		t.Fatalf("create vault with name = %d %s", w.Code, w.Body.String())
	}
	var created struct {
		VaultID     string `json:"vaultId"`
		Name        string `json:"name"`
		PairingCode string `json:"pairingCode"`
	}
	decodeJSON(t, w, &created)
	if created.Name != "Aio 笔记库" || created.VaultID == "" || created.PairingCode == "" {
		t.Fatalf("created = %+v", created)
	}

	var list struct {
		Vaults []struct {
			VaultID string `json:"vaultId"`
			Name    string `json:"name"`
		} `json:"vaults"`
	}
	w = a.do(http.MethodGet, "/admin/api/vaults", cookie, nil, false)
	decodeJSON(t, w, &list)
	if len(list.Vaults) != 1 || list.Vaults[0].Name != "Aio 笔记库" {
		t.Fatalf("vault list = %+v", list.Vaults)
	}

	// 改名。
	w = a.do(http.MethodPatch, "/admin/api/vaults/"+created.VaultID, cookie, map[string]any{"name": "改名后"}, true)
	if w.Code != http.StatusOK {
		t.Fatalf("rename = %d %s", w.Code, w.Body.String())
	}
	var renamed struct {
		VaultID string `json:"vaultId"`
		Name    string `json:"name"`
	}
	decodeJSON(t, w, &renamed)
	if renamed.VaultID != created.VaultID || renamed.Name != "改名后" {
		t.Fatalf("rename body = %+v", renamed)
	}

	// 写方法需要 CSRF 头。
	w = a.do(http.MethodPatch, "/admin/api/vaults/"+created.VaultID, cookie, map[string]any{"name": "x"}, false)
	if w.Code != http.StatusForbidden || errorCode(t, w) != "csrf_required" {
		t.Fatalf("rename without CSRF = %d %s", w.Code, w.Body.String())
	}

	// 非法名称：过长 / 控制字符 → 400。
	w = a.do(http.MethodPatch, "/admin/api/vaults/"+created.VaultID, cookie, map[string]any{"name": strings.Repeat("库", 65)}, true)
	if w.Code != http.StatusBadRequest || errorCode(t, w) != "invalid_request" {
		t.Fatalf("long name = %d %s", w.Code, w.Body.String())
	}
	w = a.do(http.MethodPost, "/admin/api/vaults", cookie, map[string]any{"name": "bad\nname"}, true)
	if w.Code != http.StatusBadRequest || errorCode(t, w) != "invalid_request" {
		t.Fatalf("control char name = %d %s", w.Code, w.Body.String())
	}

	// 清空名称（留空也能建）。
	w = a.do(http.MethodPatch, "/admin/api/vaults/"+created.VaultID, cookie, map[string]any{"name": ""}, true)
	if w.Code != http.StatusOK {
		t.Fatalf("clear name = %d %s", w.Code, w.Body.String())
	}
	w = a.do(http.MethodPost, "/admin/api/vaults", cookie, map[string]any{"ttlSeconds": 600}, true)
	if w.Code != http.StatusCreated {
		t.Fatalf("create vault without name = %d %s", w.Code, w.Body.String())
	}
	var unnamed struct {
		Name string `json:"name"`
	}
	decodeJSON(t, w, &unnamed)
	if unnamed.Name != "" {
		t.Fatalf("unnamed vault name = %q", unnamed.Name)
	}
	w = a.do(http.MethodGet, "/admin/api/vaults", cookie, nil, false)
	decodeJSON(t, w, &list)
	if len(list.Vaults) != 2 || list.Vaults[0].Name != "" {
		t.Fatalf("vault list after clear = %+v", list.Vaults)
	}

	// 不存在的 vault → 404。
	w = a.do(http.MethodPatch, "/admin/api/vaults/missing-vault", cookie, map[string]any{"name": "x"}, true)
	if w.Code != http.StatusNotFound || errorCode(t, w) != "vault_not_found" {
		t.Fatalf("rename missing = %d %s", w.Code, w.Body.String())
	}
}

// 编译期引用 admin.Version 以保持 admin 包对测试的可见性（备份版本注入在 main 中）。
var _ = admin.Version
