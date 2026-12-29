// Package httpapi 提供 Hub 的 HTTP 路由。
package httpapi

import (
	"net/http"

	"github.com/gin-gonic/gin"
	"go.uber.org/zap"
)

type Deps struct {
	Version string
	Logger  *zap.Logger
}

// NewRouter 构建路由。M0 只有 /healthz，其余 /api/v1 路径返回 404 not_implemented。
func NewRouter(d Deps) *gin.Engine {
	gin.SetMode(gin.ReleaseMode)
	r := gin.New()
	r.Use(gin.Recovery())

	r.GET("/healthz", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{
			"status":          "ok",
			"version":         d.Version,
			"protocolVersion": 1,
		})
	})

	api := r.Group("/api/v1")
	api.Any("/*path", func(c *gin.Context) {
		c.JSON(http.StatusNotFound, gin.H{"error": "not_implemented"})
	})

	return r
}
