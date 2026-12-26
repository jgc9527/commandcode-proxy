// handlers/chat.go 对应 handlers-chat.mjs：POST /v1/chat/completions。
package handlers

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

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
)

func randHexN(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func shortUUID(n int) string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	s := hex.EncodeToString(b)
	return s[:min(n, len(s))]
}

// lineReader 以行流方式读上游 NDJSON，带空闲超时。
type lineReader struct {
	ch     chan lineItem
	done   chan struct{}
	closed bool
}

type lineItem struct {
	line string
	err  error
}

func startLineReader(body io.Reader) *lineReader {
	lr := &lineReader{ch: make(chan lineItem, 64), done: make(chan struct{})}
	go func() {
		defer close(lr.ch)
		buf := make([]byte, 32*1024)
		rest := ""
		for {
			n, err := body.Read(buf)
			if n > 0 {
				rest += string(buf[:n])
				lines, r := SplitLines(rest)
				rest = r
				for _, line := range lines {
					select {
					case lr.ch <- lineItem{line: line}:
					case <-lr.done:
						return
					}
				}
			}
			if err != nil {
				if err == io.EOF {
					if strings.TrimSpace(rest) != "" {
						select {
						case lr.ch <- lineItem{line: rest}:
						case <-lr.done:
						}
					}
					return
				}
				select {
				case lr.ch <- lineItem{err: err}:
				case <-lr.done:
				}
				return
			}
		}
	}()
	return lr
}

func (lr *lineReader) close() {
	if !lr.closed {
		lr.closed = true
		close(lr.done)
	}
}

// next 读下一行，带空闲超时。
func (lr *lineReader) next(idleMs int) (line string, done bool, err error) {
	timer := time.NewTimer(time.Duration(idleMs) * time.Millisecond)
	defer timer.Stop()
	select {
	case it, ok := <-lr.ch:
		if !ok {
			return "", true, nil
		}
		if it.err != nil {
			return "", false, it.err
		}
		return it.line, false, nil
	case <-timer.C:
		return "", false, httpx.ErrIdleTimeout
	}
}

// HandleChat 是 POST /v1/chat/completions 的 handler（由 WrapHandler 包装调用）。
func HandleChat(c *Ctx) {
	cfg := config.Get()
	openaiReq, berr := c.ReadJSONBody()
	if berr != nil {
		c.BodyErrorJSON(berr)
		return
	}
	apiKey := httpx.GetAPIKeyOrConfig(c.R)
	if apiKey == "" {
		c.SendJSON(401, map[string]any{"error": map[string]any{"message": "Missing API key. Send in Authorization: Bearer <key> or x-api-key header", "type": "auth_error"}})
		return
	}
	stream, _ := openaiReq["stream"].(bool)
	model, _ := openaiReq["model"].(string)
	if model == "" {
		model = "deepseek/deepseek-v4-flash"
	}
	if !proxykeys.ModelAllowed(c.R, model) {
		DenyModel(c, "chat", model)
		return
	}
	completionID := "chatcmpl-" + shortUUID(12)
	created := util.NowUnix()
	ccBody := envelope.BuildCcRequest(openaiReq)
	promptCacheKey, _ := openaiReq["prompt_cache_key"].(string)
	// 普通 OpenAI Chat 客户端通常没有 prompt_cache_key；为它们使用只含稳定锚点的
	// 回退 session，避免后续动态 system 每轮把派生 threadId 改掉。显式 header/
	// prompt_cache_key 仍由 GetSessionID 优先采用。
	if cfg.ChatSessionFallback && len(promptCacheKey) < 8 {
		promptCacheKey = envelope.DeriveChatSessionID(apiKey, ccBody)
	}
	// 不再以客户端是否传 prompt_cache_key 为前提：无论是否带 key，没有客户端
	// 断点时都给稳定前缀补 cache_control（已有客户端标记则保持原样）。
	// 开启动态 system 迁移时，断点兜底放到 ForwardToCC 迁移出稳定前缀之后再打，
	// 避免兜底断点提前打在动态尾块上、或干扰冷启动对客户端原生断点的识别。
	if !cfg.DynamicSystemRelocate {
		envelope.EnsureCacheBreakpoint(ccBody)
	}
	openaiReq = nil

	headers := httpx.HeaderMap(c.R.Header)
	startTime := NowMs()

	var aborted bool
	var disconnectLogged bool
	var lastCcEvent string
	var translator *translate.ChatTranslator
	var upstreamError *apierr.Mapped
	delivered := false
	attempt := 0

	reqCtx := c.R.Context()
	clientCtx, cancelClient := context.WithCancel(reqCtx)
	defer cancelClient()
	var attemptCancel context.CancelFunc = func() {}

	onClientDisconnect := func() {
		if disconnectLogged {
			return
		}
		disconnectLogged = true
		aborted = true
		reason := "client-hangup"
		if strings.HasPrefix(lastCcEvent, "tool-input") {
			reason = "tool-input-silent-timeout"
		} else if strings.Contains(lastCcEvent, "delta") {
			reason = "streaming-active-disconnect"
		}
		data := map[string]any{
			"path": "/v1/chat/completions", "model": model, "completionId": completionID, "reason": reason,
			"streaming": stream, "elapsedMs": NowMs() - startTime, "lastCcEvent": orNone(lastCcEvent),
		}
		if translator != nil {
			data["inputTokens"] = translator.InputTokens
			data["outputTokens"] = translator.OutputTokens
			data["cachedInputTokens"] = translator.CachedInputTokens
		}
		logging.Log("warn", "Client disconnected", data)
		attemptCancel()
	}
	go func() {
		select {
		case <-reqCtx.Done():
			onClientDisconnect()
		case <-clientCtx.Done():
		}
	}()

	maxRetries := cfg.UpstreamRetryMaxEff
	baseMs := cfg.UpstreamRetryBaseMsEff

	rewind := func(message string, fields map[string]any) {
		if lr, ok := currentLR.Load().(*lineReader); ok && lr != nil {
			lr.close()
		}
		attemptCancel()
		state.OnRetryRewind()
		data := map[string]any{
			"path": "/v1/chat/completions", "model": model, "attempt": attempt,
			"maxAttempts": maxRetries + 1, "elapsedMs": NowMs() - startTime,
		}
		for k, v := range fields {
			data[k] = v
		}
		logging.Log("warn", message, data)
		util.Sleep(baseMs * attempt)
	}

	for attempt = 1; attempt <= maxRetries+1; attempt++ {
		if attempt > 1 && aborted {
			logging.Log("info", "Upstream retry abandoned (client disconnected during backoff)", map[string]any{
				"path": "/v1/chat/completions", "model": model, "attempt": attempt, "elapsedMs": NowMs() - startTime,
			})
			return
		}
		actx, acancel := context.WithCancel(clientCtx)
		attemptCancel = acancel
		translator = nil
		upstreamError = nil
		delivered = false

		ccResp, err := func() (*upstream.UpstreamResponse, error) {
			keystore.EnsureInitialized(actx, apiKey)
			if actx.Err() != nil {
				return nil, actx.Err()
			}
			return upstream.ForwardToCC(actx, ccBody, apiKey, headers, promptCacheKey)
		}()
		if err != nil {
			acancel()
			if aborted || clientCtx.Err() != nil {
				logging.Log("warn", "Request cancelled (client disconnected before CC response)", map[string]any{
					"path": "/v1/chat/completions", "model": model, "completionId": completionID,
				})
				return
			}
			if attempt <= maxRetries && apierr.IsRetryableUpstreamError(err) {
				rewind("Upstream error before first byte - retrying", map[string]any{"message": err.Error(), "cause": "(none)"})
				continue
			}
			logging.Log("error", "Upstream error", map[string]any{"message": err.Error()})
			c.SendJSON(502, map[string]any{"error": map[string]any{"message": "Upstream error: " + err.Error(), "type": "proxy_error", "input_tokens": 0}, "retry_after": 10})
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
			logging.Log("error", "CC API error", data)
			c.State.Outcome = outcomeForStatus(mapped.Status)
			c.SendJSON(mapped.Status, mapped.Body)
			acancel()
			return
		}

		if stream {
			done := chatStream(c, actx, acancel, ccResp, model, completionID, created, startTime, maxRetries, attempt, &translator, &lastCcEvent, &aborted, &upstreamError, rewind, &delivered, nil)
			_ = done
			if done == "retry" {
				continue
			}
			if done == "return" {
				return
			}
			// done == "break"：完成本次尝试
		} else {
			res := chatNonStream(c, actx, acancel, ccResp, model, completionID, created, startTime, maxRetries, attempt, &translator, &lastCcEvent, &aborted, &upstreamError, rewind, &delivered)
			if res == "retry" {
				continue
			}
			if res == "return" {
				return
			}
		}

		c.State.Retries = max(c.State.Retries, attempt-1)
		if attempt > 1 && delivered {
			c.State.Outcome = "retry_recovered"
			state.OnRetryRecovered()
			logging.Log("info", "Upstream retry recovered", map[string]any{"path": "/v1/chat/completions", "model": model, "attempt": attempt, "elapsedMs": NowMs() - startTime})
		}
		break
	}
}

// currentLR 保存当前 attempt 的 lineReader，供 rewind 关闭。
var currentLR = &atomicPtr{}

type atomicPtr struct {
	mu sync.Mutex
	v  any
}

func (a *atomicPtr) Store(v any) { a.mu.Lock(); a.v = v; a.mu.Unlock() }
func (a *atomicPtr) Load() any   { a.mu.Lock(); defer a.mu.Unlock(); return a.v }

func nilIfEmpty(s string) any {
	if s == "" {
		return nil
	}
	return s
}

func outcomeForStatus(status int) string {
	if status == 429 {
		return "rate_limited"
	}
	if status >= 500 {
		return "upstream_error"
	}
	return "error"
}

func max(a, b int) int {
	if a > b {
		return a
	}
	return b
}

func min(a, b int) int {
	if a < b {
		return a
	}
	return b
}

// chatStream 处理流式响应。返回 "break" / "retry" / "return"。
func chatStream(c *Ctx, actx context.Context, acancel context.CancelFunc, ccResp *upstream.UpstreamResponse, model, completionID string, created int64, startTime int64, maxRetries, attempt int, translator **translate.ChatTranslator, lastCcEvent *string, aborted *bool, upstreamError **apierr.Mapped, rewind func(string, map[string]any), delivered *bool, _ *chan struct{}) string {
	cfg := config.Get()
	tr := translate.NewChatTranslator(model, completionID, created)
	*translator = tr
	started := false
	keepaliveCount := 0
	bytesReceived := 0
	lr := startLineReader(ccResp.Body)
	currentLR.Store(lr)
	defer func() {
		lr.close()
		_ = ccResp.Body.Close()
	}()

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

	hadOutput := false
	processLines := func(lines []string) {
		for _, line := range lines {
			evts := tr.ParseLine(line)
			if len(evts) > 0 {
				writeEvents(evts)
				hadOutput = true
			}
			if tr.LastCcEvent != "" {
				*lastCcEvent = tr.LastCcEvent
			}
		}
	}

	for {
		// 首字超时：上游尚未产出任何输出时用更宽松的 FirstTokenTimeout（推理模型长上下文
		// 预填充/首字延迟经常超过 30s），产出后切回 StreamIdleTimeout 检测中途卡死。
		idleMs := cfg.StreamIdleTimeoutMs
		firstToken := !tr.SawOutput()
		if firstToken {
			idleMs = cfg.FirstTokenTimeoutEff
		}
		line, done, err := lr.next(idleMs)
		if err != nil {
			// 空闲超时 or 读错误
			if errors.Is(err, httpx.ErrIdleTimeout) {
				chatStreamIdleTimeout(c, model, completionID, startTime, bytesReceived, *lastCcEvent, tr, started, acancel, idleMs, firstToken)
				return "return"
			}
			// 读错误：如果尚未发字节且可重试 → rewind
			if !started && !*aborted && tr.UpstreamError == nil && attempt <= maxRetries && apierr.IsRetryableUpstreamError(err) {
				rewind("Upstream stream terminated before first byte - retrying", map[string]any{"message": err.Error(), "cause": "(none)"})
				return "retry"
			}
			// 语义错误优先
			if tr.UpstreamError != nil && !started {
				logging.Log("warn", "Upstream terminated after a parsed semantic error", map[string]any{"message": err.Error()})
				acancel()
				c.State.Outcome = outcomeForStatus(tr.UpstreamError.Status)
				c.SendJSON(tr.UpstreamError.Status, tr.UpstreamError.Body)
				return "return"
			}
			logging.Log("error", "Stream error", map[string]any{"message": err.Error()})
			acancel()
			if !started {
				c.SendJSON(502, map[string]any{"error": map[string]any{"message": "Upstream error: " + err.Error(), "type": "proxy_error", "input_tokens": 0}, "retry_after": 10})
				return "return"
			}
			c.WriteString("data: " + mustJSON(map[string]any{"error": map[string]any{"message": err.Error(), "type": "proxy_error"}}) + "\n\n")
			return "return"
		}
		if done {
			break
		}
		bytesReceived += len(line)
		hadOutput = false
		processLines([]string{line})
		if started && !hadOutput {
			c.WriteString(": keepalive\n\n")
			keepaliveCount++
			if f, ok := c.W.(http.Flusher); ok {
				f.Flush()
			}
		}
		if *aborted {
			break
		}
	}

	if *aborted {
		if !c.State.headersSent {
			c.SendJSON(200, map[string]any{})
		}
		return "return"
	}

	state.ResetConsecutiveTimeouts()
	if tr.UpstreamError != nil {
		if !started {
			c.State.Outcome = outcomeForStatus(tr.UpstreamError.Status)
			c.SendJSON(tr.UpstreamError.Status, tr.UpstreamError.Body)
			return "return"
		}
		c.WriteString("data: " + mustJSON(tr.UpstreamError.Body) + "\n\n")
		return "return"
	}
	if d := tr.IncompleteDetail(); d != nil {
		if !started && !*aborted && attempt <= maxRetries {
			rewind("Upstream stream ended incomplete before first byte - retrying", map[string]any{"reason": *d})
			return "retry"
		}
		logging.Log("warn", "Upstream stream incomplete", map[string]any{"path": "/v1/chat/completions", "reason": *d})
		status, body, _ := translate.IncompleteUpstreamError(*d)
		acancel()
		if !started {
			c.State.Outcome = "incomplete"
			c.SendJSON(status, body)
			return "return"
		}
		c.WriteString("data: " + mustJSON(body) + "\n\n")
		return "return"
	}
	if tr.OutputTokens == 0 {
		acancel()
		if !started {
			c.State.Outcome = "zero_output"
			c.SendJSON(429, map[string]any{"error": map[string]any{"message": "Empty response from upstream (zero output tokens)", "type": "rate_limit_error"}, "retry_after": 10})
			return "return"
		}
		c.WriteString("data: " + mustJSON(map[string]any{"error": map[string]any{"message": "Empty response from upstream (zero output tokens)", "type": "rate_limit_error"}, "retry_after": 10}) + "\n\n")
		return "return"
	}
	if !started {
		c.WriteSSEHeaders()
		started = true
	}
	c.WriteString(tr.DoneEvent())
	*delivered = true
	c.State.Usage = UsageInfo{InputTokens: tr.InputTokens, OutputTokens: tr.OutputTokens, CachedTokens: tr.CachedInputTokens}
	c.State.Outcome = tr.ProbeOutcome()
	_ = keepaliveCount
	return "break"
}

func chatStreamIdleTimeout(c *Ctx, model, completionID string, startTime int64, bytesReceived int, lastCcEvent string, tr *translate.ChatTranslator, started bool, acancel context.CancelFunc, timeoutMs int, firstToken bool) {
	logging.Log("warn", "Stream idle timeout", map[string]any{
		"path": "/v1/chat/completions", "model": model, "streaming": true, "phase": timeoutPhase(firstToken),
		"timeoutMs": timeoutMs, "elapsedMs": NowMs() - startTime,
		"id": completionID, "bytesReceived": bytesReceived, "lastCcEvent": orNone(lastCcEvent),
		"inputTokens": tr.InputTokens, "outputTokens": tr.OutputTokens, "cachedInputTokens": tr.CachedInputTokens,
	})
	acancel()
	state.IncConsecutiveTimeouts()
	msg := "Response timeout - request timed out"
	if state.GetConsecutiveTimeouts() >= state.TimeoutReduceContextThreshold {
		msg = "Response timeout - try reducing context length (summarize earlier messages)"
	}
	if !started {
		c.State.Outcome = "timeout"
		c.SendJSON(429, map[string]any{"error": map[string]any{"message": msg, "type": "rate_limit_error", "input_tokens": 0}, "retry_after": 5})
		return
	}
	c.WriteString("data: " + mustJSON(map[string]any{"error": map[string]any{"message": msg, "type": "rate_limit_error"}, "retry_after": 5}) + "\n\n")
}

// timeoutPhase 区分超时发生在首字之前（first-token）还是产出之后（idle），用于日志与排查。
func timeoutPhase(firstToken bool) string {
	if firstToken {
		return "first-token"
	}
	return "idle"
}

func orNone(s string) string {
	if s == "" {
		return "(none)"
	}
	return s
}

func mustJSON(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}

// chatNonStream 处理非流式响应。返回 "break" / "retry" / "return"。
func chatNonStream(c *Ctx, actx context.Context, acancel context.CancelFunc, ccResp *upstream.UpstreamResponse, model, completionID string, created int64, startTime int64, maxRetries, attempt int, translator **translate.ChatTranslator, lastCcEvent *string, aborted *bool, upstreamError **apierr.Mapped, rewind func(string, map[string]any), delivered *bool) string {
	cfg := config.Get()
	fullText := ""
	reasoningContent := ""
	finishReason := "stop"
	sawFinish := false
	var usage *translate.Usage
	toolCalls := []translate.ToolCall{}
	bytesReceived := 0

	lr := startLineReader(ccResp.Body)
	currentLR.Store(lr)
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
			*lastCcEvent = evType
			sawOutput = true
			fullText += strOf(event["text"])
		case "reasoning-delta":
			*lastCcEvent = evType
			sawOutput = true
			reasoningContent += strOf(event["text"])
		case "tool-call":
			*lastCcEvent = evType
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
			*lastCcEvent = evType
			sawFinish = true
			sawOutput = true
			fr := strOf(event["finishReason"])
			if fr == "" {
				fr = "stop"
			}
			finishReason = translate.MapFinishReason(fr)
			if tu, ok := event["totalUsage"].(map[string]any); ok {
				// totalUsage 是最终汇总，但部分上游事件会省略缓存字段；只合并它明确提供的
				// 字段，避免把 finish-step.usage 已报告的缓存命中覆盖成 0。
				usage = translate.MergeUsage(usage, translate.ParseUsage(tu))
			} else if u, ok := event["usage"].(map[string]any); ok {
				// 与流式 ChatTranslator 一致：上游只在 finish-step 带 usage 时也要计入。
				usage = translate.MergeUsage(usage, translate.ParseUsage(u))
			}
		case "error":
			*lastCcEvent = evType
			mapped := apierr.MapCcEventError(event)
			*upstreamError = &mapped
			var retryable any
			if em, ok := event["error"].(map[string]any); ok {
				retryable = em["isRetryable"]
			}
			msg := strOf(event["message"])
			if em, ok := event["error"].(map[string]any); ok {
				if m := strOf(em["message"]); m != "" {
					msg = m
				}
			}
			apierr.LogEventError(mapped, msg, retryable)
		case "text-start", "text-end", "start", "start-step", "reasoning-start", "reasoning-end",
			"provider-metadata", "cache-write-tokens", "tool-input-start", "tool-input-delta", "tool-input-end", "tool-error":
			// silent
		default:
			logging.Log("warn", "Unknown CC event type", map[string]any{"type": evType})
		}
	}

	for {
		// 首字之前（还没有任何输出事件）用更宽松的首字超时，产出后切回非流式空闲超时。
		idleMs := cfg.NonstreamIdleTimeoutMs
		firstToken := !sawOutput
		if firstToken {
			idleMs = cfg.FirstTokenTimeoutEff
		}
		line, done, err := lr.next(idleMs)
		if err != nil {
			if errors.Is(err, httpx.ErrIdleTimeout) {
				logging.Log("warn", "Stream idle timeout", map[string]any{
					"path": "/v1/chat/completions", "model": model, "streaming": false, "phase": timeoutPhase(firstToken),
					"timeoutMs": idleMs, "elapsedMs": NowMs() - startTime,
					"id": completionID, "bytesReceived": bytesReceived, "lastCcEvent": orNone(*lastCcEvent),
					"partialLen": len(fullText),
				})
				acancel()
				state.IncConsecutiveTimeouts()
				msg := "Response timeout - request timed out"
				if state.GetConsecutiveTimeouts() >= state.TimeoutReduceContextThreshold {
					msg = "Response timeout - try reducing context length (summarize earlier messages)"
				}
				c.W.Header().Set("Retry-After", "5")
				c.State.Outcome = "timeout"
				c.SendJSON(429, map[string]any{"error": map[string]any{"message": msg, "type": "rate_limit_error", "input_tokens": 0}, "retry_after": 5})
				return "return"
			}
			if !*aborted && *upstreamError == nil && attempt <= maxRetries && apierr.IsRetryableUpstreamError(err) {
				rewind("Upstream error before first byte - retrying", map[string]any{"message": err.Error(), "cause": "(none)"})
				return "retry"
			}
			if *upstreamError != nil {
				acancel()
				c.State.Outcome = outcomeForStatus((*upstreamError).Status)
				c.SendJSON((*upstreamError).Status, (*upstreamError).Body)
				return "return"
			}
			logging.Log("error", "Upstream error", map[string]any{"message": err.Error()})
			acancel()
			c.SendJSON(502, map[string]any{"error": map[string]any{"message": "Upstream error: " + err.Error(), "type": "proxy_error", "input_tokens": 0}, "retry_after": 10})
			return "return"
		}
		if done {
			break
		}
		bytesReceived += len(line)
		processLine(line)
	}

	if *upstreamError != nil {
		c.State.Outcome = outcomeForStatus((*upstreamError).Status)
		c.SendJSON((*upstreamError).Status, (*upstreamError).Body)
		return "return"
	}
	if d := translate.IncompleteUpstreamDetail(sawFinish, finishReason); d != nil {
		if !*aborted && *upstreamError == nil && attempt <= maxRetries {
			rewind("Upstream stream ended incomplete before first byte - retrying", map[string]any{"reason": *d})
			return "retry"
		}
		logging.Log("warn", "Upstream stream incomplete", map[string]any{"path": "/v1/chat/completions", "reason": *d})
		status, body, _ := translate.IncompleteUpstreamError(*d)
		acancel()
		c.State.Outcome = "incomplete"
		c.SendJSON(status, body)
		return "return"
	}
	if usage == nil || usage.OutputTokens == 0 {
		acancel()
		c.State.Outcome = "zero_output"
		c.SendJSON(429, map[string]any{"error": map[string]any{"message": "Empty response from upstream (zero output tokens)", "type": "rate_limit_error"}, "retry_after": 10})
		return "return"
	}
	state.ResetConsecutiveTimeouts()
	fin := translate.ToOpenAIFinishReason(finishReason, func(reason string) {
		logging.Log("warn", "Unrecognized upstream finish reason", map[string]any{"reason": reason, "mappedTo": "stop"})
	})
	msgObj := map[string]any{"role": "assistant", "content": nil}
	if fullText != "" {
		msgObj["content"] = fullText
	}
	if len(toolCalls) > 0 {
		tcs := make([]any, 0, len(toolCalls))
		for _, tc := range toolCalls {
			tcs = append(tcs, map[string]any{"id": tc.ID, "type": "function", "function": map[string]any{"name": tc.Name, "arguments": tc.Args}})
		}
		msgObj["tool_calls"] = tcs
	}
	if reasoningContent != "" {
		msgObj["reasoning_content"] = reasoningContent
	}
	translate.NormalizeUsage(usage)
	usageObj := map[string]any{
		"prompt_tokens":         usage.InputTokens,
		"completion_tokens":     usage.OutputTokens,
		"total_tokens":          usage.InputTokens + usage.OutputTokens,
		"prompt_tokens_details": map[string]any{"cached_tokens": usage.CachedInputTokens},
	}
	c.SendJSON(200, map[string]any{
		"id": completionID, "object": "chat.completion", "created": created, "model": model,
		"choices": []any{map[string]any{"index": 0, "message": msgObj, "finish_reason": fin}},
		"usage":   usageObj,
	})
	*delivered = true
	c.State.Usage = UsageInfo{InputTokens: usage.InputTokens, OutputTokens: usage.OutputTokens, CachedTokens: usage.CachedInputTokens}
	return "break"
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

var _ = time.Second
