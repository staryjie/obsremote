package httpapi

import (
	"encoding/json"
	"net/http"
	"testing"
)

func TestVaultSettingsDefaultAndUpdate(t *testing.T) {
	e := newTestEnv(t, nil)
	code := e.seedVault(t, "v1")
	token, _, _ := e.redeem(t, code)

	w := e.doJSON(http.MethodGet, "/api/v1/vaults/v1/settings", token, nil)
	if w.Code != http.StatusOK {
		t.Fatalf("get default settings = %d %s", w.Code, w.Body.String())
	}
	var got map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if got["crdtEnabled"] != false {
		t.Fatalf("default crdtEnabled = %v, want false", got["crdtEnabled"])
	}

	w = e.doJSON(http.MethodPut, "/api/v1/vaults/v1/settings", token, map[string]any{"crdtEnabled": true})
	if w.Code != http.StatusOK {
		t.Fatalf("put settings = %d %s", w.Code, w.Body.String())
	}
	w = e.doJSON(http.MethodGet, "/api/v1/vaults/v1/settings", token, nil)
	if w.Code != http.StatusOK {
		t.Fatalf("get settings after put = %d %s", w.Code, w.Body.String())
	}
	got = nil
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if got["crdtEnabled"] != true {
		t.Fatalf("crdtEnabled after put = %v, want true", got["crdtEnabled"])
	}

	v, err := e.store.GetVault("v1")
	if err != nil || !v.CrdtEnabled {
		t.Fatalf("store vault = (%+v, %v), want CrdtEnabled=true", v, err)
	}
}

func TestVaultSettingsValidationAndAuth(t *testing.T) {
	e := newTestEnv(t, nil)
	code := e.seedVault(t, "v1")
	token, _, _ := e.redeem(t, code)

	if w := e.doJSON(http.MethodGet, "/api/v1/vaults/v1/settings", "", nil); w.Code != http.StatusUnauthorized {
		t.Fatalf("no token = %d", w.Code)
	}
	if w := e.doJSON(http.MethodGet, "/api/v1/vaults/other/settings", token, nil); w.Code != http.StatusForbidden || errorCode(t, w) != "forbidden" {
		t.Fatalf("cross vault = %d %s", w.Code, w.Body.String())
	}
	if w := e.doJSON(http.MethodPut, "/api/v1/vaults/v1/settings", token, map[string]any{}); w.Code != http.StatusBadRequest || errorCode(t, w) != "invalid_request" {
		t.Fatalf("missing field = %d %s", w.Code, w.Body.String())
	}
	if w := e.doJSON(http.MethodPut, "/api/v1/vaults/v1/settings", token, map[string]any{"crdtEnabled": "yes"}); w.Code != http.StatusBadRequest || errorCode(t, w) != "invalid_request" {
		t.Fatalf("bad type = %d %s", w.Code, w.Body.String())
	}
}
