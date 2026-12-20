// Package proxykeys：控制台自签发的代理访问密钥（sk-ccp-…）。
//
// 与 Command Code 账号密钥（user_…）不同，代理访问密钥用于「客户端 → 本代理」的鉴权：
//   - 服务端只保存 SHA-256 哈希与掩码，完整密钥仅在创建/轮换时返回一次；
//   - 支持逐密钥的用量配额（请求数 / token 数，按 total|daily|monthly 周期）、RPM 限流、
//     模型白名单（支持 * 通配），并记录最近使用 IP 与 IP 历史；
//   - 数据持久化在 <CCP_ROOT>/access-keys.json（原子写 + .bak，计数写入去抖 2s）。
package proxykeys

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"ccp-console/internal/logging"
)

const (
	// KeyPrefix 是代理访问密钥的固定前缀。
	KeyPrefix = "sk-ccp-"
	// maxIPs 是每个密钥保留的 IP 历史条数。
	maxIPs = 20
	// flushInterval 是计数落盘的最小间隔。
	flushInterval = 1500 * time.Millisecond
	// maxModels 是模型白名单条数上限。
	maxModels = 200
)

// Limits 是一个密钥的用量限制（0 = 不限）。
type Limits struct {
	// Period 是配额周期：total（默认）| daily | monthly。
	Period      string `json:"period"`
	MaxRequests int64  `json:"maxRequests"`
	MaxTokens   int64  `json:"maxTokens"`
	RPM         int    `json:"rpm"`
}

// Usage 是当前周期内的累计用量。
type Usage struct {
	// Window 是计量窗口：total=""，daily="2026-12-20"，monthly="2026-12"。
	Window    string `json:"window"`
	Requests  int64  `json:"requests"`
	TokensIn  int64  `json:"tokensIn"`
	TokensOut int64  `json:"tokensOut"`
}

// Tokens 返回输入 + 输出 token 总数。
func (u Usage) Tokens() int64 { return u.TokensIn + u.TokensOut }

// IPUse 是一条客户端 IP 使用记录。
type IPUse struct {
	IP    string `json:"ip"`
	Count int64  `json:"count"`
	First int64  `json:"first"`
	Last  int64  `json:"last"`
}

// Key 是一个代理访问密钥（含哈希，不对外序列化）。
type Key struct {
	ID         string   `json:"id"`
	Name       string   `json:"name"`
	Hash       string   `json:"hash"`
	Mask       string   `json:"mask"`
	CreatedAt  int64    `json:"createdAt"`
	RevokedAt  int64    `json:"revokedAt,omitempty"`
	Limits     Limits   `json:"limits"`
	Models     []string `json:"models,omitempty"`
	Usage      Usage    `json:"usage"`
	LastUsedAt int64    `json:"lastUsedAt,omitempty"`
	LastIP     string   `json:"lastIP,omitempty"`
	IPs        []IPUse  `json:"ips,omitempty"`
}

// View 是密钥的对外视图（不含哈希与完整密钥）。
type View struct {
	ID         string   `json:"id"`
	Name       string   `json:"name"`
	Mask       string   `json:"mask"`
	CreatedAt  int64    `json:"createdAt"`
	RevokedAt  int64    `json:"revokedAt,omitempty"`
	Limits     Limits   `json:"limits"`
	Models     []string `json:"models,omitempty"`
	Usage      Usage    `json:"usage"`
	Tokens     int64    `json:"tokens"`
	LastUsedAt int64    `json:"lastUsedAt,omitempty"`
	LastIP     string   `json:"lastIP,omitempty"`
	IPs        []IPUse  `json:"ips,omitempty"`
}

func (k *Key) view() View {
	ips := make([]IPUse, len(k.IPs))
	copy(ips, k.IPs)
	models := make([]string, len(k.Models))
	copy(models, k.Models)
	return View{
		ID: k.ID, Name: k.Name, Mask: k.Mask, CreatedAt: k.CreatedAt, RevokedAt: k.RevokedAt,
		Limits: k.Limits, Models: models, Usage: k.Usage, Tokens: k.Usage.Tokens(),
		LastUsedAt: k.LastUsedAt, LastIP: k.LastIP, IPs: ips,
	}
}

// Access 是挂在请求上下文里的访问密钥快照（只读）。
type Access struct {
	ID     string
	Models []string
}

// Allows 报告该密钥是否允许使用 model（空白名单 = 全部；支持前缀 * 通配；大小写不敏感）。
func (a *Access) Allows(model string) bool {
	if a == nil || len(a.Models) == 0 || model == "" {
		return true
	}
	m := strings.ToLower(model)
	for _, pattern := range a.Models {
		p := strings.ToLower(strings.TrimSpace(pattern))
		if p == "" {
			continue
		}
		if p == "*" || p == m {
			return true
		}
		if strings.HasSuffix(p, "*") && strings.HasPrefix(m, strings.TrimSuffix(p, "*")) {
			return true
		}
	}
	return false
}

// ── 请求上下文 ───────────────────────────────────────────────────

type ctxKey struct{}

// WithAccess 把访问密钥快照放进请求上下文。
func WithAccess(r *http.Request, a *Access) *http.Request {
	return r.WithContext(context.WithValue(r.Context(), ctxKey{}, a))
}

// FromRequest 取出请求上下文里的访问密钥（未使用访问密钥时为 nil）。
func FromRequest(r *http.Request) *Access {
	v := r.Context().Value(ctxKey{})
	if v == nil {
		return nil
	}
	a, _ := v.(*Access)
	return a
}

// ModelAllowed 报告请求所携带的访问密钥是否允许使用该模型（无访问密钥时恒 true）。
func ModelAllowed(r *http.Request, model string) bool {
	return FromRequest(r).Allows(model)
}

// ── 鉴权结果 ─────────────────────────────────────────────────────

// AuthError 是鉴权/限流失败的描述。
type AuthError struct {
	Status     int
	Type       string
	Code       string
	Message    string
	RetryAfter int
}

// Result 是一次访问密钥鉴权的结果。
type Result struct {
	// Access 非空表示请求使用了代理访问密钥（需要计量与模型限制）。
	Access *Access
	// CCKey 是最终用于上游 Command Code 的密钥。
	CCKey string
	Error *AuthError
}

// TokenFromRequest 取出请求携带的凭据：Authorization: Bearer <token> 优先，其次 x-api-key。
func TokenFromRequest(r *http.Request) string {
	if v := strings.TrimSpace(r.Header.Get("Authorization")); v != "" {
		if strings.HasPrefix(strings.ToLower(v), "bearer ") {
			return strings.TrimSpace(v[7:])
		}
		return v
	}
	return strings.TrimSpace(r.Header.Get("x-api-key"))
}

// ClientIP 提取客户端 IP：X-Forwarded-For 首个合法地址，否则 RemoteAddr。
func ClientIP(r *http.Request) string {
	if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
		first := strings.TrimSpace(strings.Split(xff, ",")[0])
		if ip := net.ParseIP(first); ip != nil {
			return ip.String()
		}
		if first != "" {
			return first
		}
	}
	host, _, err := net.SplitHostPort(strings.TrimSpace(r.RemoteAddr))
	if err == nil && host != "" {
		return host
	}
	if r.RemoteAddr != "" {
		return r.RemoteAddr
	}
	return ""
}

// Authorize 解析请求凭据并执行访问密钥校验、配额判定与 IP 记录。
// ccKey 是控制台已绑定的 Command Code 账号密钥；require 表示是否强制访问密钥。
func Authorize(r *http.Request, ccKey string, require bool) Result {
	token := TokenFromRequest(r)
	if token == "" {
		if require {
			return Result{Error: &AuthError{Status: 401, Type: "authentication_error", Code: "access_key_required", Message: "该代理要求使用代理访问密钥（sk-ccp-…）。请在 Authorization: Bearer 或 x-api-key 中携带。"}}
		}
		return Result{CCKey: ccKey}
	}
	if strings.HasPrefix(token, KeyPrefix) {
		if ccKey == "" {
			return Result{Error: &AuthError{Status: 503, Type: "configuration_error", Code: "no_account", Message: "控制台尚未绑定 Command Code 账号：请先在控制台「账号」页完成绑定，代理访问密钥才能代表该账号调用上游。"}}
		}
		key, authErr := store.admit(token, ClientIP(r))
		if authErr != nil {
			return Result{Error: authErr}
		}
		return Result{Access: &Access{ID: key.ID, Models: append([]string(nil), key.Models...)}, CCKey: ccKey}
	}
	if strings.HasPrefix(token, "user_") {
		if require {
			return Result{Error: &AuthError{Status: 401, Type: "authentication_error", Code: "access_key_required", Message: "该代理要求使用代理访问密钥（sk-ccp-…），不再接受原始的 Command Code 密钥。"}}
		}
		return Result{CCKey: token}
	}
	return Result{Error: &AuthError{Status: 401, Type: "authentication_error", Code: "invalid_api_key", Message: "无法识别的 API 密钥：请使用控制台签发的 sk-ccp-… 访问密钥，或 Command Code 的 user_… 密钥。"}}
}

// ── 存储 ─────────────────────────────────────────────────────────

type fileData struct {
	Version int    `json:"version"`
	Keys    []*Key `json:"keys"`
}

type storeType struct {
	mu      sync.Mutex
	path    string
	rootDir string
	byID    map[string]*Key
	byHash  map[string]string
	rpm     map[string][]int64
	dirty   bool
}

var store = &storeType{byID: map[string]*Key{}, byHash: map[string]string{}, rpm: map[string][]int64{}}

// Init 载入 <root>/access-keys.json 并启动计数落盘协程。
func Init(root string) {
	store.mu.Lock()
	store.rootDir = root
	store.path = filepath.Join(root, "access-keys.json")
	store.loadLocked()
	store.mu.Unlock()
	go store.flushLoop()
}

func (s *storeType) loadLocked() {
	s.byID = map[string]*Key{}
	s.byHash = map[string]string{}
	b, err := os.ReadFile(s.path)
	if err != nil {
		return
	}
	var data fileData
	if err := json.Unmarshal(b, &data); err != nil {
		logging.Log("warn", "access keys file unreadable, starting empty", map[string]any{"error": err.Error()})
		return
	}
	for _, k := range data.Keys {
		if k == nil || k.ID == "" || k.Hash == "" {
			continue
		}
		if k.Limits.Period == "" {
			k.Limits.Period = "total"
		}
		s.byID[k.ID] = k
		s.byHash[k.Hash] = k.ID
	}
	logging.Log("info", "access keys loaded", map[string]any{"count": len(s.byID)})
}

func (s *storeType) flushLoop() {
	t := time.NewTicker(flushInterval)
	for range t.C {
		s.flushIfDirty()
	}
}

func (s *storeType) flushIfDirty() {
	s.mu.Lock()
	if !s.dirty {
		s.mu.Unlock()
		return
	}
	s.dirty = false
	err := s.persistLocked()
	s.mu.Unlock()
	if err != nil {
		logging.Log("warn", "access keys persist failed", map[string]any{"error": err.Error()})
	}
}

// markDirtyLocked 在计数变化后标记待落盘。
func (s *storeType) markDirtyLocked() { s.dirty = true }

func (s *storeType) persistLocked() error {
	if s.path == "" {
		return nil
	}
	keys := make([]*Key, 0, len(s.byID))
	for _, k := range s.byID {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool {
		if keys[i].CreatedAt == keys[j].CreatedAt {
			return keys[i].ID < keys[j].ID
		}
		return keys[i].CreatedAt < keys[j].CreatedAt
	})
	body, err := json.MarshalIndent(fileData{Version: 1, Keys: keys}, "", "  ")
	if err != nil {
		return err
	}
	body = append(body, byte(10))
	tmp := s.path + ".tmp"
	if err := os.WriteFile(tmp, body, 0600); err != nil {
		return err
	}
	if old, err := os.ReadFile(s.path); err == nil {
		_ = os.WriteFile(s.path+".bak", old, 0600)
	}
	if err := os.Rename(tmp, s.path); err != nil {
		return err
	}
	s.dirty = false
	return nil
}

// ── 密钥生成 ─────────────────────────────────────────────────────

func newFullKey() (string, string, string, error) {
	buf := make([]byte, 24)
	if _, err := rand.Read(buf); err != nil {
		return "", "", "", err
	}
	secret := base64.RawURLEncoding.EncodeToString(buf)
	full := KeyPrefix + secret
	sum := sha256.Sum256([]byte(full))
	hash := hex.EncodeToString(sum[:])
	mask := KeyPrefix + secret[:4] + "…" + secret[len(secret)-4:]
	return full, hash, mask, nil
}

func newID() string {
	buf := make([]byte, 4)
	_, _ = rand.Read(buf)
	return "ak_" + hex.EncodeToString(buf)
}

func normalizeLimits(l Limits) (Limits, error) {
	switch strings.ToLower(strings.TrimSpace(l.Period)) {
	case "", "total":
		l.Period = "total"
	case "daily":
		l.Period = "daily"
	case "monthly":
		l.Period = "monthly"
	default:
		return l, fmt.Errorf("limits.period 只支持 total / daily / monthly")
	}
	if l.MaxRequests < 0 {
		return l, fmt.Errorf("limits.maxRequests 不能为负")
	}
	if l.MaxTokens < 0 {
		return l, fmt.Errorf("limits.maxTokens 不能为负")
	}
	if l.RPM < 0 {
		return l, fmt.Errorf("limits.rpm 不能为负")
	}
	if l.RPM > 100000 {
		return l, fmt.Errorf("limits.rpm 过大")
	}
	return l, nil
}

func normalizeModels(models []string) ([]string, error) {
	out := make([]string, 0, len(models))
	seen := map[string]bool{}
	for _, raw := range models {
		m := strings.TrimSpace(raw)
		if m == "" {
			continue
		}
		if len(m) > 160 {
			return nil, fmt.Errorf("模型 ID 过长：%s", m[:32])
		}
		key := strings.ToLower(m)
		if seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, m)
	}
	if len(out) > maxModels {
		return nil, fmt.Errorf("模型白名单最多 %d 条", maxModels)
	}
	return out, nil
}

// windowFor 返回当前计量窗口标识。
func windowFor(period string, now time.Time) string {
	switch period {
	case "daily":
		return now.Format("2006-01-02")
	case "monthly":
		return now.Format("2006-01")
	default:
		return ""
	}
}

// rolloverLocked 在窗口变化时清零用量。
func (s *storeType) rolloverLocked(k *Key, now time.Time) {
	w := windowFor(k.Limits.Period, now)
	if k.Usage.Window != w {
		k.Usage = Usage{Window: w}
		s.markDirtyLocked()
	}
}

// retryAfterFor 返回配额耗尽后的建议重试秒数。
func retryAfterFor(period string, now time.Time) int {
	switch period {
	case "daily":
		next := time.Date(now.Year(), now.Month(), now.Day()+1, 0, 0, 0, 0, now.Location())
		return clampRetry(int(next.Sub(now).Seconds()))
	case "monthly":
		next := time.Date(now.Year(), now.Month()+1, 1, 0, 0, 0, 0, now.Location())
		return clampRetry(int(next.Sub(now).Seconds()))
	default:
		return 60
	}
}

func clampRetry(sec int) int {
	if sec < 1 {
		return 1
	}
	if sec > 86400 {
		return 86400
	}
	return sec
}

// admit 校验并登记一次访问（配额、RPM、IP、请求计数）。
func (s *storeType) admit(token, ip string) (*Key, *AuthError) {
	sum := sha256.Sum256([]byte(token))
	hash := hex.EncodeToString(sum[:])
	s.mu.Lock()
	id, ok := s.byHash[hash]
	if !ok {
		s.mu.Unlock()
		return nil, &AuthError{Status: 401, Type: "authentication_error", Code: "invalid_api_key", Message: "访问密钥无效或已被删除。"}
	}
	k := s.byID[id]
	if k == nil {
		s.mu.Unlock()
		return nil, &AuthError{Status: 401, Type: "authentication_error", Code: "invalid_api_key", Message: "访问密钥无效或已被删除。"}
	}
	if k.RevokedAt > 0 {
		s.mu.Unlock()
		return nil, &AuthError{Status: 401, Type: "authentication_error", Code: "key_revoked", Message: "访问密钥已被撤销。"}
	}
	now := time.Now()
	s.rolloverLocked(k, now)
	// RPM（滑动 60s）
	if k.Limits.RPM > 0 {
		cutoff := now.UnixMilli() - 60_000
		list := s.rpm[id]
		keep := list[:0]
		for _, ts := range list {
			if ts > cutoff {
				keep = append(keep, ts)
			}
		}
		if len(keep) >= k.Limits.RPM {
			s.rpm[id] = keep
			s.mu.Unlock()
			return nil, &AuthError{Status: 429, Type: "rate_limit_error", Code: "rpm_exceeded", RetryAfter: 60,
				Message: fmt.Sprintf("访问密钥触发每分钟请求上限（%d 次/分钟）。", k.Limits.RPM)}
		}
		keep = append(keep, now.UnixMilli())
		s.rpm[id] = keep
	}
	if k.Limits.MaxRequests > 0 && k.Usage.Requests >= k.Limits.MaxRequests {
		retry := retryAfterFor(k.Limits.Period, now)
		s.mu.Unlock()
		return nil, &AuthError{Status: 429, Type: "rate_limit_error", Code: "quota_exceeded", RetryAfter: retry,
			Message: fmt.Sprintf("访问密钥请求次数已达上限（%d/%d，%s）。", k.Usage.Requests, k.Limits.MaxRequests, periodLabel(k.Limits.Period))}
	}
	if k.Limits.MaxTokens > 0 && k.Usage.Tokens() >= k.Limits.MaxTokens {
		retry := retryAfterFor(k.Limits.Period, now)
		s.mu.Unlock()
		return nil, &AuthError{Status: 429, Type: "rate_limit_error", Code: "quota_exceeded", RetryAfter: retry,
			Message: fmt.Sprintf("访问密钥 token 用量已达上限（%d/%d，%s）。", k.Usage.Tokens(), k.Limits.MaxTokens, periodLabel(k.Limits.Period))}
	}
	k.Usage.Requests++
	k.LastUsedAt = now.UnixMilli()
	s.touchIPLocked(k, ip, now.UnixMilli())
	s.markDirtyLocked()
	models := append([]string(nil), k.Models...)
	s.mu.Unlock()
	return &Key{ID: k.ID, Models: models}, nil
}

func periodLabel(p string) string {
	switch p {
	case "daily":
		return "每日"
	case "monthly":
		return "每月"
	default:
		return "总额"
	}
}

func (s *storeType) touchIPLocked(k *Key, ip string, now int64) {
	if ip == "" {
		return
	}
	k.LastIP = ip
	found := false
	for i := range k.IPs {
		if k.IPs[i].IP == ip {
			k.IPs[i].Count++
			k.IPs[i].Last = now
			found = true
			// 最近使用移到末尾，方便裁剪
			if i != len(k.IPs)-1 {
				item := k.IPs[i]
				k.IPs = append(append(k.IPs[:i], k.IPs[i+1:]...), item)
			}
			break
		}
	}
	if !found {
		k.IPs = append(k.IPs, IPUse{IP: ip, Count: 1, First: now, Last: now})
		if len(k.IPs) > maxIPs {
			k.IPs = k.IPs[len(k.IPs)-maxIPs:]
		}
	}
}

// AddTokens 为请求所携带的访问密钥累加 token 用量。
func AddTokens(r *http.Request, in, out int) {
	a := FromRequest(r)
	if a == nil || (in <= 0 && out <= 0) {
		return
	}
	s := store
	s.mu.Lock()
	defer s.mu.Unlock()
	k := s.byID[a.ID]
	if k == nil {
		return
	}
	s.rolloverLocked(k, time.Now())
	k.Usage.TokensIn += int64(in)
	k.Usage.TokensOut += int64(out)
	s.markDirtyLocked()
}

// ── 管理操作 ─────────────────────────────────────────────────────

// Create 创建一个访问密钥，返回完整密钥（仅此一次）。
func Create(name string, models []string, limits Limits) (string, View, error) {
	nm := strings.TrimSpace(name)
	if len(nm) > 64 {
		return "", View{}, fmt.Errorf("名称最多 64 个字符")
	}
	if nm == "" {
		nm = "未命名密钥"
	}
	lim, err := normalizeLimits(limits)
	if err != nil {
		return "", View{}, err
	}
	ms, err := normalizeModels(models)
	if err != nil {
		return "", View{}, err
	}
	full, hash, mask, err := newFullKey()
	if err != nil {
		return "", View{}, err
	}
	now := time.Now()
	k := &Key{
		ID: newID(), Name: nm, Hash: hash, Mask: mask, CreatedAt: now.UnixMilli(),
		Limits: lim, Models: ms,
		Usage: Usage{Window: windowFor(lim.Period, now)},
	}
	s := store
	s.mu.Lock()
	for s.byID[k.ID] != nil {
		k.ID = newID()
	}
	s.byID[k.ID] = k
	s.byHash[hash] = k.ID
	s.markDirtyLocked()
	if err := s.persistLocked(); err != nil {
		delete(s.byID, k.ID)
		delete(s.byHash, hash)
		s.mu.Unlock()
		return "", View{}, err
	}
	v := k.view()
	s.mu.Unlock()
	logging.Log("info", "access key created", map[string]any{"id": k.ID, "mask": mask})
	return full, v, nil
}

// List 返回全部密钥（按创建时间升序）。
func List() []View {
	s := store
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]View, 0, len(s.byID))
	for _, k := range s.byID {
		out = append(out, k.view())
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].CreatedAt == out[j].CreatedAt {
			return out[i].ID < out[j].ID
		}
		return out[i].CreatedAt < out[j].CreatedAt
	})
	return out
}

// Get 返回单个密钥视图。
func Get(id string) (View, bool) {
	s := store
	s.mu.Lock()
	defer s.mu.Unlock()
	k := s.byID[id]
	if k == nil {
		return View{}, false
	}
	return k.view(), true
}

// Update 更新名称 / 模型白名单 / 限制（nil 表示不变）。
func Update(id string, name *string, models *[]string, limits *Limits) (View, error) {
	s := store
	s.mu.Lock()
	defer s.mu.Unlock()
	k := s.byID[id]
	if k == nil {
		return View{}, fmt.Errorf("密钥不存在")
	}
	if name != nil {
		nm := strings.TrimSpace(*name)
		if len(nm) > 64 {
			return View{}, fmt.Errorf("名称最多 64 个字符")
		}
		if nm == "" {
			nm = "未命名密钥"
		}
		k.Name = nm
	}
	if models != nil {
		ms, err := normalizeModels(*models)
		if err != nil {
			return View{}, err
		}
		k.Models = ms
	}
	if limits != nil {
		lim, err := normalizeLimits(*limits)
		if err != nil {
			return View{}, err
		}
		k.Limits = lim
		k.Usage.Window = windowFor(lim.Period, time.Now())
	}
	s.markDirtyLocked()
	if err := s.persistLocked(); err != nil {
		return View{}, err
	}
	logging.Log("info", "access key updated", map[string]any{"id": id})
	return k.view(), nil
}

// Revoke 撤销密钥（保留记录与统计）。
func Revoke(id string) (View, error) {
	s := store
	s.mu.Lock()
	defer s.mu.Unlock()
	k := s.byID[id]
	if k == nil {
		return View{}, fmt.Errorf("密钥不存在")
	}
	if k.RevokedAt == 0 {
		k.RevokedAt = time.Now().UnixMilli()
		s.markDirtyLocked()
		if err := s.persistLocked(); err != nil {
			return View{}, err
		}
		logging.Log("info", "access key revoked", map[string]any{"id": id})
	}
	return k.view(), nil
}

// Rotate 重新生成密钥（同一 ID 与配置，旧密钥立即失效），返回新完整密钥。
func Rotate(id string) (string, View, error) {
	full, hash, mask, err := newFullKey()
	if err != nil {
		return "", View{}, err
	}
	s := store
	s.mu.Lock()
	defer s.mu.Unlock()
	k := s.byID[id]
	if k == nil {
		return "", View{}, fmt.Errorf("密钥不存在")
	}
	delete(s.byHash, k.Hash)
	k.Hash = hash
	k.Mask = mask
	k.RevokedAt = 0
	s.byHash[hash] = id
	s.markDirtyLocked()
	if err := s.persistLocked(); err != nil {
		return "", View{}, err
	}
	logging.Log("info", "access key rotated", map[string]any{"id": id})
	return full, k.view(), nil
}

// ResetUsage 清除当前周期的计数。
func ResetUsage(id string) (View, error) {
	s := store
	s.mu.Lock()
	defer s.mu.Unlock()
	k := s.byID[id]
	if k == nil {
		return View{}, fmt.Errorf("密钥不存在")
	}
	k.Usage = Usage{Window: windowFor(k.Limits.Period, time.Now())}
	delete(s.rpm, id)
	s.markDirtyLocked()
	if err := s.persistLocked(); err != nil {
		return View{}, err
	}
	return k.view(), nil
}

// Remove 永久删除密钥。
func Remove(id string) error {
	s := store
	s.mu.Lock()
	defer s.mu.Unlock()
	k := s.byID[id]
	if k == nil {
		return fmt.Errorf("密钥不存在")
	}
	delete(s.byID, id)
	delete(s.byHash, k.Hash)
	delete(s.rpm, id)
	s.markDirtyLocked()
	if err := s.persistLocked(); err != nil {
		return err
	}
	logging.Log("info", "access key deleted", map[string]any{"id": id})
	return nil
}

// Summary 返回密钥总数与有效数（供总览）。
func Summary() (total, active int) {
	s := store
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, k := range s.byID {
		total++
		if k.RevokedAt == 0 {
			active++
		}
	}
	return total, active
}
