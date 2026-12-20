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
	bytesOut    int
	firstByteAt int64
	headersSent bool
	startedAt   int64
	mu          sync.Mutex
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

// Write 写响应体并记录遥测（首字节时间、字节数、状态）。
func (c *Ctx) Write(b []byte) {
	st := c.State
	if st.firstByteAt == 0 {
		st.firstByteAt = time.Now().UnixMilli()
	}
	st.bytesOut += len(b)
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
func WrapHandler(protocol string, fn func(c *Ctx)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		c := NewCtx(w, r)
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
		apiKey := httpx.GetAPIKeyOrConfig(r)
		keyID := ""
		if id := AccessKeyID(r); id != "" {
			keyID = id
		} else if apiKey != "" {
			keyID = util.KeyIDOf(apiKey)
		}
		proxykeys.AddTokens(r, st.Usage.InputTokens, st.Usage.OutputTokens)
		telemetry.RecordRequest(telemetry.Incoming{
			Protocol: protocol, Model: model, Stream: stream, Status: status, Outcome: outcome,
			ErrorType: errorType, LatencyMs: float64(time.Now().UnixMilli() - st.startedAt), TTFTMs: ttft,
			InputTokens: st.Usage.InputTokens, OutputTokens: st.Usage.OutputTokens, CachedTokens: st.Usage.CachedTokens,
			Retries: st.Retries, KeyID: keyID, BytesOut: st.bytesOut,
		})
	}
}

// ReadJSONBody 读 JSON 体并记录 ParsedBody。
func (c *Ctx) ReadJSONBody() (map[string]any, *httpx.BodyError) {
	v, berr := httpx.ReadBody(c.R)
	if berr != nil {
		return nil, berr
	}
	m, ok := v.(map[string]any)
	if !ok {
		return map[string]any{}, nil
	}
	c.State.ParsedBody = m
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
