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

func TestListVaultsAndAdminLists(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()
	now := int64(10_000)
	if err := st.CreateVault("v1", 100); err != nil {
		t.Fatalf("create v1: %v", err)
	}
	if err := st.CreateVault("v2", 200); err != nil {
		t.Fatalf("create v2: %v", err)
	}
	if err := st.SetVaultKey("v1", "argon2id13", 3, 262144, make([]byte, 16), make([]byte, 66), 1, 1); err != nil {
		t.Fatalf("set key: %v", err)
	}
	if err := st.CreatePairingCode([]byte("h-active"), "v1", now, now+60_000); err != nil {
		t.Fatalf("create active: %v", err)
	}
	if err := st.CreatePairingCode([]byte("h-used"), "v1", now, now+60_000); err != nil {
		t.Fatalf("create used: %v", err)
	}
	if _, err := st.ConsumePairingCode([]byte("h-used"), now+1); err != nil {
		t.Fatalf("consume used: %v", err)
	}
	if err := st.CreatePairingCode([]byte("h-expired"), "v1", now-1000, now-1); err != nil {
		t.Fatalf("create expired: %v", err)
	}
	if err := st.CreateDevice("d1", "v1", []byte("th1"), now); err != nil {
		t.Fatalf("create d1: %v", err)
	}
	if err := st.CreateDevice("d2", "v1", []byte("th2"), now); err != nil {
		t.Fatalf("create d2: %v", err)
	}
	if _, err := st.RevokeDevice("d2", now+2); err != nil {
		t.Fatalf("revoke d2: %v", err)
	}

	vaults, err := st.ListVaults(now)
	if err != nil {
		t.Fatalf("list vaults: %v", err)
	}
	if len(vaults) != 2 || vaults[0].Vault.VaultID != "v1" || vaults[1].Vault.VaultID != "v2" {
		t.Fatalf("vault order = %+v", vaults)
	}
	v1 := vaults[0]
	if !v1.Vault.HasKey() || v1.Devices != 2 || v1.ActiveDevices != 1 || v1.PendingPairings != 1 {
		t.Fatalf("v1 summary = %+v", v1)
	}
	v2 := vaults[1]
	if v2.Vault.HasKey() || v2.Devices != 0 || v2.ActiveDevices != 0 || v2.PendingPairings != 0 {
		t.Fatalf("v2 summary = %+v", v2)
	}

	codes, err := st.ListPairingCodes("v1")
	if err != nil {
		t.Fatalf("list codes: %v", err)
	}
	if len(codes) != 3 {
		t.Fatalf("codes len = %d", len(codes))
	}
	used := 0
	active := 0
	for _, c := range codes {
		if c.VaultID != "v1" {
			t.Fatalf("code vault = %q", c.VaultID)
		}
		if c.UsedAt.Valid {
			used++
		} else if c.ExpiresAt > now {
			active++
		}
	}
	if used != 1 || active != 1 {
		t.Fatalf("used=%d active=%d", used, active)
	}
	if all, err := st.ListPairingCodes(""); err != nil || len(all) != 3 {
		t.Fatalf("list all codes = (%d, %v)", len(all), err)
	}
	if none, err := st.ListPairingCodes("nope"); err != nil || len(none) != 0 {
		t.Fatalf("list nope codes = (%d, %v)", len(none), err)
	}

	devices, err := st.ListDevices("v1")
	if err != nil {
		t.Fatalf("list devices: %v", err)
	}
	if len(devices) != 2 || devices[0].DeviceID != "d1" || devices[1].DeviceID != "d2" || !devices[1].RevokedAt.Valid {
		t.Fatalf("devices = %+v", devices)
	}
	if all, err := st.ListDevices(""); err != nil || len(all) != 2 {
		t.Fatalf("list all devices = (%d, %v)", len(all), err)
	}
}

func TestDeleteVaultCascades(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()
	if err := st.CreateVault("v1", 100); err != nil {
		t.Fatalf("create vault: %v", err)
	}
	if err := st.CreatePairingCode([]byte("h1"), "v1", 1, 2); err != nil {
		t.Fatalf("create code: %v", err)
	}
	if err := st.CreateDevice("d1", "v1", []byte("t1"), 1); err != nil {
		t.Fatalf("create device: %v", err)
	}
	// 另建一个 vault，确认删除只影响目标 vault。
	if err := st.CreateVault("v2", 200); err != nil {
		t.Fatalf("create v2: %v", err)
	}
	if err := st.CreateDevice("d2", "v2", []byte("t2"), 1); err != nil {
		t.Fatalf("create d2: %v", err)
	}
	seed := []string{
		`INSERT INTO files(file_id, vault_id, created_at) VALUES ('f1','v1',1)`,
		`INSERT INTO files(file_id, vault_id, created_at) VALUES ('f2','v2',1)`,
		`INSERT INTO revisions(rev_id, vault_id, file_id, device_id, created_at, seq, blob_id, manifest_blob_id, ciphertext_bytes)
		 VALUES ('r1','v1','f1','d1',1,1,'b1','m1',10)`,
		`INSERT INTO revision_parents(rev_id, parent_rev_id) VALUES ('r1','r0')`,
		`INSERT INTO blobs(blob_id, vault_id, size, created_at, refcount) VALUES ('b1','v1',10,1,1)`,
		`INSERT INTO events(vault_id, kind, file_id, rev_id, device_id, created_at) VALUES ('v1','revision','f1','r1','d1',1)`,
	}
	for _, q := range seed {
		if _, err := st.db.Exec(q); err != nil {
			t.Fatalf("seed %q: %v", q, err)
		}
	}
	counts, err := st.DeleteVault("v1")
	if err != nil {
		t.Fatalf("delete vault: %v", err)
	}
	want := DeleteCounts{Devices: 1, PairingCodes: 1, Files: 1, Revisions: 1, RevisionParents: 1, Blobs: 1, Events: 1}
	if counts != want {
		t.Fatalf("counts = %+v, want %+v", counts, want)
	}
	if _, err := st.GetVault("v1"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("v1 still exists: %v", err)
	}
	if _, err := st.DeleteVault("v1"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("second delete err = %v", err)
	}
	// v2 的数据必须保留。
	if _, err := st.GetVault("v2"); err != nil {
		t.Fatalf("v2 lost: %v", err)
	}
	if devices, _ := st.ListDevices("v2"); len(devices) != 1 {
		t.Fatalf("v2 devices = %+v", devices)
	}
	if codes, _ := st.ListPairingCodes(""); len(codes) != 0 {
		t.Fatalf("codes left = %+v", codes)
	}
	var filesLeft int
	if err := st.db.QueryRow(`SELECT COUNT(*) FROM files WHERE vault_id = 'v2'`).Scan(&filesLeft); err != nil || filesLeft != 1 {
		t.Fatalf("v2 files = (%d, %v)", filesLeft, err)
	}
}
