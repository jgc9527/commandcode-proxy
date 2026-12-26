package envelope

import (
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
	convMu.Unlock()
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

func TestLcpCutTailOnMergedSingleBlockAndRetryIdempotency(t *testing.T) {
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
