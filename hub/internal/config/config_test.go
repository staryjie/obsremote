package config

import (
	"os"
	"path/filepath"
	"testing"
)

func TestLoadDefaults(t *testing.T) {
	cfg, err := Load("")
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.Retention.WindowDays != 30 || cfg.Retention.MaxRevisionsPerFile != 50 {
		t.Fatalf("retention defaults = %+v", cfg.Retention)
	}
	if cfg.Retention.BlobGraceHours != 24 {
		t.Fatalf("blob grace hours = %d, want 24", cfg.Retention.BlobGraceHours)
	}
	if cfg.Retention.DocGraceHours != 24 {
		t.Fatalf("doc grace hours = %d, want 24", cfg.Retention.DocGraceHours)
	}
	if cfg.Limits.MaxBlobBytes != 512*1024*1024 {
		t.Fatalf("max blob bytes = %d", cfg.Limits.MaxBlobBytes)
	}
	if cfg.Auth.DeviceTokenTTLDays != 30 {
		t.Fatalf("device token ttl default = %d, want 30", cfg.Auth.DeviceTokenTTLDays)
	}
	if cfg.Retention.BackupKeepDays != 7 || cfg.Retention.BackupKeepMax != 5 {
		t.Fatalf("backup retention defaults = %+v", cfg.Retention)
	}
}

func TestLoadFileOverridesBackupRetention(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config.yaml")
	if err := os.WriteFile(path, []byte("retention:\n  backup_keep_days: 3\n  backup_keep_max: 2\n"), 0o600); err != nil {
		t.Fatalf("write config: %v", err)
	}
	cfg, err := Load(path)
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.Retention.BackupKeepDays != 3 || cfg.Retention.BackupKeepMax != 2 {
		t.Fatalf("backup retention = %+v", cfg.Retention)
	}
	if cfg.Retention.WindowDays != 30 {
		t.Fatalf("window_days default lost: %+v", cfg.Retention)
	}
}

func TestLoadFileOverridesBlobGraceHours(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config.yaml")
	if err := os.WriteFile(path, []byte("retention:\n  blob_grace_hours: 6\n  doc_grace_hours: 12\n  window_days: 7\nlimits:\n  max_blob_bytes: 1024\n"), 0o600); err != nil {
		t.Fatalf("write config: %v", err)
	}
	cfg, err := Load(path)
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.Retention.BlobGraceHours != 6 || cfg.Retention.WindowDays != 7 {
		t.Fatalf("retention = %+v", cfg.Retention)
	}
	if cfg.Retention.DocGraceHours != 12 {
		t.Fatalf("doc grace hours = %d, want 12", cfg.Retention.DocGraceHours)
	}
	if cfg.Retention.MaxRevisionsPerFile != 50 {
		t.Fatalf("max revisions default lost: %+v", cfg.Retention)
	}
	if cfg.Limits.MaxBlobBytes != 1024 {
		t.Fatalf("max blob bytes = %d", cfg.Limits.MaxBlobBytes)
	}
}

func TestLoadFileOverridesDeviceTokenTTLDays(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config.yaml")
	if err := os.WriteFile(path, []byte("auth:\n  device_token_ttl_days: 0\n"), 0o600); err != nil {
		t.Fatalf("write config: %v", err)
	}
	cfg, err := Load(path)
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.Auth.DeviceTokenTTLDays != 0 {
		t.Fatalf("device token ttl = %d, want 0", cfg.Auth.DeviceTokenTTLDays)
	}
	if cfg.Auth.PairingTTLSeconds != 600 {
		t.Fatalf("pairing ttl default lost: %d", cfg.Auth.PairingTTLSeconds)
	}
}
