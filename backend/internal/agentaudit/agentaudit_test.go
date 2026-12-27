package agentaudit

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"ccp-console/internal/config"
)

// setup 重置配置与审计存储，返回临时根目录。
func setup(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	config.Init(dir)
	Init(dir)
	return dir
}

// countFileLines 统计审计文件中的非空行数。
func countFileLines(t *testing.T, path string) int {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("读取审计文件失败：%v", err)
	}
	n := 0
	for _, line := range strings.Split(string(b), "\n") {
		if strings.TrimSpace(line) != "" {
			n++
		}
	}
	return n
}

// readFileRecords 解析审计文件中的全部有效记录。
func readFileRecords(t *testing.T, path string) []Record {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("读取审计文件失败：%v", err)
	}
	out := make([]Record, 0)
	for _, line := range strings.Split(string(b), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		var r Record
		if err := json.Unmarshal([]byte(line), &r); err != nil {
			t.Fatalf("解析审计行失败：%v（%s）", err, line)
		}
		out = append(out, r)
	}
	return out
}

// seqsOf 提取记录切片的 seq 列表。
func seqsOf(items []Record) []int64 {
	out := make([]int64, len(items))
	for i, r := range items {
		out[i] = r.Seq
	}
	return out
}

// assertSeqs 断言记录切片的 seq 序列与期望一致。
func assertSeqs(t *testing.T, items []Record, want []int64, label string) {
	t.Helper()
	got := seqsOf(items)
	if len(got) != len(want) {
		t.Fatalf("%s：seq 序列长度错误，got=%v want=%v", label, got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("%s：seq 序列错误，got=%v want=%v", label, got, want)
		}
	}
}

// TestResultForStatus 验证状态码到结果分类的映射。
func TestResultForStatus(t *testing.T) {
	cases := []struct {
		status int
		want   string
	}{
		{200, "ok"},
		{204, "ok"},
		{299, "ok"},
		{429, "rate_limited"},
		{401, "denied"},
		{403, "denied"},
		{400, "error"},
		{404, "error"},
		{500, "error"},
		{0, "error"},
	}
	for _, tc := range cases {
		if got := ResultForStatus(tc.status); got != tc.want {
			t.Fatalf("ResultForStatus(%d) = %q，期望 %q", tc.status, got, tc.want)
		}
	}
}

// TestAddQueryAndSeq 验证追加、seq 递增、显式 seq 与全部查询过滤条件。
func TestAddQueryAndSeq(t *testing.T) {
	dir := setup(t)
	path := filepath.Join(dir, "agent-audit.jsonl")

	r1 := Add(Record{
		ID: "req-1", TS: 1000, EndTS: 1100, DurationMs: 100, Method: "GET", Path: "/agent/v1/project",
		Resource: "project", Action: "read", Project: "p1", KeyID: "agk_aaa", KeyName: "Alpha Key",
		KeyMask: "sk-agt-aaaa…aaaa", ClientIP: "203.0.113.1", Status: 200, OK: true, Result: "ok",
		DataScope: DataScope{Resource: "project", MaxRows: 100, IncludeBodies: true, Returned: 1}, BytesOut: 10,
	})
	r2 := Add(Record{
		ID: "req-2", TS: 2000, Method: "GET", Path: "/agent/v1/logs", Resource: "logs", Action: "read",
		Project: "p2", KeyID: "agk_bbb", KeyName: "Beta Key", ClientIP: "203.0.113.2", Status: 401,
		Result: "denied", ErrorCode: "key_revoked", ErrorMessage: "Agent 密钥已被撤销", BytesOut: 20,
	})
	r3 := Add(Record{
		ID: "req-3", TS: 3000, Method: "POST", Path: "/agent/v1/config", Resource: "config", Action: "write",
		Project: "p1", KeyID: "agk_aaa", KeyName: "Alpha Key", ClientIP: "203.0.113.3", Status: 429,
		Result: "rate_limited", ErrorCode: "rpm_exceeded", ErrorMessage: "触发每分钟请求上限", BytesOut: 30,
	})
	r4 := Add(Record{
		ID: "req-4", TS: 4000, Method: "GET", Path: "/agent/v1/models", Resource: "models", Action: "read",
		Project: "p2", KeyID: "agk_ccc", KeyName: "Gamma Key", ClientIP: "198.51.100.9", Status: 500,
		Result: "error", ErrorCode: "internal_error", ErrorMessage: "upstream failed", BytesOut: 40,
	})
	if r1.Seq != 1 || r2.Seq != 2 || r3.Seq != 3 || r4.Seq != 4 {
		t.Fatalf("seq 应依次递增 1..4，实际 %d %d %d %d", r1.Seq, r2.Seq, r3.Seq, r4.Seq)
	}
	if countFileLines(t, path) != 4 {
		t.Fatalf("文件应有 4 行，实际 %d", countFileLines(t, path))
	}

	// 全量查询：时间倒序。
	items, total := Query(QueryOpts{})
	if total != 4 {
		t.Fatalf("全量 total 应为 4，实际 %d", total)
	}
	assertSeqs(t, items, []int64{4, 3, 2, 1}, "全量查询")
	if items[3].ID != "req-1" || items[3].Path != "/agent/v1/project" || items[3].KeyName != "Alpha Key" {
		t.Fatalf("记录字段未正确保留：%+v", items[3])
	}
	if items[3].DataScope != r1.DataScope {
		t.Fatalf("DataScope 未正确保留：%+v vs %+v", items[3].DataScope, r1.DataScope)
	}

	cases := []struct {
		label string
		opts  QueryOpts
		want  []int64
		total int
	}{
		{"按 KeyID", QueryOpts{KeyID: "agk_aaa"}, []int64{3, 1}, 2},
		{"按 Resource", QueryOpts{Resource: "logs"}, []int64{2}, 1},
		{"按 Action", QueryOpts{Action: "write"}, []int64{3}, 1},
		{"按 Result", QueryOpts{Result: "denied"}, []int64{2}, 1},
		{"按 Project", QueryOpts{Project: "p2"}, []int64{4, 2}, 2},
		{"按 Status", QueryOpts{Status: 429}, []int64{3}, 1},
		{"From 含边界", QueryOpts{From: 2000}, []int64{4, 3, 2}, 3},
		{"To 含边界", QueryOpts{To: 3000}, []int64{3, 2, 1}, 3},
		{"From+To", QueryOpts{From: 2000, To: 3000}, []int64{3, 2}, 2},
		{"Before", QueryOpts{Before: 3}, []int64{2, 1}, 2},
		{"Q 匹配 KeyName 忽略大小写", QueryOpts{Q: "ALPHA"}, []int64{3, 1}, 2},
		{"Q 匹配 ErrorMessage", QueryOpts{Q: "upstream"}, []int64{4}, 1},
		{"Q 匹配 Path", QueryOpts{Q: "/agent/v1/logs"}, []int64{2}, 1},
		{"Q 匹配 ClientIP", QueryOpts{Q: "203.0.113.3"}, []int64{3}, 1},
		{"Q 匹配 ID 忽略大小写", QueryOpts{Q: "REQ-4"}, []int64{4}, 1},
		{"Q 无匹配", QueryOpts{Q: "no-such-keyword"}, []int64{}, 0},
		{"Limit 截断但 total 为全部匹配", QueryOpts{Limit: 2}, []int64{4, 3}, 4},
		{"Before+Limit", QueryOpts{Before: 4, Limit: 1}, []int64{3}, 3},
		{"组合过滤", QueryOpts{KeyID: "agk_aaa", Project: "p1", From: 2000}, []int64{3}, 1},
	}
	for _, tc := range cases {
		got, gotTotal := Query(tc.opts)
		if got == nil {
			t.Fatalf("%s：结果切片不应为 nil", tc.label)
		}
		assertSeqs(t, got, tc.want, tc.label)
		if gotTotal != tc.total {
			t.Fatalf("%s：total 应为 %d，实际 %d", tc.label, tc.total, gotTotal)
		}
	}

	// 显式 seq：保留传入值并推进 nextSeq，避免后续冲突。
	manual := Add(Record{Seq: 100, ID: "manual"})
	if manual.Seq != 100 {
		t.Fatalf("显式 seq 应保留 100，实际 %d", manual.Seq)
	}
	auto := Add(Record{ID: "auto"})
	if auto.Seq != 101 {
		t.Fatalf("显式 seq 后自动分配应为 101，实际 %d", auto.Seq)
	}
}

// TestQueryLimitDefaultsAndPaging 验证默认 limit=100、上限 500、total 统计与 Before 分页。
func TestQueryLimitDefaultsAndPaging(t *testing.T) {
	setup(t)
	for i := 1; i <= 505; i++ {
		r := Add(Record{TS: int64(1000 + i), Status: 200, Result: "ok", ID: fmt.Sprintf("r-%03d", i)})
		if r.Seq != int64(i) {
			t.Fatalf("第 %d 条记录 seq 错误：%d", i, r.Seq)
		}
	}

	items, total := Query(QueryOpts{})
	if len(items) != 100 || total != 505 {
		t.Fatalf("默认 limit 应为 100 且 total=505，实际 len=%d total=%d", len(items), total)
	}
	if items[0].Seq != 505 || items[99].Seq != 406 {
		t.Fatalf("默认 limit 返回的 seq 范围错误：%d..%d", items[0].Seq, items[99].Seq)
	}

	items, total = Query(QueryOpts{Limit: 1000})
	if len(items) != 500 || total != 505 {
		t.Fatalf("limit 上限应为 500，实际 len=%d total=%d", len(items), total)
	}
	if items[0].Seq != 505 || items[499].Seq != 6 {
		t.Fatalf("limit=500 返回的 seq 范围错误：%d..%d", items[0].Seq, items[499].Seq)
	}

	items, total = Query(QueryOpts{Limit: 5})
	if len(items) != 5 || total != 505 {
		t.Fatalf("limit=5 应返回 5 条且 total=505，实际 len=%d total=%d", len(items), total)
	}

	// Before 分页：第二页接着上一页最旧 seq。
	page1, _ := Query(QueryOpts{Limit: 10})
	page2, page2Total := Query(QueryOpts{Before: page1[len(page1)-1].Seq, Limit: 10})
	if page1[9].Seq != 496 {
		t.Fatalf("第一页最后一条应为 496，实际 %d", page1[9].Seq)
	}
	if len(page2) != 10 || page2[0].Seq != 495 || page2[9].Seq != 486 {
		t.Fatalf("第二页 seq 错误：%v", seqsOf(page2))
	}
	if page2Total != 495 {
		t.Fatalf("Before=496 的 total 应为 495，实际 %d", page2Total)
	}

	// From/To 时间范围过滤。
	items, total = Query(QueryOpts{From: 1500, To: 1504})
	if total != 5 {
		t.Fatalf("时间范围 total 应为 5，实际 %d", total)
	}
	assertSeqs(t, items, []int64{504, 503, 502, 501, 500}, "时间范围")
}

// TestPersistence 验证重新 Init 后记录保留、seq 续接、跳过无效行与空库启动。
func TestPersistence(t *testing.T) {
	dir := setup(t)
	Add(Record{ID: "p-1", TS: 100, Path: "/a", KeyID: "agk_1", Status: 200, Result: "ok"})
	Add(Record{ID: "p-2", TS: 200, Path: "/b", KeyID: "agk_1", Status: 403, Result: "denied",
		ErrorMessage: "denied by policy"})
	Add(Record{ID: "p-3", TS: 300, Path: "/c", KeyID: "agk_2", Status: 500, Result: "error"})

	// 重新 Init 后仍能查到全部记录，且顺序与字段一致。
	Init(dir)
	items, total := Query(QueryOpts{})
	if total != 3 {
		t.Fatalf("重新 Init 后 total 应为 3，实际 %d", total)
	}
	assertSeqs(t, items, []int64{3, 2, 1}, "重新 Init 后查询")
	if items[2].ID != "p-1" || items[2].Path != "/a" || items[2].KeyID != "agk_1" || items[2].Status != 200 {
		t.Fatalf("重启后字段丢失：%+v", items[2])
	}
	if items[1].ErrorMessage != "denied by policy" || items[1].Result != "denied" {
		t.Fatalf("重启后错误信息丢失：%+v", items[1])
	}

	// seq 续接。
	next := Add(Record{ID: "p-4", TS: 400, Status: 200, Result: "ok"})
	if next.Seq != 4 {
		t.Fatalf("重新 Init 后 seq 应续接为 4，实际 %d", next.Seq)
	}

	// 文件中混入无效行：Init 跳过无效行，保留有效记录并继续续接 seq。
	path := filepath.Join(dir, "agent-audit.jsonl")
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatalf("打开审计文件失败：%v", err)
	}
	if _, err := f.WriteString("{broken json line\n"); err != nil {
		_ = f.Close()
		t.Fatalf("写入无效行失败：%v", err)
	}
	_ = f.Close()

	Init(dir)
	items, total = Query(QueryOpts{})
	if total != 4 {
		t.Fatalf("跳过无效行后 total 应为 4，实际 %d", total)
	}
	assertSeqs(t, items, []int64{4, 3, 2, 1}, "含无效行重新 Init")
	next = Add(Record{ID: "p-5", Status: 200, Result: "ok"})
	if next.Seq != 5 {
		t.Fatalf("含无效行重新 Init 后 seq 应续接为 5，实际 %d", next.Seq)
	}

	// 文件不存在：从空开始，seq 从 1 开始。
	Init(t.TempDir())
	items, total = Query(QueryOpts{})
	if items == nil || len(items) != 0 || total != 0 {
		t.Fatalf("空库查询应返回非 nil 空切片：%#v total=%d", items, total)
	}
	first := Add(Record{ID: "first"})
	if first.Seq != 1 {
		t.Fatalf("空库首条记录 seq 应为 1，实际 %d", first.Seq)
	}
}

// TestRingAndFileTrim 验证环形缓冲上限 2000 与文件超过 2*MaxRecords 后的原子裁剪。
func TestRingAndFileTrim(t *testing.T) {
	dir := setup(t)
	path := filepath.Join(dir, "agent-audit.jsonl")

	// 写入 2005 条：内存只保留最后 2000 条（seq 6..2005）。
	for i := 1; i <= MaxRecords+5; i++ {
		r := Add(Record{TS: int64(i), Status: 200, Result: "ok", ID: fmt.Sprintf("t-%d", i)})
		if r.Seq != int64(i) {
			t.Fatalf("第 %d 条 seq 错误：%d", i, r.Seq)
		}
	}
	store.mu.Lock()
	ringLen := len(store.ring)
	var firstSeq, lastSeq int64
	if ringLen > 0 {
		firstSeq = store.ring[0].Seq
		lastSeq = store.ring[ringLen-1].Seq
	}
	store.mu.Unlock()
	if ringLen != MaxRecords || firstSeq != 6 || lastSeq != int64(MaxRecords+5) {
		t.Fatalf("环形缓冲应为 2000 条且 seq 6..2005，实际 len=%d first=%d last=%d", ringLen, firstSeq, lastSeq)
	}
	if _, total := Query(QueryOpts{}); total != MaxRecords {
		t.Fatalf("环形缓冲 total 应为 2000，实际 %d", total)
	}
	if items, total := Query(QueryOpts{Limit: 500}); len(items) != 500 || total != MaxRecords || items[0].Seq != 2005 || items[499].Seq != 1506 {
		t.Fatalf("环形缓冲倒序范围错误：len=%d total=%d", len(items), total)
	}
	if _, total := Query(QueryOpts{Before: 6}); total != 0 {
		t.Fatalf("被淘汰的 seq<6 不应被查到，total=%d", total)
	}
	if items, total := Query(QueryOpts{Before: 7}); total != 1 || len(items) != 1 || items[0].Seq != 6 {
		t.Fatalf("Before=7 应只剩 seq 6：%v total=%d", seqsOf(items), total)
	}
	// 此时文件累计 2005 行，尚未超过 2*MaxRecords。
	if n := countFileLines(t, path); n != MaxRecords+5 {
		t.Fatalf("裁剪前文件行数应为 2005，实际 %d", n)
	}

	// 继续写入到第 4001 条：文件累计行数超过 4000 触发原子重写，只保留 2000 条。
	for i := MaxRecords + 6; i <= 2*MaxRecords+1; i++ {
		r := Add(Record{TS: int64(i), Status: 200, Result: "ok", ID: fmt.Sprintf("t-%d", i)})
		if r.Seq != int64(i) {
			t.Fatalf("第 %d 条 seq 错误：%d", i, r.Seq)
		}
	}
	if n := countFileLines(t, path); n != MaxRecords {
		t.Fatalf("触发裁剪后文件行数应为 2000，实际 %d", n)
	}
	fileRecords := readFileRecords(t, path)
	if len(fileRecords) != MaxRecords {
		t.Fatalf("裁剪后文件有效记录应为 2000，实际 %d", len(fileRecords))
	}
	if fileRecords[0].Seq != 2002 || fileRecords[len(fileRecords)-1].Seq != int64(2*MaxRecords+1) {
		t.Fatalf("裁剪后文件 seq 范围错误：%d..%d", fileRecords[0].Seq, fileRecords[len(fileRecords)-1].Seq)
	}

	// 重新 Init 后仍是 2000 条，seq 继续从 4002 递增。
	Init(dir)
	if _, total := Query(QueryOpts{}); total != MaxRecords {
		t.Fatalf("裁剪后重新 Init 的 total 应为 2000，实际 %d", total)
	}
	if next := Add(Record{Status: 200, Result: "ok"}); next.Seq != int64(2*MaxRecords+2) {
		t.Fatalf("裁剪后重新 Init 的 seq 应续接为 %d，实际 %d", 2*MaxRecords+2, next.Seq)
	}
}

// TestWriteFailureDoesNotAffectCaller 验证落盘失败只记录 warn 日志，不影响内存记录与返回值。
func TestWriteFailureDoesNotAffectCaller(t *testing.T) {
	dir := setup(t)
	// 把目标文件路径占成目录，使追加写入必然失败。
	if err := os.MkdirAll(filepath.Join(dir, "agent-audit.jsonl"), 0755); err != nil {
		t.Fatalf("创建占位目录失败：%v", err)
	}
	Init(dir)

	r := Add(Record{ID: "mem-only", TS: time.Now().UnixMilli(), Status: 200, Result: "ok"})
	if r.Seq != 1 {
		t.Fatalf("落盘失败时仍应分配 seq=1，实际 %d", r.Seq)
	}
	items, total := Query(QueryOpts{})
	if total != 1 || len(items) != 1 || items[0].ID != "mem-only" {
		t.Fatalf("落盘失败时内存记录应可查询：%v total=%d", seqsOf(items), total)
	}
}
