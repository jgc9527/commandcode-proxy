// account.go：Command Code 账号绑定（浏览器授权回调 + 粘贴 API 密钥）。
//
// 账号绑定是控制台内的功能（侧边栏「账号」页），不参与控制台登录：
// 控制台登录只认管理令牌（/admin/api/session），这些接口除回调外都要求已登录控制台。
//
// 浏览器流程对齐官方 CLI `cmd login`（command-code@1.100.1）：
//   1. 「账号」页发起 POST /admin/api/account/start，生成一次性 state；
//   2. 弹窗打开 https://commandcode.ai/studio/auth/cli?callback=<本机回环回调>&state=<state>&mode=redirect，
//      用户在 commandcode.ai 授权后，Studio 以表单 POST（或非 redirect 模式下的 JSON POST / GET 重定向）
//      把 apiKey / state / userId / userName / keyName 回传到本服务 /callback（仅接受 localhost 回调）；
//   3. 回调校验 state，把 API 密钥写入 config.json 的 apiKey（与官方 CLI 的 ~/.commandcode/auth.json 对应）；
//      「账号」页轮询 /admin/api/account/status 感知完成后刷新账号状态。
//
// 手动流程：POST /admin/api/account/token {apiKey} —— 先用 GET {apiBase}/v1/whoami 校验密钥，再保存。
// 任何响应、日志都不回显完整 API 密钥。
package admin

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"ccp-console/internal/config"
	"ccp-console/internal/httpx"
	"ccp-console/internal/logging"
	"ccp-console/internal/upstream"
)

const (
	accountStateTTLMs   = 10 * 60 * 1000
	accountMaxPending   = 200
	accountWhoamiTO     = 8 * time.Second
	accountRetryMs      = 60 * 1000
	accountMaxFailures  = 10
	accountFailureWinMs = 60 * 1000
)

var accountKeyRe = regexp.MustCompile(`^user_[A-Za-z0-9_-]+$`)

// AccountProfile 是当前已登录的 Command Code 账号信息（不含密钥明文）。
type AccountProfile struct {
	UserID          string `json:"userId"`
	UserName        string `json:"userName"`
	KeyName         string `json:"keyName"`
	KeyMask         string `json:"keyMask"`
	AuthenticatedAt string `json:"authenticatedAt"`
	Source          string `json:"source"` // browser | manual | config
}

type pendingAccountLogin struct {
	state     string
	createdAt int64
	status    string // pending | ok | error
	errMsg    string
	profile   *AccountProfile
}

type accountFailure struct {
	count   int
	resetAt int64
}

var (
	accountMu          sync.Mutex
	accountPending     = map[string]*pendingAccountLogin{}
	accountProfile     *AccountProfile
	accountProfileKey  string // profile 对应的 API 密钥（用于判断 config 是否被外部改动）
	accountRefreshMu   sync.Mutex
	accountRefreshAt   int64
	accountRefreshing  bool
	accountAttemptsMu  sync.Mutex
	accountAttempts    = map[string]accountFailure{}
)

var errWhoamiInvalid = errors.New("api key rejected by command code")

type whoamiUser struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Email    string `json:"email"`
	UserName string `json:"userName"`
}

type whoamiResponse struct {
	Success bool        `json:"success"`
	User    *whoamiUser `json:"user"`
}

// maskAccountKey 与 keystore 的掩码规则一致：user_abc…23。
func maskAccountKey(key string) string {
	if key == "" {
		return ""
	}
	if len(key) > 10 {
		return key[:8] + "…" + key[len(key)-2:]
	}
	if len(key) > 4 {
		return key[:2] + "…" + key[len(key)-2:]
	}
	return "…"
}

// sanitizeAccountKey 只接受 user_ 开头的密钥，过滤控制字符/空白。
func sanitizeAccountKey(raw string) string {
	s := strings.TrimSpace(raw)
	var b strings.Builder
	for _, r := range s {
		if r > 31 && r != 127 {
			b.WriteRune(r)
		}
	}
	s = strings.TrimSpace(b.String())
	if !accountKeyRe.MatchString(s) {
		return ""
	}
	return s
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func randomAccountState() string {
	b := make([]byte, 32)
	_, _ = rand.Read(b)
	return base64.RawURLEncoding.EncodeToString(b)
}

func pruneAccountPendingLocked(now int64) {
	for k, p := range accountPending {
		if now-p.createdAt > accountStateTTLMs {
			delete(accountPending, k)
		}
	}
	for len(accountPending) > accountMaxPending {
		oldestKey := ""
		var oldest int64 = -1
		for k, p := range accountPending {
			if oldest < 0 || p.createdAt < oldest {
				oldest = p.createdAt
				oldestKey = k
			}
		}
		if oldestKey == "" {
			break
		}
		delete(accountPending, oldestKey)
	}
}

// studioBaseURL 返回 Command Code Studio 的基址（可用 CC_STUDIO_BASE 覆盖，便于测试/私有部署）。
func studioBaseURL() string {
	if v := strings.TrimSpace(os.Getenv("CC_STUDIO_BASE")); v != "" {
		return strings.TrimRight(v, "/")
	}
	api := strings.ToLower(config.Get().APIBase)
	if strings.Contains(api, "staging-api.commandcode.ai") {
		return "https://staging.commandcode.ai"
	}
	return "https://commandcode.ai"
}

// accountCallbackURL 返回给 commandcode.ai 的回调地址。
// Command Code Studio 只接受 localhost 回调（官方 CLI 也是 http://127.0.0.1:<port>/callback），
// 因此无论控制台是通过 LAN IP 还是域名访问，回调地址都固定用回环地址 + 本服务监听端口；
// 路径与官方 CLI 保持一致（/callback），避免 Studio 对回调路径的校验差异。
func accountCallbackURL(r *http.Request) string {
	host := strings.ToLower(strings.TrimSpace(r.Host))
	port := config.Get().Port
	if h, p, err := net.SplitHostPort(host); err == nil {
		if isLoopbackHost(h) {
			// 通过 localhost / 127.0.0.1 / [::1] 访问时沿用请求里的端口（例如反代把 3050 映射成 80），
			// 主机统一写成 127.0.0.1（与官方 CLI 一致，Studio 一定接受）
			if n, err2 := strconv.Atoi(p); err2 == nil && n > 0 {
				port = n
			}
		} else if n, err2 := strconv.Atoi(p); err2 == nil && n > 0 {
			port = n
		}
	}
	if port <= 0 {
		port = 3050
	}
	return fmt.Sprintf("http://127.0.0.1:%d/callback", port)
}

func isLoopbackHost(h string) bool {
	h = strings.Trim(h, "[]")
	return h == "localhost" || h == "127.0.0.1" || h == "::1"
}

// whoamiLookup 用 API 密钥向 Command Code 查询账号信息（GET {apiBase}/v1/whoami，与官方 CLI 一致）。
func whoamiLookup(apiKey string) (*whoamiUser, error) {
	cfg := config.Get()
	ctx, cancel := context.WithTimeout(context.Background(), accountWhoamiTO)
	defer cancel()
	headers := map[string]string{
		"Content-Type":           "application/json",
		"Accept":                 "application/json",
		"Authorization":          "Bearer " + apiKey,
		"User-Agent":             "cli",
		"x-command-code-version": upstream.GetCCVersion(),
		"x-cli-environment":      "production",
		"x-cli-surface":          "cli",
	}
	resp, err := upstream.UpstreamFetch(ctx, "GET", cfg.APIBase+"/v1/whoami", headers, nil)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.Status == 401 || resp.Status == 403 {
		return nil, errWhoamiInvalid
	}
	if resp.Status < 200 || resp.Status >= 300 {
		return nil, fmt.Errorf("whoami HTTP %d", resp.Status)
	}
	var out whoamiResponse
	if err := json.Unmarshal(body, &out); err != nil {
		return nil, err
	}
	if out.User == nil {
		return nil, fmt.Errorf("whoami: missing user")
	}
	return out.User, nil
}

func setAccountProfile(key string, p *AccountProfile) {
	accountMu.Lock()
	accountProfile = p
	accountProfileKey = key
	accountMu.Unlock()
}

// triggerAccountRefresh 当 config.json 里已有 apiKey 但没有账号档案（例如重启后）时，
// 异步调用 whoami 补全用户名；失败后 60s 内不重试，避免拖慢 overview。
func triggerAccountRefresh(key string) {
	accountRefreshMu.Lock()
	if accountRefreshing || time.Now().UnixMilli()-accountRefreshAt < accountRetryMs {
		accountRefreshMu.Unlock()
		return
	}
	accountRefreshing = true
	accountRefreshAt = time.Now().UnixMilli()
	accountRefreshMu.Unlock()
	go func() {
		defer func() {
			accountRefreshMu.Lock()
			accountRefreshing = false
			accountRefreshMu.Unlock()
		}()
		user, err := whoamiLookup(key)
		if err != nil || user == nil {
			return
		}
		accountMu.Lock()
		if config.Get().APIKey == key {
			accountProfile = &AccountProfile{
				UserID: user.ID, UserName: firstNonEmpty(user.UserName, user.Name, user.Email),
				KeyMask: maskAccountKey(key), Source: "config",
			}
			accountProfileKey = key
		}
		accountMu.Unlock()
	}()
}

// AccountSummary 返回当前 Command Code 账号状态（给 overview / /admin/api/account 用，不含密钥）。
func AccountSummary() map[string]any {
	key := config.Get().APIKey
	if key == "" {
		return map[string]any{"loggedIn": false}
	}
	accountMu.Lock()
	p := accountProfile
	match := p != nil && accountProfileKey == key
	accountMu.Unlock()
	if !match {
		triggerAccountRefresh(key)
		return map[string]any{"loggedIn": true, "keyMask": maskAccountKey(key), "source": "config"}
	}
	return map[string]any{
		"loggedIn": true, "userId": p.UserID, "userName": p.UserName, "keyName": p.KeyName,
		"keyMask": p.KeyMask, "source": p.Source, "authenticatedAt": p.AuthenticatedAt,
	}
}

func accountRateLimited(ip string) bool {
	now := time.Now().UnixMilli()
	accountAttemptsMu.Lock()
	defer accountAttemptsMu.Unlock()
	if att, ok := accountAttempts[ip]; ok && att.resetAt > now && att.count >= accountMaxFailures {
		return true
	}
	return false
}

func recordAccountFailure(ip string) {
	now := time.Now().UnixMilli()
	accountAttemptsMu.Lock()
	defer accountAttemptsMu.Unlock()
	cur := accountFailure{resetAt: now + accountFailureWinMs}
	if att, ok := accountAttempts[ip]; ok && att.resetAt > now {
		cur = att
	}
	cur.count++
	accountAttempts[ip] = cur
}

func clearAccountFailures(ip string) {
	accountAttemptsMu.Lock()
	delete(accountAttempts, ip)
	accountAttemptsMu.Unlock()
}

// handleAccountStart POST /admin/api/account/start（需认证）：生成 state 与官方登录地址。
func handleAccountStart(w http.ResponseWriter, r *http.Request) {
	if !SameOrigin(r) {
		httpx.SendJSON(w, 403, map[string]any{"error": "跨站请求被拒绝"})
		return
	}
	now := time.Now().UnixMilli()
	state := randomAccountState()
	callback := accountCallbackURL(r)
	authURL := studioBaseURL() + "/studio/auth/cli?callback=" + url.QueryEscape(callback) + "&state=" + url.QueryEscape(state) + "&mode=redirect"
	accountMu.Lock()
	pruneAccountPendingLocked(now)
	accountPending[state] = &pendingAccountLogin{state: state, createdAt: now, status: "pending"}
	accountMu.Unlock()
	httpx.SendJSON(w, 200, map[string]any{"state": state, "authUrl": authURL, "expiresInMs": accountStateTTLMs})
}

// handleAccountStatus GET /admin/api/account/status?state=…（需认证）：「账号」页轮询结果。
func handleAccountStatus(w http.ResponseWriter, r *http.Request) {
	state := r.URL.Query().Get("state")
	now := time.Now().UnixMilli()
	accountMu.Lock()
	pruneAccountPendingLocked(now)
	p := accountPending[state]
	resp := map[string]any{"status": "expired"}
	if p != nil {
		switch p.status {
		case "ok":
			u := map[string]any{}
			if p.profile != nil {
				u = map[string]any{"userId": p.profile.UserID, "userName": p.profile.UserName, "keyName": p.profile.KeyName, "keyMask": p.profile.KeyMask}
			}
			resp = map[string]any{"status": "ok", "user": u}
		case "error":
			resp = map[string]any{"status": "error", "error": p.errMsg}
		default:
			resp = map[string]any{"status": "pending"}
		}
	}
	accountMu.Unlock()
	httpx.SendJSON(w, 200, resp)
}

func renderAccountPage(w http.ResponseWriter, status int, title, message string, ok bool, state string) {
	icon := "!"
	cls := "err"
	if ok {
		icon = "✓"
		cls = "ok"
	}
	stateJS, _ := json.Marshal(state)
	okJS := "false"
	if ok {
		okJS = "true"
	}
	page := `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>` + html.EscapeString(title) + ` — CCP 控制台</title>
<style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f5f5f5;font-family:-apple-system,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif;color:rgba(0,0,0,.88)}
main{width:min(420px,calc(100vw - 32px));background:#fff;border-radius:10px;padding:32px 28px 28px;box-shadow:0 18px 50px -24px rgba(0,21,41,.28),0 0 0 1px rgba(5,5,5,.06);text-align:center}
.badge{width:44px;height:44px;border-radius:50%;display:flex;align-items:center;justify-content:center;margin:0 auto 14px;font-size:22px;font-weight:600}
.badge.ok{background:rgba(82,196,26,.12);color:#389e0d}.badge.err{background:rgba(255,77,79,.12);color:#cf1322}
h1{margin:0 0 8px;font-size:18px;font-weight:600}p{margin:0 0 18px;font-size:13px;line-height:20px;color:rgba(0,0,0,.65)}
a{display:inline-block;color:#1677ff;font-size:13px;text-decoration:none}a:hover{text-decoration:underline}
.hint{margin-top:14px;font-size:12px;color:rgba(0,0,0,.45)}
</style></head><body><main>
<div class="badge ` + cls + `">` + icon + `</div>
<h1>` + html.EscapeString(title) + `</h1>
<p>` + html.EscapeString(message) + `</p>
<a href="/ui/account">返回控制台</a>
<div class="hint">CCP 控制台</div>
</main>
<script>
(function () {
  var ok = ` + okJS + `;
  var state = ` + string(stateJS) + `;
  if (ok) {
    try {
      if (window.opener && !window.opener.closed) {
        window.opener.postMessage({ type: 'ccp-account-login', state: state }, window.location.origin);
        setTimeout(function () { window.close(); }, 500);
        return;
      }
    } catch (e) {}
    setTimeout(function () { window.location.replace('/ui/account'); }, 900);
  }
})();
</script>
</body></html>`
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.WriteHeader(status)
	_, _ = io.WriteString(w, page)
}

// HandleAccountCallback 供根路径 /callback 调用（与官方 CLI 相同的回调路径）。
func HandleAccountCallback(w http.ResponseWriter, r *http.Request) { handleAccountCallback(w, r) }

// handleAccountCallback 处理 commandcode.ai 的回跳：兼容 GET 查询参数（旧式重定向）、
// POST application/json（Studio 非 redirect 模式 fetch 回调）与
// POST application/x-www-form-urlencoded（Studio mode=redirect 的表单提交，即官方 CLI 当前使用的路径）。
func handleAccountCallback(w http.ResponseWriter, r *http.Request) {
	var q url.Values
	isJSON := false
	switch r.Method {
	case http.MethodGet, http.MethodHead:
		q = r.URL.Query()
	case http.MethodPost:
		ct := strings.ToLower(strings.TrimSpace(strings.Split(r.Header.Get("Content-Type"), ";")[0]))
		switch ct {
		case "application/json":
			isJSON = true
			body, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
			if err != nil {
				httpx.SendJSON(w, 400, map[string]any{"error": "无法读取请求体"})
				return
			}
			var m map[string]any
			if err := json.Unmarshal(body, &m); err != nil {
				httpx.SendJSON(w, 400, map[string]any{"error": "需要 JSON 对象"})
				return
			}
			q = url.Values{}
			for k, v := range m {
				if s, ok := v.(string); ok {
					q.Set(k, s)
				}
			}
		default:
			if err := r.ParseForm(); err != nil {
				httpx.SendJSON(w, 400, map[string]any{"error": "无法解析表单"})
				return
			}
			q = r.PostForm
		}
	default:
		w.Header().Set("Allow", "GET, POST")
		httpx.SendJSON(w, 405, map[string]any{"error": "Method Not Allowed"})
		return
	}
	state := q.Get("state")
	now := time.Now().UnixMilli()
	accountMu.Lock()
	pruneAccountPendingLocked(now)
	p := accountPending[state]
	accountMu.Unlock()
	respond := func(status int, title, message string, ok bool, st string) {
		if isJSON {
			if ok {
				httpx.SendJSON(w, status, map[string]any{"ok": true})
			} else {
				httpx.SendJSON(w, status, map[string]any{"ok": false, "error": message})
			}
			return
		}
		renderAccountPage(w, status, title, message, ok, st)
	}
	if state == "" || p == nil {
		respond(400, "登录请求已失效", "请返回控制台「账号」页，重新发起 Command Code 账号绑定。", false, "")
		return
	}
	if errCode := q.Get("error"); errCode != "" {
		msg := q.Get("error_description")
		if msg == "" {
			msg = errCode
		}
		if errCode == "access_denied" {
			msg = "已取消授权。"
		}
		accountMu.Lock()
		p.status = "error"
		p.errMsg = msg
		accountMu.Unlock()
		respond(200, "登录未完成", msg, false, "")
		return
	}
	apiKey := sanitizeAccountKey(q.Get("apiKey"))
	if apiKey == "" {
		accountMu.Lock()
		p.status = "error"
		p.errMsg = "回调参数缺失，请重新登录。"
		accountMu.Unlock()
		respond(400, "登录失败", "回调参数缺失或 API 密钥格式不正确，请返回控制台重试。", false, "")
		return
	}
	userID := strings.TrimSpace(q.Get("userId"))
	userName := strings.TrimSpace(q.Get("userName"))
	keyName := strings.TrimSpace(q.Get("keyName"))
	if user, err := whoamiLookup(apiKey); err == nil && user != nil {
		if userName == "" {
			userName = firstNonEmpty(user.UserName, user.Name, user.Email)
		}
		if userID == "" {
			userID = user.ID
		}
	} else if errors.Is(err, errWhoamiInvalid) {
		accountMu.Lock()
		p.status = "error"
		p.errMsg = "Command Code 拒绝了该 API 密钥。"
		accountMu.Unlock()
		respond(401, "登录失败", "Command Code 拒绝了该 API 密钥，请返回控制台重试。", false, "")
		return
	}
	if err := config.SetAPIKey(apiKey); err != nil {
		accountMu.Lock()
		p.status = "error"
		p.errMsg = "保存 API 密钥失败。"
		accountMu.Unlock()
		respond(500, "登录失败", "保存 API 密钥失败，请检查 config.json 是否可写。", false, "")
		return
	}
	profile := &AccountProfile{
		UserID: userID, UserName: userName, KeyName: keyName, KeyMask: maskAccountKey(apiKey),
		AuthenticatedAt: time.Now().UTC().Format(time.RFC3339), Source: "browser",
	}
	setAccountProfile(apiKey, profile)
	accountMu.Lock()
	p.status = "ok"
	p.profile = profile
	accountMu.Unlock()
	logging.Log("info", "Command Code account linked", map[string]any{"userName": userName, "keyMask": profile.KeyMask, "source": "browser"})
	who := "Command Code 账号"
	if userName != "" {
		who = "Command Code 账号 " + userName
	}
	respond(200, "账号已绑定", "已绑定 "+who+"，可以关闭此窗口返回控制台。", true, state)
}

// handleAccountToken POST /admin/api/account/token {apiKey}（需认证）：粘贴 API 密钥绑定账号。
func handleAccountToken(w http.ResponseWriter, r *http.Request) {
	if !SameOrigin(r) {
		httpx.SendJSON(w, 403, map[string]any{"error": "跨站请求被拒绝"})
		return
	}
	ip := ClientIP(r)
	if accountRateLimited(ip) {
		httpx.SendJSON(w, 429, map[string]any{"error": "尝试过于频繁，请 1 分钟后再试"})
		return
	}
	body, err := readJSON(r)
	if err != nil {
		httpx.SendJSON(w, 400, map[string]any{"error": "需要 JSON 对象"})
		return
	}
	raw, _ := body["apiKey"].(string)
	if raw == "" {
		raw, _ = body["token"].(string)
	}
	key := sanitizeAccountKey(raw)
	if key == "" {
		httpx.SendJSON(w, 400, map[string]any{"error": "API 密钥格式不正确（应以 user_ 开头）。"})
		return
	}
	user, err := whoamiLookup(key)
	if errors.Is(err, errWhoamiInvalid) {
		recordAccountFailure(ip)
		logging.Log("warn", "Command Code account link failed", map[string]any{"ip": ip, "source": "manual"})
		httpx.SendJSON(w, 401, map[string]any{"error": "API 密钥无效或已失效。"})
		return
	}
	if err != nil || user == nil {
		httpx.SendJSON(w, 502, map[string]any{"error": "无法连接 Command Code 验证密钥，请稍后再试。"})
		return
	}
	clearAccountFailures(ip)
	userName := firstNonEmpty(user.UserName, user.Name, user.Email)
	profile := &AccountProfile{
		UserID: user.ID, UserName: userName, KeyMask: maskAccountKey(key),
		AuthenticatedAt: time.Now().UTC().Format(time.RFC3339), Source: "manual",
	}
	if err := config.SetAPIKey(key); err != nil {
		httpx.SendJSON(w, 500, map[string]any{"error": "保存 API 密钥失败，请检查 config.json 是否可写。"})
		return
	}
	setAccountProfile(key, profile)
	logging.Log("info", "Command Code account linked", map[string]any{"userName": userName, "keyMask": profile.KeyMask, "source": "manual"})
	httpx.SendJSON(w, 200, map[string]any{"ok": true, "user": map[string]any{"userId": profile.UserID, "userName": profile.UserName, "keyMask": profile.KeyMask}})
}

// handleAccountUnlink DELETE /admin/api/account（需认证）：解除已保存的 Command Code 账号密钥。
func handleAccountUnlink(w http.ResponseWriter, r *http.Request) {
	if err := config.SetAPIKey(""); err != nil {
		httpx.SendJSON(w, 500, map[string]any{"error": "清除 API 密钥失败"})
		return
	}
	setAccountProfile("", nil)
	logging.Log("info", "Command Code account unlinked", nil)
	httpx.SendJSON(w, 200, map[string]any{"ok": true})
}
