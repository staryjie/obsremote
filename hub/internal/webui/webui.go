// Package webui 内嵌 Hub 管理 Web 界面的静态资源（纯原生 HTML/CSS/JS，无构建步骤）。
package webui

import (
	"embed"
	"io/fs"
)

//go:embed assets/*
var assets embed.FS

// Assets 返回以 assets 目录为根的内嵌文件系统。
func Assets() fs.FS {
	sub, err := fs.Sub(assets, "assets")
	if err != nil {
		// 目录在编译期已由 //go:embed 保证存在，走到这里说明构建损坏。
		panic(err)
	}
	return sub
}
