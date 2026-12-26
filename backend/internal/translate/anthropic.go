// translate/anthropic.go 对应 translate-anthropic.mjs：Anthropic /v1/messages 请求转换（Anthropic → OpenAI）与 SSE 翻译器。
package translate

import (
	"ccp-console/internal/apierr"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strings"
	"sync"

	"ccp-console/internal/config"
	"ccp-console/internal/logging"
	"ccp-console/internal/util"
)

// FakeThinkingSignature 生成 Claude 形状的假 thinking 签名（base64，首字节 0x12）。
func FakeThinkingSignature(thinkingText string) string {
	if thinkingText == "" {
		thinkingText = "dsh-proxy-thinking"
	}
	sum := sha256.Sum256([]byte(thinkingText))
	seed := sum[:]
	raw := append([]byte{0x12, byte(len(seed))}, seed...)
	return base64.StdEncoding.EncodeToString(raw)
}

var serverToolTypes = map[string]string{
	"web_search_20250305": "web_search",
	"web_fetch_20250910":  "web_fetch",
}

const defaultWebSearchMaxUses = 5

var (
	strippedMu     sync.Mutex
	strippedWarned = map[string]bool{}
)

func warnServerToolStripped(typ string) {
	strippedMu.Lock()
	if strippedWarned[typ] {
		strippedMu.Unlock()
		return
	}
	strippedWarned[typ] = true
	strippedMu.Unlock()
	data := map[string]any{"type": typ}
	if typ == "web_search_20250305" {
		data["hint"] = "set CC_WEB_SEARCH=1 to serve it via /v1/web-search"
	}
	logging.Log("info", "Stripped Anthropic server tool (not executable via CC upstream)", data)
}

// ServerTool 是 web_search 服务端工具的运行状态。
type ServerTool struct {
	Kind           string
	MaxUses        int
	AllowedDomains []string
	BlockedDomains []string
	Used           int
}

// AnthropicToOpenAI 转换结果。
type AnthropicToOpenAI struct {
	OpenAIReq   map[string]any
	ServerTools map[string]*ServerTool
}

// ConvertAnthropicToOpenAI 对应 convertAnthropicToOpenAI。
func ConvertAnthropicToOpenAI(anthropicReq map[string]any) AnthropicToOpenAI {
	cfg := config.Get()
	systemPrompt := ""
	var systemBlocks []any
	if sys, ok := anthropicReq["system"]; ok && sys != nil {
		switch s := sys.(type) {
		case string:
			systemPrompt = s
		case []any:
			for _, b := range s {
				bm, ok := b.(map[string]any)
				if !ok || bm["type"] != "text" {
					continue
				}
				blk := map[string]any{"type": "text", "text": strOf(bm["text"])}
				if cc, ok := bm["cache_control"]; ok && cc != nil {
					blk["cache_control"] = cc
				}
				systemBlocks = append(systemBlocks, blk)
			}
			texts := make([]string, 0, len(systemBlocks))
			for _, b := range systemBlocks {
				texts = append(texts, b.(map[string]any)["text"].(string))
			}
			systemPrompt = strings.Join(texts, "\n")
		}
	}

	toolNameFromID := map[string]string{}
	openaiMessages := []any{}
	if systemPrompt != "" {
		if len(systemBlocks) > 0 {
			openaiMessages = append(openaiMessages, map[string]any{"role": "system", "content": systemBlocks})
		} else {
			openaiMessages = append(openaiMessages, map[string]any{"role": "system", "content": systemPrompt})
		}
	}

	messages, _ := anthropicReq["messages"].([]any)
	for _, m := range messages {
		msg, _ := m.(map[string]any)
		if msg == nil {
			continue
		}
		role := strOf(msg["role"])
		if role == "assistant" {
			textContent := ""
			thinkingContent := ""
			textParts := []any{}
			textHasCache := false
			toolCalls := []any{}
			pushedAny := false
			flushAssistant := func() {
				if len(textParts) == 0 && thinkingContent == "" && len(toolCalls) == 0 {
					return
				}
				var content any
				if len(textParts) > 1 || textHasCache {
					content = textParts
				} else if textContent != "" {
					content = textContent
				} else {
					content = nil
				}
				am := map[string]any{"role": "assistant", "content": content}
				if thinkingContent != "" {
					am["reasoning_content"] = thinkingContent
				}
				if len(toolCalls) > 0 {
					am["tool_calls"] = toolCalls
				}
				openaiMessages = append(openaiMessages, am)
				pushedAny = true
				textContent = ""
				thinkingContent = ""
				textParts = []any{}
				textHasCache = false
				toolCalls = []any{}
			}
			var blocks []any
			if arr, ok := msg["content"].([]any); ok {
				blocks = arr
			} else {
				blocks = []any{map[string]any{"type": "text", "text": strOf(msg["content"])}}
			}
			for _, b := range blocks {
				bm, _ := b.(map[string]any)
				if bm == nil {
					continue
				}
				switch bm["type"] {
				case "text":
					textContent += strOf(bm["text"])
					part := map[string]any{"type": "text", "text": strOf(bm["text"])}
					if cc, ok := bm["cache_control"]; ok && cc != nil {
						part["cache_control"] = cc
						textHasCache = true
					}
					textParts = append(textParts, part)
				case "thinking":
					thinkingContent += strOf(bm["thinking"])
				case "tool_use", "server_tool_use":
					id := strOf(bm["id"])
					name := strOf(bm["name"])
					toolNameFromID[id] = name
					args := "{}"
					if bm["input"] != nil {
						if b, err := json.Marshal(bm["input"]); err == nil {
							args = string(b)
						}
					}
					toolCalls = append(toolCalls, map[string]any{
						"id": id, "type": "function",
						"function": map[string]any{"name": name, "arguments": args},
					})
				case "web_search_tool_result":
					flushAssistant()
					toolUseID := strOf(bm["tool_use_id"])
					name := toolNameFromID[toolUseID]
					if name == "" {
						name = "web_search"
					}
					openaiMessages = append(openaiMessages, map[string]any{
						"role": "tool", "tool_call_id": toolUseID, "name": name,
						"content": decodeWebSearchResultBlocks(bm["content"]),
					})
					pushedAny = true
				}
			}
			flushAssistant()
			if !pushedAny {
				openaiMessages = append(openaiMessages, map[string]any{"role": "assistant", "content": nil})
			}
		} else if role == "user" {
			textContent := ""
			parts := []any{}
			textHasCache := false
			toolResults := []map[string]any{}
			switch c := msg["content"].(type) {
			case string:
				textContent = c
			case []any:
				for _, b := range c {
					bm, _ := b.(map[string]any)
					if bm == nil {
						continue
					}
					switch bm["type"] {
					case "text":
						textContent += strOf(bm["text"])
						part := map[string]any{"type": "text", "text": strOf(bm["text"])}
						if cc, ok := bm["cache_control"]; ok && cc != nil {
							part["cache_control"] = cc
							textHasCache = true
						}
						parts = append(parts, part)
					case "image":
						src, _ := bm["source"].(map[string]any)
						url := ""
						if src != nil {
							if src["type"] == "base64" && strOf(src["data"]) != "" {
								mt := strOf(src["media_type"])
								if mt == "" {
									mt = "image/png"
								}
								url = "data:" + mt + ";base64," + strOf(src["data"])
							} else {
								url = strOf(src["url"])
							}
						}
						if url != "" {
							parts = append(parts, map[string]any{"type": "image_url", "image_url": map[string]any{"url": url}})
						}
					case "tool_result":
						toolResults = append(toolResults, bm)
					}
				}
			}
			for _, tr := range toolResults {
				var toolContent string
				switch tc := tr["content"].(type) {
				case string:
					toolContent = tc
				case []any:
					arr := make([]string, 0, len(tc))
					for _, item := range tc {
						im, _ := item.(map[string]any)
						if im != nil {
							arr = append(arr, strOf(im["text"]))
						}
					}
					toolContent = strings.Join(arr, "\n")
				default:
					toolContent = strOf(tr["content"])
				}
				toolUseID := strOf(tr["tool_use_id"])
				toolMsg := map[string]any{"role": "tool", "tool_call_id": toolUseID, "content": toolContent}
				if name := toolNameFromID[toolUseID]; name != "" {
					toolMsg["name"] = name
				}
				// Anthropic 客户端常把缓存断点打在 tool_result 块上；带到 OpenAI tool 消息上，
				// BuildCcRequest 会原样落到 tool-result part（否则断点丢失，前缀缓存无法建立）。
				if cc, ok := tr["cache_control"]; ok && cc != nil {
					toolMsg["cache_control"] = cc
				}
				openaiMessages = append(openaiMessages, toolMsg)
			}
			if len(parts) > 0 || textContent != "" {
				singleText := len(parts) <= 1 && (len(parts) == 0 || parts[0].(map[string]any)["type"] == "text") && !textHasCache
				var content any
				if singleText {
					content = textContent
				} else {
					content = parts
				}
				openaiMessages = append(openaiMessages, map[string]any{"role": "user", "content": content})
			}
		} else if role == "system" || role == "developer" {
			// 客户端 messages 里的 role:"system"（如 Claude Code 桌面端下发的 # Environment 上下文）：
			// 此前循环只处理 user/assistant 会把它整段静默丢弃。上游 /v1/generate 的 params.messages
			// 不接受 system 角色（400），也不能塞回 params.system（会破坏稳定 system 前缀缓存），
			// 因此原位置转成 user 文本块保留上下文与断点。
			parts := []any{}
			if s, ok := msg["content"].(string); ok {
				if s != "" {
					parts = append(parts, map[string]any{"type": "text", "text": s})
				}
			} else if arr, ok := msg["content"].([]any); ok {
				for _, b := range arr {
					bm, _ := b.(map[string]any)
					if bm == nil {
						continue
					}
					if bm["type"] == "text" || bm["type"] == "" {
						p := map[string]any{"type": "text", "text": strOf(bm["text"])}
						if cc, ok := bm["cache_control"]; ok && cc != nil {
							p["cache_control"] = cc
						}
						parts = append(parts, p)
					}
				}
			}
			if len(parts) > 0 {
				openaiMessages = append(openaiMessages, map[string]any{"role": "user", "content": parts})
			}
		}
	}
	model := strOf(anthropicReq["model"])
	if model == "" {
		model = "deepseek/deepseek-v4-flash"
	}
	maxTokens := 64000
	if mt, ok := toInt(anthropicReq["max_tokens"]); ok && mt != 0 {
		maxTokens = mt
	}
	openaiReq := map[string]any{
		"model":      model,
		"messages":   openaiMessages,
		"max_tokens": maxTokens,
		"stream":     anthropicReq["stream"] == true,
	}

	// 4. tools
	var serverTools map[string]*ServerTool
	if tools, ok := anthropicReq["tools"].([]any); ok && len(tools) > 0 {
		serverTools = map[string]*ServerTool{}
		mapped := []any{}
		for _, t := range tools {
			tm, _ := t.(map[string]any)
			if tm == nil {
				continue
			}
			typ := strOf(tm["type"])
			if kind, ok := serverToolTypes[typ]; ok {
				if !cfg.WebSearch || kind != "web_search" {
					warnServerToolStripped(typ)
					continue
				}
				name := strOf(tm["name"])
				maxUses := defaultWebSearchMaxUses
				if mu, ok := toInt(tm["max_uses"]); ok && mu > 0 {
					maxUses = mu
				}
				var allowed, blocked []string
				if arr, ok := tm["allowed_domains"].([]any); ok && len(arr) > 0 {
					for _, x := range arr {
						allowed = append(allowed, strOf(x))
					}
				}
				if arr, ok := tm["blocked_domains"].([]any); ok && len(arr) > 0 {
					for _, x := range arr {
						blocked = append(blocked, strOf(x))
					}
				}
				serverTools[name] = &ServerTool{Kind: kind, MaxUses: maxUses, AllowedDomains: allowed, BlockedDomains: blocked}
				mapped = append(mapped, map[string]any{
					"type": "function",
					"function": map[string]any{
						"name":        name,
						"description": "Search the web for current information. Returns a numbered list of results with title, URL and snippet. Use it when the answer depends on recent events or facts you are not certain about.",
						"parameters": map[string]any{
							"type":       "object",
							"properties": map[string]any{"query": map[string]any{"type": "string", "description": "The search query"}},
							"required":   []any{"query"},
						},
					},
				})
				continue
			}
			var schema any = map[string]any{"type": "object", "properties": map[string]any{}}
			if s, ok := tm["input_schema"]; ok && s != nil {
				schema = s
			}
			mapped = append(mapped, map[string]any{
				"type": "function",
				"function": map[string]any{
					"name": strOf(tm["name"]), "description": strOf(tm["description"]), "parameters": schema,
				},
			})
		}
		if len(mapped) > 0 {
			openaiReq["tools"] = mapped
		}
	}

	// 5. tool_choice
	if tc, ok := anthropicReq["tool_choice"].(map[string]any); ok && tc != nil {
		switch tc["type"] {
		case nil, "auto":
			openaiReq["tool_choice"] = "auto"
		case "any":
			openaiReq["tool_choice"] = "required"
		case "tool":
			openaiReq["tool_choice"] = map[string]any{"type": "function", "function": map[string]any{"name": strOf(tc["name"])}}
		case "none":
			openaiReq["tool_choice"] = "none"
		}
	}
	if v, ok := anthropicReq["temperature"]; ok && v != nil {
		openaiReq["temperature"] = v
	}
	if v, ok := anthropicReq["top_p"]; ok && v != nil {
		openaiReq["top_p"] = v
	}
	if v, ok := anthropicReq["stop_sequences"]; ok && v != nil {
		openaiReq["stop"] = v
	}
	if md, ok := anthropicReq["metadata"].(map[string]any); ok {
		if u := strOf(md["user_id"]); u != "" {
			openaiReq["user"] = u
		}
	}
	// 7. thinking → reasoning_effort
	if th, ok := anthropicReq["thinking"].(map[string]any); ok && th != nil {
		switch th["type"] {
		case "disabled", "none":
		case "adaptive":
			if e := strOf(th["effort"]); e != "" {
				openaiReq["reasoning_effort"] = e
			} else {
				openaiReq["reasoning_effort"] = "medium"
			}
		default:
			if bt, ok := toInt(th["budget_tokens"]); ok {
				switch {
				case bt >= 10000:
					openaiReq["reasoning_effort"] = "high"
				case bt >= 5000:
					openaiReq["reasoning_effort"] = "medium"
				default:
					openaiReq["reasoning_effort"] = "low"
				}
			}
		}
	}
	return AnthropicToOpenAI{OpenAIReq: openaiReq, ServerTools: serverTools}
}

// ── Anthropic SSE 翻译器 ──

// PendingSearch 是一次待执行的 server tool 调用。
type PendingSearch struct {
	ID                 string
	Name               string
	Input              map[string]any
	UpstreamToolCallID string
}

// UsageCarry 是搜索循环跨轮 usage 累加。
type UsageCarry struct {
	Input      int
	Output     int
	Cached     int
	CacheWrite int
}

// AnthropicCtx 是翻译器的共享上下文（搜索循环多轮复用）。
type AnthropicCtx struct {
	BytesReceived        int
	LastCcEvent          string
	InputTokens          int
	OutputTokens         int
	CachedInputTokens    int
	CacheWriteTokens     int
	UpstreamError        *apierr.Mapped
	ServerTools          map[string]*ServerTool
	PendingSearches      []PendingSearch
	UsageCarry           *UsageCarry
	SearchCount          int
	NextBlockIndex       int
	SuppressMessageStart bool
	ThinkingAll          string
	RoundText            string
}

// AnthropicSseTranslator 逐行产生 Anthropic SSE 事件。
type AnthropicSseTranslator struct {
	model     string
	messageID string
	ctx       *AnthropicCtx

	nextBlockIndex    int
	currentBlockIndex int
	currentBlockType  string
	blockStarted      bool
	inputTokens       int
	outputTokens      int
	cachedInputTokens int
	cacheWriteTokens  int
	noCacheTokens     int
	hasNoCache        bool
	// lastUsage 保留上一个 usage 事件（finish-step）的解析结果，供 MergeUsage 合并：
	// finish 的汇总可能省略缓存字段，不能把 finish-step 已上报的命中清零。
	lastUsage           *Usage
	stopReason          string
	finishNorm          string
	sawFinish           bool
	hasError            bool
	currentThinkingText string
	started             bool
}

// NewAnthropicSseTranslator 创建翻译器；返回首批事件（message_start）。
func NewAnthropicSseTranslator(model, messageID string, ctx *AnthropicCtx) (*AnthropicSseTranslator, []string) {
	t := &AnthropicSseTranslator{
		model: model, messageID: messageID, ctx: ctx,
		nextBlockIndex: ctx.NextBlockIndex, currentBlockIndex: -1, noCacheTokens: -1,
	}
	first := []string{}
	if !ctx.SuppressMessageStart {
		first = append(first, sseEvent("message_start", map[string]any{
			"type": "message_start",
			"message": map[string]any{
				"id": messageID, "type": "message", "role": "assistant", "content": []any{},
				"model": model, "usage": map[string]any{"input_tokens": 0, "output_tokens": 0},
			},
		}))
	}
	t.started = true
	return t, first
}

func sseEvent(name string, data map[string]any) string {
	b, _ := json.Marshal(data)
	return "event: " + name + "\ndata: " + string(b) + "\n\n"
}

func (t *AnthropicSseTranslator) closeBlock() string {
	if !t.blockStarted {
		return ""
	}
	idx := t.currentBlockIndex
	typ := t.currentBlockType
	out := ""
	if typ == "thinking" {
		out += sseEvent("content_block_delta", map[string]any{
			"type": "content_block_delta", "index": idx,
			"delta": map[string]any{"type": "signature_delta", "signature": FakeThinkingSignature(t.currentThinkingText)},
		})
		t.currentThinkingText = ""
	}
	t.blockStarted = false
	t.currentBlockType = ""
	return out + sseEvent("content_block_stop", map[string]any{"type": "content_block_stop", "index": idx})
}

func (t *AnthropicSseTranslator) startBlock(typ string, contentBlock map[string]any) string {
	if !t.blockStarted || t.currentBlockType != typ {
		close := t.closeBlock()
		t.currentBlockIndex = t.nextBlockIndex
		t.nextBlockIndex++
		t.currentBlockType = typ
		t.blockStarted = true
		return close + sseEvent("content_block_start", map[string]any{
			"type": "content_block_start", "index": t.currentBlockIndex, "content_block": contentBlock,
		})
	}
	return ""
}

// ParseLine 解析一行 NDJSON，返回 Anthropic SSE 事件字符串数组。
func (t *AnthropicSseTranslator) ParseLine(line string) []string {
	trimmed := strings.TrimSpace(line)
	if trimmed == "" || trimmed == "[DONE]" {
		return nil
	}
	var event map[string]any
	if err := json.Unmarshal([]byte(trimmed), &event); err != nil {
		return nil
	}
	evType, _ := event["type"].(string)
	if evType == "" {
		return nil
	}
	t.ctx.LastCcEvent = evType
	out := []string{}

	switch evType {
	case "start", "start-step", "text-start", "reasoning-start":
	case "reasoning-delta":
		text := strOf(event["text"])
		if text == "" {
			break
		}
		out = append(out, t.startBlock("thinking", map[string]any{"type": "thinking", "thinking": ""}))
		t.currentThinkingText += text
		if t.ctx.ServerTools != nil {
			t.ctx.ThinkingAll += text
		}
		out = append(out, sseEvent("content_block_delta", map[string]any{
			"type": "content_block_delta", "index": t.currentBlockIndex,
			"delta": map[string]any{"type": "thinking_delta", "thinking": text},
		}))
	case "text-delta":
		text := strOf(event["text"])
		out = append(out, t.startBlock("text", map[string]any{"type": "text", "text": ""}))
		out = append(out, sseEvent("content_block_delta", map[string]any{
			"type": "content_block_delta", "index": t.currentBlockIndex,
			"delta": map[string]any{"type": "text_delta", "text": text},
		}))
		t.outputTokens++
		if t.ctx.ServerTools != nil {
			t.ctx.RoundText += text
		}
	case "tool-call":
		if c := t.closeBlock(); c != "" {
			out = append(out, c)
		}
		id := strOf(event["toolCallId"])
		if id == "" {
			id = "toolu_" + randHex(6)
		}
		name := strOf(event["toolName"])
		input := ""
		if s, ok := event["input"].(string); ok {
			input = s
		} else if event["input"] != nil {
			b, _ := json.Marshal(event["input"])
			input = string(b)
		} else {
			input = "{}"
		}
		if t.ctx.ServerTools != nil {
			if _, ok := t.ctx.ServerTools[name]; ok {
				srvID := "srvtoolu_" + randHex(6)
				srvIndex := t.nextBlockIndex
				t.nextBlockIndex++
				out = append(out, sseEvent("content_block_start", map[string]any{
					"type": "content_block_start", "index": srvIndex,
					"content_block": map[string]any{"type": "server_tool_use", "id": srvID, "name": name, "input": map[string]any{}},
				}))
				out = append(out, sseEvent("content_block_delta", map[string]any{
					"type": "content_block_delta", "index": srvIndex,
					"delta": map[string]any{"type": "input_json_delta", "partial_json": input},
				}))
				out = append(out, sseEvent("content_block_stop", map[string]any{"type": "content_block_stop", "index": srvIndex}))
				t.outputTokens += 20
				upstreamID := strOf(event["toolCallId"])
				if upstreamID == "" {
					upstreamID = srvID
				}
				inp, _ := util.TryParseJSON(input).(map[string]any)
				if inp == nil {
					inp = map[string]any{}
				}
				t.ctx.PendingSearches = append(t.ctx.PendingSearches, PendingSearch{ID: srvID, Name: name, Input: inp, UpstreamToolCallID: upstreamID})
				break
			}
		}
		tcIndex := t.nextBlockIndex
		t.nextBlockIndex++
		out = append(out, sseEvent("content_block_start", map[string]any{
			"type": "content_block_start", "index": tcIndex,
			"content_block": map[string]any{"type": "tool_use", "id": id, "name": name, "input": map[string]any{}},
		}))
		out = append(out, sseEvent("content_block_delta", map[string]any{
			"type": "content_block_delta", "index": tcIndex,
			"delta": map[string]any{"type": "input_json_delta", "partial_json": input},
		}))
		out = append(out, sseEvent("content_block_stop", map[string]any{"type": "content_block_stop", "index": tcIndex}))
		t.outputTokens += 20
	case "finish-step", "finish":
		t.sawFinish = true
		if fr := strOf(event["finishReason"]); fr != "" {
			t.finishNorm = MapFinishReason(fr)
			t.stopReason = MapAnthropicStopReason(t.finishNorm)
		}
		var um map[string]any
		if tu, ok := event["totalUsage"].(map[string]any); ok {
			um = tu
		} else if u, ok := event["usage"].(map[string]any); ok {
			um = u
		}
		if um != nil {
			// 与 Chat 路径一致：finish 的汇总可能省略缓存字段，合并而不是覆盖。
			u := MergeUsage(t.lastUsage, ParseUsage(um))
			t.lastUsage = u
			NormalizeUsage(u)
			t.inputTokens = u.InputTokens
			t.outputTokens = u.OutputTokens
			t.cachedInputTokens = u.CachedInputTokens
			t.cacheWriteTokens = u.CacheWriteTokens
			if u.HasNoCache {
				t.noCacheTokens = u.NoCacheTokens
				t.hasNoCache = true
			}
			t.ctx.InputTokens = t.inputTokens
			t.ctx.OutputTokens = t.outputTokens
			t.ctx.CachedInputTokens = t.cachedInputTokens
		}
	case "error":
		t.hasError = true
		mapped := apierr.MapCcEventError(event)
		t.ctx.UpstreamError = &mapped
		out = append(out, sseEvent("error", map[string]any{"type": "error", "error": mapped.Body["error"]}))
	case "reasoning-end", "provider-metadata", "cache-write-tokens", "tool-input-start", "tool-input-delta", "tool-input-end", "tool-error", "text-end":
	default:
		logging.Log("warn", "Unknown CC event type", map[string]any{"type": evType})
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// Finalize 在流结束后调用：关闭块，产出 message_delta + message_stop（或错误事件）。
// 返回事件数组与是否提前返回（搜索循环有待执行调用时不发 message_stop）。
func (t *AnthropicSseTranslator) Finalize() ([]string, bool) {
	out := []string{}
	t.ctx.InputTokens = t.inputTokens
	t.ctx.OutputTokens = t.outputTokens
	t.ctx.CachedInputTokens = t.cachedInputTokens
	t.ctx.CacheWriteTokens = t.cacheWriteTokens
	if t.hasError {
		return out, false
	}
	if c := t.closeBlock(); c != "" {
		out = append(out, c)
	}
	if len(t.ctx.PendingSearches) > 0 {
		c := t.ctx.UsageCarry
		if c == nil {
			c = &UsageCarry{}
			t.ctx.UsageCarry = c
		}
		if t.hasNoCache && t.noCacheTokens >= 0 {
			c.Input += t.noCacheTokens
		} else {
			v := t.inputTokens - t.cachedInputTokens - t.cacheWriteTokens
			if v < 0 {
				v = 0
			}
			c.Input += v
		}
		c.Output += t.outputTokens
		c.Cached += t.cachedInputTokens
		c.CacheWrite += t.cacheWriteTokens
		return out, true
	}
	if d := IncompleteUpstreamDetail(t.sawFinish, t.finishNorm); d != nil {
		logging.Log("warn", "Upstream stream incomplete", map[string]any{"path": "/v1/messages", "reason": *d})
		_, body, _ := IncompleteUpstreamError(*d)
		out = append(out, sseEvent("error", map[string]any{"type": "error", "error": body["error"]}))
		return out, false
	}
	if t.outputTokens == 0 {
		out = append(out, sseEvent("error", map[string]any{"type": "error", "error": map[string]any{"type": "rate_limit_error", "message": "Empty response from upstream (zero output tokens)"}, "retry_after": 10}))
		return out, false
	}
	carry := t.ctx.UsageCarry
	if carry == nil {
		carry = &UsageCarry{}
	}
	inTok := 0
	if t.hasNoCache && t.noCacheTokens >= 0 {
		inTok = t.noCacheTokens
	} else {
		inTok = t.inputTokens - t.cachedInputTokens - t.cacheWriteTokens
		if inTok < 0 {
			inTok = 0
		}
	}
	finalUsage := map[string]any{
		"output_tokens":               t.outputTokens + carry.Output,
		"cache_read_input_tokens":     t.cachedInputTokens + carry.Cached,
		"cache_creation_input_tokens": t.cacheWriteTokens + carry.CacheWrite,
		"input_tokens":                inTok + carry.Input,
	}
	// 遥测口径：ctx.InputTokens 记录总输入（含缓存读取与缓存写入），OutputTokens / CachedInputTokens 为跨轮汇总；
	// 响应体里的 input_tokens 仍按 Anthropic 契约只含非缓存部分。
	t.ctx.InputTokens = inTok + t.cachedInputTokens + t.cacheWriteTokens + carry.Input + carry.Cached + carry.CacheWrite
	t.ctx.OutputTokens = t.outputTokens + carry.Output
	t.ctx.CachedInputTokens = t.cachedInputTokens + carry.Cached
	t.ctx.CacheWriteTokens = t.cacheWriteTokens + carry.CacheWrite
	if t.ctx.SearchCount > 0 {
		finalUsage["server_tool_use"] = map[string]any{"web_search_requests": t.ctx.SearchCount}
	}
	stopReason := t.stopReason
	if stopReason == "" {
		stopReason = "end_turn"
	}
	out = append(out, sseEvent("message_delta", map[string]any{
		"type": "message_delta", "delta": map[string]any{"stop_reason": stopReason}, "usage": finalUsage,
	}))
	out = append(out, sseEvent("message_stop", map[string]any{"type": "message_stop"}))
	return out, false
}

// Finish 把块索引写回 ctx。
func (t *AnthropicSseTranslator) Finish() { t.ctx.NextBlockIndex = t.nextBlockIndex }

// SawOutput 是否已产出过内容块（文本 / 思考 / 工具调用）——首字超时判断用。
func (t *AnthropicSseTranslator) SawOutput() bool { return t.nextBlockIndex > 0 || t.blockStarted }

var _ = fmt.Sprint
