// admin/routes.go 对应 admin/routes.mjs：管理面 API（/admin/api/*）。
package admin

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"ccp-console/internal/account"
	"ccp-console/internal/config"
	"ccp-console/internal/handlers"
	"ccp-console/internal/httpx"
	"ccp-console/internal/keystore"
	"ccp-console/internal/logging"
	"ccp-console/internal/plan"
	"ccp-console/internal/proxykeys"
	"ccp-console/internal/state"
	"ccp-console/internal/telemetry"
	"ccp-console/internal/update"
	"ccp-console/internal/upstream"
)

const maxSSE = 32

var (
	sseClients     atomic.Int64
	reqIDRe        = regexp.MustCompile(`^/admin/api/requests/([A-Za-z0-9_]+)$`)
	keyHashRe      = regexp.MustCompile(`^/admin/api/keys/([a-f0-9]{8,16})$`)
	accessKeyRe    = regexp.MustCompile(`^/admin/api/access-keys/(ak_[a-f0-9]{8})$`)
	accessKeyActRe = regexp.MustCompile(`^/admin/api/access-keys/(ak_[a-f0-9]{8})/(revoke|rotate|reset-usage)$`)
	agentKeyRe     = regexp.MustCompile(`^/admin/api/agent-keys/(agk_[a-f0-9]{8})$`)
	agentKeyActRe  = regexp.MustCompile(`^/admin/api/agent-keys/(agk_[a-f0-9]{8})/(revoke|rotate|reset-usage)$`)
)

func rssMB() int {
	var m runtime.MemStats
	runtime.ReadMemStats(&m)
	return int(m.Sys / 1048576)
}

func upstreamProxyLabel() string {
	cfg := config.Get()
	if cfg.UpstreamProxy != "" {
		return upstream.RedactProxyURL(cfg.UpstreamProxy)
	}
	return "直连"
}

func hostOf(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return raw
	}
	return u.Host
}

// OverviewPayload 构造 /admin/api/overview 与 SSE metrics 帧。
func OverviewPayload() map[string]any {
	cfg := config.Get()
	ws := telemetry.Window()
	tokToday := telemetry.TodayTokens()
	// 绑定 Command Code 账号后，后台低频预热官方用量（缺失或超过 60s 才刷新，不阻塞本次响应），
	// 让总览页能展示「今日 / 本账期」官方 token 用量。
	if cfg.APIKey != "" {
		account.WarmAfter(cfg.APIKey, 60_000)
	}
	cat := handlers.GetModelCatalog()
	vs := upstream.VersionState()
	proxyErr := upstream.ValidateUpstreamProxy()
	now := time.Now().UnixMilli()
	modelCount := len(handlers.BuiltinModels)
	modelVersion := any(nil)
	modelFetched := any(nil)
	modelSource := "builtin"
	if cfg.UseProviderModels {
		modelSource = "builtin"
	} else {
		modelSource = "builtin-off"
	}
	if cat != nil {
		modelCount = len(cat.Models)
		modelVersion = cat.Version
		modelFetched = cat.FetchedAt
		modelSource = "provider"
	}
	var versionChecked any = nil
	if v, ok := vs["lastCheckedAt"]; ok && v != nil {
		versionChecked = v
	}
	var versionSource any = nil
	if v, ok := vs["source"]; ok && v != nil {
		versionSource = v
	} else if pinned, _ := vs["pinned"].(bool); pinned {
		versionSource = "pinned"
	}
	versionError := vs["lastError"]
	ok := proxyErr == nil && versionError == nil
	return map[string]any{
		"ts": now, "version": config.AppVersion,
		"uptimeMs": now - config.StartedAt(), "rssMB": rssMB(),
		"inflight": state.GetInflight(), "maxInflight": cfg.MaxInflight,
		"rps": ws.RPS, "rpm": ws.RPM, "req1m": ws.Req1m, "errorRate1m": ws.ErrorRate1m, "p50Ms": ws.P50Ms,
		"tokens1m": ws.Tokens1m, "tokensIn1m": ws.TokensIn1m, "tokensOut1m": ws.TokensOut1m, "cachedTokens1m": ws.Cached1m,
		"tokens": map[string]any{
			"today":    map[string]any{"inputTokens": tokToday.InputTokens, "outputTokens": tokToday.OutputTokens, "cachedTokens": tokToday.CachedTokens, "totalTokens": tokToday.TotalTokens, "requests": tokToday.Requests},
			"dayStart": dayStartMs(),
		},
		"spark":               ws.Spark,
		"sparkTokens":         ws.SparkTokens,
		"retry":               map[string]any{"rewinds": state.RetryRewinds(), "recovered": state.RetryRecovered()},
		"consecutiveTimeouts": state.GetConsecutiveTimeouts(),
		"upstream": map[string]any{
			"base": cfg.APIBase, "host": hostOf(cfg.APIBase), "version": vs["version"],
			"versionSource": versionSource, "versionCheckedAt": versionChecked, "versionError": versionError,
			"ok": ok, "proxy": upstreamProxyLabel(),
		},
		"models": map[string]any{
			"count": modelCount, "version": modelVersion, "source": modelSource,
			"fetchedAt": modelFetched, "refreshIntervalMs": cfg.ModelRefreshIntervalMs,
		},
		"requests": telemetry.Count(), "keys": keystore.Count(),
		"webSearch": cfg.WebSearch, "zdr": cfg.ZDR, "logLevel": cfg.LogLevel,
		"accessKeys": accessKeysOverview(),
		"account":    AccountSummary(),
	}
}

func readJSON(r *http.Request) (map[string]any, error) {
	body, err := io.ReadAll(io.LimitReader(r.Body, 1<<20+1))
	if err != nil {
		return nil, err
	}
	if len(body) > 1<<20 {
		return nil, fmt.Errorf("too large")
	}
	if len(body) == 0 {
		return map[string]any{}, nil
	}
	var v any
	if err := json.Unmarshal(body, &v); err != nil {
		return nil, fmt.Errorf("Invalid JSON body")
	}
	m, ok := v.(map[string]any)
	if !ok {
		return nil, fmt.Errorf("Invalid JSON body")
	}
	return m, nil
}

// Handle 处理 /admin/api/* 请求。
func Handle(w http.ResponseWriter, r *http.Request, u *url.URL) {
	path := u.Path
	method := r.Method
	w.Header().Set("Cache-Control", "no-store")

	// ── 登录 / 会话（无需认证） ──
	if path == "/admin/api/session" {
		switch method {
		case "POST":
			if !SameOrigin(r) {
				httpx.SendJSON(w, 403, map[string]any{"error": "跨站请求被拒绝"})
				return
			}
			body, _ := readJSON(r)
			token, _ := body["token"].(string)
			ok, sid, status, errMsg := Login(token, ClientIP(r))
			if !ok {
				logging.Log("warn", "Admin login failed", map[string]any{"ip": ClientIP(r)})
				httpx.SendJSON(w, status, map[string]any{"error": errMsg})
				return
			}
			w.Header().Set("Set-Cookie", SessionCookie(sid))
			logging.Log("info", "Admin login", map[string]any{"ip": ClientIP(r)})
			httpx.SendJSON(w, 200, map[string]any{"ok": true})
		case "GET":
			httpx.SendJSON(w, 200, map[string]any{
				"authenticated": IsAuthed(r), "version": config.AppVersion,
				"startedAt": config.StartedAt(), "uiBuild": "",
			})
		case "DELETE":
			Logout(r)
			w.Header().Set("Set-Cookie", ClearCookie())
			httpx.SendJSON(w, 200, map[string]any{"ok": true})
		default:
			httpx.SendJSON(w, 405, map[string]any{"error": "Method Not Allowed"})
		}
		return
	}

	// ── Command Code 账号回调（无需控制台认证：由 commandcode.ai 浏览器跳转 / Studio 表单提交触发，凭一次性 state 校验） ──
	if path == "/admin/api/account/callback" && (method == "GET" || method == "POST") {
		ServeCallback(w, r)
		return
	}

	if !IsAuthed(r) {
		httpx.SendJSON(w, 401, map[string]any{"error": "未登录或会话已过期"})
		return
	}
	mutating := method != "GET" && method != "HEAD" && method != "OPTIONS"
	if mutating && !SameOrigin(r) {
		httpx.SendJSON(w, 403, map[string]any{"error": "跨站请求被拒绝"})
		return
	}

	q := u.Query()
	switch {
	case path == "/admin/api/account" && method == "GET":
		httpx.SendJSON(w, 200, AccountSummary())
	case path == "/admin/api/account" && method == "DELETE":
		handleAccountUnlink(w, r)
	case path == "/admin/api/account/start" && method == "POST":
		handleAccountStart(w, r)
	case path == "/admin/api/account/status" && method == "GET":
		handleAccountStatus(w, r)
	case path == "/admin/api/account/details" && method == "GET":
		handleAccountDetails(w, r)
	case path == "/admin/api/account/cancel" && method == "POST":
		handleAccountCancel(w, r)
	case path == "/admin/api/account/token" && method == "POST":
		handleAccountToken(w, r)
	case path == "/admin/api/overview" && method == "GET":
		httpx.SendJSON(w, 200, OverviewPayload())
	case path == "/admin/api/events" && method == "GET":
		handleEvents(w, r)
	case path == "/admin/api/requests" && method == "GET":
		limit := 100
		if v := q.Get("limit"); v != "" {
			fmt.Sscanf(v, "%d", &limit)
		}
		if limit > 500 {
			limit = 500
		}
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
		items, total := telemetry.Query(telemetry.QueryOpts{
			Protocol: q.Get("protocol"), Outcome: q.Get("outcome"), Model: q.Get("model"), Q: q.Get("q"), Before: q.Get("before"), Limit: limit,
			From: from, To: to,
		})
		httpx.SendJSON(w, 200, map[string]any{"items": items, "total": total})
	case path == "/admin/api/requests/stats" && method == "GET":
		httpx.SendJSON(w, 200, telemetry.Stats())
	case reqIDRe.MatchString(path) && method == "GET":
		m := reqIDRe.FindStringSubmatch(path)
		rec, ok := telemetry.Get(m[1])
		if !ok {
			httpx.SendJSON(w, 404, map[string]any{"error": "请求记录不存在（可能已被新记录或容量限制淘汰）"})
			return
		}
		httpx.SendJSON(w, 200, rec)
	case path == "/admin/api/update" && method == "GET":
		handleUpdateInfo(w, r)
	case path == "/admin/api/update/status" && method == "GET":
		handleUpdateStatus(w, r)
	case path == "/admin/api/update/apply" && method == "POST":
		handleUpdateApply(w, r)
	case path == "/admin/api/update/ack" && method == "POST":
		handleUpdateAck(w, r)
	case path == "/admin/api/access-keys" && method == "GET":
		handleAccessKeysList(w, r)
	case path == "/admin/api/access-keys" && method == "POST":
		handleAccessKeyCreate(w, r)
	case accessKeyActRe.MatchString(path) && method == "POST":
		m := accessKeyActRe.FindStringSubmatch(path)
		handleAccessKeyAction(w, r, m[1], m[2])
	case accessKeyRe.MatchString(path):
		m := accessKeyRe.FindStringSubmatch(path)
		switch method {
		case "GET":
			handleAccessKeyGet(w, r, m[1])
		case "PUT":
			handleAccessKeyUpdate(w, r, m[1])
		case "DELETE":
			handleAccessKeyDelete(w, r, m[1])
		default:
			httpx.SendJSON(w, 405, map[string]any{"error": "Method Not Allowed"})
		}
	case path == "/admin/api/agent-keys" && method == "GET":
		handleAgentKeysList(w, r)
	case path == "/admin/api/agent-keys" && method == "POST":
		handleAgentKeyCreate(w, r)
	case path == "/admin/api/agent-audit" && method == "GET":
		handleAgentAudit(w, r, q)
	case agentKeyActRe.MatchString(path) && method == "POST":
		m := agentKeyActRe.FindStringSubmatch(path)
		handleAgentKeyAction(w, r, m[1], m[2])
	case agentKeyRe.MatchString(path):
		m := agentKeyRe.FindStringSubmatch(path)
		switch method {
		case "GET":
			handleAgentKeyGet(w, r, m[1])
		case "PUT":
			handleAgentKeyUpdate(w, r, m[1])
		case "DELETE":
			handleAgentKeyDelete(w, r, m[1])
		default:
			httpx.SendJSON(w, 405, map[string]any{"error": "Method Not Allowed"})
		}
	case path == "/admin/api/keys" && method == "GET":
		cfg := config.Get()
		httpx.SendJSON(w, 200, map[string]any{"items": keystore.List(), "maxInflight": cfg.MaxInflight})
	case keyHashRe.MatchString(path) && method == "DELETE":
		m := keyHashRe.FindStringSubmatch(path)
		key, ok := keystore.Reset(m[1])
		if !ok {
			httpx.SendJSON(w, 404, map[string]any{"error": "未找到该密钥状态"})
			return
		}
		logging.Log("info", "Key state reset via admin", map[string]any{"keyPrefix": key})
		httpx.SendJSON(w, 200, map[string]any{"ok": true})
	case path == "/admin/api/models" && method == "GET":
		httpx.SendJSON(w, 200, BuildModelsPayload(q))
	case path == "/admin/api/models/refresh" && method == "POST":
		apiKey := ""
		if m := regexp.MustCompile(`user_[a-zA-Z0-9_-]+`).FindString(r.Header.Get("Authorization")); m != "" {
			apiKey = m
		}
		if apiKey == "" {
			apiKey = config.Get().APIKey
		}
		handlers.RefreshModelsNow(apiKey)
		cat := handlers.GetModelCatalog()
		source := "builtin"
		var version any = nil
		var fetchedAt any = nil
		count := len(handlers.BuiltinModels)
		if cat != nil {
			source = "provider"
			version = cat.Version
			fetchedAt = cat.FetchedAt
			count = len(cat.Models)
		}
		httpx.SendJSON(w, 200, map[string]any{"ok": handlers.CatalogError() == "", "error": catalogErrorValue(), "source": source, "version": version, "fetchedAt": fetchedAt, "count": count})
	case path == "/admin/api/config" && method == "GET":
		httpx.SendJSON(w, 200, config.Snapshot())
	case path == "/admin/api/config" && method == "PUT":
		body, err := readJSON(r)
		if err != nil {
			httpx.SendJSON(w, 400, map[string]any{"error": "需要 JSON 对象"})
			return
		}
		result := config.Update(body)
		if result.FingerprintChanged {
			keystore.Clear()
		}
		if result.OK {
			for k := range result.Applied {
				if strings.HasPrefix(k, "requestLog") {
					telemetry.ApplyLimits()
					break
				}
			}
		}
		if result.OK {
			fields := []string{}
			for k := range result.Applied {
				if k != "adminToken" {
					fields = append(fields, k)
				}
			}
			if len(fields) > 0 {
				logging.Log("info", "Config updated via admin", map[string]any{"fields": fields})
				upstream.ScheduleVersionRefresh()
				for k := range result.Applied {
					if k == "autoUpdate" || strings.HasPrefix(k, "update") {
						update.Reconfigure()
						break
					}
				}
			}
		}
		status := 200
		if !result.OK {
			status = 400
		}
		httpx.SendJSON(w, status, result)
	case path == "/admin/api/logs" && method == "GET":
		limit := 200
		if v := q.Get("limit"); v != "" {
			fmt.Sscanf(v, "%d", &limit)
		}
		if limit > 1000 {
			limit = 1000
		}
		before := int64(0)
		hasBefore := false
		if v := q.Get("before"); v != "" {
			if n, err := parseInt64(v); err == nil {
				before = n
				hasBefore = true
			}
		}
		items := logging.Query(q.Get("level"), limit, before, hasBefore)
		cfg := config.Get()
		httpx.SendJSON(w, 200, map[string]any{"items": items, "seq": logging.RingSeqNow(), "cap": logging.RingCap, "level": cfg.LogLevel})
	case path == "/admin/api/logs/download" && method == "GET":
		level := q.Get("level")
		if level == "" {
			level = "all"
		}
		ts := strings.NewReplacer(":", "-", ".", "-").Replace(time.Now().UTC().Format("2006-01-02T15:04:05.000Z"))
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Content-Disposition", `attachment; filename="ccp-logs-`+ts+`.txt"`)
		w.WriteHeader(200)
		_, _ = io.WriteString(w, logging.Export(level))
	default:
		httpx.SendJSON(w, 404, map[string]any{"error": "Not found"})
	}
}

func parseInt64(s string) (int64, error) {
	var n int64
	_, err := fmt.Sscanf(s, "%d", &n)
	return n, err
}

// parseTimeParam 解析请求时间范围参数：Unix 毫秒时间戳（数字）或 ISO-8601 时间字符串
// （RFC3339，如 2026-12-21T10:00:00+08:00 / 2026-12-21T02:00:00Z；或纯日期 2026-12-21）。
// 空串返回 0（该侧不限）。纯日期作为结束时间（end=true）时取当天 23:59:59.999（本地时区），否则取 00:00:00.000。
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

var sseMu sync.Mutex

func handleEvents(w http.ResponseWriter, r *http.Request) {
	if sseClients.Load() >= maxSSE {
		httpx.SendJSON(w, 503, map[string]any{"error": "SSE 连接数已满"})
		return
	}
	flusher, _ := w.(http.Flusher)
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache, no-transform")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(200)
	_, _ = io.WriteString(w, ": connected\n\n")
	if flusher != nil {
		flusher.Flush()
	}
	sseClients.Add(1)
	var closed atomic.Bool
	var writeMu sync.Mutex
	send := func(evt string, data any) {
		if closed.Load() {
			return
		}
		b, _ := json.Marshal(data)
		writeMu.Lock()
		_, err := io.WriteString(w, "event: "+evt+"\ndata: "+string(b)+"\n\n")
		if err == nil && flusher != nil {
			flusher.Flush()
		}
		writeMu.Unlock()
		if err != nil {
			closed.Store(true)
		}
	}
	unsubLog := logging.Subscribe(func(e logging.Entry) { send("log", e) })
	unsubReq := telemetry.Subscribe(func(rec telemetry.Record) { send("request", rec) })
	metricsTicker := time.NewTicker(time.Second)
	hbTicker := time.NewTicker(15 * time.Second)
	defer func() {
		closed.Store(true)
		unsubLog()
		unsubReq()
		metricsTicker.Stop()
		hbTicker.Stop()
		sseClients.Add(-1)
	}()
	done := r.Context().Done()
	for {
		select {
		case <-done:
			return
		case <-metricsTicker.C:
			send("metrics", OverviewPayload())
		case <-hbTicker.C:
			if !closed.Load() {
				writeMu.Lock()
				_, err := io.WriteString(w, ": keepalive\n\n")
				if err == nil && flusher != nil {
					flusher.Flush()
				}
				writeMu.Unlock()
				if err != nil {
					return
				}
			}
		}
	}
}

// BuildModelsPayload 构造 /admin/api/models 响应：目录 + 当前套餐 + 每个模型的最低套餐/可用性标注。
// 查询参数：?plan=all|go|goat|pro|provider|max 预览指定套餐；?available=1 只返回可用模型。
func BuildModelsPayload(q url.Values) map[string]any {
	cfg := config.Get()
	// 打开「模型」页时若目录缺失或已过期，主动拉取一次（端点公开，无需账号密钥）。
	if cfg.UseProviderModels {
		cur := handlers.GetModelCatalog()
		if cur == nil || cfg.ModelRefreshIntervalMs <= 0 || time.Now().UnixMilli()-cur.FetchedAt >= int64(cfg.ModelRefreshIntervalMs) {
			handlers.FetchModels(cfg.APIKey)
		}
	}
	cat := handlers.GetModelCatalog()
	models := handlers.BuiltinModels
	source := "builtin"
	var version any = nil
	var fetchedAt any = nil
	if cat != nil {
		models = cat.Models
		source = "provider"
		version = cat.Version
		fetchedAt = cat.FetchedAt
	}

	key := cfg.APIKey
	facts, haveFacts := account.Cached(key)
	planInfo := map[string]any{"planId": "", "name": "", "tier": "", "tierWeight": -1, "source": "unknown", "monthlyCredits": nil, "detected": false, "onDemand": false}
	if cfg.ModelPlanOverride != "" {
		if w, ok := plan.Weight(cfg.ModelPlanOverride); ok {
			planInfo = map[string]any{"planId": "", "name": plan.Label(cfg.ModelPlanOverride), "tier": cfg.ModelPlanOverride, "tierWeight": w, "source": "override", "monthlyCredits": nil, "detected": false, "onDemand": false}
		}
	} else if haveFacts && facts.Plan != nil {
		var mc any = nil
		if facts.Plan.MonthlyCredits != nil {
			mc = *facts.Plan.MonthlyCredits
		}
		planInfo = map[string]any{
			"planId": facts.Plan.PlanID, "name": facts.Plan.Name, "tier": facts.Plan.Tier, "tierWeight": facts.Plan.TierWeight,
			"status": facts.Plan.Status, "monthlyCredits": mc, "currentPeriodStart": facts.Plan.CurrentPeriodStart, "currentPeriodEnd": facts.Plan.CurrentPeriodEnd,
			"source": facts.Plan.Source, "detected": facts.PlanKnown(), "onDemand": facts.OnDemand(),
		}
	}

	access := handlers.PlanAccessFor(cfg, key)
	if preview := strings.ToLower(strings.TrimSpace(q.Get("plan"))); preview != "" && preview != "all" {
		if w, ok := plan.Weight(preview); ok {
			access = plan.Access{Known: true, Weight: w, Overrides: cfg.ModelPlanOverrides}
		}
	}
	annotated := handlers.AnnotateModels(models, access)
	onlyAvailable := q.Get("available") == "1" || q.Get("available") == "true"
	out := make([]handlers.AnnotatedModel, 0, len(annotated))
	available, unknown := 0, 0
	for _, a := range annotated {
		if a.Available {
			available++
		}
		if !a.TierKnown {
			unknown++
		}
		if onlyAvailable && !a.Available {
			continue
		}
		out = append(out, a)
	}
	return map[string]any{
		"source": source, "version": version, "fetchedAt": fetchedAt,
		"refreshIntervalMs": cfg.ModelRefreshIntervalMs, "useProviderModels": cfg.UseProviderModels,
		"error": catalogErrorValue(), "usePlanFilter": cfg.ModelPlanFilter,
		"plan": planInfo, "tiers": plan.Tiers(),
		"models": out,
		"counts": map[string]any{"total": len(annotated), "available": available, "unknown": unknown},
	}
}

// dayStartMs 返回本地零点的毫秒时间戳（与 telemetry.TodayTokens 的统计起点一致）。
func dayStartMs() int64 {
	now := time.Now().Local()
	return time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, now.Location()).UnixMilli()
}

// accessKeysOverview 返回访问密钥计数（供总览页展示）。
func accessKeysOverview() map[string]any {
	total, active := proxykeys.Summary()
	return map[string]any{"total": total, "active": active, "required": config.Get().RequireAccessKey}
}

// catalogErrorValue 把目录错误转成 JSON 值（无错误时为 null）。
func catalogErrorValue() any {
	if msg := handlers.CatalogError(); msg != "" {
		return msg
	}
	return nil
}
