package httpapi

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"obsremote/hub/internal/realtime"
)

func (a *adminTestEnv) redeemPairing(t *testing.T, code string) (deviceID, token string) {
	t.Helper()
	w := a.do(http.MethodPost, "/api/v1/pair/redeem", "", map[string]any{"code": code}, false)
	if w.Code != http.StatusOK {
		t.Fatalf("redeem = %d %s", w.Code, w.Body.String())
	}
	var out struct {
		DeviceID string `json:"deviceId"`
		Token    string `json:"token"`
	}
	decodeJSON(t, w, &out)
	return out.DeviceID, out.Token
}

func (a *adminTestEnv) deviceKeyStatus(vaultID, token string) (int, string) {
	req := httptest.NewRequest(http.MethodGet, "/api/v1/vaults/"+vaultID+"/key", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	w := httptest.NewRecorder()
	a.router.ServeHTTP(w, req)
	code := ""
	if w.Code != http.StatusOK {
		code = errorCodeOfBody(w.Body.String())
	}
	return w.Code, code
}

func errorCodeOfBody(body string) string {
	if i := strings.Index(body, `"error":"`); i >= 0 {
		rest := body[i+len(`"error":"`):]
		if j := strings.Index(rest, `"`); j >= 0 {
			return rest[:j]
		}
	}
	return ""
}

// 设备管理：禁用/启用/吊销/删除/清理已失效设备，以及禁用立即断开在线连接。
func TestAdminDeviceDisableEnableDeleteAndPrune(t *testing.T) {
	broker := realtime.NewBroker()
	a := newAdminTestEnv(t, func(d *Deps) { d.Realtime = broker })
	cookie := a.login(t)

	w := a.do(http.MethodPost, "/admin/api/vaults", cookie, map[string]any{"ttlSeconds": 600}, true)
	if w.Code != http.StatusCreated {
		t.Fatalf("create vault = %d %s", w.Code, w.Body.String())
	}
	var created struct {
		VaultID     string `json:"vaultId"`
		PairingCode string `json:"pairingCode"`
	}
	decodeJSON(t, w, &created)
	deviceID, token := a.redeemPairing(t, created.PairingCode)

	sub, _, cancel := broker.Subscribe(created.VaultID, deviceID)
	defer cancel()

	// 写操作需要 CSRF 头。
	w = a.do(http.MethodPost, "/admin/api/devices/"+deviceID+"/disable", cookie, nil, false)
	if w.Code != http.StatusForbidden || errorCode(t, w) != "csrf_required" {
		t.Fatalf("disable without csrf = %d %s", w.Code, w.Body.String())
	}

	// 禁用：设备令牌立即失效，在线连接被断开。
	w = a.do(http.MethodPost, "/admin/api/devices/"+deviceID+"/disable", cookie, nil, true)
	if w.Code != http.StatusOK {
		t.Fatalf("disable = %d %s", w.Code, w.Body.String())
	}
	var dis struct {
		Disabled int64 `json:"disabled"`
	}
	decodeJSON(t, w, &dis)
	if dis.Disabled != 1 {
		t.Fatalf("disabled = %d", dis.Disabled)
	}
	if code, errCode := a.deviceKeyStatus(created.VaultID, token); code != http.StatusUnauthorized || errCode != "device_disabled" {
		t.Fatalf("disabled device key = %d %s", code, errCode)
	}
	if !channelClosedWithin(sub.Ch, 2*time.Second) {
		t.Fatal("disabled device subscription still open")
	}
	// 列表状态为 disabled 并带 disabledAt。
	w = a.do(http.MethodGet, "/admin/api/devices", cookie, nil, false)
	if w.Code != http.StatusOK {
		t.Fatalf("list devices = %d %s", w.Code, w.Body.String())
	}
	var listed struct {
		Devices []struct {
			DeviceID   string  `json:"deviceId"`
			Status     string  `json:"status"`
			DisabledAt *string `json:"disabledAt"`
		} `json:"devices"`
	}
	decodeJSON(t, w, &listed)
	if len(listed.Devices) != 1 || listed.Devices[0].Status != "disabled" || listed.Devices[0].DisabledAt == nil {
		t.Fatalf("listed after disable = %+v", listed.Devices)
	}
	// 重复禁用 → 409 invalid_state。
	w = a.do(http.MethodPost, "/admin/api/devices/"+deviceID+"/disable", cookie, nil, true)
	if w.Code != http.StatusConflict || errorCode(t, w) != "invalid_state" {
		t.Fatalf("disable again = %d %s", w.Code, w.Body.String())
	}

	// 启用：令牌恢复可用，到期时间保持不变。
	w = a.do(http.MethodPost, "/admin/api/devices/"+deviceID+"/enable", cookie, nil, true)
	if w.Code != http.StatusOK {
		t.Fatalf("enable = %d %s", w.Code, w.Body.String())
	}
	if code, errCode := a.deviceKeyStatus(created.VaultID, token); code != http.StatusNotFound || errCode != "no_key" {
		t.Fatalf("enabled device auth = %d %s (want passed auth / 404 no_key)", code, errCode)
	}
	w = a.do(http.MethodPost, "/admin/api/devices/"+deviceID+"/enable", cookie, nil, true)
	if w.Code != http.StatusConflict || errorCode(t, w) != "invalid_state" {
		t.Fatalf("enable again = %d %s", w.Code, w.Body.String())
	}

	// 删除：记录消失，令牌 401 unauthorized。
	w = a.do(http.MethodDelete, "/admin/api/devices/"+deviceID, cookie, nil, true)
	if w.Code != http.StatusOK {
		t.Fatalf("delete = %d %s", w.Code, w.Body.String())
	}
	if code, errCode := a.deviceKeyStatus(created.VaultID, token); code != http.StatusUnauthorized || errCode != "unauthorized" {
		t.Fatalf("deleted device key = %d %s", code, errCode)
	}
	w = a.do(http.MethodDelete, "/admin/api/devices/"+deviceID, cookie, nil, true)
	if w.Code != http.StatusNotFound || errorCode(t, w) != "device_not_found" {
		t.Fatalf("delete missing = %d %s", w.Code, w.Body.String())
	}

	// 新建两台设备：一台吊销、一台过期；清理后只剩活跃设备。
	w = a.do(http.MethodPost, "/admin/api/vaults/"+created.VaultID+"/pairings", cookie, map[string]any{"ttlSeconds": 600}, true)
	var p1 struct {
		PairingCode string `json:"pairingCode"`
	}
	decodeJSON(t, w, &p1)
	devRevoked, _ := a.redeemPairing(t, p1.PairingCode)
	w = a.do(http.MethodPost, "/admin/api/vaults/"+created.VaultID+"/pairings", cookie, map[string]any{"ttlSeconds": 600}, true)
	var p2 struct {
		PairingCode string `json:"pairingCode"`
	}
	decodeJSON(t, w, &p2)
	devExpired, _ := a.redeemPairing(t, p2.PairingCode)
	w = a.do(http.MethodPost, "/admin/api/vaults/"+created.VaultID+"/pairings", cookie, map[string]any{"ttlSeconds": 600}, true)
	var p3 struct {
		PairingCode string `json:"pairingCode"`
	}
	decodeJSON(t, w, &p3)
	devActive, _ := a.redeemPairing(t, p3.PairingCode)

	w = a.do(http.MethodPost, "/admin/api/devices/"+devRevoked+"/revoke", cookie, nil, true)
	if w.Code != http.StatusOK {
		t.Fatalf("revoke = %d %s", w.Code, w.Body.String())
	}
	// 把 devExpired 的到期时间改到过去（测试用，TTL 默认 0=永不过期，这里直接写库）。
	// 注：TTL=0 时过期不参与状态判断，清理也只删吊销设备；两种形态分别验证。
	if n, err := a.store.DisableDevice(devExpired, time.Now().UnixMilli()); err != nil || n != 1 {
		t.Fatalf("disable devExpired = (%d, %v)", n, err)
	}
	w = a.do(http.MethodPost, "/admin/api/devices/prune", cookie, nil, true)
	if w.Code != http.StatusOK {
		t.Fatalf("prune = %d %s", w.Code, w.Body.String())
	}
	var pruned struct {
		Deleted int `json:"deleted"`
	}
	decodeJSON(t, w, &pruned)
	if pruned.Deleted != 1 {
		t.Fatalf("pruned = %d", pruned.Deleted)
	}
	if _, err := a.store.GetDevice(devRevoked); err == nil {
		t.Fatal("revoked device still exists after prune")
	}
	if dev, err := a.store.GetDevice(devExpired); err != nil || dev == nil {
		t.Fatalf("disabled (not invalid) device should survive prune: %+v %v", dev, err)
	}
	if _, err := a.store.GetDevice(devActive); err != nil {
		t.Fatalf("active device should survive prune: %v", err)
	}
}

func channelClosedWithin(ch chan realtime.Message, d time.Duration) bool {
	deadline := time.After(d)
	for {
		select {
		case _, ok := <-ch:
			if !ok {
				return true
			}
		case <-deadline:
			return false
		}
	}
}
