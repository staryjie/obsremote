package blob

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func newStore(t *testing.T) (*Store, string) {
	t.Helper()
	root := t.TempDir()
	s, err := Open(root)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	return s, root
}

const (
	testVault = "588024c7-3320-4fc2-a247-ddffaef3a0b1"
	testBlob  = "0123456789abcdef0123456789abcdef"
)

func TestPutGetRoundTrip(t *testing.T) {
	s, _ := newStore(t)
	data := []byte("ciphertext-bytes\x00\xff")
	created, err := s.Put(testVault, testBlob, data)
	if err != nil || !created {
		t.Fatalf("Put = (%v, %v), want (true, nil)", created, err)
	}
	got, err := s.Get(testVault, testBlob)
	if err != nil {
		t.Fatalf("Get: %v", err)
	}
	if !bytes.Equal(got, data) {
		t.Fatalf("Get = %q, want %q", got, data)
	}
	size, err := s.Stat(testVault, testBlob)
	if err != nil || size != int64(len(data)) {
		t.Fatalf("Stat = (%d, %v), want (%d, nil)", size, err, len(data))
	}
}

func TestPutIsIdempotentAndNeverOverwrites(t *testing.T) {
	s, _ := newStore(t)
	if created, err := s.Put(testVault, testBlob, []byte("first")); err != nil || !created {
		t.Fatalf("first Put = (%v, %v)", created, err)
	}
	created, err := s.Put(testVault, testBlob, []byte("second"))
	if err != nil {
		t.Fatalf("second Put: %v", err)
	}
	if created {
		t.Fatal("second Put created = true, want false")
	}
	got, _ := s.Get(testVault, testBlob)
	if string(got) != "first" {
		t.Fatalf("content = %q, want original %q", got, "first")
	}
}

func TestInvalidIDsRejected(t *testing.T) {
	s, root := newStore(t)
	badBlobs := []string{"", "abc", strings.Repeat("A", 32), strings.Repeat("g", 32), strings.Repeat("a", 31), strings.Repeat("a", 33), "../" + testBlob, strings.Repeat("a", 32) + "/x"}
	for _, id := range badBlobs {
		if _, err := s.Put(testVault, id, []byte("x")); !errors.Is(err, ErrInvalidID) {
			t.Errorf("Put blob %q: err = %v, want ErrInvalidID", id, err)
		}
		if _, err := s.Get(testVault, id); !errors.Is(err, ErrInvalidID) {
			t.Errorf("Get blob %q: err = %v, want ErrInvalidID", id, err)
		}
		if _, err := s.Stat(testVault, id); !errors.Is(err, ErrInvalidID) {
			t.Errorf("Stat blob %q: err = %v, want ErrInvalidID", id, err)
		}
		if err := s.Delete(testVault, id); !errors.Is(err, ErrInvalidID) {
			t.Errorf("Delete blob %q: err = %v, want ErrInvalidID", id, err)
		}
	}
	badVaults := []string{"", "../x", "a/b", "a..b", strings.Repeat("v", 65), "vault id"}
	for _, id := range badVaults {
		if _, err := s.Put(id, testBlob, []byte("x")); !errors.Is(err, ErrInvalidID) {
			t.Errorf("Put vault %q: err = %v, want ErrInvalidID", id, err)
		}
		if err := s.RemoveVault(id); !errors.Is(err, ErrInvalidID) {
			t.Errorf("RemoveVault %q: err = %v, want ErrInvalidID", id, err)
		}
	}
	entries, _ := os.ReadDir(root)
	if len(entries) != 0 {
		t.Fatalf("invalid ids left files behind: %v", entries)
	}
}

func TestGetMissingReturnsErrNotFound(t *testing.T) {
	s, _ := newStore(t)
	if _, err := s.Get(testVault, testBlob); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Get missing: err = %v, want ErrNotFound", err)
	}
	if _, err := s.Stat(testVault, testBlob); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Stat missing: err = %v, want ErrNotFound", err)
	}
	if err := s.Delete(testVault, testBlob); err != nil {
		t.Fatalf("Delete missing should succeed, got %v", err)
	}
}

func TestLayoutHasNoTempLeftovers(t *testing.T) {
	s, root := newStore(t)
	if _, err := s.Put(testVault, testBlob, []byte("payload")); err != nil {
		t.Fatalf("Put: %v", err)
	}
	shard := filepath.Join(root, testVault, testBlob[:2])
	entries, err := os.ReadDir(shard)
	if err != nil {
		t.Fatalf("read shard dir: %v", err)
	}
	if len(entries) != 1 || entries[0].Name() != testBlob {
		t.Fatalf("shard entries = %v, want only %s", entries, testBlob)
	}
	if strings.Contains(entries[0].Name(), ".tmp") {
		t.Fatalf("temp file left behind: %v", entries)
	}
}

func TestDeleteAndRemoveVault(t *testing.T) {
	s, root := newStore(t)
	other := strings.Repeat("b", 32)
	if _, err := s.Put(testVault, testBlob, []byte("one")); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Put(testVault, other, []byte("two")); err != nil {
		t.Fatal(err)
	}
	if err := s.Delete(testVault, testBlob); err != nil {
		t.Fatalf("Delete: %v", err)
	}
	if _, err := s.Get(testVault, testBlob); !errors.Is(err, ErrNotFound) {
		t.Fatalf("after delete: err = %v, want ErrNotFound", err)
	}
	if _, err := s.Get(testVault, other); err != nil {
		t.Fatalf("sibling blob lost: %v", err)
	}
	if err := s.RemoveVault(testVault); err != nil {
		t.Fatalf("RemoveVault: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, testVault)); !os.IsNotExist(err) {
		t.Fatalf("vault dir still exists: %v", err)
	}
	if _, err := s.Get(testVault, other); !errors.Is(err, ErrNotFound) {
		t.Fatalf("after RemoveVault: err = %v, want ErrNotFound", err)
	}
	if err := s.RemoveVault(testVault); err != nil {
		t.Fatalf("RemoveVault on missing vault should succeed, got %v", err)
	}
}

func TestConcurrentPutSameBlob(t *testing.T) {
	s, _ := newStore(t)
	const n = 8
	var (
		wg      sync.WaitGroup
		mu      sync.Mutex
		created int
		errs    []error
	)
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			ok, err := s.Put(testVault, testBlob, []byte("same"))
			mu.Lock()
			defer mu.Unlock()
			if err != nil {
				errs = append(errs, err)
			}
			if ok {
				created++
			}
		}()
	}
	wg.Wait()
	if len(errs) != 0 {
		t.Fatalf("concurrent Put errors: %v", errs)
	}
	if created != 1 {
		t.Fatalf("created = %d, want exactly 1", created)
	}
	got, err := s.Get(testVault, testBlob)
	if err != nil || string(got) != "same" {
		t.Fatalf("Get = (%q, %v)", got, err)
	}
}
