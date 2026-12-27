package agentkeys

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"ccp-console/internal/logging"
)

const (
	// maxIPs 是每个密钥保留的 IP 历史条数。
	maxIPs = 20
	// flushInterval 是用量计数去抖落盘的最小间隔。
	flushInterval = 1500 * time.Millisecond
)

// nowFn 返回当前时间（测试可替换以验证周期滚动与 RetryAfter）。
var nowFn = time.Now

// agentKey 是一个 Agent 密钥的内部存储结构（含哈希，不对外暴露）。
type agentKey struct {
	ID          string      `json:"id"`
	Name        string      `json:"name"`
	Hash        string      `json:"hash"`
	Mask        string      `json:"mask"`
	CreatedAt   int64       `json:"createdAt"`
	UpdatedAt   int64       `json:"updatedAt"`
	RevokedAt   int64       `json:"revokedAt,omitempty"`
	Permissions Permissions `json:"permissions"`
	Limits      Limits      `json:"limits"`
	Usage       Usage       `json:"usage"`
	LastUsedAt  int64       `json:"lastUsedAt,omitempty"`
	LastIP      string      `json:"lastIP,omitempty"`
	IPs         []IPUse     `json:"ips,omitempty"`
	// rpmTimes 是该密钥近 60 秒的请求时间戳（毫秒），仅内存保存、不持久化。
	rpmTimes []int64
}

// view 生成密钥的对外安全视图（不含哈希与完整密钥）。
func (k *agentKey) view() View {
	ips := make([]IPUse, len(k.IPs))
	copy(ips, k.IPs)
	return View{
		ID:          k.ID,
		Name:        k.Name,
		Mask:        k.Mask,
		CreatedAt:   k.CreatedAt,
		UpdatedAt:   k.UpdatedAt,
		RevokedAt:   k.RevokedAt,
		Permissions: clonePermissions(k.Permissions),
		Limits:      k.Limits,
		Usage:       k.Usage,
		LastUsedAt:  k.LastUsedAt,
		LastIP:      k.LastIP,
		IPs:         ips,
	}
}

// fileData 是 agent-keys.json 的文件结构。
type fileData struct {
	Version int         `json:"version"`
	Keys    []*agentKey `json:"keys"`
}

// storeType 是 Agent 密钥的内存存储与持久化状态。
type storeType struct {
	mu      sync.Mutex
	path    string
	rootDir string
	byID    map[string]*agentKey
	byHash  map[string]string
	dirty   bool
}

// store 是包级单例存储。
var store = &storeType{byID: map[string]*agentKey{}, byHash: map[string]string{}}

// flushOnce 保证去抖落盘协程只启动一次（Init 多次调用时复用）。
var flushOnce sync.Once

// Init 加载/初始化 <root>/agent-keys.json，重置内存状态并启动 1.5s 去抖落盘循环。
func Init(root string) {
	s := store
	s.mu.Lock()
	s.rootDir = root
	s.path = filepath.Join(root, "agent-keys.json")
	s.loadLocked()
	s.mu.Unlock()
	startFlushLoop()
}

// startFlushLoop 启动去抖落盘协程（只启动一次）。
func startFlushLoop() {
	flushOnce.Do(func() {
		go func() {
			t := time.NewTicker(flushInterval)
			defer t.Stop()
			for range t.C {
				store.flushIfDirty()
			}
		}()
	})
}

// loadLocked 从磁盘载入密钥；主文件损坏时尝试 .bak，仍失败则记录 warn 后以空库启动。
func (s *storeType) loadLocked() {
	s.byID = map[string]*agentKey{}
	s.byHash = map[string]string{}
	s.dirty = false
	b, err := os.ReadFile(s.path)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			logging.Log("warn", "agent keys file unreadable, starting empty", map[string]any{"error": err.Error()})
		}
		return
	}
	var data fileData
	if err := json.Unmarshal(b, &data); err != nil {
		logging.Log("warn", "agent keys file corrupted, trying backup", map[string]any{"error": err.Error()})
		bak, bakErr := os.ReadFile(s.path + ".bak")
		if bakErr != nil {
			logging.Log("warn", "agent keys backup unreadable, starting empty", map[string]any{"error": bakErr.Error()})
			return
		}
		if err := json.Unmarshal(bak, &data); err != nil {
			logging.Log("warn", "agent keys backup corrupted, starting empty", map[string]any{"error": err.Error()})
			return
		}
		logging.Log("info", "agent keys recovered from backup", nil)
	}
	for _, k := range data.Keys {
		if k == nil || k.ID == "" || k.Hash == "" {
			continue
		}
		k.rpmTimes = nil
		if k.Limits.Period == "" {
			k.Limits.Period = "total"
		}
		if k.Permissions.Resources == nil {
			k.Permissions.Resources = map[string]ResourcePerm{}
		}
		s.byID[k.ID] = k
		s.byHash[k.Hash] = k.ID
	}
	logging.Log("info", "agent keys loaded", map[string]any{"count": len(s.byID)})
}

// flushIfDirty 在存在未落盘变更时执行一次落盘（由去抖循环调用）。
func (s *storeType) flushIfDirty() {
	s.mu.Lock()
	if !s.dirty {
		s.mu.Unlock()
		return
	}
	err := s.persistLocked()
	s.mu.Unlock()
	if err != nil {
		logging.Log("warn", "agent keys persist failed", map[string]any{"error": err.Error()})
	}
}

// persistLocked 原子写盘：同目录临时文件 → chmod 0600 → 备份 .bak → rename。
func (s *storeType) persistLocked() error {
	if s.path == "" {
		return nil
	}
	keys := make([]*agentKey, 0, len(s.byID))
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
	body = append(body, '\n')
	dir := filepath.Dir(s.path)
	if err := os.MkdirAll(dir, 0755); err != nil {
		return err
	}
	tmp := s.path + ".tmp"
	if err := os.WriteFile(tmp, body, 0600); err != nil {
		return err
	}
	if err := os.Chmod(tmp, 0600); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if old, err := os.ReadFile(s.path); err == nil {
		_ = os.WriteFile(s.path+".bak", old, 0600)
	}
	if err := os.Rename(tmp, s.path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	s.dirty = false
	return nil
}

// newFullKey 生成完整密钥、SHA-256 哈希与安全掩码。
func newFullKey() (full, hash, mask string, err error) {
	buf := make([]byte, 24)
	if _, err := rand.Read(buf); err != nil {
		return "", "", "", err
	}
	secret := base64.RawURLEncoding.EncodeToString(buf)
	full = KeyPrefix + secret
	sum := sha256.Sum256([]byte(full))
	hash = hex.EncodeToString(sum[:])
	mask = MaskToken(full)
	return full, hash, mask, nil
}

// newID 生成 agk_ + 8 位小写 hex 的密钥 ID。
func newID() string {
	buf := make([]byte, 4)
	if _, err := rand.Read(buf); err != nil {
		// 极端情况下随机源失败，仍返回合法格式的 ID（由调用方重试去重兜底）。
		return IDPrefix + "00000000"
	}
	return IDPrefix + hex.EncodeToString(buf)
}

// windowFor 返回指定周期在 now 时刻的计量窗口标识（统一使用 UTC）。
func windowFor(period string, now time.Time) string {
	switch period {
	case "daily":
		return now.UTC().Format("2006-01-02")
	case "monthly":
		return now.UTC().Format("2006-01")
	default:
		return "total"
	}
}

// periodLabel 返回配额周期的中文名称。
func periodLabel(period string) string {
	switch period {
	case "daily":
		return "每日"
	case "monthly":
		return "每月"
	default:
		return "总额"
	}
}

// clampRetry 保证建议重试秒数至少为 1。
func clampRetry(sec int) int {
	if sec < 1 {
		return 1
	}
	return sec
}

// retryAfterFor 返回配额耗尽后距下个窗口的建议重试秒数（UTC）。
func retryAfterFor(period string, now time.Time) int {
	u := now.UTC()
	switch period {
	case "daily":
		next := time.Date(u.Year(), u.Month(), u.Day()+1, 0, 0, 0, 0, time.UTC)
		return clampRetry(int(next.Sub(u).Seconds()))
	case "monthly":
		next := time.Date(u.Year(), u.Month()+1, 1, 0, 0, 0, 0, time.UTC)
		return clampRetry(int(next.Sub(u).Seconds()))
	default:
		return 3600
	}
}

// rolloverLocked 在计量窗口变化时清零用量。
func (s *storeType) rolloverLocked(k *agentKey, now time.Time) {
	w := windowFor(k.Limits.Period, now)
	if k.Usage.Window != w {
		k.Usage = Usage{Window: w}
		s.dirty = true
	}
}

// touchIPLocked 记录一次客户端 IP 使用：更新计数与时间，最近使用移到末尾，最多保留 20 个 IP。
func (s *storeType) touchIPLocked(k *agentKey, ip string, now int64) {
	if ip == "" {
		return
	}
	k.LastIP = ip
	for i := range k.IPs {
		if k.IPs[i].IP == ip {
			k.IPs[i].Count++
			k.IPs[i].Last = now
			if i != len(k.IPs)-1 {
				item := k.IPs[i]
				k.IPs = append(append(k.IPs[:i], k.IPs[i+1:]...), item)
			}
			return
		}
	}
	k.IPs = append(k.IPs, IPUse{IP: ip, Count: 1, First: now, Last: now})
	if len(k.IPs) > maxIPs {
		k.IPs = k.IPs[len(k.IPs)-maxIPs:]
	}
}

// Authorize 校验 Agent 密钥并登记一次访问（配额、RPM、IP、请求计数）。
// 被拒绝的请求不增加请求计数、不写 IP、不追加 RPM 时间戳。
func Authorize(token, ip string) (*Access, *AuthError) {
	if strings.TrimSpace(token) == "" {
		return nil, &AuthError{
			Status:  401,
			Type:    "authentication_error",
			Code:    "missing_api_key",
			Message: "缺少 Agent 密钥：请在 Authorization: Bearer 或 x-api-key 中携带 sk-agt-… 密钥",
		}
	}
	if !strings.HasPrefix(token, KeyPrefix) {
		return nil, &AuthError{
			Status:  401,
			Type:    "authentication_error",
			Code:    "wrong_key_type",
			Message: "密钥类型错误：请使用 Agent 专属密钥（sk-agt-…），不要使用控制台密钥或上游密钥。",
		}
	}
	sum := sha256.Sum256([]byte(token))
	hash := hex.EncodeToString(sum[:])

	s := store
	s.mu.Lock()
	id, ok := s.byHash[hash]
	if !ok {
		s.mu.Unlock()
		return nil, &AuthError{Status: 401, Type: "authentication_error", Code: "invalid_api_key", Message: "Agent 密钥无效或已被删除。"}
	}
	k := s.byID[id]
	if k == nil {
		s.mu.Unlock()
		return nil, &AuthError{Status: 401, Type: "authentication_error", Code: "invalid_api_key", Message: "Agent 密钥无效或已被删除。"}
	}
	if k.RevokedAt > 0 {
		s.mu.Unlock()
		return nil, &AuthError{Status: 401, Type: "authentication_error", Code: "key_revoked", Message: "Agent 密钥已被撤销。"}
	}

	now := nowFn()
	s.rolloverLocked(k, now)

	// 配额判定（按周期累计请求数）。
	if k.Limits.MaxRequests > 0 && k.Usage.Requests >= k.Limits.MaxRequests {
		retry := retryAfterFor(k.Limits.Period, now)
		s.mu.Unlock()
		return nil, &AuthError{
			Status:     429,
			Type:       "rate_limit_error",
			Code:       "quota_exceeded",
			Message:    fmt.Sprintf("Agent 密钥请求次数已达上限（%d/%d，%s）。", k.Usage.Requests, k.Limits.MaxRequests, periodLabel(k.Limits.Period)),
			RetryAfter: retry,
		}
	}

	// RPM 判定（60 秒时间戳滑动窗口，先剔除 60 秒前的记录）。
	nowMs := now.UnixMilli()
	if k.Limits.RPM > 0 {
		cutoff := nowMs - 60_000
		keep := k.rpmTimes[:0]
		for _, ts := range k.rpmTimes {
			if ts > cutoff {
				keep = append(keep, ts)
			}
		}
		k.rpmTimes = keep
		if len(keep) >= k.Limits.RPM {
			oldest := keep[0]
			retry := int(math.Ceil(60 - float64(nowMs-oldest)/1000))
			if retry < 1 {
				retry = 1
			}
			s.mu.Unlock()
			return nil, &AuthError{
				Status:     429,
				Type:       "rate_limit_error",
				Code:       "rpm_exceeded",
				Message:    fmt.Sprintf("Agent 密钥触发每分钟请求上限（%d 次/分钟）。", k.Limits.RPM),
				RetryAfter: retry,
			}
		}
	}

	// 通过：累加请求计数、追加 RPM 时间戳、更新最近使用信息。
	k.Usage.Requests++
	if k.Limits.RPM > 0 {
		k.rpmTimes = append(k.rpmTimes, nowMs)
	}
	k.LastUsedAt = nowMs
	s.touchIPLocked(k, ip, nowMs)
	s.dirty = true

	acc := &Access{
		KeyID:       k.ID,
		Name:        k.Name,
		Mask:        k.Mask,
		Permissions: clonePermissions(k.Permissions),
		Limits:      k.Limits,
	}
	s.mu.Unlock()
	return acc, nil
}

// Create 校验并创建一个 Agent 密钥，返回完整密钥（仅此一次）、安全视图。
func Create(name string, perms Permissions, limits Limits) (full string, view View, err error) {
	nm, err := normalizeName(name)
	if err != nil {
		return "", View{}, err
	}
	np, err := NormalizePermissions(perms)
	if err != nil {
		return "", View{}, err
	}
	nl, err := NormalizeLimits(limits)
	if err != nil {
		return "", View{}, err
	}
	full, hash, mask, err := newFullKey()
	if err != nil {
		return "", View{}, err
	}
	now := nowFn()
	k := &agentKey{
		ID:          newID(),
		Name:        nm,
		Hash:        hash,
		Mask:        mask,
		CreatedAt:   now.UnixMilli(),
		UpdatedAt:   now.UnixMilli(),
		Permissions: np,
		Limits:      nl,
		Usage:       Usage{Window: windowFor(nl.Period, now)},
	}
	s := store
	s.mu.Lock()
	for s.byID[k.ID] != nil {
		k.ID = newID()
	}
	s.byID[k.ID] = k
	s.byHash[hash] = k.ID
	s.dirty = true
	if err := s.persistLocked(); err != nil {
		delete(s.byID, k.ID)
		delete(s.byHash, hash)
		s.mu.Unlock()
		return "", View{}, err
	}
	v := k.view()
	s.mu.Unlock()
	logging.Log("info", "agent key created", map[string]any{"id": k.ID, "mask": mask})
	return full, v, nil
}

// List 返回全部密钥视图，按创建时间倒序（同一时间按 ID 倒序）。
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
			return out[i].ID > out[j].ID
		}
		return out[i].CreatedAt > out[j].CreatedAt
	})
	return out
}

// Get 返回单个密钥视图；不存在时返回 false。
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

// Update 更新名称 / 权限 / 限制（nil 表示保持不变）；已撤销的密钥不可修改。
func Update(id string, name *string, perms *Permissions, limits *Limits) (View, error) {
	s := store
	s.mu.Lock()
	defer s.mu.Unlock()
	k := s.byID[id]
	if k == nil {
		return View{}, ErrNotFound
	}
	if k.RevokedAt > 0 {
		return View{}, &ValidationError{Message: "已撤销的 Agent 密钥不可修改"}
	}
	var newName string
	if name != nil {
		nm, err := normalizeName(*name)
		if err != nil {
			return View{}, err
		}
		newName = nm
	}
	var newPerms Permissions
	if perms != nil {
		np, err := NormalizePermissions(*perms)
		if err != nil {
			return View{}, err
		}
		newPerms = np
	}
	var newLimits Limits
	if limits != nil {
		nl, err := NormalizeLimits(*limits)
		if err != nil {
			return View{}, err
		}
		newLimits = nl
	}
	now := nowFn()
	if name != nil {
		k.Name = newName
	}
	if perms != nil {
		k.Permissions = newPerms
	}
	if limits != nil {
		oldPeriod := k.Limits.Period
		k.Limits = newLimits
		if newLimits.Period != oldPeriod {
			// 周期变化时重置用量窗口与 RPM 滑窗，避免旧周期计数混入新周期。
			k.Usage = Usage{Window: windowFor(newLimits.Period, now)}
			k.rpmTimes = nil
		}
	}
	k.UpdatedAt = now.UnixMilli()
	s.dirty = true
	if err := s.persistLocked(); err != nil {
		return View{}, err
	}
	logging.Log("info", "agent key updated", map[string]any{"id": id})
	return k.view(), nil
}

// Revoke 撤销密钥（幂等，保留记录与统计）；不存在返回 ErrNotFound。
func Revoke(id string) (View, error) {
	s := store
	s.mu.Lock()
	defer s.mu.Unlock()
	k := s.byID[id]
	if k == nil {
		return View{}, ErrNotFound
	}
	if k.RevokedAt > 0 {
		return k.view(), nil
	}
	now := nowFn().UnixMilli()
	k.RevokedAt = now
	k.UpdatedAt = now
	s.dirty = true
	if err := s.persistLocked(); err != nil {
		return View{}, err
	}
	logging.Log("info", "agent key revoked", map[string]any{"id": id})
	return k.view(), nil
}

// Rotate 为未撤销的密钥生成新密钥（同一 ID 与配置，旧密钥立即失效），返回新完整密钥。
func Rotate(id string) (full string, view View, err error) {
	s := store
	s.mu.Lock()
	defer s.mu.Unlock()
	k := s.byID[id]
	if k == nil {
		return "", View{}, ErrNotFound
	}
	if k.RevokedAt > 0 {
		return "", View{}, &ValidationError{Message: "已撤销的 Agent 密钥不可轮换"}
	}
	full, hash, mask, err := newFullKey()
	if err != nil {
		return "", View{}, err
	}
	delete(s.byHash, k.Hash)
	k.Hash = hash
	k.Mask = mask
	k.rpmTimes = nil
	k.UpdatedAt = nowFn().UnixMilli()
	s.byHash[hash] = id
	s.dirty = true
	if err := s.persistLocked(); err != nil {
		return "", View{}, err
	}
	logging.Log("info", "agent key rotated", map[string]any{"id": id})
	return full, k.view(), nil
}

// ResetUsage 清零当前周期的请求计数与 RPM 滑窗，并把窗口设为当前窗口。
func ResetUsage(id string) (View, error) {
	s := store
	s.mu.Lock()
	defer s.mu.Unlock()
	k := s.byID[id]
	if k == nil {
		return View{}, ErrNotFound
	}
	now := nowFn()
	k.Usage = Usage{Window: windowFor(k.Limits.Period, now)}
	k.rpmTimes = nil
	k.UpdatedAt = now.UnixMilli()
	s.dirty = true
	if err := s.persistLocked(); err != nil {
		return View{}, err
	}
	return k.view(), nil
}

// Remove 永久删除密钥；不存在返回 ErrNotFound。
func Remove(id string) error {
	s := store
	s.mu.Lock()
	defer s.mu.Unlock()
	k := s.byID[id]
	if k == nil {
		return ErrNotFound
	}
	delete(s.byID, id)
	delete(s.byHash, k.Hash)
	k.rpmTimes = nil
	s.dirty = true
	if err := s.persistLocked(); err != nil {
		return err
	}
	logging.Log("info", "agent key deleted", map[string]any{"id": id})
	return nil
}

// Summary 返回密钥总数与未撤销数（供总览使用）。
func Summary() (count, active int) {
	s := store
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, k := range s.byID {
		count++
		if k.RevokedAt == 0 {
			active++
		}
	}
	return count, active
}
