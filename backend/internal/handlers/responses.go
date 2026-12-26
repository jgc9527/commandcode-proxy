// handlers/responses.go 对应 handlers-responses.mjs：POST /v1/responses（OpenAI Responses API 兼容）。
package handlers

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"ccp-console/internal/apierr"
	"ccp-console/internal/config"
	"ccp-console/internal/envelope"
	"ccp-console/internal/httpx"
	"ccp-console/internal/logging"
	"ccp-console/internal/proxykeys"
	"ccp-console/internal/state"
	"ccp-console/internal/translate"
	"ccp-console/internal/upstream"
	"ccp-console/internal/util"
)

// HandleResponses 是 POST /v1/responses 的 handler（由 WrapHandler 包装调用）。
func HandleResponses(c *Ctx) {
	handleResponses(c)
}

func sendResponsesError(c *Ctx, status int, typ, message string, retryAfter int, hasRetry bool, extra map[string]any) {
	errObj := map[string]any{"message": message, "type": typ, "code": nil, "param": nil}
	for k, v := range extra {
		errObj[k] = v
	}
	body := map[string]any{"error": errObj}
	if hasRetry {
		body["retry_after"] = retryAfter
	}
	c.SendJSON(status, body)
}

func handleResponses(c *Ctx) {
	respReq, berr := c.ReadJSONBody()
	if berr != nil {
		if berr.StatusCode == 413 {
			sendResponsesError(c, 413, "invalid_request_error", berr.Message, 0, false, nil)
			return
		}
		sendResponsesError(c, 400, "invalid_request_error", "Invalid JSON body", 0, false, nil)
		return
	}
	if prev := strOf(respReq["previous_response_id"]); prev != "" {
		sendResponsesError(c, 400, "invalid_request_error", "previous_response_id is not supported (this proxy is stateless); send the full input each turn", 0, false, nil)
		return
	}
	apiKey := httpx.GetAPIKeyOrConfig(c.R)
	if apiKey == "" {
		sendResponsesError(c, 401, "authentication_error", "Missing API key. Send in Authorization: Bearer <key> or x-api-key header", 0, false, nil)
		return
	}
	chatReq := translate.ConvertResponsesToChat(respReq)
	msgs, _ := chatReq["messages"].([]any)
	if len(msgs) == 0 {
		sendResponsesError(c, 400, "invalid_request_error", "input is required", 0, false, nil)
		return
	}
	stream, _ := chatReq["stream"].(bool)
	model, _ := chatReq["model"].(string)
	if model == "" {
		model = "deepseek/deepseek-v4-flash"
	}
	if !proxykeys.ModelAllowed(c.R, model) {
		DenyModel(c, "responses", model)
		return
	}
	responseID := translate.NewResponsesID("resp_")
	created := util.NowUnix()
	echoOpts := map[string]any{
		"max_output_tokens": nil,
		"temperature":       nil,
		"top_p":             nil,
		"reasoning":         nil,
		"tool_choice":       "auto",
		"tools":             []any{},
	}
	if v, ok := respReq["instructions"]; ok {
		echoOpts["instructions"] = v
	} else {
		echoOpts["instructions"] = nil
	}
	if v, ok := respReq["max_output_tokens"]; ok {
		echoOpts["max_output_tokens"] = v
	}
	if v, ok := respReq["temperature"]; ok {
		echoOpts["temperature"] = v
	}
	if v, ok := respReq["top_p"]; ok {
		echoOpts["top_p"] = v
	}
	if v, ok := respReq["reasoning"]; ok && v != nil {
		echoOpts["reasoning"] = v
	}
	if s, ok := respReq["tool_choice"].(string); ok {
		echoOpts["tool_choice"] = s
	}
	if v, ok := respReq["tools"].([]any); ok {
		echoOpts["tools"] = v
	}
	ccBody := envelope.BuildCcRequest(chatReq)
	promptCacheKey, _ := chatReq["prompt_cache_key"].(string)
	// 在 system 迁移**之前**解析会话 ID，并把它作为最终会话键传进 ForwardToCC，
	// 避免 ForwardToCC 在迁移后的 system 上重新派生出与首轮不同的 session。
	headers := httpx.HeaderMap(c.R.Header)
	if headers["x-session-id"] != "" || headers["x-claude-code-session-id"] != "" || headers["session_id"] != "" || promptCacheKey != "" {
		promptCacheKey = envelope.GetSessionID(headers, apiKey, promptCacheKey, ccBody)
	} else {
		promptCacheKey = envelope.DeriveChatSessionID(apiKey, ccBody)
	}
	chatReq = nil
	respReq = nil

	startTime := NowMs()
	reqCtx := c.R.Context()
	clientCtx, cancelClient := context.WithCancel(reqCtx)
	defer cancelClient()
	actx, acancel := context.WithCancel(clientCtx)
	defer acancel()
	aborted := false
	go func() {
		<-reqCtx.Done()
		aborted = true
		acancel()
	}()

	ccResp, err := startUpstream(actx, apiKey, headers, ccBody, promptCacheKey)
	if err != nil {
		if aborted || clientCtx.Err() != nil {
			return
		}
		logging.Log("error", "Responses handler error", map[string]any{"message": err.Error()})
		sendResponsesError(c, 502, "proxy_error", "Upstream error: "+err.Error(), 10, true, nil)
		return
	}
	if ccResp.Status < 200 || ccResp.Status >= 300 {
		errText, _ := io.ReadAll(io.LimitReader(ccResp.Body, 1<<20))
		_ = ccResp.Body.Close()
		mapped := apierr.MapCcError(ccResp.Status, string(errText))
		data := map[string]any{"status": ccResp.Status, "path": "/v1/responses", "code": nilIfEmpty(mapped.Code), "body": util.SummarizeUpstreamError(string(errText), 500)}
		if mapped.MinVersion != "" {
			data["minVersion"] = mapped.MinVersion
		}
		if mapped.Docs != "" {
			data["docs"] = mapped.Docs
		}
		logging.Log("error", "CC API error", data)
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
		sendResponsesError(c, mapped.Status, strOf(mapped.Body["error"].(map[string]any)["type"]), strOf(mapped.Body["error"].(map[string]any)["message"]), mapped.RetryAfter, mapped.RetryAfter > 0, extra)
		return
	}

	if stream {
		responsesStream(c, actx, acancel, ccResp, model, responseID, created, startTime, &aborted)
	} else {
		responsesNonStream(c, actx, acancel, ccResp, model, responseID, created, echoOpts, startTime, &aborted)
	}
}

func responsesStream(c *Ctx, actx context.Context, acancel context.CancelFunc, ccResp *upstream.UpstreamResponse, model, responseID string, created, startTime int64, aborted *bool) {
	cfg := config.Get()
	tr := translate.NewResponsesSseTranslator(model, responseID, created)
	started := false
	writeEvents := func(evts []string) {
		if len(evts) == 0 {
			return
		}
		if !started {
			c.WriteSSEHeaders()
			started = true
		}
		for _, e := range evts {
			c.WriteString(e)
		}
		if f, ok := c.W.(http.Flusher); ok {
			f.Flush()
		}
	}
	// 上游已 200：立刻把 response.created / response.in_progress 推下去。
	writeEvents(tr.Start())
	hbStop := make(chan struct{})
	go func() {
		t := time.NewTicker(5 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-hbStop:
				return
			case <-t.C:
				if *aborted || !started {
					return
				}
				c.WriteString(": keepalive\n\n")
				if f, ok := c.W.(http.Flusher); ok {
					f.Flush()
				}
			}
		}
	}()
	defer close(hbStop)

	lr := startLineReader(ccResp.Body)
	defer func() { lr.close(); _ = ccResp.Body.Close() }()
	for {
		// 首字超时：上游尚未产出任何 output item 时用更宽松的 FirstTokenTimeout，
		// 产出后切回 StreamIdleTimeout 检测中途卡死。
		idleMs := cfg.StreamIdleTimeoutMs
		firstToken := !tr.SawOutput()
		if firstToken {
			idleMs = cfg.FirstTokenTimeoutEff
		}
		line, done, err := lr.next(idleMs)
		if err != nil {
			if *aborted {
				return
			}
			if errors.Is(err, httpx.ErrIdleTimeout) {
				logging.Log("warn", "Stream idle timeout", map[string]any{
					"path": "/v1/responses", "model": model, "streaming": true, "phase": timeoutPhase(firstToken), "timeoutMs": idleMs,
					"elapsedMs": NowMs() - startTime, "lastCcEvent": orNone(tr.LastCcEvent),
				})
				state.IncConsecutiveTimeouts()
				msg := "Response timeout - request timed out"
				if state.GetConsecutiveTimeouts() >= state.TimeoutReduceContextThreshold {
					msg = "Response timeout - try reducing context length (summarize earlier messages)"
				}
				acancel()
				c.WriteString(tr.ErrorEvent(msg))
				return
			}
			logging.Log("error", "Stream error", map[string]any{"message": err.Error(), "path": "/v1/responses"})
			acancel()
			c.WriteString(tr.ErrorEvent(err.Error()))
			return
		}
		if done {
			break
		}
		writeEvents(tr.ParseLine(line))
		if *aborted {
			return
		}
	}
	if *aborted {
		return
	}
	if tr.UpstreamError != nil {
		writeEvents(tr.Fail(strOf(tr.UpstreamError.Body["error"].(map[string]any)["message"])))
		c.State.Outcome = outcomeForStatus(tr.UpstreamError.Status)
		return
	}
	if tr.OutputTokens == 0 && !tr.HasOutput() {
		acancel()
		writeEvents(tr.Fail("Empty response from upstream (zero output tokens)"))
		c.State.Outcome = "zero_output"
		return
	}
	state.ResetConsecutiveTimeouts()
	writeEvents(tr.Finish())
	c.State.Usage = UsageInfo{InputTokens: tr.InputTokens, OutputTokens: tr.OutputTokens, CachedTokens: tr.CachedInputTokens}
}

func responsesNonStream(c *Ctx, actx context.Context, acancel context.CancelFunc, ccResp *upstream.UpstreamResponse, model, responseID string, created int64, echoOpts map[string]any, startTime int64, aborted *bool) {
	cfg := config.Get()
	fullText := ""
	thinkingText := ""
	finishReason := "stop"
	sawFinish := false
	var usage *translate.Usage
	var upstreamError *apierr.Mapped
	toolCalls := []translate.ToolCall{}

	lr := startLineReader(ccResp.Body)
	defer func() { lr.close(); _ = ccResp.Body.Close() }()
	sawOutput := false
	processLine := func(line string) {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || trimmed == "[DONE]" || strings.HasPrefix(trimmed, ":") {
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
			fullText += strOf(event["text"])
		case "reasoning-delta":
			sawOutput = true
			thinkingText += strOf(event["text"])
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
			finishReason = translate.MapFinishReason(f)
			if tu, ok := event["totalUsage"].(map[string]any); ok {
				usage = translate.MergeUsage(usage, translate.ParseUsage(tu))
			} else if u, ok := event["usage"].(map[string]any); ok {
				usage = translate.MergeUsage(usage, translate.ParseUsage(u))
			}
		case "error":
			mapped := apierr.MapCcEventError(event)
			upstreamError = &mapped
		case "text-start", "text-end", "start", "start-step", "reasoning-start", "reasoning-end",
			"provider-metadata", "cache-write-tokens", "tool-input-start", "tool-input-delta", "tool-input-end", "tool-error":
		default:
			logging.Log("warn", "Unknown CC event type", map[string]any{"type": evType})
		}
	}
	for {
		// 首字之前用更宽松的首字超时，产出后切回非流式空闲超时。
		idleMs := cfg.NonstreamIdleTimeoutMs
		firstToken := !sawOutput
		if firstToken {
			idleMs = cfg.FirstTokenTimeoutEff
		}
		line, done, err := lr.next(idleMs)
		if err != nil {
			if *aborted {
				return
			}
			if errors.Is(err, httpx.ErrIdleTimeout) {
				logging.Log("warn", "Stream idle timeout", map[string]any{
					"path": "/v1/responses", "model": model, "streaming": false, "phase": timeoutPhase(firstToken), "timeoutMs": idleMs,
					"elapsedMs": NowMs() - startTime,
				})
				acancel()
				state.IncConsecutiveTimeouts()
				msg := "Response timeout - request timed out"
				if state.GetConsecutiveTimeouts() >= state.TimeoutReduceContextThreshold {
					msg = "Response timeout - try reducing context length (summarize earlier messages)"
				}
				c.State.Outcome = "timeout"
				sendResponsesError(c, 429, "rate_limit_error", msg, 5, true, nil)
				return
			}
			logging.Log("error", "Stream error", map[string]any{"message": err.Error(), "path": "/v1/responses"})
			acancel()
			sendResponsesError(c, 502, "proxy_error", "Upstream error: "+err.Error(), 10, true, nil)
			return
		}
		if done {
			break
		}
		processLine(line)
	}
	if upstreamError != nil {
		c.State.Outcome = outcomeForStatus(upstreamError.Status)
		sendResponsesError(c, upstreamError.Status, strOf(upstreamError.Body["error"].(map[string]any)["type"]), strOf(upstreamError.Body["error"].(map[string]any)["message"]), upstreamError.RetryAfter, upstreamError.RetryAfter > 0, nil)
		return
	}
	if d := translate.IncompleteUpstreamDetail(sawFinish, finishReason); d != nil {
		logging.Log("warn", "Upstream stream incomplete", map[string]any{"path": "/v1/responses", "reason": *d})
		status, body, ra := translate.IncompleteUpstreamError(*d)
		acancel()
		c.State.Outcome = "incomplete"
		sendResponsesError(c, status, strOf(body["error"].(map[string]any)["type"]), strOf(body["error"].(map[string]any)["message"]), ra, true, nil)
		return
	}
	if fullText == "" && thinkingText == "" && len(toolCalls) == 0 {
		acancel()
		c.State.Outcome = "zero_output"
		sendResponsesError(c, 429, "rate_limit_error", "Empty response from upstream (zero output tokens)", 10, true, nil)
		return
	}
	state.ResetConsecutiveTimeouts()
	echoOpts["finishReason"] = finishReason
	obj := translate.BuildResponsesObject(responseID, model, created, fullText, thinkingText, toolCalls, usage, echoOpts)
	c.SendJSON(200, obj)
	if usage != nil {
		c.State.Usage = UsageInfo{InputTokens: usage.InputTokens, OutputTokens: usage.OutputTokens, CachedTokens: usage.CachedInputTokens}
	}
}
