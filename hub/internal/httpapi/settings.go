package httpapi

import (
	"errors"
	"net/http"

	"github.com/gin-gonic/gin"

	"obsremote/hub/internal/store"
)

// handleGetVaultSettings 返回 vault 级共享设置（协同编辑开关等）。设备令牌鉴权，只能读自己所属的 vault。
func (d Deps) handleGetVaultSettings(c *gin.Context) {
	if !d.checkVault(c) {
		return
	}
	v, err := d.Store.GetVault(c.Param("vault_id"))
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			abortJSON(c, http.StatusNotFound, "not_found")
			return
		}
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	c.JSON(http.StatusOK, gin.H{"crdtEnabled": v.CrdtEnabled})
}

// handlePutVaultSettings 更新 vault 级共享设置；目前只有 crdtEnabled 一项，写入后所有设备共享。
func (d Deps) handlePutVaultSettings(c *gin.Context) {
	if !d.checkVault(c) {
		return
	}
	var req struct {
		CrdtEnabled *bool `json:"crdtEnabled"`
	}
	if err := c.ShouldBindJSON(&req); err != nil || req.CrdtEnabled == nil {
		abortJSON(c, http.StatusBadRequest, "invalid_request")
		return
	}
	if err := d.Store.SetVaultCrdtEnabled(c.Param("vault_id"), *req.CrdtEnabled); err != nil {
		if errors.Is(err, store.ErrNotFound) {
			abortJSON(c, http.StatusNotFound, "not_found")
			return
		}
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	c.JSON(http.StatusOK, gin.H{"crdtEnabled": *req.CrdtEnabled})
}
