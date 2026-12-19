// Package websearch 对应 web-search.mjs：Anthropic 服务端工具 web_search_20250305 由本代理调用 /v1/web-search 代为执行。
package websearch

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"time"

	"ccp-console/internal/config"
	"ccp-console/internal/envelope"
	"ccp-console/internal/logging"
	"ccp-console/internal/upstream"
	"ccp-console/internal/util"
)

const Route = "/v1/web-search"

var AdRe = regexp.MustCompile(`(?i)duckduckgo\.com/y\.js|[?&]ad_type=|[?&]ad_provider=`)

// Opts 是 executeWebSearch 的可选参数。
type Opts struct {
	NumResults     int
	AllowedDomains []string
	BlockedDomains []string
}

// Result 是搜索执行结果（要么 ErrorCode 非空，要么 Blocks/TextForModel 有效）。
type Result struct {
	ErrorCode    string
	Blocks       []any
	TextForModel string
}

// Execute 对应 executeWebSearch。
func Execute(ctx context.Context, query, apiKey string, incomingHeaders map[string]string, opts Opts) (Result, error) {
	if strings.TrimSpace(query) == "" {
		return Result{ErrorCode: "invalid_input"}, nil
	}
	cfg := config.Get()
	want := opts.NumResults
	if want <= 0 {
		want = 5
	}
	if want < 1 {
		want = 1
	}
	if want > 10 {
		want = 10
	}
	headers := map[string]string{
		"Content-Type":            "application/json",
		"User-Agent":              "cli",
		"x-command-code-version":  upstream.GetCCVersion(),
		"x-cli-environment":       "production",
		"x-cli-surface":           "cli",
		"x-project-slug":          util.SlugifyProjectPath(cfg.DeviceProfile.ProjectDir),
		"x-taste-learning":        "false",
		"x-session-id":            envelope.GetSessionID(incomingHeaders, apiKey, "", nil),
		"Authorization":           "Bearer " + apiKey,
		"traceparent":             util.GenerateTraceparent(),
	}
	if cfg.ZDR || incomingHeaders["x-cmd-zdr"] == "1" {
		headers["x-cmd-zdr"] = "1"
	}
	body, _ := json.Marshal(map[string]any{"query": strings.TrimSpace(query), "numResults": min(10, want+3)})
	timeoutCtx, cancel := context.WithTimeout(ctx, time.Duration(cfg.WebSearchTimeoutEff)*time.Millisecond)
	defer cancel()
	resp, err := upstream.UpstreamFetch(timeoutCtx, "POST", cfg.APIBase+Route, headers, body)
	if err != nil {
		if ctx.Err() != nil {
			return Result{}, ctx.Err() // 客户端断连，交给上层收尾
		}
		logging.Log("warn", "Web search failed", map[string]any{"message": err.Error(), "timedOut": timeoutCtx.Err() != nil})
		return Result{ErrorCode: "unavailable"}, nil
	}
	defer resp.Body.Close()
	if resp.Status < 200 || resp.Status >= 300 {
		logging.Log("warn", "Web search upstream error", map[string]any{"status": resp.Status})
		if resp.Status == 429 {
			return Result{ErrorCode: "too_many_requests"}, nil
		}
		return Result{ErrorCode: "unavailable"}, nil
	}
	var data map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&data); err != nil {
		return Result{ErrorCode: "unavailable"}, nil
	}
	rawResults, ok := data["results"].([]any)
	if !ok {
		return Result{ErrorCode: "unavailable"}, nil
	}
	filtered := []map[string]any{}
	for _, item := range rawResults {
		m, ok := item.(map[string]any)
		if !ok || m == nil {
			continue
		}
		urlStr, _ := m["url"].(string)
		if urlStr == "" || AdRe.MatchString(urlStr) {
			continue
		}
		h := util.HostnameOf(urlStr)
		if len(opts.AllowedDomains) > 0 {
			allowed := false
			for _, d := range opts.AllowedDomains {
				if util.DomainMatches(h, d) {
					allowed = true
					break
				}
			}
			if !allowed {
				continue
			}
		}
		if len(opts.BlockedDomains) > 0 {
			blocked := false
			for _, d := range opts.BlockedDomains {
				if util.DomainMatches(h, d) {
					blocked = true
					break
				}
			}
			if blocked {
				continue
			}
		}
		filtered = append(filtered, m)
		if len(filtered) >= want {
			break
		}
	}
	blocks := make([]any, 0, len(filtered))
	lines := make([]string, 0, len(filtered))
	for i, m := range filtered {
		urlStr := fmt.Sprint(m["url"])
		title := fmt.Sprint(m["title"])
		if m["title"] == nil {
			title = ""
		}
		snippet := ""
		if s, ok := m["snippet"].(string); ok {
			snippet = s
		}
		encRaw, _ := json.Marshal(map[string]any{"s": snippet})
		blocks = append(blocks, map[string]any{
			"type": "web_search_result", "url": urlStr, "title": title,
			"encrypted_content": base64.StdEncoding.EncodeToString(encRaw), "page_age": nil,
		})
		label := title
		if label == "" {
			label = urlStr
		}
		lines = append(lines, fmt.Sprintf("%d. **%s**\n   %s\n   %s", i+1, label, urlStr, snippet))
	}
	textForModel := "Search results for: " + strings.TrimSpace(query) + "\n\n"
	if len(lines) > 0 {
		textForModel += strings.Join(lines, "\n\n")
	} else {
		textForModel += "(no results)"
	}
	return Result{Blocks: blocks, TextForModel: textForModel}, nil
}

// DecodeResultBlocks 对应 decodeWebSearchResultBlocks（历史回放）。
func DecodeResultBlocks(content any) string {
	arr, ok := content.([]any)
	if !ok {
		ec := ""
		if m, ok := content.(map[string]any); ok {
			ec = fmt.Sprint(m["error_code"])
		}
		if ec == "" || ec == "<nil>" {
			ec = "unavailable"
		}
		return "Search failed: " + ec
	}
	if len(arr) == 0 {
		return "(no results)"
	}
	parts := make([]string, 0, len(arr))
	for i, item := range arr {
		m, _ := item.(map[string]any)
		title, urlStr, snippet := "", "", ""
		if m != nil {
			if s, ok := m["title"].(string); ok {
				title = s
			}
			if s, ok := m["url"].(string); ok {
				urlStr = s
			}
			if enc, ok := m["encrypted_content"].(string); ok && enc != "" {
				if raw, err := base64.StdEncoding.DecodeString(enc); err == nil {
					var obj map[string]any
					if json.Unmarshal(raw, &obj) == nil {
						if s, ok := obj["s"].(string); ok {
							snippet = s
						}
					}
				}
			}
		}
		if title == "" {
			title = urlStr
		}
		parts = append(parts, fmt.Sprintf("%d. **%s**\n   %s\n   %s", i+1, title, urlStr, snippet))
	}
	return strings.Join(parts, "\n\n")
}

var _ = http.StatusOK
