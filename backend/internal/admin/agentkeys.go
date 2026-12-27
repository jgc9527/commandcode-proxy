// agentkeys.go：Agent 专属密钥（sk-agt-…）与 Agent 审计日志的管理面 API。
//
// 完整密钥只在创建 / 轮换的响应里返回一次；列表与详情只给安全视图（无哈希、无完整密钥）。
// 所有接口要求控制台登录，变更型请求由 routes.go 统一做 Origin 同源校验。
package admin

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strconv"

	"ccp-console/internal/agentaudit"
	"ccp-console/internal/agentkeys"
	"ccp-console/internal/config"
	"ccp-console/internal/httpx"
)

// parseAgentPermissions 把请求体中的 permissions 解析为 agentkeys.Permissions（nil 视为空权限）。
func parseAgentPermissions(v any) (agentkeys.Permissions, bool) {
	var p agentkeys.Permissions
	if v == nil {
		return p, true
	}
	b, err := json.Marshal(v)
	if err != nil {
		return p, false
	}
	if err := json.Unmarshal(b, &p); err != nil {
		return p, false
	}
	return p, true
}

// parseAgentLimits 把请求体中的 limits 解析为 agentkeys.Limits（nil 视为零值）。
func parseAgentLimits(v any) (agentkeys.Limits, bool) {
	var l agentkeys.Limits
	if v == nil {
		return l, true
	}
	b, err := json.Marshal(v)
	if err != nil {
		return l, false
	}
	if err := json.Unmarshal(b, &l); err != nil {
		return l, false
	}
	return l, true
}

// writeAgentKeyError 把 agentkeys 包的错误映射为 HTTP 响应：ErrNotFound→404，ValidationError→400，其它→500。
func writeAgentKeyError(w http.ResponseWriter, err error) {
	var verr *agentkeys.ValidationError
	switch {
	case errors.Is(err, agentkeys.ErrNotFound):
		httpx.SendJSON(w, 404, map[string]any{"error": "Agent 密钥不存在"})
	case errors.As(err, &verr):
		httpx.SendJSON(w, 400, map[string]any{"error": err.Error()})
	default:
		httpx.SendJSON(w, 500, map[string]any{"error": err.Error()})
	}
}

// handleAgentKeysList GET /admin/api/agent-keys：列出全部 Agent 密钥视图与统计信息。
func handleAgentKeysList(w http.ResponseWriter, r *http.Request) {
	count, active := agentkeys.Summary()
	httpx.SendJSON(w, 200, map[string]any{
		"items":       agentkeys.List(),
		"count":       count,
		"active":      active,
		"projectSlug": config.Get().ProjectSlug,
	})
}

// handleAgentKeyCreate POST /admin/api/agent-keys {name, permissions, limits}：创建 Agent 密钥。
func handleAgentKeyCreate(w http.ResponseWriter, r *http.Request) {
	body, err := readJSON(r)
	if err != nil {
		httpx.SendJSON(w, 400, map[string]any{"error": "需要 JSON 对象"})
		return
	}
	name, _ := body["name"].(string)
	perms := agentkeys.Permissions{}
	if v, ok := body["permissions"]; ok {
		p, ok2 := parseAgentPermissions(v)
		if !ok2 {
			httpx.SendJSON(w, 400, map[string]any{"error": "permissions 格式不正确"})
			return
		}
		perms = p
	}
	limits := agentkeys.Limits{}
	if v, ok := body["limits"]; ok {
		l, ok2 := parseAgentLimits(v)
		if !ok2 {
			httpx.SendJSON(w, 400, map[string]any{"error": "limits 格式不正确"})
			return
		}
		limits = l
	}
	full, view, err := agentkeys.Create(name, perms, limits)
	if err != nil {
		var verr *agentkeys.ValidationError
		if errors.As(err, &verr) {
			httpx.SendJSON(w, 400, map[string]any{"error": err.Error()})
			return
		}
		httpx.SendJSON(w, 500, map[string]any{"error": "创建 Agent 密钥失败：" + err.Error()})
		return
	}
	httpx.SendJSON(w, 200, map[string]any{"ok": true, "key": full, "item": view})
}

// handleAgentKeyGet GET /admin/api/agent-keys/{id}：返回单个 Agent 密钥的安全视图。
func handleAgentKeyGet(w http.ResponseWriter, r *http.Request, id string) {
	view, ok := agentkeys.Get(id)
	if !ok {
		httpx.SendJSON(w, 404, map[string]any{"error": "Agent 密钥不存在"})
		return
	}
	httpx.SendJSON(w, 200, map[string]any{"item": view})
}

// handleAgentKeyUpdate PUT /admin/api/agent-keys/{id}：更新名称 / 权限 / 限制（未提供的字段保持不变）。
func handleAgentKeyUpdate(w http.ResponseWriter, r *http.Request, id string) {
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
	var perms *agentkeys.Permissions
	if v, ok := body["permissions"]; ok {
		p, ok2 := parseAgentPermissions(v)
		if !ok2 {
			httpx.SendJSON(w, 400, map[string]any{"error": "permissions 格式不正确"})
			return
		}
		perms = &p
	}
	var limits *agentkeys.Limits
	if v, ok := body["limits"]; ok {
		l, ok2 := parseAgentLimits(v)
		if !ok2 {
			httpx.SendJSON(w, 400, map[string]any{"error": "limits 格式不正确"})
			return
		}
		limits = &l
	}
	view, err := agentkeys.Update(id, name, perms, limits)
	if err != nil {
		writeAgentKeyError(w, err)
		return
	}
	httpx.SendJSON(w, 200, map[string]any{"ok": true, "item": view})
}

// handleAgentKeyDelete DELETE /admin/api/agent-keys/{id}：永久删除 Agent 密钥。
func handleAgentKeyDelete(w http.ResponseWriter, r *http.Request, id string) {
	if err := agentkeys.Remove(id); err != nil {
		writeAgentKeyError(w, err)
		return
	}
	httpx.SendJSON(w, 200, map[string]any{"ok": true})
}

// handleAgentKeyAction POST /admin/api/agent-keys/{id}/{revoke|rotate|reset-usage}：撤销 / 轮换 / 重置用量。
func handleAgentKeyAction(w http.ResponseWriter, r *http.Request, id, action string) {
	switch action {
	case "revoke":
		view, err := agentkeys.Revoke(id)
		if err != nil {
			writeAgentKeyError(w, err)
			return
		}
		httpx.SendJSON(w, 200, map[string]any{"ok": true, "item": view})
	case "rotate":
		full, view, err := agentkeys.Rotate(id)
		if err != nil {
			writeAgentKeyError(w, err)
			return
		}
		httpx.SendJSON(w, 200, map[string]any{"ok": true, "key": full, "item": view})
	case "reset-usage":
		view, err := agentkeys.ResetUsage(id)
		if err != nil {
			writeAgentKeyError(w, err)
			return
		}
		httpx.SendJSON(w, 200, map[string]any{"ok": true, "item": view})
	default:
		httpx.SendJSON(w, 404, map[string]any{"error": "未知操作"})
	}
}

// handleAgentAudit GET /admin/api/agent-audit：按条件查询 Agent 审计日志（倒序返回）。
func handleAgentAudit(w http.ResponseWriter, r *http.Request, q url.Values) {
	from, err := parseTimeParam(q.Get("from"), false)
	if err != nil {
		httpx.SendJSON(w, 400, map[string]any{"error": "无效的 from 参数：" + err.Error()})
		return
	}
	to, err := parseTimeParam(q.Get("to"), true)
	if err != nil {
		httpx.SendJSON(w, 400, map[string]any{"error": "无效的 to 参数：" + err.Error()})
		return
	}
	if from > 0 && to > 0 && from > to {
		httpx.SendJSON(w, 400, map[string]any{"error": "from 不能晚于 to"})
		return
	}
	limit := 100
	if v := q.Get("limit"); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			limit = n
		}
	}
	if limit <= 0 {
		limit = 100
	}
	if limit > 500 {
		limit = 500
	}
	before := int64(0)
	if v := q.Get("before"); v != "" {
		if n, err := strconv.ParseInt(v, 10, 64); err == nil {
			before = n
		}
	}
	status := 0
	if v := q.Get("status"); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			status = n
		}
	}
	items, total := agentaudit.Query(agentaudit.QueryOpts{
		KeyID:    q.Get("keyId"),
		Resource: q.Get("resource"),
		Action:   q.Get("action"),
		Result:   q.Get("result"),
		Project:  q.Get("project"),
		Q:        q.Get("q"),
		Status:   status,
		From:     from,
		To:       to,
		Before:   before,
		Limit:    limit,
	})
	httpx.SendJSON(w, 200, map[string]any{"items": items, "total": total})
}
