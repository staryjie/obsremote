package store

import (
	"database/sql"
	"errors"
	"path/filepath"
	"strings"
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
	if err := st2.CreateVault("v1", "", 1); err != nil {
		t.Fatalf("create vault after reopen: %v", err)
	}
}

func TestVaultKeyWrittenOnce(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()
	if err := st.CreateVault("v", "", 100); err != nil {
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

func TestVaultNameNormalize(t *testing.T) {
	cases := []struct {
		raw  string
		want string
		bad  bool
	}{
		{"", "", false},
		{"   ", "", false},
		{"  Aio 笔记库 ", "Aio 笔记库", false},
		{strings.Repeat("库", 64), strings.Repeat("库", 64), false},
		{strings.Repeat("库", 65), "", true},
		{"bad\nname", "", true},
		{"bad\x7fname", "", true},
	}
	for _, c := range cases {
		got, err := NormalizeVaultName(c.raw)
		if c.bad {
			if !errors.Is(err, ErrInvalidVaultName) {
				t.Fatalf("NormalizeVaultName(%q) err = %v, want ErrInvalidVaultName", c.raw, err)
			}
			continue
		}
		if err != nil || got != c.want {
			t.Fatalf("NormalizeVaultName(%q) = (%q, %v), want (%q, nil)", c.raw, got, err, c.want)
		}
	}
}

func TestVaultNameCreateListRename(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()
	if err := st.CreateVault("v1", "Aio 笔记库", 100); err != nil {
		t.Fatalf("create vault: %v", err)
	}
	v, err := st.GetVault("v1")
	if err != nil || v.Name != "Aio 笔记库" {
		t.Fatalf("GetVault = (%+v, %v)", v, err)
	}
	items, err := st.ListVaults(200)
	if err != nil || len(items) != 1 || items[0].Vault.Name != "Aio 笔记库" {
		t.Fatalf("ListVaults = (%+v, %v)", items, err)
	}
	if err := st.RenameVault("v1", "改名后"); err != nil {
		t.Fatalf("rename: %v", err)
	}
	v, err = st.GetVault("v1")
	if err != nil || v.Name != "改名后" {
		t.Fatalf("GetVault after rename = (%+v, %v)", v, err)
	}
	if err := st.RenameVault("v1", ""); err != nil {
		t.Fatalf("clear name: %v", err)
	}
	v, err = st.GetVault("v1")
	if err != nil || v.Name != "" {
		t.Fatalf("GetVault after clear = (%+v, %v)", v, err)
	}
	if err := st.RenameVault("missing", "x"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("rename missing err = %v, want ErrNotFound", err)
	}
}

func TestPairingCodeLifecycle(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()
	now := int64(1_000_000)
	hash := []byte("code-hash-1")
	if err := st.CreatePairingCode(hash, "CODE-1", "v1", now, now+60_000); err != nil {
		t.Fatalf("create code: %v", err)
	}
	// 未消费前应能看到明文，供管理页再次查看。
	codes, err := st.ListPairingCodes("v1")
	if err != nil || len(codes) != 1 || codes[0].Code != "CODE-1" {
		t.Fatalf("list active code = (%+v, %v)", codes, err)
	}
	if err := st.CreatePairingCode(hash, "CODE-1", "v1", now, now+60_000); !errors.Is(err, ErrCodeTaken) {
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
	if err := st.CreatePairingCode(expired, "CODE-2", "v1", now, now-1); err != nil {
		t.Fatalf("create expired: %v", err)
	}
	if _, err := st.ConsumePairingCode(expired, now); !errors.Is(err, ErrInvalidCode) {
		t.Fatalf("expired err = %v, want ErrInvalidCode", err)
	}
	if _, err := st.ConsumePairingCode([]byte("unknown"), now); !errors.Is(err, ErrInvalidCode) {
		t.Fatalf("unknown err = %v, want ErrInvalidCode", err)
	}
	// 消费后明文应立即清空。
	codes, err = st.ListPairingCodes("v1")
	if err != nil || len(codes) != 2 || codes[0].Code != "" {
		t.Fatalf("list after consume = (%+v, %v)", codes, err)
	}
}

func TestGCClearsUsedAndExpiredPairingCodePlaintext(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()
	now := int64(1_000_000)
	for _, c := range []struct {
		hash    string
		code    string
		expires int64
	}{
		{"h-used", "USED-CODE", now + 60_000},
		{"h-expired", "EXPIRED-CODE", now - 1},
		{"h-active", "ACTIVE-CODE", now + 60_000},
	} {
		if err := st.CreatePairingCode([]byte(c.hash), c.code, "v1", now, c.expires); err != nil {
			t.Fatalf("create %s: %v", c.hash, err)
		}
	}
	if _, err := st.ConsumePairingCode([]byte("h-used"), now); err != nil {
		t.Fatalf("consume: %v", err)
	}
	if _, _, err := st.GC(now, RetentionPolicy{}, EventsPolicy{}); err != nil {
		t.Fatalf("gc: %v", err)
	}
	codes, err := st.ListPairingCodes("v1")
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	for _, c := range codes {
		switch string(c.CodeHash) {
		case "h-used", "h-expired":
			if c.Code != "" {
				t.Fatalf("%s plaintext not cleared: %q", c.CodeHash, c.Code)
			}
		case "h-active":
			if c.Code != "ACTIVE-CODE" {
				t.Fatalf("active plaintext = %q", c.Code)
			}
		}
	}
}

func TestDeviceLifecycle(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()
	if err := st.CreateDevice("d1", "v1", []byte("th1"), 1000, sql.NullInt64{}); err != nil {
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

func TestDeviceTokenExpiry(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()
	if err := st.CreateDevice("d1", "v1", []byte("th1"), 1000, sql.NullInt64{Int64: 5000, Valid: true}); err != nil {
		t.Fatalf("create device: %v", err)
	}
	d, err := st.FindDeviceByTokenHash([]byte("th1"))
	if err != nil || !d.ExpiresAt.Valid || d.ExpiresAt.Int64 != 5000 {
		t.Fatalf("find = (%+v, %v)", d, err)
	}
	n, err := st.SetDeviceExpiry("d1", sql.NullInt64{Int64: 9000, Valid: true})
	if err != nil || n != 1 {
		t.Fatalf("set expiry = (%d, %v)", n, err)
	}
	devices, err := st.ListDevices("v1")
	if err != nil || len(devices) != 1 {
		t.Fatalf("list devices = (%+v, %v)", devices, err)
	}
	if dev := devices[0]; !dev.ExpiresAt.Valid || dev.ExpiresAt.Int64 != 9000 {
		t.Fatalf("list device expiry = %+v", dev.ExpiresAt)
	}
	// 吊销后不可再修改到期时间；NULL 表示永不过期。
	if _, err := st.RevokeDevice("d1", 2000); err != nil {
		t.Fatalf("revoke: %v", err)
	}
	if n, err := st.SetDeviceExpiry("d1", sql.NullInt64{}); err != nil || n != 0 {
		t.Fatalf("set expiry on revoked = (%d, %v)", n, err)
	}
	if err := st.CreateDevice("d2", "v1", []byte("th2"), 1000, sql.NullInt64{}); err != nil {
		t.Fatalf("create device d2: %v", err)
	}
	d2, err := st.FindDeviceByTokenHash([]byte("th2"))
	if err != nil || d2.ExpiresAt.Valid {
		t.Fatalf("device without expiry = (%+v, %v)", d2, err)
	}
}

func TestDeviceDisableEnableDeleteAndPrune(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()
	now := int64(10_000)
	if err := st.CreateVault("v1", "", now); err != nil {
		t.Fatalf("create v1: %v", err)
	}
	if err := st.CreateVault("v2", "", now); err != nil {
		t.Fatalf("create v2: %v", err)
	}
	if err := st.CreateDevice("d1", "v1", []byte("th1"), now, sql.NullInt64{}); err != nil {
		t.Fatalf("create d1: %v", err)
	}
	if err := st.CreateDevice("d2", "v1", []byte("th2"), now, sql.NullInt64{Int64: now - 1, Valid: true}); err != nil {
		t.Fatalf("create d2: %v", err)
	}
	if err := st.CreateDevice("d3", "v2", []byte("th3"), now, sql.NullInt64{}); err != nil {
		t.Fatalf("create d3: %v", err)
	}
	if err := st.CreateDevice("d4", "v2", []byte("th4"), now, sql.NullInt64{}); err != nil {
		t.Fatalf("create d4: %v", err)
	}
	if _, err := st.RevokeDevice("d3", now); err != nil {
		t.Fatalf("revoke d3: %v", err)
	}

	// 禁用：可逆，禁用后不再计入 active。
	if n, err := st.DisableDevice("d1", now); err != nil || n != 1 {
		t.Fatalf("disable d1 = (%d, %v)", n, err)
	}
	if n, err := st.DisableDevice("d1", now); err != nil || n != 0 {
		t.Fatalf("disable d1 again = (%d, %v)", n, err)
	}
	d1, err := st.FindDeviceByTokenHash([]byte("th1"))
	if err != nil || !d1.DisabledAt.Valid || d1.DisabledAt.Int64 != now {
		t.Fatalf("d1 after disable = (%+v, %v)", d1, err)
	}
	sums, err := st.ListVaults(now)
	if err != nil || len(sums) != 2 {
		t.Fatalf("list vaults = (%+v, %v)", sums, err)
	}
	byID := map[string]VaultSummary{}
	for _, s := range sums {
		byID[s.Vault.VaultID] = s
	}
	if byID["v1"].ActiveDevices != 1 || byID["v1"].Devices != 2 || byID["v2"].ActiveDevices != 1 || byID["v2"].Devices != 2 {
		t.Fatalf("vault summary = %+v", byID)
	}
	if n, err := st.EnableDevice("d1"); err != nil || n != 1 {
		t.Fatalf("enable d1 = (%d, %v)", n, err)
	}
	if n, err := st.EnableDevice("d1"); err != nil || n != 0 {
		t.Fatalf("enable d1 again = (%d, %v)", n, err)
	}
	d1, _ = st.GetDevice("d1")
	if d1 == nil || d1.DisabledAt.Valid {
		t.Fatalf("d1 after enable = %+v", d1)
	}

	// 清理已吊销（d3）与已过期（d2），不影响活跃设备。
	deleted, err := st.DeleteInvalidDevices(now, 30)
	if err != nil || len(deleted) != 2 {
		t.Fatalf("prune = (%+v, %v)", deleted, err)
	}
	for _, d := range deleted {
		if d.DeviceID != "d2" && d.DeviceID != "d3" {
			t.Fatalf("unexpected pruned device %q", d.DeviceID)
		}
	}
	if _, err := st.GetDevice("d2"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("d2 still exists: %v", err)
	}
	// ttlDays=0 时只清理吊销设备，不按过期判断。
	if err := st.CreateDevice("d5", "v1", []byte("th5"), now, sql.NullInt64{Int64: now - 1, Valid: true}); err != nil {
		t.Fatalf("create d5: %v", err)
	}
	deleted, err = st.DeleteInvalidDevices(now, 0)
	if err != nil || len(deleted) != 0 {
		t.Fatalf("prune with ttl 0 = (%+v, %v)", deleted, err)
	}

	// 删除设备会一并删除其同步状态行。
	if err := st.SaveDeviceStatus("v1", "d1", DeviceReport{CursorSeq: 5, PendingUploads: 1}, now); err != nil {
		t.Fatalf("save device status: %v", err)
	}
	if n, err := st.DeleteDevice("d1"); err != nil || n != 1 {
		t.Fatalf("delete d1 = (%d, %v)", n, err)
	}
	if n, err := st.DeleteDevice("d1"); err != nil || n != 0 {
		t.Fatalf("delete d1 again = (%d, %v)", n, err)
	}
	statuses, err := st.ListDeviceStatuses("v1")
	if err != nil || len(statuses) != 0 {
		t.Fatalf("device status rows after delete = (%+v, %v)", statuses, err)
	}
}

func TestListVaultsAndAdminLists(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()
	now := int64(10_000)
	if err := st.CreateVault("v1", "", 100); err != nil {
		t.Fatalf("create v1: %v", err)
	}
	if err := st.CreateVault("v2", "", 200); err != nil {
		t.Fatalf("create v2: %v", err)
	}
	if err := st.SetVaultKey("v1", "argon2id13", 3, 262144, make([]byte, 16), make([]byte, 66), 1, 1); err != nil {
		t.Fatalf("set key: %v", err)
	}
	if err := st.CreatePairingCode([]byte("h-active"), "ACTIVE-CODE", "v1", now, now+60_000); err != nil {
		t.Fatalf("create active: %v", err)
	}
	if err := st.CreatePairingCode([]byte("h-used"), "USED-CODE", "v1", now, now+60_000); err != nil {
		t.Fatalf("create used: %v", err)
	}
	if _, err := st.ConsumePairingCode([]byte("h-used"), now+1); err != nil {
		t.Fatalf("consume used: %v", err)
	}
	if err := st.CreatePairingCode([]byte("h-expired"), "EXPIRED-CODE", "v1", now-1000, now-1); err != nil {
		t.Fatalf("create expired: %v", err)
	}
	if err := st.CreateDevice("d1", "v1", []byte("th1"), now, sql.NullInt64{}); err != nil {
		t.Fatalf("create d1: %v", err)
	}
	if err := st.CreateDevice("d2", "v1", []byte("th2"), now, sql.NullInt64{}); err != nil {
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
	if err := st.CreateVault("v1", "", 100); err != nil {
		t.Fatalf("create vault: %v", err)
	}
	if err := st.CreatePairingCode([]byte("h1"), "C1", "v1", 1, 2); err != nil {
		t.Fatalf("create code: %v", err)
	}
	if err := st.CreateDevice("d1", "v1", []byte("t1"), 1, sql.NullInt64{}); err != nil {
		t.Fatalf("create device: %v", err)
	}
	// 另建一个 vault，确认删除只影响目标 vault。
	if err := st.CreateVault("v2", "", 200); err != nil {
		t.Fatalf("create v2: %v", err)
	}
	if err := st.CreateDevice("d2", "v2", []byte("t2"), 1, sql.NullInt64{}); err != nil {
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

// ---------- GC ----------

const gcDay = int64(24 * 3600 * 1000)

func seedGCRevision(t *testing.T, st *Store, revID, vaultID, fileID string, seq int, createdAt int64) {
	t.Helper()
	if _, err := st.db.Exec(`INSERT INTO revisions(rev_id, vault_id, file_id, device_id, created_at, seq, blob_id, manifest_blob_id, ciphertext_bytes)
		VALUES (?,?,?,?,?,?,?,?,1)`, revID, vaultID, fileID, "dev-1", createdAt, seq, "blob-"+revID, "man-"+revID); err != nil {
		t.Fatalf("seed revision %s: %v", revID, err)
	}
}

func seedGCParent(t *testing.T, st *Store, revID, parentID string) {
	t.Helper()
	if _, err := st.db.Exec(`INSERT INTO revision_parents(rev_id, parent_rev_id) VALUES (?, ?)`, revID, parentID); err != nil {
		t.Fatalf("seed parent %s->%s: %v", revID, parentID, err)
	}
}

func seedGCBlob(t *testing.T, st *Store, blobID, vaultID string, refcount int) {
	t.Helper()
	if _, err := st.db.Exec(`INSERT INTO blobs(blob_id, vault_id, size, created_at, refcount) VALUES (?,?,10,1,?)`,
		blobID, vaultID, refcount); err != nil {
		t.Fatalf("seed blob %s: %v", blobID, err)
	}
}

func seedGCEvent(t *testing.T, st *Store, vaultID, kind string, createdAt int64) {
	t.Helper()
	if _, err := st.db.Exec(`INSERT INTO events(vault_id, kind, created_at) VALUES (?,?,?)`,
		vaultID, kind, createdAt); err != nil {
		t.Fatalf("seed event: %v", err)
	}
}

func TestGCPrunesExpiredRevisionsAndOrphanBlobs(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()
	now := int64(1_000_000_000_000)

	seedGCRevision(t, st, "r1", "v1", "f1", 1, now-40*gcDay) // 过期非 head → 删
	seedGCRevision(t, st, "r2", "v1", "f1", 2, now-20*gcDay)
	seedGCRevision(t, st, "r3", "v1", "f1", 3, now-3600*1000) // head → 留
	seedGCParent(t, st, "r2", "r1")
	seedGCParent(t, st, "r3", "r2")

	seedGCBlob(t, st, "blob-r1", "v1", 1) // 引用随 r1 消失 → 0 引用，删
	seedGCBlob(t, st, "blob-r2", "v1", 1)
	seedGCBlob(t, st, "blob-r3", "v1", 1)
	seedGCBlob(t, st, "blob-orphan", "v1", 0) // 已无引用 → 删

	seedGCEvent(t, st, "v1", "old", now-10*gcDay)
	seedGCEvent(t, st, "v1", "recent-1", now-2*gcDay)
	seedGCEvent(t, st, "v1", "recent-2", now-3600*1000)

	counts, deleted, err := st.GC(now,
		RetentionPolicy{WindowDays: 30, MaxRevisionsPerFile: 50},
		EventsPolicy{RetentionDays: 7, MaxEventsPerVault: 100})
	if err != nil {
		t.Fatalf("gc: %v", err)
	}
	want := GCCounts{Revisions: 1, RevisionParents: 1, Blobs: 2, Events: 1}
	if counts != want {
		t.Fatalf("counts = %+v, want %+v", counts, want)
	}
	if len(deleted) != 2 {
		t.Fatalf("deleted blobs = %+v, want 2", deleted)
	}
	gotDeleted := map[string]bool{}
	for _, b := range deleted {
		if b.VaultID != "v1" {
			t.Fatalf("deleted blob vault = %q", b.VaultID)
		}
		gotDeleted[b.BlobID] = true
	}
	if !gotDeleted["blob-r1"] || !gotDeleted["blob-orphan"] {
		t.Fatalf("deleted blobs = %+v, want blob-r1 + blob-orphan", gotDeleted)
	}

	var revs int
	if err := st.db.QueryRow(`SELECT COUNT(*) FROM revisions WHERE rev_id IN ('r2','r3')`).Scan(&revs); err != nil || revs != 2 {
		t.Fatalf("remaining revs = (%d, %v)", revs, err)
	}
	if err := st.db.QueryRow(`SELECT COUNT(*) FROM revisions WHERE rev_id = 'r1'`).Scan(&revs); err != nil || revs != 0 {
		t.Fatalf("r1 should be gone: (%d, %v)", revs, err)
	}
	var parents int
	if err := st.db.QueryRow(`SELECT COUNT(*) FROM revision_parents`).Scan(&parents); err != nil || parents != 1 {
		t.Fatalf("remaining parents = (%d, %v)", parents, err)
	}
	var blobs int
	if err := st.db.QueryRow(`SELECT COUNT(*) FROM blobs`).Scan(&blobs); err != nil || blobs != 2 {
		t.Fatalf("remaining blobs = (%d, %v)", blobs, err)
	}
	var refcount int
	if err := st.db.QueryRow(`SELECT refcount FROM blobs WHERE blob_id = 'blob-r2'`).Scan(&refcount); err != nil || refcount != 1 {
		t.Fatalf("blob-r2 refcount = (%d, %v)", refcount, err)
	}
	var events int
	if err := st.db.QueryRow(`SELECT COUNT(*) FROM events`).Scan(&events); err != nil || events != 2 {
		t.Fatalf("remaining events = (%d, %v)", events, err)
	}
}

func TestGCRetainsHeadsAndCapsHistory(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()
	now := int64(1_000_000_000_000)

	// f1：链 r1..r5 全在窗口内，max=2 → 留 r5(head)+r4+r3，删 r1、r2
	for i, id := range []string{"r1", "r2", "r3", "r4", "r5"} {
		seedGCRevision(t, st, id, "v1", "f1", i+1, now-2*gcDay)
	}
	seedGCParent(t, st, "r2", "r1")
	seedGCParent(t, st, "r3", "r2")
	seedGCParent(t, st, "r4", "r3")
	seedGCParent(t, st, "r5", "r4")

	// f2：两个 head（h1 很老、h2 新），都要保留
	seedGCRevision(t, st, "h1", "v1", "f2", 1, now-50*gcDay)
	seedGCRevision(t, st, "h2", "v1", "f2", 2, now-3600*1000)

	seedGCEvent(t, st, "v1", "e1", now-100*gcDay)

	counts, _, err := st.GC(now,
		RetentionPolicy{WindowDays: 30, MaxRevisionsPerFile: 2},
		EventsPolicy{RetentionDays: 0, MaxEventsPerVault: 0})
	if err != nil {
		t.Fatalf("gc: %v", err)
	}
	if counts.Revisions != 2 || counts.RevisionParents != 2 {
		t.Fatalf("counts = %+v", counts)
	}
	if counts.Events != 0 {
		t.Fatalf("events should be untouched with 0 policy, got %+v", counts)
	}
	for _, want := range []string{"r3", "r4", "r5", "h1", "h2"} {
		var n int
		if err := st.db.QueryRow(`SELECT COUNT(*) FROM revisions WHERE rev_id = ?`, want).Scan(&n); err != nil || n != 1 {
			t.Fatalf("revision %s should remain: (%d, %v)", want, n, err)
		}
	}
	for _, gone := range []string{"r1", "r2"} {
		var n int
		if err := st.db.QueryRow(`SELECT COUNT(*) FROM revisions WHERE rev_id = ?`, gone).Scan(&n); err != nil || n != 0 {
			t.Fatalf("revision %s should be deleted: (%d, %v)", gone, n, err)
		}
	}
	var events int
	if err := st.db.QueryRow(`SELECT COUNT(*) FROM events`).Scan(&events); err != nil || events != 1 {
		t.Fatalf("events = (%d, %v)", events, err)
	}
}

func TestGCEventsCapAndUnlimitedPolicy(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()
	now := int64(1_000_000_000_000)

	for i := 0; i < 5; i++ {
		seedGCEvent(t, st, "v1", "e", now-int64(i)*1000)
		seedGCEvent(t, st, "v2", "e", now-int64(i)*1000)
	}
	seedGCRevision(t, st, "r1", "v1", "f1", 1, now-100*gcDay)
	seedGCRevision(t, st, "r2", "v1", "f1", 2, now-3600*1000)
	seedGCParent(t, st, "r2", "r1")

	// 不设限：什么都不删
	counts, _, err := st.GC(now,
		RetentionPolicy{WindowDays: -1, MaxRevisionsPerFile: -1},
		EventsPolicy{RetentionDays: -1, MaxEventsPerVault: -1})
	if err != nil {
		t.Fatalf("gc unlimited: %v", err)
	}
	if (counts != GCCounts{}) {
		t.Fatalf("unlimited gc counts = %+v", counts)
	}
	var events int
	if err := st.db.QueryRow(`SELECT COUNT(*) FROM events`).Scan(&events); err != nil || events != 10 {
		t.Fatalf("events after unlimited = (%d, %v)", events, err)
	}

	// 每个 vault 事件上限 3 → 各删 2 条（共 4）
	counts, _, err = st.GC(now,
		RetentionPolicy{WindowDays: -1, MaxRevisionsPerFile: -1},
		EventsPolicy{RetentionDays: -1, MaxEventsPerVault: 3})
	if err != nil {
		t.Fatalf("gc cap: %v", err)
	}
	if counts.Events != 4 {
		t.Fatalf("capped events = %+v", counts)
	}
	for _, v := range []string{"v1", "v2"} {
		var n int
		if err := st.db.QueryRow(`SELECT COUNT(*) FROM events WHERE vault_id = ?`, v).Scan(&n); err != nil || n != 3 {
			t.Fatalf("%s events = (%d, %v)", v, n, err)
		}
	}
}
