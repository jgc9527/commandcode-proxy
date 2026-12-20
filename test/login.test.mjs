// 浏览器授权登录：独立回环回调服务（对齐官方 CLI / dsh-commandcode-provider 的回调契约）。
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startProxy, allocPort } from './helpers.mjs';
import { startAccountUpstream, GOOD_KEY } from './account-mock.mjs';

const TOKEN = 'test-admin-token-login-0001';
const auth = { Authorization: 'Bearer ' + TOKEN };
const STUDIO_ORIGIN = 'https://commandcode.ai';

function loginEnv(extra = {}) {
  return { CC_ADMIN_TOKEN: TOKEN, CC_STUDIO_BASE: 'https://studio.test', CC_LOGIN_PORT_START: '0', CC_LOGIN_TIMEOUT_MS: '8000', ...extra };
}

function mkdir() {
  const dir = mkdtempSync(join(tmpdir(), 'ccp-login-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({}));
  return dir;
}

async function start(proxy, headers = {}) {
  const res = await fetch(proxy.base + '/admin/api/account/start', { method: 'POST', headers: { ...auth, Origin: proxy.base, ...headers } });
  return { status: res.status, body: await res.json() };
}

async function status(proxy, state) {
  const res = await fetch(proxy.base + '/admin/api/account/status?state=' + encodeURIComponent(state), { headers: auth });
  return res.json();
}

async function waitStatus(proxy, state, pred, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await status(proxy, state);
    if (pred(last)) return last;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('status 未在预期时间内满足条件，最后状态：' + JSON.stringify(last));
}

function creds(state, over = {}) {
  return { apiKey: GOOD_KEY, state, userId: 'u_1', userName: 'alice', keyName: 'cli-json', ...over };
}

test('独立回环回调：授权地址 / OPTIONS(CORS+PNA) / JSON POST 完成绑定', async () => {
  const dir = mkdir();
  const mock = await startAccountUpstream();
  const proxy = await startProxy({ upstreamPort: mock.port, cwd: dir, env: loginEnv() });
  try {
    const st = await start(proxy);
    assert.equal(st.status, 200);
    const { state, authUrl, expiresInMs, callbackPort, scope } = st.body;
    assert.ok(state && state.length >= 20, 'state 长度至少 20');
    assert.equal(expiresInMs, 8000);
    assert.equal(scope, 'loopback');
    assert.ok(authUrl.startsWith('https://studio.test/studio/auth/cli?'), '应使用 CC_STUDIO_BASE 构造授权地址');
    const u = new URL(authUrl);
    assert.equal(u.searchParams.get('state'), state);
    assert.equal(u.searchParams.get('mode'), null, '不再带 mode=redirect（与参考实现一致）');
    assert.equal(u.searchParams.get('callback'), 'http://127.0.0.1:' + callbackPort + '/callback');
    assert.notEqual(callbackPort, proxy.port, '回调监听端口必须是独立的回环端口，而不是控制台端口');
    assert.ok(callbackPort >= 1 && callbackPort <= 65535);
    const cbBase = 'http://127.0.0.1:' + callbackPort;

    // 初始 pending
    const s0 = await status(proxy, state);
    assert.equal(s0.status, 'pending');

    // OPTIONS 预检：allowlist origin 回显 + 私有网络头
    const opt = await fetch(cbBase + '/callback', {
      method: 'OPTIONS',
      headers: { Origin: STUDIO_ORIGIN, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type', 'Access-Control-Request-Private-Network': 'true' },
    });
    assert.equal(opt.status, 204);
    assert.equal(opt.headers.get('access-control-allow-origin'), STUDIO_ORIGIN);
    assert.equal(opt.headers.get('access-control-allow-private-network'), 'true');
    assert.match(opt.headers.get('access-control-allow-methods') || '', /POST/);
    assert.match(opt.headers.get('access-control-allow-headers') || '', /Content-Type/i);
    // staging / localhost:3000 也在白名单
    for (const origin of ['https://staging.commandcode.ai', 'http://localhost:3000']) {
      const o = await fetch(cbBase + '/callback', { method: 'OPTIONS', headers: { Origin: origin } });
      assert.equal(o.status, 204);
      assert.equal(o.headers.get('access-control-allow-origin'), origin);
    }
    // 非白名单 origin：不回显 ACAO；没请求 PNA 时不发 PNA 头
    const evil = await fetch(cbBase + '/callback', { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } });
    assert.equal(evil.status, 204);
    assert.equal(evil.headers.get('access-control-allow-origin'), null);
    assert.equal(evil.headers.get('access-control-allow-private-network'), null);

    const postJson = (body, headers = {}) => fetch(cbBase + '/callback', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: STUDIO_ORIGIN, ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body),
    });

    // 路径 / 方法 / Content-Type 校验
    assert.equal((await fetch(cbBase + '/other', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 404);
    const put = await fetch(cbBase + '/callback', { method: 'PUT' });
    assert.equal(put.status, 405);
    assert.equal((await put.json()).success, false);
    assert.equal((await fetch(cbBase + '/callback', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'hi' })).status, 415);

    // 非法 JSON / state 不符 / 字段缺失：都不消耗 attempt
    assert.equal((await postJson('{not json')).status, 400);
    const wrong = await postJson(creds('wrong-state'));
    assert.equal(wrong.status, 403);
    assert.deepEqual(await wrong.json(), { success: false, error: 'Invalid state token' });
    const missing = creds(state);
    delete missing.keyName;
    const miss = await postJson(missing);
    assert.equal(miss.status, 400);
    assert.equal((await miss.json()).error, 'Missing required fields');
    const emptyKey = await postJson(creds(state, { apiKey: '' }));
    assert.equal(emptyKey.status, 400);
    assert.equal((await status(proxy, state)).status, 'pending', '被拒的回调不应结束 attempt');

    // 正常 JSON 回调
    const ok = await postJson(creds(state));
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { success: true });
    assert.equal(ok.headers.get('access-control-allow-origin'), STUDIO_ORIGIN);
    assert.equal(ok.headers.get('set-cookie'), null, '回调不签发控制台会话 Cookie');
    const s1 = await waitStatus(proxy, state, (s) => s.status === 'ok');
    assert.equal(s1.user.userName, 'alice');
    assert.equal(s1.user.userId, 'u_1');
    assert.equal(s1.user.keyName, 'cli-json');
    assert.equal(s1.user.keyMask, 'user_goo…56');
    assert.ok(!JSON.stringify(s1).includes(GOOD_KEY), 'status 不回显完整密钥');
    assert.equal(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf-8')).apiKey, GOOD_KEY, '密钥写入 config.json');
    // overview 反映账号状态
    const ov = await (await fetch(proxy.base + '/admin/api/overview', { headers: auth })).json();
    assert.equal(ov.account.loggedIn, true);
    assert.equal(ov.account.userName, 'alice');
  } finally { await proxy.kill(); await mock.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('表单导航 / GET 旧式重定向 / 控制台兼容入口：HTML 结果页、单次消费 410、拒绝与取消', async () => {
  const dir = mkdir();
  const mock = await startAccountUpstream();
  const proxy = await startProxy({ upstreamPort: mock.port, cwd: dir, env: loginEnv() });
  try {
    // 1) 表单 POST（mode=redirect 的浏览器导航）→ 直接返回 HTML 结果页
    let st = (await start(proxy)).body;
    let cbBase = 'http://127.0.0.1:' + st.callbackPort;
    const form = new URLSearchParams({ apiKey: GOOD_KEY, state: st.state, userId: 'u_2', userName: 'bob', keyName: 'cli-form' });
    const r1 = await fetch(cbBase + '/callback', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'text/html', Origin: STUDIO_ORIGIN }, body: form.toString(),
    });
    assert.equal(r1.status, 200);
    assert.match(r1.headers.get('content-type') || '', /text\/html/);
    const html = await r1.text();
    assert.ok(html.includes('账号已绑定'), '表单回调返回成功页');
    assert.ok(!html.includes(GOOD_KEY), '结果页不回显完整密钥');
    assert.equal(r1.headers.get('set-cookie'), null);
    let s = await waitStatus(proxy, st.state, (x) => x.status === 'ok');
    assert.equal(s.user.userName, 'bob');
    assert.equal(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf-8')).apiKey, GOOD_KEY);

    // 成功页 /callback/complete（控制台兼容入口常驻，可直接访问）
    const done = await fetch(proxy.base + '/callback/complete?state=' + encodeURIComponent(st.state));
    assert.equal(done.status, 200);
    const doneHtml = await done.text();
    assert.ok(doneHtml.includes('账号已绑定'));
    assert.ok(doneHtml.includes('ccp-account-login'), '成功页保留 postMessage 通知');

    // 2) GET 旧式重定向（控制台 /callback 兼容入口）+ 单次消费 410
    st = (await start(proxy)).body;
    const legacyUrl = proxy.base + '/callback?state=' + encodeURIComponent(st.state) + '&apiKey=' + GOOD_KEY + '&userId=u_3&userName=carol&keyName=cli-get';
    const r2 = await fetch(legacyUrl);
    assert.equal(r2.status, 200);
    assert.ok((await r2.text()).includes('账号已绑定'));
    s = await waitStatus(proxy, st.state, (x) => x.status === 'ok');
    assert.equal(s.user.userName, 'carol');
    assert.equal(s.user.keyName, 'cli-get');
    // 同一 state 已被消费 → 410（控制台监听器不会关闭，可稳定断言）
    const again = await fetch(proxy.base + '/callback', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(creds(st.state, { apiKey: 'user_otherkey1234567' })),
    });
    assert.equal(again.status, 410);
    assert.deepEqual(await again.json(), { success: false, error: 'Login attempt expired' });
    assert.equal(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf-8')).apiKey, GOOD_KEY, '重复回调不得覆盖已保存的密钥');

    // 3) 控制台 /admin/api/account/callback JSON 路径同样可用
    st = (await start(proxy)).body;
    const r3 = await fetch(proxy.base + '/admin/api/account/callback', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: STUDIO_ORIGIN }, body: JSON.stringify(creds(st.state, { userId: 'u_4', userName: 'dave', keyName: 'cli-console' })),
    });
    assert.equal(r3.status, 200);
    assert.deepEqual(await r3.json(), { success: true });
    s = await waitStatus(proxy, st.state, (x) => x.status === 'ok');
    assert.equal(s.user.userName, 'dave');

    // 4) 授权被拒（denial）：state 双分支校验；有效 state 进入 denied；错误 state 不影响 attempt
    st = (await start(proxy)).body;
    cbBase = 'http://127.0.0.1:' + st.callbackPort;
    const deniedWrong = await fetch(cbBase + '/callback', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: 'access_denied', state: 'nope' }) });
    assert.equal(deniedWrong.status, 403);
    assert.equal((await status(proxy, st.state)).status, 'pending');
    const denied = await fetch(cbBase + '/callback', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: 'access_denied', error_description: 'user denied', state: st.state }) });
    assert.equal(denied.status, 200);
    assert.deepEqual(await denied.json(), { success: true });
    s = await waitStatus(proxy, st.state, (x) => x.status === 'error');
    assert.equal(s.errCode, 'denied');
    assert.equal(s.error, '授权被拒绝，请重试或粘贴密钥。');
    assert.equal(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf-8')).apiKey, GOOD_KEY, '拒绝授权不得改动已有密钥');

    // 5) 取消：POST /admin/api/account/cancel → cancelled
    st = (await start(proxy)).body;
    const cancel = await fetch(proxy.base + '/admin/api/account/cancel', { method: 'POST', headers: { 'Content-Type': 'application/json', ...auth, Origin: proxy.base }, body: JSON.stringify({ state: st.state }) });
    assert.equal(cancel.status, 200);
    s = await status(proxy, st.state);
    assert.equal(s.status, 'error');
    assert.equal(s.errCode, 'cancelled');
    assert.equal(s.error, '登录已取消。');

    // 6) 新 start 自动取消旧 attempt
    const first = (await start(proxy)).body;
    const second = (await start(proxy)).body;
    assert.notEqual(first.state, second.state);
    const old = await status(proxy, first.state);
    assert.equal(old.status, 'error');
    assert.equal(old.errCode, 'cancelled');
    assert.equal((await status(proxy, second.state)).status, 'pending');
    // 旧 state 的回调被拒（410/403 均可接受：旧 attempt 已不在等待）——控制台入口稳定可断言
    const oldCb = await fetch(proxy.base + '/callback', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(creds(first.state)) });
    assert.ok([403, 410].includes(oldCb.status));

    // 7) whoami 拒绝回调密钥 → invalid-key，不写盘
    st = (await start(proxy)).body;
    cbBase = 'http://127.0.0.1:' + st.callbackPort;
    const badKey = await fetch(cbBase + '/callback', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(creds(st.state, { apiKey: 'user_wrongkey000000' })) });
    assert.equal(badKey.status, 200, '回调先应答，校验结果通过 status 暴露');
    s = await waitStatus(proxy, st.state, (x) => x.status === 'error');
    assert.equal(s.errCode, 'invalid-key');
    assert.equal(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf-8')).apiKey, GOOD_KEY, '未通过校验的密钥不得写入');

    // 8) 控制台 /callback 只接受 GET/POST
    assert.equal((await fetch(proxy.base + '/callback', { method: 'PUT' })).status, 405);
    // 未知 state
    const unknown = await status(proxy, 'does-not-exist');
    assert.equal(unknown.status, 'expired');
  } finally { await proxy.kill(); await mock.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('登录超时进入 expired；超时后的回调被拒；控制台兼容 scope 回调地址退回控制台端口', async () => {
  const dir = mkdir();
  const mock = await startAccountUpstream();
  const proxy = await startProxy({ upstreamPort: mock.port, cwd: dir, env: loginEnv({ CC_LOGIN_TIMEOUT_MS: '350' }) });
  try {
    const st = (await start(proxy)).body;
    const s = await waitStatus(proxy, st.state, (x) => x.status === 'expired', 3000);
    assert.equal(s.errCode, 'timeout');
    const cb = await fetch('http://127.0.0.1:' + st.callbackPort + '/callback', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(creds(st.state)) }).catch(() => null);
    if (cb) assert.ok([410, 403].includes(cb.status), '超时后回调不应再被接受');
    assert.equal(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf-8')).apiKey, undefined);
  } finally { await proxy.kill(); await mock.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('CC_LOGIN_CALLBACK_SCOPE=console：回调地址退回控制台端口；端口占用时 start 返回 503', async () => {
  const dir = mkdir();
  const mock = await startAccountUpstream();
  const proxy = await startProxy({ upstreamPort: mock.port, cwd: dir, env: loginEnv({ CC_LOGIN_CALLBACK_SCOPE: 'console' }) });
  try {
    const st = (await start(proxy)).body;
    assert.equal(st.scope, 'console');
    assert.equal(new URL(st.authUrl).searchParams.get('callback'), 'http://127.0.0.1:' + proxy.port + '/callback');
    // 控制台端口上的表单回调依然走完整流程
    const form = new URLSearchParams({ apiKey: GOOD_KEY, state: st.state, userId: 'u_9', userName: 'erin', keyName: 'cli-console-scope' });
    const r = await fetch(proxy.base + '/callback', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'text/html' }, body: form.toString() });
    assert.equal(r.status, 200);
    assert.ok((await r.text()).includes('账号已绑定'));
    const s = await waitStatus(proxy, st.state, (x) => x.status === 'ok');
    assert.equal(s.user.userName, 'erin');
  } finally { await proxy.kill(); await mock.close(); rmSync(dir, { recursive: true, force: true }); }

  // 端口占用：把唯一候选端口占住，start 应返回 503 与中文错误
  const dir2 = mkdir();
  const busyPort = await allocPort();
  const blocker = net.createServer();
  await new Promise((resolve, reject) => { blocker.once('error', reject); blocker.listen(busyPort, '127.0.0.1', resolve); });
  const mock2 = await startAccountUpstream();
  const proxy2 = await startProxy({ upstreamPort: mock2.port, cwd: dir2, env: loginEnv({ CC_LOGIN_PORT_START: String(busyPort), CC_LOGIN_PORT_ATTEMPTS: '1' }) });
  try {
    const res = await start(proxy2);
    assert.equal(res.status, 503);
    assert.match(res.body.error, /无法绑定本地登录回调端口/);
  } finally { await proxy2.kill(); await mock2.close(); blocker.close(); rmSync(dir2, { recursive: true, force: true }); }
});
