package auth

import (
	"crypto/sha256"
	"strings"
	"testing"
)

func TestNormalizeCode(t *testing.T) {
	if got := NormalizeCode("abcde-fghjk"); got != "ABCDEFGHJK" {
		t.Fatalf("normalize = %q", got)
	}
	if got := NormalizeCode("  AbCde F-GhJk "); got != "ABCDEFGHJK" {
		t.Fatalf("normalize with spaces = %q", got)
	}
}

func TestGenerateCode(t *testing.T) {
	seen := make(map[string]bool)
	for i := 0; i < 200; i++ {
		code, err := GenerateCode()
		if err != nil {
			t.Fatalf("generate: %v", err)
		}
		if len(code) != CodeLength+1 || code[5] != '-' {
			t.Fatalf("code shape = %q", code)
		}
		norm := NormalizeCode(code)
		if len(norm) != CodeLength {
			t.Fatalf("normalized length = %d (%q)", len(norm), code)
		}
		for _, r := range norm {
			if !strings.ContainsRune(codeAlphabet, r) || strings.ContainsRune("ILO01", r) {
				t.Fatalf("code %q contains disallowed char %q", code, r)
			}
		}
		if seen[norm] {
			t.Fatalf("duplicate code %q", norm)
		}
		seen[norm] = true
		want := sha256.Sum256([]byte(norm))
		got := HashCode(code)
		if len(got) != 32 {
			t.Fatalf("hash length = %d", len(got))
		}
		for j := range want {
			if want[j] != got[j] {
				t.Fatalf("hash mismatch")
			}
		}
	}
}

func TestGenerateDeviceToken(t *testing.T) {
	token, hash, err := GenerateDeviceToken()
	if err != nil {
		t.Fatalf("generate token: %v", err)
	}
	if len(token) != 43 {
		t.Fatalf("token length = %d, want 43", len(token))
	}
	if len(hash) != 32 {
		t.Fatalf("hash length = %d", len(hash))
	}
	want := HashToken(token)
	for j := range want {
		if want[j] != hash[j] {
			t.Fatalf("hash mismatch")
		}
	}
	token2, _, _ := GenerateDeviceToken()
	if token2 == token {
		t.Fatalf("tokens must be random")
	}
}
