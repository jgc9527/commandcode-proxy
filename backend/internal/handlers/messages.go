// handlers/messages.go 对应 handlers-messages.mjs：POST /v1/messages（Anthropic Messages 兼容）。
package handlers

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"

	"ccp-console/internal/apierr"
	"ccp-console/internal/config"
	"ccp-console/internal/envelope"
	"ccp-console/internal/httpx"
	"ccp-console/internal/keystore"
	"ccp-console/internal/logging"
	"ccp-console/internal/proxykeys"
	"ccp-console/internal/state"
	"ccp-console/internal/translate"
	"ccp-console/internal/upstream"
	"ccp-console/internal/util"
	"ccp-console/internal/websearch"
)

// HandleMessages 是 POST /v1/messages 的 handler（由 WrapHandler 包装调用）。
func HandleMessages(c *Ctx) {
	handleMessages(c)
}

// sendAnthropicError 写 Anthropic 形状错误。
func sendAnthropicError(c *Ctx, status int, typ, message string, retryAfter int, hasRetry bool, extra map[string]any) {
	errObj := map[string]any{"type": typ, "message": message}
	for k, v := range extra {
		errObj[k] = v
	}
	body := map[string]any{"type": "error", "error": errObj}
	if hasRetry {
		body["retry_after"] = retryAfter
		c.W.Header().Set("Retry-After", itoa(retryAfter))
	}
	c.SendJSON(status, body)
}

func itoa(n int) string { return jsonInt(int64(n)) }

func jsonInt(n int64) string {
	b, _ := json.Marshal(n)
	return string(b)
}

func handleMessages(c *Ctx) {
	anthropicReq, berr := c.ReadJSONBody()
	if berr != nil {
		if berr.StatusCode == 413 {
			sendAnthropicError(c, 413, "invalid_request_error", berr.Message, 0, false, nil)
			return
		}
		sendAnthropicError(c, 400, "invalid_request_error", "Invalid JSON body", 0, false, nil)
		return
	}
	apiKey := httpx.GetAPIKeyOrConfig(c.R)
	if apiKey == "" {
		c.SendJSON(401, map[string]any{"type": "error", "error": map[string]any{"type": "authentication_error", "message": "Missing API key. Send in Authorization: Bearer <key> or x-api-key header"}})
		return
	}
	stream, _ := anthropicReq["stream"].(bool)
	model, _ := anthropicReq["model"].(string)
	if model == "" {
		model = "claude-sonnet-4-6"
	}
	if !proxykeys.ModelAllowed(c.R, model) {
		DenyModel(c, "messages", model)
		return
	}
	conv := translate.ConvertAnthropicToOpenAI(anthropicReq)
	openaiReq := conv.OpenAIReq
	serverTools := conv.ServerTools
	// Anthropic 客户端把会话标识放在 metadata.user_id 时，作为 session 候选（优先级低于显式 header）。
	promptCacheKey := strOf(openaiReq["user"])
	// Anthropic 请求没有 prompt_cache_key 概念；客户端未在任何块上打 cache_control 时，
	// 用最终 session（显式 header / metadata.user_id / 内容派生）触发前缀断点兜底，
	// 否则整个 wire 请求没有任何缓存断点，上游无法建立前缀缓存。
	// 同时写回 openaiReq，web_search 多轮重建信封时也会继续带上断点兜底。
	headers := httpx.HeaderMap(c.R.Header)
	ccBody := envelope.BuildCcRequest(openaiReq)
	// 显式会话头 / metadata.user_id 优先；都没有时按「稳定锚点」派生
	// （首条非空 system + 首条非 reminder 的 user 文本），避免尾部动态 system 逐轮改变 session ID。
	sessionID := envelope.GetSessionID(headers, apiKey, promptCacheKey, ccBody)
	if envelope.ExplicitSessionKey(headers, promptCacheKey) == "" {
		sessionID = envelope.DeriveChatSessionID(apiKey, ccBody)
	}
	if config.Get().SessionUUIDNormalize {
		sessionID = envelope.NormalizeSessionUUID(sessionID)
	}
	// 把最终 session 同时作为 promptCacheKey 传下去：openaiReq 供断点兜底与 web_search 多轮重建使用，
	// 传给 ForwardToCC 的 session 也是同一个值，避免 ForwardToCC 在迁移后的 system 上二次派生出不同 session。
	openaiReq["prompt_cache_key"] = sessionID
	promptCacheKey = sessionID
	if !config.Get().DynamicSystemRelocate {
		envelope.EnsureCacheBreakpoint(ccBody)
	}

	startTime := NowMs()
	reqCtx := c.R.Context()
	clientCtx, cancelClient := context.WithCancel(reqCtx)
	defer cancelClient()
	var attemptCancel context.CancelFunc = func() {}
	aborted := false
	go func() {
		<-reqCtx.Done()
		aborted = true
		attemptCancel()
	}()

	if stream {
		messagesStream(c, clientCtx, &attemptCancel, apiKey, headers, promptCacheKey, model, openaiReq, ccBody, serverTools, startTime, &aborted)
	} else {
		messagesNonStream(c, clientCtx, &attemptCancel, apiKey, headers, promptCacheKey, model, openaiReq, ccBody, serverTools, startTime, &aborted)
	}
}

// startUpstream 发 ensureInitialized + forwardToCC。
func startUpstream(ctx context.Context, apiKey string, headers map[string]string, ccBody map[string]any, promptCacheKey string) (*upstream.UpstreamResponse, error) {
	keystore.EnsureInitialized(ctx, apiKey)
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	return upstream.ForwardToCC(ctx, ccBody, apiKey, headers, promptCacheKey)
}

func messagesStream(c *Ctx, clientCtx context.Context, attemptCancel *context.CancelFunc, apiKey string, headers map[string]string, promptCacheKey string, model string, openaiReq map[string]any, ccBody map[string]any, serverTools map[string]*translate.ServerTool, startTime int64, aborted *bool) {
	cfg := config.Get()
	actx, acancel := context.WithCancel(clientCtx)
	*attemptCancel = acancel
	ccResp, err := startUpstream(actx, apiKey, headers, ccBody, promptCacheKey)
	if err != nil {
		if *aborted || clientCtx.Err() != nil {
			logging.Log("warn", "Request cancelled (client disconnected before CC response)", map[string]any{"path": "/v1/messages", "model": model})
			return
		}
		logging.Log("error", "Upstream error", map[string]any{"message": err.Error()})
		sendAnthropicError(c, 502, "proxy_error", "Upstream error: "+err.Error(), 10, true, nil)
		return
	}
	if ccResp.Status < 200 || ccResp.Status >= 300 {
		errText, _ := io.ReadAll(io.LimitReader(ccResp.Body, 1<<20))
		_ = ccResp.Body.Close()
		mapped := apierr.MapCcError(ccResp.Status, string(errText))
		data := map[string]any{"status": ccResp.Status, "code": nilIfEmpty(mapped.Code), "body": util.SummarizeUpstreamError(string(errText), 500)}
		if mapped.MinVersion != "" {
			data["minVersion"] = mapped.MinVersion
		}
		if mapped.Docs != "" {
			data["docs"] = mapped.Docs
		}
		logging.Log("error", "CC API error (Anthropic)", data)
		var extra map[string]any
		if mapped.Code == "upgrade_required" {
			extra = map[string]any{"code": mapped.Code}
			if mapped.MinVersion != "" {
				extra["minVersion"] = mapped.MinVersion
			}
			if mapped.Docs != "" {
				extra["docs"] = mapped.Docs
			}
		}
		c.State.Outcome = outcomeForStatus(mapped.Status)
		hasRetry := mapped.RetryAfter > 0
		sendAnthropicError(c, mapped.Status, strOf(mapped.Body["error"].(map[string]any)["type"]), strOf(mapped.Body["error"].(map[string]any)["message"]), mapped.RetryAfter, hasRetry, extra)
		return
	}

	messageID := "msg_" + shortUUID(12)
	ctx := &translate.AnthropicCtx{
		ServerTools: serverTools, NextBlockIndex: 0,
	}
	started := false
	buf := []string{}
	flushBuf := func() {
		if !started {
			c.WriteSSEHeaders()
			started = true
		}
		for _, ev := range buf {
			c.WriteString(ev)
		}
		buf = nil
		if f, ok := c.W.(http.Flusher); ok {
			f.Flush()
		}
	}
	emit := func(ev string) {
		if started {
			c.WriteString(ev)
			if f, ok := c.W.(http.Flusher); ok {
				f.Flush()
			}
		} else {
			buf = append(buf, ev)
		}
	}

	maxSearchRounds := 0
	if serverTools != nil {
		total := 0
		for _, t := range serverTools {
			total += t.MaxUses
		}
		maxSearchRounds = min(10, total)
	}
	exhaustedRounds := 0
	roundResponse := ccResp

	finalizeLocally := func(why string) {
		carry := ctx.UsageCarry
		if carry == nil {
			carry = &translate.UsageCarry{}
		}
		usage := map[string]any{"output_tokens": carry.Output, "input_tokens": carry.Input, "cache_read_input_tokens": carry.Cached, "cache_creation_input_tokens": carry.CacheWrite}
		if ctx.SearchCount > 0 {
			usage["server_tool_use"] = map[string]any{"web_search_requests": ctx.SearchCount}
		}
		ctx.InputTokens = carry.Input + carry.Cached + carry.CacheWrite
		ctx.OutputTokens = carry.Output
		ctx.CachedInputTokens = carry.Cached
		ctx.CacheWriteTokens = carry.CacheWrite
		emit(sseStr("message_delta", map[string]any{"type": "message_delta", "delta": map[string]any{"stop_reason": "end_turn"}, "usage": usage}))
		emit(sseStr("message_stop", map[string]any{"type": "message_stop"}))
		logging.Log("warn", "Web search loop finalized locally", map[string]any{"why": why, "id": messageID})
	}

	for round := 0; ; round++ {
		ctx.PendingSearches = nil
		ctx.RoundText = ""
		ctx.ThinkingAll = ""
		ctx.SuppressMessageStart = round > 0
		tr, first := translate.NewAnthropicSseTranslator(model, messageID, ctx)
		handleEvent := func(ev string) {
			if *aborted {
				return
			}
			if !started && !strings.HasPrefix(ev, "event: message_start") {
				flushBuf()
			}
			emit(ev)
		}
		for _, ev := range first {
			handleEvent(ev)
		}
		lr := startLineReader(roundResponse.Body)
		readErr := error(nil)
		// 首字超时：本轮尚未产出任何内容块时用更宽松的 FirstTokenTimeout（推理模型长上下文
		// 预填充/首字延迟经常超过 30s），产出后切回 StreamIdleTimeout 检测中途卡死。
		firstTokenTimeoutMs := 0
		firstToken := false
	readLoop:
		for {
			idleMs := cfg.StreamIdleTimeoutMs
			firstToken = !tr.SawOutput()
			if firstToken {
				idleMs = cfg.FirstTokenTimeoutEff
			}
			line, done, err := lr.next(idleMs)
			if err != nil {
				readErr = err
				firstTokenTimeoutMs = idleMs
				break
			}
			if done {
				break
			}
			ctx.BytesReceived += len(line)
			evts := tr.ParseLine(line)
			for _, ev := range evts {
				handleEvent(ev)
				if *aborted {
					break readLoop
				}
			}
		}
		lr.close()
		_ = roundResponse.Body.Close()
		if readErr != nil && !*aborted {
			if errors.Is(readErr, httpx.ErrIdleTimeout) {
				logging.Log("warn", "Stream idle timeout", map[string]any{
					"path": "/v1/messages", "model": model, "streaming": true, "phase": timeoutPhase(firstToken),
					"timeoutMs": firstTokenTimeoutMs, "elapsedMs": NowMs() - startTime, "id": messageID,
					"bytesReceived": ctx.BytesReceived, "lastCcEvent": orNone(ctx.LastCcEvent),
					"inputTokens": ctx.InputTokens, "outputTokens": ctx.OutputTokens, "cachedInputTokens": ctx.CachedInputTokens,
				})
				acancel()
				state.IncConsecutiveTimeouts()
				msg := "Response timeout - request timed out"
				if state.GetConsecutiveTimeouts() >= state.TimeoutReduceContextThreshold {
					msg = "Response timeout - try reducing context length (summarize earlier messages)"
				}
				if !started {
					c.State.Outcome = "timeout"
					sendAnthropicError(c, 429, "rate_limit_error", msg, 0, false, nil)
					return
				}
				c.WriteString(sseStr("error", map[string]any{"type": "error", "error": map[string]any{"type": "rate_limit_error", "message": msg}, "retry_after": 5}))
				return
			}
			logging.Log("error", "Anthropic stream error", map[string]any{"message": readErr.Error()})
			acancel()
			if !started {
				sendAnthropicError(c, 502, "proxy_error", "Upstream error: "+readErr.Error(), 10, true, nil)
				return
			}
			c.WriteString(sseStr("error", map[string]any{"type": "error", "error": map[string]any{"type": "internal_error", "message": readErr.Error()}}))
			return
		}
		if *aborted {
			tr.Finish()
			return
		}
		finalEvts, earlyReturn := tr.Finalize()
		tr.Finish()
		for _, ev := range finalEvts {
			handleEvent(ev)
		}
		if earlyReturn && len(ctx.PendingSearches) > 0 {
			if round > maxSearchRounds {
				for _, p := range ctx.PendingSearches {
					idx := ctx.NextBlockIndex
					ctx.NextBlockIndex++
					emit(sseStr("content_block_start", map[string]any{"type": "content_block_start", "index": idx, "content_block": map[string]any{"type": "web_search_tool_result", "tool_use_id": p.ID, "content": map[string]any{"type": "web_search_tool_result_error", "error_code": "max_uses_exceeded"}}}))
					emit(sseStr("content_block_stop", map[string]any{"type": "content_block_stop", "index": idx}))
				}
				finalizeLocally("round cap exceeded")
				break
			}
			assistantToolCalls := []any{}
			toolMessages := []any{}
			for _, p := range ctx.PendingSearches {
				tool := ctx.ServerTools[p.Name]
				var result websearch.Result
				if tool.Used >= tool.MaxUses {
					result = websearch.Result{ErrorCode: "max_uses_exceeded"}
				} else {
					tool.Used++
					ctx.SearchCount++
					res, err := websearch.Execute(actx, strOf(p.Input["query"]), apiKey, headers, websearch.Opts{AllowedDomains: tool.AllowedDomains, BlockedDomains: tool.BlockedDomains})
					if err != nil {
						if *aborted {
							return
						}
						result = websearch.Result{ErrorCode: "unavailable"}
					} else {
						result = res
					}
				}
				var content any
				if result.ErrorCode != "" {
					content = map[string]any{"type": "web_search_tool_result_error", "error_code": result.ErrorCode}
				} else {
					content = result.Blocks
				}
				idx := ctx.NextBlockIndex
				ctx.NextBlockIndex++
				emit(sseStr("content_block_start", map[string]any{"type": "content_block_start", "index": idx, "content_block": map[string]any{"type": "web_search_tool_result", "tool_use_id": p.ID, "content": content}}))
				emit(sseStr("content_block_stop", map[string]any{"type": "content_block_stop", "index": idx}))
				assistantToolCalls = append(assistantToolCalls, map[string]any{"id": p.UpstreamToolCallID, "type": "function", "function": map[string]any{"name": p.Name, "arguments": mustJSON(p.Input)}})
				text := result.TextForModel
				if result.ErrorCode != "" {
					text = "Search failed: " + result.ErrorCode
				}
				toolMessages = append(toolMessages, map[string]any{"role": "tool", "tool_call_id": p.UpstreamToolCallID, "name": p.Name, "content": text})
			}
			if *aborted {
				return
			}
			allExhausted := len(toolMessages) > 0
			for _, tm := range toolMessages {
				if !strings.HasPrefix(strOf(tm.(map[string]any)["content"]), "Search failed: max_uses_exceeded") {
					allExhausted = false
					break
				}
			}
			if allExhausted {
				exhaustedRounds++
			} else {
				exhaustedRounds = 0
			}
			if exhaustedRounds >= 2 {
				finalizeLocally("model kept calling after max_uses_exceeded")
				break
			}
			assistantMsg := map[string]any{"role": "assistant", "content": nil, "tool_calls": assistantToolCalls}
			if ctx.RoundText != "" {
				assistantMsg["content"] = ctx.RoundText
			}
			if ctx.ThinkingAll != "" {
				assistantMsg["reasoning_content"] = ctx.ThinkingAll
			}
			msgs := openaiReq["messages"].([]any)
			msgs = append(msgs, assistantMsg)
			msgs = append(msgs, toolMessages...)
			openaiReq["messages"] = msgs
			// 移除额度用完的服务端工具
			exhausted := map[string]bool{}
			for n, t := range ctx.ServerTools {
				if t.Used >= t.MaxUses {
					exhausted[n] = true
				}
			}
			if len(exhausted) > 0 {
				if tools, ok := openaiReq["tools"].([]any); ok {
					filtered := []any{}
					for _, t := range tools {
						tm, _ := t.(map[string]any)
						if tm != nil {
							if fn, ok := tm["function"].(map[string]any); ok && exhausted[strOf(fn["name"])] {
								continue
							}
						}
						filtered = append(filtered, t)
					}
					openaiReq["tools"] = filtered
					if len(filtered) == 0 {
						delete(openaiReq, "tools")
						delete(openaiReq, "tool_choice")
					}
				}
				if tc, ok := openaiReq["tool_choice"].(string); ok && tc == "required" {
					openaiReq["tool_choice"] = "auto"
				} else if tc, ok := openaiReq["tool_choice"].(map[string]any); ok {
					if fn, ok := tc["function"].(map[string]any); ok && exhausted[strOf(fn["name"])] {
						openaiReq["tool_choice"] = "auto"
					}
				}
			}
			ccBody = envelope.BuildCcRequest(openaiReq)
			logging.Log("info", "Web search round", map[string]any{"round": round + 1, "searches": len(assistantToolCalls), "id": messageID})
			roundResponse, err = upstream.ForwardToCC(actx, ccBody, apiKey, headers, promptCacheKey)
			if err != nil {
				ctx.UpstreamError = &apierr.Mapped{Status: 502, Body: map[string]any{"error": map[string]any{"message": "Upstream error: " + err.Error(), "type": "proxy_error"}}}
				emit(sseStr("error", map[string]any{"type": "error", "error": ctx.UpstreamError.Body["error"]}))
				break
			}
			if roundResponse.Status < 200 || roundResponse.Status >= 300 {
				errText, _ := io.ReadAll(io.LimitReader(roundResponse.Body, 1<<20))
				_ = roundResponse.Body.Close()
				mapped := apierr.MapCcError(roundResponse.Status, string(errText))
				logging.Log("error", "CC API error (web search round)", map[string]any{"status": roundResponse.Status, "code": nilIfEmpty(mapped.Code), "body": util.SummarizeUpstreamError(string(errText), 500)})
				ctx.UpstreamError = &mapped
				emit(sseStr("error", map[string]any{"type": "error", "error": mapped.Body["error"]}))
				break
			}
			continue
		}
		break
	}

	if *aborted {
		return
	}
	state.ResetConsecutiveTimeouts()
	if ctx.UpstreamError != nil {
		if !started {
			c.State.Outcome = outcomeForStatus(ctx.UpstreamError.Status)
			sendAnthropicError(c, ctx.UpstreamError.Status, strOf(ctx.UpstreamError.Body["error"].(map[string]any)["type"]), strOf(ctx.UpstreamError.Body["error"].(map[string]any)["message"]), 0, false, nil)
		}
		return
	}
	if ctx.OutputTokens == 0 {
		acancel()
		if !started {
			c.State.Outcome = "zero_output"
			sendAnthropicError(c, 429, "rate_limit_error", "Empty response from upstream (zero output tokens)", 10, true, nil)
			return
		}
		flushBuf()
		return
	}
	c.State.Usage = UsageInfo{InputTokens: ctx.InputTokens, OutputTokens: ctx.OutputTokens, CachedTokens: ctx.CachedInputTokens}
	flushBuf()
}

func sseStr(name string, data map[string]any) string {
	b, _ := json.Marshal(data)
	return "event: " + name + "\ndata: " + string(b) + "\n\n"
}

func messagesNonStream(c *Ctx, clientCtx context.Context, attemptCancel *context.CancelFunc, apiKey string, headers map[string]string, promptCacheKey string, model string, openaiReq map[string]any, ccBody map[string]any, serverTools map[string]*translate.ServerTool, startTime int64, aborted *bool) {
	cfg := config.Get()
	actx, acancel := context.WithCancel(clientCtx)
	*attemptCancel = acancel
	ccResp, err := startUpstream(actx, apiKey, headers, ccBody, promptCacheKey)
	if err != nil {
		if *aborted || clientCtx.Err() != nil {
			logging.Log("warn", "Request cancelled (client disconnected before CC response)", map[string]any{"path": "/v1/messages", "model": model})
			return
		}
		logging.Log("error", "Upstream error", map[string]any{"message": err.Error()})
		sendAnthropicError(c, 502, "proxy_error", "Upstream error: "+err.Error(), 10, true, nil)
		return
	}
	if ccResp.Status < 200 || ccResp.Status >= 300 {
		errText, _ := io.ReadAll(io.LimitReader(ccResp.Body, 1<<20))
		_ = ccResp.Body.Close()
		mapped := apierr.MapCcError(ccResp.Status, string(errText))
		logging.Log("error", "CC API error (Anthropic)", map[string]any{"status": ccResp.Status, "code": nilIfEmpty(mapped.Code), "body": util.SummarizeUpstreamError(string(errText), 500)})
		c.State.Outcome = outcomeForStatus(mapped.Status)
		sendAnthropicError(c, mapped.Status, strOf(mapped.Body["error"].(map[string]any)["type"]), strOf(mapped.Body["error"].(map[string]any)["message"]), mapped.RetryAfter, mapped.RetryAfter > 0, nil)
		return
	}

	messageID := "msg_" + shortUUID(12)
	maxSearchRounds := 0
	if serverTools != nil {
		total := 0
		for _, t := range serverTools {
			total += t.MaxUses
		}
		maxSearchRounds = min(10, total)
	}
	content := []any{}
	agg := struct{ input, output, cached, cacheWrite int }{}
	searchCount := 0
	exhaustedRounds := 0
	finishReason := "stop"
	roundResponse := ccResp

	readRound := func(resp *upstream.UpstreamResponse) (text, thinking string, toolCalls []translate.ToolCall, fr string, sawFinish bool, usage *translate.Usage, upErr *apierr.Mapped, rerr error) {
		fr = "stop"
		lr := startLineReader(resp.Body)
		defer func() { lr.close(); _ = resp.Body.Close() }()
		sawOutput := false
		processLine := func(line string) {
			trimmed := strings.TrimSpace(line)
			if trimmed == "" || trimmed == "[DONE]" {
				return
			}
			var event map[string]any
			if err := json.Unmarshal([]byte(trimmed), &event); err != nil {
				return
			}
			evType, _ := event["type"].(string)
			switch evType {
			case "text-delta":
				sawOutput = true
				text += strOf(event["text"])
			case "reasoning-delta":
				sawOutput = true
				thinking += strOf(event["text"])
			case "tool-call":
				sawOutput = true
				id := strOf(event["toolCallId"])
				if id == "" {
					id = "call_" + shortUUID(8)
				}
				args := ""
				if s, ok := event["input"].(string); ok {
					args = s
				} else if event["input"] != nil {
					args = mustJSON(event["input"])
				} else {
					args = "{}"
				}
				toolCalls = append(toolCalls, translate.ToolCall{ID: id, Name: strOf(event["toolName"]), Args: args})
			case "finish-step", "finish":
				sawFinish = true
				sawOutput = true
				f := strOf(event["finishReason"])
				if f == "" {
					f = "stop"
				}
				fr = translate.MapFinishReason(f)
				if tu, ok := event["totalUsage"].(map[string]any); ok {
					usage = translate.MergeUsage(usage, translate.ParseUsage(tu))
				} else if u, ok := event["usage"].(map[string]any); ok {
					usage = translate.MergeUsage(usage, translate.ParseUsage(u))
				}
			case "error":
				mapped := apierr.MapCcEventError(event)
				upErr = &mapped
			case "text-start", "text-end", "start", "start-step", "reasoning-start", "reasoning-end",
				"provider-metadata", "cache-write-tokens", "tool-input-start", "tool-input-delta", "tool-input-end", "tool-error":
			default:
				logging.Log("warn", "Unknown CC event type", map[string]any{"type": evType})
			}
		}
		for {
			// 首字之前用更宽松的首字超时，产出后切回非流式空闲超时。
			idleMs := cfg.NonstreamIdleTimeoutMs
			if !sawOutput {
				idleMs = cfg.FirstTokenTimeoutEff
			}
			line, done, err := lr.next(idleMs)
			if err != nil {
				return text, thinking, toolCalls, fr, sawFinish, usage, upErr, err
			}
			if done {
				break
			}
			processLine(line)
		}
		return
	}

	for round := 0; ; round++ {
		text, thinking, toolCalls, fr, sawFinish, usage, upErr, rerr := readRound(roundResponse)
		if rerr != nil {
			if *aborted || clientCtx.Err() != nil {
				return
			}
			if errors.Is(rerr, httpx.ErrIdleTimeout) {
				acancel()
				state.IncConsecutiveTimeouts()
				msg := "Response timeout - request timed out"
				if state.GetConsecutiveTimeouts() >= state.TimeoutReduceContextThreshold {
					msg = "Response timeout - try reducing context length (summarize earlier messages)"
				}
				c.W.Header().Set("Retry-After", "5")
				c.State.Outcome = "timeout"
				sendAnthropicError(c, 429, "rate_limit_error", msg, 0, false, nil)
				return
			}
			logging.Log("error", "Upstream error", map[string]any{"message": rerr.Error()})
			acancel()
			sendAnthropicError(c, 502, "proxy_error", "Upstream error: "+rerr.Error(), 10, true, nil)
			return
		}
		if upErr != nil {
			c.State.Outcome = outcomeForStatus(upErr.Status)
			sendAnthropicError(c, upErr.Status, strOf(upErr.Body["error"].(map[string]any)["type"]), strOf(upErr.Body["error"].(map[string]any)["message"]), 0, false, nil)
			return
		}
		if d := translate.IncompleteUpstreamDetail(sawFinish, fr); d != nil {
			logging.Log("warn", "Upstream stream incomplete", map[string]any{"path": "/v1/messages", "reason": *d})
			status, body, ra := translate.IncompleteUpstreamError(*d)
			acancel()
			c.State.Outcome = "incomplete"
			sendAnthropicError(c, status, strOf(body["error"].(map[string]any)["type"]), strOf(body["error"].(map[string]any)["message"]), ra, true, nil)
			return
		}
		if usage == nil {
			usage = &translate.Usage{}
		}
		translate.NormalizeUsage(usage)
		estOut := (len(text)+len(thinking))/4 + len(toolCalls)*20
		if estOut < 1 {
			estOut = 1
		}
		agg.input += translate.AnthropicInputTokens(usage, false, 0)
		if usage.OutputTokens > 0 {
			agg.output += usage.OutputTokens
		} else {
			agg.output += estOut
		}
		agg.cached += usage.CachedInputTokens
		agg.cacheWrite += usage.CacheWriteTokens
		finishReason = fr

		if thinking != "" {
			content = append(content, map[string]any{"type": "thinking", "thinking": thinking, "signature": translate.FakeThinkingSignature(thinking)})
		}
		if text != "" {
			content = append(content, map[string]any{"type": "text", "text": text})
		}
		pending := []translate.PendingSearch{}
		for _, tc := range toolCalls {
			inp := map[string]any{}
			if m, ok := util.TryParseJSON(tc.Args).(map[string]any); ok {
				inp = m
			}
			if serverTools != nil {
				if _, ok := serverTools[tc.Name]; ok {
					srvID := "srvtoolu_" + shortUUID(12)
					content = append(content, map[string]any{"type": "server_tool_use", "id": srvID, "name": tc.Name, "input": inp})
					pending = append(pending, translate.PendingSearch{ID: srvID, Name: tc.Name, Input: inp, UpstreamToolCallID: tc.ID})
					continue
				}
			}
			content = append(content, map[string]any{"type": "tool_use", "id": tc.ID, "name": tc.Name, "input": inp})
		}
		if len(pending) == 0 {
			break
		}
		if round > maxSearchRounds {
			for _, p := range pending {
				content = append(content, map[string]any{"type": "web_search_tool_result", "tool_use_id": p.ID, "content": map[string]any{"type": "web_search_tool_result_error", "error_code": "max_uses_exceeded"}})
			}
			finishReason = "stop"
			break
		}
		assistantToolCalls := []any{}
		toolMessages := []any{}
		for _, p := range pending {
			tool := serverTools[p.Name]
			var result websearch.Result
			if tool.Used >= tool.MaxUses {
				result = websearch.Result{ErrorCode: "max_uses_exceeded"}
			} else {
				tool.Used++
				searchCount++
				res, err := websearch.Execute(actx, strOf(p.Input["query"]), apiKey, headers, websearch.Opts{AllowedDomains: tool.AllowedDomains, BlockedDomains: tool.BlockedDomains})
				if err != nil {
					if *aborted {
						return
					}
					result = websearch.Result{ErrorCode: "unavailable"}
				} else {
					result = res
				}
			}
			var contentVal any
			if result.ErrorCode != "" {
				contentVal = map[string]any{"type": "web_search_tool_result_error", "error_code": result.ErrorCode}
			} else {
				contentVal = result.Blocks
			}
			content = append(content, map[string]any{"type": "web_search_tool_result", "tool_use_id": p.ID, "content": contentVal})
			assistantToolCalls = append(assistantToolCalls, map[string]any{"id": p.UpstreamToolCallID, "type": "function", "function": map[string]any{"name": p.Name, "arguments": mustJSON(p.Input)}})
			textVal := result.TextForModel
			if result.ErrorCode != "" {
				textVal = "Search failed: " + result.ErrorCode
			}
			toolMessages = append(toolMessages, map[string]any{"role": "tool", "tool_call_id": p.UpstreamToolCallID, "name": p.Name, "content": textVal})
		}
		if *aborted {
			return
		}
		allExhausted := true
		for _, tm := range toolMessages {
			if !strings.HasPrefix(strOf(tm.(map[string]any)["content"]), "Search failed: max_uses_exceeded") {
				allExhausted = false
				break
			}
		}
		if allExhausted {
			exhaustedRounds++
		} else {
			exhaustedRounds = 0
		}
		if exhaustedRounds >= 2 {
			finishReason = "stop"
			break
		}
		assistantMsg := map[string]any{"role": "assistant", "content": nil, "tool_calls": assistantToolCalls}
		if text != "" {
			assistantMsg["content"] = text
		}
		if thinking != "" {
			assistantMsg["reasoning_content"] = thinking
		}
		msgs := openaiReq["messages"].([]any)
		msgs = append(msgs, assistantMsg)
		msgs = append(msgs, toolMessages...)
		openaiReq["messages"] = msgs
		exhausted := map[string]bool{}
		for n, t := range serverTools {
			if t.Used >= t.MaxUses {
				exhausted[n] = true
			}
		}
		if len(exhausted) > 0 {
			if tools, ok := openaiReq["tools"].([]any); ok {
				filtered := []any{}
				for _, t := range tools {
					tm, _ := t.(map[string]any)
					if tm != nil {
						if fn, ok := tm["function"].(map[string]any); ok && exhausted[strOf(fn["name"])] {
							continue
						}
					}
					filtered = append(filtered, t)
				}
				openaiReq["tools"] = filtered
				if len(filtered) == 0 {
					delete(openaiReq, "tools")
					delete(openaiReq, "tool_choice")
				}
			}
		}
		ccBody = envelope.BuildCcRequest(openaiReq)
		roundResponse, err = upstream.ForwardToCC(actx, ccBody, apiKey, headers, promptCacheKey)
		if err != nil {
			sendAnthropicError(c, 502, "proxy_error", "Upstream error: "+err.Error(), 10, true, nil)
			return
		}
		if roundResponse.Status < 200 || roundResponse.Status >= 300 {
			errText, _ := io.ReadAll(io.LimitReader(roundResponse.Body, 1<<20))
			_ = roundResponse.Body.Close()
			mapped := apierr.MapCcError(roundResponse.Status, string(errText))
			sendAnthropicError(c, mapped.Status, strOf(mapped.Body["error"].(map[string]any)["type"]), strOf(mapped.Body["error"].(map[string]any)["message"]), 0, false, nil)
			return
		}
	}

	if len(content) == 0 {
		acancel()
		c.State.Outcome = "zero_output"
		sendAnthropicError(c, 429, "rate_limit_error", "Empty response from upstream (zero output tokens)", 10, true, nil)
		return
	}
	state.ResetConsecutiveTimeouts()
	usage := map[string]any{
		"input_tokens": agg.input, "output_tokens": agg.output,
		"cache_creation_input_tokens": agg.cacheWrite, "cache_read_input_tokens": agg.cached,
	}
	if searchCount > 0 {
		usage["server_tool_use"] = map[string]any{"web_search_requests": searchCount}
	}
	// 遥测口径：InputTokens 记录总输入（含缓存读取与缓存写入）；响应体 usage.input_tokens 仍只含非缓存部分。
	c.State.Usage = UsageInfo{InputTokens: agg.input + agg.cached + agg.cacheWrite, OutputTokens: agg.output, CachedTokens: agg.cached}
	c.SendJSON(200, map[string]any{
		"id": messageID, "type": "message", "role": "assistant", "model": model,
		"content": content, "stop_reason": translate.MapAnthropicStopReason(finishReason), "stop_sequence": nil, "usage": usage,
	})
	_ = startTime
}
