// handlers/models.go 对应 handlers-models.mjs + models-builtin.mjs：模型目录（Provider API 动态拉取）+ /v1/models。
package handlers

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"

	"ccp-console/internal/account"
	"ccp-console/internal/config"
	"ccp-console/internal/httpx"
	"ccp-console/internal/logging"
	"ccp-console/internal/plan"
	"ccp-console/internal/proxykeys"
	"ccp-console/internal/upstream"
	"ccp-console/internal/util"
)

// Model 是模型条目。
type Model struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// BuiltinModels 是内置模型列表（Provider API 拉取失败/关闭时的回退）。
var BuiltinModels = []Model{
	{"claude-sonnet-4-6", "Claude Sonnet 4.6"},
	{"claude-opus-4-8", "Claude Opus 4.8"},
	{"claude-opus-4-7", "Claude Opus 4.7"},
	{"claude-haiku-4-5-20251001", "Claude Haiku 4.5"},
	{"gpt-5.5", "GPT-5.5"},
	{"gpt-5.4", "GPT-5.4"},
	{"gpt-5.4-mini", "GPT-5.4 Mini"},
	{"gpt-5.3-codex", "GPT-5.3 Codex"},
	{"deepseek/deepseek-v4-pro", "DeepSeek V4 Pro"},
	{"deepseek/deepseek-v4-flash", "DeepSeek V4 Flash"},
	{"moonshotai/Kimi-K2.6", "Kimi K2.6"},
	{"moonshotai/Kimi-K2.5", "Kimi K2.5"},
	{"zai-org/GLM-5.1", "GLM 5.1"},
	{"zai-org/GLM-5", "GLM 5"},
	{"MiniMaxAI/MiniMax-M3", "MiniMax M3"},
	{"MiniMaxAI/MiniMax-M2.7", "MiniMax M2.7"},
	{"MiniMaxAI/MiniMax-M2.5", "MiniMax M2.5"},
	{"Qwen/Qwen3.6-Max-Preview", "Qwen 3.6 Max Preview"},
	{"Qwen/Qwen3.6-Plus", "Qwen 3.6 Plus"},
	{"Qwen/Qwen3.7-Max", "Qwen 3.7 Max"},
	{"stepfun/Step-3.7-Flash", "Step 3.7 Flash"},
	{"stepfun/Step-3.5-Flash", "Step 3.5 Flash"},
	{"xiaomi/mimo-v2.5-pro", "MiMo V2.5 Pro"},
	{"xiaomi/mimo-v2.5", "MiMo V2.5"},
	{"google/gemini-3.5-flash", "Gemini 3.5 Flash"},
	{"google/gemini-3.1-flash-lite", "Gemini 3.1 Flash Lite"},
}

// ModelCatalog 是模型目录快照。
type ModelCatalog struct {
	Models    []Model
	Version   string
	FetchedAt int64
}

var (
	catalogMu    sync.Mutex
	modelCatalog *ModelCatalog
	catalogErr   string
)

var catalogVersionRe = regexp.MustCompile(`^[\x21\x23-\x7e]+$`)

// GetModelCatalog 返回当前目录快照（可能为 nil）。
func GetModelCatalog() *ModelCatalog {
	catalogMu.Lock()
	defer catalogMu.Unlock()
	return modelCatalog
}

// CatalogError 返回最近一次目录拉取失败原因；最近一次拉取成功时为空。
func CatalogError() string {
	catalogMu.Lock()
	defer catalogMu.Unlock()
	return catalogErr
}

func setCatalogError(msg string) {
	catalogMu.Lock()
	catalogErr = msg
	catalogMu.Unlock()
}

// FetchModels 对应 fetchModels：带缓存/条件请求。
func FetchModels(apiKey string) []Model {
	cfg := config.Get()
	catalogMu.Lock()
	cached := modelCatalog
	catalogMu.Unlock()
	if cached != nil && time.Now().UnixMilli()-cached.FetchedAt < int64(cfg.ModelRefreshIntervalMs) {
		return cached.Models
	}
	if !cfg.UseProviderModels {
		setCatalogError("")
		return BuiltinModels
	}
	// 目录端点公开（不需要账号密钥）；密钥仅用于调用方触发刷新。
	_ = apiKey
	// 注意：ctx 必须覆盖到响应体读完，否则 HTTP 客户端会取消请求导致正文被截断。
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	fetchCatalog := func(version string) (*upstream.UpstreamResponse, error) {
		headers := map[string]string{"accept": "application/json", "accept-encoding": "identity"}
		if version != "" {
			headers["if-none-match"] = `"` + version + `"`
		}
		return upstream.UpstreamFetch(ctx, "GET", cfg.APIBase+"/provider/v1/models?view=client", headers, nil)
	}
	fail := func(err error) []Model {
		setCatalogError(err.Error())
		logging.Log("warn", "Provider models fetch failed", map[string]any{
			"error": err.Error(), "fallback": fallbackLabel(cached),
		})
		catalogMu.Lock()
		defer catalogMu.Unlock()
		if modelCatalog != nil {
			return modelCatalog.Models
		}
		return BuiltinModels
	}
	version := ""
	if cached != nil {
		version = cached.Version
	}
	resp, err := fetchCatalog(version)
	if err != nil {
		return fail(err)
	}
	if resp.Status == 304 {
		_ = resp.Body.Close()
		if cached != nil {
			catalogMu.Lock()
			if modelCatalog == cached {
				cached.FetchedAt = time.Now().UnixMilli()
				catalogErr = ""
			}
			m := modelCatalog.Models
			catalogMu.Unlock()
			return m
		}
		resp, err = fetchCatalog("")
		if err != nil {
			return fail(err)
		}
	}
	if resp.Status < 200 || resp.Status >= 300 {
		_ = resp.Body.Close()
		return fail(fmt.Errorf("HTTP %d", resp.Status))
	}
	body, readErr := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	_ = resp.Body.Close()
	if readErr != nil {
		return fail(fmt.Errorf("读取目录失败：%w", readErr))
	}
	var data map[string]any
	if err := json.Unmarshal(body, &data); err != nil {
		return fail(err)
	}
	ver, _ := data["catalogVersion"].(string)
	if ver == "" || !catalogVersionRe.MatchString(ver) {
		return fail(fmt.Errorf("Invalid catalog version"))
	}
	rawData, ok := data["data"].([]any)
	if !ok || len(rawData) == 0 {
		return fail(fmt.Errorf("Empty or invalid model list"))
	}
	models := make([]Model, 0, len(rawData))
	for _, item := range rawData {
		m, ok := item.(map[string]any)
		if !ok {
			return fail(fmt.Errorf("Empty or invalid model list"))
		}
		id, _ := m["id"].(string)
		if strings.TrimSpace(id) == "" {
			return fail(fmt.Errorf("Empty or invalid model list"))
		}
		name := ""
		if s, ok := m["name"].(string); ok && s != "" {
			name = s
		} else {
			name = id
		}
		models = append(models, Model{ID: id, Name: name})
	}
	catalogMu.Lock()
	if modelCatalog != cached {
		m := modelCatalog.Models
		catalogMu.Unlock()
		return m
	}
	modelCatalog = &ModelCatalog{Models: models, Version: ver, FetchedAt: time.Now().UnixMilli()}
	catalogErr = ""
	catalogMu.Unlock()
	logging.Log("info", "Fetched models from Provider API", map[string]any{"count": len(models), "catalogVersion": ver})
	return models
}

func fallbackLabel(cached *ModelCatalog) string {
	if cached != nil {
		return "cached"
	}
	return "hardcoded"
}

// RefreshModelsNow 强制过期并刷新。
func RefreshModelsNow(apiKey string) []Model {
	catalogMu.Lock()
	if modelCatalog != nil {
		modelCatalog.FetchedAt = 0
	}
	catalogMu.Unlock()
	return FetchModels(apiKey)
}

// AnnotatedModel 是带套餐标注的模型条目（/admin/api/models 与 /v1/models 复用）。
type AnnotatedModel struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Tier      string `json:"tier,omitempty"`
	TierLabel string `json:"tierLabel,omitempty"`
	TierKnown bool   `json:"tierKnown"`
	Free      bool   `json:"free"`
	Available bool   `json:"available"`
}

// AnnotateModels 为模型目录补上「最低套餐 / 是否免费 / 当前套餐是否可用」标注。
// 未知模型 fail-open（Available=true, TierKnown=false）；覆盖表里的 hidden 模型 Available=false。
func AnnotateModels(models []Model, access plan.Access) []AnnotatedModel {
	out := make([]AnnotatedModel, 0, len(models))
	for _, m := range models {
		tier, known, hidden := plan.ModelTier(m.ID, access.Overrides)
		a := AnnotatedModel{ID: m.ID, Name: m.Name, TierKnown: known, Free: plan.IsFree(m.ID), Available: access.Allowed(m.ID)}
		if known {
			a.Tier = tier
			a.TierLabel = plan.Label(tier)
		}
		if hidden {
			a.Available = false
		}
		out = append(out, a)
	}
	return out
}

// PlanAccessFor 返回当前生效的套餐权限：手动覆盖优先，其次读 internal/account 的只读缓存。
// 没有缓存时返回 Unknown（fail-open），并由调用方决定是否异步 Warm。
func PlanAccessFor(cfg *config.Config, apiKey string) plan.Access {
	overrides := cfg.ModelPlanOverrides
	if cfg.ModelPlanOverride != "" {
		if w, ok := plan.Weight(cfg.ModelPlanOverride); ok {
			return plan.Access{Known: true, Weight: w, Overrides: overrides}
		}
	}
	if apiKey != "" {
		if f, ok := account.Cached(apiKey); ok {
			return f.Access(overrides)
		}
	}
	return plan.Access{Overrides: overrides}
}

// Models 是 GET /v1/models 的 handler。
// 默认输出完整目录；config.modelPlanFilter 开启且能识别当前套餐时，只输出该套餐可用模型（未知一律 fail-open）。
func Models(w http.ResponseWriter, r *http.Request) {
	c := NewCtx(w, r)
	apiKey := httpx.GetAPIKeyOrConfig(r)
	models := FetchModels(apiKey)
	cfg := config.Get()
	var access plan.Access
	if cfg.ModelPlanFilter && apiKey != "" {
		access = PlanAccessFor(cfg, apiKey)
		if !access.Known && cfg.ModelPlanOverride == "" {
			// 首次请求不等待网络：异步预热，本次 fail-open。
			account.Warm(apiKey)
		}
	}
	now := util.NowUnix()
	ak := proxykeys.FromRequest(r)
	data := make([]any, 0, len(models))
	for _, m := range models {
		if cfg.ModelPlanFilter && access.Known && !access.Allowed(m.ID) {
			continue
		}
		if ak != nil && !ak.Allows(m.ID) {
			continue
		}
		item := map[string]any{"id": m.ID, "object": "model", "created": now, "owned_by": "command-code"}
		if tier, known, _ := plan.ModelTier(m.ID, cfg.ModelPlanOverrides); known {
			item["tier"] = tier
			item["tierLabel"] = plan.Label(tier)
		}
		if plan.IsFree(m.ID) {
			item["free"] = true
		}
		data = append(data, item)
	}
	c.SendJSON(200, map[string]any{"object": "list", "data": data})
}
