// Package util 对应 util.mjs：无依赖的公共工具。
package util

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/url"
	"regexp"
	"strings"
	"time"
)

var nonAlnum = regexp.MustCompile(`[^a-z0-9]+`)

// SlugifyProjectPath：CLI 的 slug 规则（@sindresorhus/slugify 的等价物）。
func SlugifyProjectPath(p string) string {
	s := nonAlnum.ReplaceAllString(strings.ToLower(p), "-")
	s = strings.Trim(s, "-")
	if s == "" {
		return "root"
	}
	return s
}

// GenerateTraceparent：W3C Trace Context。
func GenerateTraceparent() string {
	traceID := make([]byte, 16)
	parentID := make([]byte, 8)
	_, _ = rand.Read(traceID)
	_, _ = rand.Read(parentID)
	return "00-" + hex.EncodeToString(traceID) + "-" + hex.EncodeToString(parentID) + "-01"
}

func NowUnix() int64 { return time.Now().Unix() }

func GetDateStr() string { return time.Now().UTC().Format("2006-01-02") }

// ToWireToolOutputValue：CLI 的 toWireToolOutput：只取文本块，用 '\n' 拼接。
func ToWireToolOutputValue(content any) string {
	switch c := content.(type) {
	case nil:
		return ""
	case string:
		return c
	case []any:
		parts := []string{}
		for _, item := range c {
			m, ok := item.(map[string]any)
			if !ok {
				continue
			}
			if m["type"] == "text" {
				if s, ok := m["text"].(string); ok {
					parts = append(parts, s)
				} else {
					parts = append(parts, "")
				}
			}
		}
		return strings.Join(parts, "\n")
	default:
		return fmt.Sprint(c)
	}
}

// TryParseJSON：失败返回空对象。
func TryParseJSON(s string) any {
	var v any
	if err := jsonUnmarshal([]byte(s), &v); err != nil {
		return map[string]any{}
	}
	if v == nil {
		return map[string]any{}
	}
	return v
}

var wireUUIDRe = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

func IsWireUUID(v string) bool { return wireUUIDRe.MatchString(v) }

// HostnameOf 提取 URL 主机名（小写）。
func HostnameOf(raw string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return ""
	}
	return strings.ToLower(u.Hostname())
}

// DomainMatches 域名匹配（支持 *.example.com）。
func DomainMatches(hostname, domain string) bool {
	d := strings.ToLower(strings.TrimSpace(domain))
	d = strings.TrimPrefix(d, "*.")
	if d == "" {
		return false
	}
	return hostname == d || strings.HasSuffix(hostname, "."+d)
}

// KeyIDOf 由 apiKey 派生 8 位 keyId（不可逆）。
func KeyIDOf(apiKey string) string {
	sum := sha256.Sum256([]byte(apiKey))
	return hex.EncodeToString(sum[:])[:8]
}

var wsRe = regexp.MustCompile(`\s+`)

// SummarizeUpstreamError 把上游错误体摘要成单行（截断到 limit 字符、压掉换行）。
func SummarizeUpstreamError(text string, limit int) string {
	if text == "" {
		return ""
	}
	if limit <= 0 {
		limit = 500
	}
	flat := strings.TrimSpace(wsRe.ReplaceAllString(text, " "))
	if len(flat) > limit {
		return fmt.Sprintf("%s…(%d more)", flat[:limit], len(flat)-limit)
	}
	return flat
}

// Sleep 毫秒睡眠。
func Sleep(ms int) { time.Sleep(time.Duration(ms) * time.Millisecond) }
