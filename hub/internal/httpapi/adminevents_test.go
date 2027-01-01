package httpapi

import (
	"bufio"
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestAdminEventBusNotify(t *testing.T) {
	bus := NewAdminEventBus()
	ch1, unsub1 := bus.subscribe()
	defer unsub1()
	ch2, unsub2 := bus.subscribe()
	defer unsub2()

	bus.Notify()
	for _, ch := range []chan struct{}{ch1, ch2} {
		select {
		case <-ch:
		default:
			t.Fatal("expected notification")
		}
	}

	// 慢客户端（缓冲区满）不应阻塞 Notify。
	for i := 0; i < adminEventBuffer*2; i++ {
		bus.Notify()
	}
}

func TestAdminEventsSSE(t *testing.T) {
	e := newAdminTestEnv(t, nil)
	cookie := e.login(t)

	srv := httptest.NewServer(e.router)
	defer srv.Close()

	// 未登录访问 SSE → 401。
	unauthResp, err := http.Get(srv.URL + "/admin/api/events")
	if err != nil {
		t.Fatalf("unauth get: %v", err)
	}
	_ = unauthResp.Body.Close()
	if unauthResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauth status = %d", unauthResp.StatusCode)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL+"/admin/api/events", nil)
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	req.AddCookie(&http.Cookie{Name: adminSessionCookie, Value: cookie})
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("sse get: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("sse status = %d", resp.StatusCode)
	}
	if ct := resp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "text/event-stream") {
		t.Fatalf("content-type = %q", ct)
	}

	reader := bufio.NewReader(resp.Body)
	if ev := readAdminSSEEvent(t, reader); ev != "ready" {
		t.Fatalf("first event = %q", ev)
	}

	// 管理面写操作成功后，SSE 应收到 change 事件。
	createReq, err := http.NewRequestWithContext(ctx, http.MethodPost, srv.URL+"/admin/api/vaults",
		strings.NewReader(`{"name":"sse-test","ttlSeconds":600}`))
	if err != nil {
		t.Fatalf("new create request: %v", err)
	}
	createReq.Header.Set("Content-Type", "application/json")
	createReq.Header.Set("X-Obsremote-Request", "1")
	createReq.AddCookie(&http.Cookie{Name: adminSessionCookie, Value: cookie})
	createResp, err := http.DefaultClient.Do(createReq)
	if err != nil {
		t.Fatalf("create vault: %v", err)
	}
	_ = createResp.Body.Close()
	if createResp.StatusCode != http.StatusCreated {
		t.Fatalf("create vault status = %d", createResp.StatusCode)
	}

	if ev := readAdminSSEEvent(t, reader); ev != "change" {
		t.Fatalf("event after create = %q", ev)
	}
}

func readAdminSSEEvent(t *testing.T, r *bufio.Reader) string {
	t.Helper()
	for {
		line, err := r.ReadString('\n')
		if err != nil {
			t.Fatalf("read sse: %v", err)
		}
		if strings.HasPrefix(line, "event: ") {
			return strings.TrimSpace(strings.TrimPrefix(line, "event: "))
		}
	}
}

func TestAdminEventsSSEClosesOnBusClose(t *testing.T) {
	bus := NewAdminEventBus()
	e := newAdminTestEnv(t, func(d *Deps) { d.AdminEvents = bus })
	cookie := e.login(t)

	srv := httptest.NewServer(e.router)
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL+"/admin/api/events", nil)
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	req.AddCookie(&http.Cookie{Name: adminSessionCookie, Value: cookie})
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("sse get: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()

	reader := bufio.NewReader(resp.Body)
	if ev := readAdminSSEEvent(t, reader); ev != "ready" {
		t.Fatalf("first event = %q", ev)
	}
	// 读完 ready 事件的剩余行，直到空行。
	for {
		line, err := reader.ReadString('\n')
		if err != nil {
			t.Fatalf("read ready tail: %v", err)
		}
		if line == "\n" {
			break
		}
	}

	bus.Close()
	done := make(chan error, 1)
	go func() {
		for {
			if _, err := reader.ReadString('\n'); err != nil {
				done <- err
				return
			}
		}
	}()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("SSE handler did not exit after AdminEventBus.Close")
	}
}
