// admin/static.go 对应 admin/static.mjs：静态资源托管（WebUI）。
//   - 优先从磁盘读取（CCP_UI_DIR 或 <root>/web/dist）；
//   - 没有磁盘文件时回落到编译时嵌入的 UI 资源（go:embed ui/dist 或 server/ui-bundle.mjs 转换产物）；
//   - /ui/* 是 SPA（history 路由）：无扩展名且非文件 → index.html。
//   - / → UI 外壳（有 UI 时）；UI 不存在时返回纯文本 OK（兼容旧探活）。
package admin

import (
	"encoding/base64"
	"encoding/json"
	"io"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"ccp-console/internal/config"
)

var mimeByExt = map[string]string{
	".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml",
	".png": "image/png", ".ico": "image/x-icon", ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf",
	".txt": "text/plain; charset=utf-8", ".map": "application/json", ".webmanifest": "application/manifest+json",
}

// EmbeddedBundle 由 main 通过 //go:embed 注入：JSON 形式的 {build, files:{name:{type,body,base64}}}。
// 见 cmd/ccp-console/embed.go。
var EmbeddedBundle []byte

type embFile struct {
	Type   string `json:"type"`
	Body   string `json:"body"`
	Base64 bool   `json:"base64"`
}
type embBundle struct {
	Build string             `json:"build"`
	Files map[string]embFile `json:"files"`
}

var (
	embeddedLoaded bool
	embedded       *embBundle
)

func loadEmbedded() *embBundle {
	if embeddedLoaded {
		return embedded
	}
	embeddedLoaded = true
	if os.Getenv("CCP_UI_DISABLE_EMBED") == "1" || len(EmbeddedBundle) == 0 {
		return nil
	}
	var b embBundle
	if err := json.Unmarshal(EmbeddedBundle, &b); err != nil {
		return nil
	}
	if len(b.Files) == 0 {
		return nil
	}
	embedded = &b
	return embedded
}

func uiDir() string {
	if d := os.Getenv("CCP_UI_DIR"); d != "" {
		return d
	}
	return filepath.Join(config.RootDir(), "web", "dist")
}

func contentTypeFor(name string) string {
	ext := strings.ToLower(filepath.Ext(name))
	if t, ok := mimeByExt[ext]; ok {
		return t
	}
	if t := mime.TypeByExtension(ext); t != "" {
		return t
	}
	return "application/octet-stream"
}

func readDisk(rel string) ([]byte, string, bool) {
	dir := uiDir()
	clean := filepath.Clean("/" + rel)
	full := filepath.Join(dir, clean)
	absDir, _ := filepath.Abs(dir)
	absFull, _ := filepath.Abs(full)
	if !strings.HasPrefix(absFull, absDir+string(os.PathSeparator)) && absFull != absDir {
		return nil, "", false
	}
	st, err := os.Stat(absFull)
	if err != nil || st.IsDir() {
		return nil, "", false
	}
	b, err := os.ReadFile(absFull)
	if err != nil {
		return nil, "", false
	}
	return b, contentTypeFor(rel), true
}

func readEmbeddedFile(name string) ([]byte, string, bool) {
	emb := loadEmbedded()
	if emb == nil {
		return nil, "", false
	}
	f, ok := emb.Files[name]
	if !ok {
		return nil, "", false
	}
	t := f.Type
	if t == "" {
		t = contentTypeFor(name)
	}
	if f.Base64 {
		b, err := base64.StdEncoding.DecodeString(f.Body)
		if err != nil {
			return nil, "", false
		}
		return b, t, true
	}
	return []byte(f.Body), t, true
}

// UIAvailable 返回 UI 来源（disk / embedded）或 nil。
func UIAvailable() map[string]any {
	if _, _, ok := readDisk("index.html"); ok {
		return map[string]any{"source": "disk", "build": ""}
	}
	if _, _, ok := readEmbeddedFile("index.html"); ok {
		emb := loadEmbedded()
		return map[string]any{"source": "embedded", "build": emb.Build}
	}
	return nil
}

func sendFile(w http.ResponseWriter, body []byte, ctype, cache string) {
	w.Header().Set("Content-Type", ctype)
	w.Header().Set("Cache-Control", cache)
	w.WriteHeader(200)
	_, _ = w.Write(body)
}

var hashedRe = regexp.MustCompile(`\.[0-9a-f]{8,}\.`)

func cacheFor(rel string) string {
	if hashedRe.MatchString(rel) || strings.HasPrefix(rel, "static/") {
		return "public, max-age=31536000, immutable"
	}
	return "no-cache"
}

// HandleStatic 处理 / 与 /ui/* 的静态请求。返回 true 表示已响应。
func HandleStatic(w http.ResponseWriter, r *http.Request) bool {
	if r.Method != "GET" && r.Method != "HEAD" {
		return false
	}
	path := r.URL.Path
	if path == "/" {
		if UIAvailable() == nil {
			return false
		}
		if b, t, ok := readDisk("index.html"); ok {
			sendFile(w, b, t, "no-cache")
			return true
		}
		if b, t, ok := readEmbeddedFile("index.html"); ok {
			sendFile(w, b, t, "no-cache")
			return true
		}
		return false
	}
	if path == "/ui" || strings.HasPrefix(path, "/ui/") {
		rel := ""
		if path != "/ui" {
			rel = strings.TrimPrefix(path, "/ui/")
		}
		if rel != "" {
			if b, t, ok := readDisk(rel); ok {
				sendFile(w, b, t, cacheFor(rel))
				return true
			}
			if b, t, ok := readEmbeddedFile(rel); ok {
				sendFile(w, b, t, cacheFor(rel))
				return true
			}
		}
		if filepath.Ext(rel) == "" {
			if b, t, ok := readDisk("index.html"); ok {
				sendFile(w, b, t, "no-cache")
				return true
			}
			if b, t, ok := readEmbeddedFile("index.html"); ok {
				sendFile(w, b, t, "no-cache")
				return true
			}
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(404)
		_, _ = io.WriteString(w, `{"error":{"message":"UI asset not found","type":"not_found"}}`)
		return true
	}
	return false
}
