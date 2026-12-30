package store

import "fmt"

// Event 是事件日志中的一条事件（供客户端按游标补齐）。
type Event struct {
	Seq       int64
	VaultID   string
	Kind      string
	FileID    *string
	RevID     *string
	DeviceID  *string
	UpdateID  *string
	CreatedAt int64
}

// EventsPage 是事件列表与游标信息。
type EventsPage struct {
	Events         []Event
	LastSeq        int64
	ResyncRequired bool
}

const (
	defaultEventListLimit = 100
	maxEventListLimit     = 500
)

// MaxEventSeq 返回某个 vault 当前最大事件序号（无事件时为 0）。
func (s *Store) MaxEventSeq(vaultID string) (int64, error) {
	var maxSeq int64
	if err := s.db.QueryRow(`SELECT COALESCE(MAX(seq), 0) FROM events WHERE vault_id = ?`, vaultID).Scan(&maxSeq); err != nil {
		return 0, fmt.Errorf("max event seq: %w", err)
	}
	return maxSeq, nil
}

// ListEvents 返回 since 之后按 seq 升序的事件。
// 游标失效判据：since>0、since<maxSeq，且本 vault 已不存在 seq==since 的事件（被 GC 清理）。
// events.seq 是全局 AUTOINCREMENT（跨 vault 有空洞），不能靠大小推断缺口。
func (s *Store) ListEvents(vaultID string, since int64, limit int) (EventsPage, error) {
	if limit <= 0 {
		limit = defaultEventListLimit
	}
	if limit > maxEventListLimit {
		limit = maxEventListLimit
	}

	maxSeq, err := s.MaxEventSeq(vaultID)
	if err != nil {
		return EventsPage{}, err
	}
	page := EventsPage{Events: []Event{}, LastSeq: since}

	if since > 0 && since < maxSeq {
		var count int
		if err := s.db.QueryRow(`SELECT COUNT(*) FROM events WHERE vault_id = ? AND seq = ?`, vaultID, since).Scan(&count); err != nil {
			return EventsPage{}, fmt.Errorf("check event cursor: %w", err)
		}
		page.ResyncRequired = count == 0
	}

	rows, err := s.db.Query(`SELECT seq, vault_id, kind, file_id, rev_id, device_id, update_id, created_at
		FROM events WHERE vault_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`, vaultID, since, limit)
	if err != nil {
		return EventsPage{}, fmt.Errorf("list events: %w", err)
	}
	defer func() { _ = rows.Close() }()

	events := make([]Event, 0, 8)
	for rows.Next() {
		var ev Event
		if err := rows.Scan(&ev.Seq, &ev.VaultID, &ev.Kind, &ev.FileID, &ev.RevID, &ev.DeviceID, &ev.UpdateID, &ev.CreatedAt); err != nil {
			return EventsPage{}, fmt.Errorf("scan event: %w", err)
		}
		events = append(events, ev)
	}
	if err := rows.Err(); err != nil {
		return EventsPage{}, fmt.Errorf("list events: %w", err)
	}

	page.Events = events
	if len(events) > 0 {
		page.LastSeq = events[len(events)-1].Seq
	} else {
		page.LastSeq = maxSeq
	}
	return page, nil
}
