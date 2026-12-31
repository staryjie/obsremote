package httpapi

import (
	"database/sql"
	"errors"
	"net/http"

	"github.com/gin-gonic/gin"

	"obsremote/hub/internal/store"
)

// handlePutDeviceStatus 接收设备上报的同步状态（设备名、cursor、待上传数量、最近同步时间、最近错误、平台与版本）。
func (d Deps) handlePutDeviceStatus(c *gin.Context) {
	if d.Store == nil {
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	var req struct {
		Name           string `json:"name"`
		CursorSeq      int64  `json:"cursorSeq"`
		PendingUploads int    `json:"pendingUploads"`
		LastSyncAt     *int64 `json:"lastSyncAt"`
		LastError      string `json:"lastError"`
		Platform       string `json:"platform"`
		AppVersion     string `json:"appVersion"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		abortJSON(c, http.StatusBadRequest, "invalid_request")
		return
	}
	if req.PendingUploads < 0 || req.PendingUploads > 1_000_000 || req.CursorSeq < 0 {
		abortJSON(c, http.StatusBadRequest, "invalid_request")
		return
	}
	var lastSyncAt sql.NullInt64
	if req.LastSyncAt != nil && *req.LastSyncAt > 0 {
		lastSyncAt = sql.NullInt64{Int64: *req.LastSyncAt, Valid: true}
	}
	report := store.DeviceReport{
		Name:           req.Name,
		CursorSeq:      req.CursorSeq,
		PendingUploads: req.PendingUploads,
		LastSyncAt:     lastSyncAt,
		LastError:      req.LastError,
		Platform:       req.Platform,
		AppVersion:     req.AppVersion,
	}
	if _, err := store.ValidateDeviceReport(report); err != nil {
		abortJSON(c, http.StatusBadRequest, "invalid_request")
		return
	}
	deviceID := c.GetString(ctxKeyDeviceID)
	vaultID := c.GetString(ctxKeyVaultID)
	if err := d.Store.SaveDeviceStatus(vaultID, deviceID, report, d.Now().UnixMilli()); err != nil {
		if errors.Is(err, store.ErrNotFound) {
			abortJSON(c, http.StatusNotFound, "not_found")
			return
		}
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	c.JSON(http.StatusOK, gin.H{"ok": true})
}
