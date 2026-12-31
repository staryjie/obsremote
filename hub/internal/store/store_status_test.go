package store

import (
	"database/sql"
	"errors"
	"strings"
	"testing"
)

func TestNormalizeDeviceName(t *testing.T) {
	if got, err := NormalizeDeviceName("  my-laptop  "); err != nil || got != "my-laptop" {
		t.Fatalf("normalize = (%q, %v)", got, err)
	}
	if _, err := NormalizeDeviceName(strings.Repeat("a", deviceNameMaxRunes+1)); !errors.Is(err, ErrInvalidDeviceName) {
		t.Fatalf("too long err = %v", err)
	}
	if _, err := NormalizeDeviceName("bad\x00name"); !errors.Is(err, ErrInvalidDeviceName) {
		t.Fatalf("control char err = %v", err)
	}
}

func TestSaveDeviceStatusAndStats(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()
	if err := st.CreateVault("v1", "Aio", 100); err != nil {
		t.Fatalf("create vault: %v", err)
	}
	if err := st.CreateDevice("d1", "v1", []byte("hash-1"), 110, sql.NullInt64{}); err != nil {
		t.Fatalf("create device: %v", err)
	}
	report := DeviceReport{
		Name:           " 书房电脑 ",
		CursorSeq:      42,
		PendingUploads: 3,
		LastSyncAt:     sql.NullInt64{Int64: 1500, Valid: true},
		LastError:      "LOOPBACK",
		Platform:       "windows",
		AppVersion:     "0.0.14",
	}
	if err := st.SaveDeviceStatus("v1", "d1", report, 2000); err != nil {
		t.Fatalf("save status: %v", err)
	}
	devices, err := st.ListDevices("v1")
	if err != nil || len(devices) != 1 || devices[0].Name != "书房电脑" {
		t.Fatalf("devices = (%+v, %v)", devices, err)
	}
	statuses, err := st.ListDeviceStatuses("v1")
	if err != nil {
		t.Fatalf("list statuses: %v", err)
	}
	st1, ok := statuses["d1"]
	if !ok || st1.CursorSeq != 42 || st1.PendingUploads != 3 || st1.ReportedAt != 2000 ||
		!st1.LastSyncAt.Valid || st1.LastSyncAt.Int64 != 1500 || st1.LastError != "LOOPBACK" ||
		st1.Platform != "windows" || st1.AppVersion != "0.0.14" {
		t.Fatalf("status = %+v ok=%v", st1, ok)
	}
	// 覆盖上报（ON CONFLICT 分支）
	report.CursorSeq = 50
	report.PendingUploads = 0
	if err := st.SaveDeviceStatus("v1", "d1", report, 3000); err != nil {
		t.Fatalf("resave status: %v", err)
	}
	statuses, _ = st.ListDeviceStatuses("v1")
	if got := statuses["d1"]; got.CursorSeq != 50 || got.PendingUploads != 0 || got.ReportedAt != 3000 {
		t.Fatalf("resaved status = %+v", got)
	}
	// 错误 vault / 错误设备 / 非法名
	if err := st.SaveDeviceStatus("v2", "d1", report, 4000); !errors.Is(err, ErrNotFound) {
		t.Fatalf("wrong vault err = %v", err)
	}
	if err := st.SaveDeviceStatus("v1", "d1", DeviceReport{Name: strings.Repeat("x", deviceNameMaxRunes+1)}, 4000); !errors.Is(err, ErrInvalidDeviceName) {
		t.Fatalf("invalid name err = %v", err)
	}
	// stats
	if err := st.UpsertBlob("v1", strings.Repeat("a", 32), 6, 2100); err != nil {
		t.Fatalf("upsert blob: %v", err)
	}
	stats, err := st.VaultStats("v1")
	if err != nil {
		t.Fatalf("vault stats: %v", err)
	}
	if stats.BlobCount != 1 || stats.BlobBytes != 6 || stats.LastActivityAt < 2100 {
		t.Fatalf("stats = %+v", stats)
	}
	// 删除 vault 也清掉 device_status
	counts, err := st.DeleteVault("v1")
	if err != nil || counts.DeviceStatuses != 1 {
		t.Fatalf("delete counts = (%+v, %v)", counts, err)
	}
}
