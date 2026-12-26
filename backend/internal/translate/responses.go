// translate/responses.go 对应 translate-responses.mjs：OpenAI Responses 请求转换、响应对象构造与 SSE 翻译器。
package translate

import (
	"ccp-console/internal/apierr"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"

	"ccp-console/internal/config"
	"ccp-console/internal/logging"
	"ccp-console/internal/util"
)

// ResponsesTextOf 从 content（string 或 parts 数组）取文本。
func ResponsesTextOf(content any) string {
	if s, ok := content.(string); ok {
		return s
	}
	arr, ok := content.([]any)
	if !ok {
		return ""
	}
	parts := make([]string, 0, len(arr))
	for _, p := range arr {
		if m, ok := p.(map[string]any); ok {
			parts = append(parts, strOf(m["text"]))
		}
	}
	return strings.Join(parts, "")
}

func isResponsesImagePart(part map[string]any) bool {
	if part == nil {
		return false
	}
	if part["type"] == "input_image" {
		return true
	}
	_, has := part["image_url"]
	return has
}

// ResponsesImagePartsOf 把 Responses 图 → Chat 的 image_url 部件。
func ResponsesImagePartsOf(parts []any) []any {
	out := []any{}
	for _, p := range parts {
		pm, ok := p.(map[string]any)
		if !ok || !isResponsesImagePart(pm) {
			continue
		}
		var raw any
		if v, ok := pm["image_url"]; ok && v != nil {
			raw = v
		} else {
			raw = pm["input_image"]
		}
		url := ""
		switch t := raw.(type) {
		case string:
			url = t
		case map[string]any:
			url = strOf(t["url"])
		}
		if url != "" {
			out = append(out, map[string]any{"type": "image_url", "image_url": map[string]any{"url": url}})
		}
	}
	return out
}

const inlineImageMin = 256 * 1024
const maxToolImageURL = 12 * 1024 * 1024

var dataURLRe = regexp.MustCompile(`(?i)data:image/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+`)

// ExtractInlineImages 从文本里捞出体积可观的 data URL 图片，原地替换成 [image] 占位。
func ExtractInlineImages(text string) (string, []string) {
	images := []string{}
	stripped := dataURLRe.ReplaceAllStringFunc(text, func(url string) string {
		if len(url) < inlineImageMin {
			return url
		}
		if len(url) > maxToolImageURL {
			return "[image omitted: too large]"
		}
		images = append(images, url)
		return "[image]"
	})
	return stripped, images
}

// SplitToolOutput 把 function_call_output.output（字符串或内容块数组）拆成文本与图片 data URL。
func SplitToolOutput(output any) (string, []string) {
	if output == nil {
		return "", nil
	}
	texts := []string{}
	images := []string{}
	pushText := func(raw string) {
		t, imgs := ExtractInlineImages(raw)
		if t != "" {
			texts = append(texts, t)
		}
		images = append(images, imgs...)
	}
	switch o := output.(type) {
	case string:
		pushText(o)
	case []any:
		for _, part := range o {
			pm, ok := part.(map[string]any)
			if !ok || pm == nil {
				continue
			}
			if pm["type"] == "input_image" || pm["type"] == "image_url" {
				url := ""
				if s, ok := pm["image_url"].(string); ok {
					url = s
				} else if m, ok := pm["image_url"].(map[string]any); ok {
					url = strOf(m["url"])
				} else if m, ok := pm["input_image"].(map[string]any); ok {
					url = strOf(m["url"])
				} else if s, ok := pm["input_image"].(string); ok {
					url = s
				}
				if strings.HasPrefix(url, "data:") {
					if len(url) <= maxToolImageURL {
						images = append(images, url)
					} else {
						texts = append(texts, "[image omitted: too large]")
					}
				} else if url != "" {
					texts = append(texts, "[image: "+url+"]")
				}
			} else if t, ok := pm["text"].(string); ok {
				pushText(t)
			} else {
				b, _ := json.Marshal(pm)
				pushText(string(b))
			}
		}
	default:
		b, _ := json.Marshal(o)
		pushText(string(b))
	}
	nonEmpty := make([]string, 0, len(texts))
	for _, t := range texts {
		if t != "" {
			nonEmpty = append(nonEmpty, t)
		}
	}
	return strings.Join(nonEmpty, "\n"), images
}

// TrimToolImages 单条请求内工具截图的预算裁剪（从最新往回保留，至少保一张）。
func TrimToolImages(messages []map[string]any) {
	cfg := config.Get()
	budget := cfg.MaxToolImageBytes
	if budget <= 0 {
		return
	}
	type ref struct {
		msg   map[string]any
		parts []any
		idx   int
	}
	refs := []ref{}
	for _, m := range messages {
		arr, ok := m["content"].([]any)
		if !ok {
			continue
		}
		for i, p := range arr {
			if pm, ok := p.(map[string]any); ok {
				if _, isTool := pm["_toolImage"]; isTool {
					refs = append(refs, ref{m, arr, i})
				}
			}
		}
	}
	if len(refs) == 0 {
		return
	}
	keep := map[int]bool{}
	used := 0
	for i := len(refs) - 1; i >= 0; i-- {
		url := ""
		if iu, ok := refs[i].parts[refs[i].idx].(map[string]any)["image_url"].(map[string]any); ok {
			url = strOf(iu["url"])
		}
		if len(keep) == 0 || used+len(url) <= budget {
			keep[i] = true
			used += len(url)
			continue
		}
		// 装不下就停：保留集必须是「从最新开始的连续后缀」。
		// 继续往更老的找会让被裁掉的旧图在后续轮次「复活」，改写历史中段，
		// 上游按位置匹配的前缀缓存从该点起整段失效（上游 PR #74 的实测事故）。
		break
	}
	if len(keep) == len(refs) {
		return
	}
	dropped := 0
	for i, r := range refs {
		if keep[i] {
			continue
		}
		url := ""
		if iu, ok := r.parts[r.idx].(map[string]any)["image_url"].(map[string]any); ok {
			url = strOf(iu["url"])
		}
		dropped += len(url)
		r.parts[r.idx] = map[string]any{"type": "text", "text": "[older tool screenshot omitted: image budget exceeded]"}
	}
	logging.Log("warn", "Tool images trimmed to budget", map[string]any{
		"total": len(refs), "kept": len(keep), "dropped": len(refs) - len(keep),
		"keptBytes": used, "droppedBytes": dropped, "budgetBytes": budget,
	})
}

func responsesReasoningOf(item map[string]any) string {
	if item == nil {
		return ""
	}
	if arr, ok := item["summary"].([]any); ok && len(arr) > 0 {
		parts := make([]string, 0, len(arr))
		for _, p := range arr {
			if pm, ok := p.(map[string]any); ok {
				parts = append(parts, strOf(pm["text"]))
			}
		}
		return strings.Join(parts, "")
	}
	if arr, ok := item["content"].([]any); ok && len(arr) > 0 {
		parts := make([]string, 0, len(arr))
		for _, p := range arr {
			if pm, ok := p.(map[string]any); ok {
				parts = append(parts, strOf(pm["text"]))
			}
		}
		return strings.Join(parts, "")
	}
	return strOf(item["text"])
}

// NewResponsesID 生成响应对象 ID。
func NewResponsesID(prefix string) string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	return prefix + hex.EncodeToString(b)[:24]
}

// ConvertResponsesToChat 对应 convertResponsesToChat。
func ConvertResponsesToChat(respReq map[string]any) map[string]any {
	messages := []any{}
	if inst, ok := respReq["instructions"]; ok && inst != nil {
		if sys := ResponsesTextOf(inst); sys != "" {
			messages = append(messages, map[string]any{"role": "system", "content": sys})
		}
	}
	var pending map[string]any
	pendingToolImages := []any{}
	flushToolImages := func() {
		if len(pendingToolImages) == 0 {
			return
		}
		content := []any{map[string]any{"type": "text", "text": "[images returned by tool calls]"}}
		content = append(content, pendingToolImages...)
		messages = append(messages, map[string]any{"role": "user", "content": content})
		pendingToolImages = []any{}
	}
	ensurePending := func() map[string]any {
		if pending == nil {
			pending = map[string]any{"role": "assistant", "content": nil, "tool_calls": []any{}}
		}
		return pending
	}
	flushPending := func() {
		if pending == nil {
			return
		}
		tcs, _ := pending["tool_calls"].([]any)
		if len(tcs) == 0 {
			delete(pending, "tool_calls")
		}
		if s, _ := pending["reasoning_content"].(string); s == "" {
			delete(pending, "reasoning_content")
		}
		if pending["content"] == nil && len(tcs) == 0 {
			pending = nil
			return
		}
		messages = append(messages, pending)
		pending = nil
	}

	input := respReq["input"]
	switch in := input.(type) {
	case string:
		messages = append(messages, map[string]any{"role": "user", "content": in})
	case []any:
		for _, item := range in {
			im, ok := item.(map[string]any)
			if !ok || im == nil {
				continue
			}
			itemType := strOf(im["type"])
			if itemType == "" && strOf(im["role"]) != "" {
				itemType = "message"
			}
			if itemType != "function_call_output" {
				flushToolImages()
			}
			switch itemType {
			case "reasoning":
				if t := responsesReasoningOf(im); t != "" {
					ensurePending()["reasoning_content"] = t
				}
			case "message":
				text := ResponsesTextOf(im["content"])
				var images []any
				if arr, ok := im["content"].([]any); ok {
					images = ResponsesImagePartsOf(arr)
				}
				role := strOf(im["role"])
				switch {
				case role == "assistant":
					if text != "" {
						ensurePending()["content"] = text
					}
				case role == "system" || role == "developer":
					flushPending()
					messages = append(messages, map[string]any{"role": "system", "content": text})
				case len(images) > 0:
					flushPending()
					content := []any{}
					if text != "" {
						content = append(content, map[string]any{"type": "text", "text": text})
					}
					content = append(content, images...)
					messages = append(messages, map[string]any{"role": "user", "content": content})
				default:
					flushPending()
					messages = append(messages, map[string]any{"role": "user", "content": text})
				}
			case "function_call":
				callID := strOf(im["call_id"])
				if callID == "" {
					callID = strOf(im["id"])
				}
				if callID == "" {
					callID = "call_" + randHex(4)
				}
				args := strOf(im["arguments"])
				if args == "" {
					args = "{}"
				}
				ensurePending()["tool_calls"] = append(ensurePending()["tool_calls"].([]any), map[string]any{
					"id": callID, "type": "function",
					"function": map[string]any{"name": strOf(im["name"]), "arguments": args},
				})
			case "function_call_output":
				flushPending()
				text, images := SplitToolOutput(im["output"])
				messages = append(messages, map[string]any{"role": "tool", "tool_call_id": strOf(im["call_id"]), "content": text})
				if len(images) > 0 {
					total := 0
					for _, u := range images {
						total += len(u)
					}
					logging.Log("info", "Deferred tool-output images (batched after tool results)", map[string]any{
						"call_id": im["call_id"], "count": len(images), "bytes": total,
					})
					for _, url := range images {
						pendingToolImages = append(pendingToolImages, map[string]any{
							"type": "image_url", "image_url": map[string]any{"url": url}, "_toolImage": true,
						})
					}
				}
			default:
				logging.Log("warn", "Unknown Responses input item type", map[string]any{"type": im["type"]})
			}
		}
	}
	flushPending()
	flushToolImages()

	chatMsgs := make([]map[string]any, 0, len(messages))
	for _, m := range messages {
		if mm, ok := m.(map[string]any); ok {
			chatMsgs = append(chatMsgs, mm)
		}
	}
	TrimToolImages(chatMsgs)
	messages = messages[:0]
	for _, m := range chatMsgs {
		messages = append(messages, m)
	}

	var tools any
	if rawTools, ok := respReq["tools"].([]any); ok && len(rawTools) > 0 {
		mapped := []any{}
		for _, t := range rawTools {
			tm, _ := t.(map[string]any)
			if tm == nil {
				continue
			}
			if tm["type"] != "function" && strOf(tm["name"]) == "" {
				continue
			}
			var params any = map[string]any{"type": "object", "properties": map[string]any{}}
			if p, ok := tm["parameters"]; ok && p != nil {
				params = p
			}
			mapped = append(mapped, map[string]any{
				"type": "function",
				"function": map[string]any{
					"name": strOf(tm["name"]), "description": strOf(tm["description"]), "parameters": params,
				},
			})
		}
		if len(mapped) > 0 {
			tools = mapped
		}
	}

	var toolChoice any
	switch tc := respReq["tool_choice"].(type) {
	case string:
		toolChoice = tc
	case map[string]any:
		if name := strOf(tc["name"]); name != "" {
			toolChoice = map[string]any{"type": "function", "function": map[string]any{"name": name}}
		}
	}

	out := map[string]any{"model": respReq["model"], "messages": messages, "stream": respReq["stream"] == true}
	if key := strOf(respReq["prompt_cache_key"]); key != "" {
		out["prompt_cache_key"] = key
	}
	if tools != nil {
		out["tools"] = tools
	}
	if toolChoice != nil {
		out["tool_choice"] = toolChoice
	}
	if v, ok := respReq["max_output_tokens"]; ok && v != nil {
		out["max_tokens"] = v
	}
	if v, ok := respReq["temperature"]; ok && v != nil {
		out["temperature"] = v
	}
	if v, ok := respReq["top_p"]; ok && v != nil {
		out["top_p"] = v
	}
	if v, ok := respReq["parallel_tool_calls"]; ok && v != nil {
		out["parallel_tool_calls"] = v
	}
	if r, ok := respReq["reasoning"].(map[string]any); ok {
		if eff := strOf(r["effort"]); eff != "" {
			out["reasoning_effort"] = eff
		}
	}
	return out
}

// BuildResponsesUsage 构造 Responses usage。
func BuildResponsesUsage(u *Usage, fallbackOutputTokens int) map[string]any {
	if u == nil {
		u = &Usage{}
	}
	NormalizeUsage(u)
	inTok := u.InputTokens
	outTok := u.OutputTokens
	if outTok == 0 {
		outTok = fallbackOutputTokens
	}
	return map[string]any{
		"input_tokens": inTok,
		"input_tokens_details": map[string]any{
			"cached_tokens":      u.CachedInputTokens,
			"cache_write_tokens": u.CacheWriteTokens,
		},
		"output_tokens":         outTok,
		"output_tokens_details": map[string]any{"reasoning_tokens": 0},
		"total_tokens":          inTok + outTok,
	}
}

// ToolCall 是 tool_calls 的通用形态。
type ToolCall struct {
	ID   string
	Name string
	Args string
}

// BuildResponsesOutput 构造 output 数组。
func BuildResponsesOutput(fullText, thinkingText string, toolCalls []ToolCall) []any {
	output := []any{}
	if thinkingText != "" {
		output = append(output, map[string]any{"type": "reasoning", "id": NewResponsesID("rs_"), "summary": []any{map[string]any{"type": "summary_text", "text": thinkingText}}})
	}
	if fullText != "" {
		output = append(output, map[string]any{
			"type": "message", "id": NewResponsesID("msg_"), "status": "completed", "role": "assistant",
			"content": []any{map[string]any{"type": "output_text", "text": fullText, "annotations": []any{}}},
		})
	}
	for _, tc := range toolCalls {
		args := tc.Args
		if args == "" {
			args = "{}"
		}
		output = append(output, map[string]any{
			"type": "function_call", "id": NewResponsesID("fc_"), "call_id": tc.ID,
			"name": tc.Name, "arguments": args, "status": "completed",
		})
	}
	return output
}

// BuildResponsesObject 构造非流式响应对象。
func BuildResponsesObject(responseID, model string, created int64, fullText, thinkingText string, toolCalls []ToolCall, usage *Usage, opts map[string]any) map[string]any {
	if opts == nil {
		opts = map[string]any{}
	}
	finishReason := strOf(opts["finishReason"])
	truncated := finishReason == "length"
	paused := finishReason == "pause_turn"
	status := "completed"
	if truncated || paused {
		status = "incomplete"
	}
	var incomplete any
	if truncated {
		incomplete = map[string]any{"reason": "max_output_tokens"}
	} else if paused {
		incomplete = map[string]any{"reason": "pause_turn"}
	}
	var input any = []any{}
	if v, ok := opts["input"]; ok && v != nil {
		input = v
	}
	var instructions any
	if v, ok := opts["instructions"]; ok {
		instructions = v
	}
	var maxOut any
	if v, ok := opts["max_output_tokens"]; ok {
		maxOut = v
	}
	var reasoning any
	if v, ok := opts["reasoning"]; ok {
		reasoning = v
	}
	var temperature any = 1
	if v, ok := opts["temperature"]; ok && v != nil {
		temperature = v
	}
	var topP any = 1
	if v, ok := opts["top_p"]; ok && v != nil {
		topP = v
	}
	toolChoice := "auto"
	if v := strOf(opts["tool_choice"]); v != "" {
		toolChoice = v
	}
	tools := []any{}
	if v, ok := opts["tools"].([]any); ok {
		tools = v
	}
	return map[string]any{
		"id": responseID, "object": "response", "created_at": created, "status": status,
		"completed_at": util.NowUnix(), "error": nil, "incomplete_details": incomplete,
		"input": input, "instructions": instructions, "max_output_tokens": maxOut,
		"model": model, "output": BuildResponsesOutput(fullText, thinkingText, toolCalls),
		"output_text": fullText, "parallel_tool_calls": true, "previous_response_id": nil,
		"reasoning": reasoning, "store": false, "temperature": temperature,
		"text":        map[string]any{"format": map[string]any{"type": "text"}},
		"tool_choice": toolChoice, "tools": tools, "top_p": topP, "truncation": "disabled",
		"usage": BuildResponsesUsage(usage, 0), "user": nil, "metadata": map[string]any{},
	}
}

// SendResponsesError 写 Responses 形状错误。
func SendResponsesError(w interface{ Header() map[string][]string }, status int, typ, message string) {
	// 占位，实际由 handlers 用 http.ResponseWriter 版本
	_ = w
	_ = status
	_ = typ
	_ = message
}

// ResponsesSseTranslator 对应 createResponsesSseTranslator。
type ResponsesSseTranslator struct {
	model      string
	responseID string
	created    int64

	seq          int
	createdSent  bool
	current      *respItem
	outputIndex  int
	doneItems    []map[string]any
	usage        *Usage
	textAcc      string
	finishReason string
	sawFinish    bool

	LastCcEvent       string
	UpstreamError     *apierr.Mapped
	InputTokens       int
	OutputTokens      int
	CachedInputTokens int
}

type respItem struct {
	kind    string
	index   int
	item    map[string]any
	textBuf string
}

// NewResponsesSseTranslator 创建 Responses SSE 翻译器。
func NewResponsesSseTranslator(model, responseID string, created int64) *ResponsesSseTranslator {
	return &ResponsesSseTranslator{model: model, responseID: responseID, created: created}
}

func (t *ResponsesSseTranslator) sse(evType string, data map[string]any) string {
	obj := map[string]any{"type": evType, "sequence_number": t.seq}
	t.seq++
	for k, v := range data {
		obj[k] = v
	}
	b, _ := json.Marshal(obj)
	return "event: " + evType + "\ndata: " + string(b) + "\n\n"
}

func (t *ResponsesSseTranslator) baseResponse(status string, output []any) map[string]any {
	if output == nil {
		output = []any{}
	}
	return map[string]any{
		"id": t.responseID, "object": "response", "created_at": t.created, "status": status,
		"output": output, "output_text": "", "model": t.model, "error": nil, "incomplete_details": nil,
		"parallel_tool_calls": true, "previous_response_id": nil, "store": false, "tools": []any{}, "metadata": map[string]any{},
	}
}

// Start 提前发 created/in_progress。
func (t *ResponsesSseTranslator) Start() []string {
	t.createdSent = true
	return []string{
		t.sse("response.created", map[string]any{"response": t.baseResponse("in_progress", nil)}),
		t.sse("response.in_progress", map[string]any{"response": t.baseResponse("in_progress", nil)}),
	}
}

// Started 是否已发 created。
func (t *ResponsesSseTranslator) Started() bool { return t.createdSent }

// HasOutput 是否产出过 output item。
func (t *ResponsesSseTranslator) HasOutput() bool { return t.outputIndex > 0 || len(t.doneItems) > 0 }

// SawOutput 是否已产出过内容（与 HasOutput 相同，供首字超时判断）。
func (t *ResponsesSseTranslator) SawOutput() bool { return t.HasOutput() }

// StopReason 返回 finishReason。
func (t *ResponsesSseTranslator) StopReason() string { return t.finishReason }

func (t *ResponsesSseTranslator) closeItem() []string {
	if t.current == nil {
		return nil
	}
	out := []string{}
	item := t.current.item
	idx := t.current.index
	switch t.current.kind {
	case "message":
		out = append(out, t.sse("response.output_text.done", map[string]any{"item_id": item["id"], "output_index": idx, "content_index": 0, "text": t.current.textBuf, "logprobs": []any{}}))
		out = append(out, t.sse("response.content_part.done", map[string]any{
			"item_id": item["id"], "output_index": idx, "content_index": 0,
			"part": map[string]any{"type": "output_text", "text": t.current.textBuf, "annotations": []any{}},
		}))
		item["content"] = []any{map[string]any{"type": "output_text", "text": t.current.textBuf, "annotations": []any{}}}
		item["status"] = "completed"
	case "function_call":
		out = append(out, t.sse("response.function_call_arguments.done", map[string]any{"item_id": item["id"], "output_index": idx, "arguments": item["arguments"]}))
		item["status"] = "completed"
	case "reasoning":
		out = append(out, t.sse("response.reasoning_summary_text.done", map[string]any{"item_id": item["id"], "output_index": idx, "summary_index": 0, "text": t.current.textBuf}))
		out = append(out, t.sse("response.reasoning_summary_part.done", map[string]any{
			"item_id": item["id"], "output_index": idx, "summary_index": 0,
			"part": map[string]any{"type": "summary_text", "text": t.current.textBuf},
		}))
		item["summary"] = []any{map[string]any{"type": "summary_text", "text": t.current.textBuf}}
		item["status"] = "completed"
	}
	out = append(out, t.sse("response.output_item.done", map[string]any{"output_index": idx, "item": item}))
	t.doneItems = append(t.doneItems, item)
	t.current = nil
	return out
}

func (t *ResponsesSseTranslator) openItem(kind string, item map[string]any) []string {
	out := t.closeItem()
	t.current = &respItem{kind: kind, index: t.outputIndex, item: item}
	t.outputIndex++
	out = append(out, t.sse("response.output_item.added", map[string]any{"output_index": t.current.index, "item": item}))
	if kind == "message" {
		out = append(out, t.sse("response.content_part.added", map[string]any{
			"item_id": item["id"], "output_index": t.current.index, "content_index": 0,
			"part": map[string]any{"type": "output_text", "text": "", "annotations": []any{}},
		}))
	} else if kind == "reasoning" {
		out = append(out, t.sse("response.reasoning_summary_part.added", map[string]any{
			"item_id": item["id"], "output_index": t.current.index, "summary_index": 0,
			"part": map[string]any{"type": "summary_text", "text": ""},
		}))
	}
	return out
}

// ParseLine 解析一行 NDJSON，返回 Responses SSE 事件数组。
func (t *ResponsesSseTranslator) ParseLine(line string) []string {
	trimmed := strings.TrimSpace(line)
	if trimmed == "" || trimmed == "[DONE]" || strings.HasPrefix(trimmed, ":") {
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
	t.LastCcEvent = evType
	out := []string{}

	switch evType {
	case "text-start", "reasoning-start", "start", "start-step":
	case "text-delta":
		text := strOf(event["text"])
		if text == "" {
			text = strOf(event["delta"])
		}
		if text == "" {
			break
		}
		if !t.createdSent {
			out = append(out, t.Start()...)
		}
		if t.current == nil || t.current.kind != "message" {
			out = append(out, t.openItem("message", map[string]any{"type": "message", "id": NewResponsesID("msg_"), "status": "in_progress", "role": "assistant", "content": []any{}})...)
		}
		t.current.textBuf += text
		t.textAcc += text
		out = append(out, t.sse("response.output_text.delta", map[string]any{"item_id": t.current.item["id"], "output_index": t.current.index, "content_index": 0, "delta": text, "logprobs": []any{}}))
	case "reasoning-delta":
		text := strOf(event["text"])
		if text == "" {
			break
		}
		if !t.createdSent {
			out = append(out, t.Start()...)
		}
		if t.current == nil || t.current.kind != "reasoning" {
			out = append(out, t.openItem("reasoning", map[string]any{"type": "reasoning", "id": NewResponsesID("rs_"), "summary": []any{}, "status": "in_progress"})...)
		}
		t.current.textBuf += text
		out = append(out, t.sse("response.reasoning_summary_text.delta", map[string]any{"item_id": t.current.item["id"], "output_index": t.current.index, "summary_index": 0, "delta": text}))
	case "tool-call":
		if !t.createdSent {
			out = append(out, t.Start()...)
		}
		callID := strOf(event["toolCallId"])
		if callID == "" {
			callID = NewResponsesID("call_")
		}
		args := ""
		if s, ok := event["input"].(string); ok {
			args = s
		} else if event["input"] != nil {
			b, _ := json.Marshal(event["input"])
			args = string(b)
		} else {
			args = "{}"
		}
		out = append(out, t.openItem("function_call", map[string]any{
			"type": "function_call", "id": NewResponsesID("fc_"), "call_id": callID,
			"name": strOf(event["toolName"]), "arguments": "", "status": "in_progress",
		})...)
		t.current.item["arguments"] = args
		out = append(out, t.sse("response.function_call_arguments.delta", map[string]any{"item_id": t.current.item["id"], "output_index": t.current.index, "delta": args}))
	case "finish-step":
		// 与 ChatTranslator 一致：finish-step 可能带本轮 usage，finish 的 totalUsage 会覆盖它。
		if u, ok := event["usage"].(map[string]any); ok {
			parsed := ParseUsage(u)
			t.usage = parsed
			t.InputTokens = parsed.InputTokens
			t.OutputTokens = parsed.OutputTokens
			t.CachedInputTokens = parsed.CachedInputTokens
		}
	case "finish":
		t.sawFinish = true
		if fr := strOf(event["finishReason"]); fr != "" {
			t.finishReason = MapFinishReason(fr)
		}
		var um map[string]any
		if tu, ok := event["totalUsage"].(map[string]any); ok {
			um = tu
		} else if u, ok := event["usage"].(map[string]any); ok {
			um = u
		}
		if um != nil {
			// finish 的汇总可能省略缓存字段：合并 finish-step 已上报的值，不要清零。
			u := MergeUsage(t.usage, ParseUsage(um))
			NormalizeUsage(u)
			t.usage = u
			t.InputTokens = u.InputTokens
			t.OutputTokens = u.OutputTokens
			t.CachedInputTokens = u.CachedInputTokens
		}
	case "error":
		mapped := apierr.MapCcEventError(event)
		t.UpstreamError = &mapped
		logging.Log("warn", "CC stream error", map[string]any{
			"path": "/v1/responses", "message": strOf(event["message"]),
			"upstreamStatus": mapped.ReportedStatus, "code": mapped.Code, "mappedTo": mapped.Status,
		})
	default:
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// Finish 结束流：closeItem + response.completed / incomplete / failed。
func (t *ResponsesSseTranslator) Finish() []string {
	if !t.createdSent {
		return nil
	}
	out := t.closeItem()
	if d := IncompleteUpstreamDetail(t.sawFinish, t.finishReason); d != nil {
		logging.Log("warn", "Upstream stream incomplete", map[string]any{"path": "/v1/responses", "reason": *d})
		_, body, _ := IncompleteUpstreamError(*d)
		resp := t.baseResponse("failed", nil)
		resp["error"] = map[string]any{"code": "upstream_error", "message": body["error"].(map[string]any)["message"]}
		out = append(out, t.sse("response.failed", map[string]any{"response": resp}))
		return out
	}
	truncated := t.finishReason == "length"
	paused := t.finishReason == "pause_turn"
	status := "completed"
	evName := "response.completed"
	if truncated || paused {
		status = "incomplete"
		evName = "response.incomplete"
	}
	done := make([]any, 0, len(t.doneItems))
	for _, it := range t.doneItems {
		done = append(done, it)
	}
	resp := t.baseResponse(status, done)
	resp["output_text"] = t.textAcc
	if truncated {
		resp["incomplete_details"] = map[string]any{"reason": "max_output_tokens"}
	} else if paused {
		resp["incomplete_details"] = map[string]any{"reason": "pause_turn"}
	}
	resp["usage"] = BuildResponsesUsage(t.usage, t.OutputTokens)
	out = append(out, t.sse(evName, map[string]any{"response": resp}))
	return out
}

// Fail 构造 response.failed 事件。
func (t *ResponsesSseTranslator) Fail(message string) []string {
	if !t.createdSent {
		return nil
	}
	if message == "" {
		message = "Upstream error"
	}
	resp := t.baseResponse("failed", nil)
	resp["error"] = map[string]any{"code": "upstream_error", "message": message}
	return []string{t.sse("response.failed", map[string]any{"response": resp})}
}

// ErrorEvent 构造 error 事件。
func (t *ResponsesSseTranslator) ErrorEvent(message string) string {
	if message == "" {
		message = "Upstream error"
	}
	return t.sse("error", map[string]any{"code": nil, "message": message, "param": nil})
}

func randHex(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

var _ = base64.StdEncoding
var _ = fmt.Sprint
