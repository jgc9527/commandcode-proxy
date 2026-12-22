// account.go：Command Code 账号绑定（浏览器授权登录 + 粘贴 API 密钥）与账号详情。
//
// 账号绑定是控制台内的功能（侧边栏「账号」页），不参与控制台登录：
// 控制台登录只认管理令牌（/admin/api/session），这些接口除回调外都要求已登录控制台。
//
// 浏览器流程见 login.go：本机 127.0.0.1 临时回环服务接收 Studio 回传（JSON/表单/GET），
// 校验 state → whoami 校验密钥 → 写入 config.json 的 apiKey；「账号」页轮询 /admin/api/account/status。
//
// 手动流程：POST /admin/api/account/token {apiKey} —— 先用 GET {apiBase}/v1/whoami 校验密钥，再保存。
// 账号详情：GET /admin/api/account/details —— 聚合 whoami / billing / usage（见 internal/account）。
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
	"net/http"
	"os"
	"regexp"
	"strings"
	"sync"
	"time"

	"ccp-console/internal/account"
	"ccp-console/internal/config"
	"ccp-console/internal/httpx"
	"ccp-console/internal/logging"
	"ccp-console/internal/upstream"
)

const (
	accountWhoamiTO     = 8 * time.Second
	accountRetryMs      = 60 * 1000
	accountMaxFailures  = 10
	accountFailureWinMs = 60 * 1000
)

var accountKeyRe = regexp.MustCompile("^user_[A-Za-z0-9_-]+$")

// AccountProfile 是当前已登录的 Command Code 账号信息（不含密钥明文）。
type AccountProfile struct {
	UserID          string `json:"userId"`
	UserName        string `json:"userName"`
	KeyName         string `json:"keyName"`
	KeyMask         string `json:"keyMask"`
	AuthenticatedAt string `json:"authenticatedAt"`
	Source          string `json:"source"` // browser | manual | config
}

type accountFailure struct {
	count   int
	resetAt int64
}

var (
	accountMu         sync.Mutex
	accountProfile    *AccountProfile
	accountProfileKey string // profile 对应的 API 密钥（用于判断 config 是否被外部改动）
	accountRefreshMu  sync.Mutex
	accountRefreshAt  int64
	accountRefreshing bool
	accountAttemptsMu sync.Mutex
	accountAttempts   = map[string]accountFailure{}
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

// whoamiFetch 调 GET {apiBase}/v1/whoami（与官方 CLI 一致）。
// status=0 表示传输层失败；out 仅在 2xx 且正文可解析为 JSON 时非空。
func whoamiFetch(apiKey string) (status int, out *whoamiResponse, err error) {
	cfg := config.Get()
	ctx, cancel := context.WithTimeout(context.Background(), accountWhoamiTO)
	defer cancel()
	headers := map[string]string{
		"Content-Type":           "application/json",
		"Accept":                 "application/json",
		"accept-encoding":        "identity",
		"Authorization":          "Bearer " + apiKey,
		"User-Agent":             "cli",
		"x-command-code-version": upstream.GetCCVersion(),
		"x-cli-environment":      "production",
		"x-cli-surface":          "cli",
	}
	resp, rerr := upstream.UpstreamFetch(ctx, "GET", cfg.APIBase+"/v1/whoami", headers, nil)
	if rerr != nil {
		return 0, nil, rerr
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.Status < 200 || resp.Status >= 300 {
		return resp.Status, nil, nil
	}
	var parsed whoamiResponse
	if jerr := json.Unmarshal(body, &parsed); jerr != nil {
		return resp.Status, nil, jerr
	}
	return resp.Status, &parsed, nil
}

// whoamiLookup 用 API 密钥向 Command Code 查询账号信息（手动绑定用：要求 2xx 且返回可解析的 user）。
func whoamiLookup(apiKey string) (*whoamiUser, error) {
	status, out, err := whoamiFetch(apiKey)
	if status == 0 {
		return nil, err
	}
	if status == 401 || status == 403 {
		return nil, errWhoamiInvalid
	}
	if status < 200 || status >= 300 {
		return nil, fmt.Errorf("whoami HTTP %d", status)
	}
	if err != nil || out == nil || out.User == nil {
		return nil, fmt.Errorf("whoami: missing user")
	}
	return out.User, nil
}

// loginWhoami 用于浏览器登录回调后的密钥校验：与参考实现一致，任何 2xx 都视为有效
// （用户名解析失败不影响绑定，只影响展示）。401/403 → errWhoamiInvalid；其它非 2xx / 传输失败 → error。
func loginWhoami(apiKey string) (*whoamiUser, error) {
	status, out, err := whoamiFetch(apiKey)
	if status == 0 {
		return nil, err
	}
	if status == 401 || status == 403 {
		return nil, errWhoamiInvalid
	}
	if status < 200 || status >= 300 {
		return nil, fmt.Errorf("whoami HTTP %d", status)
	}
	if out != nil && out.User != nil {
		return out.User, nil
	}
	return &whoamiUser{}, nil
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
// 套餐与额度信息只读 internal/account 的缓存，不触发网络请求（overview 每秒都会调用）。
func AccountSummary() map[string]any {
	key := config.Get().APIKey
	if key == "" {
		return map[string]any{"loggedIn": false}
	}
	accountMu.Lock()
	p := accountProfile
	match := p != nil && accountProfileKey == key
	accountMu.Unlock()
	out := map[string]any{}
	if !match {
		triggerAccountRefresh(key)
		out = map[string]any{"loggedIn": true, "keyMask": maskAccountKey(key), "source": "config"}
	} else {
		out = map[string]any{
			"loggedIn": true, "userId": p.UserID, "userName": p.UserName, "keyName": p.KeyName,
			"keyMask": p.KeyMask, "source": p.Source, "authenticatedAt": p.AuthenticatedAt,
		}
	}
	if f, ok := account.Cached(key); ok {
		if f.Account != nil {
			if _, has := out["userName"]; !has {
				out["userName"] = firstNonEmpty(f.Account.UserName, f.Account.Name)
				out["userId"] = f.Account.ID
			}
		}
		if f.Plan != nil {
			out["planName"] = f.Plan.Name
			out["planTier"] = f.Plan.Tier
			out["planStatus"] = f.Plan.Status
		}
		if f.Credits != nil {
			out["credits"] = map[string]any{
				"monthlyCredits": f.Credits.Monthly, "monthlyReported": f.Credits.MonthlyReported,
				"purchasedCredits": f.Credits.Purchased, "freeCredits": f.Credits.Free,
				"monthlyCreditsGranted": f.Credits.MonthlyGranted,
				"fiveHour":              f.Credits.FiveHour, "weekly": f.Credits.Weekly, "all": f.Credits.All,
			}
		}
		if f.Usage != nil {
			out["usage"] = usageSummaryMap(f.Usage)
		}
		if f.TodayUsage != nil {
			out["todayUsage"] = usageSummaryMap(f.TodayUsage)
		}
	}
	return out
}

// usageSummaryMap 把官方 /v1/usage/summary 的用量压缩成结构化的 usage + 总 token 数（供总览页展示）。
func usageSummaryMap(u *account.Usage) map[string]any {
	return map[string]any{
		"totalCount": u.TotalCount, "totalCost": u.TotalCost, "successRate": u.SuccessRate,
		"completedCount": u.CompletedCount, "failedCount": u.FailedCount,
		"totalTokensIn": u.TotalTokensIn, "totalTokensOut": u.TotalTokensOut,
		"totalTokens":  u.TotalTokensIn + u.TotalTokensOut,
		"totalCredits": u.TotalCredits, "periodBasis": u.PeriodBasis, "periodStart": u.PeriodStart,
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

// handleAccountStart POST /admin/api/account/start（需认证）：发起浏览器授权登录，返回 state 与授权地址。
func handleAccountStart(w http.ResponseWriter, r *http.Request) {
	if !SameOrigin(r) {
		httpx.SendJSON(w, 403, map[string]any{"error": "跨站请求被拒绝"})
		return
	}
	payload, status, errMsg := startLoginAttempt()
	if payload == nil {
		httpx.SendJSON(w, status, map[string]any{"error": errMsg})
		return
	}
	httpx.SendJSON(w, 200, payload)
}

// handleAccountDetails GET /admin/api/account/details?refresh=1（需认证）：账号身份 / 套餐 / 额度 / 用量。
func handleAccountDetails(w http.ResponseWriter, r *http.Request) {
	key := config.Get().APIKey
	if key == "" {
		httpx.SendJSON(w, 200, map[string]any{"loggedIn": false})
		return
	}
	force := r.URL.Query().Get("refresh") == "1" || r.URL.Query().Get("refresh") == "true"
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	facts, _ := account.FactsFor(ctx, key, force)
	b, err := json.Marshal(facts)
	if err != nil {
		httpx.SendJSON(w, 500, map[string]any{"error": "账号详情序列化失败"})
		return
	}
	var out map[string]any
	if err := json.Unmarshal(b, &out); err != nil {
		out = map[string]any{}
	}
	out["loggedIn"] = true
	out["binding"] = map[string]any{
		"keyMask": maskAccountKey(key),
	}
	accountMu.Lock()
	p := accountProfile
	match := p != nil && accountProfileKey == key
	accountMu.Unlock()
	if match {
		out["binding"] = map[string]any{
			"keyMask": p.KeyMask, "keyName": p.KeyName, "source": p.Source, "authenticatedAt": p.AuthenticatedAt,
			"userName": p.UserName, "userId": p.UserID,
		}
	} else {
		out["binding"] = map[string]any{"keyMask": maskAccountKey(key), "source": "config"}
	}
	httpx.SendJSON(w, 200, out)
}

// renderAccountPage 渲染浏览器回调页（成功 / 失败）。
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
	w.Header().Set("Connection", "close")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.WriteHeader(status)
	_, _ = io.WriteString(w, page)
}

// HandleAccountCallback 供根路径 /callback 调用（与官方 CLI 相同的回调路径）。
func HandleAccountCallback(w http.ResponseWriter, r *http.Request) { ServeCallback(w, r) }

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
	account.Invalidate()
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
	account.Invalidate()
	logging.Log("info", "Command Code account unlinked", nil)
	httpx.SendJSON(w, 200, map[string]any{"ok": true})
}
