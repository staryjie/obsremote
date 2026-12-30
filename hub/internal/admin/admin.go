// Package admin 实现 obsremote-hub 的 admin 子命令（离线操作数据库）。
package admin

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"path/filepath"
	"time"

	"github.com/google/uuid"

	"obsremote/hub/internal/auth"
	"obsremote/hub/internal/config"
	"obsremote/hub/internal/store"
)

const usageText = `用法:
  obsremote-hub admin vault create   [-config path] [-ttl seconds]
  obsremote-hub admin pairing create [-config path] -vault <vault_id> [-ttl seconds]
  obsremote-hub admin device revoke  [-config path] -device-id <device_id>
  obsremote-hub admin gc             [-config path]
`

// Run 执行 admin 子命令并返回进程退出码。
func Run(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		fmt.Fprint(stderr, usageText)
		return 2
	}
	switch args[0] {
	case "vault":
		return runVault(args[1:], stdout, stderr)
	case "pairing":
		return runPairing(args[1:], stdout, stderr)
	case "device":
		return runDevice(args[1:], stdout, stderr)
	case "gc":
		fmt.Fprintln(stderr, "gc: 尚未实现（计划 M5）")
		return 2
	default:
		fmt.Fprint(stderr, usageText)
		return 2
	}
}

func openStore(configPath string) (*store.Store, *config.Config, error) {
	cfg, err := config.Load(configPath)
	if err != nil {
		return nil, nil, fmt.Errorf("load config: %w", err)
	}
	st, err := store.Open(filepath.Join(cfg.DataDir, "db", "obsremote.sqlite"))
	if err != nil {
		return nil, nil, err
	}
	return st, cfg, nil
}

func issuePairingCode(st *store.Store, vaultID string, now time.Time, ttl time.Duration) (string, time.Time, error) {
	expiresAt := now.Add(ttl)
	for attempt := 0; attempt < 3; attempt++ {
		code, err := auth.GenerateCode()
		if err != nil {
			return "", time.Time{}, err
		}
		err = st.CreatePairingCode(auth.HashCode(code), vaultID, now.UnixMilli(), expiresAt.UnixMilli())
		if errors.Is(err, store.ErrCodeTaken) {
			continue
		}
		if err != nil {
			return "", time.Time{}, err
		}
		return code, expiresAt, nil
	}
	return "", time.Time{}, store.ErrCodeTaken
}

func runVault(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 || args[0] != "create" {
		fmt.Fprint(stderr, usageText)
		return 2
	}
	fs := flag.NewFlagSet("vault create", flag.ContinueOnError)
	fs.SetOutput(stderr)
	configPath := fs.String("config", "", "config yaml path")
	ttlSec := fs.Int("ttl", 0, "pairing code ttl in seconds (0 = config default)")
	if err := fs.Parse(args[1:]); err != nil {
		return 2
	}
	st, cfg, err := openStore(*configPath)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	defer func() { _ = st.Close() }()
	ttl := *ttlSec
	if ttl <= 0 {
		ttl = cfg.Auth.PairingTTLSeconds
	}
	vaultID := uuid.NewString()
	now := time.Now()
	if err := st.CreateVault(vaultID, now.UnixMilli()); err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	code, expiresAt, err := issuePairingCode(st, vaultID, now, time.Duration(ttl)*time.Second)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	fmt.Fprintf(stdout, "vault_id=%s\npairing_code=%s\npairing_expires_at=%s\n",
		vaultID, code, expiresAt.UTC().Format(time.RFC3339))
	return 0
}

func runPairing(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 || args[0] != "create" {
		fmt.Fprint(stderr, usageText)
		return 2
	}
	fs := flag.NewFlagSet("pairing create", flag.ContinueOnError)
	fs.SetOutput(stderr)
	configPath := fs.String("config", "", "config yaml path")
	vaultID := fs.String("vault", "", "vault id")
	ttlSec := fs.Int("ttl", 0, "pairing code ttl in seconds (0 = config default)")
	if err := fs.Parse(args[1:]); err != nil {
		return 2
	}
	if *vaultID == "" {
		fmt.Fprintln(stderr, "pairing create: -vault is required")
		return 2
	}
	st, cfg, err := openStore(*configPath)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	defer func() { _ = st.Close() }()
	if _, err := st.GetVault(*vaultID); err != nil {
		if errors.Is(err, store.ErrNotFound) {
			fmt.Fprintf(stderr, "vault not found: %s\n", *vaultID)
		} else {
			fmt.Fprintln(stderr, err)
		}
		return 1
	}
	ttl := *ttlSec
	if ttl <= 0 {
		ttl = cfg.Auth.PairingTTLSeconds
	}
	code, expiresAt, err := issuePairingCode(st, *vaultID, time.Now(), time.Duration(ttl)*time.Second)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	fmt.Fprintf(stdout, "pairing_code=%s\npairing_expires_at=%s\n",
		code, expiresAt.UTC().Format(time.RFC3339))
	return 0
}

func runDevice(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 || args[0] != "revoke" {
		fmt.Fprint(stderr, usageText)
		return 2
	}
	fs := flag.NewFlagSet("device revoke", flag.ContinueOnError)
	fs.SetOutput(stderr)
	configPath := fs.String("config", "", "config yaml path")
	deviceID := fs.String("device-id", "", "device id")
	if err := fs.Parse(args[1:]); err != nil {
		return 2
	}
	if *deviceID == "" {
		fmt.Fprintln(stderr, "device revoke: -device-id is required")
		return 2
	}
	st, _, err := openStore(*configPath)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	defer func() { _ = st.Close() }()
	n, err := st.RevokeDevice(*deviceID, time.Now().UnixMilli())
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	if n == 0 {
		fmt.Fprintf(stderr, "device not found or already revoked: %s\n", *deviceID)
		return 1
	}
	fmt.Fprintf(stdout, "revoked=%d\n", n)
	return 0
}
