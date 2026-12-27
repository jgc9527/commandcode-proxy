// Package config 对应 runtime.mjs：config.json 加载 / 环境变量覆写 / 热重算 / 原子写回。
//
// 约定：
//   - 环境变量永远优先于 config.json（UI 上置灰、PUT 拒绝）。
//   - Get() 返回不可变快照指针；热更新构造新快照并原子替换，读方无需加锁。
//   - 需要重启才能生效的只有 host / port。
package config

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"ccp-console/internal/plan"
)

const AppVersion = "2.6.11"

// DeviceProfile 是指纹 / config.environment / config.workingDir / x-project-slug / lifecycle.os 共用的一份档案。
type DeviceProfile struct {
	Platform    string
	Arch        string
	OSRelease   string
	IsContainer bool
	ProjectDir  string
}

// Config 是生效配置 + 派生值。JSON tag 与 config.json 键一致。
type Config struct {
	Port                   int    `json:"port"`
	Host                   string `json:"host"`
	APIBase                string `json:"apiBase"`
	ProjectSlug            string `json:"projectSlug"`
	APIKey                 string `json:"apiKey"`
	LogFile                string `json:"logFile"`
	LogLevel               string `json:"logLevel"`
	ZDR                    bool   `json:"zdr"`
	UpstreamProxy          string `json:"upstreamProxy"`
	FingerprintSalt        string `json:"fingerprintSalt"`
	DeviceProjectDir       string `json:"deviceProjectDir"`
	CliMode                string `json:"cliMode"`
	CliSessionMode         string `json:"cliSessionMode"`
	EmptySystemPlaceholder bool   `json:"emptySystemPlaceholder"`
	ChatSessionFallback    bool   `json:"chatSessionFallback"`
	// DynamicSystemRelocate：把 params.system 里逐轮变化的尾段剥离并按原位置持久重放（保证上一轮请求是本轮严格前缀）。
	DynamicSystemRelocate bool `json:"dynamicSystemRelocate"`
	// CacheBreakpointCap：wire 请求的缓存断点总数封顶 4（超限时从最旧的消息断点开始移除）。
	CacheBreakpointCap bool `json:"cacheBreakpointCap"`
	// SessionUUIDNormalize：会话键归一化为合法 UUID（官方 CLI 的 x-session-id / threadId 恒为会话 UUID）。
	SessionUUIDNormalize     bool              `json:"sessionUUIDNormalize"`
	WebSearch                bool              `json:"webSearch"`
	UseProviderModels        bool              `json:"useProviderModels"`
	ModelRefreshIntervalMs   int               `json:"modelRefreshIntervalMs"`
	ModelPlanFilter          bool              `json:"modelPlanFilter"`
	ModelPlanOverride        string            `json:"modelPlanOverride"`
	ModelPlanOverrides       map[string]string `json:"modelPlanOverrides"`
	RequireAccessKey         bool              `json:"requireAccessKey"`
	WebSearchTimeoutMs       int               `json:"webSearchTimeoutMs"`
	StreamIdleMs             int               `json:"streamIdleMs"`
	NonstreamIdleMs          int               `json:"nonstreamIdleMs"`
	FirstTokenTimeoutMs      int               `json:"firstTokenTimeoutMs"`
	UpstreamRetryMax         int               `json:"upstreamRetryMax"`
	UpstreamRetryBaseMs      int               `json:"upstreamRetryBaseMs"`
	MaxInflight              int               `json:"maxInflight"`
	ClientDrainTimeoutMs     int               `json:"clientDrainTimeoutMs"`
	MaxBodyMb                int               `json:"maxBodyMb"`
	MaxToolImageMb           float64           `json:"maxToolImageMb"`
	KeepaliveTimeoutMs       int               `json:"keepaliveTimeoutMs"`
	CliVersion               string            `json:"cliVersion"`
	CliVersionRefreshMs      int               `json:"cliVersionRefreshMs"`
	CliVersionUrl            string            `json:"cliVersionUrl"`
	RequestLogMaxCount       int               `json:"requestLogMaxCount"`
	RequestLogMaxMb          int               `json:"requestLogMaxMb"`
	RequestLogBodyMaxKb      int               `json:"requestLogBodyMaxKb"`
	UpdateCheckIntervalHours int               `json:"updateCheckIntervalHours"`
	AutoUpdate               bool              `json:"autoUpdate"`
	UpdateSnoozeMinutes      int               `json:"updateSnoozeMinutes"`
	AdminToken               string            `json:"adminToken"`

	// 派生值（不来自文件）
	MaxBodySize              int64         `json:"-"`
	StreamIdleTimeoutMs      int           `json:"-"`
	NonstreamIdleTimeoutMs   int           `json:"-"`
	FirstTokenTimeoutEff     int           `json:"-"`
	UpstreamRetryMaxEff      int           `json:"-"`
	UpstreamRetryBaseMsEff   int           `json:"-"`
	MaxInflightEff           int           `json:"-"`
	ClientDrainTimeoutEff    int           `json:"-"`
	WebSearchTimeoutEff      int           `json:"-"`
	MaxToolImageBytes        int           `json:"-"`
	KeepaliveTimeoutEff      int           `json:"-"`
	CliVersionPin            string        `json:"-"`
	CliVersionRefreshEff     int           `json:"-"`
	CliVersionUrls           []string      `json:"-"`
	DeviceProfile            DeviceProfile `json:"-"`
	UpdateCheckIntervalMsEff int64         `json:"-"`
	UpdateSnoozeMinutesEff   int           `json:"-"`
}

var defaultKeys = []string{
	"port", "host", "apiBase", "projectSlug", "apiKey", "logFile", "logLevel", "zdr",
	"upstreamProxy", "fingerprintSalt", "deviceProjectDir", "cliMode", "cliSessionMode",
	"emptySystemPlaceholder", "chatSessionFallback", "dynamicSystemRelocate", "cacheBreakpointCap", "sessionUUIDNormalize",
	"webSearch", "useProviderModels", "modelRefreshIntervalMs",
	"modelPlanFilter", "modelPlanOverride", "modelPlanOverrides", "requireAccessKey",
	"webSearchTimeoutMs", "streamIdleMs", "nonstreamIdleMs", "firstTokenTimeoutMs", "upstreamRetryMax",
	"upstreamRetryBaseMs", "maxInflight", "clientDrainTimeoutMs", "maxBodyMb",
	"maxToolImageMb", "keepaliveTimeoutMs", "cliVersion", "cliVersionRefreshMs",
	"cliVersionUrl", "requestLogMaxCount", "requestLogMaxMb", "requestLogBodyMaxKb",
	"updateCheckIntervalHours", "autoUpdate", "updateSnoozeMinutes", "adminToken",
}

// envSpec：key → 环境变量名 + 解析器。
type envSpec struct {
	name  string
	parse func(string) (any, bool)
}

func parseEnvInt(v string) (any, bool) {
	n, err := strconv.Atoi(strings.TrimSpace(v))
	if err != nil {
		return nil, false
	}
	return n, true
}
func parseEnvFloat(v string) (any, bool) {
	f, err := strconv.ParseFloat(strings.TrimSpace(v), 64)
	if err != nil || math.IsNaN(f) {
		return nil, false
	}
	return f, true
}

var envMap = map[string]envSpec{
	"port":                     {"PORT", parseEnvInt},
	"host":                     {"HOST", func(v string) (any, bool) { return v, true }},
	"apiBase":                  {"CC_API_BASE", func(v string) (any, bool) { return v, true }},
	"projectSlug":              {"PROJECT_SLUG", func(v string) (any, bool) { return v, true }},
	"logFile":                  {"LOG_FILE", func(v string) (any, bool) { return v, true }},
	"useProviderModels":        {"CC_USE_PROVIDER_MODELS", func(v string) (any, bool) { return v != "false", true }},
	"modelPlanFilter":          {"CC_MODEL_PLAN_FILTER", func(v string) (any, bool) { return v == "1" || v == "true", true }},
	"modelPlanOverride":        {"CC_MODEL_PLAN_OVERRIDE", func(v string) (any, bool) { return v, true }},
	"requireAccessKey":         {"CC_REQUIRE_ACCESS_KEY", func(v string) (any, bool) { return v == "1" || v == "true", true }},
	"zdr":                      {"CMD_ZDR", func(v string) (any, bool) { return v == "1", true }},
	"fingerprintSalt":          {"CC_FINGERPRINT_SALT", func(v string) (any, bool) { return v, true }},
	"deviceProjectDir":         {"CC_DEVICE_PROJECT_DIR", func(v string) (any, bool) { return v, true }},
	"cliMode":                  {"CC_CLI_MODE", func(v string) (any, bool) { return v, true }},
	"cliSessionMode":           {"CC_CLI_SESSION_MODE", func(v string) (any, bool) { return v, true }},
	"emptySystemPlaceholder":   {"CC_EMPTY_SYSTEM_PLACEHOLDER", func(v string) (any, bool) { return v != "false", true }},
	"chatSessionFallback":      {"CC_CHAT_STABLE_SESSION_FALLBACK", func(v string) (any, bool) { return v != "false", true }},
	"dynamicSystemRelocate":    {"CC_DYNAMIC_SYSTEM_RELOCATE", func(v string) (any, bool) { return v != "false", true }},
	"cacheBreakpointCap":       {"CC_CACHE_BREAKPOINT_CAP", func(v string) (any, bool) { return v != "false", true }},
	"sessionUUIDNormalize":     {"CC_SESSION_UUID_NORMALIZE", func(v string) (any, bool) { return v != "false", true }},
	"upstreamProxy":            {"CC_UPSTREAM_PROXY", func(v string) (any, bool) { return v, true }},
	"webSearch":                {"CC_WEB_SEARCH", func(v string) (any, bool) { return v == "1", true }},
	"webSearchTimeoutMs":       {"CC_WEB_SEARCH_TIMEOUT_MS", parseEnvInt},
	"streamIdleMs":             {"CC_STREAM_IDLE_MS", parseEnvInt},
	"nonstreamIdleMs":          {"CC_NONSTREAM_IDLE_MS", parseEnvInt},
	"firstTokenTimeoutMs":      {"CC_FIRST_TOKEN_TIMEOUT_MS", parseEnvInt},
	"upstreamRetryMax":         {"CC_UPSTREAM_RETRY_MAX", parseEnvInt},
	"upstreamRetryBaseMs":      {"CC_UPSTREAM_RETRY_BASE_MS", parseEnvInt},
	"maxInflight":              {"CC_MAX_INFLIGHT", parseEnvInt},
	"clientDrainTimeoutMs":     {"CC_CLIENT_DRAIN_TIMEOUT_MS", parseEnvInt},
	"maxBodyMb":                {"CC_MAX_BODY_MB", parseEnvInt},
	"maxToolImageMb":           {"CC_MAX_TOOL_IMAGE_MB", parseEnvFloat},
	"keepaliveTimeoutMs":       {"CC_KEEPALIVE_TIMEOUT_MS", parseEnvInt},
	"cliVersion":               {"CC_VERSION", func(v string) (any, bool) { return v, true }},
	"cliVersionRefreshMs":      {"CC_VERSION_REFRESH_MS", parseEnvInt},
	"cliVersionUrl":            {"CC_VERSION_URL", func(v string) (any, bool) { return v, true }},
	"requestLogMaxCount":       {"CC_REQUEST_LOG_MAX_COUNT", parseEnvInt},
	"requestLogMaxMb":          {"CC_REQUEST_LOG_MAX_MB", parseEnvInt},
	"requestLogBodyMaxKb":      {"CC_REQUEST_LOG_BODY_MAX_KB", parseEnvInt},
	"updateCheckIntervalHours": {"CC_UPDATE_CHECK_INTERVAL_HOURS", parseEnvInt},
	"autoUpdate":               {"CC_AUTO_UPDATE", func(v string) (any, bool) { return v == "1" || v == "true", true }},
	"updateSnoozeMinutes":      {"CC_UPDATE_SNOOZE_MINUTES", parseEnvInt},
	"adminToken":               {"CC_ADMIN_TOKEN", func(v string) (any, bool) { return v, true }},
}

var (
	mu        sync.Mutex
	current   atomic.Pointer[Config]
	sources   = map[string]string{}
	parseErr  string
	rootDir   = "."
	startedAt int64
)

// SetRootDir 设置 config.json 所在目录。
func SetRootDir(dir string) {
	mu.Lock()
	rootDir = dir
	mu.Unlock()
}

// RootDir 返回根目录。
func RootDir() string {
	mu.Lock()
	defer mu.Unlock()
	return rootDir
}

// ConfigPath 返回 config.json 路径。
func ConfigPath() string {
	mu.Lock()
	defer mu.Unlock()
	return filepath.Join(rootDir, "config.json")
}

// Get 返回当前生效配置（不可变快照）。
func Get() *Config { return current.Load() }

// SetStartedAt 记录启动时间（毫秒）。
func SetStartedAt(ms int64) { startedAt = ms }

// StartedAt 返回启动时间（毫秒）。
func StartedAt() int64 { return startedAt }

func defaultConfig() *Config {
	return &Config{
		Port:                     3000,
		Host:                     "0.0.0.0",
		APIBase:                  "https://api.commandcode.ai",
		ProjectSlug:              "cc-proxy",
		LogLevel:                 "info",
		CliMode:                  "agent",
		CliSessionMode:           "interactive",
		EmptySystemPlaceholder:   true,
		ChatSessionFallback:      true,
		DynamicSystemRelocate:    true,
		CacheBreakpointCap:       true,
		SessionUUIDNormalize:     true,
		UseProviderModels:        true,
		ModelRefreshIntervalMs:   5 * 60 * 1000,
		ModelPlanFilter:          false,
		ModelPlanOverride:        "",
		ModelPlanOverrides:       map[string]string{},
		RequireAccessKey:         false,
		WebSearchTimeoutMs:       8000,
		StreamIdleMs:             30000,
		NonstreamIdleMs:          90000,
		FirstTokenTimeoutMs:      300000,
		UpstreamRetryMax:         2,
		UpstreamRetryBaseMs:      400,
		MaxBodyMb:                100,
		MaxToolImageMb:           6,
		KeepaliveTimeoutMs:       65000,
		CliVersionRefreshMs:      24 * 60 * 60 * 1000,
		RequestLogMaxCount:       2000,
		RequestLogMaxMb:          64,
		RequestLogBodyMaxKb:      64,
		UpdateCheckIntervalHours: 6,
		AutoUpdate:               false,
		UpdateSnoozeMinutes:      30,
	}
}

func isKnownKey(k string) bool {
	for _, x := range defaultKeys {
		if x == k {
			return true
		}
	}
	return false
}

func toInt(v any) (int, bool) {
	switch t := v.(type) {
	case float64:
		if t == math.Trunc(t) {
			return int(t), true
		}
		return 0, false
	case int:
		return t, true
	case int64:
		return int(t), true
	case string:
		n, err := strconv.Atoi(strings.TrimSpace(t))
		if err == nil {
			return n, true
		}
	}
	return 0, false
}

func toFloat(v any) (float64, bool) {
	switch t := v.(type) {
	case float64:
		return t, true
	case int:
		return float64(t), true
	case int64:
		return float64(t), true
	case string:
		f, err := strconv.ParseFloat(strings.TrimSpace(t), 64)
		if err == nil && !math.IsNaN(f) {
			return f, true
		}
	}
	return 0, false
}

func toBool(v any) (bool, bool) {
	switch t := v.(type) {
	case bool:
		return t, true
	case string:
		if t == "true" {
			return true, true
		}
		if t == "false" {
			return false, true
		}
	}
	return false, false
}

func toStr(v any) string {
	switch t := v.(type) {
	case nil:
		return ""
	case string:
		return t
	case bool:
		if t {
			return "true"
		}
		return "false"
	case float64:
		if t == math.Trunc(t) {
			return strconv.FormatInt(int64(t), 10)
		}
		return strconv.FormatFloat(t, 'f', -1, 64)
	default:
		return fmt.Sprint(t)
	}
}

// setField 把任意 JSON 值写入 Config 的对应字段。返回是否成功。
func setField(cfg *Config, key string, v any) bool {
	switch key {
	case "port":
		if n, ok := toInt(v); ok {
			cfg.Port = n
			return true
		}
	case "host":
		cfg.Host = toStr(v)
		return true
	case "apiBase":
		cfg.APIBase = toStr(v)
		return true
	case "projectSlug":
		cfg.ProjectSlug = toStr(v)
		return true
	case "apiKey":
		cfg.APIKey = toStr(v)
		return true
	case "logFile":
		cfg.LogFile = toStr(v)
		return true
	case "logLevel":
		cfg.LogLevel = toStr(v)
		return true
	case "zdr":
		if b, ok := toBool(v); ok {
			cfg.ZDR = b
			return true
		}
	case "upstreamProxy":
		cfg.UpstreamProxy = toStr(v)
		return true
	case "fingerprintSalt":
		cfg.FingerprintSalt = toStr(v)
		return true
	case "deviceProjectDir":
		cfg.DeviceProjectDir = toStr(v)
		return true
	case "cliMode":
		cfg.CliMode = toStr(v)
		return true
	case "cliSessionMode":
		cfg.CliSessionMode = toStr(v)
		return true
	case "emptySystemPlaceholder":
		if b, ok := toBool(v); ok {
			cfg.EmptySystemPlaceholder = b
			return true
		}
	case "chatSessionFallback":
		if b, ok := toBool(v); ok {
			cfg.ChatSessionFallback = b
			return true
		}
	case "dynamicSystemRelocate":
		if b, ok := toBool(v); ok {
			cfg.DynamicSystemRelocate = b
			return true
		}
	case "cacheBreakpointCap":
		if b, ok := toBool(v); ok {
			cfg.CacheBreakpointCap = b
			return true
		}
	case "sessionUUIDNormalize":
		if b, ok := toBool(v); ok {
			cfg.SessionUUIDNormalize = b
			return true
		}
	case "webSearch":
		if b, ok := toBool(v); ok {
			cfg.WebSearch = b
			return true
		}
	case "useProviderModels":
		if b, ok := toBool(v); ok {
			cfg.UseProviderModels = b
			return true
		}
	case "modelRefreshIntervalMs":
		if n, ok := toInt(v); ok {
			cfg.ModelRefreshIntervalMs = n
			return true
		}
	case "modelPlanFilter":
		if b, ok := toBool(v); ok {
			cfg.ModelPlanFilter = b
			return true
		}
	case "modelPlanOverride":
		s := strings.ToLower(strings.TrimSpace(toStr(v)))
		if s == "" {
			cfg.ModelPlanOverride = ""
			return true
		}
		if n, ok := plan.NormalizeTier(s); ok && n != plan.TierHidden {
			cfg.ModelPlanOverride = n
			return true
		}
		return false
	case "modelPlanOverrides":
		if m, ok := toPlanOverrides(v); ok {
			cfg.ModelPlanOverrides = m
			return true
		}
		return false
	case "requireAccessKey":
		if b, ok := toBool(v); ok {
			cfg.RequireAccessKey = b
			return true
		}
	case "webSearchTimeoutMs":
		if n, ok := toInt(v); ok {
			cfg.WebSearchTimeoutMs = n
			return true
		}
	case "streamIdleMs":
		if n, ok := toInt(v); ok {
			cfg.StreamIdleMs = n
			return true
		}
	case "nonstreamIdleMs":
		if n, ok := toInt(v); ok {
			cfg.NonstreamIdleMs = n
			return true
		}
	case "firstTokenTimeoutMs":
		if n, ok := toInt(v); ok {
			cfg.FirstTokenTimeoutMs = n
			return true
		}
	case "upstreamRetryMax":
		if n, ok := toInt(v); ok {
			cfg.UpstreamRetryMax = n
			return true
		}
	case "upstreamRetryBaseMs":
		if n, ok := toInt(v); ok {
			cfg.UpstreamRetryBaseMs = n
			return true
		}
	case "maxInflight":
		if n, ok := toInt(v); ok {
			cfg.MaxInflight = n
			return true
		}
	case "clientDrainTimeoutMs":
		if n, ok := toInt(v); ok {
			cfg.ClientDrainTimeoutMs = n
			return true
		}
	case "maxBodyMb":
		if n, ok := toInt(v); ok {
			cfg.MaxBodyMb = n
			return true
		}
	case "maxToolImageMb":
		if f, ok := toFloat(v); ok {
			cfg.MaxToolImageMb = f
			return true
		}
	case "keepaliveTimeoutMs":
		if n, ok := toInt(v); ok {
			cfg.KeepaliveTimeoutMs = n
			return true
		}
	case "cliVersion":
		cfg.CliVersion = toStr(v)
		return true
	case "cliVersionRefreshMs":
		if n, ok := toInt(v); ok {
			cfg.CliVersionRefreshMs = n
			return true
		}
	case "cliVersionUrl":
		cfg.CliVersionUrl = toStr(v)
		return true
	case "requestLogMaxCount":
		if n, ok := toInt(v); ok {
			cfg.RequestLogMaxCount = n
			return true
		}
	case "requestLogMaxMb":
		if n, ok := toInt(v); ok {
			cfg.RequestLogMaxMb = n
			return true
		}
	case "requestLogBodyMaxKb":
		if n, ok := toInt(v); ok {
			cfg.RequestLogBodyMaxKb = n
			return true
		}
	case "updateCheckIntervalHours":
		if n, ok := toInt(v); ok {
			cfg.UpdateCheckIntervalHours = n
			return true
		}
	case "autoUpdate":
		if b, ok := toBool(v); ok {
			cfg.AutoUpdate = b
			return true
		}
	case "updateSnoozeMinutes":
		if n, ok := toInt(v); ok {
			cfg.UpdateSnoozeMinutes = n
			return true
		}
	case "adminToken":
		cfg.AdminToken = toStr(v)
		return true
	}
	return false
}

func fieldValue(cfg *Config, key string) any {
	switch key {
	case "port":
		return cfg.Port
	case "host":
		return cfg.Host
	case "apiBase":
		return cfg.APIBase
	case "projectSlug":
		return cfg.ProjectSlug
	case "apiKey":
		return cfg.APIKey
	case "logFile":
		return cfg.LogFile
	case "logLevel":
		return cfg.LogLevel
	case "zdr":
		return cfg.ZDR
	case "upstreamProxy":
		return cfg.UpstreamProxy
	case "fingerprintSalt":
		return cfg.FingerprintSalt
	case "deviceProjectDir":
		return cfg.DeviceProjectDir
	case "cliMode":
		return cfg.CliMode
	case "cliSessionMode":
		return cfg.CliSessionMode
	case "emptySystemPlaceholder":
		return cfg.EmptySystemPlaceholder
	case "chatSessionFallback":
		return cfg.ChatSessionFallback
	case "dynamicSystemRelocate":
		return cfg.DynamicSystemRelocate
	case "cacheBreakpointCap":
		return cfg.CacheBreakpointCap
	case "sessionUUIDNormalize":
		return cfg.SessionUUIDNormalize
	case "webSearch":
		return cfg.WebSearch
	case "useProviderModels":
		return cfg.UseProviderModels
	case "modelRefreshIntervalMs":
		return cfg.ModelRefreshIntervalMs
	case "modelPlanFilter":
		return cfg.ModelPlanFilter
	case "modelPlanOverride":
		return cfg.ModelPlanOverride
	case "modelPlanOverrides":
		out := map[string]string{}
		for k, v := range cfg.ModelPlanOverrides {
			out[k] = v
		}
		return out
	case "requireAccessKey":
		return cfg.RequireAccessKey
	case "webSearchTimeoutMs":
		return cfg.WebSearchTimeoutMs
	case "streamIdleMs":
		return cfg.StreamIdleMs
	case "nonstreamIdleMs":
		return cfg.NonstreamIdleMs
	case "firstTokenTimeoutMs":
		return cfg.FirstTokenTimeoutMs
	case "upstreamRetryMax":
		return cfg.UpstreamRetryMax
	case "upstreamRetryBaseMs":
		return cfg.UpstreamRetryBaseMs
	case "maxInflight":
		return cfg.MaxInflight
	case "clientDrainTimeoutMs":
		return cfg.ClientDrainTimeoutMs
	case "maxBodyMb":
		return cfg.MaxBodyMb
	case "maxToolImageMb":
		return cfg.MaxToolImageMb
	case "keepaliveTimeoutMs":
		return cfg.KeepaliveTimeoutMs
	case "cliVersion":
		return cfg.CliVersion
	case "cliVersionRefreshMs":
		return cfg.CliVersionRefreshMs
	case "cliVersionUrl":
		return cfg.CliVersionUrl
	case "requestLogMaxCount":
		return cfg.RequestLogMaxCount
	case "requestLogMaxMb":
		return cfg.RequestLogMaxMb
	case "requestLogBodyMaxKb":
		return cfg.RequestLogBodyMaxKb
	case "updateCheckIntervalHours":
		return cfg.UpdateCheckIntervalHours
	case "autoUpdate":
		return cfg.AutoUpdate
	case "updateSnoozeMinutes":
		return cfg.UpdateSnoozeMinutes
	case "adminToken":
		return cfg.AdminToken
	}
	return nil
}

// readConfigFile 读取 config.json（不存在/损坏返回空 map 并记录解析错误）。
func readConfigFile() map[string]any {
	mu.Lock()
	parseErr = ""
	root := rootDir
	mu.Unlock()
	p := filepath.Join(root, "config.json")
	b, err := os.ReadFile(p)
	if err != nil {
		return map[string]any{}
	}
	var v any
	if err := json.Unmarshal(b, &v); err != nil {
		mu.Lock()
		parseErr = err.Error()
		mu.Unlock()
		return map[string]any{}
	}
	m, ok := v.(map[string]any)
	if !ok {
		mu.Lock()
		parseErr = "config.json 不是 JSON 对象"
		mu.Unlock()
		return map[string]any{}
	}
	return m
}

// ParseError 返回最近一次 config.json 解析错误。
func ParseError() string {
	mu.Lock()
	defer mu.Unlock()
	return parseErr
}

// Source 返回字段来源：file / env / default。
func Source(key string) string {
	mu.Lock()
	defer mu.Unlock()
	if s, ok := sources[key]; ok && s != "" {
		return s
	}
	return "default"
}

// EnvCoveredKeys 返回被环境变量覆写的字段。
func EnvCoveredKeys() []string {
	out := []string{}
	for _, k := range defaultKeys {
		if _, ok := envMap[k]; !ok {
			continue
		}
		if _, ok := os.LookupEnv(envMap[k].name); ok {
			out = append(out, k)
		}
	}
	return out
}

func applyEnvAndFile(fileValues map[string]any) *Config {
	cfg := defaultConfig()
	nextSources := map[string]string{}
	for _, key := range defaultKeys {
		value := fieldValue(cfg, key)
		source := "default"
		if spec, ok := envMap[key]; ok {
			if raw, present := os.LookupEnv(spec.name); present {
				if parsed, ok := spec.parse(raw); ok {
					if setField(cfg, key, parsed) {
						value = fieldValue(cfg, key)
						source = "env"
					}
				}
			}
		}
		if source != "env" {
			if raw, present := fileValues[key]; present {
				if setField(cfg, key, raw) {
					value = fieldValue(cfg, key)
					source = "file"
				}
			}
		}
		_ = value
		nextSources[key] = source
	}
	mu.Lock()
	sources = nextSources
	mu.Unlock()
	return cfg
}

func positiveInt(v, dflt int) int {
	if v > 0 {
		return v
	}
	return dflt
}
func nonNegativeInt(v, dflt int) int {
	if v >= 0 {
		return v
	}
	return dflt
}

func applyRuntime(cfg *Config) {
	cfg.MaxBodySize = int64(positiveInt(cfg.MaxBodyMb, 100)) * 1024 * 1024
	cfg.StreamIdleTimeoutMs = positiveInt(cfg.StreamIdleMs, 30000)
	cfg.NonstreamIdleTimeoutMs = positiveInt(cfg.NonstreamIdleMs, 90000)
	cfg.FirstTokenTimeoutEff = positiveInt(cfg.FirstTokenTimeoutMs, 300000)
	cfg.UpstreamRetryMaxEff = nonNegativeInt(cfg.UpstreamRetryMax, 2)
	cfg.UpstreamRetryBaseMsEff = positiveInt(cfg.UpstreamRetryBaseMs, 400)
	cfg.MaxInflightEff = positiveInt(cfg.MaxInflight, 0)
	cfg.ClientDrainTimeoutEff = nonNegativeInt(cfg.ClientDrainTimeoutMs, 0)
	cfg.WebSearchTimeoutEff = positiveInt(cfg.WebSearchTimeoutMs, 8000)
	if cfg.MaxToolImageMb > 0 {
		cfg.MaxToolImageBytes = int(math.Round(cfg.MaxToolImageMb * 1024 * 1024))
	} else {
		cfg.MaxToolImageBytes = 0
	}
	cfg.KeepaliveTimeoutEff = positiveInt(cfg.KeepaliveTimeoutMs, 65000)
	hours := nonNegativeInt(cfg.UpdateCheckIntervalHours, 6)
	cfg.UpdateCheckIntervalMsEff = int64(hours) * int64(time.Hour/time.Millisecond)
	cfg.UpdateSnoozeMinutesEff = positiveInt(cfg.UpdateSnoozeMinutes, 30)
	cfg.CliVersionPin = strings.TrimSpace(cfg.CliVersion)
	cfg.CliVersionRefreshEff = nonNegativeInt(cfg.CliVersionRefreshMs, 24*60*60*1000)
	custom := strings.TrimSpace(cfg.CliVersionUrl)
	if custom != "" {
		cfg.CliVersionUrls = []string{custom}
	} else {
		cfg.CliVersionUrls = []string{
			"https://registry.npmjs.org/command-code/latest",
			"https://registry.npmmirror.com/command-code/latest",
		}
	}
	projectDir := cfg.DeviceProjectDir
	if projectDir == "" {
		projectDir = `C:\Users\dev\projects\app`
	}
	cfg.DeviceProfile = DeviceProfile{
		Platform:    "win32",
		Arch:        "x64",
		OSRelease:   "10.0.22631",
		IsContainer: false,
		ProjectDir:  projectDir,
	}
}

// Init 启动初始化：读 config.json → 应用 env → 首次运行生成 adminToken 并写回 → 应用派生值。
func Init(root string) (createdAdminToken bool) {
	mu.Lock()
	rootDir = root
	mu.Unlock()
	fileValues := readConfigFile()
	cfg := applyEnvAndFile(fileValues)
	if cfg.AdminToken == "" {
		buf := make([]byte, 16)
		_, _ = rand.Read(buf)
		cfg.AdminToken = hex.EncodeToString(buf)
		createdAdminToken = true
		next := map[string]any{}
		for k, v := range fileValues {
			next[k] = v
		}
		next["adminToken"] = cfg.AdminToken
		if err := writeConfigFile(next); err == nil {
			mu.Lock()
			sources["adminToken"] = "file"
			mu.Unlock()
		}
	}
	applyRuntime(cfg)
	current.Store(cfg)
	return createdAdminToken
}

// writeConfigFile 原子写回 config.json：先写 .tmp 再 rename，并备份 .bak。
func writeConfigFile(values map[string]any) error {
	p := ConfigPath()
	tmp := p + ".tmp"
	body, err := json.MarshalIndent(values, "", "  ")
	if err != nil {
		return err
	}
	body = append(body, '\n')
	if err := os.WriteFile(tmp, body, 0644); err != nil {
		return err
	}
	if b, err := os.ReadFile(p); err == nil {
		_ = os.WriteFile(p+".bak", b, 0644)
	}
	return os.Rename(tmp, p)
}

// ── 字段校验规则 ──

type fieldRule struct {
	kind    string // int | number | bool | enum | url | proxyUrl | adminToken | string
	min     int
	max     int
	hasMin  bool
	hasMax  bool
	values  []string
	restart bool
}

var fieldRules = map[string]fieldRule{
	"port":                     {kind: "int", min: 1, max: 65535, hasMin: true, hasMax: true},
	"host":                     {kind: "string", restart: true},
	"apiBase":                  {kind: "url"},
	"projectSlug":              {kind: "string"},
	"apiKey":                   {kind: "secret"},
	"logFile":                  {kind: "string"},
	"logLevel":                 {kind: "enum", values: []string{"debug", "info", "warn", "error"}},
	"zdr":                      {kind: "bool"},
	"upstreamProxy":            {kind: "proxyUrl"},
	"fingerprintSalt":          {kind: "string"},
	"deviceProjectDir":         {kind: "string"},
	"cliMode":                  {kind: "enum", values: []string{"agent", "learning", "custom-agent", "custom-agent-create", "title-gen", "tool-desc", "compact", "vision"}},
	"cliSessionMode":           {kind: "enum", values: []string{"interactive", "non-interactive"}},
	"emptySystemPlaceholder":   {kind: "bool"},
	"chatSessionFallback":      {kind: "bool"},
	"dynamicSystemRelocate":    {kind: "bool"},
	"cacheBreakpointCap":       {kind: "bool"},
	"sessionUUIDNormalize":     {kind: "bool"},
	"webSearch":                {kind: "bool"},
	"useProviderModels":        {kind: "bool"},
	"modelRefreshIntervalMs":   {kind: "int", min: 0, hasMin: true},
	"modelPlanFilter":          {kind: "bool"},
	"modelPlanOverride":        {kind: "enum", values: []string{"", "go", "goat", "pro", "provider", "max"}},
	"modelPlanOverrides":       {kind: "planOverrides"},
	"requireAccessKey":         {kind: "bool"},
	"webSearchTimeoutMs":       {kind: "int", min: 1, hasMin: true},
	"streamIdleMs":             {kind: "int", min: 1, hasMin: true},
	"nonstreamIdleMs":          {kind: "int", min: 1, hasMin: true},
	"firstTokenTimeoutMs":      {kind: "int", min: 1, hasMin: true},
	"upstreamRetryMax":         {kind: "int", min: 0, hasMin: true},
	"upstreamRetryBaseMs":      {kind: "int", min: 1, hasMin: true},
	"maxInflight":              {kind: "int", min: 0, hasMin: true},
	"clientDrainTimeoutMs":     {kind: "int", min: 0, hasMin: true},
	"maxBodyMb":                {kind: "int", min: 1, hasMin: true},
	"maxToolImageMb":           {kind: "number", min: 0, hasMin: true},
	"keepaliveTimeoutMs":       {kind: "int", min: 1, hasMin: true},
	"cliVersion":               {kind: "string"},
	"cliVersionRefreshMs":      {kind: "int", min: 0, hasMin: true},
	"cliVersionUrl":            {kind: "string"},
	"requestLogMaxCount":       {kind: "int", min: 0, max: 100000000, hasMin: true, hasMax: true},
	"requestLogMaxMb":          {kind: "int", min: 0, max: 1048576, hasMin: true, hasMax: true},
	"requestLogBodyMaxKb":      {kind: "int", min: 1, max: 1024, hasMin: true, hasMax: true},
	"updateCheckIntervalHours": {kind: "int", min: 0, max: 720, hasMin: true, hasMax: true},
	"autoUpdate":               {kind: "bool"},
	"updateSnoozeMinutes":      {kind: "int", min: 1, max: 10080, hasMin: true, hasMax: true},
	"adminToken":               {kind: "adminToken"},
}

type validated struct {
	ok     bool
	value  any
	reason string
}

func validateField(key string, value any) validated {
	rule, ok := fieldRules[key]
	if !ok {
		return validated{reason: "未知字段"}
	}
	switch rule.kind {
	case "int":
		n, ok := toInt(value)
		if !ok {
			return validated{reason: "需要整数"}
		}
		if rule.hasMin && n < rule.min {
			return validated{reason: fmt.Sprintf("不能小于 %d", rule.min)}
		}
		if rule.hasMax && n > rule.max {
			return validated{reason: fmt.Sprintf("不能大于 %d", rule.max)}
		}
		return validated{ok: true, value: n}
	case "number":
		f, ok := toFloat(value)
		if !ok {
			return validated{reason: "需要数字"}
		}
		if rule.hasMin && f < float64(rule.min) {
			return validated{reason: fmt.Sprintf("不能小于 %d", rule.min)}
		}
		return validated{ok: true, value: f}
	case "bool":
		b, ok := toBool(value)
		if !ok {
			return validated{reason: "需要布尔值"}
		}
		return validated{ok: true, value: b}
	case "enum":
		s := toStr(value)
		for _, v := range rule.values {
			if v == s {
				return validated{ok: true, value: s}
			}
		}
		return validated{reason: "可选值：" + strings.Join(rule.values, " / ")}
	case "url":
		s := toStr(value)
		u, err := parseURL(s)
		if err != nil {
			return validated{reason: "不是有效的 URL"}
		}
		if u.scheme != "http" && u.scheme != "https" {
			return validated{reason: "只支持 http(s):// 地址"}
		}
		return validated{ok: true, value: strings.TrimRight(s, "/")}
	case "proxyUrl":
		s := strings.TrimSpace(toStr(value))
		if s == "" {
			return validated{ok: true, value: ""}
		}
		u, err := parseURL(s)
		if err != nil {
			return validated{reason: "不是有效的 URL（格式 http://host:port）"}
		}
		if u.scheme != "http" {
			return validated{reason: "只支持 http:// CONNECT 代理"}
		}
		return validated{ok: true, value: s}
	case "secret":
		s := strings.TrimSpace(toStr(value))
		if strings.HasPrefix(s, "••") {
			return validated{reason: "已隐藏的值不可回写，请填写明文"}
		}
		return validated{ok: true, value: s}
	case "adminToken":
		s := toStr(value)
		if len(s) < 8 {
			return validated{reason: "管理令牌至少需要 8 个字符"}
		}
		return validated{ok: true, value: s}
	case "planOverrides":
		return validatePlanOverrides(value)
	default:
		return validated{ok: true, value: toStr(value)}
	}
}

// UpdateResult 是 PUT /admin/api/config 的返回。
type UpdateResult struct {
	OK                 bool              `json:"ok"`
	Applied            map[string]any    `json:"applied"`
	Rejected           map[string]string `json:"rejected"`
	RestartRequired    []string          `json:"restartRequired"`
	FingerprintChanged bool              `json:"fingerprintChanged"`
}

// Update 应用一次配置更新：校验 → 写 config.json（保留未知字段）→ 更新 CFG → 重算派生值。
func Update(patch map[string]any) UpdateResult {
	mu.Lock()
	defer mu.Unlock()
	cur := current.Load()
	fileValues := readConfigFileLocked()
	applied := map[string]any{}
	rejected := map[string]string{}
	for key, raw := range patch {
		if !isKnownKey(key) {
			rejected[key] = "未知字段"
			continue
		}
		if sources[key] == "env" {
			rejected[key] = fmt.Sprintf("由环境变量 %s 覆写，界面不可修改", envMap[key].name)
			continue
		}
		v := validateField(key, raw)
		if !v.ok {
			rejected[key] = v.reason
			continue
		}
		applied[key] = v.value
	}
	if len(applied) == 0 {
		return UpdateResult{OK: false, Applied: map[string]any{}, Rejected: rejected, RestartRequired: []string{}}
	}
	restartRequired := []string{}
	for k := range applied {
		if fieldRules[k].restart {
			restartRequired = append(restartRequired, k)
		}
	}
	fpChanged := false
	if v, ok := applied["fingerprintSalt"]; ok && v != cur.FingerprintSalt {
		fpChanged = true
	}
	if v, ok := applied["deviceProjectDir"]; ok && v != cur.DeviceProjectDir {
		fpChanged = true
	}
	nextFile := map[string]any{}
	for k, v := range fileValues {
		nextFile[k] = v
	}
	for k, v := range applied {
		nextFile[k] = v
	}
	if err := writeConfigFileLocked(nextFile); err != nil {
		rejected["_write"] = err.Error()
		return UpdateResult{OK: false, Applied: map[string]any{}, Rejected: rejected, RestartRequired: []string{}}
	}
	next := *cur
	for k, v := range applied {
		sources[k] = "file"
		setField(&next, k, v)
	}
	applyRuntime(&next)
	current.Store(&next)
	return UpdateResult{OK: true, Applied: applied, Rejected: rejected, RestartRequired: restartRequired, FingerprintChanged: fpChanged}
}

// SetAPIKey 把 Command Code API 密钥写入 config.json 的 apiKey 并热生效（账号绑定回调 / 手动绑定 / 解绑共用）。
// 该字段不走 Update 的环境变量拒绝逻辑：账号绑定是本地操作，允许覆盖文件值；若 apiKey 由环境变量覆写则同样写文件（环境变量仍优先）。
func SetAPIKey(key string) error {
	mu.Lock()
	defer mu.Unlock()
	fileValues := readConfigFileLocked()
	nextFile := map[string]any{}
	for k, v := range fileValues {
		nextFile[k] = v
	}
	nextFile["apiKey"] = key
	if err := writeConfigFileLocked(nextFile); err != nil {
		return err
	}
	next := *current.Load()
	next.APIKey = key
	sources["apiKey"] = "file"
	applyRuntime(&next)
	current.Store(&next)
	return nil
}

// readConfigFileLocked / writeConfigFileLocked 在已持有 mu 时使用。
func readConfigFileLocked() map[string]any {
	parseErr = ""
	p := filepath.Join(rootDir, "config.json")
	b, err := os.ReadFile(p)
	if err != nil {
		return map[string]any{}
	}
	var v any
	if err := json.Unmarshal(b, &v); err != nil {
		parseErr = err.Error()
		return map[string]any{}
	}
	m, ok := v.(map[string]any)
	if !ok {
		parseErr = "config.json 不是 JSON 对象"
		return map[string]any{}
	}
	return m
}

func writeConfigFileLocked(values map[string]any) error {
	p := filepath.Join(rootDir, "config.json")
	tmp := p + ".tmp"
	body, err := json.MarshalIndent(values, "", "  ")
	if err != nil {
		return err
	}
	body = append(body, '\n')
	if err := os.WriteFile(tmp, body, 0644); err != nil {
		return err
	}
	if b, err := os.ReadFile(p); err == nil {
		_ = os.WriteFile(p+".bak", b, 0644)
	}
	return os.Rename(tmp, p)
}

// Snapshot 返回配置页需要的快照（敏感字段只给掩码/布尔）。
func Snapshot() map[string]any {
	mu.Lock()
	defer mu.Unlock()
	cfg := current.Load()
	values := map[string]any{}
	for _, k := range defaultKeys {
		if k == "adminToken" {
			continue
		}
		if k == "fingerprintSalt" {
			if cfg.FingerprintSalt != "" {
				values[k] = "••••••（已设置）"
			} else {
				values[k] = ""
			}
			continue
		}
		if k == "apiKey" {
			if cfg.APIKey != "" {
				values[k] = "••••••（已设置）"
			} else {
				values[k] = ""
			}
			continue
		}
		values[k] = fieldValue(cfg, k)
	}
	src := map[string]string{}
	for _, k := range defaultKeys {
		if s := sources[k]; s != "" {
			src[k] = s
		} else {
			src[k] = "default"
		}
	}
	return map[string]any{
		"values":           values,
		"sources":          src,
		"envCovered":       EnvCoveredKeys(),
		"restartRequired":  []string{"host", "port"},
		"parseError":       nilIfEmpty(parseErr),
		"configFile":       "config.json",
		"adminTokenSet":    cfg.AdminToken != "",
		"adminTokenSource": src["adminToken"],
	}
}

func nilIfEmpty(s string) any {
	if s == "" {
		return nil
	}
	return s
}

// urlParts 是轻量 URL 解析（避免引入 net/url 的严格性差异）。
type urlParts struct {
	scheme   string
	host     string
	port     string
	username string
	password string
	path     string
	query    string
}

func parseURL(raw string) (*urlParts, error) {
	s := strings.TrimSpace(raw)
	i := strings.Index(s, "://")
	if i <= 0 {
		return nil, fmt.Errorf("invalid url")
	}
	scheme := strings.ToLower(s[:i])
	rest := s[i+3:]
	// authority ends at first / ? #
	end := len(rest)
	for j := 0; j < len(rest); j++ {
		if rest[j] == '/' || rest[j] == '?' || rest[j] == '#' {
			end = j
			break
		}
	}
	authority := rest[:end]
	tail := rest[end:]
	path := tail
	query := ""
	if qi := strings.Index(tail, "?"); qi >= 0 {
		path = tail[:qi]
		query = tail[qi+1:]
	}
	userinfo := ""
	if at := strings.LastIndex(authority, "@"); at >= 0 {
		userinfo = authority[:at]
		authority = authority[at+1:]
	}
	username, password := "", ""
	if userinfo != "" {
		if ci := strings.Index(userinfo, ":"); ci >= 0 {
			username, password = userinfo[:ci], userinfo[ci+1:]
		} else {
			username = userinfo
		}
	}
	host := authority
	port := ""
	if strings.HasPrefix(host, "[") {
		if rb := strings.Index(host, "]"); rb >= 0 {
			if len(host) > rb+1 && host[rb+1] == ':' {
				port = host[rb+2:]
			}
			host = host[1:rb]
		}
	} else if ci := strings.LastIndex(host, ":"); ci >= 0 {
		port = host[ci+1:]
		host = host[:ci]
	}
	if host == "" {
		return nil, fmt.Errorf("invalid url")
	}
	return &urlParts{scheme: scheme, host: host, port: port, username: username, password: password, path: path, query: query}, nil
}

// ParseURL 供 upstream 包使用。
func ParseURL(raw string) (scheme, host, port, username, password, path, query string, err error) {
	u, err := parseURL(raw)
	if err != nil {
		return "", "", "", "", "", "", "", err
	}
	return u.scheme, u.host, u.port, u.username, u.password, u.path, u.query, nil
}

// toPlanOverrides 把任意 JSON / Go 值转换为 map[string]string（模型 → 套餐覆盖表）。
func toPlanOverrides(v any) (map[string]string, bool) {
	out := map[string]string{}
	switch t := v.(type) {
	case nil:
		return out, true
	case map[string]string:
		for k, val := range t {
			out[k] = val
		}
		return out, true
	case map[string]any:
		for k, val := range t {
			s, ok := val.(string)
			if !ok {
				return nil, false
			}
			out[k] = s
		}
		return out, true
	}
	return nil, false
}

// validatePlanOverrides 校验 modelPlanOverrides：键为非空模型 ID，值为 go/goat/pro/provider/max/hidden。
func validatePlanOverrides(value any) validated {
	m, ok := toPlanOverrides(value)
	if !ok {
		return validated{reason: "需要对象：{模型ID: 套餐}，套餐可选 go / goat / pro / provider / max / hidden"}
	}
	out := map[string]string{}
	for k, v := range m {
		id := strings.TrimSpace(k)
		if id == "" {
			return validated{reason: "模型 ID 不能为空"}
		}
		n, ok := plan.NormalizeTier(v)
		if !ok {
			return validated{reason: fmt.Sprintf("模型 %s 的套餐值无效（可选：go / goat / pro / provider / max / hidden）", id)}
		}
		out[id] = n
	}
	return validated{ok: true, value: out}
}
