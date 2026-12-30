package httpapi

import (
	"sync"
	"time"
)

// DefaultRedeemPerMinute 是配对码兑换接口的默认每 IP 每分钟上限。
const DefaultRedeemPerMinute = 10

// Limiter 是按 key（通常是客户端 IP）计数的固定窗口限速器，用于配对码兑换等敏感接口。
type Limiter struct {
	mu      sync.Mutex
	max     int
	window  time.Duration
	now     func() time.Time
	buckets map[string]*bucket
}

type bucket struct {
	start time.Time
	count int
}

func NewLimiter(max int, window time.Duration, now func() time.Time) *Limiter {
	if now == nil {
		now = time.Now
	}
	return &Limiter{max: max, window: window, now: now, buckets: make(map[string]*bucket)}
}

// Allow 记录一次请求并返回是否放行。
func (l *Limiter) Allow(key string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	if len(l.buckets) > 1024 {
		l.sweepLocked(now)
	}
	b, ok := l.buckets[key]
	if !ok || now.Sub(b.start) >= l.window {
		b = &bucket{start: now}
		l.buckets[key] = b
	}
	if b.count >= l.max {
		return false
	}
	b.count++
	return true
}

func (l *Limiter) sweepLocked(now time.Time) {
	for k, b := range l.buckets {
		if now.Sub(b.start) >= l.window {
			delete(l.buckets, k)
		}
	}
}
