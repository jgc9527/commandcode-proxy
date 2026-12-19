// handlers/models.go 对应 handlers-models.mjs + models-builtin.mjs：模型目录（Provider API 动态拉取）+ /v1/models。
package handlers

import (
	"context"
	"strings"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"sync"
	"time"

	"ccp-console/internal/config"
	"ccp-console/internal/httpx"
	"ccp-console/internal/logging"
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
	catalogMu   sync.Mutex
	modelCatalog *ModelCatalog
)

var catalogVersionRe = regexp.MustCompile(`^[\x21\x23-\x7e]+$`)

// GetModelCatalog 返回当前目录快照（可能为 nil）。
func GetModelCatalog() *ModelCatalog {
	catalogMu.Lock()
	defer catalogMu.Unlock()
	return modelCatalog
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
	if apiKey == "" || !cfg.UseProviderModels {
		return BuiltinModels
	}
	fetchCatalog := func(version string) (*upstream.UpstreamResponse, error) {
		headers := map[string]string{"accept": "application/json"}
		if version != "" {
			headers["if-none-match"] = `"` + version + `"`
		}
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		return upstream.UpstreamFetch(ctx, "GET", cfg.APIBase+"/provider/v1/models?view=client", headers, nil)
	}
	fail := func(err error) []Model {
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
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	_ = resp.Body.Close()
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

// Models 是 GET /v1/models 的 handler。
func Models(w http.ResponseWriter, r *http.Request) {
	c := NewCtx(w, r)
	apiKey := httpx.GetAPIKeyOrConfig(r.Header)
	models := FetchModels(apiKey)
	now := util.NowUnix()
	data := make([]any, 0, len(models))
	for _, m := range models {
		data = append(data, map[string]any{"id": m.ID, "object": "model", "created": now, "owned_by": "command-code"})
	}
	c.SendJSON(200, map[string]any{"object": "list", "data": data})
}
