package admin

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"obsremote/hub/internal/auth"
	"obsremote/hub/internal/store"
)

func writeConfig(t *testing.T) (cfgPath, dataDir string) {
	t.Helper()
	dir := t.TempDir()
	dataDir = filepath.Join(dir, "data")
	cfgPath = filepath.Join(dir, "config.yaml")
	content := fmt.Sprintf("data_dir: %s\nlisten: 127.0.0.1:0\nauth:\n  pairing_ttl_seconds: 600\n", strings.ReplaceAll(dataDir, `\`, `/`))
	if err := os.WriteFile(cfgPath, []byte(content), 0o600); err != nil {
		t.Fatalf("write config: %v", err)
	}
	return cfgPath, dataDir
}

func parseKV(t *testing.T, out string) map[string]string {
	t.Helper()
	m := make(map[string]string)
	for _, line := range strings.Split(strings.TrimSpace(out), "\n") {
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			t.Fatalf("unexpected output line %q", line)
		}
		m[k] = v
	}
	return m
}

func openAdminStore(t *testing.T, dataDir string) *store.Store {
	t.Helper()
	st, err := store.Open(filepath.Join(dataDir, "db", "obsremote.sqlite"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return st
}

func TestRunVaultCreate(t *testing.T) {
	cfgPath, dataDir := writeConfig(t)
	var out, errBuf bytes.Buffer
	code := Run([]string{"vault", "create", "-config", cfgPath, "-ttl", "120"}, &out, &errBuf)
	if code != 0 {
		t.Fatalf("exit = %d stderr = %s", code, errBuf.String())
	}
	kv := parseKV(t, out.String())
	if len(kv["vault_id"]) < 32 {
		t.Fatalf("vault_id = %q", kv["vault_id"])
	}
	if len(kv["pairing_code"]) != 11 || kv["pairing_code"][5] != '-' {
		t.Fatalf("pairing_code = %q", kv["pairing_code"])
	}
	exp, err := time.Parse(time.RFC3339, kv["pairing_expires_at"])
	if err != nil {
		t.Fatalf("expires_at = %q: %v", kv["pairing_expires_at"], err)
	}
	if d := time.Until(exp); d < 60*time.Second || d > 130*time.Second {
		t.Fatalf("ttl = %v", d)
	}

	st := openAdminStore(t, dataDir)
	if _, err := st.GetVault(kv["vault_id"]); err != nil {
		t.Fatalf("vault not in store: %v", err)
	}
	vaultID, err := st.ConsumePairingCode(auth.HashCode(kv["pairing_code"]), time.Now().UnixMilli())
	if err != nil || vaultID != kv["vault_id"] {
		t.Fatalf("consume = (%q, %v)", vaultID, err)
	}

	// 再发一个配对码
	out.Reset()
	errBuf.Reset()
	if code := Run([]string{"pairing", "create", "-config", cfgPath, "-vault", kv["vault_id"]}, &out, &errBuf); code != 0 {
		t.Fatalf("pairing create exit = %d stderr = %s", code, errBuf.String())
	}
	kv2 := parseKV(t, out.String())
	vaultID, err = st.ConsumePairingCode(auth.HashCode(kv2["pairing_code"]), time.Now().UnixMilli())
	if err != nil || vaultID != kv["vault_id"] {
		t.Fatalf("consume second = (%q, %v)", vaultID, err)
	}
}

func TestRunPairingCreateUnknownVault(t *testing.T) {
	cfgPath, _ := writeConfig(t)
	var out, errBuf bytes.Buffer
	if code := Run([]string{"pairing", "create", "-config", cfgPath, "-vault", "nope"}, &out, &errBuf); code != 1 {
		t.Fatalf("exit = %d", code)
	}
	if !strings.Contains(errBuf.String(), "vault not found") {
		t.Fatalf("stderr = %q", errBuf.String())
	}
}

func TestRunDeviceRevoke(t *testing.T) {
	cfgPath, dataDir := writeConfig(t)
	st := openAdminStore(t, dataDir)
	token, tokenHash, err := auth.GenerateDeviceToken()
	if err != nil {
		t.Fatalf("token: %v", err)
	}
	_ = token
	if err := st.CreateDevice("dev-1", "vault-1", tokenHash, time.Now().UnixMilli()); err != nil {
		t.Fatalf("create device: %v", err)
	}

	var out, errBuf bytes.Buffer
	if code := Run([]string{"device", "revoke", "-config", cfgPath, "-device-id", "dev-1"}, &out, &errBuf); code != 0 {
		t.Fatalf("exit = %d stderr = %s", code, errBuf.String())
	}
	if !strings.Contains(out.String(), "revoked=1") {
		t.Fatalf("stdout = %q", out.String())
	}
	out.Reset()
	errBuf.Reset()
	if code := Run([]string{"device", "revoke", "-config", cfgPath, "-device-id", "dev-1"}, &out, &errBuf); code != 1 {
		t.Fatalf("second revoke exit = %d", code)
	}
	if !strings.Contains(errBuf.String(), "device not found") {
		t.Fatalf("stderr = %q", errBuf.String())
	}
}

func TestRunGcAndUsage(t *testing.T) {
	var out, errBuf bytes.Buffer
	if code := Run([]string{"gc"}, &out, &errBuf); code != 2 {
		t.Fatalf("gc exit = %d", code)
	}
	if !strings.Contains(errBuf.String(), "M5") {
		t.Fatalf("gc stderr = %q", errBuf.String())
	}
	errBuf.Reset()
	if code := Run(nil, &out, &errBuf); code != 2 {
		t.Fatalf("no args exit = %d", code)
	}
	if !strings.Contains(errBuf.String(), "用法") {
		t.Fatalf("usage stderr = %q", errBuf.String())
	}
}
