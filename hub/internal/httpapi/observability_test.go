package httpapi

import (
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"go.uber.org/zap"
	"go.uber.org/zap/zapcore"
	"go.uber.org/zap/zaptest/observer"

	"obsremote/hub/internal/store"
)

func TestReadyz(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "db", "obsremote.sqlite"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	r := NewRouter(Deps{Version: "test", Logger: zap.NewNop(), Store: st})
	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/readyz", nil))
	if w.Code != http.StatusOK {
		t.Fatalf("readyz status = %d body = %s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), `"status":"ok"`) {
		t.Fatalf("readyz body = %s", w.Body.String())
	}

	// 无存储依赖时返回 503
	r2 := NewRouter(Deps{Version: "test", Logger: zap.NewNop()})
	w2 := httptest.NewRecorder()
	r2.ServeHTTP(w2, httptest.NewRequest(http.MethodGet, "/readyz", nil))
	if w2.Code != http.StatusServiceUnavailable {
		t.Fatalf("readyz without store status = %d", w2.Code)
	}
	if !strings.Contains(w2.Body.String(), `"status":"unavailable"`) {
		t.Fatalf("readyz without store body = %s", w2.Body.String())
	}
}

func TestAccessLogAndRequestID(t *testing.T) {
	core, logs := observer.New(zapcore.InfoLevel)
	r := NewRouter(Deps{Version: "test", Logger: zap.New(core)})

	w := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/healthz", nil)
	req.Header.Set("X-Request-Id", "req-abc-123")
	r.ServeHTTP(w, req)
	if got := w.Header().Get("X-Request-Id"); got != "req-abc-123" {
		t.Fatalf("response X-Request-Id = %q", got)
	}
	var entry *observer.LoggedEntry
	entries := logs.All()
	for i := range entries {
		if entries[i].Message == "http request" {
			entry = &entries[i]
		}
	}
	if entry == nil {
		t.Fatalf("no access log entry: %+v", entries)
	}
	f := entry.ContextMap()
	if f["method"] != "GET" || f["route"] != "/healthz" || f["request_id"] != "req-abc-123" {
		t.Fatalf("access log fields = %+v", f)
	}
	if status, ok := f["status"].(int64); !ok || status != http.StatusOK {
		t.Fatalf("access log status = %v", f["status"])
	}
	if _, ok := f["client_ip"]; !ok {
		t.Fatalf("access log missing client_ip: %+v", f)
	}
	if _, ok := f["latency"]; !ok {
		t.Fatalf("access log missing latency: %+v", f)
	}

	// 过长的请求 ID 不可信，应替换为新生成的 ID
	w2 := httptest.NewRecorder()
	req2 := httptest.NewRequest(http.MethodGet, "/healthz", nil)
	longID := strings.Repeat("a", 80)
	req2.Header.Set("X-Request-Id", longID)
	r.ServeHTTP(w2, req2)
	got := w2.Header().Get("X-Request-Id")
	if got == "" || got == longID {
		t.Fatalf("invalid request id should be regenerated, got %q", got)
	}
}
