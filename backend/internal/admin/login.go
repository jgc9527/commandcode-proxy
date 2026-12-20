// login.go：Command Code 浏览器授权登录的独立回环回调服务。
//
// 对齐参考实现 @mars-sea/dsh-commandcode-provider@0.21.4 lib/index.js:12429-12950（src/login.ts）与官方 CLI
// command-code@1.100.1 的 createAuthServer：
//  1. 每次登录在 127.0.0.1 上绑定一个临时 HTTP 服务（端口从 5959 起探测 10 个；CC_LOGIN_PORT_START=0 用内核分配）；
//  2. 授权地址 {studio}/studio/auth/cli?callback=http://<host>:<port>/callback&state=<state>；
//  3. Studio 页面把 {apiKey,state,userId,userName,keyName} POST 回该回环地址（JSON fetch 或表单跳转）；
//  4. 回调先回应答（JSON {success:true} / HTML 页），再用 GET {apiBase}/v1/whoami 校验密钥并写入 config.json；
//  5. 120s 总期限、单次消费（消费后再来 410）。
//
// 控制台自身监听器上的 /callback 复用同一个 ServeCallback 作为兼容入口（Docker/反代可设
// CC_LOGIN_CALLBACK_SCOPE=console 让回调地址退回控制台端口）。
package admin

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"ccp-console/internal/account"
	"ccp-console/internal/config"
	"ccp-console/internal/httpx"
	"ccp-console/internal/logging"
)

const (
	loginDefaultPortStart          = 5959
	loginDefaultPortAttempts       = 10
	loginDefaultTimeoutMs          = 120_000
	loginBodyLimit                 = 10_000
	accountLoginAttemptRetentionMs = 10 * 60 * 1000
	loginValidateTimeout           = 8 * time.Second
)

// loginAllowedOrigins 是允许向回环回调 POST 凭据的 Studio 来源（参考实现 LOGIN_ALLOWED_ORIGINS）。
var loginAllowedOrigins = map[string]bool{
	"http://localhost:3000":          true,
	"https://staging.commandcode.ai": true,
	"https://commandcode.ai":         true,
}

type accountLoginAttempt struct {
	state     string
	port      int
	host      string
	createdAt int64
	deadline  int64
	status    string // pending | ok | error | expired
	errCode   string
	errMsg    string
	profile   *AccountProfile
	consumed  bool
	closed    bool

	ln  net.Listener
	srv *http.Server

	mu    sync.Mutex
	timer *time.Timer
}

var (
	accountLoginMu       sync.Mutex
	accountLoginAttempts = map[string]*accountLoginAttempt{}
	accountLoginActive   *accountLoginAttempt
)

func envStr(name, def string) string {
	if v := strings.TrimSpace(os.Getenv(name)); v != "" {
		return v
	}
	return def
}

func envInt(name string, def int) int {
	v := strings.TrimSpace(os.Getenv(name))
	if v == "" {
		return def
	}
	if n, err := strconv.Atoi(v); err == nil {
		return n
	}
	return def
}

func loginTimeoutMs() int {
	n := envInt("CC_LOGIN_TIMEOUT_MS", loginDefaultTimeoutMs)
	if n < 50 {
		n = 50
	}
	return n
}

// bindLoginListener 在 127.0.0.1 上找一个可用端口；start<=0 时交给内核分配。
func bindLoginListener(start, attempts int) (net.Listener, int, error) {
	if start <= 0 {
		ln, err := net.Listen("tcp4", "127.0.0.1:0")
		if err != nil {
			return nil, 0, err
		}
		return ln, ln.Addr().(*net.TCPAddr).Port, nil
	}
	if attempts <= 0 {
		attempts = loginDefaultPortAttempts
	}
	var lastErr error
	for i := 0; i < attempts; i++ {
		port := start + i
		ln, err := net.Listen("tcp4", fmt.Sprintf("127.0.0.1:%d", port))
		if err == nil {
			return ln, port, nil
		}
		lastErr = err
	}
	if lastErr == nil {
		lastErr = errors.New("no available port")
	}
	return nil, 0, lastErr
}

// startLoginAttempt 发起一次登录：取消旧 attempt、绑定回环监听、生成 state 与授权地址。
func startLoginAttempt() (map[string]any, int, string) {
	accountLoginMu.Lock()
	defer accountLoginMu.Unlock()

	now := time.Now().UnixMilli()
	// 清理过期记录
	for k, a := range accountLoginAttempts {
		if now-a.createdAt > accountLoginAttemptRetentionMs {
			a.close()
			delete(accountLoginAttempts, k)
		}
	}
	// 旧的活动 attempt 一律作废（对应官方 CLI 新开登录时关掉旧服务）。
	if accountLoginActive != nil {
		accountLoginActive.mu.Lock()
		if accountLoginActive.status == "pending" {
			accountLoginActive.status = "error"
			accountLoginActive.errCode = "cancelled"
			accountLoginActive.errMsg = "登录已取消。"
		}
		accountLoginActive.mu.Unlock()
		accountLoginActive.close()
		accountLoginActive = nil
	}

	scope := strings.ToLower(envStr("CC_LOGIN_CALLBACK_SCOPE", "loopback"))
	if scope != "console" {
		scope = "loopback"
	}
	host := envStr("CC_LOGIN_CALLBACK_HOST", "127.0.0.1")
	timeoutMs := loginTimeoutMs()

	a := &accountLoginAttempt{status: "pending", createdAt: now, host: host}
	if scope == "console" {
		// 兼容 Docker / 反代部署：回调挂在控制台自身监听器上（/callback 已注册）。
		port := config.Get().Port
		if port <= 0 {
			port = 3050
		}
		a.port = port
	} else {
		ln, port, err := bindLoginListener(envInt("CC_LOGIN_PORT_START", loginDefaultPortStart), envInt("CC_LOGIN_PORT_ATTEMPTS", loginDefaultPortAttempts))
		if err != nil {
			logging.Log("warn", "Command Code login callback bind failed", map[string]any{"error": err.Error()})
			return nil, 503, "无法绑定本地登录回调端口（" + strconv.Itoa(envInt("CC_LOGIN_PORT_START", loginDefaultPortStart)) + " 起 " + strconv.Itoa(envInt("CC_LOGIN_PORT_ATTEMPTS", loginDefaultPortAttempts)) + " 个端口均被占用）。"
		}
		a.ln = ln
		a.port = port
		srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { serveCallbackFor(a, w, r) }), ReadHeaderTimeout: 10 * time.Second}
		a.srv = srv
		go func() { _ = srv.Serve(ln) }()
	}

	a.state = randomAccountState()
	a.deadline = now + int64(timeoutMs)
	a.timer = time.AfterFunc(time.Duration(timeoutMs)*time.Millisecond, func() { expireLoginAttempt(a) })

	accountLoginAttempts[a.state] = a
	accountLoginActive = a

	callback := "http://" + host + ":" + strconv.Itoa(a.port) + "/callback"
	authURL := studioBaseURL() + "/studio/auth/cli?callback=" + url.QueryEscape(callback) + "&state=" + url.QueryEscape(a.state)
	logging.Log("info", "Command Code login started", map[string]any{"port": a.port, "scope": scope, "expiresInMs": timeoutMs})
	return map[string]any{
		"state": a.state, "authUrl": authURL, "expiresInMs": timeoutMs,
		"callbackPort": a.port, "callbackHost": host, "scope": scope,
		"callbackUrl": callback,
	}, 200, ""
}

func accountLoginAttemptByState(state string) *accountLoginAttempt {
	if state == "" {
		return nil
	}
	accountLoginMu.Lock()
	defer accountLoginMu.Unlock()
	return accountLoginAttempts[state]
}

// close 关闭 attempt 的监听器（幂等）。
func (a *accountLoginAttempt) close() {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.closeLocked()
}

func (a *accountLoginAttempt) closeLocked() {
	if a.timer != nil {
		a.timer.Stop()
		a.timer = nil
	}
	if a.closed {
		return
	}
	a.closed = true
	if a.srv != nil {
		srv := a.srv
		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			_ = srv.Shutdown(ctx)
		}()
	}
}

// shutdownSoon 在响应写出后稍等片刻再关闭监听（等内核把响应刷给浏览器）。
func (a *accountLoginAttempt) shutdownSoon() {
	if a.srv == nil {
		return
	}
	go func() {
		time.Sleep(150 * time.Millisecond)
		a.close()
	}()
}

func expireLoginAttempt(a *accountLoginAttempt) {
	a.mu.Lock()
	if a.status == "pending" && !a.consumed {
		a.status = "expired"
		a.errCode = "timeout"
		a.errMsg = "登录超时：未在规定时间内完成浏览器授权。"
		a.closeLocked()
	}
	a.mu.Unlock()
	logging.Log("info", "Command Code login expired", map[string]any{"port": a.port})
}

func cancelLoginAttempt(state string) bool {
	accountLoginMu.Lock()
	a := accountLoginAttempts[state]
	if a == nil {
		a = accountLoginActive
	}
	accountLoginMu.Unlock()
	if a == nil {
		return false
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.status == "pending" {
		a.status = "error"
		a.errCode = "cancelled"
		a.errMsg = "登录已取消。"
		a.closeLocked()
		logging.Log("info", "Command Code login cancelled", map[string]any{"port": a.port})
	}
	return true
}

// handleAccountStatus GET /admin/api/account/status?state=…（需认证）：「账号」页轮询结果。
func handleAccountStatus(w http.ResponseWriter, r *http.Request) {
	state := r.URL.Query().Get("state")
	a := accountLoginAttemptByState(state)
	if a == nil {
		httpx.SendJSON(w, 200, map[string]any{"status": "expired", "errCode": "expired", "error": "登录请求已过期，请重试。"})
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	switch a.status {
	case "ok":
		u := map[string]any{}
		if a.profile != nil {
			u = map[string]any{"userId": a.profile.UserID, "userName": a.profile.UserName, "keyName": a.profile.KeyName, "keyMask": a.profile.KeyMask}
		}
		httpx.SendJSON(w, 200, map[string]any{"status": "ok", "user": u, "expiresAt": a.deadline})
	case "error":
		httpx.SendJSON(w, 200, map[string]any{"status": "error", "errCode": a.errCode, "error": a.errMsg, "expiresAt": a.deadline})
	case "expired":
		httpx.SendJSON(w, 200, map[string]any{"status": "expired", "errCode": "timeout", "error": a.errMsg, "expiresAt": a.deadline})
	default:
		httpx.SendJSON(w, 200, map[string]any{"status": "pending", "expiresAt": a.deadline})
	}
}

// handleAccountCancel POST /admin/api/account/cancel {state}（需认证）：取消当前登录。
func handleAccountCancel(w http.ResponseWriter, r *http.Request) {
	if !SameOrigin(r) {
		httpx.SendJSON(w, 403, map[string]any{"error": "跨站请求被拒绝"})
		return
	}
	body, _ := readJSON(r)
	state, _ := body["state"].(string)
	cancelLoginAttempt(state)
	httpx.SendJSON(w, 200, map[string]any{"ok": true})
}

// ── 回调 HTTP 服务 ───────────────────────────────────────────────

func setCallbackHeaders(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if origin := r.Header.Get("Origin"); origin != "" && loginAllowedOrigins[origin] {
		w.Header().Set("Access-Control-Allow-Origin", origin)
		w.Header().Set("Vary", "Origin")
	}
	w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
	w.Header().Set("Access-Control-Allow-Headers", "Content-Type")
	if r.Method == http.MethodOptions && strings.EqualFold(strings.TrimSpace(r.Header.Get("Access-Control-Request-Private-Network")), "true") {
		w.Header().Set("Access-Control-Allow-Private-Network", "true")
	}
}

func callbackJSON(w http.ResponseWriter, status int, body map[string]any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Connection", "close")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

func callbackFail(w http.ResponseWriter, status int, msg string) {
	callbackJSON(w, status, map[string]any{"success": false, "error": msg})
}

// ServeCallback 是控制台 /callback 的回调入口：按回调携带的 state 找到对应 attempt。
func ServeCallback(w http.ResponseWriter, r *http.Request) { serveCallbackFor(nil, w, r) }

// serveCallbackFor 处理一次回调。bound 非空表示请求来自某次登录独占的回环监听器：
// 该监听器只服务这次 attempt，因此 payload 里的 state 与 attempt 不符一律 403（对齐参考实现）。
func serveCallbackFor(bound *accountLoginAttempt, w http.ResponseWriter, r *http.Request) {
	setCallbackHeaders(w, r)
	if r.Method == http.MethodOptions {
		w.WriteHeader(204)
		return
	}
	path := r.URL.Path
	if path == "/callback/complete" {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			callbackFail(w, 405, "Method not allowed. Use POST.")
			return
		}
		state := r.URL.Query().Get("state")
		a := bound
		if a == nil {
			a = accountLoginAttemptByState(state)
		}
		if a == nil {
			renderAccountPage(w, 404, "登录请求已失效", "请返回控制台「账号」页，重新发起 Command Code 账号授权。", false, "")
			return
		}
		a.mu.Lock()
		ok := a.status == "ok"
		name := ""
		if a.profile != nil {
			name = a.profile.UserName
		}
		a.mu.Unlock()
		if ok {
			msg := "已绑定 Command Code 账号，可以关闭此窗口返回控制台。"
			if name != "" {
				msg = "已绑定 Command Code 账号 " + name + "，可以关闭此窗口返回控制台。"
			}
			renderAccountPage(w, 200, "账号已绑定", msg, true, state)
		} else {
			renderAccountPage(w, 200, "登录未完成", "授权尚未完成或已失效，请返回控制台重试。", false, "")
		}
		return
	}
	if path == "/admin/api/account/callback" {
		path = "/callback"
	}
	if path != "/callback" {
		callbackFail(w, 404, "Not found")
		return
	}
	switch r.Method {
	case http.MethodGet, http.MethodHead:
		q := r.URL.Query()
		processCallback(bound, w, r, q, q.Has("error"), true)
	case http.MethodPost:
		handleCallbackPost(bound, w, r)
	default:
		callbackFail(w, 405, "Method not allowed. Use POST.")
	}
}

func handleCallbackPost(bound *accountLoginAttempt, w http.ResponseWriter, r *http.Request) {
	ct := strings.ToLower(strings.TrimSpace(strings.Split(r.Header.Get("Content-Type"), ";")[0]))
	isForm := false
	switch ct {
	case "application/json":
	case "application/x-www-form-urlencoded":
		isForm = true
	case "":
		// 没有 Content-Type：按 JSON 尝试
	default:
		callbackFail(w, 415, "Unsupported content type")
		return
	}
	if r.ContentLength > loginBodyLimit {
		callbackFail(w, 413, "Payload too large")
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, loginBodyLimit+1))
	if err != nil {
		callbackFail(w, 400, "Invalid request")
		return
	}
	if len(body) > loginBodyLimit {
		callbackFail(w, 413, "Payload too large")
		return
	}
	acceptHTML := strings.Contains(strings.ToLower(r.Header.Get("Accept")), "text/html")
	if isForm {
		q, err := url.ParseQuery(string(body))
		if err != nil {
			callbackFail(w, 400, "Invalid form body")
			return
		}
		processCallback(bound, w, r, q, q.Has("error"), acceptHTML)
		return
	}
	var raw map[string]any
	if err := json.Unmarshal(body, &raw); err != nil || raw == nil {
		callbackFail(w, 400, "Invalid JSON")
		return
	}
	q := url.Values{}
	for k, v := range raw {
		if s, ok := v.(string); ok {
			q.Set(k, s)
		}
	}
	_, hasErr := raw["error"]
	processCallback(bound, w, r, q, hasErr, acceptHTML)
}

type callbackCredentials struct {
	APIKey   string
	State    string
	UserID   string
	UserName string
	KeyName  string
}

func cleanCallbackKey(raw string) string {
	var b strings.Builder
	for _, r := range strings.TrimSpace(raw) {
		if r > 31 && r != 127 {
			b.WriteRune(r)
		}
	}
	return strings.TrimSpace(b.String())
}

// processCallback 校验并消费一次回调。html=true 表示浏览器导航（表单 / GET），返回 HTML 页；
// 否则按 fetch 处理，返回 JSON。
func processCallback(bound *accountLoginAttempt, w http.ResponseWriter, r *http.Request, q url.Values, hasError bool, html bool) {
	state := strings.TrimSpace(q.Get("state"))
	now := time.Now().UnixMilli()
	_ = now
	respondErr := func(status int, jsonMsg, title, msg string) {
		if html {
			renderAccountPage(w, status, title, msg, false, "")
			return
		}
		callbackFail(w, status, jsonMsg)
	}
	if state == "" {
		respondErr(400, "Missing required fields", "登录失败", "回调参数缺失，请返回控制台重新发起登录。")
		return
	}
	a := bound
	if a == nil {
		a = accountLoginAttemptByState(state)
	}
	if a == nil {
		logging.Log("info", "Command Code login callback rejected", map[string]any{"reason": "unknown-state", "contentType": r.Header.Get("Content-Type"), "origin": r.Header.Get("Origin")})
		respondErr(410, "Login attempt expired", "登录请求已失效", "请返回控制台「账号」页，重新发起 Command Code 账号授权。")
		return
	}
	a.mu.Lock()
	consumed := a.consumed
	attemptStatus := a.status
	a.mu.Unlock()
	if consumed || attemptStatus != "pending" {
		logging.Log("info", "Command Code login callback rejected", map[string]any{"reason": "consumed-or-inactive", "status": attemptStatus})
		respondErr(410, "Login attempt expired", "登录请求已失效", "该登录请求已结束或回调已被使用，请返回控制台重新发起登录。")
		return
	}
	if hasError {
		if state != a.state {
			respondErr(403, "Invalid state token", "登录失败", "回调 state 不匹配，请返回控制台重试。")
			return
		}
		code := strings.TrimSpace(q.Get("error"))
		msg := strings.TrimSpace(q.Get("error_description"))
		if msg == "" {
			msg = code
		}
		errCode := "error"
		userMsg := "登录失败，请重试或粘贴密钥。"
		if code == "access_denied" {
			errCode = "denied"
			userMsg = "授权被拒绝，请重试或粘贴密钥。"
		}
		a.mu.Lock()
		a.consumed = true
		a.status = "error"
		a.errCode = errCode
		a.errMsg = userMsg
		a.closeLocked()
		a.mu.Unlock()
		logging.Log("info", "Command Code login denied", map[string]any{"code": code, "detail": msg})
		if html {
			renderAccountPage(w, 200, "登录未完成", userMsg, false, "")
			return
		}
		callbackJSON(w, 200, map[string]any{"success": true})
		return
	}

	apiKey := cleanCallbackKey(q.Get("apiKey"))
	userID := strings.TrimSpace(q.Get("userId"))
	userName := strings.TrimSpace(q.Get("userName"))
	keyName := strings.TrimSpace(q.Get("keyName"))
	// 官方 CLI 的 isCommandAuthCallbackRequest：五个字段都必须是字符串，apiKey 非空。
	_, hasUID := lookupRaw(q, "userId")
	_, hasUName := lookupRaw(q, "userName")
	_, hasKName := lookupRaw(q, "keyName")
	if apiKey == "" || !hasUID || !hasUName || !hasKName {
		respondErr(400, "Missing required fields", "登录失败", "回调参数缺失或 API 密钥格式不正确，请返回控制台重试。")
		return
	}
	if state != a.state {
		logging.Log("info", "Command Code login callback rejected", map[string]any{"reason": "state-mismatch"})
		respondErr(403, "Invalid state token", "登录失败", "回调 state 不匹配，请返回控制台重试。")
		return
	}
	a.mu.Lock()
	if a.consumed {
		a.mu.Unlock()
		respondErr(410, "Login attempt expired", "登录请求已失效", "该回调已被使用，请返回控制台重新发起登录。")
		return
	}
	a.consumed = true
	a.status = "validating"
	a.mu.Unlock()

	creds := callbackCredentials{APIKey: apiKey, State: state, UserID: userID, UserName: userName, KeyName: keyName}
	logging.Log("info", "Command Code login callback accepted", map[string]any{"contentType": r.Header.Get("Content-Type"), "origin": r.Header.Get("Origin"), "port": a.port})
	if html {
		// 浏览器导航：同步校验并直接返回结果页。
		ok, _, _ := completeLogin(a, creds)
		if ok {
			msg := "已绑定 Command Code 账号，可以关闭此窗口返回控制台。"
			if creds.UserName != "" {
				msg = "已绑定 Command Code 账号 " + creds.UserName + "，可以关闭此窗口返回控制台。"
			}
			renderAccountPage(w, 200, "账号已绑定", msg, true, state)
		} else {
			a.mu.Lock()
			code := a.errCode
			a.mu.Unlock()
			title, msg := loginFailurePage(code)
			renderAccountPage(w, 200, title, msg, false, "")
		}
		a.shutdownSoon()
		return
	}
	// fetch（JSON）：先回 200 {success:true}（与官方 CLI / 参考一致），再后台校验落盘。
	callbackJSON(w, 200, map[string]any{"success": true})
	go func() {
		completeLogin(a, creds)
		a.shutdownSoon()
	}()
}

func lookupRaw(q url.Values, key string) (string, bool) {
	if !q.Has(key) {
		return "", false
	}
	return q.Get(key), true
}

func loginFailurePage(code string) (string, string) {
	switch code {
	case "invalid-key":
		return "登录失败", "Command Code 拒绝了该 API 密钥（401），请返回控制台重试。"
	case "network":
		return "登录失败", "无法连接 Command Code 校验密钥，请检查网络后重试。"
	case "unavailable":
		return "登录失败", "保存 API 密钥失败，请检查 config.json 是否可写。"
	default:
		return "登录失败", "登录失败，请返回控制台重试或粘贴 API 密钥。"
	}
}

// completeLogin 校验回调带来的密钥并落盘；返回 ok / errCode / errMsg。
func completeLogin(a *accountLoginAttempt, creds callbackCredentials) (bool, string, string) {
	fail := func(code, msg string) (bool, string, string) {
		a.mu.Lock()
		a.status = "error"
		a.errCode = code
		a.errMsg = msg
		a.closeLocked()
		a.mu.Unlock()
		logging.Log("warn", "Command Code browser login failed", map[string]any{"errCode": code, "keyMask": maskAccountKey(creds.APIKey)})
		return false, code, msg
	}
	user, err := loginWhoami(creds.APIKey)
	if err != nil || user == nil {
		if errors.Is(err, errWhoamiInvalid) {
			return fail("invalid-key", "获取到的密钥未通过校验（401），请重试或粘贴密钥。")
		}
		if err != nil && strings.HasPrefix(err.Error(), "whoami HTTP") {
			return fail("unavailable", "Command Code 校验密钥失败（服务端错误），请稍后重试。")
		}
		return fail("network", "无法连接 Command Code 校验密钥，请检查网络后重试。")
	}
	if err := config.SetAPIKey(creds.APIKey); err != nil {
		return fail("unavailable", "保存 API 密钥失败，请检查 config.json 是否可写。")
	}
	userName := firstNonEmpty(creds.UserName, user.UserName, user.Name, user.Email)
	userID := firstNonEmpty(creds.UserID, user.ID)
	profile := &AccountProfile{
		UserID: userID, UserName: userName, KeyName: creds.KeyName, KeyMask: maskAccountKey(creds.APIKey),
		AuthenticatedAt: time.Now().UTC().Format(time.RFC3339), Source: "browser",
	}
	setAccountProfile(creds.APIKey, profile)
	account.Invalidate()
	a.mu.Lock()
	a.status = "ok"
	a.profile = profile
	a.mu.Unlock()
	logging.Log("info", "Command Code account linked", map[string]any{"userName": userName, "keyMask": profile.KeyMask, "source": "browser"})
	return true, "", ""
}
