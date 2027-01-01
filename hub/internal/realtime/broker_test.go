package realtime

import (
	"testing"
	"time"
)

func drainUntilClosed(t *testing.T, ch chan Message) []Message {
	t.Helper()
	var msgs []Message
	deadline := time.After(2 * time.Second)
	for {
		select {
		case m, ok := <-ch:
			if !ok {
				return msgs
			}
			msgs = append(msgs, m)
		case <-deadline:
			t.Fatalf("subscription channel not closed; drained %+v", msgs)
			return msgs
		}
	}
}

func TestDisconnectDeviceClosesSubscriptionsAndBroadcasts(t *testing.T) {
	b := NewBroker()
	subA, devices, cancelA := b.Subscribe("v1", "d1")
	defer cancelA()
	if len(devices) != 1 || devices[0] != "d1" {
		t.Fatalf("initial devices = %v", devices)
	}
	subB, _, cancelB := b.Subscribe("v1", "d2")
	defer cancelB()

	// d2 加入时 d1 收到含两台设备的 presence。
	select {
	case msg := <-subA.Ch:
		if msg.Kind != KindPresence || len(msg.Devices) != 2 {
			t.Fatalf("presence on join = %+v", msg)
		}
	case <-time.After(time.Second):
		t.Fatal("no presence on join")
	}

	b.DisconnectDevice("v1", "d1")

	// d1 的连接通道被关闭，且它的订阅被移除。
	if msgs := drainUntilClosed(t, subA.Ch); len(msgs) != 0 {
		t.Fatalf("unexpected messages to d1 = %+v", msgs)
	}
	if got := b.Devices("v1"); len(got) != 1 || got[0] != "d2" {
		t.Fatalf("devices after disconnect = %v", got)
	}
	// d2 收到在线列表只剩自己的 presence。
	select {
	case msg := <-subB.Ch:
		if msg.Kind != KindPresence || len(msg.Devices) != 1 || msg.Devices[0] != "d2" {
			t.Fatalf("presence after disconnect = %+v", msg)
		}
	case <-time.After(time.Second):
		t.Fatal("no presence after disconnect")
	}

	// 重复断开不 panic。
	b.DisconnectDevice("v1", "d1")
	b.DisconnectDevice("v1", "missing")
	cancelB()
}
