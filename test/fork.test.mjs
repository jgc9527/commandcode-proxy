// fork 专属行为的回归护栏。这些改动不在上游，若被上游同步覆盖会静默丢失。
// 每条都对应一个明确的行为契约，不是实现细节。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { setup, startProxy, startMockUpstream, allocPort } from './helpers.mjs';

const AUTH = { Authorization: 'Bearer user_test' };
const UUID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const CHAT = { model: 'm', stream: true, messages: [{ role: 'user', content: 'hi' }] };

// ── 逆向对齐：上游 User-Agent 与 threadId ──────────────────
// CLI 侧 vy = "cli"（源码常量），threadId 与 x-session-id 同值
// （toWireThreadId 对合法 UUID 直接透传）。
test('fork: 上游请求 User-Agent 为 cli（对齐官方 CLI 常量）', async () => {
  const s = await setup();
  try {
    const r = await s.proxy.post('/v1/chat/completions', CHAT, { ...AUTH, 'x-session-id': UUID });
    await r.text();
    const g = s.mock.lastGenerate();
    assert.equal(g.headers['user-agent'], 'cli',
      '官方 CLI 发送 User-Agent: cli；发送 Node 默认 UA 是明显破绽');
  } finally { await s.close(); }
});

test('fork: 预请求（fingerprint/lifecycle）同样带 User-Agent: cli', async () => {
  const s = await setup();
  try {
    const r = await s.proxy.post('/v1/chat/completions', CHAT, { ...AUTH, 'x-session-id': UUID });
    await r.text();
    for (const path of ['/v1/fingerprint/record', '/v1/lifecycle-events']) {
      const req = s.mock.seen.find(x => x.url === path);
      assert.ok(req, path + ' 应被发出');
      assert.equal(req.headers['user-agent'], 'cli', path + ' 的 UA 也必须是 cli');
    }
  } finally { await s.close(); }
});

test('fork: threadId 与 x-session-id 同值', async () => {
  const s = await setup();
  try {
    const r = await s.proxy.post('/v1/chat/completions', CHAT, { ...AUTH, 'x-session-id': UUID });
    await r.text();
    const g = s.mock.lastGenerate();
    assert.equal(g.headers['x-session-id'], UUID, 'session 头应透传');
    assert.equal(g.body.threadId, UUID,
      'sessionId 为合法 UUID 时，threadId 必须与之同值（CLI 的 toWireThreadId 行为）');
  } finally { await s.close(); }
});

test('fork: session 头非 UUID 时归一化为 UUID 并下发 threadId', async () => {
  const s = await setup();
  try {
    const r = await s.proxy.post('/v1/chat/completions', CHAT,
      { ...AUTH, 'x-session-id': 'not-a-uuid-but-long-enough' });
    await r.text();
    const g = s.mock.lastGenerate();
    assert.match(g.headers['x-session-id'], /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      '官方 CLI 只发会话 UUID；非 UUID 的会话键归一化为稳定 UUID');
    assert.equal(g.body.threadId, g.headers['x-session-id'],
      'threadId 与 x-session-id 同值（缺 threadId 实测 gpt-6-luna 前两轮 miss）');
  } finally { await s.close(); }
});

test('fork: CC_SESSION_UUID_NORMALIZE=false 时 session 头原样透传并省略 threadId', async () => {
  const s = await setup({ env: { CC_SESSION_UUID_NORMALIZE: 'false' } });
  try {
    const r = await s.proxy.post('/v1/chat/completions', CHAT,
      { ...AUTH, 'x-session-id': 'not-a-uuid-but-long-enough' });
    await r.text();
    const g = s.mock.lastGenerate();
    assert.equal(g.headers['x-session-id'], 'not-a-uuid-but-long-enough',
      'session 头应原样透传（不限于 UUID）');
    assert.equal(g.body.threadId, undefined,
      '非 UUID 时 threadId 必须省略 —— 填非法值会让上游的 UUID 校验失败');
  } finally { await s.close(); }
});

test('fork: 无 session 头时回落 per-key session，threadId 仍与之同值', async () => {
  const s = await setup();
  try {
    const r = await s.proxy.post('/v1/chat/completions', CHAT, AUTH);   // 不带 session 头
    await r.text();
    const g = s.mock.lastGenerate();
    const sid = g.headers['x-session-id'];
    assert.ok(sid, '应回落到 per-key session');
    assert.equal(g.body.threadId, sid, '回落路径下两者同样必须同值');
  } finally { await s.close(); }
});

test('fork: PR #29 兜底 session_id 由请求内容前缀派生（多轮一致，新会话独立）', async () => {
  const s = await setup();
  try {
    // 会话 A 第 1 轮
    const r1 = await s.proxy.post('/v1/chat/completions', {
      model: 'm', stream: true,
      messages: [{ role: 'user', content: 'hello' }],
    }, AUTH);
    await r1.text();
    const sidA1 = s.mock.lastGenerate().headers['x-session-id'];
    assert.match(sidA1, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

    // 会话 A 第 2 轮（前缀一致，后续追加 assistant 与新提问）
    const r2 = await s.proxy.post('/v1/chat/completions', {
      model: 'm', stream: true,
      messages: [
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: 'hi there' },
        { role: 'user', content: 'how are you?' },
      ],
    }, AUTH);
    await r2.text();
    const sidA2 = s.mock.lastGenerate().headers['x-session-id'];
    assert.equal(sidA2, sidA1, '同一多轮对话即便无 session 头也必须派生出相同的 session_id 保证缓存');

    // 会话 B（首条提问不同）
    const r3 = await s.proxy.post('/v1/chat/completions', {
      model: 'm', stream: true,
      messages: [{ role: 'user', content: 'different topic' }],
    }, AUTH);
    await r3.text();
    const sidB = s.mock.lastGenerate().headers['x-session-id'];
    assert.notEqual(sidB, sidA1, '不同对话必须派生出不同的 session_id 避免缓存踩踏');
  } finally { await s.close(); }
});

test('fork: 派生 session_id 包含 system 段（不同 system 不得撞同一 session）', async () => {
  const s = await setup();
  try {
    const r1 = await s.proxy.post('/v1/messages', {
      model: 'm', max_tokens: 100, stream: true,
      system: 'system A',
      messages: [{ role: 'user', content: 'same first' }],
    }, { 'x-api-key': 'user_test' });
    await r1.text();
    const sidA = s.mock.lastGenerate().headers['x-session-id'];

    const r2 = await s.proxy.post('/v1/messages', {
      model: 'm', max_tokens: 100, stream: true,
      system: 'system B completely different',
      messages: [{ role: 'user', content: 'same first' }],
    }, { 'x-api-key': 'user_test' });
    await r2.text();
    const sidB = s.mock.lastGenerate().headers['x-session-id'];

    assert.notEqual(sidB, sidA,
      'system 不同的会话必须派生不同 session（此前 system 因类型断言失败被漏出哈希，导致会话/缓存踩踏）');
  } finally { await s.close(); }
});

test('fork: 非 UUID prompt_cache_key 的 wire 原始字节跨请求稳定', async () => {
  const s = await setup();
  try {
    const body = { model: 'm', stream: true, prompt_cache_key: 'cache-key-12345', messages: [{ role: 'user', content: 'hi' }] };
    const r1 = await s.proxy.post('/v1/chat/completions', body, AUTH);
    await r1.text();
    const raw1 = s.mock.lastGenerate().raw;
    const r2 = await s.proxy.post('/v1/chat/completions', body, AUTH);
    await r2.text();
    const raw2 = s.mock.lastGenerate().raw;
    assert.equal(raw1, raw2,
      '非 UUID session 也按固定 CLI 键序序列化，不能依赖 Go map 随机键序，否则前缀缓存键不稳定');
  } finally { await s.close(); }
});

test('fork: chat 无显式会话键时按稳定锚点派生，动态后续 system 不换 session', async () => {
  const s = await setup();
  try {
    const post = async (messages) => {
      const r = await s.proxy.post('/v1/chat/completions', { model: 'm', stream: true, messages }, AUTH);
      await r.text();
      return s.mock.lastGenerate();
    };
    const first = await post([
      { role: 'system', content: 'fixed base' },
      { role: 'user', content: 'hello' },
    ]);
    const extended = await post([
      { role: 'system', content: 'fixed base' },
      { role: 'user', content: 'hello' },
      { role: 'system', content: 'dynamic context A' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'continue' },
    ]);
    const otherDynamic = await post([
      { role: 'system', content: 'fixed base' },
      { role: 'user', content: 'hello' },
      { role: 'system', content: 'dynamic context B is different' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'continue' },
    ]);
    assert.match(first.headers['x-session-id'], /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    assert.equal(extended.headers['x-session-id'], first.headers['x-session-id'],
      '追加对话和动态 system 后，回退 session 必须保持不变（首条 system 的 CLI 分隔换行也应归一化）');
    assert.equal(extended.body.threadId, first.body.threadId, 'threadId 与 x-session-id 必须同步保持稳定');
    assert.equal(otherDynamic.headers['x-session-id'], first.headers['x-session-id'],
      '后续动态 system 内容变化不得改变稳定锚点派生的 session');
    const otherTopic = await post([
      { role: 'system', content: 'fixed base' },
      { role: 'user', content: 'different topic' },
    ]);
    assert.notEqual(otherTopic.headers['x-session-id'], first.headers['x-session-id'],
      '首条 user 不同仍是不同会话，避免无关请求共享 session');
    const otherSystem = await post([
      { role: 'system', content: 'different base' },
      { role: 'user', content: 'hello' },
    ]);
    assert.notEqual(otherSystem.headers['x-session-id'], first.headers['x-session-id'],
      '首条 system 不同仍是不同会话');
  } finally { await s.close(); }
});

test('fork: chatStableSessionFallback=false 可回滚旧的整段内容哈希回退', async () => {
  // 同时关掉动态 system 迁移：迁移会先把动态段移出 system，回退派生就看不到它了。
  // 两个开关都关 = 完整的 v2.6.1 行为。
  const s = await setup({ env: { CC_CHAT_STABLE_SESSION_FALLBACK: 'false', CC_DYNAMIC_SYSTEM_RELOCATE: 'false' } });
  try {
    const post = async (messages) => {
      const r = await s.proxy.post('/v1/chat/completions', { model: 'm', stream: true, messages }, AUTH);
      await r.text();
      return s.mock.lastGenerate();
    };
    const a = await post([{ role: 'system', content: 'fixed base' }, { role: 'user', content: 'hello' }]);
    const b = await post([{ role: 'system', content: 'fixed base' }, { role: 'user', content: 'hello' },
      { role: 'system', content: 'dynamic context' }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'continue' }]);
    assert.notEqual(b.headers['x-session-id'], a.headers['x-session-id'],
      '关闭开关时应保持 v2.6.1 的旧派生行为，便于线上灰度回滚');
  } finally { await s.close(); }
});

test('fork: 默认开启动态 system 迁移后，追加动态 system 段不再轮换回退 session', async () => {
  const s = await setup();
  try {
    const post = async (messages) => {
      const r = await s.proxy.post('/v1/chat/completions', { model: 'm', stream: true, messages }, AUTH);
      await r.text();
      return s.mock.lastGenerate();
    };
    const a = await post([{ role: 'system', content: 'fixed base' }, { role: 'user', content: 'hello' }]);
    const b = await post([{ role: 'system', content: 'fixed base' }, { role: 'user', content: 'hello' },
      { role: 'system', content: 'dynamic context' }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'continue' }]);
    assert.equal(b.headers['x-session-id'], a.headers['x-session-id'],
      '动态段被迁出 system 后，回退派生只看到稳定前缀，session 不再逐轮轮换');
    assert.equal(b.body.threadId, a.body.threadId, 'threadId 与 x-session-id 同步保持稳定');
  } finally { await s.close(); }
});

// ── issue #18：上游 HTTP(S) 代理（零依赖 CONNECT 隧道）──
// Bun 的 node:http 基于 fetch 实现：CONNECT 方法发起即报 "fetch() URL is invalid"，
// 且 http.request 的 createConnection 会被忽略（自建连接直连），隧道无法落地。
// 所以两个「必须走隧道」的用例只在 Node 跑；「不走代理」的负向断言两个运行器都成立。
const IS_BUN = !!process.versions.bun;
const notOnBun = IS_BUN ? test.skip : test;

/** 录制型 CONNECT 代理：记录每次 CONNECT 的 target，并做裸字节转发。 */
async function startRecordingProxy() {
  const port = await allocPort();
  const connects = [];
  const server = http.createServer((req, res) => { res.writeHead(405); res.end(); });
  server.on('connect', (req, clientSocket, head) => {
    connects.push(req.url);
    const [h, p] = req.url.split(':');
    const up = net.connect(Number(p || 443), h, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) up.write(head);
      up.pipe(clientSocket); clientSocket.pipe(up);
    });
    up.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => up.destroy());
  });
  await new Promise(r => server.listen(port, '127.0.0.1', r));
  return { port, connects, close: () => new Promise(r => server.close(r)) };
}

notOnBun('#18: 配置 CC_UPSTREAM_PROXY 后上游请求经 CONNECT 隧道', async () => {
  const rec = await startRecordingProxy();
  const mock = await startMockUpstream();
  const proxy = await startProxy({ upstreamPort: mock.port,
    env: { CC_UPSTREAM_PROXY: 'http://127.0.0.1:' + rec.port } });
  try {
    const r = await proxy.post('/v1/chat/completions', CHAT, AUTH);
    await r.text();
    assert.ok(rec.connects.length >= 1, '应建立 CONNECT 隧道，实际 ' + JSON.stringify(rec.connects));
    // generate + fingerprint + lifecycle 三条都要走代理
    assert.equal(mock.generateCount(), 1, 'generate 应经隧道到达上游');
    assert.equal(mock.lastGenerate().headers['user-agent'], 'cli', '经代理时 UA 仍为 cli');
  } finally {
    await proxy.kill(); await mock.close(); await rec.close();
  }
});

notOnBun('#18: 预请求也走代理（避免同一账号从两个 IP 注册）', async () => {
  const rec = await startRecordingProxy();
  const mock = await startMockUpstream();
  const proxy = await startProxy({ upstreamPort: mock.port,
    env: { CC_UPSTREAM_PROXY: 'http://127.0.0.1:' + rec.port } });
  try {
    const r = await proxy.post('/v1/chat/completions', CHAT, AUTH);
    await r.text();
    // 三条预请求 + generate 共 3 次 CONNECT（generate/fingerprint/lifecycle）
    assert.ok(rec.connects.length >= 3,
      'fingerprint 与 lifecycle 也必须走代理，否则账号会从两个 IP 注册。实际 CONNECT 数: ' + rec.connects.length);
  } finally {
    await proxy.kill(); await mock.close(); await rec.close();
  }
});

test('#18: 未配置代理时不建立任何 CONNECT', async () => {
  const rec = await startRecordingProxy();
  const mock = await startMockUpstream();
  const proxy = await startProxy({ upstreamPort: mock.port });   // 不设 CC_UPSTREAM_PROXY
  try {
    const r = await proxy.post('/v1/chat/completions', CHAT, AUTH);
    await r.text();
    assert.equal(rec.connects.length, 0, '默认应直连，不经任何代理');
  } finally {
    await proxy.kill(); await mock.close(); await rec.close();
  }
});

test('#18: 探活端点不经过上游代理', async () => {
  const rec = await startRecordingProxy();
  const mock = await startMockUpstream();
  const proxy = await startProxy({ upstreamPort: mock.port,
    env: { CC_UPSTREAM_PROXY: 'http://127.0.0.1:' + rec.port } });
  try {
    const before = rec.connects.length;
    const r = await proxy.get('/health');
    assert.equal(r.status, 200);
    assert.equal(rec.connects.length, before, '/health 是本地端点，不应触发上游 CONNECT');
  } finally {
    await proxy.kill(); await mock.close(); await rec.close();
  }
});

// ── 设备指纹派生 ─────────────────────────────────────────
test('fork: 同一 API key 在同一盐下得到稳定 thumbmark（重启后不变）', async () => {
  const mock = await startMockUpstream();
  const env = { CC_FINGERPRINT_SALT: 'ci-salt' };
  const p1 = await startProxy({ upstreamPort: mock.port, env });
  let first;
  try {
    const r = await p1.post('/v1/chat/completions', CHAT, AUTH);
    await r.text();
    first = JSON.parse(mock.seen.find(x => x.url === '/v1/fingerprint/record').raw);
  } finally { await p1.kill(); }

  const p2 = await startProxy({ upstreamPort: mock.port, env });
  try {
    const r = await p2.post('/v1/chat/completions', CHAT, AUTH);
    await r.text();
    const fps = mock.seen.filter(x => x.url === '/v1/fingerprint/record');
    const second = JSON.parse(fps[fps.length - 1].raw);
    assert.equal(second.thumbmark, first.thumbmark,
      'derived 模式下同一 key 重启后必须得到同一设备（否则每次重启都像换了台机器）');
  } finally { await p2.kill(); await mock.close(); }
});

test('fork: 不同 API key 得到不同 thumbmark', async () => {
  const mock = await startMockUpstream();
  const proxy = await startProxy({ upstreamPort: mock.port, env: { CC_FINGERPRINT_SALT: 'ci-salt' } });
  try {
    for (const k of ['user_a', 'user_b', 'user_c']) {
      const r = await proxy.post('/v1/chat/completions', CHAT, { Authorization: 'Bearer ' + k });
      await r.text();
    }
    const tms = mock.seen.filter(x => x.url === '/v1/fingerprint/record')
      .map(x => JSON.parse(x.raw).thumbmark);
    assert.equal(tms.length, 3, '三个 key 应各上报一次');
    assert.equal(new Set(tms).size, 3, '不同 key 必须映射到不同设备指纹（不能退化成哈希桶）');
  } finally { await proxy.kill(); await mock.close(); }
});

test('fork: 不同盐得到不同部署指纹', async () => {
  const mock = await startMockUpstream();
  const grab = async (salt) => {
    const p = await startProxy({ upstreamPort: mock.port, env: { CC_FINGERPRINT_SALT: salt } });
    try {
      const r = await p.post('/v1/chat/completions', CHAT, AUTH);
      await r.text();
      const fps = mock.seen.filter(x => x.url === '/v1/fingerprint/record');
      return JSON.parse(fps[fps.length - 1].raw).thumbmark;
    } finally { await p.kill(); }
  };
  try {
    const a = await grab('salt-one');
    const b = await grab('salt-two');
    assert.notEqual(a, b, '不同部署（不同盐）不应共享设备指纹');
  } finally { await mock.close(); }
});

test('fork: 伪造信号值的形状与真实机器一致（MachineGuid/MAC/主机名）', async () => {
  const mock = await startMockUpstream();
  const proxy = await startProxy({ upstreamPort: mock.port, env: { CC_FINGERPRINT_SALT: 'ci-salt' } });
  try {
    // 原始信号值不上网，只能从派生源反推：这里直接校验上网的哈希之间有正确的数量关系。
    // 真正要锁的是「形状」这一层 —— 出网载荷里没有明文，所以断言落在组件集合上。
    const r = await proxy.post('/v1/chat/completions', CHAT, AUTH);
    await r.text();
    const fp = JSON.parse(mock.seen.find(x => x.url === '/v1/fingerprint/record').raw);
    const c = fp.components;
    assert.match(fp.thumbmark, /^[0-9a-f]{64}$/, 'thumbmark 必须是 64 位 hex（sha256）');
    assert.match(c.machineIdHash, /^[0-9a-f]{64}$/, 'machineIdHash 必须是 sha256');
    assert.ok(Array.isArray(c.macHashes) && c.macHashes.length >= 2 && c.macHashes.length <= 5,
      'macHashes 数量应落在 FINGERPRINT_MAC_COUNT_RANGE 内');
    assert.equal(new Set(c.macHashes).size, c.macHashes.length, 'MAC 必须已去重');
    assert.match(c.hostnameHash, /^[0-9a-f]{64}$/);
    assert.match(c.gitEmailHash, /^[0-9a-f]{64}$/);
    assert.equal(c.collectorVersion, 1);
    assert.equal(c.runtime, 'cli', 'CLI 的 runtime 恒为 cli');
  } finally { await proxy.kill(); await mock.close(); }
});
