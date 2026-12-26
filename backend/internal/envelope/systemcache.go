// systemcache.go：动态 system 迁移（持久位置重放）+ 缓存断点封顶 + 会话键 UUID 归一化。
//
// 实测（2026-12-26 真实上游 gpt-6-luna / deepseek-v4-pro，随机新前缀）：
//   - params.system 里只要有逐轮变化的小尾块，GPT 系列缓存命中率恒为 0%。
//   - 若只把动态块「临时」挂在当轮末尾、下一轮不重放，上一轮发出的完整 prompt 就不再是本轮的严格前缀，
//     上游只能命中 system 断点那一小段（命中率随对话变长持续衰减、偶发整轮 0%）。
//   - 正确做法：剥出的动态块作为一条 user 消息持久记在「它所属轮次的客户端消息边界」上，后续每轮按原位置
//     重放，使上一轮 wire 请求成为本轮的严格前缀。实测 t2 起稳定 97.8~98.2%（纯静态上限 98.9%）。
//   - New API 会把多个 system 块无分隔拼成单个大字符串；若其尾部带动态内容，用「与上一轮实际发出的 system
//     做 LCP 换行符对齐切尾」剥出动态尾段，保留块的字节（含换行）一字不改。
package envelope

import (
	"bytes"
	"crypto/sha1"
	"encoding/hex"
	"encoding/json"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"ccp-console/internal/util"
)

// MaxWireBreakpoints 是上游接受的缓存断点总数上限（Anthropic 语义最多 4 个）。
const MaxWireBreakpoints = 4

const (
	maxConvStates = 2048
	// maxDynamicBlockLen：只有小于该长度的块才允许作为动态块整块迁出。
	maxDynamicBlockLen = 2000
	// lcpMinKeepBytes / lcpMaxTailBytes：大合并块 LCP 尾切安全边界。
	lcpMinKeepBytes = 1000
	lcpMaxTailBytes = 2000
	// coldTailMinAnchorLen：冷启动只搬「非断点小块」且前面存在带断点块或至少这么大的稳定锚点块。
	coldTailMinAnchorLen = 1200
	convStateTTL         = 6 * time.Hour
)

type placedInsert struct {
	After int    // 插在第 After 条客户端原始消息之前（0 <= After <= clientMsgCount）
	Text  string
}

type convState struct {
	// lastClientFP 上一次请求对应的客户端原始请求指纹（system 哈希 + 消息数 + 末条消息哈希），用于重试幂等。
	lastClientFP string
	// lastWireSys 上一次实际发往上游的 system 块快照（含断点），重试与下一轮 LCS/LCP 都以它为准。
	lastWireSys []map[string]any
	// inserts 已迁移并需永久重放的片段，按产生顺序保存。
	inserts  []placedInsert
	lastSeen int64
}

var (
	convMu    sync.Mutex
	convStore = map[string]*convState{}
)

func stateLocked(key string) *convState {
	now := time.Now().Unix()
	st := convStore[key]
	if st == nil {
		st = &convState{}
		convStore[key] = st
	}
	st.lastSeen = now
	if len(convStore) > maxConvStates {
		ttl := int64(convStateTTL / time.Second)
		for k, v := range convStore {
			if now-v.lastSeen > ttl {
				delete(convStore, k)
			}
		}
		for k := range convStore {
			if len(convStore) <= maxConvStates {
				break
			}
			if k != key {
				delete(convStore, k)
			}
		}
	}
	return st
}

func hashText(s string) string {
	sum := sha1.Sum([]byte(strings.TrimRight(s, "\n")))
	return hex.EncodeToString(sum[:])
}

func cloneMap(m map[string]any) map[string]any {
	out := make(map[string]any, len(m))
	for k, v := range m {
		out[k] = v
	}
	return out
}

// CloneEnvelopeForRewrite 深拷贝 params、system 块与 messages 内容块，
// 使后续的 RelocateDynamicSystem / CapBreakpoints 不会污染调用方复用的 ccBody。
func CloneEnvelopeForRewrite(body map[string]any) map[string]any {
	out := cloneMap(body)
	p, _ := body["params"].(map[string]any)
	if p == nil {
		return out
	}
	np := cloneMap(p)
	if rawSys, ok := p["system"]; ok {
		switch s := rawSys.(type) {
		case []map[string]any:
			cp := make([]map[string]any, len(s))
			for i, b := range s {
				cp[i] = cloneMap(b)
			}
			np["system"] = cp
		case []any:
			cp := make([]any, len(s))
			for i, b := range s {
				if bm, ok := b.(map[string]any); ok {
					cp[i] = cloneMap(bm)
				} else {
					cp[i] = b
				}
			}
			np["system"] = cp
		}
	}
	if msgs, ok := p["messages"].([]any); ok {
		cm := make([]any, len(msgs))
		for i, m := range msgs {
			if mm, ok := m.(map[string]any); ok {
				cm[i] = cloneMessage(mm)
			} else {
				cm[i] = m
			}
		}
		np["messages"] = cm
	}
	out["params"] = np
	return out
}

func cloneMessage(m map[string]any) map[string]any {
	out := cloneMap(m)
	if arr, ok := m["content"].([]any); ok {
		cp := make([]any, len(arr))
		for i, p := range arr {
			if pm, ok := p.(map[string]any); ok {
				cp[i] = cloneMap(pm)
			} else {
				cp[i] = p
			}
		}
		out["content"] = cp
	}
	return out
}

func systemBlocksOf(v any) []map[string]any {
	switch s := v.(type) {
	case []map[string]any:
		return s
	case []any:
		out := make([]map[string]any, 0, len(s))
		for _, x := range s {
			if bm, ok := x.(map[string]any); ok {
				out = append(out, bm)
			}
		}
		return out
	}
	return nil
}

func hashSystemBlocks(blocks []map[string]any) []string {
	hashes := make([]string, len(blocks))
	for i, b := range blocks {
		hashes[i] = hashText(strOf(b["text"]))
	}
	return hashes
}

// lcsMask 标记 cur 中属于 LCS（与 prev 的最长公共子序列）的位置。
func lcsMask(prev, cur []string) []bool {
	n, m := len(prev), len(cur)
	inLCS := make([]bool, m)
	if n == 0 || m == 0 {
		return inLCS
	}
	table := make([][]int, n+1)
	for i := range table {
		table[i] = make([]int, m+1)
	}
	for i := 1; i <= n; i++ {
		for j := 1; j <= m; j++ {
			if prev[i-1] == cur[j-1] {
				table[i][j] = table[i-1][j-1] + 1
			} else if table[i-1][j] >= table[i][j-1] {
				table[i][j] = table[i-1][j]
			} else {
				table[i][j] = table[i][j-1]
			}
		}
	}
	i, j := n, m
	for i > 0 && j > 0 {
		if prev[i-1] == cur[j-1] {
			inLCS[j-1] = true
			i--
			j--
		} else if table[i-1][j] >= table[i][j-1] {
			i--
		} else {
			j--
		}
	}
	return inLCS
}

// ExplicitSessionHeaderKey 只提取客户端真正显式发出的 HTTP 会话头（不含回退派生的 promptCacheKey）。
func ExplicitSessionHeaderKey(incomingHeaders map[string]string) string {
	for _, k := range []string{"x-session-id", "x-claude-code-session-id", "session_id"} {
		if id := incomingHeaders[k]; len(id) >= 8 {
			return id
		}
	}
	return ""
}

// ExplicitSessionKey 提取客户端显式给出的会话标识（含 prompt_cache_key），用于 session ID 解析优先级判断。
func ExplicitSessionKey(incomingHeaders map[string]string, promptCacheKey string) string {
	for _, id := range []string{
		incomingHeaders["x-session-id"],
		incomingHeaders["x-claude-code-session-id"],
		incomingHeaders["session_id"],
		promptCacheKey,
	} {
		if len(id) >= 8 {
			return id
		}
	}
	return ""
}

// ConversationKey 为会话动态块基线生成隔离键：
// 优先使用客户端显式会话标识；没有显式标识时用首条 user 文本锚点（不含 system，system 正是可能逐轮变化的部分）。
func ConversationKey(apiKey, model, explicitSession string, ccBody map[string]any) string {
	anchor := explicitSession
	if anchor == "" {
		if params, _ := ccBody["params"].(map[string]any); params != nil {
			if msgs, ok := params["messages"].([]any); ok {
				for _, m := range msgs {
					mm, _ := m.(map[string]any)
					if mm == nil || mm["role"] != "user" {
						continue
					}
					anchor = firstUserAnchor(mm["content"])
					break
				}
			}
		}
	}
	return hashText(apiKey + "\x00" + model + "\x00" + anchor)
}

func firstUserAnchor(content any) string {
	switch c := content.(type) {
	case string:
		return c
	case []any:
		fallback := ""
		for _, p := range c {
			pm, _ := p.(map[string]any)
			if pm == nil || pm["type"] != "text" {
				continue
			}
			t, ok := pm["text"].(string)
			if !ok || t == "" {
				continue
			}
			if !strings.HasPrefix(strings.TrimSpace(t), "<system-reminder>") {
				return t
			}
			if fallback == "" {
				fallback = t
			}
		}
		return fallback
	}
	return ""
}

func isAnthropicModel(model string) bool {
	m := strings.ToLower(model)
	return strings.Contains(m, "claude") || strings.Contains(m, "anthropic")
}

func hasBreakpoint(b map[string]any) bool {
	_, ok := b["cache_control"]
	return ok
}

// coldMoveMask 冷启动（无基线）从尾部往前识别「无断点的非缓存动态小尾段」。
// 对齐官方 CLI toWireSystem：稳定段打 cache_control，动态 tail（appendSystemPrompt 等）不打。
// 从不搬 sys[0]，保留块前必须有断点锚点或 >= coldTailMinAnchorLen 的稳定块。
func coldMoveMask(blocks []map[string]any) []bool {
	move := make([]bool, len(blocks))
	start := len(blocks)
	for i := len(blocks) - 1; i >= 1; i-- {
		b := blocks[i]
		t := strOf(b["text"])
		if hasBreakpoint(b) || len(strings.TrimSpace(t)) == 0 || len(t) >= maxDynamicBlockLen {
			break
		}
		hasAnchor := false
		for j := 0; j < start; j++ {
			if j < i {
				if hasBreakpoint(blocks[j]) || len(strOf(blocks[j]["text"])) >= coldTailMinAnchorLen {
					hasAnchor = true
					break
				}
			}
		}
		if !hasAnchor {
			break
		}
		move[i] = true
		start = i
	}
	return move
}

// lcpCutTail 对跨轮变化的大块（典型是 New API 无分隔拼接后的大单块 system）保留与上一轮稳定部分一致的
// 换行边界前缀，只剥出后面的动态尾段。keepText 取自当前原文切片且结束于换行符后，保证后续轮前缀字节不变。
func lcpCutTail(curText string, lastWireSys []map[string]any) (keepText, tailText string, ok bool) {
	bestP := 0
	for _, wb := range lastWireSys {
		pb := strOf(wb["text"])
		diff := len(pb) - len(curText)
		if diff < 0 {
			diff = -diff
		}
		if diff > lcpMaxTailBytes*2 {
			continue
		}
		p := 0
		lim := len(pb)
		if len(curText) < lim {
			lim = len(curText)
		}
		for p < lim && pb[p] == curText[p] {
			p++
		}
		if p > bestP {
			bestP = p
		}
	}
	if bestP < lcpMinKeepBytes {
		return "", "", false
	}
	cutP := bestP
	if nl := strings.LastIndexByte(curText[:bestP], '\n'); nl >= 0 {
		cutP = nl + 1
	}
	if cutP < lcpMinKeepBytes || cutP*2 < len(curText) {
		return "", "", false
	}
	tail := strings.TrimSpace(curText[cutP:])
	if tail == "" || len(tail) > lcpMaxTailBytes {
		return "", "", false
	}
	return curText[:cutP], tail, true
}

func clientFingerprintOf(blocks []map[string]any, origMsgs []any) string {
	var buf bytes.Buffer
	for _, b := range blocks {
		buf.WriteString(hashText(strOf(b["text"])))
		buf.WriteByte(',')
	}
	buf.WriteByte('|')
	buf.WriteString(strconv.Itoa(len(origMsgs)))
	buf.WriteByte('|')
	if len(origMsgs) > 0 {
		if raw, err := json.Marshal(origMsgs[len(origMsgs)-1]); err == nil {
			sum := sha1.Sum(raw)
			buf.WriteString(hex.EncodeToString(sum[:8]))
		}
	}
	return buf.String()
}

// buildMessagesWithInserts 按持久位置重放已迁移片段：
// After=k 表示插在原客户端第 k 条消息（0 基）之前；After=clientCount 表示追加在末尾。
func buildMessagesWithInserts(origMsgs []any, inserts []placedInsert) []any {
	byPos := make(map[int][]string, len(inserts))
	for _, p := range inserts {
		byPos[p.After] = append(byPos[p.After], p.Text)
	}
	n := len(origMsgs)
	out := make([]any, 0, n+len(inserts))
	for pos := 0; pos <= n; pos++ {
		for _, tx := range byPos[pos] {
			out = append(out, map[string]any{
				"role":    "user",
				"content": []any{map[string]any{"type": "text", "text": tx}},
			})
		}
		if pos < n {
			out = append(out, origMsgs[pos])
		}
	}
	return out
}

func hasNonEmptySystem(sys []map[string]any) bool {
	for _, b := range sys {
		if strings.TrimSpace(strOf(b["text"])) != "" {
			return true
		}
	}
	return false
}

// RelocateDynamicSystem 在 ccBody 上原地执行动态 system 剥离与持久位置重放（调用方传入 CloneEnvelopeForRewrite 副本）。
// 返回本轮新迁移的片段数（重试命中缓存快照时返回 0）。
func RelocateDynamicSystem(ccBody map[string]any, convKey string) int {
	params, _ := ccBody["params"].(map[string]any)
	if params == nil || convKey == "" {
		return 0
	}
	blocks := systemBlocksOf(params["system"])
	if len(blocks) == 0 {
		return 0
	}
	origMsgs, _ := params["messages"].([]any)
	clientCount := len(origMsgs)
	curFP := clientFingerprintOf(blocks, origMsgs)
	anthropic := isAnthropicModel(strOf(params["model"]))

	convMu.Lock()
	st := stateLocked(convKey)
	// 重试（同一份客户端原始 body 再次发送）：直接重放上次的 system 快照 + 持久片段，绝不重复追加或二次迁移。
	if st.lastClientFP != "" && st.lastClientFP == curFP && len(st.lastWireSys) > 0 {
		snapshot := make([]map[string]any, len(st.lastWireSys))
		for i, b := range st.lastWireSys {
			snapshot[i] = cloneMap(b)
		}
		ins := append([]placedInsert(nil), st.inserts...)
		convMu.Unlock()
		params["system"] = snapshot
		params["messages"] = buildMessagesWithInserts(origMsgs, ins)
		return 0
	}

	prevHashes := hashSystemBlocks(st.lastWireSys)
	curHashes := hashSystemBlocks(blocks)

	move := make([]bool, len(blocks))
	tailCutKeep := make([]string, len(blocks))
	tailCutMove := make([]string, len(blocks))

	if len(prevHashes) == 0 {
		if !anthropic {
			move = coldMoveMask(blocks)
		}
	} else {
		inLCS := lcsMask(prevHashes, curHashes)
		lastBP := -1
		if anthropic {
			for i, b := range blocks {
				if hasBreakpoint(b) {
					lastBP = i
				}
			}
		}
		for i := range blocks {
			if inLCS[i] {
				continue
			}
			t := strOf(blocks[i]["text"])
			if len(t) < maxDynamicBlockLen {
				if anthropic {
					if lastBP >= 0 && i < lastBP {
						move[i] = true
					}
					continue
				}
				move[i] = true
				continue
			}
			if !anthropic {
				keepText, tailText, ok := lcpCutTail(t, st.lastWireSys)
				if ok {
					tailCutKeep[i] = keepText
					tailCutMove[i] = tailText
				}
			}
		}
	}

	kept := make([]map[string]any, 0, len(blocks))
	moved := make([]string, 0, len(blocks))
	for i, b := range blocks {
		if move[i] {
			if t := strOf(b["text"]); strings.TrimSpace(t) != "" {
				moved = append(moved, t)
			}
			continue
		}
		if tailCutMove[i] != "" {
			nb := cloneMap(b)
			nb["text"] = tailCutKeep[i]
			// 原断点保留给前缀（前缀与历史稳定前缀逐字节一致，命中更稳）
			kept = append(kept, nb)
			moved = append(moved, tailCutMove[i])
			continue
		}
		kept = append(kept, b)
	}

	if !hasNonEmptySystem(kept) || len(moved) == 0 {
		// 无新迁移（或迁移会把 system 变空被安全守卫拦截）：只重放历史 insert
		kept = blocks
		// 若 kept 与上一轮实际发出的 system 不一致（如大块未切尾导致回退），以本次实际发出的为准更新基线。
		msgs := buildMessagesWithInserts(origMsgs, st.inserts)
		params["system"] = kept
		params["messages"] = msgs
		if !hasCacheMarker(msgs, kept) {
			addFallbackBreakpoints(kept, msgs)
		}
		st.lastWireSys = snapshotBlocks(kept)
		st.lastClientFP = curFP
		convMu.Unlock()
		return 0
	}

	newIns := placedInsert{After: clientCount, Text: strings.Join(moved, "\n")}
	st.inserts = append(st.inserts, newIns)
	// 清理超出当前客户端长度的失效位置（客户端裁剪历史时）
	valid := st.inserts[:0]
	for _, p := range st.inserts {
		if p.After <= clientCount {
			valid = append(valid, p)
		}
	}
	st.inserts = valid

	msgs := buildMessagesWithInserts(origMsgs, st.inserts)
	params["system"] = kept
	params["messages"] = msgs
	if !hasCacheMarker(msgs, kept) {
		addFallbackBreakpoints(kept, msgs)
	}
	st.lastWireSys = snapshotBlocks(kept)
	st.lastClientFP = curFP
	movedCount := len(moved)
	convMu.Unlock()
	return movedCount
}

func snapshotBlocks(blocks []map[string]any) []map[string]any {
	out := make([]map[string]any, len(blocks))
	for i, b := range blocks {
		out[i] = cloneMap(b)
	}
	return out
}

func addFallbackBreakpoints(sys []map[string]any, msgs []any) {
	marked := 0
	for _, b := range sys {
		if marked >= maxStableSystemCacheBreakpoints {
			break
		}
		if hasBreakpoint(b) {
			marked++
			continue
		}
		if strOf(b["text"]) == "" {
			continue
		}
		b["cache_control"] = map[string]any{"type": "ephemeral"}
		marked++
	}
}

// CapBreakpoints 把 wire 请求里的 cache_control 总数封顶到 MaxWireBreakpoints。
// 超限时先移除最旧的消息级断点，仍超限再从 system 末块往前移除。返回移除数。
func CapBreakpoints(ccBody map[string]any) int {
	params, _ := ccBody["params"].(map[string]any)
	if params == nil {
		return 0
	}
	count := 0
	countMarkers := func(m map[string]any) {
		if hasBreakpoint(m) {
			count++
		}
		if arr, ok := m["content"].([]any); ok {
			for _, p := range arr {
				if pm, ok := p.(map[string]any); ok && hasBreakpoint(pm) {
					count++
				}
			}
		}
	}
	msgs, _ := params["messages"].([]any)
	for _, m := range msgs {
		if mm, ok := m.(map[string]any); ok {
			countMarkers(mm)
		}
	}
	blocks := systemBlocksOf(params["system"])
	for _, b := range blocks {
		if hasBreakpoint(b) {
			count++
		}
	}
	if count <= MaxWireBreakpoints {
		return 0
	}
	removed := 0
	strip := func(m map[string]any) bool {
		if hasBreakpoint(m) {
			delete(m, "cache_control")
			removed++
			return count-removed <= MaxWireBreakpoints
		}
		return false
	}
	for _, m := range msgs {
		mm, _ := m.(map[string]any)
		if mm == nil {
			continue
		}
		if strip(mm) {
			return removed
		}
		if arr, ok := mm["content"].([]any); ok {
			for _, p := range arr {
				if pm, ok := p.(map[string]any); ok {
					if strip(pm) {
						return removed
					}
				}
			}
		}
	}
	for i := len(blocks) - 1; i >= 0; i-- {
		if strip(blocks[i]) {
			return removed
		}
	}
	return removed
}

var sessionIDRe = regexp.MustCompile(`(?i)"session_id"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"`)

// NormalizeSessionUUID 把任意会话键归一化为合法 UUID：
// 已是 UUID 原样返回；Claude Code 的 metadata.user_id JSON 里取 session_id；
// 其余（非 UUID 的 header / prompt_cache_key）做确定性哈希。
func NormalizeSessionUUID(candidate string) string {
	if util.IsWireUUID(candidate) {
		return candidate
	}
	if m := sessionIDRe.FindStringSubmatch(candidate); m != nil {
		return m[1]
	}
	sum := sha1.Sum([]byte("ccp-session\x00" + candidate))
	return formatSessionUUID(sum[:])
}
