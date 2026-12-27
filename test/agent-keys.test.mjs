// Agent 专属密钥（sk-agt-…）：管理面 CRUD/校验、鉴权隔离、配额/RPM 与重启持久化。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { startProxy, startMockUpstream } from './helpers.mjs';

const TOKEN = 'test-admin-token-agent-1';
const auth = { Authorization: 'Bearer ' + TOKEN };
const CC_KEY = 'user_configkey123456';
const PROJECT = 'proj-test';

/** 创建临时工作目录并写入包含 apiKey / projectSlug 的 config.json。 */
function mkdir(cfg = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ccp-agk-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ apiKey: CC_KEY, projectSlug: PROJECT, ...cfg }));
  return dir;
}

/** 构造包含全部资源（config 可写）与完整数据范围的权限对象。 */
function fullPerms(dataOverrides = {}) {
  return {
    resources: {
      project: { read: true },
      account: { read: true },
      models: { read: true },
      config: { read: true, write: true },
      logs: { read: true },
      requests: { read: true },
      audit: { read: true },
    },
    data: {
      projects: [PROJECT],
      accountFields: ['basic', 'plan', 'credits', 'usage', 'todayUsage'],
      configKeys: ['logLevel', 'projectSlug'],
      logLevels: ['debug', 'info', 'warn', 'error'],
      includeBodies: true,
      maxRows: 200,
      ...dataOverrides,
    },
  };
}

/** 发送带管理员认证头的 GET 请求。 */
function adminFetch(proxy, path, init = {}) {
  return fetch(proxy.base + path, { ...init, headers: { ...auth, ...(init.headers || {}) } });
}

/** 发送管理面写请求：自动附带认证、JSON 内容类型与同源 Origin 头。 */
function adminWrite(proxy, path, method, body) {
  const headers = { ...auth, Origin: proxy.base };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  return fetch(proxy.base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

/** 调用 POST /admin/api/agent-keys 创建 Agent 密钥。 */
function createKey(proxy, body) {
  return adminWrite(proxy, '/admin/api/agent-keys', 'POST', body);
}

/** 读取 Agent 密钥列表载荷。 */
async function listKeys(proxy) {
  const r = await adminFetch(proxy, '/admin/api/agent-keys');
  assert.equal(r.status, 200);
  return r.json();
}

/** 以 Agent 密钥调用 /agent/v1/*（key 为空时不带 Authorization 头）。 */
function agentGet(proxy, key, path) {
  const headers = key ? { Authorization: 'Bearer ' + key } : {};
  return fetch(proxy.base + path, { headers });
}

test('Agent 密钥管理面：鉴权、同源校验、创建/列表与参数校验', async () => {
  const dir = mkdir();
  const mock = await startMockUpstream();
  const proxy = await startProxy({ upstreamPort: mock.port, cwd: dir, env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    // 未登录访问管理面 → 401
    assert.equal((await fetch(proxy.base + '/admin/api/agent-keys')).status, 401, '未登录 GET 应 401');
    assert.equal((await fetch(proxy.base + '/admin/api/agent-keys', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    })).status, 401, '未登录 POST 应 401');

    // 跨站写请求 → 403
    const cross = await fetch(proxy.base + '/admin/api/agent-keys', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth, Origin: 'https://evil.example' },
      body: '{}',
    });
    assert.equal(cross.status, 403, '跨站 POST 应 403');

    // 创建带完整权限与限制的密钥
    const res = await createKey(proxy, { name: 'full-agent', permissions: fullPerms(), limits: { period: 'daily', maxRequests: 100, rpm: 10 } });
    assert.equal(res.status, 200);
    const j = await res.json();
    assert.equal(j.ok, true);
    assert.match(j.key, /^sk-agt-[A-Za-z0-9_-]{20,}$/);
    assert.match(j.item.mask, /^sk-agt-.+….+$/);
    assert.equal(j.item.mask.includes(j.key), false, '掩码不含完整密钥');
    assert.equal('hash' in j.item, false, '视图不含 hash 字段');
    assert.equal(JSON.stringify(j.item).includes('"hash"'), false, '序列化后不含 hash');
    assert.deepEqual(j.item.permissions.resources.project, { read: true });
    assert.deepEqual(j.item.permissions.resources.config, { read: true, write: true });
    assert.deepEqual(j.item.permissions.data, {
      projects: [PROJECT],
      accountFields: ['basic', 'plan', 'credits', 'usage', 'todayUsage'],
      configKeys: ['logLevel', 'projectSlug'],
      logLevels: ['debug', 'info', 'warn', 'error'],
      includeBodies: true,
      maxRows: 200,
    });
    assert.deepEqual(j.item.limits, { period: 'daily', maxRequests: 100, rpm: 10 });
    assert.equal(j.item.usage.requests, 0);
    assert.equal(j.item.revokedAt, undefined);

    // 列表：不含完整密钥与哈希，带统计信息
    const listRes = await adminFetch(proxy, '/admin/api/agent-keys');
    assert.equal(listRes.status, 200);
    const listText = await listRes.text();
    assert.ok(!listText.includes(j.key), '列表不回显完整密钥');
    assert.ok(!listText.includes('"hash"'), '列表不暴露哈希');
    const lp = JSON.parse(listText);
    assert.ok(Array.isArray(lp.items));
    assert.equal(lp.count, 1);
    assert.equal(lp.active, 1);
    assert.equal(lp.projectSlug, PROJECT);

    // 默认限制：total / 0 / 0；未传 permissions 时为空权限
    const j2 = await (await createKey(proxy, { name: 'defaults' })).json();
    assert.deepEqual(j2.item.limits, { period: 'total', maxRequests: 0, rpm: 0 });
    assert.deepEqual(j2.item.permissions.resources, {});
    assert.deepEqual(j2.item.permissions.data, {});
    const lp2 = await listKeys(proxy);
    assert.equal(lp2.count, 2);
    assert.equal(lp2.active, 2);

    // 非法输入全部 400
    const badCases = [
      ['未知资源名', { name: 'x', permissions: { resources: { nope: { read: true } } } }],
      ['非 config 资源勾选 write', { name: 'x', permissions: { resources: { logs: { read: true, write: true } } } }],
      ['未知 accountFields', { name: 'x', permissions: { data: { accountFields: ['bogus'] } } }],
      ['未知 logLevels', { name: 'x', permissions: { data: { logLevels: ['trace'] } } }],
      ['未知 configKeys', { name: 'x', permissions: { data: { configKeys: ['notARealKey'] } } }],
      ['maxRows=501', { name: 'x', permissions: { data: { maxRows: 501 } } }],
      ['名称超过 64 字符', { name: 'a'.repeat(65) }],
      ['limits.period=weekly', { name: 'x', limits: { period: 'weekly' } }],
      ['maxRequests=-1', { name: 'x', limits: { maxRequests: -1 } }],
      ['rpm=-1', { name: 'x', limits: { rpm: -1 } }],
    ];
    for (const [label, body] of badCases) {
      const r = await createKey(proxy, body);
      assert.equal(r.status, 400, label + ' 应返回 400');
      const e = await r.json();
      assert.ok(e.error, label + ' 应返回 error 字段');
    }
  } finally {
    await proxy.kill();
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Agent 密钥管理面：详情、更新、重置用量、轮换、撤销与删除', async () => {
  const dir = mkdir();
  const mock = await startMockUpstream();
  const proxy = await startProxy({ upstreamPort: mock.port, cwd: dir, env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    const created = await (await createKey(proxy, {
      name: 'ops',
      permissions: fullPerms({ configKeys: ['logLevel'], logLevels: ['info'], accountFields: ['basic'], includeBodies: false, maxRows: 100 }),
      limits: { period: 'daily', maxRequests: 5, rpm: 0 },
    })).json();
    const id = created.item.id;
    const key = created.key;

    // 详情
    const detail = await (await adminFetch(proxy, '/admin/api/agent-keys/' + id)).json();
    assert.equal(detail.item.id, id);
    assert.equal(detail.item.name, 'ops');
    assert.equal(JSON.stringify(detail).includes('"hash"'), false, '详情不暴露哈希');

    // 只更新名称：权限与限制保持不变
    let upd = await adminWrite(proxy, '/admin/api/agent-keys/' + id, 'PUT', { name: 'ops-renamed' });
    assert.equal(upd.status, 200);
    let updJ = await upd.json();
    assert.equal(updJ.ok, true);
    assert.equal(updJ.item.name, 'ops-renamed');
    assert.deepEqual(updJ.item.limits, { period: 'daily', maxRequests: 5, rpm: 0 });
    assert.deepEqual(updJ.item.permissions.data.configKeys, ['logLevel']);
    assert.deepEqual(updJ.item.permissions.resources.config, { read: true, write: true });

    // 只更新权限与限制：名称保持不变
    upd = await adminWrite(proxy, '/admin/api/agent-keys/' + id, 'PUT', {
      permissions: { resources: { project: { read: true }, requests: { read: true } }, data: { projects: [PROJECT], maxRows: 50 } },
      limits: { period: 'monthly', maxRequests: 20, rpm: 5 },
    });
    assert.equal(upd.status, 200);
    updJ = await upd.json();
    assert.equal(updJ.item.name, 'ops-renamed');
    assert.deepEqual(updJ.item.permissions.resources, { project: { read: true }, requests: { read: true } });
    assert.deepEqual(updJ.item.permissions.data, { projects: [PROJECT], maxRows: 50 });
    assert.deepEqual(updJ.item.limits, { period: 'monthly', maxRequests: 20, rpm: 5 });

    // 重置用量：先调用一次产生用量，再重置为 0
    assert.equal((await agentGet(proxy, key, '/agent/v1/project')).status, 200);
    let cur = (await listKeys(proxy)).items.find((x) => x.id === id);
    assert.equal(cur.usage.requests, 1);
    const reset = await adminWrite(proxy, '/admin/api/agent-keys/' + id + '/reset-usage', 'POST');
    assert.equal(reset.status, 200);
    assert.equal((await reset.json()).item.usage.requests, 0);

    // 轮换：返回新 key，旧 key 立即失效，新 key 可用
    const rot = await adminWrite(proxy, '/admin/api/agent-keys/' + id + '/rotate', 'POST');
    assert.equal(rot.status, 200);
    const newKey = (await rot.json()).key;
    assert.notEqual(newKey, key);
    assert.match(newKey, /^sk-agt-[A-Za-z0-9_-]{20,}$/);
    let r = await agentGet(proxy, key, '/agent/v1/project');
    assert.equal(r.status, 401, '旧密钥立即失效');
    assert.ok(['invalid_api_key', 'key_revoked'].includes((await r.json()).error.code));
    assert.equal((await agentGet(proxy, newKey, '/agent/v1/project')).status, 200, '新密钥可用');

    // 撤销：幂等；撤销后调用 401 key_revoked，PUT 更新 400
    const rev1 = await adminWrite(proxy, '/admin/api/agent-keys/' + id + '/revoke', 'POST');
    assert.equal(rev1.status, 200);
    const rev1J = await rev1.json();
    assert.ok(rev1J.item.revokedAt > 0);
    const rev2 = await adminWrite(proxy, '/admin/api/agent-keys/' + id + '/revoke', 'POST');
    assert.equal(rev2.status, 200, '重复撤销幂等');
    assert.equal((await rev2.json()).item.revokedAt, rev1J.item.revokedAt);
    r = await agentGet(proxy, newKey, '/agent/v1/project');
    assert.equal(r.status, 401);
    assert.equal((await r.json()).error.code, 'key_revoked');
    const updRevoked = await adminWrite(proxy, '/admin/api/agent-keys/' + id, 'PUT', { name: 'nope' });
    assert.equal(updRevoked.status, 400, '已撤销密钥不可更新');

    // 删除：删除后 GET 404，重复删除与不存在 ID 均 404
    const del = await adminWrite(proxy, '/admin/api/agent-keys/' + id, 'DELETE');
    assert.equal(del.status, 200);
    assert.equal((await adminFetch(proxy, '/admin/api/agent-keys/' + id)).status, 404);
    assert.equal((await adminWrite(proxy, '/admin/api/agent-keys/' + id, 'DELETE')).status, 404);
    assert.equal((await adminWrite(proxy, '/admin/api/agent-keys/agk_00000000', 'DELETE')).status, 404);
  } finally {
    await proxy.kill();
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Agent 接口鉴权隔离、项目摘要、配额与 RPM', async () => {
  const dir = mkdir();
  const mock = await startMockUpstream();
  const proxy = await startProxy({ upstreamPort: mock.port, cwd: dir, env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    const created = await (await createKey(proxy, {
      name: 'auth-agent',
      permissions: { resources: { project: { read: true } } },
    })).json();
    const key = created.key;

    // 无密钥 → 401 missing_api_key，带 X-Agent-Request-Id
    let r = await agentGet(proxy, null, '/agent/v1/project');
    assert.equal(r.status, 401);
    assert.ok(r.headers.get('x-agent-request-id'), '错误响应带 X-Agent-Request-Id');
    assert.equal((await r.json()).error.code, 'missing_api_key');

    // 随机无效 Agent 密钥 → 401 invalid_api_key
    const bogus = 'sk-agt-' + 'x'.repeat(32);
    r = await agentGet(proxy, bogus, '/agent/v1/project');
    assert.equal(r.status, 401);
    assert.ok(r.headers.get('x-agent-request-id'));
    assert.equal((await r.json()).error.code, 'invalid_api_key');

    // sk-ccp- 代理访问密钥不能访问 /agent/v1/*
    const akRes = await adminWrite(proxy, '/admin/api/access-keys', 'POST', { name: 'proxy-key' });
    assert.equal(akRes.status, 200);
    const ak = await akRes.json();
    assert.match(ak.key, /^sk-ccp-/);
    r = await agentGet(proxy, ak.key, '/agent/v1/project');
    assert.equal(r.status, 401);
    assert.ok(r.headers.get('x-agent-request-id'));
    assert.equal((await r.json()).error.code, 'wrong_key_type');

    // Agent 密钥不能访问模型接口 /v1/chat/completions
    r = await fetch(proxy.base + '/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: JSON.stringify({ model: 'deepseek/deepseek-v4-flash', messages: [{ role: 'user', content: 'hi' }], stream: false }),
    });
    assert.equal(r.status, 401);
    assert.equal((await r.json()).error.code, 'invalid_api_key');

    // 有效密钥访问 /agent/v1/project
    r = await agentGet(proxy, key, '/agent/v1/project');
    assert.equal(r.status, 200);
    const rid = r.headers.get('x-agent-request-id');
    assert.ok(rid);
    let j = await r.json();
    assert.equal(j.ok, true);
    assert.equal(j.meta.requestId, rid, 'meta.requestId 等于响应头');
    assert.equal(j.meta.project, PROJECT);
    assert.equal(j.data.projectSlug, PROJECT);

    // 撤销后调用 → 401 key_revoked
    const rev = await adminWrite(proxy, '/admin/api/agent-keys/' + created.item.id + '/revoke', 'POST');
    assert.equal(rev.status, 200);
    r = await agentGet(proxy, key, '/agent/v1/project');
    assert.equal(r.status, 401);
    assert.ok(r.headers.get('x-agent-request-id'));
    assert.equal((await r.json()).error.code, 'key_revoked');

    // 配额：daily/2 次，第 3 次 429 quota_exceeded + Retry-After，重置后恢复
    const q = await (await createKey(proxy, {
      name: 'quota', permissions: { resources: { project: { read: true } } },
      limits: { period: 'daily', maxRequests: 2, rpm: 0 },
    })).json();
    assert.equal((await agentGet(proxy, q.key, '/agent/v1/project')).status, 200);
    assert.equal((await agentGet(proxy, q.key, '/agent/v1/project')).status, 200);
    r = await agentGet(proxy, q.key, '/agent/v1/project');
    assert.equal(r.status, 429);
    assert.ok(r.headers.get('retry-after'), '配额超限带 Retry-After');
    assert.equal((await r.json()).error.code, 'quota_exceeded');
    const reset = await adminWrite(proxy, '/admin/api/agent-keys/' + q.item.id + '/reset-usage', 'POST');
    assert.equal(reset.status, 200);
    assert.equal((await reset.json()).item.usage.requests, 0);
    assert.equal((await agentGet(proxy, q.key, '/agent/v1/project')).status, 200, '重置用量后恢复');

    // RPM：rpm=2，第 3 次 429 rpm_exceeded + Retry-After
    const rpm = await (await createKey(proxy, {
      name: 'rpm', permissions: { resources: { project: { read: true } } },
      limits: { period: 'total', maxRequests: 0, rpm: 2 },
    })).json();
    assert.equal((await agentGet(proxy, rpm.key, '/agent/v1/project')).status, 200);
    assert.equal((await agentGet(proxy, rpm.key, '/agent/v1/project')).status, 200);
    r = await agentGet(proxy, rpm.key, '/agent/v1/project');
    assert.equal(r.status, 429);
    assert.ok(r.headers.get('retry-after'), 'RPM 超限带 Retry-After');
    assert.equal((await r.json()).error.code, 'rpm_exceeded');
  } finally {
    await proxy.kill();
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Agent 密钥持久化：重启后密钥、用量与最近使用时间保留', async () => {
  const dir = mkdir();
  const mock = await startMockUpstream();
  let proxy = await startProxy({ upstreamPort: mock.port, cwd: dir, env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    const created = await (await createKey(proxy, {
      name: 'persist', permissions: { resources: { project: { read: true } } },
    })).json();
    const id = created.item.id;
    const key = created.key;
    assert.equal((await agentGet(proxy, key, '/agent/v1/project')).status, 200);

    // 用量计数按 1.5s 去抖落盘：轮询 agent-keys.json 等待用量写入磁盘
    const file = join(dir, 'agent-keys.json');
    let flushed = false;
    for (let i = 0; i < 60; i++) {
      if (existsSync(file)) {
        try {
          const disk = JSON.parse(readFileSync(file, 'utf8'));
          const hit = (disk.keys || []).find((k) => k.id === id);
          if (hit && hit.usage && hit.usage.requests >= 1 && hit.lastUsedAt > 0) {
            flushed = true;
            break;
          }
        } catch { /* 文件写入中，稍后重试 */ }
      }
      await sleep(100);
    }
    assert.ok(flushed, '用量与 lastUsedAt 已落盘到 agent-keys.json');
    const onDiskText = readFileSync(file, 'utf8');
    assert.ok(!onDiskText.includes(key), '磁盘不保存完整密钥');
    assert.ok(onDiskText.includes('"hash"'), '磁盘保存密钥哈希');

    // 用同一 cwd 重启
    await proxy.kill();
    proxy = null;
    proxy = await startProxy({ upstreamPort: mock.port, cwd: dir, env: { CC_ADMIN_TOKEN: TOKEN } });

    const lp = await listKeys(proxy);
    const after = lp.items.find((x) => x.id === id);
    assert.ok(after, '重启后仍能看到该密钥');
    assert.equal(after.name, 'persist');
    assert.ok(after.usage.requests >= 1, '用量计数保留：' + after.usage.requests);
    assert.ok(after.lastUsedAt > 0, 'lastUsedAt 保留');
    assert.equal((await agentGet(proxy, key, '/agent/v1/project')).status, 200, '重启后密钥仍可用');
  } finally {
    if (proxy) await proxy.kill();
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
