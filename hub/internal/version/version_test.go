package version

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// TestVersionMatchesPluginManifest 保证 Hub 版本与插件版本一致（发版时同步更新）。
func TestVersionMatchesPluginManifest(t *testing.T) {
	path := filepath.Join("..", "..", "..", "plugin", "manifest.json")
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read plugin manifest: %v", err)
	}
	var manifest struct {
		Version string `json:"version"`
	}
	if err := json.Unmarshal(data, &manifest); err != nil {
		t.Fatalf("parse plugin manifest: %v", err)
	}
	if manifest.Version != Version {
		t.Fatalf("hub version %q does not match plugin/manifest.json version %q; update hub/internal/version/version.go", Version, manifest.Version)
	}
}
