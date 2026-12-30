package httpapi

import (
	"net/http"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"go.uber.org/zap"
)

const (
	ctxKeyRequestID    = "obsremote.request_id"
	maxRequestIDLength = 64
	maxRouteLogLength  = 128
)

// isValidRequestID 只接受可打印 ASCII 且不含空白的请求 ID，避免把任意请求头写进日志与响应头。
func isValidRequestID(id string) bool {
	if id == "" || len(id) > maxRequestIDLength {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		if c < 0x21 || c > 0x7e {
			return false
		}
	}
	return true
}

// requestID 为每个请求确定一个请求 ID：沿用上游合法的 X-Request-Id，否则生成新的，
// 并写入上下文与响应头，供访问日志与排障关联。
func requestID() gin.HandlerFunc {
	return func(c *gin.Context) {
		id := c.GetHeader("X-Request-Id")
		if !isValidRequestID(id) {
			id = uuid.NewString()
		}
		c.Set(ctxKeyRequestID, id)
		c.Header("X-Request-Id", id)
		c.Next()
	}
}

// accessLog 记录结构化访问日志：只记录方法、路由模板、状态码、耗时、客户端 IP 与请求 ID，
// 不记录请求体、请求头（Authorization）与配对码等敏感内容。
func accessLog(logger *zap.Logger) gin.HandlerFunc {
	return func(c *gin.Context) {
		start := time.Now()
		c.Next()
		status := c.Writer.Status()
		fields := []zap.Field{
			zap.String("request_id", c.GetString(ctxKeyRequestID)),
			zap.String("method", c.Request.Method),
			zap.String("route", routeForLog(c)),
			zap.Int("status", status),
			zap.Duration("latency", time.Since(start)),
			zap.String("client_ip", c.ClientIP()),
		}
		if errs := c.Errors.String(); errs != "" {
			fields = append(fields, zap.String("errors", errs))
		}
		switch {
		case status >= http.StatusInternalServerError:
			logger.Error("http request", fields...)
		case status >= http.StatusBadRequest:
			logger.Warn("http request", fields...)
		default:
			logger.Info("http request", fields...)
		}
	}
}

// routeForLog 优先用路由模板（低基数、不含具体 id），未匹配路由时退回实际路径并截断。
func routeForLog(c *gin.Context) string {
	if route := c.FullPath(); route != "" {
		return route
	}
	p := c.Request.URL.Path
	if len(p) > maxRouteLogLength {
		p = p[:maxRouteLogLength]
	}
	return p
}

// recovery 捕获处理器 panic，用结构化日志记录，并返回统一的错误响应。
func recovery(logger *zap.Logger) gin.HandlerFunc {
	return gin.CustomRecovery(func(c *gin.Context, recovered any) {
		logger.Error("panic recovered",
			zap.String("request_id", c.GetString(ctxKeyRequestID)),
			zap.Any("panic", recovered),
			zap.String("route", routeForLog(c)),
		)
		abortJSON(c, http.StatusInternalServerError, "internal")
	})
}
