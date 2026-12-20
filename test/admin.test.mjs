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

test('遥测：请求环记录元数据（模型/耗时/tokens/outcome）、筛选、单条详情', async () => {
  const s = await setup({ env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    const r = await s.proxy.post('/v1/chat/completions', { model: 'deepseek/deepseek-v4-flash', messages: [{ role: 'user', content: 'hi' }], stream: false }, { Authorization: 'Bearer user_abcdef123' });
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
    assert.ok(!JSON.stringify(it).includes('user_abcdef123'), '遥测里绝不出现密钥明文');
    const detail = await admin(s, '/admin/api/requests/' + it.id);
    assert.equal(detail.status, 200);
    assert.equal((await admin(s, '/admin/api/requests?protocol=messages')).body.items.length, 0);
    assert.equal((await admin(s, '/admin/api/requests?outcome=error')).body.items.length, 0);
    assert.equal((await admin(s, '/admin/api/requests?q=deepseek')).body.items.length, 1);
    assert.equal((await admin(s, '/admin/api/requests/nope')).status, 404);
    const ov = await admin(s, '/admin/api/overview');
    assert.ok(ov.body.retry && typeof ov.body.retry.rewinds === 'number');
    assert.equal(typeof ov.body.rps, 'number');
    assert.ok(Array.isArray(ov.body.spark.chat) && ov.body.spark.chat.length === 60);
  } finally { await s.close(); }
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
