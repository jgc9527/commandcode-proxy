// Package telemetry：请求遥测 —— 请求记录持久化到 SQLite（<CCP_ROOT>/requests.db，见 store.go），
// 每秒桶 + 订阅（SSE 用），并在内存中保留最近记录用于延迟统计与数据库不可用时的降级回退。
package telemetry

import (
	"fmt"
	"math"
	"sort"
	"strings"
	"sync"
	"time"

	"ccp-console/internal/config"
)

const reqCap = 2000
const bucketsN = 60

// DefaultBodyCapture 是单条请求记录里请求体 / 响应体各自默认最多保留的字节数（64 KB）。
// 实际上限由配置 requestLogBodyMaxKb（1–1024 KB）决定，见 BodyCaptureLimit。
const DefaultBodyCapture = 64 * 1024

// MaxBodyCaptureKb 是 requestLogBodyMaxKb 允许的最大值。
const MaxBodyCaptureKb = 1024

// bodyBudget 是内存环中所有记录保留的正文总字节上限；超出后从最旧记录开始释放正文（元数据保留）。
// 数据库中的记录不受此影响，只受 requestLogMaxCount / requestLogMaxMb 限制。
const bodyBudget = 32 * 1024 * 1024

const (
	defaultMaxCount  = 2000
	defaultMaxMb     = 64
	defaultBodyMaxKb = 64
	maxCountLimit    = 100_000_000
	maxMbLimit       = 1_048_576
)

// Record 是一条请求遥测记录：元数据 + 请求体/响应体（截断后）与密钥明文。
// 列表与 SSE 用 Summary 剥离正文和密钥，单条详情通过 Get 返回完整记录。
type Record struct {
	ID                    string `json:"id"`
	TS                    int64  `json:"ts"`
	EndTS                 int64  `json:"endTs"`
	Protocol              string `json:"protocol"`
	Model                 string `json:"model"`
	Stream                bool   `json:"stream"`
	Status                int    `json:"status"`
	Outcome               string `json:"outcome"`
	ErrorType             any    `json:"errorType"`
	LatencyMs             int    `json:"latencyMs"`
	TTFTMs                any    `json:"ttftMs"`
	InputTokens           int    `json:"inputTokens"`
	OutputTokens          int    `json:"outputTokens"`
	CachedTokens          int    `json:"cachedTokens"`
	Retries               int    `json:"retries"`
	KeyID                 any    `json:"keyId"`
	BytesIn               int    `json:"bytesIn"`
	BytesOut              int    `json:"bytesOut"`
	APIKey                string `json:"apiKey,omitempty"`
	UpstreamKey           string `json:"upstreamKey,omitempty"`
	RequestBody           string `json:"requestBody,omitempty"`
	ResponseBody          string `json:"responseBody,omitempty"`
	RequestBodyTruncated  bool   `json:"requestBodyTruncated,omitempty"`
	ResponseBodyTruncated bool   `json:"responseBodyTruncated,omitempty"`
}

// Incoming 是 recordRequest 的输入。
type Incoming struct {
	// ID 非空时表示这是 BeginRequest 登记的「进行中」记录的完结（沿用同一 ID 与开始时间）。
	ID                    string
	Protocol              string
	Model                 string
	Stream                bool
	Status                int
	Outcome               string
	ErrorType             string
	LatencyMs             float64
	TTFTMs                *float64
	InputTokens           int
	OutputTokens          int
	CachedTokens          int
	Retries               int
	KeyID                 string
	BytesIn               int
	BytesOut              int
	APIKey                string
	UpstreamKey           string
	RequestBody           string
	ResponseBody          string
	RequestBodyTruncated  bool
	ResponseBodyTruncated bool
}

// limits 返回当前生效的请求记录限制：最多条数（0 = 不限）、数据库最大字节数（0 = 不限）、正文捕获字节数。
func limits() (maxCount int, maxBytes int64, bodyMax int) {
	maxCount, maxBytes, bodyMaxKb := defaultMaxCount, int64(defaultMaxMb)<<20, defaultBodyMaxKb
	if cfg := config.Get(); cfg != nil {
		mc := cfg.RequestLogMaxCount
		if mc < 0 {
			mc = 0
		}
		if mc > maxCountLimit {
			mc = maxCountLimit
		}
		mb := cfg.RequestLogMaxMb
		if mb < 0 {
			mb = 0
		}
		if mb > maxMbLimit {
			mb = maxMbLimit
		}
		kb := cfg.RequestLogBodyMaxKb
		if kb <= 0 {
			kb = defaultBodyMaxKb
		}
		if kb > MaxBodyCaptureKb {
			kb = MaxBodyCaptureKb
		}
		maxCount, maxBytes, bodyMaxKb = mc, int64(mb)<<20, kb
	}
	return maxCount, maxBytes, bodyMaxKb * 1024
}

// BodyCaptureLimit 返回当前配置下单条记录请求体 / 响应体各自最多捕获的字节数。
func BodyCaptureLimit() int { _, _, b := limits(); return b }

// buildRecord 把 Incoming 规范化为可落库/入环的 Record。
func buildRecord(id string, ts int64, in Incoming, bodyMax int) Record {
	status := in.Status
	if status == 0 {
		status = 200
	}
	outcome := in.Outcome
	if outcome == "" {
		outcome = "ok"
	}
	latency := int(math.Max(0, math.Round(in.LatencyMs)))
	var ttft any = nil
	if in.TTFTMs != nil {
		ttft = int(math.Round(*in.TTFTMs))
	}
	var errorType any = nil
	if in.ErrorType != "" {
		errorType = in.ErrorType
	}
	var keyID any = nil
	if in.KeyID != "" {
		keyID = in.KeyID
	}
	reqBody, reqTrunc := trimBody(in.RequestBody, in.RequestBodyTruncated, bodyMax)
	respBody, respTrunc := trimBody(in.ResponseBody, in.ResponseBodyTruncated, bodyMax)
	rec := Record{
		ID: id, TS: ts, EndTS: ts, Protocol: in.Protocol, Model: in.Model, Stream: in.Stream,
		Status: status, Outcome: outcome, ErrorType: errorType, LatencyMs: latency, TTFTMs: ttft,
		InputTokens: in.InputTokens, OutputTokens: in.OutputTokens, CachedTokens: in.CachedTokens,
		Retries: in.Retries, KeyID: keyID, BytesIn: in.BytesIn, BytesOut: in.BytesOut,
		APIKey: in.APIKey, UpstreamKey: in.UpstreamKey,
		RequestBody: reqBody, ResponseBody: respBody,
		RequestBodyTruncated: reqTrunc, ResponseBodyTruncated: respTrunc,
	}
	if rec.Protocol == "" {
		rec.Protocol = "chat"
	}
	return rec
}

type bucket struct {
	t         int64
	total     int
	errors    int
	byProto   map[string]int
	tokensIn  int
	tokensOut int
	cachedTok int
}

var (
	mu sync.Mutex
	// records 是内存环（最近记录）：供 Window() 的延迟分位统计，以及数据库不可用时的降级查询。
	// 数据库可用时 Query / Get / Count 以数据库为准。
	records []Record
	seq     int64
	subs    = map[int]func(Record){}
	subNext int
	buckets [bucketsN]bucket
	// today 是自本地零点起的累计 token 用量，用于总览页的「今日 Token 用量」。
	today totalBucket
	// pending 是尚未完成的请求（在途）：BeginRequest 登记、RecordRequest 以同一 ID 完结。
	// 只存在内存里（未完成的请求在进程重启后自然消失），Query / Get / Count 会把它们合并进结果，
	// 这样请求列表、总览实时请求与数据流在请求进行中就能看到它。
	pending = map[string]*pendingEntry{}
)

// pendingEntry 是一条在途请求：seq 是 BeginRequest 预留的序号（完结落库时沿用），rec 是当前快照。
type pendingEntry struct {
	seq int64
	rec Record
}

// totalBucket 是累计 token 计数（今日 / 全部）。
type totalBucket struct {
	sec      int64
	in       int64
	out      int64
	cached   int64
	requests int64
}

func nowSec() int64 { return time.Now().Unix() }

// dayStartSec 返回本地零点（含夏令时换算）的 Unix 秒。
func dayStartSec() int64 {
	now := time.Now()
	local := now.Local()
	midnight := time.Date(local.Year(), local.Month(), local.Day(), 0, 0, 0, 0, local.Location()).Unix()
	return midnight
}

func bucketFor(sec int64) *bucket {
	b := &buckets[((sec%bucketsN)+bucketsN)%bucketsN]
	if b.t != sec {
		b.t = sec
		b.total = 0
		b.errors = 0
		b.byProto = nil
		b.tokensIn = 0
		b.tokensOut = 0
		b.cachedTok = 0
	}
	if b.byProto == nil {
		b.byProto = map[string]int{}
	}
	return b
}

// bucketAt 返回仍对应 sec 的秒桶（不新建、不覆盖其它秒）。该秒已滑出 60 秒窗口、
// 槽位被更新的秒复用时返回 nil，调用方应跳过统计而不是重置槽位。
func bucketAt(sec int64) *bucket {
	b := &buckets[((sec%bucketsN)+bucketsN)%bucketsN]
	if b.t != sec {
		return nil
	}
	return b
}

// countBucketRequest 把一个请求计入秒桶的请求数与协议分布（不涉及错误数与 tokens）。
func countBucketRequest(b *bucket, protocol string, isError bool) {
	b.total++
	if isError {
		b.errors++
	}
	if b.byProto == nil {
		b.byProto = map[string]int{}
	}
	switch protocol {
	case "chat", "responses", "messages":
		b.byProto[protocol]++
	}
}

// ensureToday 在跨天（或首次使用时）从数据库重建今日计数。调用方不得持有 mu。
func ensureToday() {
	day := dayStartSec()
	mu.Lock()
	if today.sec == day {
		mu.Unlock()
		return
	}
	mu.Unlock()
	t := todayFromDB(day)
	mu.Lock()
	if today.sec != day {
		today = t
	}
	mu.Unlock()
}

// todayFromDB 统计本地零点以来的 token 用量：优先查数据库（重启后也能恢复），
// 数据库不可用时退回扫描内存环。
func todayFromDB(day int64) totalBucket {
	t := totalBucket{sec: day}
	dayMs := day * 1000
	if db := dbConn(); db != nil {
		var in, out, cached, n int64
		err := db.QueryRow(`SELECT COALESCE(SUM(input_tokens),0), COALESCE(SUM(output_tokens),0), COALESCE(SUM(cached_tokens),0), COUNT(*) FROM requests WHERE ts >= ?`, dayMs).Scan(&in, &out, &cached, &n)
		if err == nil {
			t.in, t.out, t.cached, t.requests = in, out, cached, n
			return t
		}
	}
	mu.Lock()
	for i := range records {
		if records[i].TS >= dayMs {
			t.in += int64(records[i].InputTokens)
			t.out += int64(records[i].OutputTokens)
			t.cached += int64(records[i].CachedTokens)
			t.requests++
		}
	}
	mu.Unlock()
	return t
}

// addTokensLocked 把一次请求的 token 用量累加到今日计数（调用方持有 mu，且已 ensureToday）。
func addTokensLocked(in, out, cached int) {
	today.in += int64(in)
	today.out += int64(out)
	today.cached += int64(cached)
	today.requests++
}

// TokenTotals 是总览页用的 token 用量汇总。
type TokenTotals struct {
	InputTokens  int64 `json:"inputTokens"`
	OutputTokens int64 `json:"outputTokens"`
	CachedTokens int64 `json:"cachedTokens"`
	TotalTokens  int64 `json:"totalTokens"`
	Requests     int64 `json:"requests"`
}

// TodayTokens 返回自本地零点起的累计 token 用量（来自 SQLite 中的请求记录，可跨重启保留；
// 若旧记录被条数/容量上限淘汰，则不计入）。
func TodayTokens() TokenTotals {
	ensureToday()
	mu.Lock()
	defer mu.Unlock()
	return TokenTotals{InputTokens: today.in, OutputTokens: today.out, CachedTokens: today.cached, TotalTokens: today.in + today.out, Requests: today.requests}
}

// IsErrorOutcome 判断 outcome 是否算错误（pending 是在途状态，不算错误）。
func IsErrorOutcome(outcome string) bool {
	return outcome != "ok" && outcome != "retry_recovered" && outcome != "aborted" && outcome != "pending"
}

// Subscribe 订阅新请求记录（回调收到的是剥离正文与密钥的摘要）；返回取消函数。
func Subscribe(fn func(Record)) func() {
	mu.Lock()
	id := subNext
	subNext++
	subs[id] = fn
	mu.Unlock()
	return func() { mu.Lock(); delete(subs, id); mu.Unlock() }
}

// Summary 返回剥离了请求体、响应体与密钥明文的浅拷贝（列表与 SSE 用）。
func Summary(r Record) Record {
	r.APIKey = ""
	r.UpstreamKey = ""
	r.RequestBody = ""
	r.ResponseBody = ""
	r.RequestBodyTruncated = false
	r.ResponseBodyTruncated = false
	return r
}

// trimBody 把正文截断到 max 字节（max <= 0 时用 DefaultBodyCapture）并返回截断后的字符串与是否截断。
func trimBody(s string, alreadyTrunc bool, max int) (string, bool) {
	if max <= 0 {
		max = DefaultBodyCapture
	}
	if len(s) > max {
		return s[:max], true
	}
	return s, alreadyTrunc
}

// bodyBytes 返回一条记录占用的正文字节数。
func bodyBytes(r *Record) int {
	return len(r.RequestBody) + len(r.ResponseBody) + len(r.APIKey) + len(r.UpstreamKey)
}

// trimBodyBudgetLocked 让内存环中的正文字节总量不超过 bodyBudget：从最旧记录开始释放正文，元数据保留。
// 调用方需持有 mu。
func trimBodyBudgetLocked() {
	total := 0
	for i := range records {
		total += bodyBytes(&records[i])
	}
	for i := 0; i < len(records) && total > bodyBudget; i++ {
		b := bodyBytes(&records[i])
		if b == 0 {
			continue
		}
		records[i].APIKey = ""
		records[i].UpstreamKey = ""
		records[i].RequestBody = ""
		records[i].ResponseBody = ""
		total -= b
	}
}

// ringCapFor 返回内存环的最大条数：不超过 reqCap，且跟随 requestLogMaxCount（更小时）。
func ringCapFor(maxCount int) int {
	capN := reqCap
	if maxCount > 0 && maxCount < capN {
		capN = maxCount
	}
	return capN
}

// BeginRequest 在请求进入协议 handler 时登记一条「进行中」（outcome = pending）记录并广播 SSE，
// 这样请求列表 / 总览实时请求 / 数据流在请求还在途时就能看到它。返回的 ID 交给 RecordRequest 完结同一条记录。
// body 非空时保存截断后的请求体（与 RecordRequest 的捕获上限一致）。
func BeginRequest(protocol, model string, stream bool, apiKey, upstreamKey, keyID, body string) string {
	now := time.Now().UnixMilli()
	// 协议规范化与 buildRecord 一致，保证在途记录与完结记录的协议分布口径相同。
	if protocol == "" {
		protocol = "chat"
	}
	_, _, bodyMax := limits()
	reqBody, reqTrunc := trimBody(body, false, bodyMax)
	mu.Lock()
	seq++
	mySeq := seq
	id := fmt.Sprintf("req_%s_%s", base36(mySeq), base36(now))
	rec := Record{
		ID: id, TS: now, EndTS: now, Protocol: protocol, Model: model, Stream: stream,
		Status: 200, Outcome: "pending", LatencyMs: 0,
		APIKey: apiKey, UpstreamKey: upstreamKey, RequestBody: reqBody, RequestBodyTruncated: reqTrunc,
		BytesIn: len(body),
	}
	if keyID != "" {
		rec.KeyID = keyID
	}
	pending[id] = &pendingEntry{seq: mySeq, rec: rec}
	// 到达即计入秒桶（按开始时间）：请求速率 / 近 1 分钟请求 / spark 反映请求到达，
	// 长流式请求在途期间也能看到。错误数、tokens、今日计数与内存环仍在 RecordRequest 完结时统计一次。
	countBucketRequest(bucketFor(now/1000), rec.Protocol, false)
	listeners := make([]func(Record), 0, len(subs))
	for _, cb := range subs {
		listeners = append(listeners, cb)
	}
	summary := Summary(rec)
	mu.Unlock()
	for _, cb := range listeners {
		func() {
			defer func() { _ = recover() }()
			cb(summary)
		}()
	}
	return id
}

// PendingCount 返回当前在途（未完结）的请求数。
func PendingCount() int {
	mu.Lock()
	defer mu.Unlock()
	return len(pending)
}

// finishPendingLocked 把在途记录替换为完结记录（保留 seq / TS / ID），并从 pending 移除。
// 调用方需持有 mu。若该 ID 不在 pending 中（例如 BeginRequest 之前就已完结或重复完结），返回 false。
func finishPendingLocked(rec *Record) (int64, bool) {
	p, ok := pending[rec.ID]
	if !ok {
		return 0, false
	}
	delete(pending, rec.ID)
	// 开始时间与序号沿用 BeginRequest 时分配的（ID 里的 ts 即开始时间）。
	rec.TS = p.rec.TS
	rec.EndTS = time.Now().UnixMilli()
	if rec.LatencyMs <= 0 {
		rec.LatencyMs = int(math.Max(0, float64(rec.EndTS-rec.TS)))
	}
	// 请求体在 BeginRequest 时已捕获；若完结时调用方没带（或更短），沿用登记时的。
	if rec.RequestBody == "" && p.rec.RequestBody != "" {
		rec.RequestBody = p.rec.RequestBody
		rec.RequestBodyTruncated = p.rec.RequestBodyTruncated
	}
	if rec.APIKey == "" && p.rec.APIKey != "" {
		rec.APIKey = p.rec.APIKey
	}
	if rec.UpstreamKey == "" && p.rec.UpstreamKey != "" {
		rec.UpstreamKey = p.rec.UpstreamKey
	}
	if rec.Model == "" && p.rec.Model != "" {
		rec.Model = p.rec.Model
	}
	if !rec.Stream && p.rec.Stream {
		rec.Stream = true
	}
	if rec.KeyID == nil && p.rec.KeyID != nil {
		rec.KeyID = p.rec.KeyID
	}
	if rec.BytesIn == 0 && p.rec.BytesIn > 0 {
		rec.BytesIn = p.rec.BytesIn
	}
	if rec.Protocol == "" {
		rec.Protocol = p.rec.Protocol
	}
	return p.seq, true
}

// RecordRequest 在协议 handler 出口调用：更新内存统计（秒桶、今日计数、内存环），
// 写入 SQLite（按当前条数/容量上限裁剪），并通知 SSE 订阅者。
// 若 in.ID 对应一条在途记录（BeginRequest），沿用该记录的 ID / 开始时间 / 序号原地完结。
func RecordRequest(in Incoming) Record {
	ts := time.Now().UnixMilli()
	maxCount, maxBytes, bodyMax := limits()
	ensureToday()
	mu.Lock()
	var rec Record
	mySeq := int64(0)
	finishedPending := false
	if in.ID != "" {
		rec = buildRecord(in.ID, ts, in, bodyMax)
		if s, ok := finishPendingLocked(&rec); ok {
			mySeq = s
			finishedPending = true
		}
	}
	if !finishedPending {
		seq++
		mySeq = seq
		id := fmt.Sprintf("req_%s_%s", base36(mySeq), base36(ts))
		rec = buildRecord(id, ts, in, bodyMax)
	}
	records = append(records, rec)
	if capN := ringCapFor(maxCount); len(records) > capN {
		// 清零被淘汰槽位里的字符串引用，避免底层数组继续持有正文与密钥。
		drop := len(records) - capN
		for i := 0; i < drop; i++ {
			records[i] = Record{}
		}
		records = records[drop:]
	}
	trimBodyBudgetLocked()
	// 秒桶：请求数与协议分布已在 BeginRequest 按到达时间计入（在途即可见），这里不再重复；
	// 只补错误数（记到仍在窗口内的开始秒桶）与 tokens（记到完结秒）。未经过 BeginRequest 的记录
	// （如鉴权失败、请求体解析失败）仍在完结时整条计入。
	if finishedPending {
		if IsErrorOutcome(rec.Outcome) {
			if b := bucketAt(rec.TS / 1000); b != nil {
				b.errors++
			}
		}
	} else {
		countBucketRequest(bucketFor(ts/1000), rec.Protocol, IsErrorOutcome(rec.Outcome))
	}
	b := bucketFor(ts / 1000)
	b.tokensIn += rec.InputTokens
	b.tokensOut += rec.OutputTokens
	b.cachedTok += rec.CachedTokens
	addTokensLocked(rec.InputTokens, rec.OutputTokens, rec.CachedTokens)
	listeners := make([]func(Record), 0, len(subs))
	for _, cb := range subs {
		listeners = append(listeners, cb)
	}
	summary := Summary(rec)
	mu.Unlock()
	// 持久化：写入 SQLite（含按条数/容量上限裁剪）。写失败只限频告警，不影响代理请求本身。
	if pruned, err := storeInsert(mySeq, rec, maxCount, maxBytes); err != nil {
		warnPersist(err)
	} else if pruned {
		// 有记录被条数/容量上限淘汰：若淘汰的是今天的记录，今日计数需要从数据库重建。
		mu.Lock()
		today.sec = 0
		mu.Unlock()
	}
	for _, cb := range listeners {
		func() {
			defer func() { _ = recover() }()
			cb(summary)
		}()
	}
	return rec
}

// QueryOpts 是 queryRequests 的参数。
type QueryOpts struct {
	Protocol string
	Outcome  string
	Model    string
	Q        string
	Limit    int
	Before   string
	// From / To 按记录时间（Record.TS，Unix 毫秒）筛选的闭区间；0 表示该侧不限。
	From int64
	To   int64
}

// Query 倒序查询，过滤 protocol/outcome/model/q 与时间范围 [From, To]，游标 before（id），limit。
// 返回的匹配记录已剥离请求体、响应体与密钥明文（摘要），完整内容用 Get 取；
// total 是满足筛选条件的记录总数，不受 limit / before 影响。
// 进行中（pending）的在途请求也会合并进结果（按序号倒序），这样请求在途时就能在列表里看到。
// 优先查 SQLite；数据库不可用或查询失败时退回内存环。
func Query(o QueryOpts) ([]Record, int) {
	limit := o.Limit
	if limit <= 0 {
		limit = 100
	}
	// before 游标解析成 seq（可能在途记录，尚未落库）。
	beforeSeq := int64(0)
	if o.Before != "" {
		beforeSeq = resolveSeq(o.Before)
	}
	mu.Lock()
	pendItems, pendSeqs, pendTotal := pendingMatchesLocked(o, beforeSeq)
	mu.Unlock()
	if db := dbConn(); db != nil {
		items, total, err := queryDB(db, o, limit, beforeSeq)
		if err == nil {
			return mergePending(items, pendItems, pendSeqs, limit), total + pendTotal
		}
		warnPersist(err)
	}
	mu.Lock()
	items, total := queryMemoryLocked(o, limit, beforeSeq), countMemoryLocked(o)
	mu.Unlock()
	return mergePending(items, pendItems, pendSeqs, limit), total + pendTotal
}

// resolveSeq 按记录 ID 解析序号：在途记录优先，其次数据库，最后内存环。找不到返回 0。
func resolveSeq(id string) int64 {
	mu.Lock()
	if p, ok := pending[id]; ok {
		mu.Unlock()
		return p.seq
	}
	mu.Unlock()
	if db := dbConn(); db != nil {
		var s int64
		if err := db.QueryRow(`SELECT seq FROM requests WHERE id = ?`, id).Scan(&s); err == nil {
			return s
		}
	}
	mu.Lock()
	defer mu.Unlock()
	for i := len(records) - 1; i >= 0; i-- {
		if records[i].ID == id {
			if s, ok := seqFromID(records[i].ID); ok {
				return s
			}
		}
	}
	return 0
}

// pendingMatchesLocked 筛选在途记录：返回满足条件的摘要（按 seq 倒序）、对应 seq 列表与匹配总数
// （total 不受 beforeSeq 影响）。beforeSeq > 0 时只保留 seq 更小的记录。调用方需持有 mu。
func pendingMatchesLocked(o QueryOpts, beforeSeq int64) (items []Record, seqs []int64, total int) {
	if len(pending) == 0 {
		return nil, nil, 0
	}
	entries := make([]*pendingEntry, 0, len(pending))
	for _, p := range pending {
		entries = append(entries, p)
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].seq > entries[j].seq })
	needle := strings.ToLower(o.Q)
	for _, p := range entries {
		r := &p.rec
		if o.From > 0 && r.TS < o.From {
			continue
		}
		if o.To > 0 && r.TS > o.To {
			continue
		}
		if o.Protocol != "" && o.Protocol != "all" && r.Protocol != o.Protocol {
			continue
		}
		if o.Outcome != "" && o.Outcome != "all" {
			if o.Outcome == "error" {
				if !IsErrorOutcome(r.Outcome) {
					continue
				}
			} else if r.Outcome != o.Outcome {
				continue
			}
		}
		if o.Model != "" && o.Model != "all" && r.Model != o.Model {
			continue
		}
		if needle != "" && !strings.Contains(recordSearchText(*r), needle) {
			continue
		}
		total++
		if beforeSeq > 0 && p.seq >= beforeSeq {
			continue
		}
		items = append(items, Summary(*r))
		seqs = append(seqs, p.seq)
	}
	return items, seqs, total
}

// mergePending 把已完结记录（seq 倒序）与在途记录（seq 倒序）按 seq 合并，截断到 limit。
// 若同一 ID 同时出现在两边（在查询间隙刚好完结），以已完结记录为准，跳过在途副本。
func mergePending(items []Record, pendItems []Record, pendSeqs []int64, limit int) []Record {
	if len(pendItems) == 0 {
		return items
	}
	seen := make(map[string]struct{}, len(items)+len(pendItems))
	for i := range items {
		seen[items[i].ID] = struct{}{}
	}
	filteredPend := make([]Record, 0, len(pendItems))
	filteredSeqs := make([]int64, 0, len(pendSeqs))
	for i := range pendItems {
		if _, dup := seen[pendItems[i].ID]; dup {
			continue
		}
		filteredPend = append(filteredPend, pendItems[i])
		filteredSeqs = append(filteredSeqs, pendSeqs[i])
	}
	if len(filteredPend) == 0 {
		return items
	}
	out := make([]Record, 0, limit)
	i, j := 0, 0
	for len(out) < limit && (i < len(items) || j < len(filteredPend)) {
		var sItem int64 = -1
		if i < len(items) {
			if s, ok := seqFromID(items[i].ID); ok {
				sItem = s
			} else {
				sItem = 0
			}
		}
		var sPend int64 = -1
		if j < len(filteredPend) {
			sPend = filteredSeqs[j]
		}
		if j >= len(filteredPend) || (i < len(items) && sItem >= sPend) {
			out = append(out, items[i])
			i++
		} else {
			out = append(out, filteredPend[j])
			j++
		}
	}
	return out
}

// queryMemory 是数据库不可用时的降级查询（基于内存环，语义与 queryDB 一致）。
func queryMemory(o QueryOpts, limit int) ([]Record, int) {
	beforeSeq := int64(0)
	if o.Before != "" {
		beforeSeq = resolveSeq(o.Before)
	}
	mu.Lock()
	defer mu.Unlock()
	return queryMemoryLocked(o, limit, beforeSeq), countMemoryLocked(o)
}

// queryMemoryLocked 在已持有 mu 时查询内存环（beforeSeq > 0 时只保留 seq 更小的记录）。
func queryMemoryLocked(o QueryOpts, limit int, beforeSeq int64) []Record {
	out := []Record{}
	needle := strings.ToLower(o.Q)
	for i := len(records) - 1; i >= 0; i-- {
		r := &records[i]
		if beforeSeq > 0 {
			if s, ok := seqFromID(r.ID); ok && s >= beforeSeq {
				continue
			}
		}
		if o.From > 0 && r.TS < o.From {
			continue
		}
		if o.To > 0 && r.TS > o.To {
			continue
		}
		if o.Protocol != "" && o.Protocol != "all" && r.Protocol != o.Protocol {
			continue
		}
		if o.Outcome != "" && o.Outcome != "all" {
			if o.Outcome == "error" {
				if !IsErrorOutcome(r.Outcome) {
					continue
				}
			} else if r.Outcome != o.Outcome {
				continue
			}
		}
		if o.Model != "" && o.Model != "all" && r.Model != o.Model {
			continue
		}
		if needle != "" && !strings.Contains(recordSearchText(*r), needle) {
			continue
		}
		if len(out) < limit {
			out = append(out, Summary(*r))
		}
	}
	return out
}

// countMemoryLocked 在已持有 mu 时统计内存环里满足筛选条件的条数。
func countMemoryLocked(o QueryOpts) int {
	needle := strings.ToLower(o.Q)
	n := 0
	for i := range records {
		r := &records[i]
		if o.From > 0 && r.TS < o.From {
			continue
		}
		if o.To > 0 && r.TS > o.To {
			continue
		}
		if o.Protocol != "" && o.Protocol != "all" && r.Protocol != o.Protocol {
			continue
		}
		if o.Outcome != "" && o.Outcome != "all" {
			if o.Outcome == "error" {
				if !IsErrorOutcome(r.Outcome) {
					continue
				}
			} else if r.Outcome != o.Outcome {
				continue
			}
		}
		if o.Model != "" && o.Model != "all" && r.Model != o.Model {
			continue
		}
		if needle != "" && !strings.Contains(recordSearchText(*r), needle) {
			continue
		}
		n++
	}
	return n
}

// Get 按 id 取记录（含请求体、响应体与密钥明文）。优先查 SQLite，不可用时退回内存环；
// 仍在途的请求（pending）返回其当前快照（outcome = "pending"）。
// 若该记录的正文在内存中已因全局预算被释放（降级路径），正文字段为空、截断标记为 false。
func Get(id string) (Record, bool) {
	mu.Lock()
	if p, ok := pending[id]; ok {
		rec := p.rec
		mu.Unlock()
		return rec, true
	}
	mu.Unlock()
	if db := dbConn(); db != nil {
		rec, ok, err := getDB(db, id)
		if err == nil {
			return rec, ok
		}
		warnPersist(err)
	}
	mu.Lock()
	defer mu.Unlock()
	for i := len(records) - 1; i >= 0; i-- {
		if records[i].ID == id {
			return records[i], true
		}
	}
	return Record{}, false
}

// Count 返回当前保留的请求记录总数（数据库可用时以数据库为准，含在途请求）。
func Count() int {
	mu.Lock()
	pend := len(pending)
	mu.Unlock()
	if db := dbConn(); db != nil {
		if n, err := countDB(db); err == nil {
			return int(n) + pend
		}
	}
	mu.Lock()
	defer mu.Unlock()
	return len(records)
}

// WindowStats 是滚动窗口聚合。
type WindowStats struct {
	RPM         int              `json:"rpm"`
	RPS         float64          `json:"rps"`
	Errors1m    int              `json:"errors1m"`
	ErrorRate1m float64          `json:"errorRate1m"`
	P50Ms       any              `json:"p50Ms"`
	Spark       map[string][]int `json:"spark"`
	SparkTokens []int            `json:"sparkTokens"`
	Req1m       int              `json:"req1m"`
	TokensIn1m  int64            `json:"tokensIn1m"`
	TokensOut1m int64            `json:"tokensOut1m"`
	Cached1m    int64            `json:"cachedTokens1m"`
	Tokens1m    int64            `json:"tokens1m"`
}

// Window 计算滚动窗口聚合（给 overview / SSE metrics 用）。
func Window() WindowStats {
	sec := nowSec()
	mu.Lock()
	defer mu.Unlock()
	rpm := 0
	req1m := 0
	errors1m := 0
	var tokIn, tokOut, tokCached int64
	sparkChat := make([]int, 0, bucketsN)
	sparkResp := make([]int, 0, bucketsN)
	sparkMsg := make([]int, 0, bucketsN)
	sparkTok := make([]int, 0, bucketsN)
	for i := bucketsN - 1; i >= 0; i-- {
		b := &buckets[((sec-int64(i))%bucketsN+bucketsN)%bucketsN]
		valid := b.t == sec-int64(i)
		if valid {
			rpm += b.total
			req1m += b.total
			errors1m += b.errors
			tokIn += int64(b.tokensIn)
			tokOut += int64(b.tokensOut)
			tokCached += int64(b.cachedTok)
			sparkChat = append(sparkChat, b.byProto["chat"])
			sparkResp = append(sparkResp, b.byProto["responses"])
			sparkMsg = append(sparkMsg, b.byProto["messages"])
			sparkTok = append(sparkTok, b.tokensIn+b.tokensOut)
		} else {
			sparkChat = append(sparkChat, 0)
			sparkResp = append(sparkResp, 0)
			sparkMsg = append(sparkMsg, 0)
			sparkTok = append(sparkTok, 0)
		}
	}
	lat := []int{}
	nowMs := time.Now().UnixMilli()
	for i := len(records) - 1; i >= 0 && len(lat) < 200; i-- {
		if records[i].TS >= nowMs-60000 {
			lat = append(lat, records[i].LatencyMs)
		} else {
			break
		}
	}
	sort.Ints(lat)
	var p50 any = nil
	if len(lat) > 0 {
		p50 = lat[len(lat)/2]
	}
	rate := 0.0
	if req1m > 0 {
		rate = math.Round(float64(errors1m)/float64(req1m)*10000) / 10000
	}
	return WindowStats{
		RPM: rpm,
		// 请求速率 = 近 1 分钟平均（req1m / 60），与总览 KPI「近 1 分钟」口径一致。
		// 旧实现取最近 5 秒桶平均，低频请求结束 5 秒后即归零。
		RPS:         math.Round(float64(req1m)/60*1000) / 1000,
		Errors1m:    errors1m,
		ErrorRate1m: rate,
		P50Ms:       p50,
		Spark:       map[string][]int{"chat": sparkChat, "responses": sparkResp, "messages": sparkMsg},
		SparkTokens: sparkTok,
		Req1m:       req1m,
		TokensIn1m:  tokIn,
		TokensOut1m: tokOut,
		Cached1m:    tokCached,
		Tokens1m:    tokIn + tokOut,
	}
}

const b36 = "0123456789abcdefghijklmnopqrstuvwxyz"

func base36(n int64) string {
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	var buf [16]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = b36[n%36]
		n /= 36
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}
