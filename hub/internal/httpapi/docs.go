package httpapi

import (
	"encoding/json"
	"errors"
	"net/http"
	"strconv"

	"github.com/gin-gonic/gin"

	"obsremote/hub/internal/events"
	"obsremote/hub/internal/store"
)

const (
	defaultDocUpdateLimit = 200
	maxDocUpdateLimit     = 500
	maxDocBodyBytes       = 64 * 1024
)

type docSnapshotJSON struct {
	SnapshotID      string `json:"snapshotId"`
	CoveredSeq      int64  `json:"coveredSeq"`
	BlobID          string `json:"blobId"`
	CiphertextBytes int64  `json:"ciphertextBytes"`
	CreatedAt       int64  `json:"createdAt"`
}

type docUpdateJSON struct {
	UpdateID        string `json:"updateId"`
	Seq             int64  `json:"seq"`
	BlobID          string `json:"blobId"`
	CiphertextBytes int64  `json:"ciphertextBytes"`
	DeviceID        string `json:"deviceId"`
	CreatedAt       int64  `json:"createdAt"`
}

func decodeDocBody(c *gin.Context, dst any) bool {
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, maxDocBodyBytes)
	if err := json.NewDecoder(c.Request.Body).Decode(dst); err != nil {
		abortJSON(c, http.StatusBadRequest, "invalid_request")
		return false
	}
	return true
}

func validDocBlobID(id string) bool { return blobIDRe.MatchString(id) }

func (d Deps) validDocCiphertextBytes(n int64) bool {
	return n >= 0 && n <= d.maxBlobBytes()
}

// handleGetDoc 返回某个文件的 CRDT 文档状态（GET /vaults/:vault_id/files/:file_id/doc）。
func (d Deps) handleGetDoc(c *gin.Context) {
	if !d.checkVault(c) {
		return
	}
	fileID := c.Param("file_id")
	if !uuidRe.MatchString(fileID) {
		abortJSON(c, http.StatusBadRequest, "invalid_request")
		return
	}
	maxSeq, latest, initialized, err := d.Store.GetDocInfo(c.Param("vault_id"), fileID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			abortJSON(c, http.StatusNotFound, "not_found")
			return
		}
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	var latestJSON any
	if latest != nil {
		latestJSON = docSnapshotJSON{
			SnapshotID:      latest.SnapshotID,
			CoveredSeq:      latest.CoveredSeq,
			BlobID:          latest.BlobID,
			CiphertextBytes: latest.CiphertextBytes,
			CreatedAt:       latest.CreatedAt,
		}
	}
	c.JSON(http.StatusOK, gin.H{
		"fileId":         fileID,
		"initialized":    initialized,
		"latestSnapshot": latestJSON,
		"maxUpdateSeq":   maxSeq,
	})
}

// handleInitDoc 初始化一个文件的 CRDT 文档（POST /vaults/:vault_id/files/:file_id/doc），CAS。
func (d Deps) handleInitDoc(c *gin.Context) {
	if !d.checkVault(c) {
		return
	}
	fileID := c.Param("file_id")
	if !uuidRe.MatchString(fileID) {
		abortJSON(c, http.StatusBadRequest, "invalid_request")
		return
	}
	var req struct {
		SnapshotID      string `json:"snapshotId"`
		BlobID          string `json:"blobId"`
		CoveredSeq      int64  `json:"coveredSeq"`
		CiphertextBytes int64  `json:"ciphertextBytes"`
	}
	if !decodeDocBody(c, &req) {
		return
	}
	if !uuidRe.MatchString(req.SnapshotID) || !validDocBlobID(req.BlobID) ||
		req.CoveredSeq != 0 || !d.validDocCiphertextBytes(req.CiphertextBytes) {
		abortJSON(c, http.StatusBadRequest, "invalid_request")
		return
	}
	err := d.Store.InitDocSnapshot(c.Param("vault_id"), fileID, c.GetString(ctxKeyDeviceID), store.DocSnapshotInput{
		SnapshotID:      req.SnapshotID,
		BlobID:          req.BlobID,
		CoveredSeq:      req.CoveredSeq,
		CiphertextBytes: req.CiphertextBytes,
	}, d.Now().UnixMilli())
	if err != nil {
		switch {
		case errors.Is(err, store.ErrNotFound):
			abortJSON(c, http.StatusNotFound, "not_found")
		case errors.Is(err, store.ErrDocExists):
			abortJSON(c, http.StatusConflict, "doc_exists")
		case errors.Is(err, store.ErrSnapshotExists):
			abortJSON(c, http.StatusConflict, "snapshot_exists")
		case errors.Is(err, store.ErrCoveredSeqNotZero):
			abortJSON(c, http.StatusBadRequest, "invalid_request")
		default:
			c.Error(err)
			abortJSON(c, http.StatusInternalServerError, "internal")
		}
		return
	}
	c.JSON(http.StatusCreated, gin.H{"snapshotId": req.SnapshotID, "coveredSeq": req.CoveredSeq})
}

// handleListDocUpdates 列出某文件 since 之后的 CRDT 更新（GET .../files/:file_id/updates?since=&limit=）。
func (d Deps) handleListDocUpdates(c *gin.Context) {
	if !d.checkVault(c) {
		return
	}
	fileID := c.Param("file_id")
	if !uuidRe.MatchString(fileID) {
		abortJSON(c, http.StatusBadRequest, "invalid_request")
		return
	}
	var since int64
	if raw := c.Query("since"); raw != "" {
		n, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || n < 0 {
			abortJSON(c, http.StatusBadRequest, "invalid_request")
			return
		}
		since = n
	}
	limit := defaultDocUpdateLimit
	if raw := c.Query("limit"); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n < 1 {
			abortJSON(c, http.StatusBadRequest, "invalid_request")
			return
		}
		limit = n
		if limit > maxDocUpdateLimit {
			limit = maxDocUpdateLimit
		}
	}
	updates, hasMore, err := d.Store.ListDocUpdates(c.Param("vault_id"), fileID, since, limit)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			abortJSON(c, http.StatusNotFound, "not_found")
			return
		}
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	out := make([]docUpdateJSON, 0, len(updates))
	for _, u := range updates {
		out = append(out, docUpdateJSON{
			UpdateID:        u.UpdateID,
			Seq:             u.Seq,
			BlobID:          u.BlobID,
			CiphertextBytes: u.CiphertextBytes,
			DeviceID:        u.DeviceID,
			CreatedAt:       u.CreatedAt,
		})
	}
	c.JSON(http.StatusOK, gin.H{"updates": out, "limit": limit, "hasMore": hasMore})
}

// handlePutDocUpdate 追加一条 CRDT 更新（POST .../files/:file_id/updates），updateId 幂等。
func (d Deps) handlePutDocUpdate(c *gin.Context) {
	if !d.checkVault(c) {
		return
	}
	fileID := c.Param("file_id")
	if !uuidRe.MatchString(fileID) {
		abortJSON(c, http.StatusBadRequest, "invalid_request")
		return
	}
	var req struct {
		UpdateID        string `json:"updateId"`
		BlobID          string `json:"blobId"`
		CiphertextBytes int64  `json:"ciphertextBytes"`
	}
	if !decodeDocBody(c, &req) {
		return
	}
	if !uuidRe.MatchString(req.UpdateID) || !validDocBlobID(req.BlobID) || !d.validDocCiphertextBytes(req.CiphertextBytes) {
		abortJSON(c, http.StatusBadRequest, "invalid_request")
		return
	}
	vaultID := c.Param("vault_id")
	deviceID := c.GetString(ctxKeyDeviceID)
	nowMs := d.Now().UnixMilli()
	seq, created, err := d.Store.AppendDocUpdate(vaultID, fileID, deviceID, store.DocUpdateInput{
		UpdateID:        req.UpdateID,
		BlobID:          req.BlobID,
		CiphertextBytes: req.CiphertextBytes,
	}, nowMs)
	if err != nil {
		switch {
		case errors.Is(err, store.ErrNotFound):
			abortJSON(c, http.StatusNotFound, "not_found")
		case errors.Is(err, store.ErrUpdateConflict):
			abortJSON(c, http.StatusBadRequest, "invalid_request")
		default:
			c.Error(err)
			abortJSON(c, http.StatusInternalServerError, "internal")
		}
		return
	}
	if created && d.Broker != nil {
		fid, did, uid := fileID, deviceID, req.UpdateID
		d.Broker.Publish(vaultID, events.Event{
			Seq:       seq,
			VaultID:   vaultID,
			Kind:      "doc_update",
			FileID:    &fid,
			DeviceID:  &did,
			UpdateID:  &uid,
			CreatedAt: nowMs,
		})
	}
	status := http.StatusOK
	if created {
		status = http.StatusCreated
	}
	c.JSON(status, gin.H{"updateId": req.UpdateID, "seq": seq})
}

// handleAddDocSnapshot 追加一个快照（POST .../files/:file_id/snapshots）。
func (d Deps) handleAddDocSnapshot(c *gin.Context) {
	if !d.checkVault(c) {
		return
	}
	fileID := c.Param("file_id")
	if !uuidRe.MatchString(fileID) {
		abortJSON(c, http.StatusBadRequest, "invalid_request")
		return
	}
	var req struct {
		SnapshotID      string `json:"snapshotId"`
		BlobID          string `json:"blobId"`
		CoveredSeq      int64  `json:"coveredSeq"`
		CiphertextBytes int64  `json:"ciphertextBytes"`
	}
	if !decodeDocBody(c, &req) {
		return
	}
	if !uuidRe.MatchString(req.SnapshotID) || !validDocBlobID(req.BlobID) ||
		req.CoveredSeq < 0 || !d.validDocCiphertextBytes(req.CiphertextBytes) {
		abortJSON(c, http.StatusBadRequest, "invalid_request")
		return
	}
	err := d.Store.AddDocSnapshot(c.Param("vault_id"), fileID, c.GetString(ctxKeyDeviceID), store.DocSnapshotInput{
		SnapshotID:      req.SnapshotID,
		BlobID:          req.BlobID,
		CoveredSeq:      req.CoveredSeq,
		CiphertextBytes: req.CiphertextBytes,
	}, d.Now().UnixMilli())
	if err != nil {
		switch {
		case errors.Is(err, store.ErrNotFound):
			abortJSON(c, http.StatusNotFound, "not_found")
		case errors.Is(err, store.ErrSnapshotExists):
			abortJSON(c, http.StatusConflict, "snapshot_exists")
		case errors.Is(err, store.ErrCoveredSeqTooHigh):
			abortJSON(c, http.StatusBadRequest, "invalid_request")
		default:
			c.Error(err)
			abortJSON(c, http.StatusInternalServerError, "internal")
		}
		return
	}
	c.JSON(http.StatusCreated, gin.H{"snapshotId": req.SnapshotID})
}
