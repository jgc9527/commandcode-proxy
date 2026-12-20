// 代理访问密钥（sk-ccp-…）：创建/撤销/轮换、配额、RPM、模型白名单、IP 记录与持久化。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startProxy, startMockUpstream } from './helpers.mjs';

const TOKEN = 'test-admin-token-access-1';
const auth = { Authorization: 'Bearer ' + TOKEN };
const CC_KEY = 'user_configkey123456';

function mkdir(cfg = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ccp-ak-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ apiKey: CC_KEY, ...cfg }));
  return dir;
}

function pad2(n) { return String(n).padStart(2, '0'); }
function todayWindow() { const d = new Date(); return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }

async function adminFetch(proxy, path, init = {}) {
  return fetch(proxy.base + path, { ...init, headers: { ...auth, ...(init.headers || {}) } });
}
async function createKey(proxy, body) {
  return fetch(proxy.base + '/admin/api/access-keys', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...auth, Origin: proxy.base }, body: JSON.stringify(body),
  });
}
async function listKeys(proxy) {
  return (await adminFetch(proxy, '/admin/api/access-keys')).json();
}
async function putConfig(proxy, patch) {
  return fetch(proxy.base + '/admin/api/config', {
    method: 'PUT', headers: { 'Content-Type': 'application/json', ...auth, Origin: proxy.base }, body: JSON.stringify(patch),
  });
}
async function chat(proxy, key, model = 'deepseek/deepseek-v4-flash', extraHeaders = {}) {
  const headers = { 'Content-Type': 'application/json', ...extraHeaders };
  if (key) headers.Authorization = 'Bearer ' + key;
  return fetch(proxy.base + '/v1/chat/completions', {
    method: 'POST', headers, body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }], stream: false }),
  });
}

test('访问密钥：创建 / 列表 / 校验（完整密钥只返回一次，不暴露哈希）', async () => {
  const dir = mkdir();
  const mock = await startMockUpstream();
  const proxy = await startProxy({ upstreamPort: mock.port, cwd: dir, env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    assert.equal((await fetch(proxy.base + '/admin/api/access-keys')).status, 401, '管理接口需控制台登录');
    const cross = await fetch(proxy.base + '/admin/api/access-keys', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOKEN, Origin: 'https://evil.example' }, body: '{}' });
    assert.equal(cross.status, 403, '跨站写请求被拒');

    const res = await createKey(proxy, { name: 'laptop', models: ['deepseek/*', 'gpt-5.5'], limits: { period: 'daily', maxRequests: 100, maxTokens: 5000, rpm: 10 } });
    assert.equal(res.status, 200);
    const j = await res.json();
    assert.match(j.key, /^sk-ccp-[A-Za-z0-9_-]{20,}$/);
    assert.equal(j.item.name, 'laptop');
    assert.match(j.item.mask, /^sk-ccp-.+….+$/);
    assert.equal(j.item.mask.includes(j.key), false);
    assert.deepEqual(j.item.models, ['deepseek/*', 'gpt-5.5']);
    assert.deepEqual(j.item.limits, { period: 'daily', maxRequests: 100, maxTokens: 5000, rpm: 10 });
    assert.equal(j.item.usage.requests, 0);
    assert.equal(j.item.usage.window, todayWindow(), '每日配额窗口 = 本地日期');
    assert.equal(j.item.revokedAt, undefined);

    const listRes = await adminFetch(proxy, '/admin/api/access-keys');
    const listText = await listRes.text();
    assert.ok(!listText.includes(j.key), '列表不回显完整密钥');
    assert.ok(!listText.includes('"hash"'), '列表不暴露哈希');
    const lp = JSON.parse(listText);
    assert.equal(lp.items.length, 1);
    assert.equal(lp.count, 1);
    assert.equal(lp.active, 1);
    assert.equal(lp.requireAccessKey, false);

    // 默认限制：累计、全部模型、不限
    const j2 = await (await createKey(proxy, { name: 'ci' })).json();
    assert.deepEqual(j2.item.limits, { period: 'total', maxRequests: 0, maxTokens: 0, rpm: 0 });
    assert.equal(j2.item.models, undefined);

    // 非法输入
    assert.equal((await createKey(proxy, { name: 'x', models: 'nope' })).status, 400);
    assert.equal((await createKey(proxy, { name: 'x', limits: { period: 'weekly' } })).status, 400);
    assert.equal((await createKey(proxy, { name: 'x', limits: { maxRequests: -1 } })).status, 400);
    assert.equal((await createKey(proxy, { name: 'x', limits: { rpm: -2 } })).status, 400);

    // 详情 / 更新 / 404
    const id = j.item.id;
    assert.equal((await adminFetch(proxy, '/admin/api/access-keys/' + id)).status, 200);
    const upd = await adminFetch(proxy, '/admin/api/access-keys/' + id, {
      method: 'PUT', headers: { 'Content-Type': 'application/json', Origin: proxy.base },
      body: JSON.stringify({ name: 'laptop-2', models: [], limits: { period: 'monthly', maxRequests: 0, maxTokens: 0, rpm: 0 } }),
    });
    assert.equal(upd.status, 200);
    const updJ = await upd.json();
    assert.equal(updJ.item.name, 'laptop-2');
    assert.deepEqual(updJ.item.models || [], [], '清空后 models 为空（omitempty 会省略）');
    assert.equal(updJ.item.limits.period, 'monthly');
    assert.equal((await adminFetch(proxy, '/admin/api/access-keys/ak_00000000')).status, 404);
  } finally { await proxy.kill(); await mock.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('访问密钥：鉴权、上游账号密钥、撤销、user_ 透传与强制访问密钥', async () => {
  const dir = mkdir();
  const mock = await startMockUpstream();
  const proxy = await startProxy({ upstreamPort: mock.port, cwd: dir, env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    const created = await (await createKey(proxy, { name: 'auth' })).json();
    const key = created.key;

    let r = await chat(proxy, key);
    assert.equal(r.status, 200);
    assert.equal(mock.lastGenerate().headers.authorization, 'Bearer ' + CC_KEY, 'access key 使用账号绑定的上游密钥');
    // x-api-key 也可以
    r = await chat(proxy, null, 'deepseek/deepseek-v4-flash', { 'x-api-key': key });
    assert.equal(r.status, 200);

    // 未知 / 已撤销
    r = await chat(proxy, 'sk-ccp-unknownunknownunknown1');
    assert.equal(r.status, 401);
    let j = await r.json();
    assert.equal(j.error.code, 'invalid_api_key');
    assert.equal(j.error.type, 'authentication_error');

    await adminFetch(proxy, '/admin/api/access-keys/' + created.item.id + '/revoke', { method: 'POST', headers: { Origin: proxy.base } });
    r = await chat(proxy, key);
    assert.equal(r.status, 401);
    assert.equal((await r.json()).error.code, 'key_revoked');

    // user_ 透传（默认不强制）
    r = await chat(proxy, 'user_headerkey88888');
    assert.equal(r.status, 200);
    assert.equal(mock.lastGenerate().headers.authorization, 'Bearer user_headerkey88888');
    // 无密钥 → config.apiKey 兜底
    r = await chat(proxy, null);
    assert.equal(r.status, 200);
    assert.equal(mock.lastGenerate().headers.authorization, 'Bearer ' + CC_KEY);

    // Anthropic 形状错误
    r = await fetch(proxy.base + '/v1/messages', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sk-ccp-nope' },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(r.status, 401);
    j = await r.json();
    assert.equal(j.type, 'error');
    assert.equal(j.error.type, 'authentication_error');

    // 强制访问密钥
    const newKey = (await (await createKey(proxy, { name: 'enforced' })).json()).key;
    const put = await putConfig(proxy, { requireAccessKey: true });
    assert.equal(put.status, 200);
    assert.equal((await put.json()).applied.requireAccessKey, true);
    r = await chat(proxy, null);
    assert.equal(r.status, 401);
    assert.equal((await r.json()).error.code, 'access_key_required');
    r = await chat(proxy, 'user_headerkey88888');
    assert.equal(r.status, 401);
    assert.equal((await r.json()).error.code, 'access_key_required');
    r = await chat(proxy, newKey);
    assert.equal(r.status, 200);
    // /v1/models 同样受强制约束
    assert.equal((await fetch(proxy.base + '/v1/models')).status, 401);
    assert.equal((await fetch(proxy.base + '/v1/models', { headers: { Authorization: 'Bearer ' + newKey } })).status, 200);
  } finally { await proxy.kill(); await mock.close(); rmSync(dir, { recursive: true, force: true }); }

  // 未绑定 Command Code 账号：访问密钥无法代表上游 → 503
  const dir2 = mkdir({ apiKey: '' });
  const mock2 = await startMockUpstream();
  const proxy2 = await startProxy({ upstreamPort: mock2.port, cwd: dir2, env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    const key = (await (await createKey(proxy2, { name: 'no-account' })).json()).key;
    const r = await chat(proxy2, key);
    assert.equal(r.status, 503);
    assert.equal((await r.json()).error.code, 'no_account');
  } finally { await proxy2.kill(); await mock2.close(); rmSync(dir2, { recursive: true, force: true }); }
});

test('访问密钥：请求数 / token 配额、RPM、模型白名单（OpenAI / Anthropic / Responses 三种错误形状）', async () => {
  const dir = mkdir();
  const mock = await startMockUpstream();
  const proxy = await startProxy({ upstreamPort: mock.port, cwd: dir, env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    // 请求数配额
    const k1 = (await (await createKey(proxy, { name: 'req-limit', limits: { period: 'total', maxRequests: 2 } })).json()).key;
    assert.equal((await chat(proxy, k1)).status, 200);
    assert.equal((await chat(proxy, k1)).status, 200);
    let r = await chat(proxy, k1);
    assert.equal(r.status, 429);
    assert.equal((await r.json()).error.code, 'quota_exceeded');
    assert.ok(r.headers.get('retry-after'), '带 Retry-After');
    let lp = await listKeys(proxy);
    let item = lp.items.find((x) => x.name === 'req-limit');
    assert.equal(item.usage.requests, 2);
    // 重置用量后恢复
    await adminFetch(proxy, '/admin/api/access-keys/' + item.id + '/reset-usage', { method: 'POST', headers: { Origin: proxy.base } });
    assert.equal((await chat(proxy, k1)).status, 200);

    // token 配额（mock 每次请求 9 入 + 3 出 = 12）
    const k2 = (await (await createKey(proxy, { name: 'token-limit', limits: { maxTokens: 20 } })).json()).key;
    assert.equal((await chat(proxy, k2)).status, 200);
    assert.equal((await chat(proxy, k2)).status, 200);
    r = await chat(proxy, k2);
    assert.equal(r.status, 429);
    const tokErr = await r.json();
    assert.equal(tokErr.error.code, 'quota_exceeded');
    assert.match(tokErr.error.message, /token/i);
    lp = await listKeys(proxy);
    item = lp.items.find((x) => x.name === 'token-limit');
    assert.ok(item.tokens >= 24, 'token 用量已累计：' + item.tokens);

    // 模型白名单
    const k3 = (await (await createKey(proxy, { name: 'models', models: ['deepseek/*'] })).json()).key;
    assert.equal((await chat(proxy, k3, 'deepseek/deepseek-v4-pro')).status, 200);
    r = await chat(proxy, k3, 'gpt-5.5');
    assert.equal(r.status, 403);
    const deny = await r.json();
    assert.equal(deny.error.code, 'model_not_allowed');
    assert.equal(deny.error.type, 'permission_error');

    r = await fetch(proxy.base + '/v1/messages', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + k3 },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(r.status, 403);
    const am = await r.json();
    assert.equal(am.type, 'error');
    assert.equal(am.error.type, 'permission_error');

    r = await fetch(proxy.base + '/v1/responses', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + k3 },
      body: JSON.stringify({ model: 'gpt-5.5', input: 'hi', stream: false }),
    });
    assert.equal(r.status, 403);
    assert.equal((await r.json()).error.code, 'model_not_allowed');

    // /v1/models 只保留白名单模型
    const listed = await (await fetch(proxy.base + '/v1/models', { headers: { Authorization: 'Bearer ' + k3 } })).json();
    assert.equal(listed.data.length, 2, '内置目录里的 deepseek/* 模型：' + listed.data.map((m) => m.id).join(','));
    assert.ok(listed.data.every((m) => m.id.startsWith('deepseek/')));
    // 不限制的密钥看到完整目录
    const k4 = (await (await createKey(proxy, { name: 'all-models' })).json()).key;
    const full = await (await fetch(proxy.base + '/v1/models', { headers: { Authorization: 'Bearer ' + k4 } })).json();
    assert.equal(full.data.length, 26);

    // RPM
    const k5 = (await (await createKey(proxy, { name: 'rpm', limits: { rpm: 2 } })).json()).key;
    assert.equal((await chat(proxy, k5)).status, 200);
    assert.equal((await chat(proxy, k5)).status, 200);
    r = await chat(proxy, k5);
    assert.equal(r.status, 429);
    assert.equal((await r.json()).error.code, 'rpm_exceeded');
  } finally { await proxy.kill(); await mock.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('访问密钥：使用 IP 记录（X-Forwarded-For / 直连）', async () => {
  const dir = mkdir();
  const mock = await startMockUpstream();
  const proxy = await startProxy({ upstreamPort: mock.port, cwd: dir, env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    const created = await (await createKey(proxy, { name: 'ip-test' })).json();
    const key = created.key;
    const id = created.item.id;

    assert.equal((await chat(proxy, key, 'deepseek/deepseek-v4-flash', { 'X-Forwarded-For': '203.0.113.7, 10.0.0.1' })).status, 200);
    let item = (await listKeys(proxy)).items.find((x) => x.id === id);
    assert.equal(item.lastIP, '203.0.113.7');
    assert.equal(item.ips.length, 1);
    assert.equal(item.ips[0].count, 1);

    await chat(proxy, key, 'deepseek/deepseek-v4-flash', { 'X-Forwarded-For': '203.0.113.7' });
    item = (await listKeys(proxy)).items.find((x) => x.id === id);
    assert.equal(item.ips.length, 1);
    assert.equal(item.ips[0].count, 2);

    await chat(proxy, key, 'deepseek/deepseek-v4-flash', { 'X-Forwarded-For': '198.51.100.9' });
    item = (await listKeys(proxy)).items.find((x) => x.id === id);
    assert.equal(item.lastIP, '198.51.100.9');
    assert.equal(item.ips.length, 2);

    await chat(proxy, key);
    item = (await listKeys(proxy)).items.find((x) => x.id === id);
    assert.equal(item.lastIP, '127.0.0.1', '无 XFF 时用直连地址');
    assert.equal(item.ips.length, 3);
    assert.ok(item.lastUsedAt > 0);
  } finally { await proxy.kill(); await mock.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('访问密钥：轮换 / 撤销 / 删除 / 重启后用同一目录仍有效且计数保留', async () => {
  const dir = mkdir();
  const mock = await startMockUpstream();
  let proxy = await startProxy({ upstreamPort: mock.port, cwd: dir, env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    const created = await (await createKey(proxy, { name: 'rotate', limits: { maxRequests: 0 } })).json();
    const oldKey = created.key;
    const id = created.item.id;
    assert.equal((await chat(proxy, oldKey)).status, 200, 'id=' + id);

    // 轮换
    const rot = await adminFetch(proxy, '/admin/api/access-keys/' + id + '/rotate', { method: 'POST', headers: { Origin: proxy.base } });
    assert.equal(rot.status, 200);
    const newKey = (await rot.json()).key;
    assert.notEqual(newKey, oldKey);
    assert.equal((await chat(proxy, oldKey)).status, 401, '旧密钥立即失效');
    assert.equal((await chat(proxy, newKey)).status, 200);

    // 撤销
    await adminFetch(proxy, '/admin/api/access-keys/' + id + '/revoke', { method: 'POST', headers: { Origin: proxy.base } });
    const revoked = await chat(proxy, newKey);
    assert.equal(revoked.status, 401);
    assert.equal((await revoked.json()).error.code, 'key_revoked');
    let item = (await listKeys(proxy)).items.find((x) => x.id === id);
    assert.ok(item.revokedAt > 0);

    // 另建一个用于持久化验证
    const keep = await (await createKey(proxy, { name: 'persist' })).json();
    assert.equal((await chat(proxy, keep.key)).status, 200);
    await putConfig(proxy, { requireAccessKey: true });
    const onDisk = JSON.parse(readFileSync(join(dir, 'access-keys.json'), 'utf-8'));
    assert.ok(Array.isArray(onDisk.keys));
    assert.ok(onDisk.keys.some((k) => k.name === 'persist'));
    assert.ok(!JSON.stringify(onDisk).includes(keep.key), '磁盘上只存哈希');

    // 删除另一个
    const del = await adminFetch(proxy, '/admin/api/access-keys/' + id, { method: 'DELETE', headers: { Origin: proxy.base } });
    assert.equal(del.status, 200);
    assert.equal((await chat(proxy, newKey)).status, 401);

    // 重启（同一工作目录）
    await proxy.kill();
    proxy = await startProxy({ upstreamPort: mock.port, cwd: dir, env: { CC_ADMIN_TOKEN: TOKEN } });
    // 强制访问密钥也随 config.json 持久化
    assert.equal((await chat(proxy, null)).status, 401);
    assert.equal((await chat(proxy, keep.key)).status, 200, '重启后访问密钥仍有效');
    const after = (await listKeys(proxy)).items.find((x) => x.name === 'persist');
    assert.ok(after.usage.requests >= 2, '请求计数持久化：' + after.usage.requests);

    // 概览计数
    const ov = await (await adminFetch(proxy, '/admin/api/overview')).json();
    assert.ok(ov.accessKeys.total >= 1);
    assert.ok(ov.accessKeys.active >= 1);
    assert.equal(ov.accessKeys.required, true);
  } finally { await proxy.kill(); await mock.close(); rmSync(dir, { recursive: true, force: true }); }
});
