package httpapi

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"strconv"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
	"github.com/gin-gonic/gin"

	"obsremote/hub/internal/realtime"
	"obsremote/hub/internal/store"
)

const (
	wsTicketTTL         = 60 * time.Second
	wsHeartbeatInterval = 30 * time.Second
	wsWriteTimeout      = 10 * time.Second
	defaultEventLimit   = 100
	maxEventLimit       = 500
	// 单条 WS 消息上限与 awareness 载荷上限（Yjs awareness 更新很小）。
	maxWSMessageBytes       = 64 * 1024
	maxAwarenessPayloadSize = 16 * 1024
	maxAwarenessFileIDLen   = 64
)

// ---------- 一次性 WS ticket（Hub 进程内，单实例部署） ----------

type ticketEntry struct {
	vaultID   string
	deviceID  string
	expiresAt int64
}

// TicketStore 保存一次性 WebSocket ticket（进程内存，绑定 vault+device，带 TTL）。
type TicketStore struct {
	mu      sync.Mutex
	tickets map[string]ticketEntry
	ttl     time.Duration
	now     func() time.Time
}

// NewTicketStore 创建 ticket 存储；ttl<=0 时使用 60 秒。
func NewTicketStore(ttl time.Duration, now func() time.Time) *TicketStore {
	if ttl <= 0 {
		ttl = wsTicketTTL
	}
	if now == nil {
		now = time.Now
	}
	return &TicketStore{tickets: make(map[string]ticketEntry), ttl: ttl, now: now}
}

// Issue 生成一个一次性 ticket（32 字节随机数的 base64url），返回 ticket 与过期时间（unix 秒）。
func (t *TicketStore) Issue(vaultID, deviceID string) (string, int64, error) {
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return "", 0, err
	}
	ticket := base64.RawURLEncoding.EncodeToString(raw)
	expiresAt := t.now().Add(t.ttl).Unix()

	t.mu.Lock()
	defer t.mu.Unlock()
	// 顺便清理过期 ticket，避免内存无限增长。
	nowMS := t.now().UnixMilli()
	for k, e := range t.tickets {
		if e.expiresAt < nowMS/1000 {
			delete(t.tickets, k)
		}
	}
	t.tickets[ticket] = ticketEntry{vaultID: vaultID, deviceID: deviceID, expiresAt: expiresAt}
	return ticket, expiresAt, nil
}

// Consume 校验并消费 ticket；一次性：成功一次后即失效。
func (t *TicketStore) Consume(ticket string) (vaultID, deviceID string, ok bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	entry, found := t.tickets[ticket]
	if !found {
		return "", "", false
	}
	delete(t.tickets, ticket)
	if t.now().Unix() > entry.expiresAt {
		return "", "", false
	}
	return entry.vaultID, entry.deviceID, true
}

// ---------- 事件 JSON ----------

type eventJSON struct {
	Seq       int64   `json:"seq"`
	Kind      string  `json:"kind"`
	FileID    *string `json:"fileId"`
	RevID     *string `json:"revId"`
	DeviceID  *string `json:"deviceId"`
	UpdateID  *string `json:"updateId,omitempty"`
	CreatedAt int64   `json:"createdAt"`
}

func eventToJSON(ev store.Event) eventJSON {
	return eventJSON{
		Seq:       ev.Seq,
		Kind:      ev.Kind,
		FileID:    ev.FileID,
		RevID:     ev.RevID,
		DeviceID:  ev.DeviceID,
		UpdateID:  ev.UpdateID,
		CreatedAt: ev.CreatedAt,
	}
}

type wsHello struct {
	Type           string `json:"type"`
	Seq            int64  `json:"seq"`
	ResyncRequired bool   `json:"resyncRequired"`
	// Devices 是当前 vault 在线设备 ID 快照（含本连接），用于初始在线状态。
	Devices []string `json:"devices"`
}

type wsPing struct {
	Type string `json:"type"`
}

// wsAwareness 是服务端转发给客户端的协同在线状态帧（载荷为插件加密后的密文）。
type wsAwareness struct {
	Type     string `json:"type"`
	FileID   string `json:"fileId"`
	DeviceID string `json:"deviceId"`
	Payload  string `json:"payload"`
}

// wsPresence 是服务端广播的在线设备列表帧。
type wsPresence struct {
	Type    string   `json:"type"`
	Devices []string `json:"devices"`
}

// wsClientFrame 是客户端发往 Hub 的唯一业务帧：awareness 更新。
type wsClientFrame struct {
	Type    string `json:"type"`
	FileID  string `json:"fileId"`
	Payload string `json:"payload"`
}

// handleListEvents 返回游标之后的事件（GET /vaults/:vault_id/events?since=&limit=）。
func (d Deps) handleListEvents(c *gin.Context) {
	if !d.checkVault(c) {
		return
	}
	vaultID := c.Param("vault_id")

	var since int64
	if raw := c.Query("since"); raw != "" {
		n, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || n < 0 {
			abortJSON(c, http.StatusBadRequest, "invalid_request")
			return
		}
		since = n
	}
	limit := 0
	if raw := c.Query("limit"); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n < 1 {
			abortJSON(c, http.StatusBadRequest, "invalid_request")
			return
		}
		if n > maxEventLimit {
			n = maxEventLimit
		}
		limit = n
	}

	page, err := d.Store.ListEvents(vaultID, since, limit)
	if err != nil {
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	out := make([]eventJSON, 0, len(page.Events))
	for _, ev := range page.Events {
		out = append(out, eventToJSON(ev))
	}
	c.JSON(http.StatusOK, gin.H{
		"seq":            page.LastSeq,
		"since":          since,
		"resyncRequired": page.ResyncRequired,
		"events":         out,
	})
}

// handleCreateWSTicket 签发一次性 WebSocket ticket（POST /vaults/:vault_id/ws-ticket）。
func (d Deps) handleCreateWSTicket(c *gin.Context) {
	if !d.checkVault(c) {
		return
	}
	if d.Tickets == nil {
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	ticket, expiresAt, err := d.Tickets.Issue(c.Param("vault_id"), c.GetString(ctxKeyDeviceID))
	if err != nil {
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	c.JSON(http.StatusOK, gin.H{"ticket": ticket, "expiresAt": expiresAt})
}

// handleEventsWS 升级到 WebSocket 并推送事件（GET /vaults/:vault_id/events/ws?ticket=&since=）。
func (d Deps) handleEventsWS(c *gin.Context) {
	vaultID := c.Param("vault_id")
	ticket := c.Query("ticket")
	if ticket == "" || d.Tickets == nil {
		abortJSON(c, http.StatusUnauthorized, "invalid_ticket")
		return
	}
	gotVault, deviceID, ok := d.Tickets.Consume(ticket)
	if !ok || gotVault != vaultID {
		abortJSON(c, http.StatusUnauthorized, "invalid_ticket")
		return
	}
	if d.Store == nil || d.Broker == nil {
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}

	var since int64
	if raw := c.Query("since"); raw != "" {
		if n, err := strconv.ParseInt(raw, 10, 64); err == nil && n > 0 {
			since = n
		}
	}
	maxSeq, err := d.Store.MaxEventSeq(vaultID)
	if err != nil {
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	resync := false
	if since > 0 && since < maxSeq {
		page, err := d.Store.ListEvents(vaultID, since, 1)
		if err == nil {
			resync = page.ResyncRequired
		}
	}

	conn, err := websocket.Accept(c.Writer, c.Request, &websocket.AcceptOptions{
		// 桌面端 Obsidian（Electron）WebSocket 可能带 app:// 等非 HTTP Origin；鉴权靠一次性 ticket。
		OriginPatterns: []string{"*"},
	})
	if err != nil {
		c.Error(err)
		return
	}
	defer func() { _ = conn.CloseNow() }()
	conn.SetReadLimit(maxWSMessageBytes)

	sub, cancel := d.Broker.Subscribe(vaultID)
	defer cancel()

	rsub, devices, rcancel := d.Realtime.Subscribe(vaultID, deviceID)
	d.AdminEvents.Notify()
	defer func() {
		rcancel()
		d.AdminEvents.Notify()
	}()

	ctx, cancelConn := context.WithCancel(c.Request.Context())
	defer cancelConn()

	writeJSON := func(v any) error {
		wctx, wcancel := context.WithTimeout(ctx, wsWriteTimeout)
		defer wcancel()
		return wsjson.Write(wctx, conn, v)
	}

	if err := writeJSON(wsHello{Type: "hello", Seq: maxSeq, ResyncRequired: resync, Devices: devices}); err != nil {
		return
	}

	// 读取客户端消息（awareness 中继）；读错误即取消连接上下文。
	go func() {
		defer cancelConn()
		for {
			typ, data, err := conn.Read(ctx)
			if err != nil {
				return
			}
			if typ != websocket.MessageText {
				continue
			}
			var frame wsClientFrame
			if err := json.Unmarshal(data, &frame); err != nil {
				continue
			}
			if frame.Type != realtime.KindAwareness {
				continue
			}
			if frame.FileID == "" || len(frame.FileID) > maxAwarenessFileIDLen {
				continue
			}
			payload, err := base64.StdEncoding.DecodeString(frame.Payload)
			if err != nil || len(payload) == 0 || len(payload) > maxAwarenessPayloadSize {
				continue
			}
			d.Realtime.PublishAwareness(vaultID, rsub, frame.FileID, payload)
		}
	}()

	ticker := time.NewTicker(wsHeartbeatInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			_ = conn.Close(websocket.StatusNormalClosure, "")
			return
		case ev, ok := <-sub.Ch:
			if !ok {
				// 慢消费者：Broker 已关闭本订阅通道，断开让客户端重连补齐。
				_ = conn.Close(websocket.StatusPolicyViolation, "slow consumer")
				return
			}
			if err := writeJSON(wsEvent{Type: "revision", eventJSON: eventToJSON(store.Event(ev))}); err != nil {
				return
			}
		case msg, ok := <-rsub.Ch:
			if !ok {
				// Broker 关闭（进程退出）或慢消费者被清理。
				_ = conn.Close(websocket.StatusGoingAway, "")
				return
			}
			switch msg.Kind {
			case realtime.KindAwareness:
				err := writeJSON(wsAwareness{
					Type:     realtime.KindAwareness,
					FileID:   msg.FileID,
					DeviceID: msg.DeviceID,
					Payload:  base64.StdEncoding.EncodeToString(msg.Payload),
				})
				if err != nil {
					return
				}
			case realtime.KindPresence:
				if err := writeJSON(wsPresence{Type: realtime.KindPresence, Devices: msg.Devices}); err != nil {
					return
				}
			}
		case <-ticker.C:
			if err := writeJSON(wsPing{Type: "ping"}); err != nil {
				return
			}
		}
	}
}

type wsEvent struct {
	Type string `json:"type"`
	eventJSON
}
