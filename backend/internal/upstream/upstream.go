// Package upstream 对应 upstream.mjs：CC CLI 版本跟随、HTTP 代理隧道、forwardToCC。
package upstream

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"

	"ccp-console/internal/config"
	"ccp-console/internal/envelope"
	"ccp-console/internal/logging"
	"ccp-console/internal/util"
)

const ccFallbackVersion = "1.96.2"

var ccVersionRe = regexp.MustCompile(`^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$`)

var (
	verMu           sync.RWMutex
	ccVersion       = ccFallbackVersion
	verPrevious     string
	verSource       string
	verLastChecked  int64
	verLastError    string
	verPinned       bool
	refreshInFlight chan struct{}
	verTimer        *time.Timer
	verTimerMu      sync.Mutex
)

// GetCCVersion 返回当前 CLI 版本号。
func GetCCVersion() string {
	verMu.RLock()
	defer verMu.RUnlock()
	return ccVersion
}

// VersionState 是管理面展示用的版本状态。
func VersionState() map[string]any {
	cfg := config.Get()
	verMu.RLock()
	defer verMu.RUnlock()
	var src any = nil
	if verSource != "" {
		src = verSource
	}
	var lastErr any = nil
	if verLastError != "" {
		lastErr = verLastError
	}
	var checked any = nil
	if verLastChecked > 0 {
		checked = verLastChecked
	}
	return map[string]any{
		"version":           ccVersion,
		"previous":          verPrevious,
		"source":            src,
		"lastCheckedAt":     checked,
		"lastError":         lastErr,
		"pinned":            verPinned || cfg.CliVersionPin != "",
		"refreshIntervalMs": cfg.CliVersionRefreshEff,
	}
}

func fetchLatestCCVersion() (string, string, error) {
	cfg := config.Get()
	var lastErr error
	for _, u := range cfg.CliVersionUrls {
		client := &http.Client{Timeout: 10 * time.Second}
		req, err := http.NewRequest("GET", u, nil)
		if err != nil {
			lastErr = err
			continue
		}
		req.Header.Set("Accept", "application/json")
		resp, err := client.Do(req)
		if err != nil {
			lastErr = err
			continue
		}
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		_ = resp.Body.Close()
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			lastErr = fmt.Errorf("HTTP %d", resp.StatusCode)
			continue
		}
		var pkg map[string]any
		if err := json.Unmarshal(body, &pkg); err != nil {
			lastErr = err
			continue
		}
		latest := ""
		if v, ok := pkg["version"].(string); ok {
			latest = strings.TrimSpace(v)
		}
		if !ccVersionRe.MatchString(latest) {
			lastErr = fmt.Errorf("invalid version: %q", pkg["version"])
			continue
		}
		return latest, u, nil
	}
	if lastErr == nil {
		lastErr = fmt.Errorf("no version endpoints configured")
	}
	return "", "", lastErr
}

// RefreshCCVersion 拉取最新版本（单飞）。
func RefreshCCVersion() {
	cfg := config.Get()
	if cfg.CliVersionPin != "" || cfg.CliVersionRefreshEff == 0 {
		return
	}
	verMu.Lock()
	if refreshInFlight != nil {
		ch := refreshInFlight
		verMu.Unlock()
		<-ch
		return
	}
	ch := make(chan struct{})
	refreshInFlight = ch
	verMu.Unlock()

	latest, src, err := fetchLatestCCVersion()
	verMu.Lock()
	prev := ccVersion
	if err == nil {
		ccVersion = latest
		verPrevious = prev
		verSource = src
		verLastChecked = time.Now().UnixMilli()
		verLastError = ""
		verPinned = false
		verMu.Unlock()
		if latest != prev {
			logging.Log("info", "CC CLI version updated from npm", map[string]any{"version": latest, "previous": prev, "source": src})
		} else {
			logging.Log("info", "CC CLI version is current", map[string]any{"version": latest, "source": src})
		}
	} else {
		verLastChecked = time.Now().UnixMilli()
		verLastError = err.Error()
		verMu.Unlock()
		logging.Log("warn", "CC version fetch failed, keeping current", map[string]any{"version": prev, "error": err.Error()})
	}
	verMu.Lock()
	refreshInFlight = nil
	close(ch)
	verMu.Unlock()
}

// ScheduleVersionRefresh 按当前配置重排版本刷新。
func ScheduleVersionRefresh() {
	cfg := config.Get()
	verTimerMu.Lock()
	if verTimer != nil {
		verTimer.Stop()
		verTimer = nil
	}
	verTimerMu.Unlock()
	if cfg.CliVersionPin != "" {
		verMu.Lock()
		ccVersion = cfg.CliVersionPin
		verPinned = true
		verSource = "pinned"
		v := ccVersion
		verMu.Unlock()
		logging.Log("info", "CC CLI version pinned by CC_VERSION", map[string]any{"version": v})
		return
	}
	verMu.Lock()
	verPinned = false
	verMu.Unlock()
	if cfg.CliVersionRefreshEff > 0 {
		go RefreshCCVersion()
		// 持续定时刷新（对齐 Node 的 setInterval）；每次回调重新排下一次，ScheduleVersionRefresh 重排时会换掉 verTimer。
		var tick func()
		tick = func() {
			verTimerMu.Lock()
			cur := verTimer
			verTimerMu.Unlock()
			if cur == nil {
				return
			}
			RefreshCCVersion()
			verTimerMu.Lock()
			if verTimer == cur {
				verTimer = time.AfterFunc(time.Duration(cfg.CliVersionRefreshEff)*time.Millisecond, tick)
			}
			verTimerMu.Unlock()
		}
		verTimerMu.Lock()
		verTimer = time.AfterFunc(time.Duration(cfg.CliVersionRefreshEff)*time.Millisecond, tick)
		verTimerMu.Unlock()
	}
}

// ── 上游 HTTP 代理（issue #18） ──

const proxyConnectTimeout = 15 * time.Second

// RedactProxyURL 代理 URL 可能带 user:pass —— 日志里只允许出现 host:port。
func RedactProxyURL(raw string) string {
	if raw == "" {
		return "(direct)"
	}
	u, err := url.Parse(raw)
	if err != nil {
		return "(invalid upstreamProxy)"
	}
	host := u.Hostname()
	if u.Port() != "" {
		return u.Scheme + "://" + host + ":" + u.Port()
	}
	return u.Scheme + "://" + host
}

type proxyInfo struct {
	host string
	port string
	auth string
}

// ParseProxyURL 解析 upstreamProxy（仅 http://）。
func ParseProxyURL(raw string) (proxyInfo, error) {
	u, err := url.Parse(raw)
	if err != nil {
		return proxyInfo{}, fmt.Errorf("upstreamProxy is not a valid URL (expected http://host:port)")
	}
	if u.Scheme != "http" {
		return proxyInfo{}, fmt.Errorf("upstreamProxy only supports http:// (CONNECT) proxies, got %s://", u.Scheme)
	}
	auth := ""
	if u.User != nil {
		user := u.User.Username()
		pass, _ := u.User.Password()
		auth = "Basic " + base64.StdEncoding.EncodeToString([]byte(user+":"+pass))
	}
	port := u.Port()
	if port == "" {
		port = "80"
	}
	return proxyInfo{host: u.Hostname(), port: port, auth: auth}, nil
}

// ValidateUpstreamProxy 启动即校验：写错的代理地址返回错误。
func ValidateUpstreamProxy() error {
	cfg := config.Get()
	if cfg.UpstreamProxy == "" {
		return nil
	}
	_, err := ParseProxyURL(cfg.UpstreamProxy)
	return err
}

// UpstreamResponse 是上游响应（stream 或已缓冲）。
type UpstreamResponse struct {
	Status int
	Body   io.ReadCloser
	Header http.Header
	// Err 非 nil 表示请求失败（传输层错误）。
	Err error
}

func upstreamClient() *http.Client {
	cfg := config.Get()
	if cfg.UpstreamProxy != "" {
		return proxyTunnelClient(cfg.UpstreamProxy)
	}
	// 默认直连：用无超时的 Transport（空闲由看门狗控制），尊重 context 取消。
	return &http.Client{Transport: &http.Transport{
		Proxy:                 nil,
		DialContext:           (&net.Dialer{Timeout: 30 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
		ForceAttemptHTTP2:     false,
		MaxIdleConns:          100,
		IdleConnTimeout:       90 * time.Second,
		TLSHandshakeTimeout:   15 * time.Second,
		ExpectContinueTimeout: 1 * time.Second,
		DisableCompression:    true,
	}}
}

// proxyTunnelClient 返回经 CONNECT 隧道的 client（TLS 端到端，证书按目标主机名校验）。
func proxyTunnelClient(rawProxy string) *http.Client {
	return &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			p, err := ParseProxyURL(rawProxy)
			if err != nil {
				return nil, err
			}
			// 1) CONNECT 隧道
			d := &net.Dialer{Timeout: proxyConnectTimeout}
			conn, err := d.DialContext(ctx, "tcp", net.JoinHostPort(p.host, p.port))
			if err != nil {
				return nil, err
			}
			req := "CONNECT " + addr + " HTTP/1.1\r\nHost: " + addr + "\r\n"
			if p.auth != "" {
				req += "Proxy-Authorization: " + p.auth + "\r\n"
			}
			req += "\r\n"
			if _, err := conn.Write([]byte(req)); err != nil {
				_ = conn.Close()
				return nil, err
			}
			br := bufio.NewReader(conn)
			resp, err := http.ReadResponse(br, &http.Request{Method: "CONNECT"})
			if err != nil {
				_ = conn.Close()
				return nil, err
			}
			if resp.StatusCode != 200 {
				_ = conn.Close()
				return nil, fmt.Errorf("upstream proxy CONNECT %s failed: HTTP %d", addr, resp.StatusCode)
			}
			// 2) 返回裸隧道 conn；https 目标由 http.Transport 自己完成 TLS（证书按目标主机名校验）。
			return &bufferedConn{Conn: conn, r: br}, nil
		},
		ForceAttemptHTTP2:     false,
		DisableCompression:    true,
		TLSHandshakeTimeout:   15 * time.Second,
		IdleConnTimeout:       90 * time.Second,
		ExpectContinueTimeout: 1 * time.Second,
		TLSClientConfig:       &tls.Config{},
	}}
}

// bufferedConn 让 CONNECT 响应之后 bufio 里可能残留的字节可读。
type bufferedConn struct {
	net.Conn
	r *bufio.Reader
}

func (c *bufferedConn) Read(p []byte) (int, error) { return c.r.Read(p) }

// UpstreamFetch 发起上游请求（配了代理走隧道）。headers 为小写 key 的 map。
func UpstreamFetch(ctx context.Context, method, urlStr string, headers map[string]string, body []byte) (*UpstreamResponse, error) {
	var reader io.Reader
	if body != nil {
		reader = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, urlStr, reader)
	if err != nil {
		return nil, err
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	client := upstreamClient()
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	return &UpstreamResponse{Status: resp.StatusCode, Body: resp.Body, Header: resp.Header}, nil
}

// ForwardToCC 把信封发往 /v1/generate，返回响应。
func ForwardToCC(ctx context.Context, body map[string]any, apiKey string, incomingHeaders map[string]string, promptCacheKey string) (*UpstreamResponse, error) {
	cfg := config.Get()
	urlStr := cfg.APIBase + "/v1/generate"
	traceparent := util.GenerateTraceparent()

	// 缓存修复（实测驱动）：
	// 1) 先解析会话 ID 并归一化为 UUID（官方 CLI 的 x-session-id / threadId 恒为同一个会话 UUID）。
	//    必须在 system 迁移**之前**解析，否则迁移改变了 system 会让回退派生的 session 中途轮换。
	// 2) 再把已确认逐轮变化的小体积 system 块迁到消息末尾，并给断点总数封顶。
	//    三条协议路径与 web_search 多轮重建都经过本函数，放在这里是唯一收敛点。
	convKey := envelope.ConversationKey(apiKey, wireModel(body),
		envelope.ExplicitSessionHeaderKey(incomingHeaders), body)
	sessionID := envelope.GetSessionID(incomingHeaders, apiKey, promptCacheKey, body)
	if cfg.SessionUUIDNormalize {
		sessionID = envelope.NormalizeSessionUUID(sessionID)
	}

	if cfg.DynamicSystemRelocate {
		// 在副本上做迁移：调用方（chat.go 首字节前重试、web_search 多轮重建）会复用原 ccBody，
		// 原地改写会导致重试时重复追加已迁移片段。
		rewritten := envelope.CloneEnvelopeForRewrite(body)
		envelope.RelocateDynamicSystem(rewritten, convKey)
		// 迁移完成后再补稳定前缀断点，保证断点只落在保留下来的稳定 system 上
		envelope.EnsureCacheBreakpoint(rewritten)
		if cfg.CacheBreakpointCap {
			envelope.CapBreakpoints(rewritten)
		}
		body = rewritten
	} else if cfg.CacheBreakpointCap {
		rewritten := envelope.CloneEnvelopeForRewrite(body)
		envelope.CapBreakpoints(rewritten)
		body = rewritten
	}

	// CLI 的 toWireThreadId：只有合法 UUID 才放进信封；信封始终按 CLI 键序输出。
	var payload []byte
	if util.IsWireUUID(sessionID) {
		payload = marshalOrdered(orderedEnvelope(body, sessionID))
	} else {
		payload = marshalOrdered(body)
	}

	headers := map[string]string{
		"Content-Type":           "application/json",
		"User-Agent":             "cli",
		"x-command-code-version": GetCCVersion(),
		"x-cli-environment":      "production",
		"x-cli-surface":          "cli",
		"x-project-slug":         util.SlugifyProjectPath(cfg.DeviceProfile.ProjectDir),
		"x-taste-learning":       "false",
		"x-session-id":           sessionID,
		"Authorization":          "Bearer " + apiKey,
		"traceparent":            traceparent,
	}
	if cfg.ZDR || incomingHeaders["x-cmd-zdr"] == "1" {
		headers["x-cmd-zdr"] = "1"
	}
	return UpstreamFetch(ctx, "POST", urlStr, headers, payload)
}

// wireModel 取信封里的模型名（会话状态键的一部分）。
func wireModel(body map[string]any) string {
	params, _ := body["params"].(map[string]any)
	if params == nil {
		return ""
	}
	m, _ := params["model"].(string)
	return m
}

// orderedEnvelope 按 CLI 键序重建信封（Go map 无序，用自定义 MarshalJSON 保序）。
func orderedEnvelope(body map[string]any, sessionID string) map[string]any {
	out := map[string]any{}
	for _, k := range []string{"config", "memory", "taste", "skills", "permissionMode"} {
		if v, ok := body[k]; ok {
			out[k] = v
		}
	}
	out["threadId"] = sessionID
	for _, k := range []string{"mode", "promptCache", "params"} {
		if v, ok := body[k]; ok {
			out[k] = v
		}
	}
	return out
}

// marshalOrdered 按 CLI 键序序列化信封（顶层键序 + params.tools 元素的 name/description/input_schema 键序）。
func marshalOrdered(body map[string]any) []byte {
	keys := []string{"config", "memory", "taste", "skills", "permissionMode", "threadId", "mode", "promptCache", "params"}
	var buf bytes.Buffer
	buf.WriteByte('{')
	first := true
	for _, k := range keys {
		v, ok := body[k]
		if !ok {
			continue
		}
		if !first {
			buf.WriteByte(',')
		}
		first = false
		kb, _ := json.Marshal(k)
		buf.Write(kb)
		buf.WriteByte(':')
		if k == "params" {
			if pm, ok := v.(map[string]any); ok {
				buf.Write(marshalParamsOrdered(pm))
				continue
			}
		}
		vb, _ := json.Marshal(v)
		buf.Write(vb)
	}
	buf.WriteByte('}')
	return buf.Bytes()
}

// marshalParamsOrdered 序列化 params：tools 数组元素按 name/description/input_schema 键序。
func marshalParamsOrdered(pm map[string]any) []byte {
	var buf bytes.Buffer
	buf.WriteByte('{')
	first := true
	for _, k := range []string{"model", "messages", "system", "max_tokens", "stream", "temperature", "reasoning_effort", "tools", "tool_choice", "parallel_tool_calls"} {
		v, ok := pm[k]
		if !ok {
			continue
		}
		if !first {
			buf.WriteByte(',')
		}
		first = false
		kb, _ := json.Marshal(k)
		buf.Write(kb)
		buf.WriteByte(':')
		if k == "tools" {
			if arr, ok := v.([]any); ok {
				buf.WriteByte('[')
				for i, t := range arr {
					if i > 0 {
						buf.WriteByte(',')
					}
					if tm, ok := t.(map[string]any); ok {
						var tb bytes.Buffer
						tb.WriteByte('{')
						tf := true
						for _, tk := range []string{"name", "description", "input_schema"} {
							tv, tok := tm[tk]
							if !tok {
								continue
							}
							if !tf {
								tb.WriteByte(',')
							}
							tf = false
							tkb, _ := json.Marshal(tk)
							tb.Write(tkb)
							tb.WriteByte(':')
							tvb, _ := json.Marshal(tv)
							tb.Write(tvb)
						}
						tb.WriteByte('}')
						buf.Write(tb.Bytes())
						continue
					}
					tvb, _ := json.Marshal(t)
					buf.Write(tvb)
				}
				buf.WriteByte(']')
				continue
			}
		}
		vb, _ := json.Marshal(v)
		buf.Write(vb)
	}
	buf.WriteByte('}')
	return buf.Bytes()
}
