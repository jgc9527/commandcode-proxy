// Package handlers：四个协议 handler + 遥测包装。
package handlers

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"

	"ccp-console/internal/httpx"
	"ccp-console/internal/logging"
	"ccp-console/internal/proxykeys"
	"ccp-console/internal/telemetry"
	"ccp-console/internal/util"
)

// ResState 是挂在请求上的遥测状态（对应 Node 的 res._ccp* 字段）。
type ResState struct {
	ParsedBody  map[string]any
	Usage       UsageInfo
	Outcome     string
	Retries     int
	ErrorType   string
	status      int
	bytesIn     int
	bytesOut    int
	firstByteAt int64
	headersSent bool
	startedAt   int64
	mu          sync.Mutex

	// 遥测正文捕获（各自最多 telemetry.BodyCaptureLimit() 字节，随 requestLogBodyMaxKb 配置变化）。
	reqBody   []byte
	reqTrunc  bool
	respBody  []byte
	respTrunc bool

	// protocol / pendingID：WrapHandler 注入协议名；ReadJSONBody 登记在途记录后记下 ID，
	// 请求结束时 RecordRequest 用同一 ID 原地完结（pending → ok/error/…）。
	protocol  string
	pendingID string
}

// UsageInfo 是遥测 usage。
type UsageInfo struct {
	InputTokens  int
	OutputTokens int
	CachedTokens int
}

// Ctx 把 res state 与 ResponseWriter 绑在一起。
type Ctx struct {
	W     http.ResponseWriter
	R     *http.Request
	State *ResState
}

// NewCtx 创建 handler 上下文。
func NewCtx(w http.ResponseWriter, r *http.Request) *Ctx {
	st := &ResState{startedAt: time.Now().UnixMilli()}
	r = r.WithContext(r.Context())
	return &Ctx{W: w, R: r, State: st}
}

// captureRequest 记录原始请求体（截断到当前配置的正文捕获上限）。
func (st *ResState) captureRequest(b []byte) {
	st.bytesIn = len(b)
	limit := telemetry.BodyCaptureLimit()
	if len(b) > limit {
		st.reqBody = b[:limit]
		st.reqTrunc = true
		return
	}
	st.reqBody = b
}

// captureResponse 追加响应字节到遥测缓冲（达到上限后丢弃后续内容并标记截断）。
func (st *ResState) captureResponse(b []byte) {
	if len(b) == 0 || st.respTrunc {
		return
	}
	remain := telemetry.BodyCaptureLimit() - len(st.respBody)
	if remain <= 0 {
		st.respTrunc = true
		return
	}
	if len(b) <= remain {
		st.respBody = append(st.respBody, b...)
		return
	}
	st.respBody = append(st.respBody, b[:remain]...)
	st.respTrunc = true
}

// Write 写响应体并记录遥测（首字节时间、字节数、状态）。
func (c *Ctx) Write(b []byte) {
	st := c.State
	if st.firstByteAt == 0 {
		st.firstByteAt = time.Now().UnixMilli()
	}
	st.bytesOut += len(b)
	st.captureResponse(b)
	_, _ = c.W.Write(b)
}

// WriteString 写字符串。
func (c *Ctx) WriteString(s string) { c.Write([]byte(s)) }

// WriteHeader 写状态码（延迟发头由 handler 控制）。
func (c *Ctx) WriteHeader(status int, headers map[string]string) {
	if c.State.headersSent {
		return
	}
	for k, v := range headers {
		c.W.Header().Set(k, v)
	}
	c.State.headersSent = true
	c.State.status = status
	c.W.WriteHeader(status)
}

// SendJSON 写 JSON（带 retry_after → Retry-After 头）。
func (c *Ctx) SendJSON(status int, data any) {
	body, _ := json.Marshal(data)
	if m, ok := data.(map[string]any); ok {
		if ra, ok := m["retry_after"]; ok {
			c.W.Header().Set("Retry-After", fmt.Sprint(ra))
		}
	}
	if !c.State.headersSent {
		c.W.Header().Set("Content-Type", "application/json")
		c.State.headersSent = true
		c.State.status = status
		c.W.WriteHeader(status)
	}
	c.State.bytesOut += len(body)
	c.State.captureResponse(body)
	_, _ = c.W.Write(body)
}

// HeadersSent 是否已发头。
func (c *Ctx) HeadersSent() bool { return c.State.headersSent }

// SSEHeaders 是 SSE 响应头。
func SSEHeaders() map[string]string {
	return map[string]string{
		"Content-Type":      "text/event-stream",
		"Cache-Control":     "no-cache",
		"Connection":        "keep-alive",
		"X-Accel-Buffering": "no",
	}
}

// WriteSSEHeaders 写 SSE 头（延迟）。
func (c *Ctx) WriteSSEHeaders() {
	if !c.State.headersSent {
		c.WriteHeader(200, SSEHeaders())
	}
}

// WrapHandler 对应 wrapHandler：计时、字节/首字计数、finish/close 时落一条遥测记录。
// 请求体解析完（ReadJSONBody 拿到 model/stream）后立即登记一条「进行中」记录（outcome=pending）并广播 SSE，
// 请求结束时用同一 ID 完结（outcome 变为 ok / error / …），这样在途请求在列表 / 总览 / 数据流里都能看到。
func WrapHandler(protocol string, fn func(c *Ctx)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		c := NewCtx(w, r)
		c.State.protocol = protocol
		// 客户端断连检测：监听 context 取消
		done := r.Context().Done()
		_ = done
		aborted := false
		go func() {
			<-r.Context().Done()
			aborted = true
		}()
		fn(c)
		st := c.State
		outcome := st.Outcome
		errorType := st.ErrorType
		status := st.status
		if status == 0 {
			status = 200
		}
		if aborted && !st.headersSent {
			if outcome == "" {
				outcome = "aborted"
			}
		}
		if outcome == "" {
			if status >= 400 {
				if status == 429 {
					outcome = "rate_limited"
				} else if status >= 500 {
					outcome = "upstream_error"
				} else {
					outcome = "error"
				}
				if errorType == "" {
					errorType = fmt.Sprint(status)
				}
			} else {
				outcome = "ok"
			}
		}
		model := ""
		stream := false
		if st.ParsedBody != nil {
			if m, ok := st.ParsedBody["model"].(string); ok {
				model = m
			}
			if s, ok := st.ParsedBody["stream"].(bool); ok {
				stream = s
			}
		}
		var ttft *float64
		if st.firstByteAt > 0 {
			v := float64(st.firstByteAt - st.startedAt)
			ttft = &v
		}
		// 密钥明文：优先记录客户端携带的凭据；上游实际使用的账号密钥不同时（如 sk-ccp 访问密钥）另存一份。
		effKey := httpx.GetAPIKeyOrConfig(r)
		clientKey := proxykeys.TokenFromRequest(r)
		keyID := ""
		if id := AccessKeyID(r); id != "" {
			keyID = id
		} else if effKey != "" {
			keyID = util.KeyIDOf(effKey)
		}
		shownKey := clientKey
		if shownKey == "" {
			shownKey = effKey
		}
		upstreamKey := ""
		if effKey != "" && effKey != shownKey {
			upstreamKey = effKey
		}
		proxykeys.AddTokens(r, st.Usage.InputTokens, st.Usage.OutputTokens)
		telemetry.RecordRequest(telemetry.Incoming{
			ID:       st.pendingID,
			Protocol: protocol, Model: model, Stream: stream, Status: status, Outcome: outcome,
			ErrorType: errorType, LatencyMs: float64(time.Now().UnixMilli() - st.startedAt), TTFTMs: ttft,
			InputTokens: st.Usage.InputTokens, OutputTokens: st.Usage.OutputTokens, CachedTokens: st.Usage.CachedTokens,
			Retries: st.Retries, KeyID: keyID, BytesIn: st.bytesIn, BytesOut: st.bytesOut,
			APIKey: shownKey, UpstreamKey: upstreamKey,
			RequestBody: string(st.reqBody), RequestBodyTruncated: st.reqTrunc,
			ResponseBody: string(st.respBody), ResponseBodyTruncated: st.respTrunc,
		})
	}
}

// beginPending 在请求体解析完成后登记在途记录（若尚未登记）。返回后 st.pendingID 非空。
func (c *Ctx) beginPending() {
	st := c.State
	if st.pendingID != "" || st.protocol == "" {
		return
	}
	model := ""
	stream := false
	if st.ParsedBody != nil {
		if m, ok := st.ParsedBody["model"].(string); ok {
			model = m
		}
		if s, ok := st.ParsedBody["stream"].(bool); ok {
			stream = s
		}
	}
	if model == "" {
		// 与各 handler 的默认模型保持一致（仅用于在途展示，完结时会用真实值覆盖）。
		switch st.protocol {
		case "messages":
			model = "claude-sonnet-4-6"
		default:
			model = "deepseek/deepseek-v4-flash"
		}
	}
	effKey := httpx.GetAPIKeyOrConfig(c.R)
	clientKey := proxykeys.TokenFromRequest(c.R)
	keyID := ""
	if id := AccessKeyID(c.R); id != "" {
		keyID = id
	} else if effKey != "" {
		keyID = util.KeyIDOf(effKey)
	}
	shownKey := clientKey
	if shownKey == "" {
		shownKey = effKey
	}
	upstreamKey := ""
	if effKey != "" && effKey != shownKey {
		upstreamKey = effKey
	}
	st.pendingID = telemetry.BeginRequest(st.protocol, model, stream, shownKey, upstreamKey, keyID, string(st.reqBody))
}

// ReadJSONBody 读 JSON 体并记录 ParsedBody 与原始请求体（遥测用）。
// 解析成功后立即登记在途记录（outcome=pending），让请求在途时即可在列表 / 总览 / 数据流中看到。
func (c *Ctx) ReadJSONBody() (map[string]any, *httpx.BodyError) {
	v, raw, berr := httpx.ReadBodyRaw(c.R)
	c.State.captureRequest(raw)
	if berr != nil {
		if berr.BodyBytes > 0 && c.State.bytesIn == 0 {
			c.State.bytesIn = int(berr.BodyBytes)
		}
		return nil, berr
	}
	m, ok := v.(map[string]any)
	if !ok {
		m = map[string]any{}
	}
	c.State.ParsedBody = m
	c.beginPending()
	return m, nil
}

// BodyErrorJSON 写 413/400 错误。
func (c *Ctx) BodyErrorJSON(berr *httpx.BodyError) {
	if berr.StatusCode == 413 {
		c.SendJSON(413, map[string]any{"error": map[string]any{"message": berr.Message, "type": "invalid_request_error"}})
		return
	}
	c.SendJSON(400, map[string]any{"error": map[string]any{"message": "Invalid JSON body", "type": "invalid_request_error"}})
}

// Log 便捷日志。
func Log(level, msg string, data map[string]any) { logging.Log(level, msg, data) }

// SplitLines 把 buffer 按 '\n' 切成行，返回剩余 buffer。
func SplitLines(buf string) ([]string, string) {
	if !strings.Contains(buf, "\n") {
		return nil, buf
	}
	lines := strings.Split(buf, "\n")
	rest := lines[len(lines)-1]
	return lines[:len(lines)-1], rest
}

// NowMs 毫秒时间戳。
func NowMs() int64 { return time.Now().UnixMilli() }
