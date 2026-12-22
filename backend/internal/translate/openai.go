// translate/openai.go 对应 translate-openai.mjs：CC NDJSON → OpenAI Chat SSE 翻译器。
package translate

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"ccp-console/internal/apierr"
	"ccp-console/internal/logging"
)

// ChatTranslator 是 OpenAI Chat 流式翻译器。
type ChatTranslator struct {
	model        string
	completionID string
	created      int64

	sawFinish               bool
	chunkIndex              int
	sentRole                bool
	finishReason            string
	unsupportedFinishReason string
	usage                   *Usage
	toolCallIndex           int

	LastCcEvent       string
	UpstreamError     *apierr.Mapped
	InputTokens       int
	OutputTokens      int
	CachedInputTokens int
	// sawOutput 是否已向下游产出过任何内容（文本 / 推理 / 工具调用 / 结束块）。
	// 用于「首字超时」：首字之前用更宽松的 FirstTokenTimeout，产出后切回 StreamIdleTimeout。
	sawOutput bool
}

// SawOutput 是否已产出过内容（首字已出现）。
func (t *ChatTranslator) SawOutput() bool { return t.sawOutput }

// NewChatTranslator 创建 OpenAI Chat 流式翻译器。
func NewChatTranslator(model, completionID string, created int64) *ChatTranslator {
	return &ChatTranslator{model: model, completionID: completionID, created: created}
}

// MakeChunk 构造一条 OpenAI SSE chunk。
func MakeChunk(id string, created int64, model string, delta map[string]any, finishReason string, usage map[string]any) string {
	chunk := map[string]any{
		"id":      id,
		"object":  "chat.completion.chunk",
		"created": created,
		"model":   model,
		"choices": []any{map[string]any{"index": 0, "delta": delta, "finish_reason": nilOr(finishReason)}},
	}
	if usage != nil {
		chunk["usage"] = usage
	}
	b, _ := json.Marshal(chunk)
	return "data: " + string(b) + "\n\n"
}

func nilOr(s string) any {
	if s == "" {
		return nil
	}
	return s
}

// ParseLine 解析一行 NDJSON，返回 OpenAI chunk 数组（nil 表示无输出）。
func (t *ChatTranslator) ParseLine(line string) []string {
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
		// ignore
	case "text-delta":
		text := strOf(event["text"])
		if text == "" {
			text = strOf(event["delta"])
		}
		if text == "" {
			break
		}
		var delta map[string]any
		if t.chunkIndex == 0 {
			delta = map[string]any{"role": "assistant", "content": text}
		} else {
			delta = map[string]any{"content": text}
		}
		t.chunkIndex++
		t.sentRole = true
		t.sawOutput = true
		out = append(out, MakeChunk(t.completionID, t.created, t.model, delta, "", nil))
	case "reasoning-delta":
		text := strOf(event["text"])
		if text == "" {
			break
		}
		var delta map[string]any
		if t.chunkIndex == 0 {
			delta = map[string]any{"role": "assistant", "reasoning_content": text}
		} else {
			delta = map[string]any{"reasoning_content": text}
		}
		t.chunkIndex++
		t.sawOutput = true
		out = append(out, MakeChunk(t.completionID, t.created, t.model, delta, "", nil))
	case "tool-call":
		id := strOf(event["toolCallId"])
		if id == "" {
			id = fmt.Sprintf("call_%d_%d", time.Now().UnixMilli(), t.toolCallIndex)
		}
		name := strOf(event["toolName"])
		args := ""
		if s, ok := event["input"].(string); ok {
			args = s
		} else if event["input"] != nil {
			b, _ := json.Marshal(event["input"])
			args = string(b)
		} else {
			args = "{}"
		}
		tcEntry := map[string]any{"index": t.toolCallIndex, "id": id, "type": "function", "function": map[string]any{"name": name, "arguments": args}}
		var delta map[string]any
		if t.chunkIndex == 0 {
			delta = map[string]any{"role": "assistant", "content": nil, "tool_calls": []any{tcEntry}}
		} else {
			delta = map[string]any{"tool_calls": []any{tcEntry}}
		}
		t.chunkIndex++
		t.toolCallIndex++
		t.sawOutput = true
		out = append(out, MakeChunk(t.completionID, t.created, t.model, delta, "", nil))
	case "finish-step":
		t.sawFinish = true
		if fr := strOf(event["finishReason"]); fr != "" {
			t.finishReason = MapFinishReason(fr)
		}
		if um, ok := event["usage"].(map[string]any); ok {
			t.usage = ParseUsage(um)
			t.InputTokens = t.usage.InputTokens
			t.OutputTokens = t.usage.OutputTokens
			t.CachedInputTokens = t.usage.CachedInputTokens
		}
	case "finish":
		t.sawFinish = true
		frSrc := t.finishReason
		if frSrc == "" {
			frSrc = MapFinishReason(strOf(event["finishReason"]))
			if strOf(event["finishReason"]) == "" {
				frSrc = MapFinishReason("stop")
			}
		}
		fr := ToOpenAIFinishReason(frSrc, func(reason string) {
			logging.Log("warn", "Unrecognized upstream finish reason", map[string]any{"reason": reason, "mappedTo": "stop"})
		})
		u := t.usage
		if tu, ok := event["totalUsage"].(map[string]any); ok {
			u = MergeUsage(u, ParseUsage(tu))
		} else if um, ok := event["usage"].(map[string]any); ok {
			// 有些上游只在 finish.usage 报本轮用量；finish-step 已给值时只合并其明确提供的字段。
			u = MergeUsage(u, ParseUsage(um))
		}
		if u == nil {
			u = &Usage{}
		}
		NormalizeUsage(u)
		t.InputTokens = u.InputTokens
		t.OutputTokens = u.OutputTokens
		t.CachedInputTokens = u.CachedInputTokens
		openaiUsage := map[string]any{
			"prompt_tokens":         u.InputTokens,
			"completion_tokens":     u.OutputTokens,
			"total_tokens":          u.InputTokens + u.OutputTokens,
			"prompt_tokens_details": map[string]any{"cached_tokens": u.CachedInputTokens},
		}
		if OpenAIFinishReasons[fr] {
			t.sawOutput = true
			out = append(out, MakeChunk(t.completionID, t.created, t.model, map[string]any{}, fr, openaiUsage))
		} else {
			t.unsupportedFinishReason = fr
		}
	case "error":
		msg := strOf(event["message"])
		if em, ok := event["error"].(map[string]any); ok {
			if m := strOf(em["message"]); m != "" {
				msg = m
			}
		}
		if msg == "" {
			msg = "Unknown error"
		}
		mapped := apierr.MapCcEventError(event)
		t.UpstreamError = &mapped
		var retryable any
		if em, ok := event["error"].(map[string]any); ok {
			retryable = em["isRetryable"]
		}
		apierr.LogEventError(mapped, msg, retryable)
	case "reasoning-end", "provider-metadata", "cache-write-tokens", "tool-input-start", "tool-input-delta", "tool-input-end", "tool-error", "text-end":
		// silent
	default:
		logging.Log("warn", "Unknown CC event type", map[string]any{"type": evType})
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// IncompleteDetail 返回可读原因或 nil（正常结束）。
func (t *ChatTranslator) IncompleteDetail() *string {
	if d := IncompleteUpstreamDetail(t.sawFinish, t.finishReason); d != nil {
		return d
	}
	if t.unsupportedFinishReason == "" {
		return nil
	}
	var s string
	if t.unsupportedFinishReason == "upstream_error" {
		s = "provider reported an upstream connection failure"
	} else {
		s = fmt.Sprintf("provider reported an unsupported finish reason (%s)", t.unsupportedFinishReason)
	}
	return &s
}

// ProbeOutcome 遥测用：zero_output / incomplete / ok。
func (t *ChatTranslator) ProbeOutcome() string {
	if t.IncompleteDetail() != nil {
		return "incomplete"
	}
	if t.OutputTokens == 0 {
		return "zero_output"
	}
	return "ok"
}

// DoneEvent 返回 SSE 结束标记。
func (t *ChatTranslator) DoneEvent() string { return "data: [DONE]\n\n" }
