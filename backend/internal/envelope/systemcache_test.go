package envelope

import (
	"encoding/json"
	"strings"
	"testing"
)

func buildTestBody(sys []string, msgs []map[string]any) map[string]any {
	blocks := make([]any, 0, len(sys))
	for _, s := range sys {
		blocks = append(blocks, map[string]any{"type": "text", "text": s})
	}
	anyMsgs := make([]any, 0, len(msgs))
	for _, m := range msgs {
		anyMsgs = append(anyMsgs, m)
	}
	return map[string]any{
		"params": map[string]any{
			"model":    "gpt-6-luna",
			"system":   blocks,
			"messages": anyMsgs,
		},
	}
}

func userMsg(t string) map[string]any {
	return map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": t}}}
}

func sysTexts(body map[string]any) []string {
	p := body["params"].(map[string]any)
	bs := systemBlocksOf(p["system"])
	out := make([]string, len(bs))
	for i, b := range bs {
		out[i], _ = b["text"].(string)
	}
	return out
}

func resetConvStore() {
	convMu.Lock()
	convStore = map[string]*convState{}
	msgBaselineBytes = 0
	convMu.Unlock()
}

// TestLargeDynamicSystemBlockMovedToEphemeralTail 验证逐轮变化的大 system 块：
// 因为 system 区位于 prompt 最前端，任何变化都会让其后内容全部失配，故整块移出 system、
// 作为本轮临时尾部追加到消息末尾（不跨轮累积），system 区只保留稳定块。
func TestLargeDynamicSystemBlockMovedToEphemeralTail(t *testing.T) {
	resetConvStore()
	head := strings.Repeat("稳定设定行 stable rule line\n", 120)
	tail := strings.Repeat("稳定规则尾部 stable tail line\n", 120)
	block := func(mid string) string { return head + mid + tail }
	mk := func(mid string, extraTurns int) map[string]any {
		msgs := []map[string]any{userMsg("q1")}
		for i := 0; i < extraTurns; i++ {
			msgs = append(msgs, map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "text", "text": "a"}}}, userMsg("q"))
		}
		return buildTestBody([]string{"stable sys", block(mid)}, msgs)
	}

	// 首轮冷启动：无法判断哪段是随机的，大块保持原样作为基线
	t1 := mk("随机段落 A random pick one\n", 0)
	RelocateDynamicSystem(t1, "big-sys")
	if got := sysTexts(t1); len(got) != 2 || got[1] != block("随机段落 A random pick one\n") {
		t.Fatalf("冷启动首轮不应改动大块，sys=%d", len(got))
	}

	// 第 2 轮：变化的大块整体移出 system，稳定块保留；整块内容作为末尾临时尾部
	t2 := mk("随机段落 B random pick two\n", 1)
	if n := RelocateDynamicSystem(t2, "big-sys"); n == 0 {
		t.Fatal("第 2 轮应识别并移出变化的大 system 块")
	}
	if got := sysTexts(t2); len(got) != 1 || got[0] != "stable sys" {
		t.Fatalf("system 区应只保留稳定块，got %d 块", len(got))
	}
	p2 := t2["params"].(map[string]any)
	m2 := p2["messages"].([]any)
	last2 := m2[len(m2)-1].(map[string]any)
	body2, _ := userMessageText(last2)
	if body2 != block("随机段落 B random pick two\n") {
		t.Fatalf("变化的大 system 块应整块追加为末尾 user 消息，got len %d", len(body2))
	}

	// 第 3 轮换新随机中段：system 仍只保留稳定块，新内容作为本轮临时尾部，不累积
	t3 := mk("随机段落 C random pick three\n", 2)
	RelocateDynamicSystem(t3, "big-sys")
	if got := sysTexts(t3); len(got) != 1 || got[0] != "stable sys" {
		t.Fatalf("后续轮 system 区必须逐字节稳定，got %d 块", len(got))
	}
	m3 := len(t3["params"].(map[string]any)["messages"].([]any))
	if m3 != len(m2)+2 {
		t.Fatalf("临时尾部不跨轮累积：t2 msgs=%d t3 msgs=%d（期望仅新增一轮 assistant+user）", len(m2), m3)
	}

	// 第 4 轮客户端原样重发第 3 轮的同一大块（仅新增对话轮次）：system 仍稳定，消息仅新增本轮对话
	t4 := mk("随机段落 C random pick three\n", 3)
	RelocateDynamicSystem(t4, "big-sys")
	m4 := len(t4["params"].(map[string]any)["messages"].([]any))
	if m4 != m3+2 {
		t.Fatalf("同一大块重发不应额外累积：t3=%d t4=%d（期望仅新增一轮 assistant+user）", m3, m4)
	}
}

// TestLongUserMessageStableHeadAndPrefixStability 验证长历史用户消息被逐轮重新抽样时：
// 保留跨轮稳定的头部、其余内容作为临时尾部追加到末尾（不跨轮累积），
// 上一轮的客户端消息保持严格前缀，且重试幂等。
func TestLongUserMessageStableHeadAndPrefixStability(t *testing.T) {
	resetConvStore()
	head := strings.Repeat("世界书稳定条目 stable lorebook line\n", 200)
	tail := strings.Repeat("设定尾部稳定条目 stable tail lore\n", 200)
	block := func(mid string) string { return head + mid + tail }
	mk := func(mid string, extraTurns int) map[string]any {
		msgs := []map[string]any{userMsg(block(mid))}
		for i := 0; i < extraTurns; i++ {
			msgs = append(msgs, map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "text", "text": "ok"}}}, userMsg("next"))
		}
		return buildTestBody([]string{"sys"}, msgs)
	}

	// 首轮只记录基线，不改写消息（长消息在历史中，后面还有最新输入）
	t1 := mk("随机条目 alpha\n", 1)
	RelocateDynamicSystem(t1, "mid-msg")
	if got, _ := userMessageText(t1["params"].(map[string]any)["messages"].([]any)[0].(map[string]any)); got != block("随机条目 alpha\n") {
		t.Fatal("首轮不应改写长消息")
	}

	// 第 2 轮：只保留稳定头，变化的中段与尾部整体迁出到末尾 user 消息
	t2 := mk("随机条目 beta\n", 2)
	RelocateDynamicSystem(t2, "mid-msg")
	msgs2 := t2["params"].(map[string]any)["messages"].([]any)
	got2, _ := userMessageText(msgs2[0].(map[string]any))
	if got2 != head {
		t.Fatalf("第 2 轮长消息应只保留稳定头，got len %d want %d", len(got2), len(head))
	}
	last2 := msgs2[len(msgs2)-1].(map[string]any)
	if txt, _ := userMessageText(last2); !strings.Contains(txt, "随机条目 beta") || !strings.Contains(txt, tail) {
		t.Fatalf("迁出的中段与尾部应追加在末尾，got len %d", len(txt))
	}

	// 第 3 轮换新中段：上一轮的客户端消息（除末尾临时尾部）必须是本轮严格前缀
	t3 := mk("随机条目 gamma\n", 3)
	RelocateDynamicSystem(t3, "mid-msg")
	msgs3 := t3["params"].(map[string]any)["messages"].([]any)
	if len(msgs3) != len(msgs2)+2 {
		t.Fatalf("第 3 轮应比第 2 轮多 2 条客户端消息：%d vs %d", len(msgs3), len(msgs2))
	}
	for i := 0; i < len(msgs2)-1; i++ {
		a, _ := json.Marshal(msgs2[i])
		b, _ := json.Marshal(msgs3[i])
		if string(a) != string(b) {
			t.Fatalf("第 %d 条消息与上一轮不一致，前缀缓存会断", i)
		}
	}
	if got3, _ := userMessageText(msgs3[0].(map[string]any)); got3 != head {
		t.Fatalf("第 3 轮稳定头必须与第 2 轮逐字节一致，got len %d", len(got3))
	}
	last3 := msgs3[len(msgs3)-1].(map[string]any)
	if txt, _ := userMessageText(last3); !strings.Contains(txt, "随机条目 gamma") || !strings.Contains(txt, tail) {
		t.Fatalf("第 3 轮临时尾部应为新内容，got len %d", len(txt))
	}

	// 重试同一 body 必须得到完全相同的信封（不重复追加、消息改写原样重放）
	t3r := mk("随机条目 gamma\n", 3)
	RelocateDynamicSystem(t3r, "mid-msg")
	msgs3r := t3r["params"].(map[string]any)["messages"].([]any)
	if len(msgs3r) != len(msgs3) {
		t.Fatalf("重试不得重复追加：%d vs %d", len(msgs3r), len(msgs3))
	}
	for i := range msgs3 {
		a, _ := json.Marshal(msgs3[i])
		b, _ := json.Marshal(msgs3r[i])
		if string(a) != string(b) {
			t.Fatalf("重试第 %d 条消息不一致", i)
		}
	}
}

func TestColdMoveDynamicTailAndPersistReplay(t *testing.T) {
	resetConvStore()
	anchor := strings.Repeat("stable rule ", 200) // 2400 chars
	mk := func(dyn string, extraTurns int) map[string]any {
		msgs := []map[string]any{userMsg("first question")}
		for i := 0; i < extraTurns; i++ {
			msgs = append(msgs, map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "text", "text": "ok"}}}, userMsg(strings.Repeat("next ", i+2)))
		}
		b := buildTestBody([]string{anchor + "\n", dyn}, msgs)
		p := b["params"].(map[string]any)
		systemBlocksOf(p["system"])[0]["cache_control"] = map[string]any{"type": "ephemeral"}
		return b
	}

	t1 := mk("<env>git M a.ts</env>", 0)
	RelocateDynamicSystem(t1, "cold-1")
	if len(sysTexts(t1)) != 1 || sysTexts(t1)[0] != anchor+"\n" {
		t.Fatalf("cold start should strip non-cc small dynamic tail after breakpoint anchor, got %v", sysTexts(t1))
	}
	p1Msgs := t1["params"].(map[string]any)["messages"].([]any)
	last1 := p1Msgs[len(p1Msgs)-1].(map[string]any)
	if last1["role"] != "user" || !strings.Contains(strOf(last1["content"].([]any)[0].(map[string]any)["text"]), "git M a.ts") {
		t.Fatalf("moved dyn must appear as trailing user message, got %#v", last1)
	}

	// Turn 2: previous request's messages must be a strict prefix of turn 2's messages (persist replay)
	t2 := mk("<env>git M b.ts</env>", 1)
	RelocateDynamicSystem(t2, "cold-1")
	p2Msgs := t2["params"].(map[string]any)["messages"].([]any)
	if len(p2Msgs) < len(p1Msgs)+2 {
		t.Fatalf("expected replay + new inserts + new client msgs, got %d vs %d", len(p2Msgs), len(p1Msgs))
	}
	last1Text := strOf(last1["content"].([]any)[0].(map[string]any)["text"])
	foundIdx := -1
	for i, m := range p2Msgs {
		mm := m.(map[string]any)
		if strOf(mm["content"].([]any)[0].(map[string]any)["text"]) == last1Text {
			foundIdx = i
			break
		}
	}
	if foundIdx != 1 {
		t.Fatalf("turn1's migrated insert must be replayed at the same boundary (index 1), found at %d", foundIdx)
	}
	if sysTexts(t2)[0] != anchor+"\n" || len(sysTexts(t2)) != 1 {
		t.Fatalf("kept system must remain byte-identical across turns, got %q", sysTexts(t2))
	}
}

func TestRelocateKeepsBytesAndAvoidsEmptySystem(t *testing.T) {
	resetConvStore()

	// 两个小块都没有断点锚点（sys[0] 无 cc 且 < 1200 字符）→ 冷启动不搬；第 2 轮 LCS 识别出 sys[1] 变化才搬。
	mk := func(dyn string) map[string]any {
		return map[string]any{
			"params": map[string]any{
				"model":  "gpt-6-luna",
				"system": []map[string]any{{"type": "text", "text": "STATIC-A\n"}, {"type": "text", "text": dyn}},
				"messages": []any{
					userMsg("opening question"),
					userMsg("next"),
				},
			},
		}
	}

	turn1 := mk("env t=1")
	RelocateDynamicSystem(turn1, "conv-byte")
	if len(sysTexts(turn1)) != 2 {
		t.Fatalf("no anchor before block 1: cold start must not move, got %v", sysTexts(turn1))
	}

	turn2 := mk("env t=2")
	if n := RelocateDynamicSystem(turn2, "conv-byte"); n != 1 {
		t.Fatalf("turn 2 should move changed small tail block, moved=%d", n)
	}
	got := sysTexts(turn2)
	if len(got) != 1 || got[0] != "STATIC-A\n" {
		t.Fatalf("kept block bytes must stay byte-identical, got %q", got)
	}

	// 全部块都动态时不得把 system 迁空
	resetConvStore()
	only := func(t string) map[string]any {
		return map[string]any{"params": map[string]any{"model": "gpt-6-luna", "system": []map[string]any{{"type": "text", "text": t}}, "messages": []any{userMsg("q1")}}}
	}
	b1 := only("dyn time 1")
	RelocateDynamicSystem(b1, "conv-empty")
	b2 := only("dyn time 2")
	RelocateDynamicSystem(b2, "conv-empty")
	p2 := b2["params"].(map[string]any)
	if s := systemBlocksOf(p2["system"]); len(s) != 1 {
		t.Fatalf("system must never be deleted/emptied by relocation: %#v", p2["system"])
	}
}

// TestSingleBlockLcpCutTailAndRetryIdempotency 验证单块合并 system（New API 拼接形态）：
// 整块移出会让 system 变空，故退回 LCP 尾切保留稳定前缀、动态尾段移到末尾，且重试幂等。
func TestSingleBlockLcpCutTailAndRetryIdempotency(t *testing.T) {
	resetConvStore()
	base := strings.Repeat("prefix rule line\n", 150) // 2550 chars of prefix lines
	mkBody := func(tail string) map[string]any {
		return buildTestBody([]string{base + tail}, []map[string]any{userMsg("u1"), map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "text", "text": "a1"}}}, userMsg("u2")})
	}
	// Turn 1 cold start on single block: cannot move whole block -> stays intact
	b1 := mkBody("git status M file_1.ts\n")
	RelocateDynamicSystem(b1, "lcp-1")
	if len(sysTexts(b1)) != 1 || sysTexts(b1)[0] != base+"git status M file_1.ts\n" {
		t.Fatalf("turn1 single block must stay intact, got len %v", sysTexts(b1))
	}

	// Turn 2: same base prefix + different tail -> LCP cut tail at newline boundary, keep block == exact prefix of turn 1 text
	b2 := mkBody("git status M file_2.ts\n")
	RelocateDynamicSystem(b2, "lcp-1")
	s2 := sysTexts(b2)
	if len(s2) != 1 || s2[0] != base {
		t.Fatalf("expected LCP tail cut to keep exact base prefix (%d bytes), got len=%d", len(base), len(s2[0]))
	}

	// Retry identical client body -> must produce identical wire output (idempotent, not double-appended)
	b2Retry := mkBody("git status M file_2.ts\n")
	if n := RelocateDynamicSystem(b2Retry, "lcp-1"); n != 0 {
		t.Fatalf("retry must report 0 new moves, got %d", n)
	}
	m2orig := b2["params"].(map[string]any)["messages"].([]any)
	m2retry := b2Retry["params"].(map[string]any)["messages"].([]any)
	if len(m2orig) != len(m2retry) {
		t.Fatalf("retry must not append duplicate inserts: %d vs %d", len(m2orig), len(m2retry))
	}
}

func TestCloneEnvelopeForRewriteDoesNotMutateCaller(t *testing.T) {
	resetConvStore()
	orig := buildTestBody([]string{strings.Repeat("rule ", 300), "dyn-1"}, []map[string]any{userMsg("hi")})
	origSysLen := len(systemBlocksOf(orig["params"].(map[string]any)["system"]))
	origMsgLen := len(orig["params"].(map[string]any)["messages"].([]any))
	cp := CloneEnvelopeForRewrite(orig)
	RelocateDynamicSystem(cp, "clone-test")
	CapBreakpoints(cp)
	if len(systemBlocksOf(orig["params"].(map[string]any)["system"])) != origSysLen || len(orig["params"].(map[string]any)["messages"].([]any)) != origMsgLen {
		t.Fatal("CloneEnvelopeForRewrite must leave original body untouched")
	}
}

func TestNormalizeSessionUUIDCases(t *testing.T) {
	u := "cccccccc-1111-4222-8333-123456789abc"
	if got := NormalizeSessionUUID(u); got != u {
		t.Fatalf("valid UUID must pass through, got %s", got)
	}
	j := `{"device_id":"abc","session_id":"` + u + `"}`
	if got := NormalizeSessionUUID(j); got != u {
		t.Fatalf("JSON metadata.user_id should extract session_id, got %s", got)
	}
	a := NormalizeSessionUUID("custom-cache-key-123")
	b := NormalizeSessionUUID("custom-cache-key-123")
	if a != b || a == u {
		t.Fatalf("non-UUID key must map deterministically: %s vs %s", a, b)
	}
}

func TestCapBreakpointsOrder(t *testing.T) {
	body := buildTestBody([]string{"s0", "s1", "s2"}, []map[string]any{userMsg("u0"), userMsg("u1"), userMsg("u2")})
	p := body["params"].(map[string]any)
	for _, bm := range systemBlocksOf(p["system"]) {
		bm["cache_control"] = map[string]any{"type": "ephemeral"}
	}
	for _, m := range p["messages"].([]any) {
		m.(map[string]any)["content"].([]any)[0].(map[string]any)["cache_control"] = map[string]any{"type": "ephemeral"}
	}
	// 3 sys + 3 msg = 6 markers → remove 2 oldest msg markers
	if removed := CapBreakpoints(body); removed != 2 {
		t.Fatalf("expected 2 removed, got %d", removed)
	}
	msgs := p["messages"].([]any)
	m0 := msgs[0].(map[string]any)["content"].([]any)[0].(map[string]any)
	m1 := msgs[1].(map[string]any)["content"].([]any)[0].(map[string]any)
	m2 := msgs[2].(map[string]any)["content"].([]any)[0].(map[string]any)
	if _, ok := m0["cache_control"]; ok {
		t.Fatal("oldest message breakpoint should be removed first")
	}
	if _, ok := m1["cache_control"]; ok {
		t.Fatal("second-oldest message breakpoint should be removed")
	}
	if _, ok := m2["cache_control"]; !ok {
		t.Fatal("newest message breakpoint must be kept")
	}
}
