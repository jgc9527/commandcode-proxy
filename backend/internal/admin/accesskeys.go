// accesskeys.go：代理访问密钥（sk-ccp-…）的管理面 API。
//
// 完整密钥只在创建 / 轮换的响应里返回一次；列表与详情只给掩码。所有接口要求控制台登录，
// 变更型请求由 routes.go 统一做 Origin 同源校验。
package admin

import (
	"net/http"

	"ccp-console/internal/config"
	"ccp-console/internal/httpx"
	"ccp-console/internal/proxykeys"
)

func accessKeysPayload() map[string]any {
	total, active := proxykeys.Summary()
	return map[string]any{
		"items":            proxykeys.List(),
		"count":            total,
		"active":           active,
		"requireAccessKey": config.Get().RequireAccessKey,
	}
}

func toStringSlice(v any) ([]string, bool) {
	if v == nil {
		return nil, true
	}
	arr, ok := v.([]any)
	if !ok {
		// 允许直接传 []string（内部调用）
		if ss, ok2 := v.([]string); ok2 {
			return ss, true
		}
		return nil, false
	}
	out := make([]string, 0, len(arr))
	for _, item := range arr {
		s, ok := item.(string)
		if !ok {
			return nil, false
		}
		out = append(out, s)
	}
	return out, true
}

func parseLimits(v any) (proxykeys.Limits, bool) {
	var l proxykeys.Limits
	if v == nil {
		return l, true
	}
	m, ok := v.(map[string]any)
	if !ok {
		return l, false
	}
	if s, ok := m["period"].(string); ok {
		l.Period = s
	}
	if f, ok := m["maxRequests"].(float64); ok {
		l.MaxRequests = int64(f)
	}
	if f, ok := m["maxTokens"].(float64); ok {
		l.MaxTokens = int64(f)
	}
	if f, ok := m["rpm"].(float64); ok {
		l.RPM = int(f)
	}
	return l, true
}

// handleAccessKeysList GET /admin/api/access-keys
func handleAccessKeysList(w http.ResponseWriter, r *http.Request) {
	httpx.SendJSON(w, 200, accessKeysPayload())
}

// handleAccessKeyCreate POST /admin/api/access-keys {name, models, limits}
func handleAccessKeyCreate(w http.ResponseWriter, r *http.Request) {
	body, err := readJSON(r)
	if err != nil {
		httpx.SendJSON(w, 400, map[string]any{"error": "需要 JSON 对象"})
		return
	}
	name, _ := body["name"].(string)
	models, ok := toStringSlice(body["models"])
	if !ok {
		httpx.SendJSON(w, 400, map[string]any{"error": "models 必须是字符串数组"})
		return
	}
	limits, ok := parseLimits(body["limits"])
	if !ok {
		httpx.SendJSON(w, 400, map[string]any{"error": "limits 必须是对象"})
		return
	}
	full, view, err := proxykeys.Create(name, models, limits)
	if err != nil {
		httpx.SendJSON(w, 400, map[string]any{"error": err.Error()})
		return
	}
	httpx.SendJSON(w, 200, map[string]any{"ok": true, "key": full, "item": view})
}

// handleAccessKeyUpdate PUT /admin/api/access-keys/{id}
func handleAccessKeyUpdate(w http.ResponseWriter, r *http.Request, id string) {
	body, err := readJSON(r)
	if err != nil {
		httpx.SendJSON(w, 400, map[string]any{"error": "需要 JSON 对象"})
		return
	}
	var name *string
	if v, ok := body["name"]; ok {
		s, _ := v.(string)
		name = &s
	}
	var models *[]string
	if v, ok := body["models"]; ok {
		ms, ok2 := toStringSlice(v)
		if !ok2 {
			httpx.SendJSON(w, 400, map[string]any{"error": "models 必须是字符串数组"})
			return
		}
		models = &ms
	}
	var limits *proxykeys.Limits
	if v, ok := body["limits"]; ok {
		l, ok2 := parseLimits(v)
		if !ok2 {
			httpx.SendJSON(w, 400, map[string]any{"error": "limits 必须是对象"})
			return
		}
		limits = &l
	}
	view, err := proxykeys.Update(id, name, models, limits)
	if err != nil {
		httpx.SendJSON(w, 400, map[string]any{"error": err.Error()})
		return
	}
	httpx.SendJSON(w, 200, map[string]any{"ok": true, "item": view})
}

// handleAccessKeyGet GET /admin/api/access-keys/{id}
func handleAccessKeyGet(w http.ResponseWriter, r *http.Request, id string) {
	view, ok := proxykeys.Get(id)
	if !ok {
		httpx.SendJSON(w, 404, map[string]any{"error": "密钥不存在"})
		return
	}
	httpx.SendJSON(w, 200, map[string]any{"item": view})
}

// handleAccessKeyDelete DELETE /admin/api/access-keys/{id}
func handleAccessKeyDelete(w http.ResponseWriter, r *http.Request, id string) {
	if err := proxykeys.Remove(id); err != nil {
		httpx.SendJSON(w, 404, map[string]any{"error": err.Error()})
		return
	}
	httpx.SendJSON(w, 200, map[string]any{"ok": true})
}

// handleAccessKeyAction POST /admin/api/access-keys/{id}/{revoke|rotate|reset-usage}
func handleAccessKeyAction(w http.ResponseWriter, r *http.Request, id, action string) {
	switch action {
	case "revoke":
		view, err := proxykeys.Revoke(id)
		if err != nil {
			httpx.SendJSON(w, 404, map[string]any{"error": err.Error()})
			return
		}
		httpx.SendJSON(w, 200, map[string]any{"ok": true, "item": view})
	case "rotate":
		full, view, err := proxykeys.Rotate(id)
		if err != nil {
			httpx.SendJSON(w, 404, map[string]any{"error": err.Error()})
			return
		}
		httpx.SendJSON(w, 200, map[string]any{"ok": true, "key": full, "item": view})
	case "reset-usage":
		view, err := proxykeys.ResetUsage(id)
		if err != nil {
			httpx.SendJSON(w, 404, map[string]any{"error": err.Error()})
			return
		}
		httpx.SendJSON(w, 200, map[string]any{"ok": true, "item": view})
	default:
		httpx.SendJSON(w, 404, map[string]any{"error": "未知操作"})
	}
}
