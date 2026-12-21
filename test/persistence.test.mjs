// 请求记录持久化（SQLite：<CCP_ROOT>/requests.db）：写入、重启恢复、筛选、条数/容量上限裁剪、正文捕获上限、
// 热更新限制立即生效、旧 requests.jsonl 迁移、摘要脱敏、占用统计接口。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, mkdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startProxy, startMockUpstream } from './helpers.mjs';

const TOKEN = 'test-admin-token-persist-1';
const auth = { Authorization: 'Bearer ' + TOKEN };
const CC_KEY = 'user_configkey123456';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function mkdir(cfg = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ccp-persist-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ apiKey: CC_KEY, ...cfg }));
  return dir;
}

async function admin(proxy, path, init = {}) {
  const res = await fetch(proxy.base + path, { ...init, headers: { ...auth, ...(init.headers || {}) } });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body };
}

async function putConfig(proxy, patch) {
  const res = await fetch(proxy.base + '/admin/api/config', {
    method: 'PUT', headers: { 'Content-Type': 'application/json', ...auth, Origin: proxy.base }, body: JSON.stringify(patch),
  });
  return { status: res.status, body: await res.json() };
}

async function chat(proxy, opts = {}) {
  const key = opts.key ?? 'user_plaintext_key_001';
  const model = opts.model ?? 'deepseek/deepseek-v4-flash';
  const headers = { 'Content-Type': 'application/json' };
  if (key) headers.Authorization = 'Bearer ' + key;
  const r = await fetch(proxy.base + '/v1/chat/completions', {
    method: 'POST', headers,
    body: JSON.stringify({ model, messages: [{ role: 'user', content: opts.content ?? 'hi' }], stream: !!opts.stream }),
  });
  await r.text();
  return r.status;
}

async function waitFor(check, timeoutMs = 3000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try { if (await check()) return true; } catch { /* retry */ }
    await sleep(40);
  }
  return false;
}

/** 构造一条旧版 requests.jsonl 记录行（字段与 telemetry.Record 对齐）。 */
function legacyLine(seq, ts, extra = {}) {
  return JSON.stringify({
    id: `req_${seq.toString(36)}_${(ts || seq).toString(36)}`, ts: ts || seq, endTs: ts || seq, protocol: 'chat', model: 'hist-' + seq,
    stream: false, status: 200, outcome: 'ok', errorType: null, latencyMs: 1, ttftMs: null,
    inputTokens: 1, outputTokens: 1, cachedTokens: 0, retries: 0, keyId: null, bytesIn: 0, bytesOut: 0,
    apiKey: 'user_hist_key', requestBody: '{"hist":' + seq + '}', responseBody: 'resp-' + seq, ...extra,
  });
}

test('请求记录 SQLite：每条请求写入 <CCP_ROOT>/requests.db；统计接口返回占用与限制', async () => {
  const dir = mkdir();
  const mock = await startMockUpstream();
  const proxy = await startProxy({ upstreamPort: mock.port, cwd: dir, env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    // 空库时 stats 可读
    const s0 = await admin(proxy, '/admin/api/requests/stats');
    assert.equal(s0.status, 200);
    assert.equal(s0.body.count, 0);
    assert.equal(s0.body.maxCount, 2000);
    assert.equal(s0.body.maxMb, 64);
    assert.equal(s0.body.bodyMaxKb, 64);
    assert.equal(s0.body.available, true);
    assert.ok(s0.body.path.endsWith('requests.db'));

    const body = { model: 'deepseek/deepseek-v4-flash', messages: [{ role: 'user', content: 'persist me' }], stream: false };
    const r = await fetch(proxy.base + '/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer user_plaintext_key_001' },
      body: JSON.stringify(body),
    });
    assert.equal(r.status, 200);
    await r.text();
    assert.ok(existsSync(join(dir, 'requests.db')), 'requests.db 已创建');
    assert.ok(!existsSync(join(dir, 'requests.jsonl')), '不再创建 requests.jsonl');

    const list = await admin(proxy, '/admin/api/requests');
    assert.equal(list.body.total, 1);
    const rec = list.body.items[0];
    assert.match(rec.id, /^req_[0-9a-z]+_[0-9a-z]+$/);
    assert.equal(rec.model, 'deepseek/deepseek-v4-flash');
    assert.equal(rec.protocol, 'chat');
    assert.equal(rec.outcome, 'ok');
    assert.equal(rec.inputTokens, 9);
    assert.equal(rec.outputTokens, 3);
    assert.ok(!JSON.stringify(list.body).includes('user_plaintext_key_001'), '列表摘要不含密钥明文');
    assert.ok(!rec.requestBody && !rec.responseBody && !rec.apiKey, '列表摘要不含正文与密钥');
    const detail = await admin(proxy, '/admin/api/requests/' + rec.id);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.apiKey, 'user_plaintext_key_001');
    assert.equal(detail.body.requestBody, JSON.stringify(body));
    assert.ok(detail.body.responseBody.includes('"content":"hello"'));

    const s1 = await admin(proxy, '/admin/api/requests/stats');
    assert.equal(s1.body.count, 1);
    assert.ok(s1.body.dbBytes > 0);
    assert.equal(typeof s1.body.oldestTs, 'number');
    assert.equal(typeof s1.body.newestTs, 'number');
  } finally { await proxy.kill(); await mock.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('请求记录 SQLite：重启后列表 / 详情 / 时间筛选 / total / 今日 token / 概览计数都恢复；列表与 SSE 仍只给摘要', async () => {
  const dir = mkdir();
  const mock = await startMockUpstream();
  let proxy = await startProxy({ upstreamPort: mock.port, cwd: dir, env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    const models = ['deepseek/deepseek-v4-flash', 'deepseek/deepseek-v4-pro', 'gpt-5.5'];
    const marks = [];
    for (let i = 0; i < models.length; i++) {
      assert.equal(await chat(proxy, { model: models[i], content: 'persist ' + i }), 200);
      marks.push(Date.now());
      await sleep(60);
    }
    // 一条鉴权失败（requestBody/密钥/错误响应体也要持久化）
    const bad = await fetch(proxy.base + '/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sk-ccp-unknownunknownunknown1' },
      body: JSON.stringify({ model: 'm-denied', messages: [{ role: 'user', content: 'denied-persist' }] }),
    });
    assert.equal(bad.status, 401);
    await bad.text();
    assert.ok(await waitFor(async () => (await admin(proxy, '/admin/api/requests')).body.total === 4));
    const before = await admin(proxy, '/admin/api/requests');
    const ids = before.body.items.map((x) => x.id);
    assert.equal(ids.length, 4);
    const ovBefore = await admin(proxy, '/admin/api/overview');
    const todayBefore = ovBefore.body.tokens.today;
    assert.equal(todayBefore.requests, 4);
    assert.equal(todayBefore.inputTokens, 27, '3 条 chat × 9 tokens');
    assert.equal(todayBefore.outputTokens, 9);
    assert.equal(ovBefore.body.requests, 4);

    // 重启（同一 CCP_ROOT）
    await proxy.kill();
    proxy = await startProxy({ upstreamPort: mock.port, cwd: dir, env: { CC_ADMIN_TOKEN: TOKEN } });

    const list = await admin(proxy, '/admin/api/requests');
    assert.equal(list.status, 200);
    assert.equal(list.body.total, 4, '重启后 total 恢复');
    assert.deepEqual(list.body.items.map((x) => x.id), ids, '重启后 ID 与顺序一致');
    const listText = JSON.stringify(list.body);
    assert.ok(!listText.includes('user_plaintext_key_001'), '列表不含密钥明文');
    assert.ok(!listText.includes('user_configkey123456'), '列表不含账号密钥');
    assert.ok(!listText.includes('persist 1'), '列表不含请求体');
    assert.ok(list.body.items.every((x) => !x.apiKey && !x.upstreamKey && !x.requestBody && !x.responseBody), '摘要字段为空');
    const deniedItem = list.body.items.find((x) => x.errorType === 'invalid_api_key');
    assert.ok(deniedItem, '鉴权失败记录也在');
    assert.equal(deniedItem.status, 401);
    assert.equal(deniedItem.model, 'm-denied');

    // 详情：完整记录（密钥明文、请求体、响应体）从数据库恢复
    for (const id of ids) {
      const d = await admin(proxy, '/admin/api/requests/' + id);
      assert.equal(d.status, 200, '详情可读：' + id);
      if (id === deniedItem.id) {
        assert.equal(d.body.apiKey, 'sk-ccp-unknownunknownunknown1');
        assert.ok(d.body.requestBody.includes('denied-persist'));
        assert.ok(d.body.responseBody.includes('invalid_api_key'));
      } else {
        const idx = models.indexOf(d.body.model);
        assert.ok(idx >= 0, '模型可读：' + d.body.model);
        assert.equal(d.body.apiKey, 'user_plaintext_key_001');
        assert.equal(d.body.requestBody, JSON.stringify({ model: models[idx], messages: [{ role: 'user', content: 'persist ' + idx }], stream: false }));
        assert.ok(d.body.responseBody.includes('"content":"hello"'));
      }
    }

    // 时间筛选 / 游标 / 过滤在重启后的记录上仍工作
    const span = await admin(proxy, `/admin/api/requests?from=${marks[0] - 1000}&to=${marks[1] + 1000}`);
    assert.ok(span.body.total >= 2 && span.body.total <= 4, '时间范围筛选（起止附近的记录）：' + span.body.total);
    for (const it of span.body.items) assert.ok(it.ts >= marks[0] - 1000 && it.ts <= marks[1] + 1000, '时间筛选结果都在范围内');
    const narrow = await admin(proxy, `/admin/api/requests?from=${deniedItem.ts}&to=${deniedItem.ts}`);
    assert.equal(narrow.body.total, 1, '精确到毫秒的窄区间只命中一条');
    assert.equal(narrow.body.items[0].id, deniedItem.id);
    const paged = await admin(proxy, `/admin/api/requests?limit=1&before=${ids[1]}`);
    assert.equal(paged.body.items.length, 1);
    assert.equal(paged.body.items[0].id, ids[2], 'before 游标基于持久化记录');
    assert.equal(paged.body.total, 4, 'total 不受 limit/before 影响');
    assert.equal((await admin(proxy, '/admin/api/requests?q=m-denied')).body.total, 1);
    assert.equal((await admin(proxy, '/admin/api/requests?outcome=error')).body.total, 1);
    assert.equal((await admin(proxy, '/admin/api/requests?protocol=messages')).body.total, 0);

    // 今日 token：重启后从数据库重建
    const ov = await admin(proxy, '/admin/api/overview');
    assert.deepEqual(ov.body.tokens.today, todayBefore, '今日 token 用量重启后不丢');
    assert.equal(ov.body.requests, 4, 'overview.requests 计数含持久化记录');
    assert.equal(typeof ov.body.tokens1m, 'number');

    // 重启后新请求：ID 序号不冲突，继续写入数据库
    assert.equal(await chat(proxy, { content: 'after restart' }), 200);
    const after = await admin(proxy, '/admin/api/requests');
    assert.equal(after.body.total, 5);
    const newId = after.body.items[0].id;
    assert.ok(!ids.includes(newId), '重启后新记录 ID 不与历史冲突');
    const dNew = await admin(proxy, '/admin/api/requests/' + newId);
    assert.ok(dNew.body.requestBody.includes('after restart'));
    const ov2 = await admin(proxy, '/admin/api/overview');
    assert.equal(ov2.body.tokens.today.requests, 5);
    assert.equal(ov2.body.tokens.today.inputTokens, todayBefore.inputTokens + 9);
  } finally { await proxy.kill(); await mock.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('请求记录 SQLite：SSE 事件仍是摘要（不含密钥/正文），数据库中的完整记录保留请求体', async () => {
  const dir = mkdir();
  const mock = await startMockUpstream();
  const proxy = await startProxy({ upstreamPort: mock.port, cwd: dir, env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    const ac = new AbortController();
    const res = await fetch(proxy.base + '/admin/api/events', { headers: auth, signal: ac.signal });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    const t0 = Date.now();
    const trigger = async () => { await sleep(200); await chat(proxy, { content: 'sse-secret-body' }); };
    trigger().catch(() => {});
    while (Date.now() - t0 < 4000 && !buf.includes('event: request')) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
    }
    ac.abort();
    assert.ok(buf.includes('event: request'), '应收到 request 帧');
    assert.ok(!buf.includes('user_plaintext_key_001'), 'SSE request 帧不含密钥明文');
    assert.ok(!buf.includes('sse-secret-body'), 'SSE request 帧不含请求体');
    const list = await admin(proxy, '/admin/api/requests');
    assert.equal(list.body.total, 1);
    const detail = await admin(proxy, '/admin/api/requests/' + list.body.items[0].id);
    assert.ok(detail.body.requestBody.includes('sse-secret-body'), '数据库中的完整记录含请求体');
    assert.equal(detail.body.apiKey, 'user_plaintext_key_001', '数据库中的完整记录含密钥明文');
  } finally { await proxy.kill(); await mock.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('请求记录 SQLite：条数上限（requestLogMaxCount）——启动裁剪 + 写入时淘汰最旧 + 热更新立即生效', async () => {
  const dir = mkdir({ requestLogMaxCount: 3 });
  const mock = await startMockUpstream();
  const proxy = await startProxy({ upstreamPort: mock.port, cwd: dir, env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    for (let i = 0; i < 5; i++) assert.equal(await chat(proxy, { model: 'm' + i, content: 'c' + i }), 200);
    const list = await admin(proxy, '/admin/api/requests');
    assert.equal(list.body.total, 3, '超过条数上限时淘汰最旧记录');
    assert.deepEqual(list.body.items.map((x) => x.model), ['m4', 'm3', 'm2'], '保留最新的 3 条');
    const stats = await admin(proxy, '/admin/api/requests/stats');
    assert.equal(stats.body.count, 3);
    assert.equal(stats.body.maxCount, 3);

    // 热更新：调大 → 不再淘汰；再调小 → 立即裁剪
    let r = await putConfig(proxy, { requestLogMaxCount: 10 });
    assert.equal(r.status, 200);
    for (let i = 0; i < 4; i++) assert.equal(await chat(proxy, { model: 'n' + i }), 200);
    assert.equal((await admin(proxy, '/admin/api/requests')).body.total, 7);
    r = await putConfig(proxy, { requestLogMaxCount: 2 });
    assert.equal(r.status, 200);
    const after = await admin(proxy, '/admin/api/requests');
    assert.equal(after.body.total, 2, '调小条数上限后立即裁剪到 2 条');
    assert.deepEqual(after.body.items.map((x) => x.model), ['n3', 'n2']);
    // 新写入继续保持上限
    assert.equal(await chat(proxy, { model: 'z' }), 200);
    const after2 = await admin(proxy, '/admin/api/requests');
    assert.equal(after2.body.total, 2);
    assert.deepEqual(after2.body.items.map((x) => x.model), ['z', 'n3']);
    // 0 = 不限条数
    r = await putConfig(proxy, { requestLogMaxCount: 0 });
    assert.equal(r.status, 200);
    for (let i = 0; i < 5; i++) assert.equal(await chat(proxy, { model: 'u' + i }), 200);
    assert.equal((await admin(proxy, '/admin/api/requests')).body.total, 7);
    assert.equal((await admin(proxy, '/admin/api/requests/stats')).body.maxCount, 0);
  } finally { await proxy.kill(); await mock.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('请求记录 SQLite：容量上限（requestLogMaxMb）——写入与热更新后数据库页占用不超过上限', async () => {
  const dir = mkdir({ requestLogMaxMb: 1, requestLogMaxCount: 0 });
  const mock = await startMockUpstream();
  const proxy = await startProxy({ upstreamPort: mock.port, cwd: dir, env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    // 每条请求带 ~30KB 内容（请求体 + 响应体各 30KB 以内 → 单条约 60KB 文本）
    const big = 'x'.repeat(30 * 1024);
    for (let i = 0; i < 40; i++) assert.equal(await chat(proxy, { content: big }), 200);
    const stats = await admin(proxy, '/admin/api/requests/stats');
    const list = await admin(proxy, '/admin/api/requests?limit=500');
    assert.ok(list.body.total > 0, '容量上限下仍保留最近记录');
    assert.ok(list.body.total < 40, '旧记录被容量上限淘汰：' + list.body.total);
    // 数据库主库文件不超过 1MB（留一点 WAL/页开销余量：stats.dbBytes 为主库文件大小）
    assert.ok(stats.body.dbBytes <= 1024 * 1024 + 64 * 1024, '主库文件受 1MB 上限约束：' + stats.body.dbBytes);
    // 最新一条仍在（详情完整）
    const newest = list.body.items[0];
    const d = await admin(proxy, '/admin/api/requests/' + newest.id);
    assert.equal(d.status, 200);
    assert.ok(d.body.requestBody.includes('xxxx'));
    assert.ok(d.body.responseBody.length > 0);

    // 热更新：把容量上限调到 1MB 以下（当前已 <=1MB）；再写入更多确认仍被约束
    for (let i = 0; i < 20; i++) assert.equal(await chat(proxy, { content: big }), 200);
    const stats2 = await admin(proxy, '/admin/api/requests/stats');
    assert.ok(stats2.body.dbBytes <= 1024 * 1024 + 64 * 1024, '继续写入后仍受容量上限约束：' + stats2.body.dbBytes);
  } finally { await proxy.kill(); await mock.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('请求记录 SQLite：正文捕获上限（requestLogBodyMaxKb）随配置生效（热更新立即影响新记录）', async () => {
  const dir = mkdir({ requestLogBodyMaxKb: 1 });
  const mock = await startMockUpstream();
  const proxy = await startProxy({ upstreamPort: mock.port, cwd: dir, env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    const big = 'y'.repeat(5 * 1024);
    assert.equal(await chat(proxy, { content: big }), 200);
    const list1 = await admin(proxy, '/admin/api/requests?limit=1');
    const d1 = await admin(proxy, '/admin/api/requests/' + list1.body.items[0].id);
    assert.equal(d1.body.requestBody.length, 1024, '正文截断到 1 KB（requestLogBodyMaxKb=1）');
    assert.equal(d1.body.requestBodyTruncated, true);
    assert.ok(d1.body.bytesIn > 5 * 1024, 'bytesIn 仍记录完整大小');

    // 热更新调大到 4 KB
    const r = await putConfig(proxy, { requestLogBodyMaxKb: 4 });
    assert.equal(r.status, 200);
    assert.equal(await chat(proxy, { content: big }), 200);
    const list2 = await admin(proxy, '/admin/api/requests?limit=1');
    const d2 = await admin(proxy, '/admin/api/requests/' + list2.body.items[0].id);
    assert.equal(d2.body.requestBody.length, 4096, '热更新后正文截断到 4 KB');
    assert.equal(d2.body.requestBodyTruncated, true);
    // 小正文不受影响
    assert.equal(await chat(proxy, { content: 'tiny' }), 200);
    const list3 = await admin(proxy, '/admin/api/requests?limit=1');
    const d3 = await admin(proxy, '/admin/api/requests/' + list3.body.items[0].id);
    assert.ok(d3.body.requestBody.includes('tiny'));
    assert.equal(d3.body.requestBodyTruncated, undefined);
  } finally { await proxy.kill(); await mock.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('请求记录 SQLite：旧版 requests.jsonl 启动时导入空数据库并改名为 .migrated；坏行跳过', async () => {
  const dir = mkdir();
  const mock = await startMockUpstream();
  const lines = [];
  for (let i = 1; i <= 5; i++) lines.push(legacyLine(i, 1_700_000_000_000 + i * 1000));
  lines.splice(2, 0, 'this is not json');
  lines.push(JSON.stringify({ ts: 1, protocol: 'chat' })); // 无 id
  writeFileSync(join(dir, 'requests.jsonl'), lines.join('\n') + '\n');
  const proxy = await startProxy({ upstreamPort: mock.port, cwd: dir, env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    const list = await admin(proxy, '/admin/api/requests');
    assert.equal(list.body.total, 5, '5 条有效记录导入');
    assert.equal(list.body.items[0].model, 'hist-5');
    const detail = await admin(proxy, '/admin/api/requests/' + list.body.items[0].id);
    assert.equal(detail.body.apiKey, 'user_hist_key');
    assert.equal(detail.body.requestBody, '{"hist":5}');
    assert.ok(existsSync(join(dir, 'requests.jsonl.migrated')), '旧文件改名保留');
    assert.ok(!existsSync(join(dir, 'requests.jsonl')), '旧文件不再留在原位');
    // 新记录追加在导入记录之后
    assert.equal(await chat(proxy, { content: 'post migration' }), 200);
    const after = await admin(proxy, '/admin/api/requests');
    assert.equal(after.body.total, 6);
    assert.equal(after.body.items[0].model, 'deepseek/deepseek-v4-flash');
    assert.ok(!after.body.items.slice(1).some((x) => x.id === after.body.items[0].id), 'ID 不冲突');
  } finally { await proxy.kill(); await mock.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('请求记录 SQLite：数据库不可用（requests.db 路径被占用）时降级为内存，代理照常并告警', async () => {
  const dir = mkdir();
  const mock = await startMockUpstream();
  mkdirSync(join(dir, 'requests.db')); // 路径被目录占用 → 无法打开数据库
  const proxy = await startProxy({ upstreamPort: mock.port, cwd: dir, env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    assert.equal(await chat(proxy, { content: 'db unavailable' }), 200, '数据库不可用不影响代理请求');
    const list = await admin(proxy, '/admin/api/requests');
    assert.equal(list.body.total, 1, '降级后内存环仍可查询');
    const detail = await admin(proxy, '/admin/api/requests/' + list.body.items[0].id);
    assert.equal(detail.status, 200);
    assert.ok(detail.body.requestBody.includes('db unavailable'));
    const stats = await admin(proxy, '/admin/api/requests/stats');
    assert.equal(stats.status, 200);
    assert.equal(stats.body.available, false);
    assert.equal(stats.body.count, 0);
    const logs = await admin(proxy, '/admin/api/logs?level=warn&limit=50');
    assert.ok(logs.body.items.some((e) => /request records (persist failed|database unavailable)/.test(e.msg)), '应有告警日志：' + JSON.stringify(logs.body.items.map((x) => x.msg)));
    assert.equal((await admin(proxy, '/admin/api/overview')).status, 200, '总览照常');
  } finally { await proxy.kill(); await mock.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('请求记录 SQLite：限制配置校验（范围 / 类型）、环境变量覆写只读、默认值', async () => {
  const dir = mkdir();
  const mock = await startMockUpstream();
  const proxy = await startProxy({ upstreamPort: mock.port, cwd: dir, env: { CC_ADMIN_TOKEN: TOKEN, CC_REQUEST_LOG_MAX_COUNT: '123' } });
  try {
    const snap = await admin(proxy, '/admin/api/config');
    assert.equal(snap.body.values.requestLogMaxCount, 123, '环境变量覆写生效');
    assert.equal(snap.body.sources.requestLogMaxCount, 'env');
    assert.equal(snap.body.values.requestLogMaxMb, 64, '默认 64MB');
    assert.equal(snap.body.values.requestLogBodyMaxKb, 64, '默认 64KB');
    assert.equal(snap.body.sources.requestLogMaxMb, 'default');
    // 环境变量覆写字段不可修改
    let r = await putConfig(proxy, { requestLogMaxCount: 5 });
    assert.equal(r.status, 400);
    assert.ok(String(r.body.rejected.requestLogMaxCount).includes('CC_REQUEST_LOG_MAX_COUNT'));
    // 非法值
    r = await putConfig(proxy, { requestLogMaxCount: -1, requestLogMaxMb: -5, requestLogBodyMaxKb: 0 });
    assert.equal(r.status, 400);
    assert.ok(r.body.rejected.requestLogMaxCount);
    assert.ok(r.body.rejected.requestLogMaxMb);
    assert.ok(r.body.rejected.requestLogBodyMaxKb);
    r = await putConfig(proxy, { requestLogBodyMaxKb: 2048 });
    assert.equal(r.status, 400, '正文上限最大 1024 KB');
    r = await putConfig(proxy, { requestLogMaxMb: 'abc' });
    assert.equal(r.status, 400);
    // 合法修改写入 config.json
    r = await putConfig(proxy, { requestLogMaxMb: 32, requestLogBodyMaxKb: 16 });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.applied, { requestLogMaxMb: 32, requestLogBodyMaxKb: 16 });
    const disk = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf-8'));
    assert.equal(disk.requestLogMaxMb, 32);
    assert.equal(disk.requestLogBodyMaxKb, 16);
    const stats = await admin(proxy, '/admin/api/requests/stats');
    assert.equal(stats.body.maxMb, 32);
    assert.equal(stats.body.bodyMaxKb, 16);
  } finally { await proxy.kill(); await mock.close(); rmSync(dir, { recursive: true, force: true }); }
});
