// Package telemetry 对应 telemetry.mjs：请求环形缓冲 + 每秒桶 + 订阅（SSE 用）。
package telemetry

import (
	"fmt"
	"math"
	"sort"
	"strings"
	"sync"
	"time"
)

const reqCap = 2000
const bucketsN = 60

// Record 是一条请求遥测记录（只存元数据）。
type Record struct {
	ID           string `json:"id"`
	TS           int64  `json:"ts"`
	EndTS        int64  `json:"endTs"`
	Protocol     string `json:"protocol"`
	Model        string `json:"model"`
	Stream       bool   `json:"stream"`
	Status       int    `json:"status"`
	Outcome      string `json:"outcome"`
	ErrorType    any    `json:"errorType"`
	LatencyMs    int    `json:"latencyMs"`
	TTFTMs       any    `json:"ttftMs"`
	InputTokens  int    `json:"inputTokens"`
	OutputTokens int    `json:"outputTokens"`
	CachedTokens int    `json:"cachedTokens"`
	Retries      int    `json:"retries"`
	KeyID        any    `json:"keyId"`
	BytesIn      int    `json:"bytesIn"`
	BytesOut     int    `json:"bytesOut"`
}

// Incoming 是 recordRequest 的输入。
type Incoming struct {
	Protocol     string
	Model        string
	Stream       bool
	Status       int
	Outcome      string
	ErrorType    string
	LatencyMs    float64
	TTFTMs       *float64
	InputTokens  int
	OutputTokens int
	CachedTokens int
	Retries      int
	KeyID        string
	BytesIn      int
	BytesOut     int
}

type bucket struct {
	t         int64
	total     int
	errors    int
	byProto   map[string]int
	tokensIn  int
	tokensOut int
}

var (
	mu       sync.Mutex
	records  []Record
	seq      int64
	subs     = map[int]func(Record){}
	subNext  int
	buckets  [bucketsN]bucket
)

func nowSec() int64 { return time.Now().Unix() }

func bucketFor(sec int64) *bucket {
	b := &buckets[((sec%bucketsN)+bucketsN)%bucketsN]
	if b.t != sec {
		b.t = sec
		b.total = 0
		b.errors = 0
		b.byProto = nil
		b.tokensIn = 0
		b.tokensOut = 0
	}
	if b.byProto == nil {
		b.byProto = map[string]int{}
	}
	return b
}

// IsErrorOutcome 判断 outcome 是否算错误。
func IsErrorOutcome(outcome string) bool {
	return outcome != "ok" && outcome != "retry_recovered" && outcome != "aborted"
}

// Subscribe 订阅新请求记录；返回取消函数。
func Subscribe(fn func(Record)) func() {
	mu.Lock()
	id := subNext
	subNext++
	subs[id] = fn
	mu.Unlock()
	return func() { mu.Lock(); delete(subs, id); mu.Unlock() }
}

// Record 在协议 handler 出口调用。
func RecordRequest(in Incoming) Record {
	ts := time.Now().UnixMilli()
	mu.Lock()
	seq++
	id := fmt.Sprintf("req_%s_%s", base36(seq), base36(ts))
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
	rec := Record{
		ID: id, TS: ts, EndTS: ts, Protocol: in.Protocol, Model: in.Model, Stream: in.Stream,
		Status: status, Outcome: outcome, ErrorType: errorType, LatencyMs: latency, TTFTMs: ttft,
		InputTokens: in.InputTokens, OutputTokens: in.OutputTokens, CachedTokens: in.CachedTokens,
		Retries: in.Retries, KeyID: keyID, BytesIn: in.BytesIn, BytesOut: in.BytesOut,
	}
	if rec.Protocol == "" {
		rec.Protocol = "chat"
	}
	records = append(records, rec)
	if len(records) > reqCap {
		records = records[len(records)-reqCap:]
	}
	b := bucketFor(ts / 1000)
	b.total++
	if IsErrorOutcome(rec.Outcome) {
		b.errors++
	}
	if b.byProto == nil {
		b.byProto = map[string]int{}
	}
	if _, ok := map[string]bool{"chat": true, "responses": true, "messages": true}[rec.Protocol]; ok {
		b.byProto[rec.Protocol]++
	}
	b.tokensIn += rec.InputTokens
	b.tokensOut += rec.OutputTokens
	listeners := make([]func(Record), 0, len(subs))
	for _, cb := range subs {
		listeners = append(listeners, cb)
	}
	mu.Unlock()
	for _, cb := range listeners {
		func() {
			defer func() { _ = recover() }()
			cb(rec)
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
}

// Query 倒序查询，过滤 protocol/outcome/model/q，游标 before（id），limit。
func Query(o QueryOpts) []Record {
	limit := o.Limit
	if limit <= 0 {
		limit = 100
	}
	mu.Lock()
	defer mu.Unlock()
	out := []Record{}
	start := len(records) - 1
	if o.Before != "" {
		for i := len(records) - 1; i >= 0; i-- {
			if records[i].ID == o.Before {
				start = i - 1
				break
			}
		}
	}
	needle := strings.ToLower(o.Q)
	for i := start; i >= 0; i-- {
		r := records[i]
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
		if needle != "" {
			hay := strings.ToLower(fmt.Sprintf("%s %s %s %s %v", r.ID, r.Model, r.Protocol, r.Outcome, r.ErrorType))
			if !strings.Contains(hay, needle) {
				continue
			}
		}
		out = append(out, r)
		if len(out) >= limit {
			break
		}
	}
	return out
}

// Get 按 id 取记录。
func Get(id string) (Record, bool) {
	mu.Lock()
	defer mu.Unlock()
	for i := len(records) - 1; i >= 0; i-- {
		if records[i].ID == id {
			return records[i], true
		}
	}
	return Record{}, false
}

// Count 返回记录数。
func Count() int {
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
	Req1m       int              `json:"req1m"`
}

// Window 计算滚动窗口聚合（给 overview / SSE metrics 用）。
func Window() WindowStats {
	sec := nowSec()
	mu.Lock()
	defer mu.Unlock()
	rpm := 0
	req1m := 0
	errors1m := 0
	sparkChat := make([]int, 0, bucketsN)
	sparkResp := make([]int, 0, bucketsN)
	sparkMsg := make([]int, 0, bucketsN)
	for i := bucketsN - 1; i >= 0; i-- {
		b := &buckets[((sec-int64(i))%bucketsN+bucketsN)%bucketsN]
		valid := b.t == sec-int64(i)
		if valid {
			rpm += b.total
			req1m += b.total
			errors1m += b.errors
			sparkChat = append(sparkChat, b.byProto["chat"])
			sparkResp = append(sparkResp, b.byProto["responses"])
			sparkMsg = append(sparkMsg, b.byProto["messages"])
		} else {
			sparkChat = append(sparkChat, 0)
			sparkResp = append(sparkResp, 0)
			sparkMsg = append(sparkMsg, 0)
		}
	}
	recent := 0
	for i := 0; i < 5; i++ {
		b := &buckets[((sec-int64(i))%bucketsN+bucketsN)%bucketsN]
		if b.t == sec-int64(i) {
			recent += b.total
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
		RPM:         rpm,
		RPS:         math.Round(float64(recent)/5*100) / 100,
		Errors1m:    errors1m,
		ErrorRate1m: rate,
		P50Ms:       p50,
		Spark:       map[string][]int{"chat": sparkChat, "responses": sparkResp, "messages": sparkMsg},
		Req1m:       req1m,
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
