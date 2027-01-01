package httpapi

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"

	hubadmin "obsremote/hub/internal/admin"
	"obsremote/hub/internal/auth"
	"obsremote/hub/internal/backup"
	"obsremote/hub/internal/store"
	"obsremote/hub/internal/webui"
)

const (
	adminSessionCookie   = "obsremote_admin"
	adminSessionTTL      = 12 * time.Hour
	adminLoginPerMinute  = 10
	adminMaxSessions     = 1000
	adminTTLMinSeconds   = 60
	adminTTLMaxSeconds   = 86400
	defaultPairingTTLSec = 600
)

// AdminSessions 是进程内的管理会话存储（Hub 重启后需重新登录）。
type AdminSessions struct {
	mu       sync.Mutex
	sessions map[string]time.Time // 会话 id -> 绝对过期时间
	ttl      time.Duration
	now      func() time.Time
}

func NewAdminSessions(ttl time.Duration, now func() time.Time) *AdminSessions {
	if now == nil {
		now = time.Now
	}
	if ttl <= 0 {
		ttl = adminSessionTTL
	}
	return &AdminSessions{sessions: make(map[string]time.Time), ttl: ttl, now: now}
}

func (s *AdminSessions) Create() (string, error) {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	id := base64.RawURLEncoding.EncodeToString(buf)
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	if len(s.sessions) >= adminMaxSessions {
		for k, exp := range s.sessions {
			if !exp.After(now) {
				delete(s.sessions, k)
			}
		}
	}
	s.sessions[id] = now.Add(s.ttl)
	return id, nil
}

func (s *AdminSessions) Lookup(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	exp, ok := s.sessions[id]
	if !ok {
		return false
	}
	if !exp.After(s.now()) {
		delete(s.sessions, id)
		return false
	}
	return true
}

func (s *AdminSessions) Delete(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.sessions, id)
}

func adminTokenEqual(got, want string) bool {
	g := sha256.Sum256([]byte(got))
	w := sha256.Sum256([]byte(want))
	return subtle.ConstantTimeCompare(g[:], w[:]) == 1
}

func requestIsHTTPS(c *gin.Context) bool {
	if c.Request.TLS != nil {
		return true
	}
	return strings.EqualFold(c.GetHeader("X-Forwarded-Proto"), "https")
}

// adminEnabled 报告管理界面是否启用（未配置令牌时整个管理面为 404）。
func (d Deps) adminEnabled() bool {
	return strings.TrimSpace(d.AdminToken) != ""
}

func (d Deps) adminNow() time.Time {
	if d.Now != nil {
		return d.Now()
	}
	return time.Now()
}

func (d Deps) adminDefaultTTL() int {
	if d.PairingTTLSeconds > 0 {
		return d.PairingTTLSeconds
	}
	return defaultPairingTTLSec
}

// registerAdmin 注册管理页面与管理 API。管理面未启用时不注册任何路由（落到 NoRoute 404）。
func (d Deps) registerAdmin(r *gin.Engine) {
	if !d.adminEnabled() {
		return
	}
	if d.AdminSessions == nil {
		d.AdminSessions = NewAdminSessions(adminSessionTTL, d.Now)
	}

	headers := func(c *gin.Context) {
		c.Header("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
		c.Header("X-Content-Type-Options", "nosniff")
		c.Header("Referrer-Policy", "no-referrer")
		c.Next()
	}

	r.GET("/", func(c *gin.Context) {
		c.Redirect(http.StatusFound, "/admin/")
	})

	assets := http.StripPrefix("/admin/assets/", http.FileServer(http.FS(webui.Assets())))
	page := func(c *gin.Context) {
		body, err := webui.Assets().Open("index.html")
		if err != nil {
			abortJSON(c, http.StatusInternalServerError, "internal")
			return
		}
		defer func() { _ = body.Close() }()
		c.Header("Cache-Control", "no-store")
		c.DataFromReader(http.StatusOK, -1, "text/html; charset=utf-8", body, nil)
	}
	r.GET("/admin/", headers, page)
	r.GET("/admin/assets/*filepath", headers, func(c *gin.Context) {
		assets.ServeHTTP(c.Writer, c.Request)
	})

	admin := r.Group("/admin/api", headers)
	admin.POST("/login", d.handleAdminLogin)
	adminProtected := admin.Group("")
	adminProtected.Use(d.requireAdmin())
	adminProtected.POST("/logout", d.handleAdminLogout)
	adminProtected.GET("/events", d.handleAdminEvents)
	adminProtected.GET("/status", d.handleAdminStatus)
	adminProtected.GET("/vaults", d.handleAdminListVaults)
	adminProtected.GET("/vaults/:vault_id/status", d.handleAdminVaultStatus)
	adminProtected.POST("/vaults", d.handleAdminCreateVault)
	adminProtected.PATCH("/vaults/:vault_id", d.handleAdminRenameVault)
	adminProtected.DELETE("/vaults/:vault_id", d.handleAdminDeleteVault)
	adminProtected.POST("/vaults/:vault_id/pairings", d.handleAdminCreatePairing)
	adminProtected.GET("/pairings", d.handleAdminListPairings)
	adminProtected.GET("/devices", d.handleAdminListDevices)
	adminProtected.POST("/devices/:device_id/revoke", d.handleAdminRevokeDevice)
	adminProtected.POST("/devices/:device_id/renew", d.handleAdminRenewDevice)
	adminProtected.POST("/devices/:device_id/disable", d.handleAdminDisableDevice)
	adminProtected.POST("/devices/:device_id/enable", d.handleAdminEnableDevice)
	adminProtected.DELETE("/devices/:device_id", d.handleAdminDeleteDevice)
	adminProtected.POST("/devices/prune", d.handleAdminPruneDevices)
	adminProtected.POST("/gc", d.handleAdminGC)
	adminProtected.POST("/blobs/prune", d.handleAdminPruneBlobs)
	adminProtected.GET("/backups", d.handleAdminListBackups)
	adminProtected.POST("/backups", d.handleAdminCreateBackup)
	adminProtected.POST("/backups/upload", d.handleAdminUploadBackup)
	adminProtected.POST("/backups/restore", d.handleAdminRequestRestore)
	adminProtected.DELETE("/backups/restore", d.handleAdminCancelRestore)
	adminProtected.GET("/backups/:name", d.handleAdminDownloadBackup)
}

// requireAdmin 校验管理会话 cookie；写方法额外要求自定义请求头（防 CSRF）。
func (d Deps) requireAdmin() gin.HandlerFunc {
	return func(c *gin.Context) {
		id, err := c.Cookie(adminSessionCookie)
		if err != nil || id == "" || d.AdminSessions == nil || !d.AdminSessions.Lookup(id) {
			abortJSON(c, http.StatusUnauthorized, "unauthorized")
			return
		}
		switch c.Request.Method {
		case http.MethodPost, http.MethodPut, http.MethodDelete, http.MethodPatch:
			if c.GetHeader("X-Obsremote-Request") != "1" {
				abortJSON(c, http.StatusForbidden, "csrf_required")
				return
			}
		}
		c.Next()
	}
}

func (d Deps) handleAdminLogin(c *gin.Context) {
	if d.AdminLoginLimiter != nil && !d.AdminLoginLimiter.Allow(c.ClientIP()) {
		abortJSON(c, http.StatusTooManyRequests, "rate_limited")
		return
	}
	var req struct {
		Token string `json:"token"`
	}
	if err := c.ShouldBindJSON(&req); err != nil || req.Token == "" {
		abortJSON(c, http.StatusBadRequest, "invalid_request")
		return
	}
	if !adminTokenEqual(req.Token, d.AdminToken) {
		abortJSON(c, http.StatusUnauthorized, "invalid_token")
		return
	}
	id, err := d.AdminSessions.Create()
	if err != nil {
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	c.SetSameSite(http.SameSiteLaxMode)
	c.SetCookie(adminSessionCookie, id, int(adminSessionTTL/time.Second), "/admin", "", requestIsHTTPS(c), true)
	c.Status(http.StatusNoContent)
}

func (d Deps) handleAdminLogout(c *gin.Context) {
	if id, err := c.Cookie(adminSessionCookie); err == nil && id != "" && d.AdminSessions != nil {
		d.AdminSessions.Delete(id)
	}
	c.SetSameSite(http.SameSiteLaxMode)
	c.SetCookie(adminSessionCookie, "", -1, "/admin", "", requestIsHTTPS(c), true)
	c.Status(http.StatusNoContent)
}

func (d Deps) handleAdminStatus(c *gin.Context) {
	if d.Store == nil {
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	now := d.adminNow()
	items, err := d.Store.ListVaults(now.UnixMilli())
	if err != nil {
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	keyed, activeDevices, pending, onlineDevices, pendingDevices := 0, 0, 0, 0, 0
	nowMS := now.UnixMilli()
	for _, it := range items {
		if it.Vault.HasKey() {
			keyed++
		}
		activeDevices += it.ActiveDevices
		pending += it.PendingPairings
		if d.Realtime != nil {
			onlineDevices += len(d.Realtime.Devices(it.Vault.VaultID))
		}
		stats, err := d.Store.VaultStats(it.Vault.VaultID)
		if err != nil {
			c.Error(err)
			abortJSON(c, http.StatusInternalServerError, "internal")
			return
		}
		devices, err := d.Store.ListDevices(it.Vault.VaultID)
		if err != nil {
			c.Error(err)
			abortJSON(c, http.StatusInternalServerError, "internal")
			return
		}
		statuses, err := d.Store.ListDeviceStatuses(it.Vault.VaultID)
		if err != nil {
			c.Error(err)
			abortJSON(c, http.StatusInternalServerError, "internal")
			return
		}
		for _, dev := range devices {
			st := statuses[dev.DeviceID]
			if deviceStatusLabel(dev, nowMS, d.DeviceTokenTTLDays) != "active" || st.ReportedAt == 0 {
				continue
			}
			if stats.LatestSeq > st.CursorSeq || st.PendingUploads > 0 {
				pendingDevices++
			}
		}
	}
	c.JSON(http.StatusOK, gin.H{
		"version":         d.Version,
		"protocolVersion": 1,
		"time":            now.UTC().Format(time.RFC3339),
		"counts": gin.H{
			"vaults":          len(items),
			"keyedVaults":     keyed,
			"activeDevices":   activeDevices,
			"pendingPairings": pending,
			"onlineDevices":   onlineDevices,
			"pendingDevices":  pendingDevices,
		},
	})
}

func (d Deps) handleAdminListVaults(c *gin.Context) {
	if d.Store == nil {
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	now := d.adminNow()
	items, err := d.Store.ListVaults(now.UnixMilli())
	if err != nil {
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	out := make([]gin.H, 0, len(items))
	for _, it := range items {
		stats, err := d.Store.VaultStats(it.Vault.VaultID)
		if err != nil {
			c.Error(err)
			abortJSON(c, http.StatusInternalServerError, "internal")
			return
		}
		var onlineIDs []string
		if d.Realtime != nil {
			onlineIDs = d.Realtime.Devices(it.Vault.VaultID)
		}
		devices, err := d.Store.ListDevices(it.Vault.VaultID)
		if err != nil {
			c.Error(err)
			abortJSON(c, http.StatusInternalServerError, "internal")
			return
		}
		statuses, err := d.Store.ListDeviceStatuses(it.Vault.VaultID)
		if err != nil {
			c.Error(err)
			abortJSON(c, http.StatusInternalServerError, "internal")
			return
		}
		nowMS := now.UnixMilli()
		pendingDevices := 0
		for _, dev := range devices {
			st := statuses[dev.DeviceID]
			if deviceStatusLabel(dev, nowMS, d.DeviceTokenTTLDays) != "active" || st.ReportedAt == 0 {
				continue
			}
			if st.PendingUploads > 0 || st.CursorSeq < stats.LatestSeq {
				pendingDevices++
			}
		}
		out = append(out, gin.H{
			"vaultId":         it.Vault.VaultID,
			"name":            it.Vault.Name,
			"createdAt":       time.UnixMilli(it.Vault.CreatedAt).UTC().Format(time.RFC3339),
			"keySet":          it.Vault.HasKey(),
			"devices":         it.Devices,
			"activeDevices":   it.ActiveDevices,
			"pendingPairings": it.PendingPairings,
			"crdtEnabled":     it.Vault.CrdtEnabled,
			"onlineDevices":   len(onlineIDs),
			"pendingDevices":  pendingDevices,
			"files":           stats.Files,
			"revisions":       stats.Revisions,
			"docFiles":        stats.DocFiles,
			"docUpdates":      stats.DocUpdates,
			"docSnapshots":    stats.DocSnapshots,
			"blobCount":       stats.BlobCount,
			"blobBytes":       stats.BlobBytes,
			"latestSeq":       stats.LatestSeq,
			"lastActivityAt":  nullableMillisJSON(stats.LastActivityAt > 0, stats.LastActivityAt),
		})
	}
	c.JSON(http.StatusOK, gin.H{"vaults": out})
}

func (d Deps) adminTTL(raw int) (int, bool) {
	if raw == 0 {
		return d.adminDefaultTTL(), true
	}
	if raw < adminTTLMinSeconds || raw > adminTTLMaxSeconds {
		return 0, false
	}
	return raw, true
}

// issueAdminPairingCode 生成并登记一次性配对码（与 admin CLI 同一逻辑：3 次重试）。
func (d Deps) issueAdminPairingCode(vaultID string, now time.Time, ttlSeconds int) (string, time.Time, error) {
	expiresAt := now.Add(time.Duration(ttlSeconds) * time.Second)
	for attempt := 0; attempt < 3; attempt++ {
		code, err := auth.GenerateCode()
		if err != nil {
			return "", time.Time{}, err
		}
		err = d.Store.CreatePairingCode(auth.HashCode(code), code, vaultID, now.UnixMilli(), expiresAt.UnixMilli())
		if errors.Is(err, store.ErrCodeTaken) {
			continue
		}
		if err != nil {
			return "", time.Time{}, err
		}
		return code, expiresAt, nil
	}
	return "", time.Time{}, store.ErrCodeTaken
}

func (d Deps) handleAdminCreateVault(c *gin.Context) {
	if d.Store == nil {
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	var req struct {
		TTLSeconds int    `json:"ttlSeconds"`
		Name       string `json:"name"`
	}
	// 允许空 body（使用配置默认 TTL）。
	if c.Request.ContentLength != 0 {
		if err := c.ShouldBindJSON(&req); err != nil {
			abortJSON(c, http.StatusBadRequest, "invalid_request")
			return
		}
	}
	ttl, ok := d.adminTTL(req.TTLSeconds)
	if !ok {
		abortJSON(c, http.StatusBadRequest, "invalid_request")
		return
	}
	name, err := store.NormalizeVaultName(req.Name)
	if err != nil {
		abortJSON(c, http.StatusBadRequest, "invalid_request")
		return
	}
	now := d.adminNow()
	vaultID := uuid.NewString()
	if err := d.Store.CreateVault(vaultID, name, now.UnixMilli()); err != nil {
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	code, expiresAt, err := d.issueAdminPairingCode(vaultID, now, ttl)
	if err != nil {
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	c.JSON(http.StatusCreated, gin.H{
		"vaultId":     vaultID,
		"name":        name,
		"pairingCode": code,
		"expiresAt":   expiresAt.UTC().Format(time.RFC3339),
	})
}

// handleAdminRenameVault 修改 vault 名称（PATCH /admin/api/vaults/:vault_id，body {"name": "..."}）。
// 名称只做界面识别，协议与插件仍只用 vault_id；允许改名称为空串（清除名称）。
func (d Deps) handleAdminRenameVault(c *gin.Context) {
	if d.Store == nil {
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	vaultID := c.Param("vault_id")
	var req struct {
		Name string `json:"name"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		abortJSON(c, http.StatusBadRequest, "invalid_request")
		return
	}
	name, err := store.NormalizeVaultName(req.Name)
	if err != nil {
		abortJSON(c, http.StatusBadRequest, "invalid_request")
		return
	}
	if err := d.Store.RenameVault(vaultID, name); err != nil {
		if errors.Is(err, store.ErrNotFound) {
			abortJSON(c, http.StatusNotFound, "vault_not_found")
			return
		}
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"vaultId": vaultID,
		"name":    name,
	})
}

func (d Deps) handleAdminDeleteVault(c *gin.Context) {
	if d.Store == nil {
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	vaultID := c.Param("vault_id")
	var req struct {
		Confirm string `json:"confirm"`
	}
	if err := c.ShouldBindJSON(&req); err != nil || req.Confirm != vaultID {
		abortJSON(c, http.StatusBadRequest, "confirm_mismatch")
		return
	}
	counts, err := d.Store.DeleteVault(vaultID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			abortJSON(c, http.StatusNotFound, "vault_not_found")
			return
		}
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	blobDirRemoved := true
	if d.Blob != nil {
		if err := d.Blob.RemoveVault(vaultID); err != nil {
			blobDirRemoved = false
			c.Error(err)
		}
	}
	c.JSON(http.StatusOK, gin.H{
		"deleted": gin.H{
			"devices":         counts.Devices,
			"pairingCodes":    counts.PairingCodes,
			"files":           counts.Files,
			"revisions":       counts.Revisions,
			"revisionParents": counts.RevisionParents,
			"revisionChunks":  counts.RevisionChunks,
			"docUpdates":      counts.DocUpdates,
			"docSnapshots":    counts.DocSnapshots,
			"blobs":           counts.Blobs,
			"events":          counts.Events,
		},
		"blobDirRemoved": blobDirRemoved,
	})
}

func (d Deps) handleAdminCreatePairing(c *gin.Context) {
	if d.Store == nil {
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	vaultID := c.Param("vault_id")
	if _, err := d.Store.GetVault(vaultID); err != nil {
		if errors.Is(err, store.ErrNotFound) {
			abortJSON(c, http.StatusNotFound, "vault_not_found")
			return
		}
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	var req struct {
		TTLSeconds int `json:"ttlSeconds"`
	}
	if c.Request.ContentLength != 0 {
		if err := c.ShouldBindJSON(&req); err != nil {
			abortJSON(c, http.StatusBadRequest, "invalid_request")
			return
		}
	}
	ttl, ok := d.adminTTL(req.TTLSeconds)
	if !ok {
		abortJSON(c, http.StatusBadRequest, "invalid_request")
		return
	}
	code, expiresAt, err := d.issueAdminPairingCode(vaultID, d.adminNow(), ttl)
	if err != nil {
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	c.JSON(http.StatusCreated, gin.H{
		"pairingCode": code,
		"expiresAt":   expiresAt.UTC().Format(time.RFC3339),
	})
}

func timeMillisJSON(v int64) string {
	return time.UnixMilli(v).UTC().Format(time.RFC3339)
}

func nullableMillisJSON(valid bool, v int64) any {
	if !valid {
		return nil
	}
	return timeMillisJSON(v)
}

func (d Deps) handleAdminListPairings(c *gin.Context) {
	if d.Store == nil {
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	items, err := d.Store.ListPairingCodes(c.Query("vault_id"))
	if err != nil {
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	now := d.adminNow().UnixMilli()
	out := make([]gin.H, 0, len(items))
	for _, it := range items {
		id := hex.EncodeToString(it.CodeHash)
		if len(id) > 12 {
			id = id[:12]
		}
		status := "active"
		if it.UsedAt.Valid {
			status = "used"
		} else if it.ExpiresAt <= now {
			status = "expired"
		}
		entry := gin.H{
			"id":        id,
			"vaultId":   it.VaultID,
			"createdAt": timeMillisJSON(it.CreatedAt),
			"expiresAt": timeMillisJSON(it.ExpiresAt),
			"usedAt":    nullableMillisJSON(it.UsedAt.Valid, it.UsedAt.Int64),
			"status":    status,
		}
		// 只有仍然有效的配对码才返回明文，方便管理页再次查看/复制；使用或过期后只保留哈希。
		if status == "active" && it.Code != "" {
			entry["code"] = it.Code
		}
		out = append(out, entry)
	}
	c.JSON(http.StatusOK, gin.H{"pairings": out})
}

func (d Deps) handleAdminListDevices(c *gin.Context) {
	if d.Store == nil {
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	items, err := d.Store.ListDevices(c.Query("vault_id"))
	if err != nil {
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	out := make([]gin.H, 0, len(items))
	nowMS := d.adminNow().UnixMilli()
	onlineSets := make(map[string]map[string]bool)
	latestSeq := make(map[string]int64)
	statusSets := make(map[string]map[string]store.DeviceStatus)
	for _, it := range items {
		status := deviceStatusLabel(it, nowMS, d.DeviceTokenTTLDays)
		set, ok := onlineSets[it.VaultID]
		if !ok {
			set = make(map[string]bool)
			if d.Realtime != nil {
				for _, id := range d.Realtime.Devices(it.VaultID) {
					set[id] = true
				}
			}
			onlineSets[it.VaultID] = set
		}
		seq, ok := latestSeq[it.VaultID]
		if !ok {
			if stats, err := d.Store.VaultStats(it.VaultID); err == nil {
				seq = stats.LatestSeq
			}
			latestSeq[it.VaultID] = seq
		}
		statuses, ok := statusSets[it.VaultID]
		if !ok {
			var err error
			statuses, err = d.Store.ListDeviceStatuses(it.VaultID)
			if err != nil {
				c.Error(err)
				abortJSON(c, http.StatusInternalServerError, "internal")
				return
			}
			statusSets[it.VaultID] = statuses
		}
		st := statuses[it.DeviceID]
		lag := int64(0)
		if seq > st.CursorSeq {
			lag = seq - st.CursorSeq
		}
		out = append(out, gin.H{
			"deviceId":       it.DeviceID,
			"name":           it.Name,
			"vaultId":        it.VaultID,
			"online":         set[it.DeviceID],
			"createdAt":      timeMillisJSON(it.CreatedAt),
			"lastSeenAt":     nullableMillisJSON(it.LastSeenAt.Valid, it.LastSeenAt.Int64),
			"revokedAt":      nullableMillisJSON(it.RevokedAt.Valid, it.RevokedAt.Int64),
			"expiresAt":      nullableMillisJSON(it.ExpiresAt.Valid, it.ExpiresAt.Int64),
			"disabledAt":     nullableMillisJSON(it.DisabledAt.Valid, it.DisabledAt.Int64),
			"status":         status,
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
	c.JSON(http.StatusOK, gin.H{"devices": out})
}

func (d Deps) handleAdminRevokeDevice(c *gin.Context) {
	if d.Store == nil {
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	deviceID := c.Param("device_id")
	dev, err := d.Store.GetDevice(deviceID)
	if err != nil {
		d.deviceAdminError(c, err)
		return
	}
	if dev.RevokedAt.Valid {
		abortJSON(c, http.StatusConflict, "invalid_state")
		return
	}
	n, err := d.Store.RevokeDevice(deviceID, d.adminNow().UnixMilli())
	if err != nil {
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	if n == 0 {
		abortJSON(c, http.StatusConflict, "invalid_state")
		return
	}
	d.disconnectDevice(dev.VaultID, deviceID)
	c.JSON(http.StatusOK, gin.H{"revoked": n})
}

func (d Deps) deviceAdminError(c *gin.Context, err error) {
	if errors.Is(err, store.ErrNotFound) {
		abortJSON(c, http.StatusNotFound, "device_not_found")
		return
	}
	c.Error(err)
	abortJSON(c, http.StatusInternalServerError, "internal")
}

// disconnectDevice 断开设备的在线连接（禁用、吊销、删除、批量清理后调用）。
func (d Deps) disconnectDevice(vaultID, deviceID string) {
	if d.Realtime != nil {
		d.Realtime.DisconnectDevice(vaultID, deviceID)
	}
}

func (d Deps) handleAdminDisableDevice(c *gin.Context) {
	if d.Store == nil {
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	deviceID := c.Param("device_id")
	dev, err := d.Store.GetDevice(deviceID)
	if err != nil {
		d.deviceAdminError(c, err)
		return
	}
	nowMS := d.adminNow().UnixMilli()
	if deviceStatusLabel(*dev, nowMS, d.DeviceTokenTTLDays) != "active" {
		abortJSON(c, http.StatusConflict, "invalid_state")
		return
	}
	n, err := d.Store.DisableDevice(deviceID, nowMS)
	if err != nil {
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	if n == 0 {
		abortJSON(c, http.StatusConflict, "invalid_state")
		return
	}
	d.disconnectDevice(dev.VaultID, deviceID)
	c.JSON(http.StatusOK, gin.H{"disabled": n, "disabledAt": timeMillisJSON(nowMS)})
}

func (d Deps) handleAdminEnableDevice(c *gin.Context) {
	if d.Store == nil {
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	deviceID := c.Param("device_id")
	dev, err := d.Store.GetDevice(deviceID)
	if err != nil {
		d.deviceAdminError(c, err)
		return
	}
	if deviceStatusLabel(*dev, d.adminNow().UnixMilli(), d.DeviceTokenTTLDays) != "disabled" {
		abortJSON(c, http.StatusConflict, "invalid_state")
		return
	}
	n, err := d.Store.EnableDevice(deviceID)
	if err != nil {
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	if n == 0 {
		abortJSON(c, http.StatusConflict, "invalid_state")
		return
	}
	c.JSON(http.StatusOK, gin.H{"enabled": n})
}

func (d Deps) handleAdminDeleteDevice(c *gin.Context) {
	if d.Store == nil {
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	deviceID := c.Param("device_id")
	dev, err := d.Store.GetDevice(deviceID)
	if err != nil {
		d.deviceAdminError(c, err)
		return
	}
	n, err := d.Store.DeleteDevice(deviceID)
	if err != nil {
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	if n == 0 {
		abortJSON(c, http.StatusNotFound, "device_not_found")
		return
	}
	d.disconnectDevice(dev.VaultID, deviceID)
	c.JSON(http.StatusOK, gin.H{"deleted": n})
}

// handleAdminPruneDevices 删除全部已吊销与已过期的设备，并断开它们的在线连接。
func (d Deps) handleAdminPruneDevices(c *gin.Context) {
	if d.Store == nil {
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	deleted, err := d.Store.DeleteInvalidDevices(d.adminNow().UnixMilli(), d.DeviceTokenTTLDays)
	if err != nil {
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	for _, dev := range deleted {
		d.disconnectDevice(dev.VaultID, dev.DeviceID)
	}
	c.JSON(http.StatusOK, gin.H{"deleted": len(deleted)})
}

func (d Deps) handleAdminRenewDevice(c *gin.Context) {
	if d.Store == nil {
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	deviceID := c.Param("device_id")
	nowMS := d.adminNow().UnixMilli()
	var expiresAt sql.NullInt64
	if d.DeviceTokenTTLDays > 0 {
		expiresAt = sql.NullInt64{Int64: nowMS + int64(d.DeviceTokenTTLDays)*24*60*60*1000, Valid: true}
	}
	n, err := d.Store.SetDeviceExpiry(deviceID, expiresAt)
	if err != nil {
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	if n == 0 {
		abortJSON(c, http.StatusNotFound, "device_not_found")
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"renewed":   n,
		"expiresAt": nullableMillisJSON(expiresAt.Valid, expiresAt.Int64),
	})
}

func (d Deps) handleAdminGC(c *gin.Context) {
	if d.Store == nil {
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	counts, deleted, err := d.Store.GC(d.adminNow().UnixMilli(), d.Retention, d.EventsPolicy)
	if err != nil {
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	removed, failed := 0, 0
	for _, b := range deleted {
		if d.Blob == nil {
			failed++
			continue
		}
		if err := d.Blob.Delete(b.VaultID, b.BlobID); err != nil {
			failed++
			c.Error(err)
			continue
		}
		removed++
	}
	c.JSON(http.StatusOK, gin.H{
		"revisions":        counts.Revisions,
		"revisionParents":  counts.RevisionParents,
		"revisionChunks":   counts.RevisionChunks,
		"blobs":            counts.Blobs,
		"events":           counts.Events,
		"docUpdates":       counts.DocUpdates,
		"docSnapshots":     counts.DocSnapshots,
		"blobFilesDeleted": removed,
		"blobFileErrors":   failed,
	})
}

func (d Deps) handleAdminPruneBlobs(c *gin.Context) {
	if d.Store == nil || d.Blob == nil {
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	res, err := hubadmin.PruneBlobFiles(d.Store, d.Blob, false)
	if err != nil {
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	c.JSON(http.StatusOK, res)
}

const maxBackupUploadBytes int64 = 2 << 30 // 2 GiB

func (d Deps) backupDir() string {
	return filepath.Join(d.DataDir, "backups")
}

func (d Deps) handleAdminListBackups(c *gin.Context) {
	dir := d.backupDir()
	entries, err := os.ReadDir(dir)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	out := make([]gin.H, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() || !backup.ValidBackupName(entry.Name()) {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			continue
		}
		out = append(out, gin.H{
			"name":      entry.Name(),
			"sizeBytes": info.Size(),
			"createdAt": info.ModTime().UTC().Format(time.RFC3339),
		})
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i]["name"].(string) > out[j]["name"].(string)
	})
	pending, err := backup.PendingRestore(d.DataDir)
	if err != nil {
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	last, err := backup.LastRestoreResult(d.DataDir)
	if err != nil {
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"backups": out,
		"retention": gin.H{
			"keepDays": d.BackupKeepDays,
			"keepMax":  d.BackupKeepMax,
		},
		"restore": gin.H{
			"pending": pending,
			"last":    last,
		},
	})
}

func (d Deps) handleAdminCreateBackup(c *gin.Context) {
	dir := d.backupDir()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	now := d.adminNow()
	base := "backup-" + now.UTC().Format("20060102-150405")
	name := base + ".tar.gz"
	for i := 1; i < 100; i++ {
		if _, err := os.Stat(filepath.Join(dir, name)); errors.Is(err, os.ErrNotExist) {
			break
		}
		name = base + "-" + strconv.Itoa(i) + ".tar.gz"
	}
	outPath := filepath.Join(dir, name)
	sum, err := backup.Create(d.DataDir, outPath, now, d.Version)
	if err != nil {
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	c.JSON(http.StatusCreated, gin.H{
		"name":      name,
		"sizeBytes": sum.SizeBytes,
		"files":     sum.Files,
		"dbBytes":   sum.DBBytes,
		"schema":    sum.SchemaVer,
		"blobs":     sum.BlobFiles,
	})
}

func (d Deps) handleAdminDownloadBackup(c *gin.Context) {
	name := c.Param("name")
	if !backup.ValidBackupName(name) {
		abortJSON(c, http.StatusBadRequest, "invalid_request")
		return
	}
	path := filepath.Join(d.backupDir(), name)
	info, err := os.Stat(path)
	if err != nil || info.IsDir() {
		abortJSON(c, http.StatusNotFound, "not_found")
		return
	}
	c.Header("Cache-Control", "no-store")
	c.FileAttachment(path, name)
}

// handleAdminUploadBackup 接收上传的备份包，校验通过后保存到 data/backups。
func (d Deps) handleAdminUploadBackup(c *gin.Context) {
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, maxBackupUploadBytes)
	fileHeader, err := c.FormFile("file")
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			abortJSON(c, http.StatusRequestEntityTooLarge, "too_large")
			return
		}
		abortJSON(c, http.StatusBadRequest, "invalid_request")
		return
	}
	name := filepath.Base(fileHeader.Filename)
	if !backup.ValidBackupName(name) {
		abortJSON(c, http.StatusBadRequest, "invalid_request")
		return
	}
	dir := d.backupDir()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	dest := filepath.Join(dir, name)
	if _, err := os.Stat(dest); err == nil {
		abortJSON(c, http.StatusConflict, "backup_exists")
		return
	} else if !errors.Is(err, os.ErrNotExist) {
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	src, err := fileHeader.Open()
	if err != nil {
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	defer func() { _ = src.Close() }()
	tmp, err := os.CreateTemp(dir, ".upload-*")
	if err != nil {
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	tmpName := tmp.Name()
	defer func() { _ = os.Remove(tmpName) }()
	size, copyErr := io.Copy(tmp, src)
	closeErr := tmp.Close()
	if copyErr != nil {
		var maxErr *http.MaxBytesError
		if errors.As(copyErr, &maxErr) {
			abortJSON(c, http.StatusRequestEntityTooLarge, "too_large")
			return
		}
		c.Error(copyErr)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	if closeErr != nil {
		c.Error(closeErr)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	_ = os.Chmod(tmpName, 0o644)
	manifest, err := backup.Validate(d.DataDir, tmpName)
	if err != nil {
		c.Error(err)
		abortJSON(c, http.StatusBadRequest, "invalid_backup")
		return
	}
	if err := os.Rename(tmpName, dest); err != nil {
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	c.JSON(http.StatusCreated, gin.H{
		"name":       name,
		"sizeBytes":  size,
		"files":      len(manifest.Files),
		"totalBytes": manifest.TotalBytes,
		"schema":     manifest.SchemaVersion,
	})
}

// handleAdminRequestRestore 校验备份并登记恢复请求；实际替换在 Hub 下次启动、打开数据库之前执行。
func (d Deps) handleAdminRequestRestore(c *gin.Context) {
	var req struct {
		Name    string `json:"name"`
		Confirm string `json:"confirm"`
	}
	if err := c.ShouldBindJSON(&req); err != nil || req.Name != req.Confirm || !backup.ValidBackupName(req.Name) {
		abortJSON(c, http.StatusBadRequest, "invalid_request")
		return
	}
	path := filepath.Join(d.backupDir(), req.Name)
	if info, err := os.Stat(path); err != nil || info.IsDir() {
		abortJSON(c, http.StatusNotFound, "not_found")
		return
	}
	requested, err := backup.RequestRestore(d.DataDir, req.Name, d.adminNow())
	if err != nil {
		c.Error(err)
		abortJSON(c, http.StatusBadRequest, "invalid_backup")
		return
	}
	c.JSON(http.StatusAccepted, gin.H{
		"status":      "pending",
		"backup":      requested.Backup,
		"requestedAt": requested.RequestedAt,
	})
	if d.RequestRestart != nil {
		d.RequestRestart()
	}
}

// handleAdminCancelRestore 删除待执行的恢复请求。
func (d Deps) handleAdminCancelRestore(c *gin.Context) {
	if err := backup.CancelPendingRestore(d.DataDir); err != nil {
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	c.Status(http.StatusNoContent)
}
