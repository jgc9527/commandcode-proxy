// Package agentapi：Agent 专属网关（/agent/v1/*）。
//
// 与代理 API（/v1/*）和控制台管理面（/admin/api/*）完全独立：
//   - 使用 Agent 专属密钥（sk-agt-…）鉴权，由 internal/agentkeys 校验权限、配额与 RPM；
//   - 响应统一为 {ok, data, meta} / {error, meta} 信封，并附带 X-Agent-Request-Id；
//   - 每个请求（含鉴权失败、权限不足、参数错误）都会写入 internal/agentaudit 审计日志。
package agentapi

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"ccp-console/internal/admin"
	"ccp-console/internal/agentaudit"
	"ccp-console/internal/agentkeys"
	"ccp-console/internal/config"
	"ccp-console/internal/handlers"
	"ccp-console/internal/logging"
	"ccp-console/internal/telemetry"
	"ccp-console/internal/upstream"
)

// agentRequestIDRe 匹配单条请求详情路径 /agent/v1/requests/{id}。
var agentRequestIDRe = regexp.MustCompile(`^/agent/v1/requests/([A-Za-z0-9_]+)$`)

// configWriteWhitelist 是 Agent 可通过 POST /agent/v1/config 修改的配置键白名单。
var configWriteWhitelist = map[string]bool{
	"logLevel":               true,
	"webSearch":              true,
	"webSearchTimeoutMs":     true,
	"zdr":                    true,
	"upstreamRetryMax":       true,
	"upstreamRetryBaseMs":    true,
	"modelPlanFilter":        true,
	"modelPlanOverride":      true,
	"dynamicSystemRelocate":  true,
	"cacheBreakpointCap":     true,
	"sessionUUIDNormalize":   true,
	"chatSessionFallback":    true,
	"emptySystemPlaceholder": true,
	"streamIdleMs":           true,
	"nonstreamIdleMs":        true,
	"firstTokenTimeoutMs":    true,
	"maxInflight":            true,
	"requestLogMaxCount":     true,
	"requestLogMaxMb":        true,
	"requestLogBodyMaxKb":    true,
}

// accountFieldGroups 是账号字段分组到具体字段名的映射（用于按密钥数据范围过滤）。
var accountFieldGroups = map[string][]string{
	"basic":      {"loggedIn", "userId", "userName", "keyName", "keyMask", "source", "authenticatedAt"},
	"plan":       {"planName", "planTier", "planStatus"},
	"credits":    {"credits"},
	"usage":      {"usage"},
	"todayUsage": {"todayUsage"},
}

// routeDef 描述一条路由：方法、对应资源/动作与处理函数。
type routeDef struct {
	method   string
	resource string
	action   string
	handler  func(*callCtx)
}

// agentRoutes 是精确路径路由表（/agent/v1/requests/{id} 由正则单独匹配）。
var agentRoutes = map[string][]routeDef{
	"/agent/v1/project": {
		{method: "GET", resource: agentkeys.ResProject, action: "read", handler: handleProject},
	},
	"/agent/v1/overview": {
		{method: "GET", resource: agentkeys.ResProject, action: "read", handler: handleOverview},
	},
	"/agent/v1/account": {
		{method: "GET", resource: agentkeys.ResAccount, action: "read", handler: handleAccount},
	},
	"/agent/v1/models": {
		{method: "GET", resource: agentkeys.ResModels, action: "read", handler: handleModels},
	},
	"/agent/v1/config": {
		{method: "GET", resource: agentkeys.ResConfig, action: "read", handler: handleConfigGet},
		{method: "POST", resource: agentkeys.ResConfig, action: "write", handler: handleConfigPost},
	},
	"/agent/v1/logs": {
		{method: "GET", resource: agentkeys.ResLogs, action: "read", handler: handleLogs},
	},
	"/agent/v1/requests": {
		{method: "GET", resource: agentkeys.ResRequests, action: "read", handler: handleRequestsList},
	},
	"/agent/v1/audit-logs": {
		{method: "GET", resource: agentkeys.ResAudit, action: "read", handler: handleAuditLogs},
	},
}

// statusRecorder 包装 http.ResponseWriter，记录最终状态码与写出字节数（供审计使用）。
type statusRecorder struct {
	http.ResponseWriter
	status int
	bytes  int
}

// WriteHeader 记录首次写出的状态码并透传给底层 ResponseWriter。
func (s *statusRecorder) WriteHeader(code int) {
	if s.status == 0 {
		s.status = code
	}
	s.ResponseWriter.WriteHeader(code)
}

// Write 记录写出字节数；未显式写状态码时按 200 计。
func (s *statusRecorder) Write(b []byte) (int, error) {
	if s.status == 0 {
		s.status = 200
	}
	n, err := s.ResponseWriter.Write(b)
	s.bytes += n
	return n, err
}

// callCtx 是单次 Agent 请求的上下文：处理器通过它写响应并回传审计字段。
type callCtx struct {
	w         http.ResponseWriter
	r         *http.Request
	requestID string
	startTs   int64
	project   string
	access    *agentkeys.Access
	scope     agentaudit.DataScope
	errCode   string
	errMsg    string
	id        string // 路径中的记录 ID（仅 /agent/v1/requests/{id}）
}

// ok 写出成功响应（200），并把 data 放入统一信封。
func (c *callCtx) ok(data any) {
	writeSuccessJSON(c.w, 200, data, c.requestID, c.startTs, c.project)
}

// fail 写出错误响应，同时记录错误码/错误信息供审计日志使用。
func (c *callCtx) fail(status int, code, message string) {
	c.errCode = code
	c.errMsg = message
	writeErrorJSON(c.w, status, errorTypeForStatus(status), code, message, c.requestID, c.startTs, c.project)
}

// errorTypeForStatus 把 HTTP 状态码映射为统一错误信封中的 type 字段。
func errorTypeForStatus(status int) string {
	switch status {
	case 401:
		return "authentication_error"
	case 403:
		return "permission_error"
	case 429:
		return "rate_limit_error"
	case 400:
		return "invalid_request_error"
	case 404:
		return "not_found_error"
	case 405:
		return "method_not_allowed"
	default:
		return "api_error"
	}
}

// newRequestID 生成 Agent 请求 ID：ag_ + 8 字节随机数的 16 位小写 hex。
func newRequestID() string {
	b := make([]byte, 8)
	if _, err := rand.Read(b); err != nil {
		return "ag_" + fmt.Sprintf("%016x", uint64(time.Now().UnixNano()))
	}
	return "ag_" + hex.EncodeToString(b)
}

// writeJSONRaw 序列化并写出 JSON 响应（统一设置内容类型与禁止缓存头）。
func writeJSONRaw(w http.ResponseWriter, status int, payload any) {
	b, err := json.Marshal(payload)
	if err != nil {
		b = []byte(`{"error":{"message":"响应序列化失败","type":"api_error","code":"internal_error"}}`)
		status = 500
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_, _ = w.Write(b)
}

// writeSuccessJSON 写出成功信封：{"ok":true,"data":...,"meta":{...}}。
func writeSuccessJSON(w http.ResponseWriter, status int, data any, requestID string, ts int64, project string) {
	payload := map[string]any{
		"ok":   true,
		"data": data,
		"meta": map[string]any{"requestId": requestID, "ts": ts, "project": project},
	}
	writeJSONRaw(w, status, payload)
}

// writeErrorJSON 写出错误信封：{"error":{"message","type","code"},"meta":{...}}。
func writeErrorJSON(w http.ResponseWriter, status int, errType, code, message, requestID string, ts int64, project string) {
	payload := map[string]any{
		"error": map[string]any{"message": message, "type": errType, "code": code},
		"meta":  map[string]any{"requestId": requestID, "ts": ts, "project": project},
	}
	writeJSONRaw(w, status, payload)
}

// resolveRoute 解析请求路径与方法：返回资源/动作、路径 ID、处理函数以及路径/方法是否匹配。
func resolveRoute(path, method string) (resource, action, id string, handler func(*callCtx), pathKnown, methodOK bool) {
	if m := agentRequestIDRe.FindStringSubmatch(path); m != nil {
		resource = agentkeys.ResRequests
		action = "read"
		id = m[1]
		if method == "GET" {
			return resource, action, id, handleRequestGet, true, true
		}
		return resource, action, id, nil, true, false
	}
	defs, ok := agentRoutes[path]
	if !ok {
		return "", "", "", nil, false, false
	}
	for _, d := range defs {
		if d.method == method {
			return d.resource, d.action, "", d.handler, true, true
		}
	}
	// 路径已知但方法不匹配：沿用首个路由定义的资源/动作，便于审计归类。
	return defs[0].resource, defs[0].action, "", nil, true, false
}

// sanitizeQuery 清洗查询串：去掉 token/key/api_key/authorization 参数并截断到 512 字节。
func sanitizeQuery(raw string) string {
	if raw == "" {
		return ""
	}
	parts := strings.Split(raw, "&")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if p == "" {
			continue
		}
		key := p
		if i := strings.IndexByte(p, '='); i >= 0 {
			key = p[:i]
		}
		if k, err := url.QueryUnescape(key); err == nil {
			key = k
		}
		lk := strings.ToLower(strings.TrimSpace(key))
		if lk == "token" || lk == "key" || lk == "api_key" || lk == "authorization" {
			continue
		}
		out = append(out, p)
	}
	s := strings.Join(out, "&")
	if len(s) > 512 {
		s = s[:512]
	}
	return s
}

// truncateBytes 把字符串按字节数截断（用于审计中的 User-Agent 等长字段）。
func truncateBytes(s string, max int) string {
	if len(s) <= max {
		return s
	}
	return s[:max]
}

// parseTimeParam 解析时间范围参数：Unix 毫秒时间戳、RFC3339 时间字符串或纯日期（本地时区）。
// 空串返回 0（该侧不限）；纯日期作为结束时间（end=true）时取当天 23:59:59.999。
func parseTimeParam(v string, end bool) (int64, error) {
	v = strings.TrimSpace(v)
	if v == "" {
		return 0, nil
	}
	if n, err := strconv.ParseInt(v, 10, 64); err == nil {
		if n < 0 {
			return 0, fmt.Errorf("不能为负数")
		}
		return n, nil
	}
	if t, err := time.Parse(time.RFC3339Nano, v); err == nil {
		return t.UnixMilli(), nil
	}
	if t, err := time.ParseInLocation("2006-01-02", v, time.Local); err == nil {
		if end {
			t = t.Add(24*time.Hour - time.Millisecond)
		}
		return t.UnixMilli(), nil
	}
	return 0, fmt.Errorf("需要毫秒时间戳或 ISO-8601 时间")
}

// Handle 处理 /agent/v1/* 请求：鉴权 → 路由/方法/权限校验 → 执行处理器 → 统一写审计日志。
func Handle(w http.ResponseWriter, r *http.Request) {
	startTs := time.Now().UnixMilli()
	requestID := newRequestID()
	rec := &statusRecorder{ResponseWriter: w}
	projectSlug := config.Get().ProjectSlug

	// 所有响应（含错误）统一附带请求 ID、禁止缓存与 JSON 内容类型。
	rec.Header().Set("X-Agent-Request-Id", requestID)
	rec.Header().Set("Cache-Control", "no-store")
	rec.Header().Set("Content-Type", "application/json; charset=utf-8")

	path := r.URL.Path
	method := r.Method
	resource, action, routeID, handler, pathKnown, methodOK := resolveRoute(path, method)

	ctx := &callCtx{
		w:         rec,
		r:         r,
		requestID: requestID,
		startTs:   startTs,
		project:   projectSlug,
		id:        routeID,
	}

	// 审计相关变量在 defer 中统一落盘，保证任何分支（含提前 return）都会写审计。
	var (
		keyID   string
		keyName string
		keyMask string
	)

	defer func() {
		endTs := time.Now().UnixMilli()
		status := rec.status
		if status == 0 {
			status = 200
		}
		agentaudit.Add(agentaudit.Record{
			ID:           requestID,
			TS:           startTs,
			EndTS:        endTs,
			DurationMs:   endTs - startTs,
			Method:       method,
			Path:         path,
			Query:        sanitizeQuery(r.URL.RawQuery),
			Resource:     resource,
			Action:       action,
			Project:      projectSlug,
			KeyID:        keyID,
			KeyName:      keyName,
			KeyMask:      keyMask,
			ClientIP:     agentkeys.ClientIP(r),
			UserAgent:    truncateBytes(r.UserAgent(), 200),
			Status:       status,
			OK:           status >= 200 && status < 300,
			Result:       agentaudit.ResultForStatus(status),
			ErrorCode:    ctx.errCode,
			ErrorMessage: ctx.errMsg,
			DataScope:    ctx.scope,
			BytesOut:     rec.bytes,
		})
	}()

	// 1) 鉴权：无论路由是否已知，都先校验密钥（未鉴权请求先得到 401/429）。
	token := agentkeys.TokenFromRequest(r)
	access, authErr := agentkeys.Authorize(token, agentkeys.ClientIP(r))
	if authErr != nil {
		if authErr.RetryAfter > 0 {
			rec.Header().Set("Retry-After", strconv.Itoa(authErr.RetryAfter))
		}
		keyMask = agentkeys.MaskToken(token)
		errType := authErr.Type
		if errType == "" {
			errType = errorTypeForStatus(authErr.Status)
		}
		ctx.errCode = authErr.Code
		ctx.errMsg = authErr.Message
		writeErrorJSON(rec, authErr.Status, errType, authErr.Code, authErr.Message, requestID, startTs, projectSlug)
		return
	}
	ctx.access = access
	keyID, keyName, keyMask = access.KeyID, access.Name, access.Mask

	// 2) 路由校验：未知路径 404，已知路径但方法不匹配 405。
	if !pathKnown {
		ctx.fail(404, "not_found", "接口不存在")
		return
	}
	if !methodOK || handler == nil {
		ctx.fail(405, "method_not_allowed", "不支持的请求方法："+method)
		return
	}

	// 3) 权限校验：资源/动作权限 + 项目范围（对所有资源生效）。
	if code, msg := access.Allows(resource, action, projectSlug); code != "" {
		ctx.fail(403, code, msg)
		return
	}
	if !access.AllowsProject(projectSlug) {
		if projectSlug == "" {
			ctx.fail(403, "project_not_allowed", "该 Agent 密钥仅允许访问指定项目，请指定项目标识。")
		} else {
			ctx.fail(403, "project_not_allowed", fmt.Sprintf("该 Agent 密钥无权访问项目 %s。", projectSlug))
		}
		return
	}

	// 4) 初始化数据范围并执行处理器。
	ctx.scope = agentaudit.DataScope{
		Resource:      resource,
		MaxRows:       access.EffectiveMaxRows(),
		IncludeBodies: access.Permissions.Data.IncludeBodies,
	}
	handler(ctx)
}

// filterAccountFields 按允许的字段分组过滤账号信息，只保留源 map 中存在的键。
func filterAccountFields(src any, allowed map[string]bool) map[string]any {
	out := map[string]any{}
	m, ok := src.(map[string]any)
	if !ok {
		return out
	}
	for group, keys := range accountFieldGroups {
		if !allowed[group] {
			continue
		}
		for _, k := range keys {
			if v, exists := m[k]; exists {
				out[k] = v
			}
		}
	}
	return out
}

// handleProject GET /agent/v1/project：返回精简的项目总览（项目标识、模型、请求数、账号摘要等）。
func handleProject(ctx *callCtx) {
	ov := admin.OverviewPayload()
	sum := admin.AccountSummary()

	// 账号仅返回四项摘要，存在才放。
	account := map[string]any{}
	for _, k := range []string{"loggedIn", "userName", "planName", "planTier"} {
		if v, ok := sum[k]; ok {
			account[k] = v
		}
	}

	// 上游仅返回 host/ok/version。
	up := map[string]any{}
	if m, ok := ov["upstream"].(map[string]any); ok {
		for _, k := range []string{"host", "ok", "version"} {
			if v, exists := m[k]; exists {
				up[k] = v
			}
		}
	}

	// 功能开关摘要。
	features := map[string]any{}
	for _, k := range []string{"webSearch", "zdr", "logLevel"} {
		if v, exists := ov[k]; exists {
			features[k] = v
		}
	}

	ctx.ok(map[string]any{
		"projectSlug": ctx.project,
		"version":     ov["version"],
		"uptimeMs":    ov["uptimeMs"],
		"models":      ov["models"],
		"requests":    ov["requests"],
		"accessKeys":  ov["accessKeys"],
		"account":     account,
		"upstream":    up,
		"features":    features,
	})
}

// handleOverview GET /agent/v1/overview：返回总览载荷；无 account 读权限时移除 account 字段，
// 有权限时按密钥的账号字段范围过滤。
func handleOverview(ctx *callCtx) {
	ov := admin.OverviewPayload()
	perm, hasAccount := ctx.access.Permissions.Resources[agentkeys.ResAccount]
	if hasAccount && perm.Read {
		if acc, exists := ov["account"]; exists {
			ov["account"] = filterAccountFields(acc, ctx.access.EffectiveAccountFields())
		}
	} else {
		delete(ov, "account")
	}
	ctx.ok(ov)
}

// handleAccount GET /agent/v1/account：按密钥的账号字段范围过滤账号摘要。
func handleAccount(ctx *callCtx) {
	sum := admin.AccountSummary()
	ctx.ok(filterAccountFields(sum, ctx.access.EffectiveAccountFields()))
}

// handleModels GET /agent/v1/models：复用管理面模型目录载荷（支持 plan/available 查询参数）。
func handleModels(ctx *callCtx) {
	payload := admin.BuildModelsPayload(ctx.r.URL.Query())
	// 记录实际返回的模型条数，供审计日志的 dataScope.returned 使用。
	if models, ok := payload["models"].([]handlers.AnnotatedModel); ok {
		ctx.scope.Returned = len(models)
	}
	ctx.ok(payload)
}

// handleConfigGet GET /agent/v1/config：返回配置快照，按密钥允许的配置键过滤 values/sources 等。
func handleConfigGet(ctx *callCtx) {
	snap := config.Snapshot()

	values := map[string]any{}
	if raw, ok := snap["values"].(map[string]any); ok {
		for k, v := range raw {
			if ctx.access.AllowsConfigKey(k) {
				values[k] = v
			}
		}
	}

	sources := map[string]string{}
	if raw, ok := snap["sources"].(map[string]string); ok {
		for k, v := range raw {
			if ctx.access.AllowsConfigKey(k) {
				sources[k] = v
			}
		}
	}

	envCovered := []string{}
	if raw, ok := snap["envCovered"].([]string); ok {
		for _, k := range raw {
			if ctx.access.AllowsConfigKey(k) {
				envCovered = append(envCovered, k)
			}
		}
	}

	restartRequired := []string{}
	if raw, ok := snap["restartRequired"].([]string); ok {
		for _, k := range raw {
			if ctx.access.AllowsConfigKey(k) {
				restartRequired = append(restartRequired, k)
			}
		}
	}

	data := map[string]any{
		"values":          values,
		"sources":         sources,
		"envCovered":      envCovered,
		"restartRequired": restartRequired,
	}
	for _, k := range []string{"parseError", "configFile", "adminTokenSet", "adminTokenSource"} {
		if v, ok := snap[k]; ok {
			data[k] = v
		}
	}
	ctx.ok(data)
}

// handleConfigPost POST /agent/v1/config：按白名单与密钥配置键范围修改配置。
func handleConfigPost(ctx *callCtx) {
	body, err := io.ReadAll(io.LimitReader(ctx.r.Body, 1<<20+1))
	if err != nil || len(body) > 1<<20 {
		ctx.fail(400, "invalid_request", "请求体必须是不超过 1MB 的 JSON 对象")
		return
	}
	var raw any
	if err := json.Unmarshal(body, &raw); err != nil {
		ctx.fail(400, "invalid_request", "需要 JSON 对象")
		return
	}
	patch, ok := raw.(map[string]any)
	if !ok || len(patch) == 0 {
		ctx.fail(400, "invalid_request", "需要非空 JSON 对象")
		return
	}

	// 先按字典序完整校验所有键，任一键不允许则整体拒绝、不应用任何修改。
	keys := make([]string, 0, len(patch))
	for k := range patch {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		if !configWriteWhitelist[k] || !ctx.access.AllowsConfigKey(k) {
			ctx.fail(403, "scope_violation", fmt.Sprintf("配置键 %s 不在该 Agent 密钥允许修改的范围内。", k))
			return
		}
	}

	res := config.Update(patch)
	if res.OK {
		appliedKeys := make([]string, 0, len(res.Applied))
		for k := range res.Applied {
			appliedKeys = append(appliedKeys, k)
		}
		sort.Strings(appliedKeys)
		for _, k := range appliedKeys {
			if strings.HasPrefix(k, "requestLog") {
				telemetry.ApplyLimits()
				break
			}
		}
		upstream.ScheduleVersionRefresh()
		logging.Log("info", "Config updated via agent", map[string]any{"fields": appliedKeys, "keyId": ctx.access.KeyID})
		ctx.ok(res)
		return
	}

	// 校验失败：按字典序拼接拒绝原因，形如「配置校验失败：logLevel: 需要 ...」。
	rejKeys := make([]string, 0, len(res.Rejected))
	for k := range res.Rejected {
		rejKeys = append(rejKeys, k)
	}
	sort.Strings(rejKeys)
	parts := make([]string, 0, len(rejKeys))
	for _, k := range rejKeys {
		parts = append(parts, k+": "+res.Rejected[k])
	}
	ctx.fail(400, "config_update_rejected", "配置校验失败："+strings.Join(parts, "；"))
}

// handleLogs GET /agent/v1/logs：按级别/游标/条数查询日志，按密钥日志级别范围过滤。
func handleLogs(ctx *callCtx) {
	q := ctx.r.URL.Query()
	maxRows := ctx.access.EffectiveMaxRows()

	limit := 100
	if maxRows < limit {
		limit = maxRows
	}
	if v := q.Get("limit"); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			limit = n
		}
	}
	if limit > maxRows {
		limit = maxRows
	}
	if limit < 1 {
		limit = 1
	}

	before := int64(0)
	hasBefore := false
	if v := q.Get("before"); v != "" {
		if n, err := strconv.ParseInt(v, 10, 64); err == nil {
			before = n
			hasBefore = true
		}
	}

	level := strings.TrimSpace(q.Get("level"))
	if level != "" && level != "all" && !ctx.access.AllowsLogLevel(level) {
		ctx.fail(403, "scope_violation", fmt.Sprintf("该 Agent 密钥无权读取 %s 级别的日志。", level))
		return
	}

	items := logging.Query(level, limit, before, hasBefore)
	if len(ctx.access.Permissions.Data.LogLevels) > 0 {
		filtered := make([]logging.Entry, 0, len(items))
		for _, e := range items {
			if ctx.access.AllowsLogLevel(e.Level) {
				filtered = append(filtered, e)
			}
		}
		items = filtered
	}

	ctx.scope.MaxRows = maxRows
	ctx.scope.Returned = len(items)
	ctx.ok(map[string]any{
		"items": items,
		"seq":   logging.RingSeqNow(),
		"cap":   logging.RingCap,
		"level": config.Get().LogLevel,
	})
}

// handleRequestsList GET /agent/v1/requests：查询请求记录摘要列表（支持时间范围、游标与过滤条件）。
func handleRequestsList(ctx *callCtx) {
	q := ctx.r.URL.Query()
	maxRows := ctx.access.EffectiveMaxRows()

	limit := 100
	if maxRows < limit {
		limit = maxRows
	}
	if v := q.Get("limit"); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			limit = n
		}
	}
	if limit > maxRows {
		limit = maxRows
	}
	if limit > 500 {
		limit = 500
	}
	if limit < 1 {
		limit = 1
	}

	from, err := parseTimeParam(q.Get("from"), false)
	if err != nil {
		ctx.fail(400, "invalid_request", "无效的 from 参数："+err.Error())
		return
	}
	to, err := parseTimeParam(q.Get("to"), true)
	if err != nil {
		ctx.fail(400, "invalid_request", "无效的 to 参数："+err.Error())
		return
	}
	if from > 0 && to > 0 && from > to {
		ctx.fail(400, "invalid_request", "from 不能晚于 to")
		return
	}

	items, total := telemetry.Query(telemetry.QueryOpts{
		Protocol: q.Get("protocol"),
		Outcome:  q.Get("outcome"),
		Model:    q.Get("model"),
		Q:        q.Get("q"),
		Before:   q.Get("before"),
		Limit:    limit,
		From:     from,
		To:       to,
	})
	ctx.scope.Returned = len(items)
	ctx.ok(map[string]any{"items": items, "total": total})
}

// handleRequestGet GET /agent/v1/requests/{id}：返回单条请求记录详情，脱敏密钥并按权限裁剪正文。
func handleRequestGet(ctx *callCtx) {
	rec, ok := telemetry.Get(ctx.id)
	if !ok {
		ctx.fail(404, "not_found", "请求记录不存在（可能已被新记录或容量限制淘汰）")
		return
	}
	b, err := json.Marshal(rec)
	if err != nil {
		ctx.fail(500, "internal_error", "请求记录序列化失败")
		return
	}
	var m map[string]any
	if err := json.Unmarshal(b, &m); err != nil {
		ctx.fail(500, "internal_error", "请求记录序列化失败")
		return
	}
	// 永不返回密钥明文。
	delete(m, "apiKey")
	delete(m, "upstreamKey")
	// 未授予 includeBodies 时删除请求体/响应体及其截断标记。
	if !ctx.access.Permissions.Data.IncludeBodies {
		delete(m, "requestBody")
		delete(m, "responseBody")
		delete(m, "requestBodyTruncated")
		delete(m, "responseBodyTruncated")
	}
	ctx.ok(m)
}

// handleAuditLogs GET /agent/v1/audit-logs：查询 Agent 审计日志（支持密钥/资源/结果/时间等过滤）。
func handleAuditLogs(ctx *callCtx) {
	q := ctx.r.URL.Query()
	maxRows := ctx.access.EffectiveMaxRows()

	limit := 100
	if maxRows < limit {
		limit = maxRows
	}
	if v := q.Get("limit"); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			limit = n
		}
	}
	if limit > maxRows {
		limit = maxRows
	}
	if limit < 1 {
		limit = 1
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

	from, err := parseTimeParam(q.Get("from"), false)
	if err != nil {
		ctx.fail(400, "invalid_request", "无效的 from 参数："+err.Error())
		return
	}
	to, err := parseTimeParam(q.Get("to"), true)
	if err != nil {
		ctx.fail(400, "invalid_request", "无效的 to 参数："+err.Error())
		return
	}
	if from > 0 && to > 0 && from > to {
		ctx.fail(400, "invalid_request", "from 不能晚于 to")
		return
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
	ctx.scope.MaxRows = maxRows
	ctx.scope.Returned = len(items)
	ctx.ok(map[string]any{"items": items, "total": total})
}
