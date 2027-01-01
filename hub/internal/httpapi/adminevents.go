package httpapi

import (
	"net/http"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
)

const (
	// adminEventBuffer 是每个 SSE 连接的未读通知上限；满了丢弃（刷新是幂等的）。
	adminEventBuffer = 16
	// adminEventHeartbeat 是 SSE 心跳间隔，避免代理/浏览器空闲断连。
	adminEventHeartbeat = 15 * time.Second
)

// AdminEventBus 是管理页 SSE 的进程内广播器：服务端数据变更后通知所有已连接的管理页刷新。
// 事件不携带业务数据，页面收到后按当前视图自行重新获取；仅在单 Hub 实例内有效。
type AdminEventBus struct {
	mu      sync.Mutex
	clients map[chan struct{}]struct{}
	closed  chan struct{}
}

func NewAdminEventBus() *AdminEventBus {
	return &AdminEventBus{clients: make(map[chan struct{}]struct{}), closed: make(chan struct{})}
}

// Close 告知所有已连接的 SSE handler 退出（Hub 内部重启/优雅关闭时调用）。
// 关闭后 Notify 不再广播；重复调用安全。
func (b *AdminEventBus) Close() {
	if b == nil {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	select {
	case <-b.closed:
	default:
		close(b.closed)
	}
}

// Closed 返回在 Close 时关闭的信号通道。
func (b *AdminEventBus) Closed() <-chan struct{} {
	if b == nil {
		return nil
	}
	return b.closed
}

// Notify 通知所有连接有数据变更；不阻塞，慢客户端丢弃本次通知。
func (b *AdminEventBus) Notify() {
	if b == nil {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	for ch := range b.clients {
		select {
		case ch <- struct{}{}:
		default:
		}
	}
}

func (b *AdminEventBus) subscribe() (chan struct{}, func()) {
	ch := make(chan struct{}, adminEventBuffer)
	b.mu.Lock()
	b.clients[ch] = struct{}{}
	b.mu.Unlock()
	return ch, func() {
		b.mu.Lock()
		delete(b.clients, ch)
		b.mu.Unlock()
	}
}

// notifyAdminChanges 在任意写请求成功（2xx）后通知管理页刷新。
func (d Deps) notifyAdminChanges() gin.HandlerFunc {
	return func(c *gin.Context) {
		c.Next()
		switch c.Request.Method {
		case http.MethodGet, http.MethodHead, http.MethodOptions:
			return
		}
		if status := c.Writer.Status(); status >= 200 && status < 300 {
			d.AdminEvents.Notify()
		}
	}
}

// handleAdminEvents 是管理页的 SSE 端点（GET /admin/api/events）。
// 连接建立后先发送 ready 事件，随后在有变更时发送 change 事件，空闲时发送注释心跳。
func (d Deps) handleAdminEvents(c *gin.Context) {
	ch, unsubscribe := d.AdminEvents.subscribe()
	defer unsubscribe()
	closed := d.AdminEvents.Closed()

	w := c.Writer
	header := w.Header()
	header.Set("Content-Type", "text/event-stream; charset=utf-8")
	header.Set("Cache-Control", "no-cache")
	header.Set("Connection", "keep-alive")
	header.Set("X-Accel-Buffering", "no")
	c.Status(http.StatusOK)

	if _, err := w.Write([]byte("event: ready\ndata: {}\n\n")); err != nil {
		return
	}
	w.Flush()

	ticker := time.NewTicker(adminEventHeartbeat)
	defer ticker.Stop()
	for {
		select {
		case <-closed:
			return
		case <-c.Request.Context().Done():
			return
		case <-ticker.C:
			if _, err := w.Write([]byte(": ping\n\n")); err != nil {
				return
			}
			w.Flush()
		case <-ch:
			if _, err := w.Write([]byte("event: change\ndata: {}\n\n")); err != nil {
				return
			}
			w.Flush()
		}
	}
}
