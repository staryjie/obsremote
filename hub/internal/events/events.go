// Package events 提供内存事件广播：修订提交后向同一 vault 的 WebSocket 订阅者推送。
package events

import "sync"

// Event 是推送给订阅者的事件（不含密文内容）。
type Event struct {
	Seq       int64
	VaultID   string
	Kind      string
	FileID    *string
	RevID     *string
	DeviceID  *string
	CreatedAt int64
}

// Subscription 是一个订阅通道。取消订阅后 Ch 会被关闭。
type Subscription struct {
	Ch <-chan Event
	ch chan Event

	broker  *Broker
	vaultID string
	key     *subscriptionKey
	closed  bool
}

type subscriptionKey struct{}

const subscriberBuffer = 64

// Broker 按 vault 维护订阅者集合；Publish 非阻塞，慢订阅者的通道会被关闭。
type Broker struct {
	mu     sync.Mutex
	subs   map[string]map[*subscriptionKey]*Subscription
	closed bool
}

// NewBroker 返回一个可用的 Broker。
func NewBroker() *Broker {
	return &Broker{subs: make(map[string]map[*subscriptionKey]*Subscription)}
}

// Subscribe 订阅某个 vault 的事件。返回的 cancel 可多次调用。
func (b *Broker) Subscribe(vaultID string) (*Subscription, func()) {
	key := &subscriptionKey{}
	ch := make(chan Event, subscriberBuffer)
	sub := &Subscription{Ch: ch, ch: ch, broker: b, vaultID: vaultID, key: key}

	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		close(ch)
		return sub, func() {}
	}
	if b.subs[vaultID] == nil {
		b.subs[vaultID] = make(map[*subscriptionKey]*Subscription)
	}
	b.subs[vaultID][key] = sub
	b.mu.Unlock()

	return sub, func() {
		b.mu.Lock()
		defer b.mu.Unlock()
		b.removeLocked(sub)
	}
}

func (b *Broker) removeLocked(sub *Subscription) {
	if sub.closed {
		return
	}
	sub.closed = true
	if m := b.subs[sub.vaultID]; m != nil {
		delete(m, sub.key)
		if len(m) == 0 {
			delete(b.subs, sub.vaultID)
		}
	}
	close(sub.ch)
}

// Publish 向 vaultID 的所有订阅者投递事件。通道满的订阅者会被关闭并移除。
func (b *Broker) Publish(vaultID string, ev Event) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed {
		return
	}
	for _, sub := range b.subs[vaultID] {
		select {
		case sub.ch <- ev:
		default:
			// 慢消费者：关闭通道，让 WebSocket 写循环退出并断开连接。
			b.removeLocked(sub)
		}
	}
}

// Close 关闭 Broker，所有订阅通道随之关闭。
func (b *Broker) Close() {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed {
		return
	}
	b.closed = true
	for _, m := range b.subs {
		for _, sub := range m {
			b.removeLocked(sub)
		}
	}
	b.subs = nil
}
