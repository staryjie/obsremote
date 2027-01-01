package httpapi

import (
	"bytes"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"go.uber.org/zap"

	"obsremote/hub/internal/auth"
	"obsremote/hub/internal/store"
)

func TestHealthz(t *testing.T) {
	r := NewRouter(Deps{Version: "test", Logger: zap.NewNop()})
	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/healthz", nil))

	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", w.Code)
	}
	var body map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if body["status"] != "ok" {
		t.Fatalf("status field = %v", body["status"])
	}
	if body["protocolVersion"] != float64(1) {
		t.Fatalf("protocolVersion = %v", body["protocolVersion"])
	}
}

func TestUnknownApiV1(t *testing.T) {
	r := NewRouter(Deps{Version: "test", Logger: zap.NewNop()})
	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/v1/whatever", nil))
	if w.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want 404", w.Code)
	}
	if !strings.Contains(w.Body.String(), "not_implemented") {
		t.Fatalf("body = %s", w.Body.String())
	}
}

// ---------- M1: pairing + vault key ----------

type testEnv struct {
	router *gin.Engine
	store  *store.Store
}

func newTestEnv(t *testing.T, limiter *Limiter) *testEnv {
	t.Helper()
	st, err := store.Open(filepath.Join(t.TempDir(), "db", "obsremote.sqlite"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return &testEnv{
		router: NewRouter(Deps{Version: "test", Logger: zap.NewNop(), Store: st, RedeemLimiter: limiter}),
		store:  st,
	}
}

func (e *testEnv) seedVault(t *testing.T, vaultID string) string {
	t.Helper()
	now := time.Now()
	if err := e.store.CreateVault(vaultID, "", now.UnixMilli()); err != nil {
		t.Fatalf("create vault: %v", err)
	}
	return e.issueCode(t, vaultID, now.Add(time.Hour))
}

func (e *testEnv) issueCode(t *testing.T, vaultID string, expiresAt time.Time) string {
	t.Helper()
	code, err := auth.GenerateCode()
	if err != nil {
		t.Fatalf("generate code: %v", err)
	}
	if err := e.store.CreatePairingCode(auth.HashCode(code), code, vaultID, time.Now().UnixMilli(), expiresAt.UnixMilli()); err != nil {
		t.Fatalf("create code: %v", err)
	}
	return code
}

func (e *testEnv) doJSON(method, path, token string, body any) *httptest.ResponseRecorder {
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
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	w := httptest.NewRecorder()
	e.router.ServeHTTP(w, req)
	return w
}

func errorCode(t *testing.T, w *httptest.ResponseRecorder) string {
	t.Helper()
	var body map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode error body %q: %v", w.Body.String(), err)
	}
	s, _ := body["error"].(string)
	return s
}

func validKeyBody() map[string]any {
	return map[string]any{
		"kdfAlg":     "argon2id13",
		"kdfOps":     3,
		"kdfMemKib":  262144,
		"kdfSalt":    base64.StdEncoding.EncodeToString(make([]byte, 16)),
		"wrappedKey": base64.StdEncoding.EncodeToString(make([]byte, 66)),
		"wrappedVer": 1,
		"keyVersion": 1,
	}
}

func (e *testEnv) redeem(t *testing.T, code string) (token, vaultID, deviceID string) {
	t.Helper()
	w := e.doJSON(http.MethodPost, "/api/v1/pair/redeem", "", map[string]any{"code": code})
	if w.Code != http.StatusOK {
		t.Fatalf("redeem status = %d body = %s", w.Code, w.Body.String())
	}
	var body struct {
		VaultID  string `json:"vaultId"`
		DeviceID string `json:"deviceId"`
		Token    string `json:"token"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode redeem: %v", err)
	}
	if body.Token == "" || body.VaultID == "" || body.DeviceID == "" {
		t.Fatalf("redeem body = %+v", body)
	}
	return body.Token, body.VaultID, body.DeviceID
}

func TestRedeemFlowAndVaultKey(t *testing.T) {
	e := newTestEnv(t, nil)
	code := e.seedVault(t, "v1")
	token, vaultID, deviceID := e.redeem(t, code)
	if vaultID != "v1" || deviceID == "" {
		t.Fatalf("redeem = vault %q device %q", vaultID, deviceID)
	}

	// 尚无密钥
	w := e.doJSON(http.MethodGet, "/api/v1/vaults/v1/key", token, nil)
	if w.Code != http.StatusNotFound || errorCode(t, w) != "no_key" {
		t.Fatalf("get key before put = %d %s", w.Code, w.Body.String())
	}

	// 首次写入
	w = e.doJSON(http.MethodPut, "/api/v1/vaults/v1/key", token, validKeyBody())
	if w.Code != http.StatusCreated {
		t.Fatalf("put key status = %d body = %s", w.Code, w.Body.String())
	}
	w = e.doJSON(http.MethodGet, "/api/v1/vaults/v1/key", token, nil)
	if w.Code != http.StatusOK {
		t.Fatalf("get key status = %d body = %s", w.Code, w.Body.String())
	}
	var got map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode key: %v", err)
	}
	if got["kdfAlg"] != "argon2id13" || got["kdfOps"] != float64(3) || got["kdfMemKib"] != float64(262144) ||
		got["wrappedVer"] != float64(1) || got["keyVersion"] != float64(1) {
		t.Fatalf("key body = %v", got)
	}
	if got["wrappedKey"] != validKeyBody()["wrappedKey"] || got["kdfSalt"] != validKeyBody()["kdfSalt"] {
		t.Fatalf("key material not echoed: %v", got)
	}

	// 二次写入冲突
	w = e.doJSON(http.MethodPut, "/api/v1/vaults/v1/key", token, validKeyBody())
	if w.Code != http.StatusConflict || errorCode(t, w) != "key_exists" {
		t.Fatalf("second put = %d %s", w.Code, w.Body.String())
	}

	// 配对码一次性
	w = e.doJSON(http.MethodPost, "/api/v1/pair/redeem", "", map[string]any{"code": code})
	if w.Code != http.StatusUnauthorized || errorCode(t, w) != "invalid_code" {
		t.Fatalf("reuse code = %d %s", w.Code, w.Body.String())
	}

	// 权限与跨 vault 访问
	if w := e.doJSON(http.MethodGet, "/api/v1/vaults/v1/key", "", nil); w.Code != http.StatusUnauthorized {
		t.Fatalf("no token status = %d", w.Code)
	}
	if w := e.doJSON(http.MethodGet, "/api/v1/vaults/v1/key", "bad-token", nil); w.Code != http.StatusUnauthorized {
		t.Fatalf("bad token status = %d", w.Code)
	}
	if w := e.doJSON(http.MethodGet, "/api/v1/vaults/other/key", token, nil); w.Code != http.StatusForbidden || errorCode(t, w) != "forbidden" {
		t.Fatalf("cross vault = %d %s", w.Code, w.Body.String())
	}

	// 吊销后的令牌不可用
	if _, err := e.store.RevokeDevice(deviceID, time.Now().UnixMilli()); err != nil {
		t.Fatalf("revoke: %v", err)
	}
	if w := e.doJSON(http.MethodGet, "/api/v1/vaults/v1/key", token, nil); w.Code != http.StatusUnauthorized {
		t.Fatalf("revoked token status = %d", w.Code)
	}
}

func TestRedeemRejectsBadInput(t *testing.T) {
	e := newTestEnv(t, nil)
	e.seedVault(t, "v1")
	if w := e.doJSON(http.MethodPost, "/api/v1/pair/redeem", "", map[string]any{"code": ""}); w.Code != http.StatusBadRequest {
		t.Fatalf("empty code = %d", w.Code)
	}
	if w := e.doJSON(http.MethodPost, "/api/v1/pair/redeem", "", nil); w.Code != http.StatusBadRequest {
		t.Fatalf("empty body = %d", w.Code)
	}
	if w := e.doJSON(http.MethodPost, "/api/v1/pair/redeem", "", map[string]any{"code": "ZZZZZ-ZZZZZ"}); w.Code != http.StatusUnauthorized {
		t.Fatalf("unknown code = %d", w.Code)
	}
	// 过期码
	e2 := newTestEnv(t, nil)
	e2.seedVault(t, "v2")
	code2 := e2.issueCode(t, "v2", time.Now().Add(-time.Minute))
	if w := e2.doJSON(http.MethodPost, "/api/v1/pair/redeem", "", map[string]any{"code": code2}); w.Code != http.StatusUnauthorized {
		t.Fatalf("expired code = %d", w.Code)
	}
}

func TestDeviceTokenExpiryAndSlidingRenewal(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "db", "obsremote.sqlite"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	now := time.Now()
	clock := func() time.Time { return now }
	e := &testEnv{
		router: NewRouter(Deps{Version: "test", Logger: zap.NewNop(), Store: st, Now: clock, DeviceTokenTTLDays: 30}),
		store:  st,
	}
	code := e.seedVault(t, "v1")
	token, _, deviceID := e.redeem(t, code)
	wantExpires := now.Add(30 * 24 * time.Hour).UnixMilli()
	dev, err := st.FindDeviceByTokenHash(auth.HashToken(token))
	if err != nil || !dev.ExpiresAt.Valid || dev.ExpiresAt.Int64 != wantExpires {
		t.Fatalf("initial expiry = (%+v, %v), want %d", dev, err, wantExpires)
	}

	// 剩余 10 天（不足一半）时滑动续期到 30 天。
	if n, err := st.SetDeviceExpiry(deviceID, sql.NullInt64{Int64: now.Add(10 * 24 * time.Hour).UnixMilli(), Valid: true}); err != nil || n != 1 {
		t.Fatalf("set expiry = (%d, %v)", n, err)
	}
	if w := e.doJSON(http.MethodGet, "/api/v1/vaults/v1/key", token, nil); w.Code == http.StatusUnauthorized {
		t.Fatalf("access before expiry = %d %s", w.Code, w.Body.String())
	}
	dev, _ = st.FindDeviceByTokenHash(auth.HashToken(token))
	if !dev.ExpiresAt.Valid || dev.ExpiresAt.Int64 != wantExpires {
		t.Fatalf("renewed expiry = %+v, want %d", dev.ExpiresAt, wantExpires)
	}

	// 超过到期时间后返回 token_expired。
	now = now.Add(31 * 24 * time.Hour)
	w := e.doJSON(http.MethodGet, "/api/v1/vaults/v1/key", token, nil)
	if w.Code != http.StatusUnauthorized || errorCode(t, w) != "token_expired" {
		t.Fatalf("expired access = %d %s", w.Code, w.Body.String())
	}
}

func TestRedeemRateLimited(t *testing.T) {
	fixed := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	limiter := NewLimiter(2, time.Minute, func() time.Time { return fixed })
	e := newTestEnv(t, limiter)
	body := map[string]any{"code": "ZZZZZ-ZZZZZ"}
	for i := 0; i < 2; i++ {
		if w := e.doJSON(http.MethodPost, "/api/v1/pair/redeem", "", body); w.Code != http.StatusUnauthorized {
			t.Fatalf("attempt %d = %d", i, w.Code)
		}
	}
	w := e.doJSON(http.MethodPost, "/api/v1/pair/redeem", "", body)
	if w.Code != http.StatusTooManyRequests || errorCode(t, w) != "rate_limited" {
		t.Fatalf("third attempt = %d %s", w.Code, w.Body.String())
	}
}

func TestPutKeyValidation(t *testing.T) {
	e := newTestEnv(t, nil)
	code := e.seedVault(t, "v1")
	token, _, _ := e.redeem(t, code)
	cases := []struct {
		name   string
		mutate func(m map[string]any)
	}{
		{"bad alg", func(m map[string]any) { m["kdfAlg"] = "scrypt" }},
		{"ops too low", func(m map[string]any) { m["kdfOps"] = 0 }},
		{"ops too high", func(m map[string]any) { m["kdfOps"] = maxKdfOps + 1 }},
		{"mem too low", func(m map[string]any) { m["kdfMemKib"] = minKdfMemKib - 1 }},
		{"mem too high", func(m map[string]any) { m["kdfMemKib"] = maxKdfMemKib + 1 }},
		{"bad salt b64", func(m map[string]any) { m["kdfSalt"] = "!!!" }},
		{"short salt", func(m map[string]any) { m["kdfSalt"] = base64.StdEncoding.EncodeToString(make([]byte, 8)) }},
		{"short wrapped", func(m map[string]any) { m["wrappedKey"] = base64.StdEncoding.EncodeToString(make([]byte, 41)) }},
		{"bad wrapped b64", func(m map[string]any) { m["wrappedKey"] = "!!!" }},
		{"wrapped ver", func(m map[string]any) { m["wrappedVer"] = 2 }},
		{"key version", func(m map[string]any) { m["keyVersion"] = 2 }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			body := validKeyBody()
			tc.mutate(body)
			w := e.doJSON(http.MethodPut, "/api/v1/vaults/v1/key", token, body)
			if w.Code != http.StatusBadRequest || errorCode(t, w) != "invalid_request" {
				t.Fatalf("status = %d body = %s", w.Code, w.Body.String())
			}
		})
	}
}
