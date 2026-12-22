// Package account：Command Code 账号事实聚合（身份 / 订阅套餐 / 额度 / 用量）。
//
// 对齐参考实现 @mars-sea/dsh-commandcode-provider@0.21.4 lib/index.js:6380-6447 的
// readAccountUsage：whoami → (billing/credits + billing/subscriptions) → (usage/summary 账期 + 今日)。
// 每个端点独立降级（Failures），全部失败时归类 Blocked；成功结果短缓存 30s，usage/summary 不进缓存。
package account

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"ccp-console/internal/config"
	"ccp-console/internal/plan"
	"ccp-console/internal/upstream"
)

const (
	// FactsTTLMs 成功结果的缓存时长（参考实现 ACCOUNT_FACTS_TTL_MS = 30s）。
	FactsTTLMs = 30_000
	// cachedMaxAgeMs Cached() 可接受的最大陈旧时间（模型过滤 / overview 只读用）。
	cachedMaxAgeMs = 5 * 60 * 1000
	requestTimeout = 10 * time.Second
)

// 全部端点失败时的归类（参考实现 UsageBlockReason）。
const (
	BlockedInvalidKey         = "invalid-key"
	BlockedServiceUnavailable = "service-unavailable"
	BlockedInvalidResponse    = "invalid-response"
	BlockedNetwork            = "network"
)

// Identity 是 /v1/whoami 提供的账号身份。
type Identity struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	UserName string `json:"userName"`
	OrgID    string `json:"orgId,omitempty"`
}

// Window 是配额窗口（5 小时 / 每周），单位为美元。
type Window struct {
	Used     float64 `json:"used"`
	Cap      float64 `json:"cap"`
	Exceeded bool    `json:"exceeded"`
	ResetAt  int64   `json:"resetAt"`
}

// Credits 是 /v1/billing/credits 的额度快照。
// Monthly/Purchased/Free 都是「余额」含义（不是套餐总额）；*Reported 表达该字段是否真的由服务端上报。
type Credits struct {
	Monthly           float64 `json:"monthlyCredits"`
	Purchased         float64 `json:"purchasedCredits"`
	Free              float64 `json:"freeCredits"`
	MonthlyReported   bool    `json:"monthlyReported"`
	PurchasedReported bool    `json:"purchasedReported"`
	FreeReported      bool    `json:"freeReported"`
	FiveHour          *Window `json:"fiveHour,omitempty"`
	Weekly            *Window `json:"weekly,omitempty"`
	// All 是「全部」月额度池窗口（已用 / 月额度上限 / 重置时间）。
	// 官方接口没有 monthly 窗口对象，由月额度上限（monthlyCreditsGranted 或套餐表）减剩余额度推导；
	// 上限未知时不出现（不是 0）。
	All *Window `json:"all,omitempty"`
	// MonthlyGranted 是 credits.credits.monthlyCreditsGranted（服务端上报的月额度总额，若有）。
	MonthlyGranted float64 `json:"monthlyCreditsGranted,omitempty"`
	// PlanID 只是 credits.credits.planId（订阅接口缺失时的回退）。
	PlanID string `json:"-"`
}

// PlanFact 是订阅套餐状态（/v1/billing/subscriptions 的 data + 静态套餐表）。
type PlanFact struct {
	PlanID             string `json:"planId"`
	Name               string `json:"name"`
	Tier               string `json:"tier"`
	TierWeight         int    `json:"tierWeight"`
	MonthlyCredits     *int   `json:"monthlyCredits"`
	Status             string `json:"status"`
	CurrentPeriodStart int64  `json:"currentPeriodStart,omitempty"`
	CurrentPeriodEnd   int64  `json:"currentPeriodEnd"`
	Source             string `json:"source"`
}

// Usage 是一次 /v1/usage/summary 的汇总。
type Usage struct {
	TotalCount     int     `json:"totalCount"`
	TotalCost      float64 `json:"totalCost"`
	SuccessRate    float64 `json:"successRate"`
	CompletedCount int     `json:"completedCount"`
	FailedCount    int     `json:"failedCount"`
	TotalTokensIn  int64   `json:"totalTokensIn"`
	TotalTokensOut int64   `json:"totalTokensOut"`
	TotalCredits   float64 `json:"totalCredits"`
	PeriodBasis    string  `json:"periodBasis"`
	PeriodStart    int64   `json:"periodStart,omitempty"`
}

// Facts 是账号详情接口返回的全部事实。
type Facts struct {
	FetchedAt  int64     `json:"fetchedAt"`
	Account    *Identity `json:"account,omitempty"`
	Plan       *PlanFact `json:"plan,omitempty"`
	Credits    *Credits  `json:"credits,omitempty"`
	Usage      *Usage    `json:"usage,omitempty"`
	TodayUsage *Usage    `json:"todayUsage,omitempty"`
	Failures   []string  `json:"failures"`
	Blocked    string    `json:"blocked,omitempty"`
}

// PlanKnown 报告是否识别到了可用套餐（用于模型过滤）。
func (f Facts) PlanKnown() bool {
	return f.Plan != nil && f.Plan.TierWeight >= 0 && f.Plan.Tier != ""
}

// OnDemand 报告账户是否仍有按需余额（已购 + 赠送 > 0）。参考实现据此放开全部模型。
func (f Facts) OnDemand() bool {
	if f.Credits == nil {
		return false
	}
	return f.Credits.Purchased+f.Credits.Free > 0
}

// Access 返回模型可见性判断所需的套餐权限。
func (f Facts) Access(overrides map[string]string) plan.Access {
	a := plan.Access{Overrides: overrides, OnDemand: f.OnDemand()}
	if f.PlanKnown() {
		a.Known = true
		a.Weight = f.Plan.TierWeight
	}
	return a
}

// ── 缓存 ─────────────────────────────────────────────────────────

type cacheEntry struct {
	facts Facts
	at    int64
}

var (
	cacheMu sync.Mutex
	cache   = map[string]cacheEntry{}
	flying  = map[string]chan struct{}{}
)

// Invalidate 清空缓存（绑定 / 解绑 / 刷新配置后调用）。
func Invalidate() {
	cacheMu.Lock()
	cache = map[string]cacheEntry{}
	cacheMu.Unlock()
}

// Cached 只读返回缓存中的账号事实；maxAge<=0 用 cachedMaxAgeMs。不会触发网络请求。
func Cached(apiKey string) (Facts, bool) {
	if apiKey == "" {
		return Facts{}, false
	}
	cacheMu.Lock()
	defer cacheMu.Unlock()
	e, ok := cache[apiKey]
	if !ok {
		return Facts{}, false
	}
	if time.Now().UnixMilli()-e.at > cachedMaxAgeMs {
		return Facts{}, false
	}
	return e.facts, true
}

// Warm 异步刷新（若缓存已过期）。不阻塞调用方。
func Warm(apiKey string) {
	if apiKey == "" {
		return
	}
	cacheMu.Lock()
	e, ok := cache[apiKey]
	fresh := ok && time.Now().UnixMilli()-e.at < FactsTTLMs
	_, inFlight := flying[apiKey]
	cacheMu.Unlock()
	if fresh || inFlight {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_, _ = FactsFor(ctx, apiKey, false)
	}()
}

// WarmAfter 与 Warm 类似，但只有缓存缺失或已超过 maxAgeMs 时才异步刷新。
// 供总览页使用：账号用量每 60s 刷新一次即可，避免每次 metrics 帧都触发上游请求。
func WarmAfter(apiKey string, maxAgeMs int64) {
	if apiKey == "" {
		return
	}
	now := time.Now().UnixMilli()
	cacheMu.Lock()
	e, ok := cache[apiKey]
	stale := !ok || now-e.at >= maxAgeMs
	_, inFlight := flying[apiKey]
	cacheMu.Unlock()
	if !stale || inFlight {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_, _ = FactsFor(ctx, apiKey, false)
	}()
}

// FactsFor 返回账号事实；force=true 跳过缓存强制拉取。并发调用合并为一次请求。
func FactsFor(ctx context.Context, apiKey string, force bool) (Facts, bool) {
	now := time.Now().UnixMilli()
	cacheMu.Lock()
	if e, ok := cache[apiKey]; ok && !force && now-e.at < FactsTTLMs {
		cacheMu.Unlock()
		return e.facts, true
	}
	if ch, ok := flying[apiKey]; ok && !force {
		cacheMu.Unlock()
		<-ch
		cacheMu.Lock()
		e := cache[apiKey]
		cacheMu.Unlock()
		return e.facts, true
	}
	ch := make(chan struct{})
	flying[apiKey] = ch
	cacheMu.Unlock()

	facts := Fetch(ctx, apiKey)

	cacheMu.Lock()
	delete(flying, apiKey)
	if facts.Blocked == "" {
		cache[apiKey] = cacheEntry{facts: facts, at: time.Now().UnixMilli()}
	} else {
		// 全失败不覆盖旧的成功缓存（保留上次可用数据）。
		if _, ok := cache[apiKey]; !ok {
			cache[apiKey] = cacheEntry{facts: facts, at: time.Now().UnixMilli()}
		}
	}
	close(ch)
	cacheMu.Unlock()
	return facts, false
}

// ── 抓取 ─────────────────────────────────────────────────────────

type endpointResult struct {
	data    map[string]any
	status  int
	kind    string // "" 成功 | http | invalid-response | transport
	errText string
}

func (r endpointResult) failed() bool { return r.kind != "" }

func (r endpointResult) failureString(path string) string {
	if r.kind == "http" {
		return fmt.Sprintf("%s: HTTP %d", path, r.status)
	}
	return fmt.Sprintf("%s: %s", path, r.errText)
}

func numOf(v any) (float64, bool) {
	switch n := v.(type) {
	case float64:
		if math.IsNaN(n) || math.IsInf(n, 0) {
			return 0, false
		}
		return n, true
	case json.Number:
		f, err := n.Float64()
		if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
			return 0, false
		}
		return f, true
	}
	return 0, false
}

func strOf(v any) (string, bool) {
	s, ok := v.(string)
	return s, ok
}

func objOf(v any) (map[string]any, bool) {
	m, ok := v.(map[string]any)
	return m, ok
}

// tsOf 把毫秒时间戳或 ISO 时间字符串解析成毫秒；无效返回 0。
func tsOf(v any) int64 {
	if f, ok := numOf(v); ok && f > 0 {
		return int64(f)
	}
	if s, ok := strOf(v); ok {
		s = strings.TrimSpace(s)
		if s == "" {
			return 0
		}
		if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
			return t.UnixMilli()
		}
	}
	return 0
}

func pathWithQuery(path string, params url.Values) string {
	if len(params) == 0 {
		return path
	}
	return path + "?" + params.Encode()
}

func accountHeaders(apiKey string) map[string]string {
	return map[string]string{
		"Authorization":          "Bearer " + apiKey,
		"accept":                 "application/json",
		"accept-encoding":        "identity",
		"x-command-code-version": upstream.GetCCVersion(),
		"x-cli-environment":      "production",
	}
}

// getEndpoint 调一个账号端点：10s 超时、5xx 重试一次（500ms）。
func getEndpoint(ctx context.Context, apiBase, apiKey, path string) endpointResult {
	urlStr := strings.TrimRight(apiBase, "/") + path
	var last endpointResult
	for attempt := 0; attempt < 2; attempt++ {
		rctx, cancel := context.WithTimeout(ctx, requestTimeout)
		resp, err := upstream.UpstreamFetch(rctx, "GET", urlStr, accountHeaders(apiKey), nil)
		if err != nil {
			cancel()
			last = endpointResult{kind: "transport", errText: err.Error()}
			break
		}
		body, readErr := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
		_ = resp.Body.Close()
		cancel()
		if readErr != nil {
			last = endpointResult{status: resp.Status, kind: "invalid-response", errText: readErr.Error()}
			break
		}
		if resp.Status >= 500 && attempt == 0 {
			last = endpointResult{status: resp.Status, kind: "http", errText: fmt.Sprintf("HTTP %d", resp.Status)}
			select {
			case <-ctx.Done():
				return last
			case <-time.After(500 * time.Millisecond):
			}
			continue
		}
		if resp.Status < 200 || resp.Status >= 300 {
			last = endpointResult{status: resp.Status, kind: "http", errText: fmt.Sprintf("HTTP %d", resp.Status)}
			break
		}
		var data map[string]any
		if err := json.Unmarshal(body, &data); err != nil || data == nil {
			last = endpointResult{status: resp.Status, kind: "invalid-response", errText: "响应不是 JSON 对象"}
			break
		}
		return endpointResult{data: data, status: resp.Status}
	}
	return last
}

func classifyTotalFailure(results []endpointResult) string {
	if len(results) != 5 {
		return ""
	}
	allHTTP401, all5xx, allInvalid, allTransport := true, true, true, true
	for _, r := range results {
		if r.kind != "http" || r.status != 401 {
			allHTTP401 = false
		}
		if r.kind != "http" || r.status < 500 {
			all5xx = false
		}
		if r.kind != "invalid-response" {
			allInvalid = false
		}
		if r.kind != "transport" {
			allTransport = false
		}
	}
	switch {
	case allHTTP401:
		return BlockedInvalidKey
	case all5xx:
		return BlockedServiceUnavailable
	case allInvalid:
		return BlockedInvalidResponse
	case allTransport:
		return BlockedNetwork
	}
	return ""
}

// Fetch 同步拉取账号事实（不走缓存）。ctx 建议带 30s 超时。
func Fetch(ctx context.Context, apiKey string) Facts {
	now := time.Now()
	facts := Facts{FetchedAt: now.UnixMilli(), Failures: []string{}}
	apiBase := config.Get().APIBase
	if strings.TrimSpace(apiKey) == "" {
		facts.Blocked = BlockedInvalidKey
		facts.Failures = append(facts.Failures, "未绑定 API 密钥")
		return facts
	}
	results := make([]endpointResult, 0, 5)
	record := func(path string, r endpointResult) {
		results = append(results, r)
		if r.failed() {
			facts.Failures = append(facts.Failures, r.failureString(path))
		}
	}

	// 1) whoami
	whoPath := "/v1/whoami"
	who := getEndpoint(ctx, apiBase, apiKey, whoPath)
	record(whoPath, who)
	orgID := ""
	if !who.failed() {
		id := &Identity{}
		if u, ok := objOf(who.data["user"]); ok {
			id.ID, _ = strOf(u["id"])
			id.Name, _ = strOf(u["name"])
			id.UserName, _ = strOf(u["userName"])
		}
		if org, ok := objOf(who.data["org"]); ok {
			orgID, _ = strOf(org["id"])
		}
		id.OrgID = orgID
		if id.ID != "" || id.UserName != "" || id.Name != "" || orgID != "" {
			facts.Account = id
		}
	}

	// 2) credits + subscriptions（并行）
	orgParams := url.Values{}
	if orgID != "" {
		orgParams.Set("orgId", orgID)
	}
	creditsPath := pathWithQuery("/v1/billing/credits", orgParams)
	subsPath := pathWithQuery("/v1/billing/subscriptions", orgParams)
	var creditsRes, subsRes endpointResult
	var wg sync.WaitGroup
	wg.Add(2)
	go func() { defer wg.Done(); creditsRes = getEndpoint(ctx, apiBase, apiKey, creditsPath) }()
	go func() { defer wg.Done(); subsRes = getEndpoint(ctx, apiBase, apiKey, subsPath) }()
	wg.Wait()
	record(creditsPath, creditsRes)
	record(subsPath, subsRes)

	// 解析订阅
	var planID, planStatus string
	var periodStart, periodEnd int64
	hasSubData := false
	if !subsRes.failed() {
		if sub, ok := objOf(subsRes.data["data"]); ok {
			hasSubData = true
			planID, _ = strOf(sub["planId"])
			planStatus, _ = strOf(sub["status"])
			periodStart = tsOf(sub["currentPeriodStart"])
			periodEnd = tsOf(sub["currentPeriodEnd"])
		}
	}
	// 解析 credits
	if !creditsRes.failed() {
		c := &Credits{}
		var creditsObj map[string]any
		if cd, ok := objOf(creditsRes.data["credits"]); ok {
			creditsObj = cd
			if v, ok := numOf(cd["monthlyCredits"]); ok {
				c.Monthly, c.MonthlyReported = v, true
			}
			if v, ok := numOf(cd["purchasedCredits"]); ok {
				c.Purchased, c.PurchasedReported = v, true
			}
			if v, ok := numOf(cd["freeCredits"]); ok {
				c.Free, c.FreeReported = v, true
			}
			if v, ok := numOf(cd["monthlyCreditsGranted"]); ok && v > 0 {
				c.MonthlyGranted = v
			}
			c.PlanID, _ = strOf(cd["planId"])
		}
		parseWindow := func(v any) *Window {
			m, ok := objOf(v)
			if !ok {
				return nil
			}
			w := &Window{}
			if f, ok := numOf(m["used"]); ok {
				w.Used = f
			}
			if f, ok := numOf(m["cap"]); ok {
				w.Cap = f
			}
			w.Exceeded = m["exceeded"] == true
			w.ResetAt = tsOf(m["resetAt"])
			return w
		}
		// 参考实现（CodexBar）兼容 windowLimits 在根层级或 credits 对象内两种形态。
		wl, ok := objOf(creditsRes.data["windowLimits"])
		if !ok && creditsObj != nil {
			wl, ok = objOf(creditsObj["windowLimits"])
		}
		if ok {
			c.FiveHour = parseWindow(wl["fiveHour"])
			c.Weekly = parseWindow(wl["weekly"])
		}
		if c.MonthlyReported || c.PurchasedReported || c.FreeReported || c.FiveHour != nil || c.Weekly != nil || c.MonthlyGranted > 0 {
			facts.Credits = c
		}
	}
	if planID == "" && !hasSubData && facts.Credits != nil {
		planID = facts.Credits.PlanID
	}
	if planID != "" || hasSubData {
		p := &PlanFact{PlanID: planID, Name: planID, Status: planStatus, TierWeight: -1, CurrentPeriodEnd: periodEnd, Source: "subscription"}
		if !hasSubData {
			p.Source = "credits"
		}
		if periodStart > 0 && periodStart < 1<<50 {
			p.CurrentPeriodStart = periodStart
		}
		if info, ok := plan.SubscriptionInfo(planID); ok {
			mc := info.MonthlyCredits
			p.Name, p.TierWeight, p.MonthlyCredits = info.Name, info.TierWeight, &mc
			p.Tier = plan.TierForWeight(info.TierWeight)
		}
		if p.Name == "" {
			p.Name = planID
		}
		facts.Plan = p
	}

	// 「全部」月额度池窗口：官方 credits 接口只给月额度剩余（monthlyCredits），
	// 上限优先取服务端上报的 monthlyCreditsGranted，其次按订阅套餐表（仅 active/trialing/未知状态）；
	// 两者都没有时不臆造上限（All 留空）。已用 = 上限 − 剩余（夹在 [0, 上限]）。
	if facts.Credits != nil && facts.Credits.MonthlyReported {
		cap := facts.Credits.MonthlyGranted
		if cap <= 0 && facts.Plan != nil && facts.Plan.MonthlyCredits != nil && *facts.Plan.MonthlyCredits > 0 {
			switch strings.ToLower(strings.TrimSpace(facts.Plan.Status)) {
			case "", "active", "trialing":
				cap = float64(*facts.Plan.MonthlyCredits)
			}
		}
		if cap > 0 {
			if facts.Credits.Monthly > cap {
				// 剩余额度高于已知上限（官方调额或账期刚翻转）：池子至少按剩余额度计，避免负的已用。
				cap = facts.Credits.Monthly
			}
			used := cap - facts.Credits.Monthly
			if used < 0 {
				used = 0
			}
			if used > cap {
				used = cap
			}
			// 去掉浮点尾差（如 10 - 9.7 = 0.3000000000000007），保留到 1e-6 美元。
			used = math.Round(used*1e6) / 1e6
			var resetAt int64
			if facts.Plan != nil {
				resetAt = facts.Plan.CurrentPeriodEnd
			}
			facts.Credits.All = &Window{
				Used:     used,
				Cap:      cap,
				Exceeded: facts.Credits.Monthly <= 0 || used >= cap,
				ResetAt:  resetAt,
			}
		}
	}

	// 3) usage/summary ×2（并行，不缓存）
	local := now.Local()
	localMidnight := time.Date(local.Year(), local.Month(), local.Day(), 0, 0, 0, 0, local.Location()).UTC()
	todayStartMs := localMidnight.UnixMilli()
	todaySince := localMidnight.Format("2006-01-02T15:04:05Z")
	periodParams := url.Values{}
	if orgID != "" {
		periodParams.Set("orgId", orgID)
	}
	if periodStart > 0 {
		periodParams.Set("since", time.UnixMilli(periodStart).UTC().Format("2006-01-02T15:04:05Z"))
	}
	periodPath := pathWithQuery("/v1/usage/summary", periodParams)
	todayParams := url.Values{}
	if orgID != "" {
		todayParams.Set("orgId", orgID)
	}
	todayParams.Set("since", todaySince)
	todayPath := pathWithQuery("/v1/usage/summary", todayParams)
	var periodRes, todayRes endpointResult
	wg.Add(2)
	go func() { defer wg.Done(); periodRes = getEndpoint(ctx, apiBase, apiKey, periodPath) }()
	go func() { defer wg.Done(); todayRes = getEndpoint(ctx, apiBase, apiKey, todayPath) }()
	wg.Wait()
	record(periodPath, periodRes)
	record(todayPath, todayRes)

	parseUsage := func(m map[string]any) *Usage {
		u := &Usage{}
		if f, ok := numOf(m["totalCount"]); ok {
			u.TotalCount = int(f)
		}
		if f, ok := numOf(m["totalCost"]); ok {
			u.TotalCost = f
		}
		if f, ok := numOf(m["successRate"]); ok {
			u.SuccessRate = f
		}
		if f, ok := numOf(m["completedCount"]); ok {
			u.CompletedCount = int(f)
		}
		if f, ok := numOf(m["failedCount"]); ok {
			u.FailedCount = int(f)
		}
		if f, ok := numOf(m["totalTokensIn"]); ok {
			u.TotalTokensIn = int64(f)
		}
		if f, ok := numOf(m["totalTokensOut"]); ok {
			u.TotalTokensOut = int64(f)
		}
		if f, ok := numOf(m["totalCredits"]); ok {
			u.TotalCredits = f
		}
		if s, ok := strOf(m["periodBasis"]); ok && s != "" {
			u.PeriodBasis = s
		} else {
			u.PeriodBasis = "unreported"
		}
		if ps := tsOf(m["periodStart"]); ps > 0 {
			u.PeriodStart = ps
		}
		return u
	}
	if !periodRes.failed() {
		facts.Usage = parseUsage(periodRes.data)
	}
	if !todayRes.failed() {
		tu := parseUsage(todayRes.data)
		// 仅当服务端回显的统计起点与请求的本地零点完全一致才采纳（参考实现 client 端同款校验）。
		if tu.PeriodStart == todayStartMs {
			facts.TodayUsage = tu
		}
	}

	if facts.Account == nil && facts.Plan == nil && facts.Credits == nil && facts.Usage == nil && facts.TodayUsage == nil {
		facts.Blocked = classifyTotalFailure(results)
		if facts.Blocked == "" {
			facts.Blocked = BlockedInvalidResponse
		}
	}
	return facts
}

// FormatSince 把毫秒时间格式化为 /v1/usage/summary?since= 要求的 UTC ISO-8601。
func FormatSince(ms int64) string {
	return time.UnixMilli(ms).UTC().Format("2006-01-02T15:04:05Z")
}

// ParseIntSafe 供外部把字符串数字转 int（测试/诊断用）。
func ParseIntSafe(s string) int {
	n, _ := strconv.Atoi(strings.TrimSpace(s))
	return n
}
