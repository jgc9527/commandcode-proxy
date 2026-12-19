package translate

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strings"
)

// decodeWebSearchResultBlocks 对应 decodeWebSearchResultBlocks：把 web_search_tool_result.content 还原成模型可读文本。
func decodeWebSearchResultBlocks(content any) string {
	arr, ok := content.([]any)
	if !ok {
		ec := ""
		if m, ok := content.(map[string]any); ok {
			ec = strOf(m["error_code"])
		}
		if ec == "" {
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
		title := ""
		url := ""
		snippet := ""
		if m != nil {
			title = strOf(m["title"])
			url = strOf(m["url"])
			if enc := strOf(m["encrypted_content"]); enc != "" {
				if raw, err := base64.StdEncoding.DecodeString(enc); err == nil {
					var obj map[string]any
					if json.Unmarshal(raw, &obj) == nil {
						snippet = strOf(obj["s"])
					}
				}
			}
		}
		if title == "" {
			title = url
		}
		parts = append(parts, fmt.Sprintf("%d. **%s**\n   %s\n   %s", i+1, title, url, snippet))
	}
	return strings.Join(parts, "\n\n")
}
