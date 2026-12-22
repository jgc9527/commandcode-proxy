// 管理面（/admin/api/*）：鉴权、配置热更新、遥测、日志环、SSE、密钥重置、UI 静态。
// 全部走 loopback，不需要真 key。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setup } from './helpers.mjs';

const TOKEN = 'test-admin-token-1234';

async function admin(state, path, opts = {}) {
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  if (opts.auth !== false) headers.Authorization = 'Bearer ' + TOKEN;
  const res = await fetch(state.proxy.base + path, { method: opts.method || 'GET', headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
  let body = null;
  const text = await res.text();
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body, headers: res.headers };
}

test('管理面未认证 401；错误令牌 401；正确令牌换 Cookie 会话', async () => {
  const s = await setup({ env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    assert.equal((await admin(s, '/admin/api/overview', { auth: false })).status, 401);
    assert.equal((await admin(s, '/admin/api/overview', { auth: false, headers: { Authorization: 'Bearer wrong' } })).status, 401);
    const bad = await s.proxy.post('/admin/api/session', { token: 'nope' });
    assert.equal(bad.status, 401);
    assert.equal((await bad.json()).error, '令牌不正确。');
    const ok = await s.proxy.post('/admin/api/session', { token: TOKEN });
    assert.equal(ok.status, 200);
    const sc = ok.headers.get('set-cookie') || '';
    assert.ok(sc.includes('ccp_session=') && sc.includes('HttpOnly') && sc.includes('SameSite=Strict'), 'Cookie 必须 HttpOnly + SameSite=Strict');
    const cookie = sc.split(';')[0];
    const ov = await s.proxy.get('/admin/api/overview', { headers: { cookie } });
    assert.equal(ov.status, 200);
    const j = await ov.json();
    assert.equal(typeof j.inflight, 'number');
    assert.ok(j.upstream && typeof j.upstream.version === 'string');
    // DELETE session 注销
    const del = await s.proxy.get('/admin/api/session', { headers: { cookie } });
    assert.equal((await del.json()).authenticated, true);
    await fetch(s.proxy.base + '/admin/api/session', { method: 'DELETE', headers: { cookie } });
    const after = await s.proxy.get('/admin/api/session', { headers: { cookie } });
    assert.equal((await after.json()).authenticated, false);
  } finally { await s.close(); }
});

test('管理面不发 CORS 通配头；跨站写请求被拒', async () => {
  const s = await setup({ env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    const r = await admin(s, '/admin/api/overview');
    assert.equal(r.headers.get('access-control-allow-origin'), null);
    const bad = await admin(s, '/admin/api/config', { method: 'PUT', body: { zdr: true }, headers: { Origin: 'https://evil.example' } });
    assert.equal(bad.status, 403);
    const ok = await admin(s, '/admin/api/config', { method: 'PUT', body: { zdr: true }, headers: { Origin: s.proxy.base } });
    assert.equal(ok.status, 200);
  } finally { await s.close(); }
});

test('配置热更新：校验、写回 config.json、保留未知字段；环境变量字段只读', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ccp-cfg-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ modelRefreshIntervalMs: 0, customField: 'keep-me' }));
  const s = await setup({ cwd: dir, env: { CC_ADMIN_TOKEN: TOKEN, CC_FINGERPRINT_SALT: 'from-env' } });
  try {
    const before = await admin(s, '/admin/api/config');
    assert.equal(before.body.sources.fingerprintSalt, 'env');
    assert.equal(before.body.sources.modelRefreshIntervalMs, 'file');
    assert.equal(before.body.values.fingerprintSalt, '••••••（已设置）', '敏感字段不回显明文');
    assert.equal(before.body.values.adminToken, undefined);
    // 合法更新
    const put = await admin(s, '/admin/api/config', { method: 'PUT', body: { zdr: true, maxInflight: 64, upstreamRetryMax: 0 } });
    assert.equal(put.status, 200);
    assert.deepEqual(put.body.applied, { zdr: true, maxInflight: 64, upstreamRetryMax: 0 });
    const disk = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf-8'));
    assert.equal(disk.zdr, true); assert.equal(disk.maxInflight, 64); assert.equal(disk.upstreamRetryMax, 0);
    assert.equal(disk.customField, 'keep-me', '未知字段必须保留');
    assert.equal(disk.adminToken, undefined, 'CC_ADMIN_TOKEN 覆写时不应把令牌写入 config.json');
    assert.equal(disk.modelRefreshIntervalMs, 0);
    // 环境变量覆写字段拒绝
    const rej = await admin(s, '/admin/api/config', { method: 'PUT', body: { fingerprintSalt: 'new-salt' } });
    assert.equal(rej.status, 400);
    assert.ok(String(rej.body.rejected.fingerprintSalt).includes('CC_FINGERPRINT_SALT'));
    // 非法值
    const bad = await admin(s, '/admin/api/config', { method: 'PUT', body: { maxInflight: -1, port: 70000, logLevel: 'nope', upstreamProxy: 'socks5://x' } });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.ok, false);
    assert.ok(bad.body.rejected.maxInflight && bad.body.rejected.port && bad.body.rejected.logLevel && bad.body.rejected.upstreamProxy);
  } finally { await s.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('修改指纹盐会使 keyStateStore 清空（指纹重新派生）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ccp-salt-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({}));
  const s = await setup({ cwd: dir, env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    const r = await s.proxy.post('/v1/chat/completions', { model: 'deepseek/deepseek-v4-flash', messages: [{ role: 'user', content: 'hi' }], stream: false }, { Authorization: 'Bearer user_abcdef123' });
    assert.equal(r.status, 200);
    const keys1 = await admin(s, '/admin/api/keys');
    assert.equal(keys1.body.items.length, 1);
    assert.match(keys1.body.items[0].keyMask, /^user_abc…23$/);
    assert.equal(keys1.body.items[0].initialized, true);
    const put = await admin(s, '/admin/api/config', { method: 'PUT', body: { fingerprintSalt: 'rotate-1' } });
    assert.equal(put.body.fingerprintChanged, true);
    const keys2 = await admin(s, '/admin/api/keys');
    assert.equal(keys2.body.items.length, 0, '指纹盐改变后 keyStateStore 应清空');
    // 重置单个密钥状态
    await s.proxy.post('/v1/chat/completions', { model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: false }, { Authorization: 'Bearer user_xyz987654' });
    const k3 = await admin(s, '/admin/api/keys');
    assert.equal(k3.body.items.length, 1);
    const hash = k3.body.items[0].keyHash;
    const del = await admin(s, '/admin/api/keys/' + hash, { method: 'DELETE' });
    assert.equal(del.status, 200);
    assert.equal((await admin(s, '/admin/api/keys')).body.items.length, 0);
  } finally { await s.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('遥测：按时间范围（from/to）筛选请求记录；total 不受 limit/before 影响；非法参数 400', async () => {
  const s = await setup({ env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    // 调 4 条请求，每条之间留间隔，让 ts 有明显先后
    const t0 = Date.now();
    const marks = [];
    for (let i = 0; i < 4; i++) {
      const r = await s.proxy.post('/v1/chat/completions', { model: 'deepseek/deepseek-v4-flash', messages: [{ role: 'user', content: 'hi ' + i }], stream: false }, { Authorization: 'Bearer user_abcdef123' });
      assert.equal(r.status, 200);
      marks.push([t0, Date.now()]);
      await new Promise((res) => setTimeout(res, 40));
    }
    await new Promise((res) => setTimeout(res, 80));
    const all = await admin(s, '/admin/api/requests');
    assert.equal(all.body.items.length, 4);
    assert.equal(all.body.total, 4, '列表返回满足筛选条件的总数');
    const ts = all.body.items.map((x) => x.ts).reverse(); // 旧 → 新
    assert.ok(ts[0] <= ts[1] && ts[1] <= ts[2] && ts[2] <= ts[3], '记录时间单调不减');
    const ids = all.body.items.map((x) => x.id); // 新 → 旧

    // 毫秒时间戳闭区间：只取中间两条（第 2、3 条，按旧→新）
    const mid = `${ts[1]},${ts[2]}`;
    const r1 = await admin(s, `/admin/api/requests?from=${ts[1]}&to=${ts[2]}`);
    assert.equal(r1.status, 200);
    assert.deepEqual(r1.body.items.map((x) => x.ts), [ts[2], ts[1]], '倒序返回且只含区间内记录');
    assert.equal(r1.body.total, 2);

    // 单边：from 含第一条之后（≥ ts[1]）→ 3 条；to 含 ≤ ts[2] → 3 条
    assert.equal((await admin(s, `/admin/api/requests?from=${ts[1]}`)).body.total, 3);
    assert.equal((await admin(s, `/admin/api/requests?to=${ts[2]}`)).body.total, 3);
    // 边界：from = to = ts[1] 恰好命中 1 条（闭区间）
    const exact = await admin(s, `/admin/api/requests?from=${ts[1]}&to=${ts[1]}`);
    assert.equal(exact.body.total, 1);
    assert.equal(exact.body.items[0].ts, ts[1]);

    // limit / before 不改变 total，只截断 items
    const lim = await admin(s, `/admin/api/requests?limit=2&from=${ts[1]}`);
    assert.equal(lim.body.items.length, 2);
    assert.equal(lim.body.total, 3, 'total 仍是全部命中数');
    assert.deepEqual(lim.body.items.map((x) => x.id), [ids[0], ids[1]]);
    const before = await admin(s, `/admin/api/requests?limit=1&before=${ids[1]}&from=${ts[1]}`);
    assert.equal(before.body.items.length, 1);
    assert.equal(before.body.items[0].id, ids[2], 'before 游标从该条之后继续倒序');
    assert.equal(before.body.total, 3, 'before 不改变 total');

    // 时间范围与其它筛选组合
    const noneOutcome = await admin(s, `/admin/api/requests?from=${ts[1]}&to=${ts[2]}&outcome=error`);
    assert.equal(noneOutcome.body.total, 0);
    assert.equal((await admin(s, `/admin/api/requests?from=${ts[1]}&protocol=messages`)).body.total, 0);
    // 没有记录落在未来的区间
    assert.equal((await admin(s, `/admin/api/requests?from=${ts[3] + 60000}`)).body.total, 0);
    // 区间外（to < 最早记录）为空
    assert.equal((await admin(s, `/admin/api/requests?to=${ts[0] - 1}`)).body.total, 0);

    // ISO 字符串（RFC3339 与纯日期）与服务端解析一致
    const iso = await admin(s, `/admin/api/requests?from=${encodeURIComponent(new Date(ts[1]).toISOString())}&to=${encodeURIComponent(new Date(ts[2]).toISOString())}`);
    assert.equal(iso.status, 200);
    assert.equal(iso.body.total, 2);
    const today = new Date();
    const p = (x) => String(x).padStart(2, '0');
    const dateStr = `${today.getFullYear()}-${p(today.getMonth() + 1)}-${p(today.getDate())}`;
    const wholeDay = await admin(s, `/admin/api/requests?from=${dateStr}&to=${dateStr}`);
    assert.equal(wholeDay.status, 200);
    assert.equal(wholeDay.body.total, 4, '纯日期 from/to 都覆盖当天 00:00:00–23:59:59.999');

    // 非法参数 400（不传给遥测层静默忽略）
    assert.equal((await admin(s, '/admin/api/requests?from=abc')).status, 400);
    assert.equal((await admin(s, '/admin/api/requests?to=not-a-date')).status, 400);
    assert.equal((await admin(s, '/admin/api/requests?from=-5')).status, 400);
    assert.equal((await admin(s, `/admin/api/requests?from=${ts[2]}&to=${ts[1]}`)).status, 400, 'from 晚于 to');

    // 鉴权前置：未登录仍是 401
    assert.equal((await admin(s, `/admin/api/requests?from=${ts[1]}`, { auth: false })).status, 401);
  } finally { await s.close(); }
});

test('遥测：请求环记录元数据（模型/耗时/tokens/outcome）、筛选、单条详情（含请求体/响应体/密钥明文）', async () => {
  const s = await setup({ env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    const reqBody = { model: 'deepseek/deepseek-v4-flash', messages: [{ role: 'user', content: 'hi' }], stream: false };
    const r = await s.proxy.post('/v1/chat/completions', reqBody, { Authorization: 'Bearer user_abcdef123' });
    assert.equal(r.status, 200);
    // 等 finish 事件落遥测
    await new Promise((res) => setTimeout(res, 80));
    const list = await admin(s, '/admin/api/requests');
    assert.equal(list.body.items.length, 1);
    const it = list.body.items[0];
    assert.equal(it.protocol, 'chat');
    assert.equal(it.model, 'deepseek/deepseek-v4-flash');
    assert.equal(it.stream, false);
    assert.equal(it.outcome, 'ok');
    assert.equal(it.inputTokens, 9);
    assert.equal(it.outputTokens, 3);
    assert.ok(it.latencyMs >= 0);
    assert.ok(it.keyId && it.keyId.length === 8, 'keyId 是密钥的不可逆短哈希');
    assert.ok(!JSON.stringify(it).includes('user_abcdef123'), '列表摘要里不出现密钥明文');
    assert.ok(!it.requestBody && !it.responseBody && !it.apiKey, '列表摘要不含请求体/响应体/密钥明文');
    const detail = await admin(s, '/admin/api/requests/' + it.id);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.id, it.id);
    assert.equal(detail.body.apiKey, 'user_abcdef123', '详情保存密钥明文');
    assert.equal(detail.body.upstreamKey, undefined, '请求头密钥即上游密钥时不再重复记录');
    assert.equal(detail.body.requestBody, JSON.stringify(reqBody), '详情保存原始请求体');
    assert.equal(detail.body.bytesIn, Buffer.byteLength(JSON.stringify(reqBody)));
    assert.ok(detail.body.responseBody && detail.body.responseBody.includes('"model":"deepseek/deepseek-v4-flash"'), '详情保存响应体');
    assert.ok(detail.body.responseBody.includes('"content":"hello"'));
    assert.equal(detail.body.requestBodyTruncated, undefined);
    assert.equal(detail.body.responseBodyTruncated, undefined);
    assert.equal((await admin(s, '/admin/api/requests?protocol=messages')).body.items.length, 0);
    assert.equal((await admin(s, '/admin/api/requests?outcome=error')).body.items.length, 0);
    assert.equal((await admin(s, '/admin/api/requests?q=deepseek')).body.items.length, 0 + 1);
    assert.equal((await admin(s, '/admin/api/requests/nope')).status, 404);
    const ov = await admin(s, '/admin/api/overview');
    assert.ok(ov.body.retry && typeof ov.body.retry.rewinds === 'number');
    assert.equal(typeof ov.body.rps, 'number');
    assert.ok(Array.isArray(ov.body.spark.chat) && ov.body.spark.chat.length === 60);
    // 总览 token 用量：今日累计 + 近 1 分钟 + 每秒 spark
    assert.deepEqual(ov.body.tokens.today, { inputTokens: 9, outputTokens: 3, cachedTokens: 0, totalTokens: 12, requests: 1 });
    assert.equal(typeof ov.body.tokens.dayStart, 'number');
    assert.equal(ov.body.tokens1m, 12);
    assert.equal(ov.body.tokensIn1m, 9);
    assert.equal(ov.body.tokensOut1m, 3);
    assert.ok(Array.isArray(ov.body.sparkTokens) && ov.body.sparkTokens.length === 60);
    assert.equal(ov.body.sparkTokens.reduce((s, x) => s + x, 0), 12, 'sparkTokens 汇总 = 近 1 分钟 tokens');
  } finally { await s.close(); }
});

test('总览 token 用量：今日累计 / 近 1 分钟 / 分段 / 缓存命中与 Anthropic 总输入口径', async () => {
  const { startMockUpstream, startProxy } = await import('./helpers.mjs');
  const cachedLines = [
    '{"type":"text-start"}',
    '{"type":"text-delta","text":"hi"}',
    '{"type":"text-end"}',
    '{"type":"finish-step","finishReason":"stop","usage":{"inputTokens":1000,"outputTokens":10,"cachedInputTokens":800}}',
    '{"type":"finish","finishReason":"stop","totalUsage":{"inputTokens":1000,"outputTokens":10,"cachedInputTokens":800}}',
  ];
  const dir = mkdtempSync(join(tmpdir(), 'ccp-tok-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({}));
  const cachedMock = await startMockUpstream({ ndjson: cachedLines });
  const cachedProxy = await startProxy({ upstreamPort: cachedMock.port, cwd: dir, env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    // /v1/messages（Anthropic 形状，流式）：SSE 响应体里 input_tokens 只含非缓存部分，但遥测记录总输入
    const mr = await fetch(cachedProxy.base + '/v1/messages', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': 'user_abcdef123' },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(mr.status, 200);
    await mr.text();
    // /v1/chat/completions（OpenAI 形状，非流式）
    const cr = await fetch(cachedProxy.base + '/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer user_abcdef123' },
      body: JSON.stringify({ model: 'deepseek/deepseek-v4-flash', messages: [{ role: 'user', content: 'hi' }], stream: false }),
    });
    assert.equal(cr.status, 200);
    await cr.text();
    await new Promise((res) => setTimeout(res, 80));
    const ov = await (await fetch(cachedProxy.base + '/admin/api/overview', { headers: { Authorization: 'Bearer ' + TOKEN } })).json();
    // messages 1000 入 / 10 出（cached 800）；chat 1000 入 / 10 出（cached 800）
    assert.deepEqual(ov.tokens.today, { inputTokens: 2000, outputTokens: 20, cachedTokens: 1600, totalTokens: 2020, requests: 2 });
    assert.equal(ov.tokens1m, 2020);
    const rec = (await (await fetch(cachedProxy.base + '/admin/api/requests?protocol=messages', { headers: { Authorization: 'Bearer ' + TOKEN } })).json()).items[0];
    assert.equal(rec.inputTokens, 1000, '遥测记录 Anthropic 总输入（含缓存）');
    assert.equal(rec.outputTokens, 10);
    assert.equal(rec.cachedTokens, 800);
    // 探活调用（/v1/models）不产生 token 计数
    const before = ov.tokens.today.totalTokens;
    await fetch(cachedProxy.base + '/v1/models');
    await new Promise((res) => setTimeout(res, 50));
    const ov2 = await (await fetch(cachedProxy.base + '/admin/api/overview', { headers: { Authorization: 'Bearer ' + TOKEN } })).json();
    assert.equal(ov2.tokens.today.totalTokens, before, '/v1/models 无 token 用量不计入');
  } finally {
    await cachedProxy.kill(); await cachedMock.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test('总览 token 用量：绑定账号后从缓存返回官方今日 / 账期用量（不阻塞）', async () => {
  const { startAccountUpstream, GOOD_KEY } = await import('./account-mock.mjs');
  const { startProxy } = await import('./helpers.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'ccp-tok-acc-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ apiKey: GOOD_KEY }));
  const mock = await startAccountUpstream();
  const proxy = await startProxy({ upstreamPort: mock.port, cwd: dir, env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    // 首次 overview：触发后台预热，本次可能还没有官方用量
    const first = await (await fetch(proxy.base + '/admin/api/overview', { headers: { Authorization: 'Bearer ' + TOKEN } })).json();
    assert.ok(first.tokens && first.tokens.today, '总览始终带遥测 token 汇总');
    // 等后台预热完成后，overview 带上官方 today / period usage
    let ov = first;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 100));
      ov = await (await fetch(proxy.base + '/admin/api/overview', { headers: { Authorization: 'Bearer ' + TOKEN } })).json();
      if (ov.account?.usage) break;
    }
    assert.ok(ov.account.usage, 'overview.account.usage 来自缓存');
    assert.equal(ov.account.usage.totalTokens, 1800);
    assert.equal(ov.account.usage.totalTokensIn, 1200);
    assert.equal(ov.account.usage.totalTokensOut, 600);
    assert.equal(ov.account.usage.totalCount, 12);
    assert.equal(ov.account.todayUsage?.totalTokens, 150);
    assert.equal(ov.account.todayUsage?.totalCount, 2);
    // 5h / 一周 / 全部 三个额度窗口随 overview 返回
    assert.equal(ov.account.credits.fiveHour.used, 0);
    assert.equal(ov.account.credits.fiveHour.cap, 3);
    assert.equal(ov.account.credits.weekly.used, 0.5);
    assert.equal(ov.account.credits.weekly.cap, 6);
    assert.equal(ov.account.credits.all.used, 0.3);
    assert.equal(ov.account.credits.all.cap, 10);
    assert.ok(!JSON.stringify(ov).includes(GOOD_KEY), 'overview 不回显完整密钥');
  } finally { await proxy.kill(); await mock.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('遥测：流式响应体完整记录；鉴权失败也记录请求体、密钥与错误响应；正文超 64 KB 截断', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ccp-tel-det-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ apiKey: 'user_configkey123456' }));
  const s = await setup({ env: { CC_ADMIN_TOKEN: TOKEN }, cwd: dir });
  try {
    // 流式请求：响应体由 SSE 分片拼成
    const streamReq = { model: 'deepseek/deepseek-v4-flash', messages: [{ role: 'user', content: 'stream hi' }], stream: true };
    const sr = await s.proxy.post('/v1/chat/completions', streamReq, { Authorization: 'Bearer user_streamkey999' });
    assert.equal(sr.status, 200);
    await sr.text();
    // 鉴权失败（未知密钥 / 错误格式密钥）
    const bad1 = await fetch(s.proxy.base + '/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sk-ccp-unknownunknownunknown1' },
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'denied' }] }),
    });
    assert.equal(bad1.status, 401);
    const bad2 = await fetch(s.proxy.base + '/v1/messages', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': 'sk-not-user' },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: 8, messages: [{ role: 'user', content: 'denied-anthropic' }] }),
    });
    assert.equal(bad2.status, 401);
    await new Promise((res) => setTimeout(res, 80));
    const list = (await admin(s, '/admin/api/requests')).body.items;
    assert.equal(list.length, 3);

    const streamItem = list.find((x) => x.model === 'deepseek/deepseek-v4-flash');
    assert.ok(streamItem, '流式请求已记录');
    const streamDetail = (await admin(s, '/admin/api/requests/' + streamItem.id)).body;
    assert.equal(streamDetail.apiKey, 'user_streamkey999');
    assert.equal(streamDetail.requestBody, JSON.stringify(streamReq));
    assert.ok(streamDetail.responseBody.includes('data: ') && streamDetail.responseBody.includes('"content":"hello"'), '流式响应体记录 SSE 全文');
    assert.ok(streamDetail.responseBody.includes('data: [DONE]'));

    const denied1 = list.find((x) => x.outcome === 'error' && x.errorType === 'invalid_api_key' && x.protocol === 'chat');
    assert.ok(denied1, '未知访问密钥的失败请求已记录');
    assert.equal(denied1.status, 401);
    const denied1Detail = (await admin(s, '/admin/api/requests/' + denied1.id)).body;
    assert.equal(denied1Detail.model, 'm', '鉴权失败也解析请求体里的模型');
    assert.equal(denied1Detail.apiKey, 'sk-ccp-unknownunknownunknown1', '鉴权失败也记录携带的密钥明文');
    assert.ok(denied1Detail.requestBody.includes('denied'), '鉴权失败也记录请求体');
    assert.ok(denied1Detail.responseBody.includes('invalid_api_key'), '鉴权失败也记录错误响应体');

    const denied2 = list.find((x) => x.outcome === 'error' && x.errorType === 'invalid_api_key' && x.protocol === 'messages');
    assert.ok(denied2, 'Anthropic 形状的鉴权失败已记录');
    const denied2Detail = (await admin(s, '/admin/api/requests/' + denied2.id)).body;
    assert.equal(denied2Detail.apiKey, 'sk-not-user');
    assert.ok(denied2Detail.responseBody.includes('authentication_error'));

    // 大请求体：超过 64 KB 截断并标记；请求本身仍正常处理
    const big = 'x'.repeat(70 * 1024);
    const bigReq = { model: 'deepseek/deepseek-v4-flash', messages: [{ role: 'user', content: big }], stream: false };
    const br = await s.proxy.post('/v1/chat/completions', bigReq, { Authorization: 'Bearer user_bigkey1234567' });
    assert.equal(br.status, 200);
    await br.text();
    await new Promise((res) => setTimeout(res, 80));
    const bigItem = (await admin(s, '/admin/api/requests?limit=1')).body.items[0];
    const bigDetail = (await admin(s, '/admin/api/requests/' + bigItem.id)).body;
    assert.equal(bigDetail.requestBody.length, 64 * 1024, '请求体截断到 64 KB');
    assert.equal(bigDetail.requestBodyTruncated, true);
    assert.equal(bigDetail.bytesIn, Buffer.byteLength(JSON.stringify(bigReq)), 'bytesIn 仍记录完整大小');
  } finally { await s.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('遥测：访问密钥（sk-ccp）请求同时记录访问密钥明文与上游账号密钥', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ccp-tel-ak-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ apiKey: 'user_configkey123456' }));
  const s = await setup({ env: { CC_ADMIN_TOKEN: TOKEN }, cwd: dir });
  try {
    const cr = await fetch(s.proxy.base + '/admin/api/access-keys', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOKEN, Origin: s.proxy.base },
      body: JSON.stringify({ name: 'telemetry-ak' }),
    });
    assert.equal(cr.status, 200);
    const { key } = await cr.json();
    const r = await s.proxy.post('/v1/chat/completions', { model: 'deepseek/deepseek-v4-flash', messages: [{ role: 'user', content: 'via access key' }], stream: false }, { Authorization: 'Bearer ' + key });
    assert.equal(r.status, 200);
    await r.text();
    await new Promise((res) => setTimeout(res, 80));
    const it = (await admin(s, '/admin/api/requests?limit=1')).body.items[0];
    assert.ok(it.keyId && it.keyId.length > 0, 'keyId 使用访问密钥 ID');
    assert.ok(!it.apiKey && !it.upstreamKey, '列表摘要不含密钥明文');
    const detail = (await admin(s, '/admin/api/requests/' + it.id)).body;
    assert.equal(detail.apiKey, key, '记录访问密钥明文');
    assert.equal(detail.upstreamKey, 'user_configkey123456', '记录上游实际使用的账号密钥');
    assert.ok(detail.requestBody.includes('via access key'));
    assert.ok(detail.responseBody.includes('"content":"hello"'));
  } finally { await s.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('日志环：级别过滤、查询、下载；logLevel 真的生效', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ccp-log-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ logLevel: 'error' }));
  const s = await setup({ cwd: dir, env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    // logLevel=error 时 info 日志不入环
    await new Promise((res) => setTimeout(res, 50));
    const logs = await admin(s, '/admin/api/logs');
    assert.ok(logs.body.items.every((e) => e.level === 'error'), 'logLevel=error 时缓冲里不应有 info');
    // 改回 info 后开始记录
    await admin(s, '/admin/api/config', { method: 'PUT', body: { logLevel: 'info' } });
    await s.proxy.post('/v1/chat/completions', { model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: false }, { Authorization: 'Bearer user_abcdef123' });
    await new Promise((res) => setTimeout(res, 80));
    const logs2 = await admin(s, '/admin/api/logs?limit=50');
    assert.ok(logs2.body.items.length > 0);
    assert.ok(logs2.body.items.some((e) => e.level === 'info' && /Fingerprint derived|Fingerprint recorded/.test(e.msg)));
    const onlyWarn = await admin(s, '/admin/api/logs?level=warn');
    assert.ok(onlyWarn.body.items.every((e) => e.level === 'warn' || e.level === 'error'));
    const dl = await fetch(s.proxy.base + '/admin/api/logs/download', { headers: { Authorization: 'Bearer ' + TOKEN } });
    assert.equal(dl.status, 200);
    assert.ok((dl.headers.get('content-type') || '').includes('text/plain'));
    assert.ok((await dl.text()).includes('[info]'));
  } finally { await s.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('SSE /admin/api/events：先收到 metrics 帧，再收到新的请求/日志事件', async () => {
  const s = await setup({ env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    const ac = new AbortController();
    const res = await fetch(s.proxy.base + '/admin/api/events', { headers: { Authorization: 'Bearer ' + TOKEN }, signal: ac.signal });
    assert.equal(res.status, 200);
    assert.ok((res.headers.get('content-type') || '').includes('text/event-stream'));
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let sawMetrics = false, sawRequest = false, sawLog = false;
    const t0 = Date.now();
    // 触发一个请求
    const trigger = async () => { await new Promise((r) => setTimeout(r, 150)); await s.proxy.post('/v1/chat/completions', { model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: false }, { Authorization: 'Bearer user_abcdef123' }); };
    trigger().catch(() => {});
    while (Date.now() - t0 < 4000 && !(sawMetrics && sawRequest && sawLog)) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      if (buf.includes('event: metrics')) sawMetrics = true;
      if (buf.includes('event: request')) sawRequest = true;
      if (buf.includes('event: log')) sawLog = true;
    }
    ac.abort();
    assert.ok(sawMetrics, '应收到 metrics 帧');
    assert.ok(sawRequest, '应收到 request 帧');
    assert.ok(sawLog, '应收到 log 帧');
    assert.ok(!buf.includes('user_abcdef123'), 'SSE request 帧是摘要，不含密钥明文');
  } finally { await s.close(); }
});

test('UI 静态托管：无 UI 时 / 回 OK；有 web/dist 时 / 返回外壳、/ui/* SPA 回退、越界 404', async () => {
  // 1) 无 UI（禁用嵌入 UI，模拟未构建前端）
  const s1 = await setup({ env: { CC_ADMIN_TOKEN: TOKEN, CCP_UI_DISABLE_EMBED: '1' } });
  try {
    const r = await s1.proxy.get('/');
    assert.equal(r.status, 200);
    assert.equal(await r.text(), 'OK');
    assert.equal((await s1.proxy.get('/ui/')).status, 404);
  } finally { await s1.close(); }
  // 2) 有 UI（CCP_UI_DIR 指向临时目录）
  const uiDir = mkdtempSync(join(tmpdir(), 'ccp-ui-'));
  mkdirSync(join(uiDir, 'static'), { recursive: true });
  writeFileSync(join(uiDir, 'index.html'), '<!doctype html><title>CCP UI</title><div id="root"></div>');
  writeFileSync(join(uiDir, 'static', 'app.abc12345.js'), 'console.log(1)');
  const s2 = await setup({ env: { CC_ADMIN_TOKEN: TOKEN, CCP_UI_DIR: uiDir, CCP_UI_DISABLE_EMBED: '1' } });
  try {
    const root = await s2.proxy.get('/');
    assert.equal(root.status, 200);
    assert.ok((await root.text()).includes('CCP UI'), '/ 返回 UI 外壳');
    const ui = await s2.proxy.get('/ui/overview');
    assert.equal(ui.status, 200);
    assert.ok((await ui.text()).includes('CCP UI'), '/ui/* 无扩展名回退 index.html（history 路由）');
    const asset = await s2.proxy.get('/ui/static/app.abc12345.js');
    assert.equal(asset.status, 200);
    assert.ok((asset.headers.get('content-type') || '').includes('javascript'));
    assert.ok((asset.headers.get('cache-control') || '').includes('immutable'));
    const missing = await s2.proxy.get('/ui/static/nope.js');
    assert.equal(missing.status, 404);
    assert.equal((await s2.proxy.get('/ui/../../etc/passwd')).status, 404);
    assert.equal((await s2.proxy.get('/health')).status, 200);
    assert.equal((await s2.proxy.get('/nope')).status, 404);
  } finally { await s2.close(); rmSync(uiDir, { recursive: true, force: true }); }
});

test('首次启动自动生成 adminToken 并写入 config.json（只生成一次）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ccp-tok-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ port: 3050 }));
  const s = await setup({ cwd: dir });
  try {
    const disk = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf-8'));
    assert.match(disk.adminToken, /^[a-f0-9]{32}$/);
    const r = await s.proxy.post('/admin/api/session', { token: disk.adminToken });
    assert.equal(r.status, 200, '用磁盘上生成的令牌可以登录');
    assert.equal(disk.port, 3050, '写回时保留原字段');
  } finally { await s.close(); rmSync(dir, { recursive: true, force: true }); }
});

// ── Command Code 账号绑定（控制台「账号」页：浏览器回调 + 手动粘贴 API 密钥） ──
// 账号绑定不参与控制台登录：除回调外都要求已登录控制台；回调不签发会话 Cookie。
// mock 上游的 /v1/whoami：带有效 user_ key 返回用户；其它 401。
async function startWhoamiUpstream() {
  const { startMockUpstream } = await import('./helpers.mjs');
  return startMockUpstream({
    onRequest: async (req, res) => {
      if (req.url === '/v1/whoami' || req.url.startsWith('/v1/whoami?')) {
        const auth = req.headers.authorization || '';
        if (auth === 'Bearer user_goodkey123456') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, user: { id: 'u_1', userName: 'alice', name: 'Alice', email: 'alice@example.com' } }));
        } else {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: { code: 'UNAUTHORIZED', status: 401 } }));
        }
        return true;
      }
      return false;
    },
  });
}

test('Command Code 账号绑定：浏览器回调流程（需登录控制台；start → callback → status；回调不签发会话）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ccp-account-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({}));
  const mock = await startWhoamiUpstream();
  const { startProxy } = await import('./helpers.mjs');
  const proxy = await startProxy({ upstreamPort: mock.port, cwd: dir, env: { CC_ADMIN_TOKEN: TOKEN, CC_STUDIO_BASE: 'https://studio.test' } });
  const auth = { Authorization: 'Bearer ' + TOKEN };
  try {
    // 未登录控制台时不能发起/查询账号绑定
    assert.equal((await fetch(proxy.base + '/admin/api/account/start', { method: 'POST', headers: { Origin: proxy.base } })).status, 401);
    assert.equal((await fetch(proxy.base + '/admin/api/account/status?state=x')).status, 401);
    assert.equal((await fetch(proxy.base + '/admin/api/account')).status, 401);
    // start：已登录可调用，返回 state 与官方登录地址
    const st = await fetch(proxy.base + '/admin/api/account/start', { method: 'POST', headers: { ...auth, Origin: proxy.base } });
    assert.equal(st.status, 200);
    const { state, authUrl, callbackPort, expiresInMs } = await st.json();
    assert.ok(state && state.length >= 20);
    assert.ok(authUrl.startsWith('https://studio.test/studio/auth/cli?'), '应使用 CC_STUDIO_BASE 构造登录地址');
    const u = new URL(authUrl);
    assert.equal(u.searchParams.get('state'), state);
    assert.equal(u.searchParams.get('mode'), null, '授权地址不再带 mode=redirect（参考实现不带）');
    assert.equal(u.searchParams.get('callback'), 'http://127.0.0.1:' + callbackPort + '/callback', '回调地址指向独立回环监听器');
    assert.notEqual(callbackPort, proxy.port, '回调监听端口独立于控制台端口');
    assert.equal(expiresInMs, 120000, '授权期限 120s');
    // 初始状态 pending
    const s0 = await (await fetch(proxy.base + '/admin/api/account/status?state=' + encodeURIComponent(state), { headers: auth })).json();
    assert.equal(s0.status, 'pending');
    // 未知 state 回调被拒（控制台兼容入口按 state 查找 attempt → 410）
    const bad = await proxy.get('/callback?state=wrong&apiKey=user_goodkey123456&userId=u_1&userName=alice&keyName=cli');
    assert.equal(bad.status, 410);
    // 正确回调：无需控制台认证（由 commandcode.ai 跳转），凭 state 校验
    const cb = await proxy.get('/callback?state=' + encodeURIComponent(state) + '&apiKey=user_goodkey123456&userId=u_1&userName=alice&keyName=cli');
    assert.equal(cb.status, 200);
    assert.match(cb.headers.get('content-type') || '', /text\/html/);
    const cbHtml = await cb.text();
    assert.ok(cbHtml.includes('账号已绑定'), '回调页面提示账号已绑定');
    assert.ok(!cbHtml.includes('user_goodkey123456'), '回调页面不回显完整密钥');
    assert.equal(cb.headers.get('set-cookie'), null, '账号绑定回调不应签发控制台会话 Cookie');
    // status 变为 ok，且带用户信息（不含密钥）
    const s1 = await (await fetch(proxy.base + '/admin/api/account/status?state=' + encodeURIComponent(state), { headers: auth })).json();
    assert.equal(s1.status, 'ok');
    assert.equal(s1.user.userName, 'alice');
    assert.equal(s1.user.userId, 'u_1');
    assert.equal(s1.user.keyMask, 'user_goo…56');
    assert.ok(!JSON.stringify(s1).includes('user_goodkey123456'), 'status 不回显密钥');
    // 写入 config.json 且热生效
    const disk = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf-8'));
    assert.equal(disk.apiKey, 'user_goodkey123456');
    // overview 反映账号状态
    const ov = await fetch(proxy.base + '/admin/api/overview', { headers: auth });
    assert.equal(ov.status, 200);
    const ovj = await ov.json();
    assert.equal(ovj.account.loggedIn, true);
    assert.equal(ovj.account.userName, 'alice');
    // 无密钥请求走 config.apiKey 回退：不再 401（mock 对 /v1/generate 返回默认 NDJSON）
    const chat = await proxy.post('/v1/chat/completions', { model: 'deepseek/deepseek-v4-flash', messages: [{ role: 'user', content: 'hi' }], stream: false });
    assert.equal(chat.status, 200, '保存的账号密钥应作为请求的兜底 API key');
    // GET /admin/api/account 与 DELETE 解绑
    const acc = await (await fetch(proxy.base + '/admin/api/account', { headers: auth })).json();
    assert.equal(acc.loggedIn, true);
    assert.equal(acc.keyName, 'cli');
    const unlink = await fetch(proxy.base + '/admin/api/account', { method: 'DELETE', headers: { ...auth, Origin: proxy.base } });
    assert.equal(unlink.status, 200);
    assert.equal(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf-8')).apiKey, '');
    const acc2 = await (await fetch(proxy.base + '/admin/api/account', { headers: auth })).json();
    assert.equal(acc2.loggedIn, false);
    // 解绑后无密钥请求恢复 401
    const chat2 = await proxy.post('/v1/chat/completions', { model: 'deepseek/deepseek-v4-flash', messages: [{ role: 'user', content: 'hi' }], stream: false });
    assert.equal(chat2.status, 401);
  } finally { await proxy.kill(); await mock.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('Command Code 账号绑定：手动粘贴 API 密钥（需登录控制台；whoami 校验、拒绝无效密钥、跨站拒绝）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ccp-account2-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({}));
  const mock = await startWhoamiUpstream();
  const { startProxy } = await import('./helpers.mjs');
  const proxy = await startProxy({ upstreamPort: mock.port, cwd: dir, env: { CC_ADMIN_TOKEN: TOKEN } });
  const auth = { Authorization: 'Bearer ' + TOKEN };
  try {
    const post = (body, headers = {}) => fetch(proxy.base + '/admin/api/account/token', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: proxy.base, ...headers }, body: JSON.stringify(body) });
    // 未登录控制台 → 401
    assert.equal((await post({ apiKey: 'user_goodkey123456' }, { Authorization: '' })).status, 401);
    // 跨站被拒
    const cross = await post({ apiKey: 'user_goodkey123456' }, { ...auth, Origin: 'https://evil.example' });
    assert.equal(cross.status, 403);
    // 格式错误
    const badfmt = await post({ apiKey: 'sk-not-a-user-key' }, auth);
    assert.equal(badfmt.status, 400);
    // 无效密钥（mock 401）
    const bad = await post({ apiKey: 'user_wrongkey000000' }, auth);
    assert.equal(bad.status, 401);
    assert.ok(!(await bad.text()).includes('user_wrongkey000000'));
    // 有效密钥
    const ok = await post({ apiKey: '  user_goodkey123456  ' }, auth);
    assert.equal(ok.status, 200);
    const okj = await ok.json();
    assert.equal(okj.ok, true);
    assert.equal(okj.user.userName, 'alice');
    assert.equal(ok.headers.get('set-cookie'), null, '绑定 API 密钥不应签发控制台会话 Cookie');
    assert.equal(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf-8')).apiKey, 'user_goodkey123456');
    // overview 反映账号状态
    const ov = await fetch(proxy.base + '/admin/api/overview', { headers: auth });
    assert.equal(ov.status, 200);
    assert.equal((await ov.json()).account.userName, 'alice');
  } finally { await proxy.kill(); await mock.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('Command Code 账号绑定：错误回调进入 error 状态；请求头密钥优先于 config.apiKey；未认证接口 401', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ccp-account3-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ apiKey: 'user_configkey99999' }));
  const s = await setup({ cwd: dir, env: { CC_ADMIN_TOKEN: TOKEN } });
  const auth = { Authorization: 'Bearer ' + TOKEN };
  try {
    // 无请求头时回退 config.apiKey
    const r = await s.proxy.post('/v1/chat/completions', { model: 'deepseek/deepseek-v4-flash', messages: [{ role: 'user', content: 'hi' }], stream: false });
    assert.equal(r.status, 200);
    const g = s.mock.lastGenerate();
    assert.equal(g.headers.authorization, 'Bearer user_configkey99999', '请求未带 key 时用 config.apiKey');
    // 请求头带 key 时优先用请求头的
    const r2 = await s.proxy.post('/v1/chat/completions', { model: 'deepseek/deepseek-v4-flash', messages: [{ role: 'user', content: 'hi' }], stream: false }, { Authorization: 'Bearer user_headerkey88888' });
    assert.equal(r2.status, 200);
    assert.equal(s.mock.lastGenerate().headers.authorization, 'Bearer user_headerkey88888', '请求头 key 优先于 config.apiKey');
    // 账号状态：来自 config，keyMask 脱敏
    const ov = await admin(s, '/admin/api/overview');
    assert.equal(ov.body.account.loggedIn, true);
    assert.equal(ov.body.account.keyMask, 'user_con…99');
    assert.ok(!JSON.stringify(ov.body).includes('user_configkey99999'), 'overview 不回显完整密钥');
    // 浏览器授权被拒（error=access_denied）→ status=error，不保存密钥
    const st = await (await fetch(s.proxy.base + '/admin/api/account/start', { method: 'POST', headers: { ...auth, Origin: s.proxy.base } })).json();
    const cb = await s.proxy.get('/admin/api/account/callback?state=' + encodeURIComponent(st.state) + '&error=access_denied&error_description=denied');
    assert.equal(cb.status, 200);
    const s1 = await (await fetch(s.proxy.base + '/admin/api/account/status?state=' + encodeURIComponent(st.state), { headers: auth })).json();
    assert.equal(s1.status, 'error');
    assert.ok(s1.error.length > 0);
    // 未知/过期 state
    const s2 = await (await fetch(s.proxy.base + '/admin/api/account/status?state=nope', { headers: auth })).json();
    assert.equal(s2.status, 'expired');
    // 回调缺 apiKey → 400；非决定性拒绝不消耗 attempt（参考实现：保持 waiting）
    const st2 = await (await fetch(s.proxy.base + '/admin/api/account/start', { method: 'POST', headers: { ...auth, Origin: s.proxy.base } })).json();
    const cb2 = await s.proxy.get('/callback?state=' + encodeURIComponent(st2.state) + '&userId=u&userName=alice&keyName=cli');
    assert.equal(cb2.status, 400);
    assert.equal((await (await fetch(s.proxy.base + '/admin/api/account/status?state=' + encodeURIComponent(st2.state), { headers: auth })).json()).status, 'pending');
    // 跨站 start 被拒
    const cross = await fetch(s.proxy.base + '/admin/api/account/start', { method: 'POST', headers: { ...auth, Origin: 'https://evil.example' } });
    assert.equal(cross.status, 403);
    // 非回环 Host（局域网 IP / 域名访问）时回调地址仍是独立回环监听器（与访问地址无关）
    const lan = await fetch(s.proxy.base + '/admin/api/account/start', { method: 'POST', headers: { ...auth, Host: '192.168.1.50:3050', 'X-Forwarded-Host': '192.168.1.50:3050', Origin: 'http://192.168.1.50:3050' } });
    assert.equal(lan.status, 200);
    const lanJ = await lan.json();
    assert.equal(new URL(lanJ.authUrl).searchParams.get('callback'), 'http://127.0.0.1:' + lanJ.callbackPort + '/callback', 'LAN/域名访问时回调地址也应是本机回环地址');
    assert.notEqual(lanJ.callbackPort, s.proxy.port);
    // Studio mode=redirect 的表单 POST 回调（官方 CLI 当前路径）：application/x-www-form-urlencoded
    const st3 = await (await fetch(s.proxy.base + '/admin/api/account/start', { method: 'POST', headers: { ...auth, Origin: s.proxy.base } })).json();
    const formBody = new URLSearchParams({ apiKey: 'user_formkey1234567', state: st3.state, userId: 'u_2', userName: 'bob', keyName: 'cli-form' }).toString();
    const cb3 = await fetch(s.proxy.base + '/callback', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'text/html' }, body: formBody });
    assert.equal(cb3.status, 200);
    assert.ok((await cb3.text()).includes('账号已绑定'), '表单导航回调直接返回 HTML 结果页');
    assert.equal(cb3.headers.get('set-cookie'), null, '表单回调同样不签发会话 Cookie');
    assert.equal((await (await fetch(s.proxy.base + '/admin/api/account/status?state=' + encodeURIComponent(st3.state), { headers: auth })).json()).status, 'ok');
    assert.equal(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf-8')).apiKey, 'user_formkey1234567');
    // 非 redirect 模式的 JSON POST 回调：返回 JSON
    const st4 = await (await fetch(s.proxy.base + '/admin/api/account/start', { method: 'POST', headers: { ...auth, Origin: s.proxy.base } })).json();
    const cb4 = await fetch(s.proxy.base + '/admin/api/account/callback', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ apiKey: 'user_jsonkey1234567', state: st4.state, userId: 'u_3', userName: 'carol', keyName: 'cli-json' }) });
    assert.equal(cb4.status, 200);
    assert.deepEqual(await cb4.json(), { success: true });
    // JSON（fetch）回调先应答再做 whoami 校验与落盘，结果通过 status 轮询感知
    let st4Status = 'pending';
    for (let i = 0; i < 80 && st4Status === 'pending'; i++) {
      await new Promise((r) => setTimeout(r, 30));
      st4Status = (await (await fetch(s.proxy.base + '/admin/api/account/status?state=' + encodeURIComponent(st4.state), { headers: auth })).json()).status;
    }
    assert.equal(st4Status, 'ok');
    // 回调只接受 GET/POST
    assert.equal((await fetch(s.proxy.base + '/callback', { method: 'PUT' })).status, 405);
    // 未认证调用账号绑定接口（回调除外）一律 401
    assert.equal((await fetch(s.proxy.base + '/admin/api/account')).status, 401);
    assert.equal((await fetch(s.proxy.base + '/admin/api/account/start', { method: 'POST', headers: { Origin: s.proxy.base } })).status, 401);
    assert.equal((await fetch(s.proxy.base + '/admin/api/account/status?state=nope')).status, 401);
    assert.equal((await fetch(s.proxy.base + '/admin/api/account/token', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: s.proxy.base }, body: JSON.stringify({ apiKey: 'user_goodkey123456' }) })).status, 401);
  } finally { await s.close(); rmSync(dir, { recursive: true, force: true }); }
});

// ── 在途请求可见性：请求进行中就能在 overview.inflight / 请求列表 / 详情 / SSE 中看到 ──
// 此前：inflight 只在配置了 CC_MAX_INFLIGHT 上限时才统计（默认恒为 0）；记录只在请求结束时才写入，
// 所以「有在途请求时」数据流与请求监测都不显示任何记录。

test('在途请求：请求进行中 overview.inflight=1、列表出现 pending 记录、详情返回 pending 快照；结束后同 ID 原地完结', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const s = await setup({
    env: { CC_ADMIN_TOKEN: TOKEN },
    onRequest: async (req, res) => {
      if (req.url !== '/v1/generate') return false;
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.write('{"type":"text-start"}\n');
      await gate;
      res.write('{"type":"text-delta","text":"hi"}\n');
      res.write('{"type":"finish","finishReason":"stop","totalUsage":{"inputTokens":9,"outputTokens":3}}\n');
      res.end();
      return true;
    },
  });
  try {
    const reqBody = { model: 'deepseek/deepseek-v4-flash', messages: [{ role: 'user', content: 'in flight' }], stream: true };
    const pending = s.proxy.post('/v1/chat/completions', reqBody, { Authorization: 'Bearer user_abcdef123' });
    // 等请求进入 handler 并完成请求体解析
    let list1 = null;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 50));
      list1 = (await admin(s, '/admin/api/requests')).body;
      if (list1.total === 1) break;
    }
    assert.equal(list1.total, 1, '请求在途时列表就应有 1 条记录');
    const p = list1.items[0];
    assert.equal(p.outcome, 'pending', '在途记录 outcome=pending');
    assert.equal(p.protocol, 'chat');
    assert.equal(p.model, 'deepseek/deepseek-v4-flash');
    assert.equal(p.stream, true);
    assert.ok(!p.apiKey && !p.requestBody, '列表摘要不含密钥与正文');
    // overview：inflight 始终统计（未配置上限时也是 1）；requests 计数含在途
    const ov1 = (await admin(s, '/admin/api/overview')).body;
    assert.equal(ov1.inflight, 1, '未配置 CC_MAX_INFLIGHT 时在途计数也要统计');
    assert.equal(ov1.requests, 1, 'overview.requests 含在途记录');
    // 详情：pending 快照（含请求体与密钥明文）
    const d1 = (await admin(s, '/admin/api/requests/' + p.id)).body;
    assert.equal(d1.outcome, 'pending');
    assert.equal(d1.apiKey, 'user_abcdef123');
    assert.equal(d1.requestBody, JSON.stringify(reqBody));
    // 列表过滤：outcome=pending 可筛出；outcome=ok 不含在途；outcome=error 不含在途
    assert.equal((await admin(s, '/admin/api/requests?outcome=pending')).body.total, 1);
    assert.equal((await admin(s, '/admin/api/requests?outcome=ok')).body.total, 0);
    assert.equal((await admin(s, '/admin/api/requests?outcome=error')).body.total, 0);
    // 时间范围筛选也包含在途（ts 为请求开始时间）
    assert.equal((await admin(s, `/admin/api/requests?from=${p.ts - 1000}`)).body.total, 1);

    // 让请求在途多停留一会儿，验证 latencyMs 从请求开始算起（而不是从完结时刻算起）
    await new Promise((res) => setTimeout(res, 150));
    release();
    const r = await pending;
    assert.equal(r.status, 200);
    await r.text();
    await new Promise((res) => setTimeout(res, 80));
    const list2 = (await admin(s, '/admin/api/requests')).body;
    assert.equal(list2.total, 1, '完结后不新增记录（同 ID 原地更新）');
    assert.equal(list2.items[0].id, p.id, '完结记录沿用 pending 的 ID');
    assert.equal(list2.items[0].outcome, 'ok');
    assert.equal(list2.items[0].inputTokens, 9);
    assert.ok(list2.items[0].latencyMs >= 100, '耗时从请求开始算起：' + list2.items[0].latencyMs);
    const ov2 = (await admin(s, '/admin/api/overview')).body;
    assert.equal(ov2.inflight, 0, '完结后在途归零');
    assert.equal(ov2.requests, 1);
    assert.equal(ov2.tokens.today.requests, 1, '在途期间不计入今日 token，完结时计一次');
    assert.equal(ov2.tokens.today.totalTokens, 12);
    // 详情：完整完结记录
    const d2 = (await admin(s, '/admin/api/requests/' + p.id)).body;
    assert.equal(d2.outcome, 'ok');
    assert.equal(d2.inputTokens, 9);
    assert.ok(d2.responseBody && d2.responseBody.includes('"content":"hi"'));
    assert.equal((await admin(s, '/admin/api/requests?outcome=pending')).body.total, 0);
  } finally { release(); await s.close(); }
});

test('在途请求：SSE 先推 pending 事件，结束时推同 ID 的完结事件（均为摘要，不含密钥/正文）', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const s = await setup({
    env: { CC_ADMIN_TOKEN: TOKEN },
    onRequest: async (req, res) => {
      if (req.url !== '/v1/generate') return false;
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.write('{"type":"text-start"}\n');
      await gate;
      res.write('{"type":"text-delta","text":"hi"}\n');
      res.write('{"type":"finish","finishReason":"stop","totalUsage":{"inputTokens":9,"outputTokens":3}}\n');
      res.end();
      return true;
    },
  });
  try {
    const ac = new AbortController();
    const res = await fetch(s.proxy.base + '/admin/api/events', { headers: { Authorization: 'Bearer ' + TOKEN }, signal: ac.signal });
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    const pump = (async () => { try { for (;;) { const { value, done } = await reader.read(); if (done) break; buf += dec.decode(value, { stream: true }); } } catch { /* aborted */ } })();
    await new Promise((r) => setTimeout(r, 150));
    const pending = s.proxy.post('/v1/chat/completions', { model: 'm', messages: [{ role: 'user', content: 'sse-pending-secret' }], stream: true }, { Authorization: 'Bearer user_abcdef123' });
    // 等 pending 事件到达
    for (let i = 0; i < 60 && !buf.includes('"outcome":"pending"'); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(buf.includes('"outcome":"pending"'), '应收到 pending 的 request 事件');
    assert.ok(!buf.includes('sse-pending-secret'), 'SSE 帧不含请求体');
    assert.ok(!buf.includes('user_abcdef123'), 'SSE 帧不含密钥明文');
    release();
    await (await pending).text();
    for (let i = 0; i < 60 && !buf.includes('"outcome":"ok"'); i++) await new Promise((r) => setTimeout(r, 50));
    ac.abort();
    await pump;
    const events = buf.split('\n\n').filter((b) => b.includes('event: request')).map((b) => JSON.parse(b.slice(b.indexOf('data: ') + 6)));
    assert.equal(events.length, 2, '同一请求两条事件：pending + ok');
    assert.equal(events[0].id, events[1].id, '两条事件同 ID');
    assert.equal(events[0].outcome, 'pending');
    assert.equal(events[1].outcome, 'ok');
    assert.ok(events.every((e) => !e.apiKey && !e.requestBody && !e.responseBody), '事件均为摘要');
  } finally { release(); await s.close(); }
});

test('在途请求：/v1/messages 与 /v1/responses 同样在途可见；maxInflight 上限仍生效', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const s = await setup({
    env: { CC_ADMIN_TOKEN: TOKEN },
    onRequest: async (req, res) => {
      if (req.url !== '/v1/generate') return false;
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.write('{"type":"text-start"}\n');
      await gate;
      res.write('{"type":"text-delta","text":"hi"}\n');
      res.write('{"type":"finish","finishReason":"stop","totalUsage":{"inputTokens":9,"outputTokens":3}}\n');
      res.end();
      return true;
    },
  });
  try {
    const m = s.proxy.post('/v1/messages', { model: 'claude-sonnet-4-6', max_tokens: 16, stream: true, messages: [{ role: 'user', content: 'hi' }] }, { 'x-api-key': 'user_abcdef123' });
    const rp = s.proxy.post('/v1/responses', { model: 'gpt-5.5', stream: true, input: 'hi' }, { Authorization: 'Bearer user_abcdef123' });
    let list = null;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 50));
      list = (await admin(s, '/admin/api/requests')).body;
      if (list.total === 2) break;
    }
    assert.equal(list.total, 2);
    const protos = list.items.map((x) => x.protocol).sort();
    assert.deepEqual(protos, ['messages', 'responses']);
    assert.ok(list.items.every((x) => x.outcome === 'pending'));
    const ov = (await admin(s, '/admin/api/overview')).body;
    assert.equal(ov.inflight, 2);
    release();
    await (await m).text();
    await (await rp).text();
    await new Promise((res) => setTimeout(res, 100));
    const after = (await admin(s, '/admin/api/requests')).body;
    assert.equal(after.total, 2);
    assert.ok(after.items.every((x) => x.outcome === 'ok'), '全部完结：' + JSON.stringify(after.items.map((x) => x.outcome)));
    assert.equal((await admin(s, '/admin/api/overview')).body.inflight, 0);
  } finally { release(); await s.close(); }
});

// ── 请求速率：近 1 分钟平均（req1m / 60），请求到达即计入，低频 / 在途不再显示 0 ──
test('请求速率：单次请求后 1 分钟窗口内 rps 保持非 0（不再 5 秒归零），spark 按到达秒计入且不重复', async () => {
  const s = await setup({ env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    const r = await s.proxy.post('/v1/chat/completions', { model: 'deepseek/deepseek-v4-flash', messages: [{ role: 'user', content: 'rate' }], stream: false }, { Authorization: 'Bearer user_abcdef123' });
    assert.equal(r.status, 200);
    await r.text();
    await new Promise((res) => setTimeout(res, 80));
    const ov = (await admin(s, '/admin/api/overview')).body;
    assert.equal(ov.req1m, 1, '近 1 分钟请求数为 1');
    assert.equal(ov.rps, 0.017, 'rps = req1m / 60（1/60 保留 3 位小数）');
    assert.ok(ov.rps > 0, '单次请求后 rps 不应为 0');
    assert.equal(ov.spark.chat.reduce((a, b) => a + b, 0), 1, 'spark 只在到达秒计 1 次（完结时不重复计）');
    assert.equal(ov.spark.responses.reduce((a, b) => a + b, 0), 0);
    assert.equal(ov.spark.messages.reduce((a, b) => a + b, 0), 0);
    // 5 秒后仍在 1 分钟窗口内：rps 保持非 0（旧实现 5 秒桶滑出后归零）
    await new Promise((res) => setTimeout(res, 5200));
    const ov2 = (await admin(s, '/admin/api/overview')).body;
    assert.equal(ov2.req1m, 1);
    assert.equal(ov2.rps, 0.017, '5 秒后 rps 仍按近 1 分钟平均计算');
  } finally { await s.close(); }
});

test('请求速率：在途（pending）请求到达即计入速率 / spark / req1m；错误在完结时记入 errorRate1m', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const s = await setup({
    env: { CC_ADMIN_TOKEN: TOKEN },
    onRequest: async (req, res) => {
      if (req.url !== '/v1/generate') return false;
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.write('{"type":"text-start"}\n');
      await gate;
      res.write('{"type":"text-delta","text":"hi"}\n');
      res.write('{"type":"finish","finishReason":"stop","totalUsage":{"inputTokens":9,"outputTokens":3}}\n');
      res.end();
      return true;
    },
  });
  try {
    const pending = s.proxy.post('/v1/chat/completions', { model: 'deepseek/deepseek-v4-flash', messages: [{ role: 'user', content: 'inflight-rate' }], stream: true }, { Authorization: 'Bearer user_abcdef123' });
    let ov1 = null;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 50));
      ov1 = (await admin(s, '/admin/api/overview')).body;
      if (ov1.req1m === 1) break;
    }
    assert.equal(ov1.inflight, 1);
    assert.equal(ov1.req1m, 1, '在途请求已计入近 1 分钟请求数');
    assert.equal(ov1.rps, 0.017, '在途请求已计入请求速率');
    assert.equal(ov1.spark.chat.reduce((a, b) => a + b, 0), 1, '在途请求到达秒 spark 已 +1');
    assert.equal(ov1.errorRate1m, 0, '在途不算错误');
    release();
    const r = await pending;
    assert.equal(r.status, 200);
    await r.text();
    await new Promise((res) => setTimeout(res, 100));
    const ov2 = (await admin(s, '/admin/api/overview')).body;
    assert.equal(ov2.inflight, 0);
    assert.equal(ov2.req1m, 1, '完结后不重复计入');
    assert.equal(ov2.spark.chat.reduce((a, b) => a + b, 0), 1, '完结后 spark 不重复');
    assert.equal(ov2.errorRate1m, 0);
  } finally { release(); await s.close(); }
});

test('请求速率：上游错误计入 errorRate1m，请求本身只计一次', async () => {
  const s = await setup({ env: { CC_ADMIN_TOKEN: TOKEN }, status: 500, errorBody: JSON.stringify({ error: { message: 'boom' } }) });
  try {
    const r = await s.proxy.post('/v1/chat/completions', { model: 'm', messages: [{ role: 'user', content: 'err' }], stream: false }, { Authorization: 'Bearer user_abcdef123' });
    assert.ok(r.status >= 500);
    await r.text();
    await new Promise((res) => setTimeout(res, 80));
    const ov = (await admin(s, '/admin/api/overview')).body;
    assert.equal(ov.req1m, 1, '错误请求只计 1 次');
    assert.equal(ov.errorRate1m, 1, '错误率 100%');
    assert.equal(ov.rps, 0.017);
    assert.equal(ov.spark.chat.reduce((a, b) => a + b, 0), 1, 'spark 不重复');
  } finally { await s.close(); }
});
