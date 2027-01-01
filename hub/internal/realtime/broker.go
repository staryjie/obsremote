// Package realtime 提供协同编辑的在线状态与 Yjs awareness 广播。
//
// 该层完全在内存中，不做持久化：awareness 载荷由插件端加密，Hub 只负责
// 在同一个 vault 的已连接设备之间转发；在线设备列表也由本包维护。
package realtime

import (
	"sort"
	"sync"
)

const (
	// KindAwareness 是协同光标/用户状态帧（加密载荷）。
	KindAwareness = "awareness"
	// KindPresence 是在线设备列表帧。
	KindPresence = "presence"
)

// Message 是 Broker 内部分发给订阅通道的消息。
type Message struct {
	Kind     string
	DeviceID string
	FileID   string
	Payload  []byte
	Devices  []string
}

// Subscription 表示一条 WebSocket 连接的订阅；Ch 关闭表示连接该退出。
type Subscription struct {
	Ch       chan Message
	vaultID  string
	deviceID string
	closed   bool
	broker   *Broker
}

// Broker 是在线状态与 awareness 的进程内广播器。nil 安全不需要支持。
type Broker struct {
	mu      sync.Mutex
	subs    map[string]map[*Subscription]struct{}
	devices map[string]map[string]int
	closed  bool
}

// NewBroker 创建广播器。
func NewBroker() *Broker {
	return &Broker{
		subs:    make(map[string]map[*Subscription]struct{}),
		devices: make(map[string]map[string]int),
	}
}

// Subscribe 注册一条连接。返回订阅、当前在线设备快照（含自己）、取消函数。
// 新连接加入时，会向同一 vault 的其他订阅广播 presence 帧。
func (b *Broker) Subscribe(vaultID, deviceID string) (*Subscription, []string, func()) {
	sub := &Subscription{
		Ch:       make(chan Message, 64),
		vaultID:  vaultID,
		deviceID: deviceID,
		broker:   b,
	}

	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		close(sub.Ch)
		return sub, nil, func() {}
	}
	if b.subs[vaultID] == nil {
		b.subs[vaultID] = make(map[*Subscription]struct{})
	}
	b.subs[vaultID][sub] = struct{}{}
	if b.devices[vaultID] == nil {
		b.devices[vaultID] = make(map[string]int)
	}
	b.devices[vaultID][deviceID]++
	devices := deviceListLocked(b.devices[vaultID])
	presence := Message{Kind: KindPresence, Devices: devices}
	for other := range b.subs[vaultID] {
		if other == sub {
			continue
		}
		deliver(other, presence)
	}
	b.mu.Unlock()

	var once sync.Once
	cancel := func() {
		once.Do(func() {
			b.mu.Lock()
			defer b.mu.Unlock()
			if b.closed {
				return
			}
			if sub.closed {
				return
			}
			sub.closed = true
			if set := b.subs[vaultID]; set != nil {
				delete(set, sub)
				if len(set) == 0 {
					delete(b.subs, vaultID)
				}
			}
			if counts := b.devices[vaultID]; counts != nil {
				counts[deviceID]--
				if counts[deviceID] <= 0 {
					delete(counts, deviceID)
					if len(counts) == 0 {
						delete(b.devices, vaultID)
					}
				}
			}
			devices := deviceListLocked(b.devices[vaultID])
			presence := Message{Kind: KindPresence, Devices: devices}
			for other := range b.subs[vaultID] {
				deliver(other, presence)
			}
			close(sub.Ch)
		})
	}
	return sub, devices, cancel
}

// PublishAwareness 把一条 awareness 帧转发给同一 vault 内、除发送者外的订阅。
func (b *Broker) PublishAwareness(vaultID string, from *Subscription, fileID string, payload []byte) {
	if from == nil {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed {
		return
	}
	msg := Message{
		Kind:     KindAwareness,
		DeviceID: from.deviceID,
		FileID:   fileID,
		Payload:  payload,
	}
	for sub := range b.subs[vaultID] {
		if sub == from {
			continue
		}
		deliver(sub, msg)
	}
}

// Devices 返回 vault 当前在线设备 ID（排序后）。
func (b *Broker) Devices(vaultID string) []string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return deviceListLocked(b.devices[vaultID])
}

// DisconnectDevice 关闭某设备在 vault 内的全部订阅，用于禁用/吊销/删除设备后立即断开在线连接。
func (b *Broker) DisconnectDevice(vaultID, deviceID string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed {
		return
	}
	set := b.subs[vaultID]
	if set == nil {
		return
	}
	removed := 0
	for sub := range set {
		if sub.deviceID != deviceID || sub.closed {
			continue
		}
		sub.closed = true
		delete(set, sub)
		close(sub.Ch)
		removed++
	}
	if removed == 0 {
		return
	}
	if len(set) == 0 {
		delete(b.subs, vaultID)
	}
	if counts := b.devices[vaultID]; counts != nil {
		delete(counts, deviceID)
		if len(counts) == 0 {
			delete(b.devices, vaultID)
		}
	}
	presence := Message{Kind: KindPresence, Devices: deviceListLocked(b.devices[vaultID])}
	for other := range set {
		deliver(other, presence)
	}
}

// Close 关闭全部订阅通道。
func (b *Broker) Close() {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed {
		return
	}
	b.closed = true
	for _, set := range b.subs {
		for sub := range set {
			if !sub.closed {
				sub.closed = true
				close(sub.Ch)
			}
		}
	}
	b.subs = make(map[string]map[*Subscription]struct{})
	b.devices = make(map[string]map[string]int)
}

// deliver 非阻塞投递；通道满时丢弃该帧（ephemeral 数据可丢，下次状态变化会补齐）。
func deliver(sub *Subscription, msg Message) {
	select {
	case sub.Ch <- msg:
	default:
	}
}

func deviceListLocked(counts map[string]int) []string {
	devices := make([]string, 0, len(counts))
	for id, n := range counts {
		if n > 0 {
			devices = append(devices, id)
		}
	}
	sort.Strings(devices)
	return devices
}
