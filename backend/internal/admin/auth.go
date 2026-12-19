// Package admin 对应 admin/{auth,routes,static}.mjs：管理面鉴权、API、静态托管。
package admin

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"ccp-console/internal/config"
)

const cookieName = "ccp_session"
const sessionTTLMs = 24 * 60 * 60 * 1000

type session struct {
	expiresAt int64
}
type loginAttempt struct {
	count   int
	resetAt int64
}

var (
	mu             sync.Mutex
	sessions       = map[string]session{}
	loginAttempts  = map[string]loginAttempt{}
)

func sha256Bytes(s string) []byte {
	sum := sha256.Sum256([]byte(s))
	return sum[:]
}

// TokenMatches 常量时间比较。
func TokenMatches(a, b string) bool {
	if a == "" || b == "" {
		return false
	}
	return subtle.ConstantTimeCompare(sha256Bytes(a), sha256Bytes(b)) == 1
}

// ParseCookies 解析 Cookie 头。
func ParseCookies(r *http.Request) map[string]string {
	out := map[string]string{}
	raw := r.Header.Get("Cookie")
	if raw == "" {
		return out
	}
	for _, part := range strings.Split(raw, ";") {
		i := strings.Index(part, "=")
		if i == -1 {
			continue
		}
		k := strings.TrimSpace(part[:i])
		v := strings.TrimSpace(part[i+1:])
		if k != "" {
			if dv, err := url.QueryUnescape(v); err == nil {
				out[k] = dv
			} else {
				out[k] = v
			}
		}
	}
	return out
}

// ClientIP 提取客户端 IP。
func ClientIP(r *http.Request) string {
	if fwd := r.Header.Get("X-Forwarded-For"); fwd != "" {
		return strings.TrimSpace(strings.Split(fwd, ",")[0])
	}
	host := r.RemoteAddr
	if i := strings.LastIndex(host, ":"); i >= 0 {
		host = host[:i]
	}
	return host
}

// Login 尝试登录：限速 + 校验。成功返回 sid。
func Login(token, ip string) (ok bool, sid string, status int, errMsg string) {
	now := time.Now().UnixMilli()
	mu.Lock()
	defer mu.Unlock()
	if att, exists := loginAttempts[ip]; exists && att.resetAt > now && att.count >= 10 {
		return false, "", 429, "尝试过于频繁，请 1 分钟后再试"
	}
	if !TokenMatches(token, config.Get().AdminToken) {
		cur := loginAttempt{count: 0, resetAt: now + 60_000}
		if att, exists := loginAttempts[ip]; exists && att.resetAt > now {
			cur = att
		}
		cur.count++
		loginAttempts[ip] = cur
		return false, "", 401, "令牌不正确。"
	}
	delete(loginAttempts, ip)
	sid = createSessionLocked(now)
	return true, sid, 200, ""
}

// createSessionLocked 在已持有 mu 时创建会话。
func createSessionLocked(now int64) string {
	b := make([]byte, 24)
	_, _ = rand.Read(b)
	sid := hex.EncodeToString(b)
	for k, s := range sessions {
		if s.expiresAt <= now {
			delete(sessions, k)
		}
	}
	sessions[sid] = session{expiresAt: now + sessionTTLMs}
	return sid
}

// Logout 注销当前会话。
func Logout(r *http.Request) {
	sid := ParseCookies(r)[cookieName]
	if sid != "" {
		mu.Lock()
		delete(sessions, sid)
		mu.Unlock()
	}
}

// SessionCookie 构造 Set-Cookie 值。
func SessionCookie(sid string) string {
	return cookieName + "=" + sid + "; HttpOnly; SameSite=Strict; Path=/; Max-Age=" + itoa(int(sessionTTLMs/1000))
}

// ClearCookie 构造清除 Cookie。
func ClearCookie() string {
	return cookieName + "=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0"
}

// IsAuthed 请求是否已认证（Cookie 会话 或 Bearer adminToken）。
func IsAuthed(r *http.Request) bool {
	now := time.Now().UnixMilli()
	sid := ParseCookies(r)[cookieName]
	if sid != "" {
		mu.Lock()
		s, exists := sessions[sid]
		if exists && s.expiresAt > now {
			mu.Unlock()
			return true
		}
		if exists {
			delete(sessions, sid)
		}
		mu.Unlock()
	}
	auth := r.Header.Get("Authorization")
	if strings.HasPrefix(auth, "Bearer ") && TokenMatches(strings.TrimSpace(auth[7:]), config.Get().AdminToken) {
		return true
	}
	return false
}

// SameOrigin 同源校验：改了 Origin 的跨站写请求一律拒绝。
// 若请求带 X-Forwarded-Host（反向代理改写了 Host），Origin 的主机与之匹配也算同源。
func SameOrigin(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	if origin == "" {
		return true
	}
	u, err := url.Parse(origin)
	if err != nil {
		return false
	}
	if u.Host == r.Host {
		return true
	}
	if fh := strings.TrimSpace(strings.Split(r.Header.Get("X-Forwarded-Host"), ",")[0]); fh != "" && strings.EqualFold(u.Host, fh) {
		return true
	}
	return false
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	var buf [20]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}
