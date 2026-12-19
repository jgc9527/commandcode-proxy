// Package keystore 对应 keystore.mjs：每 Key 状态（fingerprint + 初始化节流）+ 初始化预请求。
package keystore

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"math"
	"sync"
	"time"

	"ccp-console/internal/config"
	"ccp-console/internal/fingerprint"
	"ccp-console/internal/logging"
	"ccp-console/internal/upstream"
)

const KeyStateIdleMs = 24 * 60 * 60 * 1000
const initRefreshMs = 8 * 60 * 60 * 1000
const initJitterMs = 2 * 60 * 60 * 1000

// KeyState 是每 Key 的状态。
type KeyState struct {
	Fingerprint fingerprint.Fingerprint
	NextInitAt  int64
	LastSeen    int64
}

var (
	mu      sync.Mutex
	store   = map[string]*KeyState{}
)

func init() {
	go func() {
		for {
			time.Sleep(time.Hour)
			mu.Lock()
			now := time.Now().UnixMilli()
			evicted := 0
			for k, st := range store {
				if now-st.LastSeen > KeyStateIdleMs {
					delete(store, k)
					evicted++
				}
			}
			remaining := len(store)
			mu.Unlock()
			if evicted > 0 {
				logging.Log("info", "Key state evicted (idle)", map[string]any{"evicted": evicted, "remaining": remaining})
			}
		}
	}()
}

// GetOrCreateKeyState 取或创建 key 状态（指纹按 apiKey 确定性派生）。
func GetOrCreateKeyState(apiKey string) *KeyState {
	mu.Lock()
	defer mu.Unlock()
	st, ok := store[apiKey]
	if !ok {
		fp := fingerprint.GenerateFingerprint(apiKey)
		st = &KeyState{Fingerprint: fp, NextInitAt: 0, LastSeen: 0}
		store[apiKey] = st
		prefix := apiKey
		if len(prefix) > 8 {
			prefix = prefix[:8]
		}
		tm := fp.Thumbmark
		if len(tm) > 12 {
			tm = tm[:12]
		}
		logging.Log("info", "Fingerprint derived for key", map[string]any{"keyPrefix": prefix, "thumbmark": tm})
	}
	st.LastSeen = time.Now().UnixMilli()
	return st
}

// EnsureInitialized 首次（或 8h+抖动 后）并行发送 fingerprint/record 与 lifecycle-events 预请求。
func EnsureInitialized(ctx context.Context, apiKey string) {
	st := GetOrCreateKeyState(apiKey)
	now := time.Now().UnixMilli()
	mu.Lock()
	nextInit := st.NextInitAt
	fp := st.Fingerprint
	mu.Unlock()
	if now < nextInit {
		return
	}
	cfg := config.Get()
	headers := map[string]string{
		"Content-Type":            "application/json",
		"User-Agent":              "cli",
		"x-cli-environment":       "production",
		"x-cli-surface":           "cli",
		"Authorization":           "Bearer " + apiKey,
		"x-command-code-version":  upstream.GetCCVersion(),
	}
	if cfg.ZDR {
		headers["x-cmd-zdr"] = "1"
	}
	fpBody, _ := json.Marshal(fp)
	sess := make([]byte, 8)
	_, _ = rand.Read(sess)
	lcBody, _ := json.Marshal(map[string]any{
		"eventType": "cli_session_exists",
		"metadata": map[string]any{
			"sessionId":  "sess_" + hex.EncodeToString(sess),
			"cliVersion": upstream.GetCCVersion(),
			"mode":       orDefault(cfg.CliSessionMode, "interactive"),
			"os":         fp.Components.Platform + "-" + fp.Components.Arch,
		},
	})
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		resp, err := upstream.UpstreamFetch(ctx, "POST", cfg.APIBase+"/v1/fingerprint/record", headers, fpBody)
		if err != nil {
			if ctx.Err() == nil {
				logging.Log("warn", "Fingerprint record error", map[string]any{"error": err.Error()})
			}
			return
		}
		_ = resp.Body.Close()
		if resp.Status < 200 || resp.Status >= 300 {
			logging.Log("warn", "Fingerprint record failed", map[string]any{"status": resp.Status})
		} else {
			logging.Log("info", "Fingerprint recorded")
		}
	}()
	go func() {
		defer wg.Done()
		resp, err := upstream.UpstreamFetch(ctx, "POST", cfg.APIBase+"/v1/lifecycle-events", headers, lcBody)
		if err != nil {
			if ctx.Err() == nil {
				logging.Log("warn", "Lifecycle event error", map[string]any{"error": err.Error()})
			}
			return
		}
		_ = resp.Body.Close()
		if resp.Status < 200 || resp.Status >= 300 {
			logging.Log("warn", "Lifecycle event failed", map[string]any{"status": resp.Status})
		} else {
			logging.Log("info", "Lifecycle event sent")
		}
	}()
	wg.Wait()
	if ctx.Err() != nil {
		return
	}
	jitter := int64(math.Floor(randFloat() * float64(initJitterMs)))
	mu.Lock()
	st.NextInitAt = time.Now().UnixMilli() + int64(initRefreshMs) + jitter
	mu.Unlock()
	logging.Log("info", "Fingerprint/lifecycle next refresh", map[string]any{"nextIn": itoa(float64(initRefreshMs+jitter) / 3600000)})
}

// KeyInfo 是管理面用的掩码列表项。
type KeyInfo struct {
	KeyMask        string         `json:"keyMask"`
	KeyHash        string         `json:"keyHash"`
	Thumbmark      string         `json:"thumbmark"`
	ThumbmarkFull  string         `json:"thumbmarkFull"`
	Components     fingerprint.Components `json:"components"`
	Initialized    bool           `json:"initialized"`
	NextInitAt     any            `json:"nextInitAt"`
	LastSeen       any            `json:"lastSeen"`
	NextInitInMs   any            `json:"nextInitInMs"`
	lastSeenSort   int64
}

// List 返回掩码后的 keyState 列表（按最近活动倒序）。
func List() []KeyInfo {
	mu.Lock()
	defer mu.Unlock()
	now := time.Now().UnixMilli()
	out := make([]KeyInfo, 0, len(store))
	for key, st := range store {
		mask := key
		if len(key) > 10 {
			mask = key[:8] + "…" + key[len(key)-2:]
		}
		sum := sha256.Sum256([]byte(key))
		kh := hex.EncodeToString(sum[:])[:12]
		tm := st.Fingerprint.Thumbmark
		tmShort := tm
		if len(tmShort) > 12 {
			tmShort = tmShort[:12]
		}
		info := KeyInfo{
			KeyMask: mask, KeyHash: kh, Thumbmark: tmShort, ThumbmarkFull: tm,
			Components: st.Fingerprint.Components, Initialized: st.NextInitAt > 0,
			lastSeenSort: st.LastSeen,
		}
		if st.NextInitAt > 0 {
			info.NextInitAt = st.NextInitAt
			diff := st.NextInitAt - now
			if diff < 0 {
				diff = 0
			}
			info.NextInitInMs = diff
		}
		if st.LastSeen > 0 {
			info.LastSeen = st.LastSeen
		}
		out = append(out, info)
	}
	// sort by lastSeen desc
	for i := 1; i < len(out); i++ {
		for j := i; j > 0 && out[j].lastSeenSort > out[j-1].lastSeenSort; j-- {
			out[j], out[j-1] = out[j-1], out[j]
		}
	}
	return out
}

// Reset 按 keyHash 清除一条 key 状态。
func Reset(keyHash string) (string, bool) {
	mu.Lock()
	defer mu.Unlock()
	for key := range store {
		sum := sha256.Sum256([]byte(key))
		if hex.EncodeToString(sum[:])[:12] == keyHash {
			delete(store, key)
			prefix := key
			if len(prefix) > 8 {
				prefix = prefix[:8]
			}
			return prefix + "…", true
		}
	}
	return "", false
}

// Clear 清空全部 key 状态（指纹盐/项目目录变更时）。
func Clear() {
	mu.Lock()
	store = map[string]*KeyState{}
	mu.Unlock()
}

// Count 返回 key 状态数量。
func Count() int {
	mu.Lock()
	defer mu.Unlock()
	return len(store)
}

func orDefault(s, d string) string {
	if s == "" {
		return d
	}
	return s
}

// randFloat 用 crypto/rand 产生 [0,1) 的浮点（替代 Math.random）。
func randFloat() float64 {
	var b [8]byte
	_, _ = rand.Read(b[:])
	var n uint64
	for _, x := range b {
		n = (n << 8) | uint64(x)
	}
	return float64(n>>11) / float64(1<<53)
}

func itoa(f float64) string {
	// 与 JS 的 `${x}h` 对齐：整数时无小数
	if f == math.Trunc(f) {
		return jsonInt(int64(f)) + "h"
	}
	return jsonFloat(f) + "h"
}
