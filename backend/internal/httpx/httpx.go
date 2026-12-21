// Package httpx 对应 http.mjs：请求体读取（带上限+排空）、下游背压、空闲看门狗、JSON 响应、API key 提取。
package httpx

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"ccp-console/internal/config"
	"ccp-console/internal/logging"
)

// BodyError 是 readBody 的错误；StatusCode 为 413 表示超限。
type BodyError struct {
	StatusCode int
	Message    string
	BodyBytes  int64
}

func (e *BodyError) Error() string { return e.Message }

const drainLimit = 32 * 1024 * 1024

// ReadBody 读取 JSON 请求体：超过 MAX_BODY_SIZE 返回 413 BodyError，并继续排空连接以保持 keep-alive 可复用。
func ReadBody(r *http.Request) (any, *BodyError) {
	v, _, berr := ReadBodyRaw(r)
	return v, berr
}

// ReadBodyRaw 与 ReadBody 相同，但同时返回原始请求体字节（用于遥测记录）。
// JSON 解析失败时仍返回已读取的原始字节；413 超限时不返回内容。
func ReadBodyRaw(r *http.Request) (any, []byte, *BodyError) {
	cfg := config.Get()
	maxSize := cfg.MaxBodySize
	declared := int64(-1)
	if cl := r.Header.Get("Content-Length"); cl != "" {
		if n, err := strconv.ParseInt(cl, 10, 64); err == nil && n > 0 {
			declared = n
		}
	}
	// 先按声明大小快速拒绝，但仍要把 body 排空（有界），避免客户端拿不到 413。
	reject := func(bytes int64, known bool) *BodyError {
		mb := int((maxSize + 512*1024) / (1024 * 1024))
		if mb < 1 {
			mb = 1
		}
		note := ""
		if known {
			note = fmt.Sprintf(" (body is %.1fMB)", float64(bytes)/1048576)
		} else {
			note = fmt.Sprintf(" (body is %.1fMB+)", float64(bytes)/1048576)
		}
		logging.Log("warn", "Request body rejected (too large)", map[string]any{
			"path": r.URL.RequestURI(), "limitMB": mb, "bodyMB": float64(int64(float64(bytes)/1048576*10)) / 10, "exact": known,
		})
		return &BodyError{StatusCode: 413, Message: fmt.Sprintf("Request body exceeds %dMB limit%s", mb, note), BodyBytes: bytes}
	}
	if declared > maxSize {
		// 排空（有界）后返回 413
		_, _ = io.CopyN(io.Discard, r.Body, drainLimit)
		return nil, nil, reject(declared, true)
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxSize+1))
	if err != nil {
		return nil, nil, &BodyError{StatusCode: 400, Message: "Invalid JSON body"}
	}
	if int64(len(body)) > maxSize {
		_, _ = io.CopyN(io.Discard, r.Body, drainLimit)
		bytes := int64(len(body))
		if declared > 0 {
			bytes = declared
		}
		return nil, nil, reject(bytes, declared > 0)
	}
	var v any
	if err := json.Unmarshal(body, &v); err != nil {
		return nil, body, &BodyError{StatusCode: 400, Message: "Invalid JSON body"}
	}
	return v, body, nil
}

// WaitDrain 等待下游可写（Go 的 ResponseWriter 是同步写，这里保留语义：若客户端卡住，Write 会阻塞；无额外动作）。
func WaitDrain(w http.ResponseWriter) {
	_ = w
}

// ErrIdleTimeout 是空闲看门狗超时。
var ErrIdleTimeout = errors.New("STREAM_IDLE_TIMEOUT")

// IdleWatchdog 对应 createIdleWatchdog：每次 Arm 重置计时；超时通过 channel 通知。
type IdleWatchdog struct {
	mu       sync.Mutex
	timer    *time.Timer
	timeout  time.Duration
	expired  chan struct{}
	closed   bool
}

// NewIdleWatchdog 创建看门狗。
func NewIdleWatchdog(timeoutMs int) *IdleWatchdog {
	w := &IdleWatchdog{timeout: time.Duration(timeoutMs) * time.Millisecond, expired: make(chan struct{})}
	w.timer = time.AfterFunc(w.timeout, func() {
		w.mu.Lock()
		if !w.closed {
			close(w.expired)
		}
		w.mu.Unlock()
	})
	return w
}

// Arm 重置窗口并返回超时 channel。
func (w *IdleWatchdog) Arm() <-chan struct{} {
	w.mu.Lock()
	if !w.closed {
		w.timer.Reset(w.timeout)
	}
	w.mu.Unlock()
	return w.expired
}

// Dispose 停止计时器。
func (w *IdleWatchdog) Dispose() {
	w.mu.Lock()
	w.closed = true
	w.timer.Stop()
	w.mu.Unlock()
}

// SendJSON 写 JSON 响应；body 含 retry_after 时附带 Retry-After 头。
func SendJSON(w http.ResponseWriter, status int, data any) {
	body, _ := json.Marshal(data)
	if m, ok := data.(map[string]any); ok {
		if ra, ok := m["retry_after"]; ok {
			w.Header().Set("Retry-After", fmt.Sprint(ra))
		}
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(body)
}

var keyRe = regexp.MustCompile(`user_[a-zA-Z0-9_-]+`)

// GetAPIKey 从 Authorization: Bearer 或 x-api-key 提取 user_ 开头的 key。
func GetAPIKey(h http.Header) string {
	auth := h.Get("Authorization")
	if strings.HasPrefix(auth, "Bearer ") {
		if m := keyRe.FindString(auth[7:]); m != "" {
			return m
		}
	}
	xk := h.Get("x-api-key")
	if xk != "" {
		if m := keyRe.FindString(xk); m != "" {
			return m
		}
	}
	return ""
}

// GetAPIKeyOrConfigHeader 优先取请求头里的 key；没有时回退到 config.json 的 apiKey
// （通过控制台「账号」页绑定 Command Code 账号或手动粘贴密钥保存的那把）。
func GetAPIKeyOrConfigHeader(h http.Header) string {
	if k := GetAPIKey(h); k != "" {
		return k
	}
	if k := config.Get().APIKey; k != "" {
		if m := keyRe.FindString(k); m != "" {
			return m
		}
	}
	return ""
}

// ── 请求上下文里的上游密钥 ─────────────────────────────────────
//
// 代理访问密钥（sk-ccp-…）鉴权通过后，上游真正使用的 Command Code 密钥由鉴权层解析并
// 放进请求上下文，handler 通过 GetAPIKeyOrConfig(r) 取用。

type ccKeyCtxKey struct{}

// WithCCKey 把上游 Command Code 密钥放进请求上下文。
func WithCCKey(r *http.Request, key string) *http.Request {
	return r.WithContext(context.WithValue(r.Context(), ccKeyCtxKey{}, key))
}

// CCKeyFrom 取出请求上下文里的上游 Command Code 密钥（未设置时为空）。
func CCKeyFrom(r *http.Request) string {
	if v := r.Context().Value(ccKeyCtxKey{}); v != nil {
		if s, ok := v.(string); ok {
			return s
		}
	}
	return ""
}

// GetAPIKeyOrConfig 解析本次请求最终使用的上游密钥：鉴权层解析结果优先，其次请求头，最后 config.apiKey。
func GetAPIKeyOrConfig(r *http.Request) string {
	if k := CCKeyFrom(r); k != "" {
		return k
	}
	return GetAPIKeyOrConfigHeader(r.Header)
}

// HeaderMap 把 http.Header 转为小写 key 的 map（对齐 Node 的 req.headers）。
func HeaderMap(h http.Header) map[string]string {
	out := map[string]string{}
	for k, v := range h {
		if len(v) > 0 {
			out[strings.ToLower(k)] = v[0]
		}
	}
	return out
}
