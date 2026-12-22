// Package translate 对应 translate-common.mjs：usage 归一化、finish reason 规范化、流不完整判定。
package translate

import (
	"fmt"
	"regexp"
	"strings"
)

// Usage 是 CC usage 的通用形态。
type Usage struct {
	InputTokens       int
	OutputTokens      int
	CachedInputTokens int
	CacheWriteTokens  int
	NoCacheTokens     int
	HasNoCache        bool
	Raw               map[string]any
}

// ParseUsage 从 CC 事件的 usage/totalUsage 对象解析。
func ParseUsage(m map[string]any) *Usage {
	if m == nil {
		return nil
	}
	u := &Usage{Raw: m}
	u.InputTokens = numOf(m["inputTokens"])
	u.OutputTokens = numOf(m["outputTokens"])
	u.CachedInputTokens = numOf(m["cachedInputTokens"])
	if itd, ok := m["inputTokenDetails"].(map[string]any); ok {
		// 官方 CLI 只读 inputTokenDetails.cacheReadTokens；顶层 cachedInputTokens 缺失（或为 0）
		// 时回落该字段，否则缓存命中会全部统计成 0。
		if u.CachedInputTokens == 0 {
			if v, ok := itd["cacheReadTokens"]; ok {
				u.CachedInputTokens = numOf(v)
			}
		}
		if v, ok := itd["cacheWriteTokens"]; ok {
			u.CacheWriteTokens = numOf(v)
		}
		if v, ok := itd["noCacheTokens"]; ok {
			u.NoCacheTokens = numOf(v)
			u.HasNoCache = true
		}
	}
	return u
}

// MergeUsage 把后到的 next 与已有的 prev 合并，返回 next（缺失时返回 prev）。
// totalUsage/finish.usage 的 input/output 仍以 next 为准；但部分上游只在
// finish-step.usage 或 inputTokenDetails 中报缓存字段，不能因为后续汇总缺字段就
// 把已有命中清零。只有 next 明确携带对应缓存字段（即使值为 0）时才覆盖该字段。
func MergeUsage(prev, next *Usage) *Usage {
	if next == nil {
		return prev
	}
	if prev == nil {
		return next
	}
	hasTopCached, hasRead, hasWrite, hasNoCache := false, false, false, false
	if next.Raw != nil {
		_, hasTopCached = next.Raw["cachedInputTokens"]
		if itd, ok := next.Raw["inputTokenDetails"].(map[string]any); ok {
			_, hasRead = itd["cacheReadTokens"]
			_, hasWrite = itd["cacheWriteTokens"]
			_, hasNoCache = itd["noCacheTokens"]
		}
	}
	if !hasTopCached && !hasRead {
		next.CachedInputTokens = prev.CachedInputTokens
	}
	if !hasWrite {
		next.CacheWriteTokens = prev.CacheWriteTokens
	}
	if !hasNoCache {
		next.NoCacheTokens = prev.NoCacheTokens
		next.HasNoCache = prev.HasNoCache
	}
	return next
}

func numOf(v any) int {
	switch t := v.(type) {
	case float64:
		return int(t)
	case int:
		return t
	case int64:
		return int(t)
	}
	return 0
}

// NormalizeUsage：outputTokens=0 → 清零 input/cached（anti false billing）。
func NormalizeUsage(u *Usage) {
	if u == nil {
		return
	}
	if u.OutputTokens == 0 {
		u.InputTokens = 0
		u.CachedInputTokens = 0
	}
}

// AnthropicInputTokens：CC 的 inputTokens 是总数（含缓存），Anthropic 的 input_tokens 只计非缓存部分。
func AnthropicInputTokens(u *Usage, hasOverride bool, override int) int {
	if u == nil {
		u = &Usage{}
	}
	if hasOverride && override >= 0 {
		return override
	}
	if u.HasNoCache && u.NoCacheTokens >= 0 {
		return u.NoCacheTokens
	}
	cacheRead := u.CachedInputTokens
	if cacheRead == 0 && u.Raw != nil {
		if itd, ok := u.Raw["inputTokenDetails"].(map[string]any); ok {
			if v, ok := itd["cacheReadTokens"]; ok {
				cacheRead = numOf(v)
			}
		}
	}
	n := u.InputTokens - cacheRead - u.CacheWriteTokens
	if n < 0 {
		return 0
	}
	return n
}

var upstreamErrRe = regexp.MustCompile(`^(?:network|connection|upstream)[-_\s]?error$`)

// MapFinishReason 上游 finishReason → 内部规范化取值。
func MapFinishReason(reason string) string {
	r := strings.ToLower(strings.TrimSpace(reason))
	if r == "" {
		return "stop"
	}
	if r == "tool-calls" || r == "tool_calls" || r == "tool_use" {
		return "tool_calls"
	}
	if r == "length" || r == "max_tokens" || r == "max_output_tokens" || r == "model_context_window_exceeded" {
		return "length"
	}
	if r == "error" || upstreamErrRe.MatchString(r) {
		return "upstream_error"
	}
	return r
}

// IncompleteUpstreamDetail 返回 nil 表示这次流正常结束。
func IncompleteUpstreamDetail(sawFinish bool, finishReason string) *string {
	if !sawFinish {
		s := "no finish event"
		return &s
	}
	if finishReason == "upstream_error" {
		s := "provider reported an upstream connection failure"
		return &s
	}
	return nil
}

// IncompleteUpstreamError 构造可重试 502 的错误体。
func IncompleteUpstreamError(detail string) (status int, body map[string]any, retryAfter int) {
	return 502, map[string]any{
		"error": map[string]any{
			"message": "Upstream stream ended without a completion finish (" + detail + ") — response was truncated",
			"type":    "upstream_error",
		},
		"retry_after": 10,
	}, 10
}

// OpenAIFinishReasons 是 OpenAI 合法的 finish_reason 集合。
var OpenAIFinishReasons = map[string]bool{
	"stop": true, "length": true, "tool_calls": true, "content_filter": true, "function_call": true,
}

// ToOpenAIFinishReason 内部规范化值 → 可透出的 OpenAI finish_reason。
// 返回 (reason, unrecognized)。
func ToOpenAIFinishReason(finishReason string, onUnrecognized func(reason string)) string {
	if finishReason == "pause_turn" {
		return "length"
	}
	if finishReason == "upstream_error" {
		return finishReason
	}
	if OpenAIFinishReasons[finishReason] {
		return finishReason
	}
	if onUnrecognized != nil {
		onUnrecognized(finishReason)
	}
	return "stop"
}

// MapAnthropicStopReason Anthropic stop_reason 映射。
func MapAnthropicStopReason(finishReason string) string {
	switch finishReason {
	case "tool_calls":
		return "tool_use"
	case "length":
		return "max_tokens"
	case "stop":
		return "end_turn"
	case "pause_turn":
		return "pause_turn"
	case "refusal":
		return "refusal"
	default:
		return "end_turn"
	}
}

func strOf(v any) string {
	if v == nil {
		return ""
	}
	if s, ok := v.(string); ok {
		return s
	}
	return fmt.Sprint(v)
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
