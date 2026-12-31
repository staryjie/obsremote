package store

import (
	"errors"
	"testing"
)

func TestVaultCrdtEnabledToggle(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()
	if err := st.CreateVault("v1", "", 100); err != nil {
		t.Fatalf("create vault: %v", err)
	}
	v, err := st.GetVault("v1")
	if err != nil || v.CrdtEnabled {
		t.Fatalf("default GetVault = (%+v, %v), want crdt disabled", v, err)
	}
	if err := st.SetVaultCrdtEnabled("v1", true); err != nil {
		t.Fatalf("enable: %v", err)
	}
	v, err = st.GetVault("v1")
	if err != nil || !v.CrdtEnabled {
		t.Fatalf("after enable = (%+v, %v)", v, err)
	}
	if err := st.SetVaultCrdtEnabled("v1", false); err != nil {
		t.Fatalf("disable: %v", err)
	}
	v, err = st.GetVault("v1")
	if err != nil || v.CrdtEnabled {
		t.Fatalf("after disable = (%+v, %v)", v, err)
	}
	if err := st.SetVaultCrdtEnabled("missing", true); !errors.Is(err, ErrNotFound) {
		t.Fatalf("missing vault err = %v, want ErrNotFound", err)
	}
}
