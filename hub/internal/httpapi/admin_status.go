package httpapi

import (
	"errors"
	"net/http"

	"github.com/gin-gonic/gin"

	"obsremote/hub/internal/store"
)

// deviceStatusLabel 计算设备状态标签：revoked 优先，其次 expired、disabled。
func deviceStatusLabel(it store.Device, nowMS int64, ttlDays int) string {
	if it.RevokedAt.Valid {
		return "revoked"
	}
	if ttlDays > 0 && it.ExpiresAt.Valid && it.ExpiresAt.Int64 <= nowMS {
		return "expired"
	}
	if it.DisabledAt.Valid {
		return "disabled"
	}
	return "active"
}

// handleAdminVaultStatus 返回单个 vault 的完整状态：在线设备、同步进度、存储统计等。
func (d Deps) handleAdminVaultStatus(c *gin.Context) {
	if d.Store == nil {
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	vaultID := c.Param("vault_id")
	v, err := d.Store.GetVault(vaultID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			abortJSON(c, http.StatusNotFound, "vault_not_found")
			return
		}
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	stats, err := d.Store.VaultStats(vaultID)
	if err != nil {
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	devices, err := d.Store.ListDevices(vaultID)
	if err != nil {
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	statuses, err := d.Store.ListDeviceStatuses(vaultID)
	if err != nil {
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	var onlineIDs []string
	if d.Realtime != nil {
		onlineIDs = d.Realtime.Devices(vaultID)
	}
	if onlineIDs == nil {
		onlineIDs = []string{}
	}
	onlineSet := make(map[string]bool, len(onlineIDs))
	for _, id := range onlineIDs {
		onlineSet[id] = true
	}
	nowMS := d.adminNow().UnixMilli()
	devOut := make([]gin.H, 0, len(devices))
	pendingDevices := 0
	for _, it := range devices {
		st := statuses[it.DeviceID]
		status := deviceStatusLabel(it, nowMS, d.DeviceTokenTTLDays)
		lag := int64(0)
		if stats.LatestSeq > st.CursorSeq {
			lag = stats.LatestSeq - st.CursorSeq
		}
		if status == "active" && st.ReportedAt > 0 && (lag > 0 || st.PendingUploads > 0) {
			pendingDevices++
		}
		devOut = append(devOut, gin.H{
			"deviceId":       it.DeviceID,
			"name":           it.Name,
			"status":         status,
			"online":         onlineSet[it.DeviceID],
			"createdAt":      timeMillisJSON(it.CreatedAt),
			"lastSeenAt":     nullableMillisJSON(it.LastSeenAt.Valid, it.LastSeenAt.Int64),
			"revokedAt":      nullableMillisJSON(it.RevokedAt.Valid, it.RevokedAt.Int64),
			"expiresAt":      nullableMillisJSON(it.ExpiresAt.Valid, it.ExpiresAt.Int64),
			"cursorSeq":      st.CursorSeq,
			"pendingUploads": st.PendingUploads,
			"lag":            lag,
			"lastSyncAt":     nullableMillisJSON(st.LastSyncAt.Valid, st.LastSyncAt.Int64),
			"lastError":      st.LastError,
			"reportedAt":     nullableMillisJSON(st.ReportedAt > 0, st.ReportedAt),
			"platform":       st.Platform,
			"appVersion":     st.AppVersion,
		})
	}
	c.JSON(http.StatusOK, gin.H{
		"vault": gin.H{
			"vaultId":     v.VaultID,
			"name":        v.Name,
			"createdAt":   timeMillisJSON(v.CreatedAt),
			"keySet":      v.HasKey(),
			"crdtEnabled": v.CrdtEnabled,
		},
		"online": gin.H{
			"count":     len(onlineIDs),
			"deviceIds": onlineIDs,
		},
		"stats": gin.H{
			"files":          stats.Files,
			"revisions":      stats.Revisions,
			"docFiles":       stats.DocFiles,
			"docUpdates":     stats.DocUpdates,
			"docSnapshots":   stats.DocSnapshots,
			"blobCount":      stats.BlobCount,
			"blobBytes":      stats.BlobBytes,
			"latestSeq":      stats.LatestSeq,
			"lastActivityAt": nullableMillisJSON(stats.LastActivityAt > 0, stats.LastActivityAt),
			"pendingDevices": pendingDevices,
		},
		"devices": devOut,
	})
}
