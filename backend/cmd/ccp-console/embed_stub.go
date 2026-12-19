//go:build !embedui

package main

// 默认构建（不带 -tags embedui）：不嵌入 WebUI，运行时从磁盘（CCP_UI_DIR 或 <root>/web/dist）读取。
