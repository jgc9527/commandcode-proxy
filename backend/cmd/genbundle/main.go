// Command genbundle：扫描 ui-dist 目录，生成 bundle.json（供 //go:embed 读取）。
// 用法：go run ./cmd/genbundle <ui-dist-dir>
package main

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

var mimeByExt = map[string]string{
	".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml",
	".png": "image/png", ".ico": "image/x-icon", ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf",
	".txt": "text/plain; charset=utf-8", ".map": "application/json", ".webmanifest": "application/manifest+json",
}

type fileEntry struct {
	Type   string `json:"type"`
	Body   string `json:"body"`
	Base64 bool   `json:"base64,omitempty"`
}

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: genbundle <ui-dist-dir>")
		os.Exit(1)
	}
	dir := os.Args[1]
	files := map[string]fileEntry{}
	total := 0
	err := filepath.Walk(dir, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if info.IsDir() {
			return nil
		}
		rel, _ := filepath.Rel(dir, path)
		rel = filepath.ToSlash(rel)
		if rel == "bundle.json" {
			return nil
		}
		b, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		total += len(b)
		ext := strings.ToLower(filepath.Ext(path))
		t := mimeByExt[ext]
		if t == "" {
			t = "application/octet-stream"
		}
		switch ext {
		case ".js", ".css", ".html", ".json", ".svg", ".txt":
			files[rel] = fileEntry{Type: t, Body: string(b)}
		default:
			files[rel] = fileEntry{Type: t, Body: base64.StdEncoding.EncodeToString(b), Base64: true}
		}
		return nil
	})
	if err != nil {
		fmt.Fprintln(os.Stderr, "genbundle:", err)
		os.Exit(1)
	}
	build := ""
	if b, err := os.ReadFile(filepath.Join(dir, "asset-manifest.json")); err == nil {
		var am map[string]any
		if json.Unmarshal(b, &am) == nil {
			if v, ok := am["umi.js"].(string); ok {
				build = v
			}
		}
	}
	bundle := map[string]any{"build": build, "files": files}
	out, _ := json.Marshal(bundle)
	if err := os.WriteFile(filepath.Join(dir, "bundle.json"), out, 0644); err != nil {
		fmt.Fprintln(os.Stderr, "genbundle write:", err)
		os.Exit(1)
	}
	fmt.Printf("genbundle: %d files, %d bytes, build %s\n", len(files), total, build)
}
