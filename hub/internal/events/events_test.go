package events

import (
	"testing"
	"time"
)

func TestPublishToSubscribers(t *testing.T) {
	b := NewBroker()
	defer b.Close()

	sub1, cancel1 := b.Subscribe("v1")
	defer cancel1()
	sub2, cancel2 := b.Subscribe("v2")
	defer cancel2()

	b.Publish("v1", Event{Seq: 1, VaultID: "v1", Kind: "revision"})

	select {
	case ev := <-sub1.Ch:
		if ev.Seq != 1 || ev.VaultID != "v1" {
			t.Fatalf("sub1 event = %+v", ev)
		}
	case <-time.After(time.Second):
		t.Fatal("sub1 did not receive event")
	}

	select {
	case ev := <-sub2.Ch:
		t.Fatalf("sub2 got event from other vault: %+v", ev)
	default:
	}
}

func TestPublishReachesEverySubscriberOfSameVault(t *testing.T) {
	b := NewBroker()
	defer b.Close()

	subA, cancelA := b.Subscribe("v1")
	defer cancelA()
	subB, cancelB := b.Subscribe("v1")
	defer cancelB()

	b.Publish("v1", Event{Seq: 3, VaultID: "v1", Kind: "revision"})

	for name, sub := range map[string]*Subscription{"A": subA, "B": subB} {
		select {
		case ev := <-sub.Ch:
			if ev.Seq != 3 {
				t.Fatalf("%s event = %+v", name, ev)
			}
		case <-time.After(time.Second):
			t.Fatalf("%s did not receive event", name)
		}
	}
}

func TestSlowSubscriberIsClosedWithoutBlocking(t *testing.T) {
	b := NewBroker()
	defer b.Close()

	sub, cancel := b.Subscribe("v1")
	defer cancel()

	done := make(chan struct{})
	go func() {
		for i := 0; i < subscriberBuffer+5; i++ {
			b.Publish("v1", Event{Seq: int64(i), VaultID: "v1", Kind: "revision"})
		}
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("Publish blocked on a slow subscriber")
	}

	// 通道已满被关闭（或至少已移除）：排空后应看到关闭。
	for range sub.Ch {
	}
}

func TestCancelSubscriptionAndCloseBroker(t *testing.T) {
	b := NewBroker()
	sub, cancel := b.Subscribe("v1")
	cancel()
	cancel() // 幂等
	select {
	case _, ok := <-sub.Ch:
		if ok {
			t.Fatal("channel should be closed after cancel")
		}
	default:
	}

	sub2, _ := b.Subscribe("v1")
	b.Publish("v1", Event{Seq: 7})
	if ev := <-sub2.Ch; ev.Seq != 7 {
		t.Fatalf("event = %+v", ev)
	}
	b.Close()
	b.Publish("v1", Event{Seq: 8})
	select {
	case ev, ok := <-sub2.Ch:
		if ok {
			t.Fatalf("got event after Close: %+v", ev)
		}
	default:
		// 关闭也可能在排空后立即可见；再读一次确认最终关闭。
		if _, ok := <-sub2.Ch; ok {
			t.Fatal("channel should be closed after Broker.Close")
		}
	}
	// 关闭后订阅返回已关闭通道。
	sub3, _ := b.Subscribe("v1")
	if _, ok := <-sub3.Ch; ok {
		t.Fatal("new subscription after Close should be closed")
	}
}
