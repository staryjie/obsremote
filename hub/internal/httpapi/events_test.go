package httpapi

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
	"go.uber.org/zap"

	"obsremote/hub/internal/events"
	"obsremote/hub/internal/store"
)

type eventsEnv struct {
	*testEnv
	broker *events.Broker
}

func newEventsEnv(t *testing.T) *eventsEnv {
	t.Helper()
	st, err := store.Open(filepath.Join(t.TempDir(), "db", "obsremote.sqlite"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	broker := events.NewBroker()
	t.Cleanup(broker.Close)
	router := NewRouter(Deps{Version: "test", Logger: zap.NewNop(), Store: st, Broker: broker})
	return &eventsEnv{testEnv: &testEnv{router: router, store: st}, broker: broker}
}

func (e *eventsEnv) auth(t *testing.T, vaultID string) string {
	t.Helper()
	code := e.seedVault(t, vaultID)
	token, gotVault, _ := e.redeem(t, code)
	if gotVault != vaultID {
		t.Fatalf("redeem vault = %q, want %q", gotVault, vaultID)
	}
	return token
}

func TestTicketStoreLifecycle(t *testing.T) {
	now := time.Date(2030, 1, 1, 0, 0, 0, 0, time.UTC)
	ts := NewTicketStore(60*time.Second, func() time.Time { return now })

	ticket, expiresAt, err := ts.Issue("v1", "d1")
	if err != nil {
		t.Fatalf("Issue: %v", err)
	}
	if ticket == "" || expiresAt != now.Add(60*time.Second).Unix() {
		t.Fatalf("Issue = %q %d", ticket, expiresAt)
	}
	vault, device, ok := ts.Consume(ticket)
	if !ok || vault != "v1" || device != "d1" {
		t.Fatalf("Consume = %q %q %v", vault, device, ok)
	}
	if _, _, ok := ts.Consume(ticket); ok {
		t.Fatal("ticket consumed twice")
	}

	// 过期：签发后推进 61 秒。
	expired, _, err := ts.Issue("v1", "d1")
	if err != nil {
		t.Fatalf("Issue expired: %v", err)
	}
	now = now.Add(61 * time.Second)
	if _, _, ok := ts.Consume(expired); ok {
		t.Fatal("expired ticket accepted")
	}
}

func TestEventsListEndpointAndResyncAfterGC(t *testing.T) {
	e := newEventsEnv(t)
	token := e.auth(t, syncVault)

	// 无鉴权 → 401
	if w := e.doJSON(http.MethodGet, "/api/v1/vaults/"+syncVault+"/events?since=0", "", nil); w.Code != http.StatusUnauthorized {
		t.Fatalf("no auth = %d", w.Code)
	}
	// 非法参数 → 400
	if w := e.doJSON(http.MethodGet, "/api/v1/vaults/"+syncVault+"/events?since=abc", token, nil); w.Code != http.StatusBadRequest {
		t.Fatalf("bad since = %d", w.Code)
	}
	if w := e.doJSON(http.MethodGet, "/api/v1/vaults/"+syncVault+"/events?limit=0", token, nil); w.Code != http.StatusBadRequest {
		t.Fatalf("bad limit = %d", w.Code)
	}

	now := time.Now().UnixMilli()
	if err := e.store.UpsertBlob(syncVault, blobA, 8, now); err != nil {
		t.Fatalf("UpsertBlob: %v", err)
	}
	if err := e.store.UpsertBlob(syncVault, blobB, 8, now); err != nil {
		t.Fatalf("UpsertBlob: %v", err)
	}
	old := now - 48*3600*1000
	rev1, created, err := e.store.CreateRevision(syncVault, store.RevisionInput{
		RevID: revID1, FileID: fileID1, BlobID: stringPtr(blobA), ManifestBlobID: blobB, CiphertextBytes: 8,
	}, "dev-x", old)
	if err != nil || !created {
		t.Fatalf("CreateRevision rev1: %v created=%v", err, created)
	}
	rev2, created, err := e.store.CreateRevision(syncVault, store.RevisionInput{
		RevID: revID2, FileID: fileID1, Parents: []string{revID1}, BlobID: stringPtr(blobA), ManifestBlobID: blobB, CiphertextBytes: 8,
	}, "dev-x", now)
	if err != nil || !created {
		t.Fatalf("CreateRevision rev2: %v created=%v", err, created)
	}

	type eventsBody struct {
		Seq            int64       `json:"seq"`
		Since          int64       `json:"since"`
		ResyncRequired bool        `json:"resyncRequired"`
		Events         []eventJSON `json:"events"`
	}

	w := e.doJSON(http.MethodGet, "/api/v1/vaults/"+syncVault+"/events?since=0", token, nil)
	if w.Code != http.StatusOK {
		t.Fatalf("events = %d %s", w.Code, w.Body.String())
	}
	var body eventsBody
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(body.Events) != 2 || body.Seq != rev2.Seq || body.Since != 0 || body.ResyncRequired {
		t.Fatalf("body = %+v", body)
	}
	if body.Events[0].RevID == nil || *body.Events[0].RevID != revID1 || body.Events[0].Kind != "revision" {
		t.Fatalf("event0 = %+v", body.Events[0])
	}
	if body.Events[0].FileID == nil || *body.Events[0].FileID != fileID1 {
		t.Fatalf("event0 file = %+v", body.Events[0].FileID)
	}

	// 增量：since=rev1.Seq → 只剩 rev2。
	w = e.doJSON(http.MethodGet, "/api/v1/vaults/"+syncVault+"/events?since="+itoa(rev1.Seq), token, nil)
	if w.Code != http.StatusOK {
		t.Fatalf("events since = %d %s", w.Code, w.Body.String())
	}
	body = eventsBody{}
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(body.Events) != 1 || body.Events[0].Seq != rev2.Seq || body.ResyncRequired {
		t.Fatalf("incremental body = %+v", body)
	}

	// GC 清掉旧事件后，旧游标必须触发 resyncRequired。
	if _, _, err := e.store.GC(time.Now().UnixMilli(), store.RetentionPolicy{}, store.EventsPolicy{RetentionDays: 1}); err != nil {
		t.Fatalf("GC: %v", err)
	}
	w = e.doJSON(http.MethodGet, "/api/v1/vaults/"+syncVault+"/events?since="+itoa(rev1.Seq), token, nil)
	if w.Code != http.StatusOK {
		t.Fatalf("events after gc = %d %s", w.Code, w.Body.String())
	}
	body = eventsBody{}
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if !body.ResyncRequired {
		t.Fatalf("resyncRequired = false, want true; body=%+v", body)
	}
}

func TestWSTicketEndpoint(t *testing.T) {
	e := newEventsEnv(t)
	token := e.auth(t, syncVault)

	if w := e.doJSON(http.MethodPost, "/api/v1/vaults/"+syncVault+"/ws-ticket", "", nil); w.Code != http.StatusUnauthorized {
		t.Fatalf("no auth = %d", w.Code)
	}
	w := e.doJSON(http.MethodPost, "/api/v1/vaults/"+syncVault+"/ws-ticket", token, nil)
	if w.Code != http.StatusOK {
		t.Fatalf("ws-ticket = %d %s", w.Code, w.Body.String())
	}
	var body struct {
		Ticket    string `json:"ticket"`
		ExpiresAt int64  `json:"expiresAt"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if body.Ticket == "" || body.ExpiresAt <= time.Now().Unix() {
		t.Fatalf("ws-ticket body = %+v", body)
	}
}

func TestEventsWebSocketReceivesRevisionAndTicketIsOneTime(t *testing.T) {
	e := newEventsEnv(t)
	token := e.auth(t, syncVault)

	now := time.Now().UnixMilli()
	if err := e.store.UpsertBlob(syncVault, blobA, 8, now); err != nil {
		t.Fatalf("UpsertBlob: %v", err)
	}
	if err := e.store.UpsertBlob(syncVault, blobB, 8, now); err != nil {
		t.Fatalf("UpsertBlob: %v", err)
	}

	w := e.doJSON(http.MethodPost, "/api/v1/vaults/"+syncVault+"/ws-ticket", token, nil)
	if w.Code != http.StatusOK {
		t.Fatalf("ws-ticket = %d %s", w.Code, w.Body.String())
	}
	var tk struct {
		Ticket string `json:"ticket"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &tk); err != nil || tk.Ticket == "" {
		t.Fatalf("ticket decode: %v %s", err, w.Body.String())
	}

	// 无效 ticket → 401
	srv := httptest.NewServer(e.router)
	defer srv.Close()
	base := "ws" + strings.TrimPrefix(srv.URL, "http")
	badURL := base + "/api/v1/vaults/" + syncVault + "/events/ws?ticket=nope"
	ctxBad, cancelBad := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancelBad()
	if _, resp, err := websocket.Dial(ctxBad, badURL, nil); err == nil || resp == nil || resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("bad ticket dial: err=%v resp=%v", err, resp)
	}

	wsURL := base + "/api/v1/vaults/" + syncVault + "/events/ws?ticket=" + url.QueryEscape(tk.Ticket) + "&since=0"
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer func() { _ = conn.CloseNow() }()

	var hello map[string]any
	if err := wsjson.Read(ctx, conn, &hello); err != nil {
		t.Fatalf("read hello: %v", err)
	}
	if hello["type"] != "hello" {
		t.Fatalf("hello = %+v", hello)
	}

	// 提交一条修订 → broker 应推 revision 帧。
	w = e.doJSON(http.MethodPost, "/api/v1/vaults/"+syncVault+"/revisions", token, map[string]any{
		"revId": revID1, "fileId": fileID1, "parents": []string{}, "blobId": blobA,
		"manifestBlobId": blobB, "ciphertextBytes": 8,
	})
	if w.Code != http.StatusCreated {
		t.Fatalf("put revision = %d %s", w.Code, w.Body.String())
	}

	readCtx, cancelRead := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancelRead()
	var frame map[string]any
	if err := wsjson.Read(readCtx, conn, &frame); err != nil {
		t.Fatalf("read revision frame: %v", err)
	}
	if frame["type"] != "revision" || frame["revId"] != revID1 || frame["fileId"] != fileID1 || frame["kind"] != "revision" {
		t.Fatalf("revision frame = %+v", frame)
	}

	// 同一 ticket 第二次连接必须失败（一次性）。
	ctx2, cancel2 := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel2()
	if _, resp, err := websocket.Dial(ctx2, wsURL, nil); err == nil || resp == nil || resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("reused ticket dial: err=%v resp=%v", err, resp)
	}
}

func TestEventsWebSocketBroadcastsToAllDevices(t *testing.T) {
	e := newEventsEnv(t)
	tokenA := e.auth(t, syncVault)
	codeB := e.issueCode(t, syncVault, time.Now().Add(time.Hour))
	tokenB, _, _ := e.redeem(t, codeB)

	now := time.Now().UnixMilli()
	for _, blobID := range []string{blobA, blobB} {
		if err := e.store.UpsertBlob(syncVault, blobID, 8, now); err != nil {
			t.Fatalf("UpsertBlob: %v", err)
		}
	}

	srv := httptest.NewServer(e.router)
	defer srv.Close()
	base := "ws" + strings.TrimPrefix(srv.URL, "http")

	dial := func(token string) *websocket.Conn {
		t.Helper()
		w := e.doJSON(http.MethodPost, "/api/v1/vaults/"+syncVault+"/ws-ticket", token, nil)
		if w.Code != http.StatusOK {
			t.Fatalf("ws-ticket = %d %s", w.Code, w.Body.String())
		}
		var tk struct {
			Ticket string `json:"ticket"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &tk); err != nil || tk.Ticket == "" {
			t.Fatalf("ticket decode: %v %s", err, w.Body.String())
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		conn, _, err := websocket.Dial(ctx, base+"/api/v1/vaults/"+syncVault+"/events/ws?ticket="+url.QueryEscape(tk.Ticket), nil)
		if err != nil {
			t.Fatalf("dial: %v", err)
		}
		var hello map[string]any
		if err := wsjson.Read(ctx, conn, &hello); err != nil || hello["type"] != "hello" {
			t.Fatalf("read hello: %v %+v", err, hello)
		}
		return conn
	}

	connA := dial(tokenA)
	defer func() { _ = connA.CloseNow() }()
	connB := dial(tokenB)
	defer func() { _ = connB.CloseNow() }()

	w := e.doJSON(http.MethodPost, "/api/v1/vaults/"+syncVault+"/revisions", tokenA, map[string]any{
		"revId": revID1, "fileId": fileID1, "parents": []string{}, "blobId": blobA,
		"manifestBlobId": blobB, "ciphertextBytes": 8,
	})
	if w.Code != http.StatusCreated {
		t.Fatalf("put revision = %d %s", w.Code, w.Body.String())
	}

	for name, conn := range map[string]*websocket.Conn{"A": connA, "B": connB} {
		frame := readFrameOfType(t, conn, "revision")
		if frame["type"] != "revision" || frame["revId"] != revID1 {
			t.Fatalf("%s revision frame = %+v", name, frame)
		}
	}
}

// readFrameOfType 读取 WS 帧直到拿到指定 type（跳过 presence 等无关帧）。
func readFrameOfType(t *testing.T, conn *websocket.Conn, want string) map[string]any {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for {
		ctx, cancel := context.WithDeadline(context.Background(), deadline)
		var frame map[string]any
		err := wsjson.Read(ctx, conn, &frame)
		cancel()
		if err != nil {
			t.Fatalf("read %s frame: %v", want, err)
		}
		if frame["type"] == want {
			return frame
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s frame", want)
		}
	}
}

func TestEventsWebSocketAwarenessRelayAndPresence(t *testing.T) {
	e := newEventsEnv(t)
	codeA := e.seedVault(t, syncVault)
	tokenA, _, deviceA := e.redeem(t, codeA)
	codeB := e.issueCode(t, syncVault, time.Now().Add(time.Hour))
	tokenB, _, deviceB := e.redeem(t, codeB)

	now := time.Now().UnixMilli()
	for _, blobID := range []string{blobA, blobB} {
		if err := e.store.UpsertBlob(syncVault, blobID, 8, now); err != nil {
			t.Fatalf("UpsertBlob: %v", err)
		}
	}

	srv := httptest.NewServer(e.router)
	defer srv.Close()
	base := "ws" + strings.TrimPrefix(srv.URL, "http")

	dial := func(token string) (*websocket.Conn, map[string]any) {
		t.Helper()
		w := e.doJSON(http.MethodPost, "/api/v1/vaults/"+syncVault+"/ws-ticket", token, nil)
		if w.Code != http.StatusOK {
			t.Fatalf("ws-ticket = %d %s", w.Code, w.Body.String())
		}
		var tk struct {
			Ticket string `json:"ticket"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &tk); err != nil || tk.Ticket == "" {
			t.Fatalf("ticket decode: %v %s", err, w.Body.String())
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		conn, _, err := websocket.Dial(ctx, base+"/api/v1/vaults/"+syncVault+"/events/ws?ticket="+url.QueryEscape(tk.Ticket), nil)
		if err != nil {
			t.Fatalf("dial: %v", err)
		}
		var hello map[string]any
		if err := wsjson.Read(ctx, conn, &hello); err != nil || hello["type"] != "hello" {
			t.Fatalf("read hello: %v %+v", err, hello)
		}
		return conn, hello
	}

	connA, helloA := dial(tokenA)
	defer func() { _ = connA.CloseNow() }()
	devicesA, _ := helloA["devices"].([]any)
	if len(devicesA) != 1 || devicesA[0] != deviceA {
		t.Fatalf("helloA devices = %+v, want [%s]", helloA["devices"], deviceA)
	}

	connB, helloB := dial(tokenB)
	defer func() { _ = connB.CloseNow() }()
	devicesB, _ := helloB["devices"].([]any)
	if len(devicesB) != 2 || !(devicesB[0] == deviceA || devicesB[0] == deviceB) || !(devicesB[1] == deviceA || devicesB[1] == deviceB) || devicesB[0] == devicesB[1] {
		t.Fatalf("helloB devices = %+v, want [%s %s]", helloB["devices"], deviceA, deviceB)
	}

	presence := readFrameOfType(t, connA, "presence")
	if arr, ok := presence["devices"].([]any); !ok || len(arr) != 2 {
		t.Fatalf("presence frame = %+v", presence)
	}

	// A 发 awareness → B 收到，且 deviceId 为 A。
	payload := []byte("ciphertext-awareness")
	writeCtx, cancelWrite := context.WithTimeout(context.Background(), 3*time.Second)
	err := wsjson.Write(writeCtx, connA, map[string]any{
		"type":     "awareness",
		"fileId":   fileID1,
		"payload":  base64.StdEncoding.EncodeToString(payload),
		"deviceId": "should-be-ignored",
	})
	cancelWrite()
	if err != nil {
		t.Fatalf("write awareness: %v", err)
	}
	aw := readFrameOfType(t, connB, "awareness")
	if aw["fileId"] != fileID1 || aw["deviceId"] != deviceA {
		t.Fatalf("awareness frame = %+v", aw)
	}
	gotPayload, err := base64.StdEncoding.DecodeString(aw["payload"].(string))
	if err != nil || string(gotPayload) != string(payload) {
		t.Fatalf("awareness payload = %q err=%v", gotPayload, err)
	}

	// A 不应收到自己发出的 awareness：下一条帧应为 revision。
	w := e.doJSON(http.MethodPost, "/api/v1/vaults/"+syncVault+"/revisions", tokenA, map[string]any{
		"revId": revID1, "fileId": fileID1, "parents": []string{}, "blobId": blobA,
		"manifestBlobId": blobB, "ciphertextBytes": 8,
	})
	if w.Code != http.StatusCreated {
		t.Fatalf("put revision = %d %s", w.Code, w.Body.String())
	}
	next := readFrameOfType(t, connA, "revision")
	if next["type"] != "revision" {
		t.Fatalf("A next frame = %+v", next)
	}

	// B 断开后 A 收到 presence 更新（只剩 A）。
	_ = connB.CloseNow()
	presence = readFrameOfType(t, connA, "presence")
	arr, _ := presence["devices"].([]any)
	if len(arr) != 1 || arr[0] != deviceA {
		t.Fatalf("presence after close = %+v, want [%s]", presence, deviceA)
	}
}

func stringPtr(s string) *string { return &s }

func itoa(n int64) string {
	b, _ := json.Marshal(n)
	return string(b)
}
