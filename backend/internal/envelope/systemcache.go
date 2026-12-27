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
//   - 客户端每轮随机抽样的片段也可能插在稳定长文的「中间」（例如世界书/设定卡整段重发，只替换中间
//     一小段）：此时只切尾会把后面的稳定内容一并搬走并逐轮重复，正确做法是保留换行对齐的公共前缀 +
//     公共后缀，只迁出中间变化段；长历史用户消息同理（否则整条消息之后的前缀缓存全部失效）。
package envelope

import (
	"crypto/sha1"
	"encoding/hex"
	"encoding/json"
	"regexp"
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
	// middleCutMinKeepBytes：中段迁移要求公共前缀与公共后缀各自至少保留的字节数（防偶然短匹配误切）。
	middleCutMinKeepBytes = 1000
	// coldTailMinAnchorLen：冷启动只搬「非断点小块」且前面存在带断点块或至少这么大的稳定锚点块。
	coldTailMinAnchorLen = 1200
	convStateTTL         = 6 * time.Hour

	// msgRelocateMinBytes：长历史用户消息参与稳定头迁移的最小字节数（短消息改动不值得迁）。
	msgRelocateMinBytes = 4096
	// msgKeepGrowTolerance：沿用上一轮保留头的滞回阈值（本轮公共前缀比旧保留头多出不足该值时不再增长，
	// 保持保留头跨轮逐字节一致，让缓存前缀能延续到后续消息）。
	msgKeepGrowTolerance = 4096
	// maxMsgBaselinesPerConv / msgBaselineBudgetBytes：长消息基线的内存上限（单会话条数 + 全局字节预算）。
	maxMsgBaselinesPerConv = 4
	msgBaselineBudgetBytes = 64 << 20
)

type placedInsert struct {
	After int // 插在第 After 条客户端原始消息之前（0 <= After <= clientMsgCount）
	Text  string
}

// msgBaseline 是一条长历史用户消息的基线：raw 为上一轮客户端原文，kept 为上一轮实际保留的稳定头部（未切分时为空）。
type msgBaseline struct {
	raw      string
	kept     string
	lastSeen int64
}

type convState struct {
	// lastClientFP 上一次请求对应的客户端原始请求指纹（system 哈希 + 全部消息内容），用于重试幂等。
	lastClientFP string
	// lastWireSys 上一次实际发往上游的 system 块快照（含断点），重试与下一轮 LCS/LCP 都以它为准。
	lastWireSys []map[string]any
	// inserts 已迁移并需永久重放的片段，按产生顺序保存。
	inserts []placedInsert
	// lastMsgKept 上一次请求被中段迁移改写的消息下标 → 保留文本，重试时原样重放。
	lastMsgKept map[int]string
	// msgBaselines 长用户消息基线（key = 消息头部哈希）。
	msgBaselines map[string]*msgBaseline
	// lastTurnMoved 上一轮识别出的迁出片段哈希集合：客户端原样重发同一片段时不再重复追加到末尾。
	lastTurnMoved map[string]bool
	// lastEphemeral 上一轮从长历史消息迁出的临时尾部（只在本轮重放，不跨轮累积），用于重试幂等。
	lastEphemeral string
	lastSeen      int64
}

var (
	convMu    sync.Mutex
	convStore = map[string]*convState{}
	// msgBaselineBytes 所有会话当前保存的长消息基线字节数，受 msgBaselineBudgetBytes 约束。
	msgBaselineBytes int64
)

// dropConvLocked 删除一个会话状态并归还它占用的长消息基线字节计数（调用方须持有 convMu）。
func dropConvLocked(key string) {
	st := convStore[key]
	if st == nil {
		return
	}
	for _, b := range st.msgBaselines {
		msgBaselineBytes -= int64(len(b.raw) + len(b.kept))
	}
	if msgBaselineBytes < 0 {
		msgBaselineBytes = 0
	}
	delete(convStore, key)
}

// setMsgBaselineLocked 写入或更新一条长消息基线（raw=本轮原文，kept=本轮保留头，未切分为空），并维护单会话条数与全局字节预算（调用方须持有 convMu）。
func setMsgBaselineLocked(convKey string, st *convState, key, raw, kept string) {
	if st.msgBaselines == nil {
		st.msgBaselines = map[string]*msgBaseline{}
	}
	if old, ok := st.msgBaselines[key]; ok {
		msgBaselineBytes -= int64(len(old.raw) + len(old.kept))
	} else if len(st.msgBaselines) >= maxMsgBaselinesPerConv {
		oldestKey := ""
		var oldestSeen int64 = 1 << 62
		for k, b := range st.msgBaselines {
			if b.lastSeen < oldestSeen {
				oldestSeen = b.lastSeen
				oldestKey = k
			}
		}
		if oldestKey != "" {
			msgBaselineBytes -= int64(len(st.msgBaselines[oldestKey].raw) + len(st.msgBaselines[oldestKey].kept))
			delete(st.msgBaselines, oldestKey)
		}
	}
	st.msgBaselines[key] = &msgBaseline{raw: raw, kept: kept, lastSeen: time.Now().Unix()}
	msgBaselineBytes += int64(len(raw) + len(kept))
	evictMsgBaselinesLocked(convKey)
}

// evictMsgBaselinesLocked 全局长消息基线超出预算时，从最久未活跃的其他会话开始回收（调用方须持有 convMu）。
func evictMsgBaselinesLocked(keepKey string) {
	for msgBaselineBytes > msgBaselineBudgetBytes {
		var oldest *convState
		for k, st := range convStore {
			if k == keepKey || len(st.msgBaselines) == 0 {
				continue
			}
			if oldest == nil || st.lastSeen < oldest.lastSeen {
				oldest = st
			}
		}
		if oldest == nil {
			break
		}
		for k, b := range oldest.msgBaselines {
			msgBaselineBytes -= int64(len(b.raw) + len(b.kept))
			delete(oldest.msgBaselines, k)
		}
	}
}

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
				dropConvLocked(k)
			}
		}
		for k := range convStore {
			if len(convStore) <= maxConvStates {
				break
			}
			if k != key {
				dropConvLocked(k)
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

// commonPrefixLen 返回两个字符串的公共前缀字节数。
func commonPrefixLen(a, b string) int {
	n := len(a)
	if len(b) < n {
		n = len(b)
	}
	i := 0
	for i < n && a[i] == b[i] {
		i++
	}
	return i
}

// commonSuffixLen 返回两个字符串的公共后缀字节数，最多比较 limit 字节。
func commonSuffixLen(a, b string, limit int) int {
	n := len(a)
	if len(b) < n {
		n = len(b)
	}
	if limit < n {
		n = limit
	}
	i := 0
	for i < n && a[len(a)-1-i] == b[len(b)-1-i] {
		i++
	}
	return i
}

// middleCut 在 cur 与基线 base 之间保留「换行对齐的公共前缀 + 换行对齐的公共后缀」，只剥出中间变化段。
// 典型场景：客户端每轮随机抽样后把片段插在稳定长文中间（世界书/设定卡/规则块）。
// minStablePercent 要求保留部分至少占当前文本的百分比；成功时返回保留文本（前缀+后缀）与迁出中段。
// 保留的前后缀都落在完整行边界上，且基线本身是上一轮的保留文本时，本轮结果与上一轮逐字节一致。
func middleCut(cur, base string, minStablePercent int) (keep, mid string, ok bool) {
	if len(cur) == 0 || len(base) == 0 {
		return "", "", false
	}
	lcp := commonPrefixLen(cur, base)
	if lcp < middleCutMinKeepBytes {
		return "", "", false
	}
	// 前缀按换行对齐：只在完整行边界切，保证保留文本的字节在后续轮次稳定不变。
	cutP := lcp
	if nl := strings.LastIndexByte(cur[:lcp], '\n'); nl >= 0 {
		cutP = nl + 1
	}
	if cutP < middleCutMinKeepBytes {
		return "", "", false
	}
	// 后缀比较上限取两侧去掉已保留前缀后的长度，避免公共后缀与前缀重叠导致保留文本逐轮漂移。
	limit := len(cur) - cutP
	if b := len(base) - cutP; b < limit {
		limit = b
	}
	if limit < middleCutMinKeepBytes {
		return "", "", false
	}
	lcs := commonSuffixLen(cur, base, limit)
	if lcs < middleCutMinKeepBytes {
		return "", "", false
	}
	sufStart := len(cur) - lcs
	// 后缀对齐到行首：把差异所在的不完整行留给中段迁出，保留部分只含完整稳定行。
	if sufStart > cutP && cur[sufStart-1] != '\n' {
		idx := strings.IndexByte(cur[sufStart:], '\n')
		if idx < 0 {
			return "", "", false
		}
		sufStart += idx + 1
	}
	if sufStart <= cutP || len(cur)-sufStart < middleCutMinKeepBytes {
		return "", "", false
	}
	if (cutP+(len(cur)-sufStart))*100 < len(cur)*minStablePercent {
		return "", "", false
	}
	return cur[:cutP] + cur[sufStart:], cur[cutP:sufStart], true
}

// middleCutAgainst 在上一轮实际发出的 system 块快照里挑选保留字节最多的基线块做中段切分。
func middleCutAgainst(cur string, lastWireSys []map[string]any, minStablePercent int) (keep, mid string, ok bool) {
	bestKeep := 0
	for _, wb := range lastWireSys {
		base := strOf(wb["text"])
		if base == "" {
			continue
		}
		k, m, ok := middleCut(cur, base, minStablePercent)
		if ok && len(k) > bestKeep {
			bestKeep = len(k)
			keep, mid = k, m
		}
	}
	return keep, mid, bestKeep > 0
}

// userMessageText 取单文本 user 消息的文本（string 或仅含一个 text 块）；多块/含图消息不参与中段迁移。
func userMessageText(m map[string]any) (string, bool) {
	if strOf(m["role"]) != "user" {
		return "", false
	}
	switch c := m["content"].(type) {
	case string:
		return c, c != ""
	case []any:
		if len(c) != 1 {
			return "", false
		}
		pm, _ := c[0].(map[string]any)
		if pm == nil || pm["type"] != "text" {
			return "", false
		}
		t, _ := pm["text"].(string)
		return t, t != ""
	}
	return "", false
}

// setUserMessageText 把单文本 user 消息的内容替换为指定文本。
func setUserMessageText(m map[string]any, text string) {
	switch c := m["content"].(type) {
	case string:
		m["content"] = text
	case []any:
		if len(c) == 1 {
			if pm, ok := c[0].(map[string]any); ok {
				pm["text"] = text
			}
		}
	}
}

// clientFingerprintOf 计算客户端原始请求指纹（system 块哈希 + 全部消息内容），用于重试幂等判断。
// 必须覆盖全部消息：长历史消息被中段迁移改写后，若只哈希末条消息，会把「客户端重新抽样了历史消息」
// 误判成重试而原样重放旧快照。
func clientFingerprintOf(blocks []map[string]any, origMsgs []any) string {
	h := sha1.New()
	for _, b := range blocks {
		h.Write([]byte(hashText(strOf(b["text"]))))
		h.Write([]byte{','})
	}
	h.Write([]byte{'|'})
	for _, m := range origMsgs {
		if raw, err := json.Marshal(m); err == nil {
			h.Write(raw)
		}
		h.Write([]byte{'\n'})
	}
	return hex.EncodeToString(h.Sum(nil))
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

// RelocateDynamicSystem 在 ccBody 上原地执行动态内容迁移与持久位置重放（调用方传入 CloneEnvelopeForRewrite 副本）：
//  1. params.system：逐轮变化的小块整块迁出；大块（客户端拼接的整段设定/规则）保留与上一轮换行对齐的
//     公共前缀 + 公共后缀，只迁出中间变化段；
//  2. 长历史用户消息：同理保留稳定前后缀、只迁出中间被客户端重新随机抽样的片段（世界书/设定卡场景）。
//
// 迁出的片段按所在客户端消息边界持久记录并在后续每轮原位置重放为 user 消息，使上一轮 wire 请求是本轮严格前缀。
// 返回本轮识别出的迁出片段数（重试命中缓存快照时返回 0）。
func RelocateDynamicSystem(ccBody map[string]any, convKey string) int {
	params, _ := ccBody["params"].(map[string]any)
	if params == nil || convKey == "" {
		return 0
	}
	blocks := systemBlocksOf(params["system"])
	origMsgs, _ := params["messages"].([]any)
	clientCount := len(origMsgs)
	curFP := clientFingerprintOf(blocks, origMsgs)
	anthropic := isAnthropicModel(strOf(params["model"]))

	convMu.Lock()
	st := stateLocked(convKey)
	// 重试（同一份客户端原始 body 再次发送）：直接重放上次的 system 快照 + 消息改写 + 持久片段，
	// 绝不重复追加或二次迁移。
	if st.lastClientFP != "" && st.lastClientFP == curFP && len(st.lastWireSys) > 0 {
		snapshot := make([]map[string]any, len(st.lastWireSys))
		for i, b := range st.lastWireSys {
			snapshot[i] = cloneMap(b)
		}
		ins := append([]placedInsert(nil), st.inserts...)
		msgKept := make(map[int]string, len(st.lastMsgKept))
		for i, t := range st.lastMsgKept {
			msgKept[i] = t
		}
		convMu.Unlock()
		params["system"] = snapshot
		for i, t := range msgKept {
			if i >= 0 && i < len(origMsgs) {
				if mm, ok := origMsgs[i].(map[string]any); ok {
					setUserMessageText(mm, t)
				}
			}
		}
		retryMsgs := buildMessagesWithInserts(origMsgs, ins)
		if st.lastEphemeral != "" {
			retryMsgs = appendEphemeralMessage(retryMsgs, st.lastEphemeral)
		}
		params["messages"] = retryMsgs
		return 0
	}

	var ephemeralParts []string // 本轮临时尾部片段（只随本轮发送，不跨轮累积）
	movedAll := make([]string, 0, 4) // 本轮识别出的全部迁出片段（含与上一轮相同的，用于更新去重集）
	newMoved := make([]string, 0, 4) // 本轮需要新追加到末尾的片段（去重后）
	prevMoved := st.lastTurnMoved
	seenNew := map[string]bool{}
	keepTexts := map[int]string{} // 消息下标 → 中段迁移后的保留文本

	// addMoved 登记一个迁出片段：与上一轮已迁出的同一片段（已在上轮末尾重放）或本轮已追加的相同片段不再重复追加，
	// 避免客户端原样重发同一随机片段时把同一段内容逐轮重复塞进上下文。
	addMoved := func(text string) {
		if strings.TrimSpace(text) == "" {
			return
		}
		h := hashText(text)
		movedAll = append(movedAll, text)
		if prevMoved[h] || seenNew[h] {
			return
		}
		seenNew[h] = true
		newMoved = append(newMoved, text)
	}

	// ---- 1) system 块迁移 ----
	var kept []map[string]any
	if len(blocks) > 0 {
		prevHashes := hashSystemBlocks(st.lastWireSys)
		curHashes := hashSystemBlocks(blocks)
		move := make([]bool, len(blocks))
		blockKeep := make([]string, len(blocks))
		blockMoved := make([]string, len(blocks))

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
					// 优先中段迁移：保留稳定前后缀，只迁出中间变化段（避免把后面的稳定长文一并搬走）。
					if keep, mid, ok := middleCutAgainst(t, st.lastWireSys, 50); ok {
						blockKeep[i], blockMoved[i] = keep, mid
						continue
					}
					// 退回 LCP 尾切：只适用于尾部动态且尾段不长的大块。
					if keepText, tailText, ok := lcpCutTail(t, st.lastWireSys); ok {
						blockKeep[i], blockMoved[i] = keepText, tailText
					}
				}
			}
		}

		kept = make([]map[string]any, 0, len(blocks))
		sysMoved := make([]string, 0, len(blocks))
		for i, b := range blocks {
			if move[i] {
				if t := strOf(b["text"]); strings.TrimSpace(t) != "" {
					sysMoved = append(sysMoved, t)
				}
				continue
			}
			if blockMoved[i] != "" {
				nb := cloneMap(b)
				nb["text"] = blockKeep[i]
				// 原断点保留给前缀（前缀与历史稳定前缀逐字节一致，命中更稳）
				kept = append(kept, nb)
				sysMoved = append(sysMoved, blockMoved[i])
				continue
			}
			kept = append(kept, b)
		}
		// 安全守卫：绝不把 params.system 迁空（issue #17）；整段都动态时保持原样不迁。
		if !hasNonEmptySystem(kept) {
			kept = blocks
			sysMoved = sysMoved[:0]
		}
		for _, t := range sysMoved {
			addMoved(t)
		}
	}

	// ---- 2) 长历史用户消息：保留跨轮稳定的头部，把逐轮重新抽样的剩余部分整体移到末尾 ----
	// 保留头与上一轮原文换行对齐的公共前缀（带滞回避免逐轮漂移），其余内容作为「本轮临时尾部」
	// 追加到消息列表末尾：内容不丢失、不跨轮累积，且上一轮的稳定头与客户端消息保持严格前缀可命中缓存。
	if !anthropic {
		now := time.Now().Unix()
		for i, m := range origMsgs {
			if i == clientCount-1 {
				continue // 不动最新一条输入
			}
			mm, _ := m.(map[string]any)
			if mm == nil {
				continue
			}
			txt, ok := userMessageText(mm)
			if !ok || len(txt) < msgRelocateMinBytes {
				continue
			}
			key := hashText(txt[:min(512, len(txt))])
			base := st.msgBaselines[key]
			if base == nil {
				// 首次见到该长消息：只记录基线，下一轮才能确定稳定头部。
				setMsgBaselineLocked(convKey, st, key, txt, "")
				continue
			}
			base.lastSeen = now
			if base.raw == txt {
				// 原文与上一轮完全一致：沿用上一轮的保留头，保证与上一轮 wire 逐字节一致。
				if base.kept != "" && base.kept != txt {
					keepTexts[i] = base.kept
					ephemeralParts = append(ephemeralParts, txt[len(base.kept):])
				}
				continue
			}
			// 与上一轮原文比较，取换行对齐的公共前缀作为本轮保留头，其余整体作为临时尾部。
			lcp := commonPrefixLen(txt, base.raw)
			cutP := lcp
			if nl := strings.LastIndexByte(txt[:lcp], '\n'); nl >= 0 {
				cutP = nl + 1
			}
			// 滞回：上一轮保留头仍是本轮前缀，且本轮公共前缀只比它多出不足阈值时，沿用旧保留头，
			// 避免保留头每轮微小漂移导致缓存前缀在消息中间断开。
			if base.kept != "" && len(base.kept) < len(txt) && txt[:len(base.kept)] == base.kept &&
				cutP >= len(base.kept) && cutP-len(base.kept) < msgKeepGrowTolerance {
				keep := base.kept
				setMsgBaselineLocked(convKey, st, key, txt, keep)
				keepTexts[i] = keep
				ephemeralParts = append(ephemeralParts, txt[len(keep):])
				continue
			}
			if cutP < middleCutMinKeepBytes || cutP >= len(txt) {
				// 稳定头太短：以本轮原文为新基线，保持原样发出。
				setMsgBaselineLocked(convKey, st, key, txt, "")
				continue
			}
			keep := txt[:cutP]
			setMsgBaselineLocked(convKey, st, key, txt, keep)
			keepTexts[i] = keep
			ephemeralParts = append(ephemeralParts, txt[cutP:])
		}
	}

	// 本轮新迁出的片段拼成一条 user 消息，追加到当前客户端消息边界（末尾）；后续每轮按此边界重放。
	if len(newMoved) > 0 {
		st.inserts = append(st.inserts, placedInsert{After: clientCount, Text: strings.Join(newMoved, "\n")})
		// 清理超出当前客户端长度的失效位置（客户端裁剪历史时）
		valid := st.inserts[:0]
		for _, p := range st.inserts {
			if p.After <= clientCount {
				valid = append(valid, p)
			}
		}
		st.inserts = valid
	}

	// 应用消息中段迁移后的保留文本
	for i, t := range keepTexts {
		if i >= 0 && i < len(origMsgs) {
			if mm, ok := origMsgs[i].(map[string]any); ok {
				setUserMessageText(mm, t)
			}
		}
	}
	ephemeral := strings.Join(ephemeralParts, "\n")
	msgs := buildMessagesWithInserts(origMsgs, st.inserts)
	if ephemeral != "" {
		msgs = appendEphemeralMessage(msgs, ephemeral)
	}
	if kept != nil {
		params["system"] = kept
	}
	params["messages"] = msgs
	if !hasCacheMarker(msgs, params["system"]) {
		addFallbackBreakpoints(systemBlocksOf(params["system"]), msgs)
	}
	if kept != nil {
		st.lastWireSys = snapshotBlocks(kept)
	}
	st.lastClientFP = curFP
	st.lastMsgKept = keepTexts
	st.lastEphemeral = ephemeral
	if len(movedAll) > 0 {
		next := make(map[string]bool, len(movedAll))
		for _, t := range movedAll {
			next[hashText(t)] = true
		}
		st.lastTurnMoved = next
	}
	convMu.Unlock()
	return len(movedAll) + len(ephemeralParts)
}

// appendEphemeralMessage 在消息列表末尾追加一条 user 文本消息，用于承载长历史消息本轮迁出的临时尾部。
// 固定放在末尾（客户端所有消息之后）可让上一轮的客户端消息整体保持严格前缀，最大化缓存命中。
func appendEphemeralMessage(msgs []any, text string) []any {
	if strings.TrimSpace(text) == "" {
		return msgs
	}
	msg := map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": text}}}
	return append(msgs, msg)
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
