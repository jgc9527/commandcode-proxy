// 缓存断点修复的回归护栏（真实上游 A/B 实测驱动，2026-12-26）。
//
// 实测（Go 套餐，gpt-6-luna / deepseek-v4-pro / Kimi-K2.7，3 会话 × 5 轮、每会话唯一 tag）：
//   P0  动态 system 块留在 params.system 末尾（代理原行为）→ gpt-6-luna 0/12 命中
//   P2  动态块移到尾部 user 消息                       → 三个模型均 12/12 命中（读取率 91~94%）
//
// 上游规则（实测确认）：
//   - params.system 里有逐轮变化的文本 → 前缀缓存每轮归零并重写；动态文本放消息末尾则不影响。
//   - promptCache 只接受字面量 "off"（关闭缓存）；主请求不应下发该键。
//   - threadId 必须是合法 UUID，否则 400 Invalid UUID at "threadId"；
//     官方 CLI 的 x-session-id 与 threadId 是同一个稳定会话 UUID。
//   - finish 之后的 cache-write-tokens 事件的值是 inputTokens 的子集
//     （实测 in=4893 / noCache=4893 / write=4890），报成 cache_creation_input_tokens 会重复计数。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.mjs';

const AUTH = { Authorization: 'Bearer user_test' };
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function wire(s, path, body, headers = AUTH) {
  const r = await s.proxy.post(path, body, headers);
  await r.text();
  const g = s.mock.lastGenerate();
  return { status: r.status, params: g ? g.body.params : null, body: g ? g.body : null, headers: g ? g.headers : null };
}

// 连续发多轮（同一会话），返回最后一轮的上游信封。
async function turns(s, path, bodies, headers = AUTH) {
  let last = null;
  for (const b of bodies) last = await wire(s, path, b, headers);
  return last;
}

const textParts = (msg) => (Array.isArray(msg?.content) ? msg.content : []).filter(p => p && p.type === 'text');
const sysTexts = (params) => (params.system || []).map(b => b.text);
function countBreakpoints(params) {
  let n = 0;
  const walk = (v) => {
    if (Array.isArray(v)) { v.forEach(walk); return; }
    if (v && typeof v === 'object') {
      if (v.cache_control) n++;
      Object.values(v).forEach(walk);
    }
  };
  walk(params);
  return n;
}
const lastMsg = (params) => params.messages[params.messages.length - 1];

// ── R1：逐轮变化的 system 块移出 system 并按持久位置重放（保证上一轮 prompt 是本轮严格前缀） ──

test('R1 messages：冷启动即剥离无断点动态小尾块，且第 2 轮 wire messages 严格以第 1 轮 wire messages 为前缀', async () => {
  const s = await setup();
  try {
    const anchor = 'STABLE ANCHOR LINE. ' + 'x'.repeat(1500);
    const mk = (dyn, msgs) => ({
      model: 'm', max_tokens: 100, stream: true,
      system: [
        { type: 'text', text: anchor, cache_control: { type: 'ephemeral' } },
        { type: 'text', text: dyn },
      ],
      messages: msgs,
    });
    const t1 = [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }];
    const t2 = [...t1, { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }, { role: 'user', content: [{ type: 'text', text: 'again' }] }];
    const first = await wire(s, '/v1/messages', mk('<env>git status: M a.ts; time 12:00:01</env>', t1));
    assert.equal(first.params.system.length, 1, '冷启动：断点锚点后的无断点小尾块即被剥离（首轮丢它，t2 才不会断前缀）');
    assert.equal(first.params.system[0].text, anchor + '\n', '保留块字节必须一字不动（含 BuildCcRequest 补的末尾换行）');
    const last1 = lastMsg(first.params);
    assert.equal(last1.role, 'user');
    assert.ok(textParts(last1).some(p => p.text.includes('git status: M a.ts')));

    const second = await wire(s, '/v1/messages', mk('<env>git status: M b.ts; time 12:00:09</env>', t2));
    assert.deepEqual(sysTexts(second.params), [anchor + '\n'], 'params.system 逐字节稳定');
    const prevSer = first.params.messages.map(m => JSON.stringify(m));
    const curSer = second.params.messages.slice(0, prevSer.length).map(m => JSON.stringify(m));
    assert.deepEqual(curSer, prevSer,
      '上一轮实际发出的 messages 必须是本轮 messages 的严格前缀（否则上一轮完整前缀缓存无法命中，实测卡在 system 断点处）');
    assert.ok(JSON.stringify(second.params.messages.slice(prevSer.length)).includes('git status: M b.ts'),
      '本轮新增的用户消息和本轮动态块排在持久重放片段之后');
  } finally { await s.close(); }
});

test('R1 chat：多个 system 消息里的动态尾段剥离并持久重放，不污染原始 system 前缀', async () => {
  const s = await setup();
  try {
    const stable = 'stable base prompt ' + 'y'.repeat(1500);
    const mk = (time, msgs) => ({
      model: 'm', stream: true,
      messages: [{ role: 'system', content: stable }, { role: 'system', content: 'current time: ' + time }, ...msgs],
    });
    const t1 = [{ role: 'user', content: 'hi' }];
    const t2 = [...t1, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'again' }];
    const f = await wire(s, '/v1/chat/completions', mk('2026-12-26T12:00:01Z', t1));
    assert.deepEqual(sysTexts(f.params), [stable + '\n'], '冷启动即搬：前面有大稳定块锚点，保留块末尾补 \\n 与 CLI 非末块格式一致');
    const second = await wire(s, '/v1/chat/completions', mk('2026-12-26T12:00:09Z', t2));
    assert.deepEqual(sysTexts(second.params), [stable + '\n']);
    const prevSer = f.params.messages.map(m => JSON.stringify(m));
    assert.deepEqual(second.params.messages.slice(0, prevSer.length).map(m => JSON.stringify(m)), prevSer);
    assert.ok(textParts(lastMsg(second.params)).some(p => p.text.includes('current time: 2026-12-26T12:00:09Z')));
  } finally { await s.close(); }
});

test('R1 chat（New API 形态）：单块拼接的大 system 尾部带动态文本时，LCP 切尾保留字节前缀并持久重放', async () => {
  const s = await setup();
  try {
    const base = Array.from({ length: 120 }, (_, i) => 'Static rule ' + i + ' verify before write').join('\n') + '\n';
    const mk1 = { model: 'm', stream: true, messages: [{ role: 'system', content: base + 'env: time 12:00:01' }, { role: 'user', content: 'hi' }] };
    const first = await wire(s, '/v1/chat/completions', mk1);
    const fSys = sysTexts(first.params);
    assert.equal(fSys.length, 1, '单块在冷启动时保持整块');
    assert.ok(first.params.system[0].cache_control, '代理兜底给稳定 system 打了断点');

    const second = await wire(s, '/v1/chat/completions', {
      model: 'm', stream: true,
      messages: [{ role: 'system', content: base + 'env: time 12:00:09' }, { role: 'user', content: 'hi' }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'again' }],
    });
    assert.deepEqual(sysTexts(second.params), [base], 'LCP 尾切后的保留前缀必须等于稳定 base 的逐字节文本');
    const prevSysText = fSys[0];
    assert.ok(prevSysText.startsWith(sysTexts(second.params)[0]), '切尾保留的是首轮已发内容的严格字节前缀');
    assert.ok(JSON.stringify(second.params.messages).includes('env: time 12:00:09'));
  } finally { await s.close(); }
});

test('R1 单块全动态且无前缀共享：保持 system 不迁空、不误伤', async () => {
  const s = await setup();
  try {
    const mk = (time, msgs) => ({ model: 'm', max_tokens: 100, stream: true, system: 'Prompt ' + time + ' end', messages: msgs });
    const t1 = [{ role: 'user', content: 'hi' }];
    const t2 = [...t1, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'again' }];
    await wire(s, '/v1/messages', mk('12:00:01', t1));
    const second = await wire(s, '/v1/messages', mk('12:00:09', t2));
    assert.equal(second.params.system.length, 1, '整段无稳定前缀可留时不能把 system 迁空');
    assert.equal(second.params.system[0].cache_control?.type, 'ephemeral');
  } finally { await s.close(); }
});

test('R1 开关：CC_DYNAMIC_SYSTEM_RELOCATE=false 时保持旧行为（system 原样）', async () => {
  const s = await setup({ env: { CC_DYNAMIC_SYSTEM_RELOCATE: 'false' } });
  try {
    const mk = (dyn, msgs) => ({
      model: 'm', max_tokens: 100, stream: true,
      system: [{ type: 'text', text: 'stable base prompt' }, { type: 'text', text: dyn }],
      messages: msgs,
    });
    const t1 = [{ role: 'user', content: 'hi' }];
    const t2 = [...t1, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'again' }];
    await wire(s, '/v1/messages', mk('<env>time 12:00:01</env>', t1));
    const second = await wire(s, '/v1/messages', mk('<env>time 12:00:09</env>', t2));
    assert.equal(second.params.system.length, 2, '关闭开关时必须完全保持旧行为');
  } finally { await s.close(); }
});

// ── R2：客户端断点原样保留，仅在总数超过 4 时裁掉最旧的消息断点 ────────

test('R2 messages：历史消息上的客户端断点原样保留（总数 ≤4 时不清）', async () => {
  const s = await setup();
  try {
    const { params } = await wire(s, '/v1/messages', {
      model: 'm', max_tokens: 100, stream: true,
      system: [{ type: 'text', text: 'stable base prompt', cache_control: { type: 'ephemeral' } }],
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'turn 1', cache_control: { type: 'ephemeral' } }] },
        { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'result', cache_control: { type: 'ephemeral' } }] },
      ],
    });
    const marked = [];
    params.messages.forEach((m, mi) => (Array.isArray(m.content) ? m.content : []).forEach((p, pi) => { if (p && p.cache_control) marked.push(mi + '.' + pi); }));
    assert.deepEqual(marked, ['0.0', '2.0'], '客户端断点是调用方的选择，总数未超限时不得改动');
  } finally { await s.close(); }
});

test('R2 messages：断点总数超过 4 时先裁掉最旧的消息断点', async () => {
  const s = await setup();
  try {
    const { params } = await wire(s, '/v1/messages', {
      model: 'm', max_tokens: 100, stream: true,
      system: [
        { type: 'text', text: 's0', cache_control: { type: 'ephemeral' } },
        { type: 'text', text: 's1', cache_control: { type: 'ephemeral' } },
        { type: 'text', text: 's2', cache_control: { type: 'ephemeral' } },
        { type: 'text', text: 's3', cache_control: { type: 'ephemeral' } },
      ],
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'u1', cache_control: { type: 'ephemeral' } }] },
        { role: 'assistant', content: [{ type: 'text', text: 'a' }] },
        { role: 'user', content: [{ type: 'text', text: 'u2', cache_control: { type: 'ephemeral' } }] },
      ],
    });
    assert.equal(countBreakpoints(params), 4, 'wire 请求断点总数必须 ≤4');
    assert.equal(params.system.filter(b => b.cache_control).length, 4, 'system 断点是稳定前缀，优先保留');
    assert.equal(params.messages[0].content[0].cache_control, undefined, '最旧的消息断点先被裁掉');
  } finally { await s.close(); }
});

// ── R3：会话 ID 必须是稳定 UUID，同时用于 x-session-id 与 threadId ──

test('R3 messages：metadata.user_id 为 JSON 字符串时取其 session_id，不再原样塞进 x-session-id', async () => {
  const s = await setup();
  try {
    const { body, headers } = await wire(s, '/v1/messages', {
      model: 'm', max_tokens: 100, stream: true,
      messages: [{ role: 'user', content: 'hi' }],
      metadata: { user_id: JSON.stringify({ device_id: 'dev', session_id: 'cccccccc-1111-4222-8333-123456789abc' }) },
    });
    assert.equal(headers['x-session-id'], 'cccccccc-1111-4222-8333-123456789abc',
      '官方 CLI 只发会话 UUID；整段 JSON 塞进 header 既不是 UUID 也会让 threadId 被省略');
    assert.equal(body.threadId, headers['x-session-id'], 'threadId 必须与 x-session-id 同值');
  } finally { await s.close(); }
});

test('R3 messages：非 UUID 的显式 x-session-id 头也转成稳定 UUID（不省略 threadId）', async () => {
  const s = await setup();
  try {
    const first = await wire(s, '/v1/messages', {
      model: 'm', max_tokens: 100, stream: true, messages: [{ role: 'user', content: 'hi' }],
    }, { ...AUTH, 'x-session-id': 'my-cache-key-001' });
    assert.match(first.headers['x-session-id'], UUID_RE);
    assert.equal(first.body.threadId, first.headers['x-session-id'], '缺 threadId 实测 gpt-6-luna 前两轮 miss');
    const second = await wire(s, '/v1/messages', {
      model: 'm', max_tokens: 100, stream: true,
      messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'again' }],
    }, { ...AUTH, 'x-session-id': 'my-cache-key-001' });
    assert.equal(second.headers['x-session-id'], first.headers['x-session-id'], '同一会话键必须映射到同一 UUID');
  } finally { await s.close(); }
});

test('R3 messages：显式 UUID 头原样透传', async () => {
  const s = await setup();
  try {
    const UUID = '11111111-2222-4333-8444-555555555555';
    const { body, headers } = await wire(s, '/v1/messages', {
      model: 'm', max_tokens: 100, stream: true, messages: [{ role: 'user', content: 'hi' }],
    }, { ...AUTH, 'x-session-id': UUID });
    assert.equal(headers['x-session-id'], UUID);
    assert.equal(body.threadId, UUID);
  } finally { await s.close(); }
});

test('R3 开关：CC_SESSION_UUID_NORMALIZE=false 时恢复旧行为（非 UUID 原样透传、省略 threadId）', async () => {
  const s = await setup({ env: { CC_SESSION_UUID_NORMALIZE: 'false' } });
  try {
    const { body, headers } = await wire(s, '/v1/messages', {
      model: 'm', max_tokens: 100, stream: true, messages: [{ role: 'user', content: 'hi' }],
    }, { ...AUTH, 'x-session-id': 'my-cache-key-001' });
    assert.equal(headers['x-session-id'], 'my-cache-key-001');
    assert.equal(body.threadId, undefined);
  } finally { await s.close(); }
});

// ── R4：cache-write-tokens 事件不得重复计数 ─────────────────────────

const CW_NDJSON = [
  '{"type":"text-start"}',
  '{"type":"text-delta","text":"hi"}',
  '{"type":"text-end"}',
  '{"type":"finish-step","finishReason":"stop","usage":{"inputTokens":3000,"outputTokens":5,"inputTokenDetails":{"noCacheTokens":3000,"cacheReadTokens":0}}}',
  '{"type":"finish","finishReason":"stop","totalUsage":{"inputTokens":3000,"outputTokens":5,"inputTokenDetails":{"noCacheTokens":3000,"cacheReadTokens":0}}}',
  '{"type":"cache-write-tokens","cacheWriteTokens":2990}',
];

test('R4 messages 流式：cache-write-tokens 事件不计入 cache_creation_input_tokens（其值是输入的子集）', async () => {
  const s = await setup({ ndjson: CW_NDJSON });
  try {
    const r = await s.proxy.post('/v1/messages', { model: 'm', max_tokens: 100, stream: true, messages: [{ role: 'user', content: 'hi' }] }, { 'x-api-key': 'user_test' });
    const text = await r.text();
    const delta = text.split('\n\n').map(b => b.split('\n').find(l => l.startsWith('data:'))).filter(Boolean)
      .map(l => { try { return JSON.parse(l.slice(5)); } catch { return null; } }).filter(e => e && e.type === 'message_delta').pop();
    const u = delta.usage;
    assert.equal(u.cache_creation_input_tokens, 0, '事件值 2990 已包含在 input_tokens 3000 里，叠加会让总输入虚增一倍');
    assert.equal(u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens, 3000, '三部分之和必须等于上游总输入');
  } finally { await s.close(); }
});

test('R4 messages 非流式：同样不重复计数', async () => {
  const s = await setup({ ndjson: CW_NDJSON });
  try {
    const r = await s.proxy.post('/v1/messages', { model: 'm', max_tokens: 100, stream: false, messages: [{ role: 'user', content: 'hi' }] }, { 'x-api-key': 'user_test' });
    const u = (await r.json()).usage;
    assert.equal(u.cache_creation_input_tokens, 0);
    assert.equal(u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens, 3000);
  } finally { await s.close(); }
});

test('R4 messages：totalUsage 明确给出 inputTokenDetails.cacheWriteTokens 时如实上报', async () => {
  const s = await setup({ ndjson: [
    '{"type":"text-start"}',
    '{"type":"text-delta","text":"hi"}',
    '{"type":"text-end"}',
    '{"type":"finish","finishReason":"stop","totalUsage":{"inputTokens":3000,"outputTokens":5,"inputTokenDetails":{"noCacheTokens":500,"cacheReadTokens":2000,"cacheWriteTokens":500}}}',
  ] });
  try {
    const r = await s.proxy.post('/v1/messages', { model: 'm', max_tokens: 100, stream: false, messages: [{ role: 'user', content: 'hi' }] }, { 'x-api-key': 'user_test' });
    const u = (await r.json()).usage;
    assert.deepEqual([u.input_tokens, u.cache_read_input_tokens, u.cache_creation_input_tokens], [500, 2000, 500]);
  } finally { await s.close(); }
});

// ── 多会话隔离 / 大模板块保护 / 重试幂等 ──────────────────────────

test('R6 多会话隔离：相同首句但不同 session 的两条并发会话互不污染 system 基线', async () => {
  const s = await setup();
  try {
    const mkBody = (sysList, msgs) => ({ model: 'm', max_tokens: 100, stream: true, system: sysList.map(t => ({ type: 'text', text: t })), messages: msgs });
    const t1 = [{ role: 'user', content: 'same opening question' }];
    const t2 = [...t1, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'continue' }];
    // 会话 A 先跑两轮（第 2 轮迁走动态尾块）
    await wire(s, '/v1/messages', mkBody(['stable A', 'dynamic A v1'], t1), { ...AUTH, 'x-session-id': 'sess-AAAA-0001' });
    await wire(s, '/v1/messages', mkBody(['stable A', 'dynamic A v2'], t2), { ...AUTH, 'x-session-id': 'sess-AAAA-0001' });
    // 会话 B 与 A 首句相同但模板不同（两个大稳定块 + 一个动态块）
    const b = await wire(s, '/v1/messages', mkBody(['template B block one', 'template B block two', '<env>turn 1</env>'], t1), { ...AUTH, 'x-session-id': 'sess-BBBB-0002' });
    assert.deepEqual(sysTexts(b.params), ['template B block one\n', 'template B block two\n', '<env>turn 1</env>'],
      '会话 B 首轮绝不能把会话 A 的基线套用到自己头上（串台会搬错稳定块）');
    const b2 = await wire(s, '/v1/messages', mkBody(['template B block one', 'template B block two', '<env>turn 2</env>'], t2), { ...AUTH, 'x-session-id': 'sess-BBBB-0002' });
    assert.deepEqual(sysTexts(b2.params), ['template B block one\n', 'template B block two\n'],
      '会话 B 第 2 轮只搬自己相比上轮变化的块');
  } finally { await s.close(); }
});

test('R7 大体积 system 模板块：变化的大块整块移出 system，稳定块保留，动态小块仍搬出', async () => {
  const s = await setup();
  try {
    const big = (v) => 'BIG TEMPLATE ' + v + '\n' + 'x'.repeat(3000);
    const t1 = [{ role: 'user', content: 'hi' }];
    const t2 = [...t1, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'again' }];
    const mk = (v, small, msgs) => ({ model: 'm', max_tokens: 100, stream: true, system: [{ type: 'text', text: 'stable main' }, { type: 'text', text: big(v) }, { type: 'text', text: small }], messages: msgs });
    await wire(s, '/v1/messages', mk(1, 'small env 1', t1));
    const second = await wire(s, '/v1/messages', mk(2, 'small env 2', t2));
    assert.deepEqual(sysTexts(second.params).map(t => t.trim()), ['stable main'], '变化的大模板块与动态小块都被搬出 system，只保留稳定块');
    assert.ok(JSON.stringify(second.params.messages).includes('BIG TEMPLATE 2'), '变化的大块整块写入末尾临时尾部 user 消息');
    assert.ok(JSON.stringify(second.params.messages).includes('small env 2'), '小块动态持久写入 user 消息');
  } finally { await s.close(); }
});

test('R8 幂等：同一个请求体重试两次时第二次不重复迁移已稳定布局', async () => {
  const s = await setup();
  try {
    const t1 = [{ role: 'user', content: 'hi' }];
    const t2 = [...t1, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'again' }];
    const mk = (dyn, msgs) => ({ model: 'm', max_tokens: 100, stream: true, system: [{ type: 'text', text: 'stable base' }, { type: 'text', text: 'stable second' }, { type: 'text', text: dyn }], messages: msgs });
    await wire(s, '/v1/messages', mk('env 1', t1), { ...AUTH, 'x-session-id': 'sess-RETRY-001' });
    const r2a = await wire(s, '/v1/messages', mk('env 2', t2), { ...AUTH, 'x-session-id': 'sess-RETRY-001' });
    // 模拟网络重试：客户端重发同一个 body（不带上一轮代理迁移的产物）
    const r2b = await wire(s, '/v1/messages', mk('env 2', t2), { ...AUTH, 'x-session-id': 'sess-RETRY-001' });
    assert.deepEqual(sysTexts(r2b.params), sysTexts(r2a.params), '重试同一 body 必须得到与首次完全相同的信封');
    assert.equal(r2b.params.messages.length, r2a.params.messages.length, '不能重复追加迁移的 user 消息');
  } finally { await s.close(); }
});

// ── R5：主请求不得下发 promptCache ─────────────────────────────────

test('R5：wire 信封不含 promptCache 键（上游只接受字面量 "off" = 关闭缓存）', async () => {
  const s = await setup();
  try {
    const { body } = await wire(s, '/v1/chat/completions', { model: 'm', stream: true, messages: [{ role: 'user', content: 'hi' }] });
    assert.ok(!('promptCache' in body), '主请求不得下发 promptCache（实测任何非 "off" 值都会 400）');
  } finally { await s.close(); }
});

// ── R9：usage 合并与图片裁剪不破坏缓存统计/前缀 ─────────────────────

test('R9 messages 流式：finish 汇总缺缓存字段时保留 finish-step 的命中，显式 0 仍覆盖', async () => {
  const s = await setup({ ndjson: [
    '{"type":"text-start"}',
    '{"type":"text-delta","text":"hi"}',
    '{"type":"text-end"}',
    '{"type":"finish-step","finishReason":"stop","usage":{"inputTokens":1000,"outputTokens":5,"cachedInputTokens":800,"inputTokenDetails":{"noCacheTokens":200,"cacheReadTokens":800}}}',
    '{"type":"finish","finishReason":"stop","totalUsage":{"inputTokens":1000,"outputTokens":5}}',
  ] });
  try {
    const r = await s.proxy.post('/v1/messages', { model: 'm', max_tokens: 100, stream: true, messages: [{ role: 'user', content: 'hi' }] }, { 'x-api-key': 'user_test' });
    const text = await r.text();
    const delta = text.split('\n\n').map(b => b.split('\n').find(l => l.startsWith('data:'))).filter(Boolean)
      .map(l => { try { return JSON.parse(l.slice(5)); } catch { return null; } }).filter(e => e && e.type === 'message_delta').pop();
    assert.equal(delta.usage.cache_read_input_tokens, 800, 'finish.totalUsage 缺缓存字段时不能清零 finish-step 的命中');
    assert.equal(delta.usage.input_tokens, 200, 'input_tokens 仍只含非缓存部分');
  } finally { await s.close(); }
});

test('R9 responses 非流式：finish.totalUsage 缺缓存字段时同样保留 finish-step 命中', async () => {
  const s = await setup({ ndjson: [
    '{"type":"text-start"}',
    '{"type":"text-delta","text":"hi"}',
    '{"type":"text-end"}',
    '{"type":"finish-step","finishReason":"stop","usage":{"inputTokens":2000,"outputTokens":5,"cachedInputTokens":1500,"inputTokenDetails":{"noCacheTokens":500,"cacheReadTokens":1500}}}',
    '{"type":"finish","finishReason":"stop","totalUsage":{"inputTokens":2000,"outputTokens":5}}',
  ] });
  try {
    const r = await s.proxy.post('/v1/responses', { model: 'm', stream: false, input: 'hi' }, AUTH);
    const j = await r.json();
    assert.equal(j.usage.input_tokens_details.cached_tokens, 1500);
  } finally { await s.close(); }
});

test('R10 图片裁剪保留「最新连续后缀」：装不下的中段图之后的更老图绝不保留（防旧图复活打洞中）', async () => {
  // 预算 1MB，3 张图 [C=600KB, B=900KB, A=300KB]：
  // 旧贪心「装不下跳过继续找」会保留 {C, A}（保留旧图 C，丢掉中间更新的图 B），
  // 下一轮大小组合稍变 C 就会「复活」，改写历史中段导致上游前缀缓存从该点整段失效（上游 PR #74 实测事故）。
  // 正确行为（连续后缀）：从最新往回保留到 A(300KB)，B(900KB) 装不下即 break → 只保留最新连续后缀 ['A']。
  const s = await setup({ env: { CC_MAX_TOOL_IMAGE_MB: '1' } });
  try {
    const input = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'inspect' }] }];
    [['C', 600], ['B', 900], ['A', 300]].forEach(([ch, kb], i) => {
      input.push({ type: 'function_call', call_id: 'c' + i, name: 'screenshot', arguments: '{}' });
      input.push({ type: 'function_call_output', call_id: 'c' + i, output: [{ type: 'input_image', image_url: 'data:image/png;base64,' + ch.repeat(kb * 1024) }] });
    });
    await s.proxy.post('/v1/responses', { model: 'm', input }, AUTH);
    const msgs = s.mock.lastGenerate().body.params.messages;
    const keptImgs = msgs.flatMap(m => (Array.isArray(m.content) ? m.content : [])).filter(p => p.type === 'image').map(p => p.image.split(';base64,')[1][0]);
    assert.deepEqual(keptImgs, ['A'], '只允许保留最新连续后缀 [A]；保留旧图 C 而丢中间的 B 属于中段打洞/旧图复活');
  } finally { await s.close(); }
});

// ── R12：逐轮变化的大 system 块整块移出 system 前缀区、作为本轮临时尾部追加到消息末尾 ──

test('R12 chat：变化的大 system 块移出 system（prompt 最前）到消息末尾，system 只保留稳定块且逐字节稳定', async () => {
  const s = await setup();
  try {
    const head = Array.from({ length: 120 }, (_, i) => `Stable rule head line ${i} keep before`).join('\n') + '\n';
    const tail = Array.from({ length: 120 }, (_, i) => `Stable rule tail line ${i} keep after`).join('\n') + '\n';
    const base = [{ role: 'user', content: 'q0' }, { role: 'assistant', content: 'a0' }, { role: 'user', content: 'u1' }];
    const mk = (mid, extra) => ({
      model: 'm', stream: true,
      messages: [{ role: 'system', content: 'stable main system' }, { role: 'system', content: head + mid + tail }, ...base, ...extra],
    });
    const t1 = await wire(s, '/v1/chat/completions', mk('### PLOT random pick A\n', []));
    assert.equal(t1.params.system.length, 2, '冷启动首轮大块保持原样作为基线');
    assert.equal(t1.params.system[1].text, head + '### PLOT random pick A\n' + tail, '冷启动首轮大块保持原样作为基线');

    const t2 = await wire(s, '/v1/chat/completions', mk('### PLOT random pick B\n', [
      { role: 'assistant', content: 'a1' }, { role: 'user', content: 'u2' },
    ]));
    assert.deepEqual(t2.params.system.map(b => b.text.trim()), ['stable main system'], '变化的大 system 块整体移出 system 前缀区，只保留稳定块');
    assert.ok(JSON.stringify(t2.params.messages.slice(-1)).includes('### PLOT random pick B'), '整块内容作为末尾临时尾部追加');

    const t3 = await wire(s, '/v1/chat/completions', mk('### PLOT random pick C\n', [
      { role: 'assistant', content: 'a1' }, { role: 'user', content: 'u2' },
      { role: 'assistant', content: 'a2' }, { role: 'user', content: 'u3' },
    ]));
    assert.deepEqual(t3.params.system.map(b => b.text.trim()), ['stable main system'], '后续轮 system 区逐字节稳定（上一轮前缀才能命中）');
    assert.equal(t3.params.messages.length, t2.params.messages.length + 2, '临时尾部不跨轮累积，只新增 2 条客户端消息');
    const prev = t2.params.messages.slice(0, -1).map(m => JSON.stringify(m));
    assert.deepEqual(t3.params.messages.slice(0, prev.length).map(m => JSON.stringify(m)), prev,
      '上一轮客户端消息必须是本轮严格前缀（末尾临时尾部除外）');
  } finally { await s.close(); }
});

test('R13 chat：长历史 user 消息（世界书/设定卡）中间随机抽样时保留稳定头、其余整体作为临时尾部追加到末尾', async () => {
  const s = await setup();
  try {
    const head = Array.from({ length: 200 }, (_, i) => `Lorebook stable head entry ${i} keep`).join('\n') + '\n';
    const tail = Array.from({ length: 200 }, (_, i) => `Lorebook stable tail entry ${i} keep`).join('\n') + '\n';
    const mk = (mid, extra) => ({
      model: 'm', stream: true,
      messages: [
        { role: 'user', content: 'stable opener question' },
        { role: 'user', content: head + mid + tail },
        { role: 'assistant', content: 'a0' }, { role: 'user', content: 'u1' },
        ...extra,
      ],
    });
    const t1 = await wire(s, '/v1/chat/completions', mk('random entry ALPHA\n', []));
    assert.equal(textParts(t1.params.messages[1])[0].text, head + 'random entry ALPHA\n' + tail,
      '首轮只记录基线，不改写长历史消息');

    const t2 = await wire(s, '/v1/chat/completions', mk('random entry BETA\n', [
      { role: 'assistant', content: 'a1' }, { role: 'user', content: 'u2' },
    ]));
    assert.equal(textParts(t2.params.messages[1])[0].text, head, '第 2 轮长消息只保留跨轮稳定的头部');
    const tail2 = textParts(lastMsg(t2.params)).map(p => p.text).join('');
    assert.ok(tail2.includes('random entry BETA') && tail2.includes(tail), '迁出的中段与尾部整体追加在末尾');

    const t3 = await wire(s, '/v1/chat/completions', mk('random entry GAMMA\n', [
      { role: 'assistant', content: 'a1' }, { role: 'user', content: 'u2' },
      { role: 'assistant', content: 'a2' }, { role: 'user', content: 'u3' },
    ]));
    assert.equal(textParts(t3.params.messages[1])[0].text, head, '后续轮长消息保留头逐字节稳定');
    const tail3 = textParts(lastMsg(t3.params)).map(p => p.text).join('');
    assert.ok(tail3.includes('random entry GAMMA') && tail3.includes(tail), '新临时尾部随本轮追加，不跨轮累积');
    assert.equal(t3.params.messages.length, t2.params.messages.length + 2, '临时尾部不跨轮累积，只新增 2 条客户端消息');
    const prev = t2.params.messages.slice(0, -1).map(m => JSON.stringify(m));
    assert.deepEqual(t3.params.messages.slice(0, prev.length).map(m => JSON.stringify(m)), prev,
      '上一轮客户端消息必须是本轮严格前缀（末尾临时尾部除外）');
  } finally { await s.close(); }
});

test('R11 messages：客户端 messages 里的 role:system（Claude Code # Environment 等）不再丢失，原位置转成 user 保留', async () => {
  const s = await setup();
  try {
    const { params } = await wire(s, '/v1/messages', {
      model: 'm', max_tokens: 100, stream: true,
      system: [{ type: 'text', text: 'sys prompt', cache_control: { type: 'ephemeral' } }],
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'question one' }] },
        { role: 'system', content: '# Environment\nworking dir: F:/repo' },
        { role: 'assistant', content: [{ type: 'text', text: 'answer one' }] },
        { role: 'user', content: [{ type: 'text', text: 'question two' }] },
      ],
    });
    const roles = params.messages.map(m => m.role);
    assert.ok(!roles.includes('system'), '上游 wire messages 不接受 system 角色（400）');
    assert.ok(JSON.stringify(params.messages).includes('working dir: F:/repo'), '环境上下文不能整段丢失');
    assert.equal(params.messages[1].role, 'user', '按原位置保留在历史顺序中（上一轮前缀才能被下一轮严格包含）');
  } finally { await s.close(); }
});
