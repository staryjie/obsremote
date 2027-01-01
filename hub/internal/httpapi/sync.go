package httpapi

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"regexp"
	"strconv"

	"github.com/gin-gonic/gin"

	"obsremote/hub/internal/blob"
	"obsremote/hub/internal/events"
	"obsremote/hub/internal/store"
)

const (
	// maxRevisionBodyBytes 要容得下最多 maxChunkBlobIDs 个 chunk id 的 JSON（4096*37≈152KB）。
	maxRevisionBodyBytes = 256 * 1024
	defaultMaxBlobBytes  = 512 * 1024 * 1024
	maxRevisionListLimit = 200
	defaultRevisionLimit = 50
	// maxChunkBlobIDs 是一条分块修订允许引用的 chunk 数上限（sanitiy bound）。
	maxChunkBlobIDs = 4096
	// maxChunkedCiphertextBytes 是分块修订 ciphertextBytes 的上限；大文件总密文可以超过
	// 单个 blob 的 max_blob_bytes，所以分块路径放宽到 1 TiB 的合理性上限。
	maxChunkedCiphertextBytes = int64(1) << 40
)

var (
	uuidRe   = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)
	blobIDRe = regexp.MustCompile(`^[0-9a-f]{32}$`)
)

func (d Deps) maxBlobBytes() int64 {
	if d.MaxBlobBytes <= 0 {
		return defaultMaxBlobBytes
	}
	return d.MaxBlobBytes
}

type revisionJSON struct {
	RevID           string   `json:"revId"`
	FileID          string   `json:"fileId"`
	DeviceID        string   `json:"deviceId"`
	CreatedAt       int64    `json:"createdAt"`
	Seq             int64    `json:"seq"`
	BlobID          *string  `json:"blobId"`
	ManifestBlobID  string   `json:"manifestBlobId"`
	CiphertextBytes int64    `json:"ciphertextBytes"`
	Parents         []string `json:"parents"`
}

func revisionToJSON(r store.Revision) revisionJSON {
	parents := r.Parents
	if parents == nil {
		parents = []string{}
	}
	return revisionJSON{
		RevID:           r.RevID,
		FileID:          r.FileID,
		DeviceID:        r.DeviceID,
		CreatedAt:       r.CreatedAt,
		Seq:             r.Seq,
		BlobID:          r.BlobID,
		ManifestBlobID:  r.ManifestBlobID,
		CiphertextBytes: r.CiphertextBytes,
		Parents:         parents,
	}
}

// handlePutRevision 创建一条修订（POST /vaults/:vault_id/revisions），rev_id 幂等。
func (d Deps) handlePutRevision(c *gin.Context) {
	if !d.checkVault(c) {
		return
	}
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, maxRevisionBodyBytes)
	var req struct {
		RevID           string   `json:"revId"`
		FileID          string   `json:"fileId"`
		Parents         []string `json:"parents"`
		BlobID          *string  `json:"blobId"`
		ManifestBlobID  string   `json:"manifestBlobId"`
		CiphertextBytes int64    `json:"ciphertextBytes"`
		ChunkBlobIDs    []string `json:"chunkBlobIds"`
	}
	dec := json.NewDecoder(c.Request.Body)
	if err := dec.Decode(&req); err != nil {
		abortJSON(c, http.StatusBadRequest, "invalid_request")
		return
	}
	var maxBlob = d.maxBlobBytes()
	if !uuidRe.MatchString(req.RevID) || !uuidRe.MatchString(req.FileID) {
		abortJSON(c, http.StatusBadRequest, "invalid_request")
		return
	}
	if req.BlobID != nil && !blobIDRe.MatchString(*req.BlobID) {
		abortJSON(c, http.StatusBadRequest, "invalid_request")
		return
	}
	if !blobIDRe.MatchString(req.ManifestBlobID) {
		abortJSON(c, http.StatusBadRequest, "invalid_request")
		return
	}
	if len(req.ChunkBlobIDs) > 0 {
		if len(req.ChunkBlobIDs) > maxChunkBlobIDs || req.BlobID == nil {
			abortJSON(c, http.StatusBadRequest, "invalid_request")
			return
		}
		for _, id := range req.ChunkBlobIDs {
			if !blobIDRe.MatchString(id) {
				abortJSON(c, http.StatusBadRequest, "invalid_request")
				return
			}
		}
	}
	ciphertextLimit := maxBlob
	if len(req.ChunkBlobIDs) > 0 {
		ciphertextLimit = maxChunkedCiphertextBytes
	}
	if req.CiphertextBytes < 0 || req.CiphertextBytes > ciphertextLimit {
		abortJSON(c, http.StatusBadRequest, "invalid_request")
		return
	}
	for _, p := range req.Parents {
		if !uuidRe.MatchString(p) {
			abortJSON(c, http.StatusBadRequest, "invalid_request")
			return
		}
	}

	in := store.RevisionInput{
		RevID:           req.RevID,
		FileID:          req.FileID,
		Parents:         req.Parents,
		BlobID:          req.BlobID,
		ManifestBlobID:  req.ManifestBlobID,
		CiphertextBytes: req.CiphertextBytes,
		ChunkBlobIDs:    req.ChunkBlobIDs,
	}
	rev, created, err := d.Store.CreateRevision(c.Param("vault_id"), in, c.GetString(ctxKeyDeviceID), d.Now().UnixMilli())
	if err != nil {
		switch {
		case errors.Is(err, store.ErrParentNotFound):
			abortJSON(c, http.StatusBadRequest, "parent_missing")
		case errors.Is(err, store.ErrBlobNotFound):
			abortJSON(c, http.StatusBadRequest, "blob_missing")
		case errors.Is(err, store.ErrChunkRefsInvalid):
			abortJSON(c, http.StatusBadRequest, "invalid_request")
		case errors.Is(err, store.ErrRevConflict), errors.Is(err, store.ErrFileConflict):
			abortJSON(c, http.StatusConflict, "conflict")
		default:
			c.Error(err)
			abortJSON(c, http.StatusInternalServerError, "internal")
		}
		return
	}
	status := http.StatusOK
	if created {
		status = http.StatusCreated
		if d.Broker != nil {
			// DB 事务已提交，再广播；客户端收到 seq 后一定能从 /events 回放。
			fileID, revID, deviceID := rev.FileID, rev.RevID, rev.DeviceID
			d.Broker.Publish(c.Param("vault_id"), events.Event{
				Seq:       rev.Seq,
				VaultID:   c.Param("vault_id"),
				Kind:      "revision",
				FileID:    &fileID,
				RevID:     &revID,
				DeviceID:  &deviceID,
				CreatedAt: rev.CreatedAt,
			})
		}
	}
	c.JSON(status, gin.H{
		"revId":   rev.RevID,
		"seq":     rev.Seq,
		"created": created,
	})
}

// handleListFiles 列出 vault 内所有文件及其 head 修订（GET /files）。
func (d Deps) handleListFiles(c *gin.Context) {
	if !d.checkVault(c) {
		return
	}
	files, err := d.Store.ListFileHeads(c.Param("vault_id"))
	if err != nil {
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	out := make([]gin.H, 0, len(files))
	for _, f := range files {
		heads := make([]revisionJSON, 0, len(f.Heads))
		for _, h := range f.Heads {
			heads = append(heads, revisionToJSON(h))
		}
		out = append(out, gin.H{"fileId": f.FileID, "heads": heads})
	}
	c.JSON(http.StatusOK, gin.H{"files": out})
}

// handleGetFileHeads 查询单个文件的 head 修订（GET /files/:file_id），
// 供插件按事件里的 file_id 做增量同步，避免每次事件都拉全量文件列表。
func (d Deps) handleGetFileHeads(c *gin.Context) {
	if !d.checkVault(c) {
		return
	}
	fileID := c.Param("file_id")
	if !uuidRe.MatchString(fileID) {
		abortJSON(c, http.StatusBadRequest, "invalid_request")
		return
	}
	heads, ok, err := d.Store.GetFileHeads(c.Param("vault_id"), fileID)
	if err != nil {
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	if !ok {
		abortJSON(c, http.StatusNotFound, "file_not_found")
		return
	}
	out := make([]revisionJSON, 0, len(heads))
	for _, h := range heads {
		out = append(out, revisionToJSON(h))
	}
	c.JSON(http.StatusOK, gin.H{"fileId": fileID, "heads": out})
}

// handleListRevisions 列出某个文件的历史修订（GET /revisions?file_id=&limit=&before=），seq 降序。
func (d Deps) handleListRevisions(c *gin.Context) {
	if !d.checkVault(c) {
		return
	}
	fileID := c.Query("file_id")
	if !uuidRe.MatchString(fileID) {
		abortJSON(c, http.StatusBadRequest, "invalid_request")
		return
	}
	limit := defaultRevisionLimit
	if raw := c.Query("limit"); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n < 1 || n > maxRevisionListLimit {
			abortJSON(c, http.StatusBadRequest, "invalid_request")
			return
		}
		limit = n
	}
	var before int64
	if raw := c.Query("before"); raw != "" {
		n, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || n <= 0 {
			abortJSON(c, http.StatusBadRequest, "invalid_request")
			return
		}
		before = n
	}
	revs, err := d.Store.ListRevisions(c.Param("vault_id"), fileID, limit, before)
	if err != nil {
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	out := make([]revisionJSON, 0, len(revs))
	for _, r := range revs {
		out = append(out, revisionToJSON(r))
	}
	c.JSON(http.StatusOK, gin.H{"revisions": out})
}

// handlePutBlob 写入密文块（PUT /blobs/:blob_id），幂等：新建 201、已存在 200。
func (d Deps) handlePutBlob(c *gin.Context) {
	if !d.checkVault(c) {
		return
	}
	blobID := c.Param("blob_id")
	if !blobIDRe.MatchString(blobID) {
		abortJSON(c, http.StatusBadRequest, "invalid_request")
		return
	}
	max := d.maxBlobBytes()
	if c.Request.ContentLength > max {
		abortJSON(c, http.StatusRequestEntityTooLarge, "payload_too_large")
		return
	}
	data, err := io.ReadAll(http.MaxBytesReader(c.Writer, c.Request.Body, max))
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			abortJSON(c, http.StatusRequestEntityTooLarge, "payload_too_large")
			return
		}
		abortJSON(c, http.StatusBadRequest, "invalid_request")
		return
	}
	vaultID := c.Param("vault_id")
	created, err := d.Blob.Put(vaultID, blobID, data)
	if err != nil {
		if errors.Is(err, blob.ErrInvalidID) {
			abortJSON(c, http.StatusBadRequest, "invalid_request")
			return
		}
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	if err := d.Store.UpsertBlob(vaultID, blobID, int64(len(data)), d.Now().UnixMilli()); err != nil {
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	status := http.StatusOK
	if created {
		status = http.StatusCreated
	}
	c.JSON(status, gin.H{"ok": true, "size": len(data)})
}

// handleHeadBlob 查询密文块是否存在（HEAD /blobs/:blob_id），200 带 Content-Length，404 空体。
func (d Deps) handleHeadBlob(c *gin.Context) {
	if !d.checkVault(c) {
		return
	}
	blobID := c.Param("blob_id")
	if !blobIDRe.MatchString(blobID) {
		abortJSON(c, http.StatusBadRequest, "invalid_request")
		return
	}
	size, err := d.Blob.Stat(c.Param("vault_id"), blobID)
	if err != nil {
		if errors.Is(err, blob.ErrNotFound) {
			c.Status(http.StatusNotFound)
			return
		}
		if errors.Is(err, blob.ErrInvalidID) {
			abortJSON(c, http.StatusBadRequest, "invalid_request")
			return
		}
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	c.Header("Content-Length", strconv.FormatInt(size, 10))
	c.Status(http.StatusOK)
}

// handleGetBlob 读取密文块（GET /blobs/:blob_id）。
func (d Deps) handleGetBlob(c *gin.Context) {
	if !d.checkVault(c) {
		return
	}
	blobID := c.Param("blob_id")
	if !blobIDRe.MatchString(blobID) {
		abortJSON(c, http.StatusBadRequest, "invalid_request")
		return
	}
	data, err := d.Blob.Get(c.Param("vault_id"), blobID)
	if err != nil {
		if errors.Is(err, blob.ErrNotFound) {
			abortJSON(c, http.StatusNotFound, "blob_not_found")
			return
		}
		if errors.Is(err, blob.ErrInvalidID) {
			abortJSON(c, http.StatusBadRequest, "invalid_request")
			return
		}
		c.Error(err)
		abortJSON(c, http.StatusInternalServerError, "internal")
		return
	}
	c.Data(http.StatusOK, "application/octet-stream", data)
}
