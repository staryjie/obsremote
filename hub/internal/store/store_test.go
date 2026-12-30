package store

import (
	"errors"
	"path/filepath"
	"testing"
)

func openTemp(t *testing.T) (*Store, string) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "db", "obsremote.sqlite")
	st, err := Open(path)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	return st, path
}

func TestOpenIsIdempotent(t *testing.T) {
	st, path := openTemp(t)
	if err := st.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}
	st2, err := Open(path)
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	defer func() { _ = st2.Close() }()
	if err := st2.CreateVault("v1", 1); err != nil {
		t.Fatalf("create vault after reopen: %v", err)
	}
}

func TestVaultKeyWrittenOnce(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()
	if err := st.CreateVault("v", 100); err != nil {
		t.Fatalf("create vault: %v", err)
	}
	salt := make([]byte, 16)
	wrapped := make([]byte, 66)
	if err := st.SetVaultKey("v", "argon2id13", 3, 262144, salt, wrapped, 1, 1); err != nil {
		t.Fatalf("set key: %v", err)
	}
	v, err := st.GetVault("v")
	if err != nil {
		t.Fatalf("get vault: %v", err)
	}
	if !v.HasKey() || v.KdfAlg.String != "argon2id13" || v.KdfOps.Int64 != 3 || v.KdfMemKib.Int64 != 262144 {
		t.Fatalf("vault key fields = %+v", v)
	}
	if err := st.SetVaultKey("v", "argon2id13", 3, 262144, salt, wrapped, 1, 2); !errors.Is(err, ErrKeyExists) {
		t.Fatalf("second set err = %v, want ErrKeyExists", err)
	}
	if err := st.SetVaultKey("missing", "argon2id13", 3, 262144, salt, wrapped, 1, 1); !errors.Is(err, ErrNotFound) {
		t.Fatalf("missing vault err = %v, want ErrNotFound", err)
	}
}

func TestPairingCodeLifecycle(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()
	now := int64(1_000_000)
	hash := []byte("code-hash-1")
	if err := st.CreatePairingCode(hash, "v1", now, now+60_000); err != nil {
		t.Fatalf("create code: %v", err)
	}
	if err := st.CreatePairingCode(hash, "v1", now, now+60_000); !errors.Is(err, ErrCodeTaken) {
		t.Fatalf("duplicate code err = %v, want ErrCodeTaken", err)
	}
	vaultID, err := st.ConsumePairingCode(hash, now+1)
	if err != nil || vaultID != "v1" {
		t.Fatalf("consume = (%q, %v)", vaultID, err)
	}
	if _, err := st.ConsumePairingCode(hash, now+2); !errors.Is(err, ErrInvalidCode) {
		t.Fatalf("reuse err = %v, want ErrInvalidCode", err)
	}
	expired := []byte("code-hash-2")
	if err := st.CreatePairingCode(expired, "v1", now, now-1); err != nil {
		t.Fatalf("create expired: %v", err)
	}
	if _, err := st.ConsumePairingCode(expired, now); !errors.Is(err, ErrInvalidCode) {
		t.Fatalf("expired err = %v, want ErrInvalidCode", err)
	}
	if _, err := st.ConsumePairingCode([]byte("unknown"), now); !errors.Is(err, ErrInvalidCode) {
		t.Fatalf("unknown err = %v, want ErrInvalidCode", err)
	}
}

func TestDeviceLifecycle(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()
	if err := st.CreateDevice("d1", "v1", []byte("th1"), 1000); err != nil {
		t.Fatalf("create device: %v", err)
	}
	d, err := st.FindDeviceByTokenHash([]byte("th1"))
	if err != nil || d.DeviceID != "d1" || d.VaultID != "v1" || d.RevokedAt.Valid {
		t.Fatalf("find = (%+v, %v)", d, err)
	}
	if err := st.TouchDevice("d1", 2000); err != nil {
		t.Fatalf("touch: %v", err)
	}
	d, _ = st.FindDeviceByTokenHash([]byte("th1"))
	if !d.LastSeenAt.Valid || d.LastSeenAt.Int64 != 2000 {
		t.Fatalf("last seen = %+v", d.LastSeenAt)
	}
	n, err := st.RevokeDevice("d1", 3000)
	if err != nil || n != 1 {
		t.Fatalf("revoke = (%d, %v)", n, err)
	}
	d, _ = st.FindDeviceByTokenHash([]byte("th1"))
	if !d.RevokedAt.Valid || d.RevokedAt.Int64 != 3000 {
		t.Fatalf("revoked at = %+v", d.RevokedAt)
	}
	n, err = st.RevokeDevice("d1", 4000)
	if err != nil || n != 0 {
		t.Fatalf("second revoke = (%d, %v)", n, err)
	}
	if _, err := st.FindDeviceByTokenHash([]byte("nope")); !errors.Is(err, ErrNotFound) {
		t.Fatalf("unknown token err = %v", err)
	}
}
