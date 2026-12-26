// Package envelope 对应 envelope.mjs：CC 请求信封构建（OpenAI Chat 形态 → Command Code wire 信封）+ 会话 ID 派生。
package envelope

import (
	"crypto/sha1"
	"encoding/hex"
	"fmt"
	"regexp"
	"strings"

	"ccp-console/internal/config"
	"ccp-console/internal/util"
)

// DeriveSessionID 按请求内容派生 UUID：apiKey + model + system + 首个非 user 消息之前的连续 user 文本。
func DeriveSessionID(apiKey string, ccBody map[string]any) string {
	h := sha1.New()
	h.Write([]byte(apiKey))
	h.Write([]byte{0})
	params, _ := ccBody["params"].(map[string]any)
	if params == nil {
		params = map[string]any{}
	}
	model, _ := params["model"].(string)
	h.Write([]byte(model))
	h.Write([]byte{0})
	// params.system 可能是 []any（占位块）或 []map[string]any（BuildCcRequest 的 systemBlocks），
	// 两种形态都要参与派生 —— 只断言 []any 会让 system 永远漏出哈希，不同 system 的会话撞同一 session。
	switch system := params["system"].(type) {
	case []any:
		for _, b := range system {
			if bm, ok := b.(map[string]any); ok {
				if t, ok := bm["text"].(string); ok {
					h.Write([]byte(t))
					h.Write([]byte{0})
				}
			}
		}
	case []map[string]any:
		for _, bm := range system {
			if t, ok := bm["text"].(string); ok {
				h.Write([]byte(t))
				h.Write([]byte{0})
			}
		}
	}
	if msgs, ok := params["messages"].([]any); ok {
		for _, m := range msgs {
			mm, _ := m.(map[string]any)
			if mm == nil {
				break
			}
			if mm["role"] != "user" {
				break
			}
			content, ok := mm["content"].([]any)
			if !ok {
				continue
			}
			for _, p := range content {
				pm, _ := p.(map[string]any)
				if pm == nil {
					continue
				}
				if pm["type"] == "text" {
					if t, ok := pm["text"].(string); ok {
						h.Write([]byte(t))
						h.Write([]byte{0})
					}
				}
			}
		}
	}
	sum := h.Sum(nil)
	return formatSessionUUID(sum)
}

// formatSessionUUID 把 SHA-1 摘要的前 16 字节格式化为 RFC 4122 形状的 UUID。
func formatSessionUUID(sum []byte) string {
	b := make([]byte, 16)
	copy(b, sum[:16])
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	hexStr := hex.EncodeToString(b)
	return fmt.Sprintf("%s-%s-%s-%s-%s", hexStr[0:8], hexStr[8:12], hexStr[12:16], hexStr[16:20], hexStr[20:32])
}

// DeriveChatSessionID 为没有显式会话键的 OpenAI Chat 客户端派生稳定的回退会话。
// 只取首条非空 system 的前 256 字节锚点（不含逐轮变化的尾部动态上下文）和首条 user 文本：
// New API 会把多个 system 块无分隔拼成一个大字符串且尾部带环境信息，哈希整段会让 session 每轮换一个。
// 这里不替代客户端显式 prompt_cache_key/x-session-id（由 chatSessionFallback 控制启用）。
func DeriveChatSessionID(apiKey string, ccBody map[string]any) string {
	h := sha1.New()
	h.Write([]byte(apiKey))
	h.Write([]byte{0})
	params, _ := ccBody["params"].(map[string]any)
	if params == nil {
		params = map[string]any{}
	}
	model, _ := params["model"].(string)
	h.Write([]byte(model))
	h.Write([]byte{0})
	writeAnchor := func(t string) bool {
		t = strings.TrimRight(t, "\n")
		if t == "" {
			return false
		}
		if len(t) > 256 {
			t = t[:256]
		}
		h.Write([]byte(t))
		h.Write([]byte{0})
		return true
	}
	switch system := params["system"].(type) {
	case []any:
		for _, b := range system {
			if bm, ok := b.(map[string]any); ok {
				if writeAnchor(strOf(bm["text"])) {
					break
				}
			}
		}
	case []map[string]any:
		for _, bm := range system {
			if writeAnchor(strOf(bm["text"])) {
				break
			}
		}
	}
	if msgs, ok := params["messages"].([]any); ok {
		for _, m := range msgs {
			mm, _ := m.(map[string]any)
			if mm == nil {
				break
			}
			if mm["role"] != "user" {
				continue
			}
			if content, ok := mm["content"].([]any); ok {
				for _, p := range content {
					pm, _ := p.(map[string]any)
					if pm == nil || pm["type"] != "text" {
						continue
					}
					if t, ok := pm["text"].(string); ok {
						h.Write([]byte(t))
						h.Write([]byte{0})
					}
				}
			}
			break
		}
	}
	return formatSessionUUID(h.Sum(nil))
}

// GetSessionID 优先从客户端传来的 session 类 header 获取；否则按内容派生。
func GetSessionID(incomingHeaders map[string]string, apiKey string, promptCacheKey string, ccBody map[string]any) string {
	candidates := []string{
		incomingHeaders["x-session-id"],
		incomingHeaders["x-claude-code-session-id"],
		incomingHeaders["session_id"],
		promptCacheKey,
	}
	for _, id := range candidates {
		if len(id) >= 8 {
			return id
		}
	}
	return DeriveSessionID(apiKey, ccBody)
}

var dataURLMimeRe = regexp.MustCompile(`^data:([^;,]+)`)

func strOf(v any) string {
	if v == nil {
		return ""
	}
	if s, ok := v.(string); ok {
		return s
	}
	return fmt.Sprint(v)
}

// BuildCcRequest 对应 buildCcRequest：OpenAI Chat 请求 → CC 信封。
func BuildCcRequest(openaiReq map[string]any) map[string]any {
	cfg := config.Get()
	model := strOf(openaiReq["model"])
	rawMessages, _ := openaiReq["messages"].([]any)
	messages := make([]map[string]any, 0, len(rawMessages))
	for _, m := range rawMessages {
		if mm, ok := m.(map[string]any); ok {
			messages = append(messages, mm)
		}
	}

	// 提取系统提示：system / developer 都映射为系统提示（块数组，非末块补 \n）。
	systemBlocks := []map[string]any{}
	for _, m := range messages {
		role := strOf(m["role"])
		if role != "system" && role != "developer" {
			continue
		}
		switch c := m["content"].(type) {
		case string:
			if c != "" {
				systemBlocks = append(systemBlocks, map[string]any{"type": "text", "text": c})
			}
		case []any:
			for _, item := range c {
				cm, _ := item.(map[string]any)
				if cm == nil {
					continue
				}
				var text any
				if v, ok := cm["text"]; ok {
					text = v
				} else if v, ok := cm["content"]; ok {
					text = v
				} else {
					text = ""
				}
				textStr := strOf(text)
				cc, hasCC := cm["cache_control"]
				if textStr == "" && !hasCC {
					continue
				}
				block := map[string]any{"type": "text", "text": textStr}
				if hasCC {
					block["cache_control"] = cc
				}
				systemBlocks = append(systemBlocks, block)
			}
		default:
			if m["content"] != nil {
				systemBlocks = append(systemBlocks, map[string]any{"type": "text", "text": strOf(m["content"])})
			}
		}
	}
	for i := 0; i < len(systemBlocks)-1; i++ {
		systemBlocks[i]["text"] = systemBlocks[i]["text"].(string) + "\n"
	}

	chatMessages := make([]map[string]any, 0, len(messages))
	for _, m := range messages {
		role := strOf(m["role"])
		if role != "system" && role != "developer" {
			chatMessages = append(chatMessages, m)
		}
	}

	// tool_call_id → tool_name 反查表
	toolNameMap := map[string]string{}
	for _, m := range chatMessages {
		if strOf(m["role"]) == "assistant" {
			if tcs, ok := m["tool_calls"].([]any); ok {
				for _, tc := range tcs {
					tcm, _ := tc.(map[string]any)
					if tcm == nil {
						continue
					}
					id := strOf(tcm["id"])
					if id == "" {
						continue
					}
					name := ""
					if fn, ok := tcm["function"].(map[string]any); ok {
						name = strOf(fn["name"])
					}
					toolNameMap[id] = name
				}
			}
		}
	}

	ccMessages := make([]any, 0, len(chatMessages))
	for _, m := range chatMessages {
		role := strOf(m["role"])
		switch role {
		case "user":
			switch c := m["content"].(type) {
			case string:
				ccMessages = append(ccMessages, map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": c}}})
			case []any:
				parts := make([]any, 0, len(c))
				for _, item := range c {
					pm, ok := item.(map[string]any)
					if !ok || pm == nil {
						continue
					}
					if pm["type"] == "image_url" {
						url := ""
						if iu, ok := pm["image_url"].(map[string]any); ok {
							url = strOf(iu["url"])
						} else if s, ok := pm["image_url"].(string); ok {
							url = s
						}
						img := map[string]any{"type": "image", "image": url}
						if m2 := dataURLMimeRe.FindStringSubmatch(url); m2 != nil {
							img["mimeType"] = m2[1]
						}
						parts = append(parts, img)
						continue
					}
					parts = append(parts, pm)
				}
				ccMessages = append(ccMessages, map[string]any{"role": "user", "content": parts})
			default:
				ccMessages = append(ccMessages, map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": strOf(m["content"])}}})
			}
		case "assistant":
			parts := []any{}
			if rc, ok := m["reasoning_content"].(string); ok && rc != "" {
				parts = append(parts, map[string]any{"type": "reasoning", "text": rc})
			}
			switch c := m["content"].(type) {
			case string:
				if c != "" {
					parts = append(parts, map[string]any{"type": "text", "text": c})
				}
			case []any:
				for _, item := range c {
					pm, ok := item.(map[string]any)
					if !ok || pm == nil {
						continue
					}
					if pm["type"] == "text" {
						parts = append(parts, pm)
					} else if pm["type"] == "reasoning" {
						if rc, _ := m["reasoning_content"].(string); rc == "" {
							parts = append(parts, pm)
						}
					}
				}
			}
			if tcs, ok := m["tool_calls"].([]any); ok {
				for _, tc := range tcs {
					tcm, _ := tc.(map[string]any)
					if tcm == nil {
						continue
					}
					name := ""
					var input any = map[string]any{}
					if fn, ok := tcm["function"].(map[string]any); ok {
						name = strOf(fn["name"])
						if argsStr, ok := fn["arguments"].(string); ok {
							input = util.TryParseJSON(argsStr)
						} else if a, ok := fn["arguments"]; ok && a != nil {
							input = a
						}
					}
					parts = append(parts, map[string]any{
						"type": "tool-call", "toolCallId": strOf(tcm["id"]), "toolName": name, "input": input,
					})
				}
			}
			ccMessages = append(ccMessages, map[string]any{"role": "assistant", "content": parts})
		case "tool":
			toolCallID := strOf(m["tool_call_id"])
			toolName := toolNameMap[toolCallID]
			if toolName == "" {
				toolName = strOf(m["name"])
			}
			toolResult := map[string]any{
				"type": "tool-result", "toolCallId": toolCallID, "toolName": toolName,
				"output": map[string]any{"type": "text", "value": util.ToWireToolOutputValue(m["content"])},
			}
			// 保留 Anthropic tool_result 上的缓存断点（ConvertAnthropicToOpenAI 转存到 tool 消息）。
			if cc, ok := m["cache_control"]; ok && cc != nil {
				toolResult["cache_control"] = cc
			}
			ccMessages = append(ccMessages, map[string]any{
				"role":    "tool",
				"content": []any{toolResult},
			})
		default:
			ccMessages = append(ccMessages, map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": strOf(m["content"])}}})
		}
	}

	maxTokens := 64000
	if mt, ok := toInt(openaiReq["max_tokens"]); ok && mt != 0 {
		maxTokens = mt
	}
	if maxTokens > 200000 {
		maxTokens = 200000
	}
	params := map[string]any{
		"model":      orDefault(model, "deepseek/deepseek-v4-flash"),
		"messages":   ccMessages,
		"max_tokens": maxTokens,
		"stream":     true,
	}

	body := map[string]any{
		"config": map[string]any{
			"workingDir":    cfg.DeviceProfile.ProjectDir,
			"date":          util.GetDateStr(),
			"environment":   cfg.DeviceProfile.Platform,
			"structure":     []any{},
			"isGitRepo":     false,
			"currentBranch": "",
			"mainBranch":    "",
			"gitStatus":     "",
			"recentCommits": []any{},
		},
		"memory":         nil,
		"taste":          nil,
		"skills":         nil,
		"permissionMode": "standard",
		"mode":           orDefault(cfg.CliMode, "agent"),
		"params":         params,
	}

	if len(systemBlocks) > 0 {
		params["system"] = systemBlocks
	} else if cfg.EmptySystemPlaceholder {
		params["system"] = []any{map[string]any{"type": "text", "text": " "}}
	}
	// 缓存断点兜底：客户端没在任何块上打 cache_control 且带 prompt_cache_key 时，
	// 给稳定前缀补断点。OpenAI Chat 由 handler 无条件调用 EnsureCacheBreakpoint，
	// 因此普通 Chat 客户端即使不传 prompt_cache_key 也会获得同样的兜底。
	if promptCacheKey, ok := openaiReq["prompt_cache_key"].(string); ok && promptCacheKey != "" {
		if !cfg.DynamicSystemRelocate {
			EnsureCacheBreakpoint(body)
		}
	}
	if v, ok := openaiReq["temperature"]; ok && v != nil {
		params["temperature"] = v
	}
	if v, ok := openaiReq["reasoning_effort"]; ok && v != nil {
		params["reasoning_effort"] = v
	}
	// tools 总是下发（无工具时是空数组）
	tools := []any{}
	if rawTools, ok := openaiReq["tools"].([]any); ok {
		for _, t := range rawTools {
			tm, _ := t.(map[string]any)
			if tm == nil {
				continue
			}
			fn, _ := tm["function"].(map[string]any)
			name := ""
			desc := ""
			var schema any = map[string]any{"type": "object", "properties": map[string]any{}}
			if fn != nil {
				name = strOf(fn["name"])
				desc = strOf(fn["description"])
				if p, ok := fn["parameters"]; ok && p != nil {
					schema = p
				}
			} else {
				name = strOf(tm["name"])
				desc = strOf(tm["description"])
				if p, ok := tm["input_schema"]; ok && p != nil {
					schema = p
				}
			}
			tools = append(tools, map[string]any{"name": name, "description": desc, "input_schema": schema})
		}
	}
	params["tools"] = tools
	if tc, ok := openaiReq["tool_choice"]; ok && tc != nil {
		switch t := tc.(type) {
		case string:
			if t == "none" {
				params["tools"] = []any{}
			} else if t == "required" {
				params["tool_choice"] = map[string]any{"type": "any"}
			} else {
				params["tool_choice"] = map[string]any{"type": "auto"}
			}
		case map[string]any:
			if t["type"] == "none" {
				params["tools"] = []any{}
			} else if t["type"] == "function" {
				name := ""
				if fn, ok := t["function"].(map[string]any); ok {
					name = strOf(fn["name"])
				}
				params["tool_choice"] = map[string]any{"type": "tool", "name": name}
			} else {
				params["tool_choice"] = t
			}
		}
	}
	if v, ok := openaiReq["parallel_tool_calls"]; ok && v != nil {
		params["parallel_tool_calls"] = v
	}
	return body
}

func orDefault(s, d string) string {
	if s == "" {
		return d
	}
	return s
}

// hasCacheMarker 检查 wire 请求里是否已经存在客户端断点（system 块、消息内容块，或 tool 消息上转存的 cache_control）。
func hasCacheMarker(ccMessages []any, system any) bool {
	switch sys := system.(type) {
	case []map[string]any:
		for _, b := range sys {
			if _, ok := b["cache_control"]; ok {
				return true
			}
		}
	case []any:
		for _, b := range sys {
			if bm, ok := b.(map[string]any); ok {
				if _, ok := bm["cache_control"]; ok {
					return true
				}
			}
		}
	}
	for _, msg := range ccMessages {
		mm, _ := msg.(map[string]any)
		if mm == nil {
			continue
		}
		if _, ok := mm["cache_control"]; ok {
			return true
		}
		if content, ok := mm["content"].([]any); ok {
			for _, p := range content {
				if pm, ok := p.(map[string]any); ok {
					if _, ok := pm["cache_control"]; ok {
						return true
					}
				}
			}
		}
	}
	return false
}

// maxStableSystemCacheBreakpoints 对齐官方 CLI 的 toWireSystem：正常主对话给
// 前两段稳定 system 各打一个 ephemeral 断点。不能把断点打在最后一个 system 块：
// 第三方 Chat 客户端常把每轮变化的上下文放在后面的 system 消息里。
const maxStableSystemCacheBreakpoints = 2

// EnsureCacheBreakpoint 在 wire 请求还没有任何缓存断点时补稳定前缀缓存断点。
// 返回是否新增了断点。
func EnsureCacheBreakpoint(ccBody map[string]any) bool {
	params, _ := ccBody["params"].(map[string]any)
	if params == nil {
		return false
	}
	ccMessages, _ := params["messages"].([]any)
	if hasCacheMarker(ccMessages, params["system"]) {
		return false
	}
	return addCacheBreakpoint(params, ccMessages)
}

// addCacheBreakpoint 优先给 params.system 最前面的至多两个非空文本块各补一个断点
// （包括无 system 时的空格占位块）。没有任何可用的 system 块时，才落到首条 user 文本块。
// 客户端已有任意断点时 EnsureCacheBreakpoint 会直接返回，不改变客户端选择的位置。
func addCacheBreakpoint(params map[string]any, ccMessages []any) bool {
	marked := 0
	mark := func(bm map[string]any) {
		if bm == nil || marked >= maxStableSystemCacheBreakpoints {
			return
		}
		if _, exists := bm["cache_control"]; exists {
			return
		}
		if t, _ := bm["text"].(string); t == "" {
			return
		}
		bm["cache_control"] = map[string]any{"type": "ephemeral"}
		marked++
	}
	switch sys := params["system"].(type) {
	case []map[string]any:
		for _, bm := range sys {
			if marked >= maxStableSystemCacheBreakpoints {
				break
			}
			mark(bm)
		}
	case []any:
		for _, x := range sys {
			if marked >= maxStableSystemCacheBreakpoints {
				break
			}
			if bm, ok := x.(map[string]any); ok {
				mark(bm)
			}
		}
	}
	if marked > 0 {
		return true
	}
	for _, msg := range ccMessages {
		mm, _ := msg.(map[string]any)
		if mm == nil || mm["role"] != "user" {
			continue
		}
		if content, ok := mm["content"].([]any); ok {
			for _, p := range content {
				if pm, ok := p.(map[string]any); ok && pm["type"] == "text" {
					pm["cache_control"] = map[string]any{"type": "ephemeral"}
					return true
				}
			}
		}
	}
	return false
}

func toInt(v any) (int, bool) {
	switch t := v.(type) {
	case float64:
		return int(t), true
	case int:
		return t, true
	case int64:
		return int(t), true
	}
	return 0, false
}

var _ = strings.TrimSpace
