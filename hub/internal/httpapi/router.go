// Package httpapi 提供 Hub 的 HTTP 路由。
package httpapi

import (
	"database/sql"
	"encoding/base64"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"go.uber.org/zap"

	"obsremote/hub/internal/auth"
	"obsremote/hub/internal/blob"
	"obsremote/hub/internal/events"
	"obsremote/hub/internal/realtime"
	"obsremote/hub/internal/store"
)

const (
	ctxKeyDeviceID = "obsremote.device_id"
	ctxKeyVaultID  = "obsremote.vault_id"

	defaultRedeemWindow = time.Minute

	minKdfMemKib = 8 * 1024
	maxKdfMemKib = 4 * 1024 * 1024
	maxKdfOps    = 100
	saltBytes    = 16
	minWrapped   = 42 // version+alg+nonce+tag
	maxWrapped   = 1024
)

type Deps struct {
	Version       string
	Logger        *zap.Logger
	Store         *store.Store
	Blob          *blob.Store
	MaxBlobBytes  int64
	Now           func() time.Time
	RedeemLimiter *Limiter
	// Broker 是进程内事件广播（M3）；nil 时 WS 端点返回 500。
	Broker *events.Broker
	// Realtime 是协同在线状态与 awareness 广播；nil 时 NewRouter 自动创建。
	Realtime *realtime.Broker
	// Tickets 是 WebSocket 一次性 ticket 存储；nil 时 NewRouter 自动创建。
	Tickets *TicketStore
	// AdminEvents 是管理页 SSE 的变更广播器；nil 时 NewRouter 自动创建。
	AdminEvents *AdminEventBus
	// 管理 Web 界面（M7）：AdminToken 为空时整个管理面（/admin/ 与 /admin/api/）为 404。
	AdminToken        string
	AdminSessions     *AdminSessions
	AdminLoginLimiter *Limiter
	// DataDir 是数据目录（备份接口写入 data/backups）。
	DataDir            string
	PairingTTLSeconds  int
	DeviceTokenTTLDays int
	// BackupKeepDays / BackupKeepMax 是 data/backups 的自动清理策略（<=0 表示不限制），供管理页展示。
	BackupKeepDays int
	BackupKeepMax  int
	Retention      store.RetentionPolicy
	EventsPolicy   store.EventsPolicy
	// RequestRestart 在管理页提交恢复请求后调用，通知宿主进程做内部重启（返回 202 之后）。
	// 为 nil 时恢复请求仍需外部重启 Hub 才会执行。
	RequestRestart func()
}

// NewRouter 构建路由。M1 提供健康检查、配对兑换与 vault 密钥读取/写入。
func NewRouter(d Deps) *gin.Engine {
	if d.Now == nil {
		d.Now = time.Now
	}
	if d.Logger == nil {
		d.Logger = zap.NewNop()
	}
	if d.RedeemLimiter == nil {
		d.RedeemLimiter = NewLimiter(DefaultRedeemPerMinute, defaultRedeemWindow, d.Now)
	}
	if d.Tickets == nil {
		d.Tickets = NewTicketStore(wsTicketTTL, d.Now)
	}
	if d.Realtime == nil {
		d.Realtime = realtime.NewBroker()
	}
	if d.AdminLoginLimiter == nil {
		d.AdminLoginLimiter = NewLimiter(adminLoginPerMinute, time.Minute, d.Now)
	}
	if d.AdminEvents == nil {
		d.AdminEvents = NewAdminEventBus()
	}
	gin.SetMode(gin.ReleaseMode)
	r := gin.New()
	r.Use(requestID(), accessLog(d.Logger), recovery(d.Logger))
	// 写请求成功后通知管理页刷新（SSE）。
	r.Use(d.notifyAdminChanges())

	r.GET("/healthz", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{
			"status":          "ok",
			"version":         d.Version,
			"protocolVersion": 1,
		})
	})

	// /readyz 检查数据库连通性，供编排系统判断是否可以把流量切进来。
	r.GET("/readyz", func(c *gin.Context) {
		if d.Store == nil {
			c.JSON(http.StatusServiceUnavailable, gin.H{"status": "unavailable"})
			return
		}
		if err := d.Store.Ping(c.Request.Context()); err != nil {
			c.JSON(http.StatusServiceUnavailable, gin.H{"status": "unavailable"})
			return
		}
		c.JSON(http.StatusOK, gin.H{"status": "ok"})
	})

	api := r.Group("/api/v1")
	api.POST("/pair/redeem", d.handleRedeem)

	// 设备自身上报同步状态（设备名、cursor、待上传数量、最近错误等）。
	self := api.Group("/devices/self")
	self.Use(d.requireDevice())
	self.PUT("/status", d.handlePutDeviceStatus)

	vaults := api.Group("/vaults/:vault_id")
	vaults.Use(d.requireDevice())
	vaults.GET("/key", d.handleGetKey)
	vaults.PUT("/key", d.handlePutKey)
	// vault 级共享设置（协同编辑开关），所有设备读取同一份。
	vaults.GET("/settings", d.handleGetVaultSettings)
	vaults.PUT("/settings", d.handlePutVaultSettings)
	vaults.POST("/revisions", d.handlePutRevision)
	vaults.GET("/files", d.handleListFiles)
	vaults.GET("/files/:file_id", d.handleGetFileHeads)
	vaults.GET("/revisions", d.handleListRevisions)
	vaults.PUT("/blobs/:blob_id", d.handlePutBlob)
	vaults.HEAD("/blobs/:blob_id", d.handleHeadBlob)
	vaults.GET("/blobs/:blob_id", d.handleGetBlob)
	vaults.GET("/events", d.handleListEvents)
	vaults.POST("/ws-ticket", d.handleCreateWSTicket)
	// M8：笔记级 CRDT 文档（文件级端点，需该文件已有 files 行）。
	files := vaults.Group("/files/:file_id")
	files.GET("/doc", d.handleGetDoc)
	files.POST("/doc", d.handleInitDoc)
	files.GET("/updates", d.handleListDocUpdates)
	files.POST("/updates", d.handlePutDocUpdate)
	files.POST("/snapshots", d.handleAddDocSnapshot)
	// WS 用一次性 ticket 鉴权（浏览器 WebSocket 无法带 Bearer 头），不走 requireDevice。
	api.GET("/vaults/:vault_id/events/ws", d.handleEventsWS)

	d.registerAdmin(r)

	r.NoRoute(func(c *gin.Context) {
		c.JSON(http.StatusNotFound, gin.H{"error": "not_implemented"})
	})

	return r
}

func abortJSON(c *gin.Context, status int, code string) {
	c.AbortWithStatusJSON(status, gin.H{"error": code})
}

// requireDevice 校验设备令牌（Bearer），并记录设备与所属 vault。
func (d Deps) requireDevice() gin.HandlerFunc {
	return func(c *gin.Context) {
		header := c.GetHeader("Authorization")
		const prefix = "Bearer "
		if !strings.HasPrefix(header, prefix) {
			abortJSON(c, http.StatusUnauthorized, "unauthorized")
			return
		}
		token := strings.TrimSpace(strings.TrimPrefix(header, prefix))
		if token == "" || d.Store == nil {
			abortJSON(c, http.StatusUnauthorized, "unauthorized")
			return
		}
		dev, err := d.Store.FindDeviceByTokenHash(auth.HashToken(token))
		if err != nil {
			abortJSON(c, http.StatusUnauthorized, "unauthorized")
			return
		}
		if dev.RevokedAt.Valid {
			abortJSON(c, http.StatusUnauthorized, "device_revoked")
			return
		}
		if dev.DisabledAt.Valid {
			abortJSON(c, http.StatusUnauthorized, "device_disabled")
			return
		}
		if d.DeviceTokenTTLDays > 0 && dev.ExpiresAt.Valid {
			nowMS := d.Now().UnixMilli()
			ttlMS := int64(d.DeviceTokenTTLDays) * 24 * 60 * 60 * 1000
			if dev.ExpiresAt.Int64 <= nowMS {
				abortJSON(c, http.StatusUnauthorized, "token_expired")
				return
			}
			if dev.ExpiresAt.Int64-nowMS < ttlMS/2 {
				if _, err := d.Store.SetDeviceExpiry(dev.DeviceID, sql.NullInt64{Int64: nowMS + ttlMS, Valid: true}); err != nil {
					d.Logger.Warn("renew device token expiry failed", zap.Error(err))
				}
			}
		}
		// 记录设备最近出现时间；同一设备每分钟最多写一次，避免每个请求都写库。
		nowMS := d.Now().UnixMilli()
		if !dev.LastSeenAt.Valid || nowMS-dev.LastSeenAt.Int64 >= 60_000 {
			if err := d.Store.TouchDevice(dev.DeviceID, nowMS); err != nil {
				d.Logger.Warn("touch device failed", zap.Error(err))
			}
		}
		c.Set(ctxKeyDeviceID, dev.DeviceID)
		c.Set(ctxKeyVaultID, dev.VaultID)
		c.Next()
	}
}

func (d Deps) handleRedeem(c *gin.Context) {
	if !d.RedeemLimiter.Allow(c.ClientIP()) {
		abortJSON(c, http.StatusTooManyRequests, "rate_limited")
		return
	}
	var req struct {
		Code string `json:"code"`
	}
	if err := c.ShouldBindJSON(&req); err != nil || strings.TrimSpace(req.Code) == "" {
		abortJSON(c, http.StatusBadRequest, "invalid_request")
		return
	}
	if d.Store == nil {
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	nowMS := d.Now().UnixMilli()
	vaultID, err := d.Store.ConsumePairingCode(auth.HashCode(req.Code), nowMS)
	if err != nil {
		if errors.Is(err, store.ErrInvalidCode) {
			abortJSON(c, http.StatusUnauthorized, "invalid_code")
			return
		}
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	token, tokenHash, err := auth.GenerateDeviceToken()
	if err != nil {
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	deviceID := uuid.NewString()
	var expiresAt sql.NullInt64
	if d.DeviceTokenTTLDays > 0 {
		expiresAt = sql.NullInt64{Int64: nowMS + int64(d.DeviceTokenTTLDays)*24*60*60*1000, Valid: true}
	}
	if err := d.Store.CreateDevice(deviceID, vaultID, tokenHash, nowMS, expiresAt); err != nil {
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"vaultId":  vaultID,
		"deviceId": deviceID,
		"token":    token,
	})
}

func (d Deps) checkVault(c *gin.Context) bool {
	if d.Store == nil {
		abortJSON(c, http.StatusInternalServerError, "internal")
		return false
	}
	if c.GetString(ctxKeyVaultID) != c.Param("vault_id") {
		abortJSON(c, http.StatusForbidden, "forbidden")
		return false
	}
	return true
}

func (d Deps) handleGetKey(c *gin.Context) {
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
	if !v.HasKey() {
		abortJSON(c, http.StatusNotFound, "no_key")
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"kdfAlg":     v.KdfAlg.String,
		"kdfOps":     v.KdfOps.Int64,
		"kdfMemKib":  v.KdfMemKib.Int64,
		"kdfSalt":    base64.StdEncoding.EncodeToString(v.KdfSalt),
		"wrappedKey": base64.StdEncoding.EncodeToString(v.WrappedKey),
		"wrappedVer": v.WrappedVer,
		"keyVersion": v.KeyVersion,
	})
}

func (d Deps) handlePutKey(c *gin.Context) {
	if !d.checkVault(c) {
		return
	}
	var req struct {
		KdfAlg     string `json:"kdfAlg"`
		KdfOps     int    `json:"kdfOps"`
		KdfMemKib  int    `json:"kdfMemKib"`
		KdfSalt    string `json:"kdfSalt"`
		WrappedKey string `json:"wrappedKey"`
		WrappedVer int    `json:"wrappedVer"`
		KeyVersion int    `json:"keyVersion"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		abortJSON(c, http.StatusBadRequest, "invalid_request")
		return
	}
	if req.KdfAlg != "argon2id13" || req.KdfOps < 1 || req.KdfOps > maxKdfOps ||
		req.KdfMemKib < minKdfMemKib || req.KdfMemKib > maxKdfMemKib ||
		req.WrappedVer != 1 || req.KeyVersion != 1 {
		abortJSON(c, http.StatusBadRequest, "invalid_request")
		return
	}
	salt, err := base64.StdEncoding.DecodeString(req.KdfSalt)
	if err != nil || len(salt) != saltBytes {
		abortJSON(c, http.StatusBadRequest, "invalid_request")
		return
	}
	wrapped, err := base64.StdEncoding.DecodeString(req.WrappedKey)
	if err != nil || len(wrapped) < minWrapped || len(wrapped) > maxWrapped {
		abortJSON(c, http.StatusBadRequest, "invalid_request")
		return
	}
	err = d.Store.SetVaultKey(c.Param("vault_id"), req.KdfAlg, req.KdfOps, req.KdfMemKib, salt, wrapped, req.WrappedVer, req.KeyVersion)
	if err != nil {
		switch {
		case errors.Is(err, store.ErrKeyExists):
			abortJSON(c, http.StatusConflict, "key_exists")
		case errors.Is(err, store.ErrNotFound):
			abortJSON(c, http.StatusNotFound, "not_found")
		default:
			c.Error(err)
			abortJSON(c, http.StatusInternalServerError, "internal")
		}
		return
	}
	c.JSON(http.StatusCreated, gin.H{"ok": true})
}
