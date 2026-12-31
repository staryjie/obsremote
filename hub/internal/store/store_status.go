package store

import (
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"
)

const (
	deviceNameMaxRunes = 64
	deviceErrorMaxLen  = 200
	devicePlatformMax  = 32
	deviceAppVerMax    = 64
)

// NormalizeDeviceName 规范化设备名：去首尾空白、不超过 64 个字符、不含控制字符。
func NormalizeDeviceName(raw string) (string, error) {
	name := strings.TrimSpace(raw)
	if utf8.RuneCountInString(name) > deviceNameMaxRunes {
		return "", ErrInvalidDeviceName
	}
	for _, r := range name {
		if r < 0x20 || r == 0x7f {
			return "", ErrInvalidDeviceName
		}
	}
	return name, nil
}

// DeviceReport 是设备状态上报的入参（只含计数、序号与错误码，不含文件路径或内容）。
type DeviceReport struct {
	Name           string
	CursorSeq      int64
	PendingUploads int
	LastSyncAt     sql.NullInt64
	LastError      string
	Platform       string
	AppVersion     string
}

// DeviceStatus 是设备最近一次上报的同步状态。
type DeviceStatus struct {
	DeviceID       string
	VaultID        string
	CursorSeq      int64
	PendingUploads int
	ReportedAt     int64
	LastSyncAt     sql.NullInt64
	LastError      string
	Platform       string
	AppVersion     string
}

// ValidateDeviceReport 校验并规范化上报字段，返回规范化后的值。
func ValidateDeviceReport(r DeviceReport) (DeviceReport, error) {
	name, err := NormalizeDeviceName(r.Name)
	if err != nil {
		return r, err
	}
	r.Name = name
	if r.CursorSeq < 0 || r.PendingUploads < 0 || r.PendingUploads > 1_000_000 {
		return r, errors.New("invalid device report counters")
	}
	if utf8.RuneCountInString(r.LastError) > deviceErrorMaxLen {
		return r, errors.New("last error too long")
	}
	if utf8.RuneCountInString(r.Platform) > devicePlatformMax {
		return r, errors.New("platform too long")
	}
	if utf8.RuneCountInString(r.AppVersion) > deviceAppVerMax {
		return r, errors.New("app version too long")
	}
	return r, nil
}

// SaveDeviceStatus 在一个事务里更新设备展示名并写入（或覆盖）设备状态。
// 设备不存在或不属于该 vault 返回 ErrNotFound。
func (s *Store) SaveDeviceStatus(vaultID, deviceID string, report DeviceReport, nowMs int64) error {
	r, err := ValidateDeviceReport(report)
	if err != nil {
		return err
	}
	tx, err := s.db.Begin()
	if err != nil {
		return fmt.Errorf("begin device status: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	res, err := tx.Exec(`UPDATE devices SET name = ? WHERE device_id = ? AND vault_id = ?`, r.Name, deviceID, vaultID)
	if err != nil {
		return fmt.Errorf("update device name: %w", err)
	}
	if n, err := res.RowsAffected(); err != nil {
		return fmt.Errorf("update device name rows: %w", err)
	} else if n == 0 {
		return ErrNotFound
	}
	if _, err := tx.Exec(`INSERT INTO device_status(device_id, vault_id, cursor_seq, pending_uploads, reported_at, last_sync_at, last_error, platform, app_version)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(device_id) DO UPDATE SET
			vault_id = excluded.vault_id,
			cursor_seq = excluded.cursor_seq,
			pending_uploads = excluded.pending_uploads,
			reported_at = excluded.reported_at,
			last_sync_at = excluded.last_sync_at,
			last_error = excluded.last_error,
			platform = excluded.platform,
			app_version = excluded.app_version`,
		deviceID, vaultID, r.CursorSeq, r.PendingUploads, nowMs, r.LastSyncAt, r.LastError, r.Platform, r.AppVersion); err != nil {
		return fmt.Errorf("upsert device status: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit device status: %w", err)
	}
	return nil
}

// ListDeviceStatuses 列出某 vault 的设备状态（按 device_id 索引）。
func (s *Store) ListDeviceStatuses(vaultID string) (map[string]DeviceStatus, error) {
	rows, err := s.db.Query(`SELECT device_id, vault_id, cursor_seq, pending_uploads, reported_at, last_sync_at, last_error, platform, app_version
		FROM device_status WHERE (? = '' OR vault_id = ?)`, vaultID, vaultID)
	if err != nil {
		return nil, fmt.Errorf("list device statuses: %w", err)
	}
	defer func() { _ = rows.Close() }()
	out := make(map[string]DeviceStatus)
	for rows.Next() {
		var st DeviceStatus
		if err := rows.Scan(&st.DeviceID, &st.VaultID, &st.CursorSeq, &st.PendingUploads, &st.ReportedAt,
			&st.LastSyncAt, &st.LastError, &st.Platform, &st.AppVersion); err != nil {
			return nil, fmt.Errorf("scan device status: %w", err)
		}
		out[st.DeviceID] = st
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("list device statuses: %w", err)
	}
	return out, nil
}

// VaultStats 是 vault 的聚合统计（管理界面状态用）。
type VaultStats struct {
	Files          int64
	Revisions      int64
	DocFiles       int64
	DocUpdates     int64
	DocSnapshots   int64
	BlobCount      int64
	BlobBytes      int64
	LatestSeq      int64
	LastActivityAt int64
}

// VaultStats 返回某 vault 的文件/修订/协同文档/blob/事件统计。
func (s *Store) VaultStats(vaultID string) (VaultStats, error) {
	var st VaultStats
	err := s.db.QueryRow(`SELECT
		(SELECT COUNT(*) FROM files WHERE vault_id = ?),
		(SELECT COUNT(*) FROM revisions WHERE vault_id = ?),
		(SELECT COUNT(DISTINCT file_id) FROM doc_updates WHERE vault_id = ?),
		(SELECT COUNT(*) FROM doc_updates WHERE vault_id = ?),
		(SELECT COUNT(*) FROM doc_snapshots WHERE vault_id = ?),
		(SELECT COUNT(*) FROM blobs WHERE vault_id = ?),
		(SELECT COALESCE(SUM(size), 0) FROM blobs WHERE vault_id = ?),
		(SELECT COALESCE(MAX(seq), 0) FROM events WHERE vault_id = ?),
		(SELECT COALESCE(MAX(created_at), 0) FROM (
			SELECT created_at FROM events WHERE vault_id = ?
			UNION ALL SELECT created_at FROM doc_updates WHERE vault_id = ?
			UNION ALL SELECT created_at FROM doc_snapshots WHERE vault_id = ?
			UNION ALL SELECT created_at FROM revisions WHERE vault_id = ?
			UNION ALL SELECT created_at FROM files WHERE vault_id = ?
			UNION ALL SELECT created_at FROM blobs WHERE vault_id = ?
		))`,
		vaultID, vaultID, vaultID, vaultID, vaultID, vaultID, vaultID, vaultID,
		vaultID, vaultID, vaultID, vaultID, vaultID, vaultID,
	).Scan(&st.Files, &st.Revisions, &st.DocFiles, &st.DocUpdates, &st.DocSnapshots,
		&st.BlobCount, &st.BlobBytes, &st.LatestSeq, &st.LastActivityAt)
	if err != nil {
		return st, fmt.Errorf("vault stats: %w", err)
	}
	return st, nil
}
