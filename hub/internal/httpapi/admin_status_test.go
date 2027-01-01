package httpapi

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func (a *adminTestEnv) doBearer(method, path, token string, body any) *httptest.ResponseRecorder {
	var reader *bytes.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			panic(err)
		}
		reader = bytes.NewReader(b)
	} else {
		reader = bytes.NewReader(nil)
	}
	req := httptest.NewRequest(method, path, reader)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	w := httptest.NewRecorder()
	a.router.ServeHTTP(w, req)
	return w
}

// 设备状态上报：鉴权、字段校验、设备名写入、管理端设备列表与 vault 状态。
func TestDeviceStatusReportAndAdminStatus(t *testing.T) {
	now := time.Date(2027, 1, 2, 10, 0, 0, 0, time.UTC)
	a := newAdminTestEnv(t, func(d *Deps) { d.Now = func() time.Time { return now } })
	cookie := a.login(t)

	w := a.do(http.MethodPost, "/admin/api/vaults", cookie, map[string]any{"name": "Aio", "ttlSeconds": 600}, true)
	if w.Code != http.StatusCreated {
		t.Fatalf("create vault = %d %s", w.Code, w.Body.String())
	}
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
		VaultID  string `json:"vaultId"`
		DeviceID string `json:"deviceId"`
		Token    string `json:"token"`
	}
	decodeJSON(t, w, &redeemed)

	path := "/api/v1/devices/self/status"
	// 无令牌 / 错误令牌 → 401
	if w = a.doBearer(http.MethodPut, path, "", map[string]any{"name": "x"}); w.Code != http.StatusUnauthorized {
		t.Fatalf("status without token = %d %s", w.Code, w.Body.String())
	}
	if w = a.doBearer(http.MethodPut, path, "bogus", map[string]any{"name": "x"}); w.Code != http.StatusUnauthorized {
		t.Fatalf("status with bogus token = %d %s", w.Code, w.Body.String())
	}
	// 非法字段 → 400
	for _, bad := range []map[string]any{
		{"name": "x", "cursorSeq": -1},
		{"name": string(make([]rune, 0)) + string(bytes.Repeat([]byte("a"), 65))},
		{"name": "x", "pendingUploads": -2},
	} {
		if w = a.doBearer(http.MethodPut, path, redeemed.Token, bad); w.Code != http.StatusBadRequest || errorCode(t, w) != "invalid_request" {
			t.Fatalf("bad report %v = %d %s", bad, w.Code, w.Body.String())
		}
	}
	// 合法上报
	lastSync := now.Add(-time.Minute).UnixMilli()
	w = a.doBearer(http.MethodPut, path, redeemed.Token, map[string]any{
		"name": "书房电脑", "cursorSeq": 42, "pendingUploads": 3, "lastSyncAt": lastSync,
		"lastError": "LOOPBACK", "platform": "windows", "appVersion": "0.0.14",
	})
	if w.Code != http.StatusOK {
		t.Fatalf("report = %d %s", w.Code, w.Body.String())
	}
	// 上报会顺带刷新设备最近出现时间（requireDevice 的 TouchDevice）
	devices, err := a.store.ListDevices(created.VaultID)
	if err != nil || len(devices) != 1 || devices[0].Name != "书房电脑" {
		t.Fatalf("devices = (%+v, %v)", devices, err)
	}
	if !devices[0].LastSeenAt.Valid || devices[0].LastSeenAt.Int64 != now.UnixMilli() {
		t.Fatalf("lastSeenAt = %+v", devices[0].LastSeenAt)
	}

	// 管理端设备列表带 name/在线/同步进度
	w = a.do(http.MethodGet, "/admin/api/devices", cookie, nil, false)
	if w.Code != http.StatusOK {
		t.Fatalf("list devices = %d %s", w.Code, w.Body.String())
	}
	var devList struct {
		Devices []struct {
			DeviceID       string  `json:"deviceId"`
			Name           string  `json:"name"`
			Online         bool    `json:"online"`
			CursorSeq      int64   `json:"cursorSeq"`
			PendingUploads int     `json:"pendingUploads"`
			Lag            int64   `json:"lag"`
			LastError      string  `json:"lastError"`
			Platform       string  `json:"platform"`
			AppVersion     string  `json:"appVersion"`
			ReportedAt     *string `json:"reportedAt"`
			LastSyncAt     *string `json:"lastSyncAt"`
		} `json:"devices"`
	}
	decodeJSON(t, w, &devList)
	if len(devList.Devices) != 1 {
		t.Fatalf("devices = %+v", devList.Devices)
	}
	d0 := devList.Devices[0]
	if d0.Name != "书房电脑" || d0.Online || d0.CursorSeq != 42 || d0.PendingUploads != 3 ||
		d0.LastError != "LOOPBACK" || d0.Platform != "windows" || d0.AppVersion != "0.0.14" ||
		d0.ReportedAt == nil || d0.LastSyncAt == nil {
		t.Fatalf("device row = %+v", d0)
	}

	// 管理端 vault 列表带聚合状态
	w = a.do(http.MethodGet, "/admin/api/vaults", cookie, nil, false)
	if w.Code != http.StatusOK {
		t.Fatalf("list vaults = %d %s", w.Code, w.Body.String())
	}
	var vaultList struct {
		Vaults []struct {
			VaultID        string `json:"vaultId"`
			Name           string `json:"name"`
			OnlineDevices  int    `json:"onlineDevices"`
			PendingDevices int    `json:"pendingDevices"`
			CRDTEnabled    bool   `json:"crdtEnabled"`
			LatestSeq      int64  `json:"latestSeq"`
		} `json:"vaults"`
	}
	decodeJSON(t, w, &vaultList)
	if len(vaultList.Vaults) != 1 {
		t.Fatalf("vaults = %+v", vaultList.Vaults)
	}
	if v := vaultList.Vaults[0]; v.OnlineDevices != 0 || v.PendingDevices != 1 || v.LatestSeq != 0 || v.Name != "Aio" {
		t.Fatalf("vault summary = %+v", v)
	}

	// vault 状态详情
	w = a.do(http.MethodGet, "/admin/api/vaults/"+created.VaultID+"/status", cookie, nil, false)
	if w.Code != http.StatusOK {
		t.Fatalf("vault status = %d %s", w.Code, w.Body.String())
	}
	var st struct {
		Vault struct {
			VaultID     string `json:"vaultId"`
			Name        string `json:"name"`
			CrdtEnabled bool   `json:"crdtEnabled"`
		} `json:"vault"`
		Online struct {
			Count     int      `json:"count"`
			DeviceIDs []string `json:"deviceIds"`
		} `json:"online"`
		Stats struct {
			PendingDevices int   `json:"pendingDevices"`
			LatestSeq      int64 `json:"latestSeq"`
		} `json:"stats"`
		Devices []struct {
			DeviceID       string  `json:"deviceId"`
			Name           string  `json:"name"`
			Status         string  `json:"status"`
			Online         bool    `json:"online"`
			CursorSeq      int64   `json:"cursorSeq"`
			PendingUploads int     `json:"pendingUploads"`
			Lag            int64   `json:"lag"`
			LastError      string  `json:"lastError"`
			LastSyncAt     *string `json:"lastSyncAt"`
		} `json:"devices"`
	}
	decodeJSON(t, w, &st)
	if st.Vault.VaultID != created.VaultID || st.Vault.Name != "Aio" || st.Online.Count != 0 || st.Stats.PendingDevices != 1 {
		t.Fatalf("vault status = %+v", st)
	}
	if len(st.Devices) != 1 || st.Devices[0].DeviceID != redeemed.DeviceID || st.Devices[0].Name != "书房电脑" ||
		st.Devices[0].Status != "active" || st.Devices[0].CursorSeq != 42 || st.Devices[0].PendingUploads != 3 {
		t.Fatalf("status devices = %+v", st.Devices)
	}

	// 不存在的 vault → 404
	if w = a.do(http.MethodGet, "/admin/api/vaults/nope/status", cookie, nil, false); w.Code != http.StatusNotFound || errorCode(t, w) != "vault_not_found" {
		t.Fatalf("missing vault status = %d %s", w.Code, w.Body.String())
	}

	// 开启协同开关后，列表与详情的 crdtEnabled 必须一致（回归：ListVaults 漏查 crdt_enabled 会一直显示 false）
	w = a.doBearer(http.MethodPut, "/api/v1/vaults/"+created.VaultID+"/settings", redeemed.Token, map[string]any{"crdtEnabled": true})
	if w.Code != http.StatusOK {
		t.Fatalf("enable crdt = %d %s", w.Code, w.Body.String())
	}
	w = a.do(http.MethodGet, "/admin/api/vaults", cookie, nil, false)
	if w.Code != http.StatusOK {
		t.Fatalf("list vaults after crdt on = %d %s", w.Code, w.Body.String())
	}
	var vaultListAfter struct {
		Vaults []struct {
			VaultID     string `json:"vaultId"`
			CRDTEnabled bool   `json:"crdtEnabled"`
		} `json:"vaults"`
	}
	decodeJSON(t, w, &vaultListAfter)
	if len(vaultListAfter.Vaults) != 1 || !vaultListAfter.Vaults[0].CRDTEnabled {
		t.Fatalf("vault list crdtEnabled = %+v, want true", vaultListAfter.Vaults)
	}
	w = a.do(http.MethodGet, "/admin/api/vaults/"+created.VaultID+"/status", cookie, nil, false)
	var stAfter struct {
		Vault struct {
			CrdtEnabled bool `json:"crdtEnabled"`
		} `json:"vault"`
	}
	decodeJSON(t, w, &stAfter)
	if !stAfter.Vault.CrdtEnabled {
		t.Fatalf("vault status crdtEnabled = %+v, want true", stAfter.Vault)
	}
}
