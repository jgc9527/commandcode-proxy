//go:build embedui

package main

import (
	"embed"

	"ccp-console/internal/admin"
)

// 构建时带 -tags embedui 且 cmd/ccp-console/ui-dist 存在时，把 WebUI 嵌入二进制。
//
//go:embed ui-dist
var uiDist embed.FS

func init() {
	// 把 embed.FS 转成 admin 期望的 bundle JSON。
	// 由 scripts/embed-ui.mjs 生成 ui-dist/bundle.json（{build, files}），这里直接读它。
	if b, err := uiDist.ReadFile("ui-dist/bundle.json"); err == nil {
		admin.EmbeddedBundle = b
	}
}
