// Agent 专属接口（/agent/v1/*）：可用性与响应信封、权限/项目隔离、数据范围裁剪、受控配置写入与审计日志。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startProxy, startMockUpstream } from './helpers.mjs';

const TOKEN = 'test-admin-token-agent-api-1';
const auth = { Authorization: 'Bearer ' + TOKEN };
const CC_KEY = 'user_configkey123456';
const PROJECT = 'proj-test';

/** 全部资源名称（与后端 agentkeys.AllResources 对齐）。 */
const ALL_RESOURCES = ['project', 'account', 'models', 'config', 'logs', 'requests', 'audit'];

/** 账号字段分组对应的具体字段名（与后端 accountFieldGroups 对齐）。 */
const ACCOUNT_ALLOWED = [
  'loggedIn', 'userId', 'userName', 'keyName', 'keyMask', 'source', 'authenticatedAt',
  'planName', 'planTier', 'planStatus', 'credits', 'usage', 'todayUsage',
];
const BASIC_PLAN_FIELDS = [
  'loggedIn', 'userId', 'userName', 'keyName', 'keyMask', 'source', 'authenticatedAt',
  'planName', 'planTier', 'planStatus',
];

/** 创建临时工作目录并写入包含 apiKey / projectSlug 的 config.json。 */
function mkdir(cfg = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ccp-agent-api-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ apiKey: CC_KEY, projectSlug: PROJECT, ...cfg }));
  return dir;
}

/** 构造全部资源只读的权限对象，可通过 resources/data 覆盖。 */
function allReadPerms(data = {}) {
  const resources = {};
  for (const name of ALL_RESOURCES) resources[name] = { read: true };
  return { resources, data };
}

/** 发送带管理员认证头的 GET 请求。 */
function adminGet(proxy, path) {
  return fetch(proxy.base + path, { headers: { ...auth } });
}

/** 读取管理面 JSON 响应（断言 200）。 */
async function adminJson(proxy, path) {
  const r = await adminGet(proxy, path);
  assert.equal(r.status, 200, path + ' 应返回 200');
  return r.json();
}

/** 发送管理面写请求：自动附带认证、JSON 内容类型与同源 Origin 头。 */
function adminWrite(proxy, path, method, body) {
  const headers = { ...auth, Origin: proxy.base };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  return fetch(proxy.base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

/** 创建 Agent 密钥并断言成功，返回 { key, item }。 */
async function createAgentKey(proxy, body) {
  const r = await adminWrite(proxy, '/admin/api/agent-keys', 'POST', body);
  const text = await r.text();
  assert.equal(r.status, 200, '创建 Agent 密钥应成功：' + text);
  const j = JSON.parse(text);
  assert.match(j.key, /^sk-agt-/);
  return j;
}

/** 以 Agent 密钥调用 /agent/v1/* GET 接口。 */
function agentGet(proxy, key, path) {
  return fetch(proxy.base + path, { headers: { Authorization: 'Bearer ' + key } });
}

/** 以 Agent 密钥调用 /agent/v1/* POST 接口（JSON 请求体）。 */
function agentPost(proxy, key, path, body) {
  return fetch(proxy.base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
    body: JSON.stringify(body),
  });
}

/** 调用 /v1/chat/completions 产生一条请求遥测记录（走 mock 上游）。 */
function chat(proxy) {
  return fetch(proxy.base + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek/deepseek-v4-flash', messages: [{ role: 'user', content: 'hi' }], stream: false }),
  });
}

test('Agent 接口：各资源可用性、响应信封与账号字段范围', async () => {
  const dir = mkdir();
  const mock = await startMockUpstream();
  const proxy = await startProxy({ upstreamPort: mock.port, cwd: dir, env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    // 先产生 3 条请求遥测记录
    for (let i = 0; i < 3; i++) assert.equal((await chat(proxy)).status, 200, 'chat 应 200');

    const reader = await createAgentKey(proxy, {
      name: 'full-reader',
      permissions: allReadPerms({ accountFields: ['basic', 'plan', 'credits', 'usage', 'todayUsage'] }),
    });

    // /agent/v1/project：字段齐全，account 仅摘要
    let r = await agentGet(proxy, reader.key, '/agent/v1/project');
    assert.equal(r.status, 200);
    const projectRid = r.headers.get('x-agent-request-id');
    assert.ok(projectRid);
    let j = await r.json();
    assert.equal(j.ok, true);
    assert.equal(j.meta.requestId, projectRid, 'meta.requestId 等于 X-Agent-Request-Id');
    assert.equal(j.meta.project, PROJECT);
    const p = j.data;
    for (const f of ['projectSlug', 'version', 'uptimeMs', 'models', 'requests', 'accessKeys', 'account', 'upstream', 'features']) {
      assert.ok(f in p, '/project 应包含 ' + f);
    }
    assert.equal(p.projectSlug, PROJECT);
    assert.ok(p.requests >= 3, '项目请求数统计：' + p.requests);
    assert.equal(p.account.loggedIn, true);
    for (const k of Object.keys(p.account)) {
      assert.ok(['loggedIn', 'userName', 'planName', 'planTier'].includes(k), '/project account 仅摘要：' + k);
    }
    for (const forbidden of ['credits', 'usage', 'todayUsage']) {
      assert.equal(forbidden in p.account, false, '/project account 不含 ' + forbidden);
    }

    // /agent/v1/overview：有 account 权限时返回过滤后的 account，requestId 唯一
    r = await agentGet(proxy, reader.key, '/agent/v1/overview');
    assert.equal(r.status, 200);
    j = await r.json();
    assert.equal(j.ok, true);
    assert.notEqual(j.meta.requestId, projectRid, '每次请求 requestId 唯一');
    assert.ok(j.data.account, '有 account 读权限时返回 account');
    assert.equal(j.data.account.loggedIn, true);
    for (const k of Object.keys(j.data.account)) {
      assert.ok(ACCOUNT_ALLOWED.includes(k), 'overview.account 被过滤：' + k);
    }
    const overviewRid = j.meta.requestId;
    const r2 = await agentGet(proxy, reader.key, '/agent/v1/overview');
    const j2 = await r2.json();
    assert.notEqual(j2.meta.requestId, overviewRid, '连续两次 requestId 不同');

    // /agent/v1/account：全选字段时包含 basic 字段，字段均在允许集合内
    r = await agentGet(proxy, reader.key, '/agent/v1/account');
    assert.equal(r.status, 200);
    j = await r.json();
    assert.equal(j.ok, true);
    assert.equal(j.data.loggedIn, true);
    assert.ok(j.data.keyMask, 'basic.keyMask 存在');
    for (const k of Object.keys(j.data)) {
      assert.ok(ACCOUNT_ALLOWED.includes(k), 'account 字段超出范围：' + k);
    }

    // 默认空 accountFields 仅返回 basic 字段
    const basicOnly = await createAgentKey(proxy, {
      name: 'basic-only',
      permissions: { resources: { account: { read: true } } },
    });
    r = await agentGet(proxy, basicOnly.key, '/agent/v1/account');
    assert.equal(r.status, 200);
    j = await r.json();
    assert.equal(j.data.loggedIn, true);
    assert.ok(j.data.keyMask, 'basic.keyMask 存在');
    for (const k of Object.keys(j.data)) {
      assert.ok(BASIC_PLAN_FIELDS.slice(0, 7).includes(k), '默认仅 basic 字段：' + k);
    }
    for (const forbidden of ['planName', 'planTier', 'planStatus', 'credits', 'usage', 'todayUsage']) {
      assert.equal(forbidden in j.data, false, '默认不含 ' + forbidden);
    }

    // /agent/v1/models：返回模型数组
    r = await agentGet(proxy, reader.key, '/agent/v1/models');
    assert.equal(r.status, 200);
    j = await r.json();
    assert.equal(j.ok, true);
    assert.ok(Array.isArray(j.data.models), 'models 应为数组');
    assert.ok(j.data.models.length > 0, '模型列表非空');
    assert.equal(typeof j.data.counts.total, 'number');

    // /agent/v1/config：values.logLevel 存在，apiKey 已脱敏，无 adminToken 明文
    r = await agentGet(proxy, reader.key, '/agent/v1/config');
    assert.equal(r.status, 200);
    const configText = await r.text();
    assert.ok(!configText.includes(CC_KEY), '配置不泄露真实 apiKey');
    assert.ok(!configText.includes(TOKEN), '配置不泄露管理员 token');
    j = JSON.parse(configText);
    assert.ok(j.data.values.logLevel, 'values.logLevel 存在');
    assert.notEqual(j.data.values.apiKey, CC_KEY, 'apiKey 已脱敏');
    assert.ok(String(j.data.values.apiKey).includes('已设置') || String(j.data.values.apiKey).includes('•'), 'apiKey 为掩码');
    assert.equal('adminToken' in j.data.values, false, 'values 不含 adminToken');

    // /agent/v1/logs：items 数组、seq/cap 存在，level=info 可用
    r = await agentGet(proxy, reader.key, '/agent/v1/logs');
    assert.equal(r.status, 200);
    j = await r.json();
    assert.ok(Array.isArray(j.data.items));
    assert.equal(typeof j.data.seq, 'number');
    assert.equal(typeof j.data.cap, 'number');
    assert.equal((await agentGet(proxy, reader.key, '/agent/v1/logs?level=info')).status, 200);

    // /agent/v1/requests：列表与详情（默认不含密钥与正文）
    r = await agentGet(proxy, reader.key, '/agent/v1/requests');
    assert.equal(r.status, 200);
    j = await r.json();
    assert.ok(Array.isArray(j.data.items));
    assert.ok(j.data.total >= 3, '请求记录总数：' + j.data.total);
    const reqId = j.data.items[0].id;
    r = await agentGet(proxy, reader.key, '/agent/v1/requests/' + reqId);
    assert.equal(r.status, 200);
    j = await r.json();
    assert.equal(j.ok, true);
    assert.equal(j.data.id, reqId);
    assert.equal('apiKey' in j.data, false, '详情不含 apiKey');
    assert.equal('upstreamKey' in j.data, false, '详情不含 upstreamKey');
    assert.equal('requestBody' in j.data, false, '默认不含 requestBody');
    assert.equal('responseBody' in j.data, false, '默认不含 responseBody');

    // /agent/v1/audit-logs：包含前面的调用记录
    r = await agentGet(proxy, reader.key, '/agent/v1/audit-logs');
    assert.equal(r.status, 200);
    j = await r.json();
    assert.ok(Array.isArray(j.data.items));
    assert.ok(j.data.total >= 1);
    assert.ok(j.data.items.some((x) => x.id === projectRid), '审计包含 /project 调用记录');
  } finally {
    await proxy.kill();
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Agent 接口：权限隔离、项目范围、未知路径与方法', async () => {
  const dir = mkdir();
  const mock = await startMockUpstream();
  const proxy = await startProxy({ upstreamPort: mock.port, cwd: dir, env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    // 仅授予 project/account/models 读权限
    const limited = await createAgentKey(proxy, {
      name: 'limited',
      permissions: {
        resources: { project: { read: true }, account: { read: true }, models: { read: true } },
        data: { accountFields: ['basic', 'plan'], maxRows: 2 },
      },
    });

    // 未授权资源 → 403 resource_not_allowed
    for (const path of ['/agent/v1/config', '/agent/v1/logs', '/agent/v1/requests', '/agent/v1/audit-logs']) {
      const r = await agentGet(proxy, limited.key, path);
      assert.equal(r.status, 403, path + ' 应 403');
      assert.ok(r.headers.get('x-agent-request-id'));
      assert.equal((await r.json()).error.code, 'resource_not_allowed', path + ' 错误码');
    }

    // 未授予 config 写权限 POST → 403 action_not_allowed
    let r = await agentPost(proxy, limited.key, '/agent/v1/config', { logLevel: 'debug' });
    assert.equal(r.status, 403);
    assert.equal((await r.json()).error.code, 'action_not_allowed');

    // /account 只含 basic + plan 字段
    r = await agentGet(proxy, limited.key, '/agent/v1/account');
    assert.equal(r.status, 200);
    let j = await r.json();
    assert.equal(j.data.loggedIn, true);
    for (const k of Object.keys(j.data)) {
      assert.ok(BASIC_PLAN_FIELDS.includes(k), 'account 只含 basic+plan：' + k);
    }
    for (const forbidden of ['credits', 'usage', 'todayUsage']) {
      assert.equal(forbidden in j.data, false, 'account 不含 ' + forbidden);
    }

    // /overview 的 account 被裁剪
    r = await agentGet(proxy, limited.key, '/agent/v1/overview');
    assert.equal(r.status, 200);
    j = await r.json();
    assert.ok(j.data.account, '有 account 读权限时保留 account');
    for (const k of Object.keys(j.data.account)) {
      assert.ok(BASIC_PLAN_FIELDS.includes(k), 'overview.account 被裁剪：' + k);
    }
    for (const forbidden of ['credits', 'usage', 'todayUsage']) {
      assert.equal(forbidden in j.data.account, false, 'overview.account 不含 ' + forbidden);
    }

    // /models 正常返回
    r = await agentGet(proxy, limited.key, '/agent/v1/models');
    assert.equal(r.status, 200);
    assert.ok(Array.isArray((await r.json()).data.models));

    // 项目范围不匹配：所有资源都返回 403 project_not_allowed
    const otherProj = await createAgentKey(proxy, {
      name: 'other-project',
      permissions: allReadPerms({ projects: ['other-proj'] }),
    });
    for (const path of ['/agent/v1/project', '/agent/v1/account', '/agent/v1/models', '/agent/v1/config', '/agent/v1/logs', '/agent/v1/requests', '/agent/v1/audit-logs']) {
      const rr = await agentGet(proxy, otherProj.key, path);
      assert.equal(rr.status, 403, path + ' 项目不匹配应 403');
      assert.equal((await rr.json()).error.code, 'project_not_allowed', path + ' 错误码');
    }

    // 未知路径 404 not_found；方法不匹配 405 method_not_allowed
    const reader = await createAgentKey(proxy, {
      name: 'reader', permissions: { resources: { project: { read: true } } },
    });
    r = await agentGet(proxy, reader.key, '/agent/v1/nope');
    assert.equal(r.status, 404);
    assert.equal((await r.json()).error.code, 'not_found');
    r = await agentPost(proxy, reader.key, '/agent/v1/project', {});
    assert.equal(r.status, 405);
    assert.equal((await r.json()).error.code, 'method_not_allowed');
  } finally {
    await proxy.kill();
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Agent 接口：数据范围裁剪、受控配置写入与请求正文开关', async () => {
  const dir = mkdir();
  const mock = await startMockUpstream();
  const proxy = await startProxy({ upstreamPort: mock.port, cwd: dir, env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    // 制造 3 条请求记录，便于验证 maxRows 收敛
    for (let i = 0; i < 3; i++) assert.equal((await chat(proxy)).status, 200, 'chat 应 200');

    // maxRows=2：列表 limit 被收敛
    const maxRowsKey = await createAgentKey(proxy, {
      name: 'max-rows',
      permissions: {
        resources: { logs: { read: true }, requests: { read: true }, audit: { read: true } },
        data: { maxRows: 2 },
      },
    });
    let r = await agentGet(proxy, maxRowsKey.key, '/agent/v1/requests?limit=50');
    assert.equal(r.status, 200);
    let j = await r.json();
    assert.ok(j.data.items.length <= 2, 'requests limit 收敛到 maxRows：' + j.data.items.length);
    assert.ok(j.data.total >= 3, 'total 为过滤后总数：' + j.data.total);

    r = await agentGet(proxy, maxRowsKey.key, '/agent/v1/logs?limit=500');
    assert.equal(r.status, 200);
    j = await r.json();
    assert.ok(j.data.items.length <= 2, 'logs limit 收敛到 maxRows：' + j.data.items.length);

    r = await agentGet(proxy, maxRowsKey.key, '/agent/v1/audit-logs?limit=500');
    assert.equal(r.status, 200);
    j = await r.json();
    assert.ok(j.data.items.length <= 2, 'audit-logs limit 收敛到 maxRows：' + j.data.items.length);

    // logLevels：禁止越级查询，允许级别内过滤
    const levelKey = await createAgentKey(proxy, {
      name: 'levels',
      permissions: { resources: { logs: { read: true } }, data: { logLevels: ['warn', 'error'] } },
    });
    r = await agentGet(proxy, levelKey.key, '/agent/v1/logs?level=debug');
    assert.equal(r.status, 403);
    assert.equal((await r.json()).error.code, 'scope_violation');
    r = await agentGet(proxy, levelKey.key, '/agent/v1/logs?level=warn');
    assert.equal(r.status, 200);
    j = await r.json();
    assert.ok(Array.isArray(j.data.items));
    for (const e of j.data.items) {
      assert.ok(['warn', 'error'].includes(e.level), '日志级别超出允许范围：' + e.level);
    }

    // configKeys 白名单：values 只含白名单键
    const cfgScope = await createAgentKey(proxy, {
      name: 'cfg-scope',
      permissions: { resources: { config: { read: true } }, data: { configKeys: ['logLevel', 'projectSlug'] } },
    });
    r = await agentGet(proxy, cfgScope.key, '/agent/v1/config');
    assert.equal(r.status, 200);
    j = await r.json();
    assert.deepEqual(Object.keys(j.data.values).sort(), ['logLevel', 'projectSlug']);
    for (const k of Object.keys(j.data.sources)) {
      assert.ok(['logLevel', 'projectSlug'].includes(k), 'sources 只含白名单键：' + k);
    }

    // 配置写入：白名单内合法值生效
    const writer = await createAgentKey(proxy, {
      name: 'writer',
      permissions: { resources: { config: { read: true, write: true } } },
    });
    r = await agentPost(proxy, writer.key, '/agent/v1/config', { logLevel: 'debug' });
    assert.equal(r.status, 200);
    j = await r.json();
    assert.equal(j.ok, true);
    assert.equal(j.data.ok, true);
    let adminCfg = await adminJson(proxy, '/admin/api/config');
    assert.equal(adminCfg.values.logLevel, 'debug', '管理面配置立即反映新值');

    // 敏感键 / 非白名单键 → 403 scope_violation，配置不变
    for (const body of [{ apiKey: 'x' }, { host: '0.0.0.0' }]) {
      r = await agentPost(proxy, writer.key, '/agent/v1/config', body);
      assert.equal(r.status, 403);
      assert.equal((await r.json()).error.code, 'scope_violation');
    }
    adminCfg = await adminJson(proxy, '/admin/api/config');
    assert.equal(adminCfg.values.logLevel, 'debug', '被拒绝的写入不改变配置');
    assert.notEqual(adminCfg.values.apiKey, 'x', 'apiKey 未被修改');
    assert.notEqual(adminCfg.values.host, '0.0.0.0', 'host 未被修改');

    // 非法配置值 → 400 config_update_rejected
    r = await agentPost(proxy, writer.key, '/agent/v1/config', { logLevel: 'nope' });
    assert.equal(r.status, 400);
    assert.equal((await r.json()).error.code, 'config_update_rejected');
    adminCfg = await adminJson(proxy, '/admin/api/config');
    assert.equal(adminCfg.values.logLevel, 'debug', '非法值不改变配置');

    // 只读密钥 POST → 403 action_not_allowed
    const readonly = await createAgentKey(proxy, {
      name: 'readonly',
      permissions: { resources: { config: { read: true } } },
    });
    r = await agentPost(proxy, readonly.key, '/agent/v1/config', { logLevel: 'info' });
    assert.equal(r.status, 403);
    assert.equal((await r.json()).error.code, 'action_not_allowed');

    // configKeys 仅含 projectSlug 的写密钥写 logLevel → 403 scope_violation
    const scopedWriter = await createAgentKey(proxy, {
      name: 'scoped-writer',
      permissions: { resources: { config: { read: true, write: true } }, data: { configKeys: ['projectSlug'] } },
    });
    r = await agentPost(proxy, scopedWriter.key, '/agent/v1/config', { logLevel: 'info' });
    assert.equal(r.status, 403);
    assert.equal((await r.json()).error.code, 'scope_violation');
    adminCfg = await adminJson(proxy, '/admin/api/config');
    assert.equal(adminCfg.values.logLevel, 'debug', '越界写入不改变配置');

    // includeBodies：默认关闭，PUT 打开后详情返回 requestBody 且仍无密钥明文
    const bodyKey = await createAgentKey(proxy, {
      name: 'body-toggle',
      permissions: { resources: { requests: { read: true } } },
    });
    r = await agentGet(proxy, bodyKey.key, '/agent/v1/requests');
    j = await r.json();
    const reqId = j.data.items[0].id;
    r = await agentGet(proxy, bodyKey.key, '/agent/v1/requests/' + reqId);
    j = await r.json();
    assert.equal('requestBody' in j.data, false, '默认不返回 requestBody');
    assert.equal('responseBody' in j.data, false, '默认不返回 responseBody');

    const upd = await adminWrite(proxy, '/admin/api/agent-keys/' + bodyKey.item.id, 'PUT', {
      permissions: { resources: { requests: { read: true } }, data: { includeBodies: true } },
    });
    assert.equal(upd.status, 200);
    r = await agentGet(proxy, bodyKey.key, '/agent/v1/requests/' + reqId);
    assert.equal(r.status, 200);
    const detailText = await r.text();
    j = JSON.parse(detailText);
    assert.equal(typeof j.data.requestBody, 'string', 'includeBodies=true 后返回 requestBody');
    assert.ok(j.data.requestBody.length > 0);
    assert.equal('apiKey' in j.data, false, '详情仍不含 apiKey');
    assert.equal('upstreamKey' in j.data, false, '详情仍不含 upstreamKey');
    assert.ok(!detailText.includes(CC_KEY), '详情不泄露账号密钥');
  } finally {
    await proxy.kill();
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Agent 审计日志：字段准确性、过滤查询、持久化与脱敏', async () => {
  const dir = mkdir();
  const mock = await startMockUpstream();
  let proxy = await startProxy({ upstreamPort: mock.port, cwd: dir, env: { CC_ADMIN_TOKEN: TOKEN } });
  const createdKeys = [];
  try {
    const reader = await createAgentKey(proxy, {
      name: 'audit-reader',
      permissions: {
        resources: { project: { read: true }, models: { read: true }, logs: { read: true }, requests: { read: true }, audit: { read: true } },
      },
    });
    createdKeys.push(reader.key);
    const restricted = await createAgentKey(proxy, {
      name: 'audit-restricted',
      permissions: { resources: { project: { read: true } } },
    });
    createdKeys.push(restricted.key);

    // 1) 成功调用 /agent/v1/models：字段完整且可按过滤条件检索
    const modelsRes = await agentGet(proxy, reader.key, '/agent/v1/models');
    assert.equal(modelsRes.status, 200);
    const modelsMeta = (await modelsRes.json()).meta;
    assert.equal(modelsRes.headers.get('x-agent-request-id'), modelsMeta.requestId);

    const okAudit = await adminJson(proxy, '/admin/api/agent-audit?keyId=' + encodeURIComponent(reader.item.id) + '&resource=models&result=ok');
    const okRec = okAudit.items.find((x) => x.id === modelsMeta.requestId);
    assert.ok(okRec, '能按 keyId/resource/result 查到 models 成功记录');
    assert.equal(okRec.id, modelsMeta.requestId);
    assert.ok(okRec.ts > 0);
    assert.ok(okRec.endTs >= okRec.ts);
    assert.ok(okRec.durationMs >= 0);
    assert.equal(okRec.method, 'GET');
    assert.equal(okRec.path, '/agent/v1/models');
    assert.equal(okRec.resource, 'models');
    assert.equal(okRec.action, 'read');
    assert.equal(okRec.project, PROJECT);
    assert.equal(okRec.keyId, reader.item.id);
    assert.equal(okRec.keyName, 'audit-reader');
    assert.equal(okRec.keyMask, reader.item.mask);
    assert.equal(okRec.status, 200);
    assert.equal(okRec.ok, true);
    assert.equal(okRec.result, 'ok');
    assert.ok(okRec.bytesOut > 0, 'bytesOut 应大于 0');
    assert.equal(typeof okRec.dataScope.returned, 'number', 'dataScope.returned 应为数字');
    assert.ok(okRec.dataScope.returned >= 0);
    assert.ok(okRec.clientIp, 'clientIp 非空');

    // 2) 403 越权（缺少资源权限）
    const deniedRes = await agentGet(proxy, restricted.key, '/agent/v1/config');
    assert.equal(deniedRes.status, 403);
    const deniedMeta = (await deniedRes.json()).meta;
    const deniedAudit = await adminJson(proxy, '/admin/api/agent-audit?keyId=' + encodeURIComponent(restricted.item.id) + '&resource=config&result=denied');
    const deniedRec = deniedAudit.items.find((x) => x.id === deniedMeta.requestId);
    assert.ok(deniedRec, '应记录 403 越权审计');
    assert.equal(deniedRec.result, 'denied');
    assert.equal(deniedRec.status, 403);
    assert.equal(deniedRec.errorCode, 'resource_not_allowed');
    assert.equal(deniedRec.resource, 'config');
    assert.equal(deniedRec.action, 'read');
    assert.equal(deniedRec.keyId, restricted.item.id);

    // 3) 401 鉴权失败（随机 sk-agt- token）
    const bogus = 'sk-agt-' + 'Z'.repeat(32);
    const t0 = Date.now();
    const badRes = await agentGet(proxy, bogus, '/agent/v1/project');
    assert.equal(badRes.status, 401);
    const badAudit = await adminJson(proxy, '/admin/api/agent-audit?result=denied&status=401&q=' + encodeURIComponent('/agent/v1/project') + '&limit=500');
    const badRec = badAudit.items.find((x) => x.ts >= t0 && x.errorCode === 'invalid_api_key');
    assert.ok(badRec, '应记录 401 invalid_api_key 审计');
    assert.equal(badRec.result, 'denied');
    assert.equal(badRec.status, 401);
    assert.equal(badRec.errorCode, 'invalid_api_key');
    assert.equal(JSON.stringify(badRec).includes(bogus), false, '审计不包含完整密钥');
    assert.ok(badRec.keyMask && badRec.keyMask.startsWith('sk-agt-'), '鉴权失败仍记录安全掩码');
    assert.ok(!badRec.keyId, '鉴权失败不关联 keyId');

    // 4) 429 RPM 限流
    const rpmKey = await createAgentKey(proxy, {
      name: 'audit-rpm',
      permissions: { resources: { project: { read: true } } },
      limits: { period: 'total', maxRequests: 0, rpm: 1 },
    });
    createdKeys.push(rpmKey.key);
    const t1 = Date.now();
    assert.equal((await agentGet(proxy, rpmKey.key, '/agent/v1/project')).status, 200);
    const limitedRes = await agentGet(proxy, rpmKey.key, '/agent/v1/project');
    assert.equal(limitedRes.status, 429);
    assert.ok(limitedRes.headers.get('retry-after'));
    assert.equal((await limitedRes.json()).error.code, 'rpm_exceeded');
    const limitedAudit = await adminJson(proxy, '/admin/api/agent-audit?result=rate_limited&status=429&limit=500');
    const limitedRec = limitedAudit.items.find((x) => x.ts >= t1 && ['rpm_exceeded', 'quota_exceeded'].includes(x.errorCode));
    assert.ok(limitedRec, '应记录 429 限流审计');
    assert.equal(limitedRec.result, 'rate_limited');
    assert.equal(limitedRec.status, 429);
    assert.equal(limitedRec.errorCode, 'rpm_exceeded');

    // 5) 404 / 405 各有一条 error 审计
    const t2 = Date.now();
    const nfRes = await agentGet(proxy, reader.key, '/agent/v1/nope');
    assert.equal(nfRes.status, 404);
    assert.equal((await nfRes.json()).error.code, 'not_found');
    const nfAudit = await adminJson(proxy, '/admin/api/agent-audit?status=404&result=error&limit=500');
    const nfRec = nfAudit.items.find((x) => x.ts >= t2 && x.path === '/agent/v1/nope');
    assert.ok(nfRec, '应记录 404 审计');
    assert.equal(nfRec.status, 404);
    assert.equal(nfRec.result, 'error');
    assert.equal(nfRec.errorCode, 'not_found');

    const t3 = Date.now();
    const mnaRes = await agentPost(proxy, reader.key, '/agent/v1/project', {});
    assert.equal(mnaRes.status, 405);
    assert.equal((await mnaRes.json()).error.code, 'method_not_allowed');
    const mnaAudit = await adminJson(proxy, '/admin/api/agent-audit?status=405&result=error&limit=500');
    const mnaRec = mnaAudit.items.find((x) => x.ts >= t3 && x.path === '/agent/v1/project');
    assert.ok(mnaRec, '应记录 405 审计');
    assert.equal(mnaRec.status, 405);
    assert.equal(mnaRec.result, 'error');
    assert.equal(mnaRec.errorCode, 'method_not_allowed');

    // 6) 查询过滤：resource / result / status / from-to / q / before / limit
    const byResource = await adminJson(proxy, '/admin/api/agent-audit?resource=models');
    assert.ok(byResource.total >= 1);
    assert.ok(byResource.items.every((x) => x.resource === 'models'));

    const byResult = await adminJson(proxy, '/admin/api/agent-audit?result=ok');
    assert.ok(byResult.total >= 1);
    assert.ok(byResult.items.every((x) => x.result === 'ok'));

    const byStatus = await adminJson(proxy, '/admin/api/agent-audit?status=403');
    assert.ok(byStatus.total >= 1);
    assert.ok(byStatus.items.every((x) => x.status === 403));

    const now = Date.now();
    const from = now - 60000;
    const to = now + 60000;
    const byTime = await adminJson(proxy, '/admin/api/agent-audit?from=' + from + '&to=' + to + '&limit=500');
    assert.ok(byTime.total >= 1);
    assert.ok(byTime.items.every((x) => x.ts >= from && x.ts <= to));

    const qPart = modelsMeta.requestId.slice(3);
    const byQ = await adminJson(proxy, '/admin/api/agent-audit?q=' + encodeURIComponent(qPart));
    assert.ok(byQ.total >= 1, '按 requestId 子串可检索');
    assert.ok(byQ.items.some((x) => x.id === modelsMeta.requestId));

    const allAudit = await adminJson(proxy, '/admin/api/agent-audit?limit=500');
    assert.ok(allAudit.total >= 5);
    const maxSeq = Math.max(...allAudit.items.map((x) => x.seq));
    const beforeAudit = await adminJson(proxy, '/admin/api/agent-audit?before=' + maxSeq + '&limit=500');
    assert.ok(beforeAudit.total >= 1);
    assert.ok(beforeAudit.items.every((x) => x.seq < maxSeq), 'before 游标只返回更早记录');

    const limitedOne = await adminJson(proxy, '/admin/api/agent-audit?limit=1');
    assert.equal(limitedOne.items.length, 1, 'limit 限制 items 长度');
    assert.equal(limitedOne.total, allAudit.total, 'limit 不改变过滤后总数');

    // 7) 持久化：重启后仍可查到重启前记录，新记录 seq 更大
    await proxy.kill();
    proxy = null;
    proxy = await startProxy({ upstreamPort: mock.port, cwd: dir, env: { CC_ADMIN_TOKEN: TOKEN } });
    const afterRestart = await adminJson(proxy, '/admin/api/agent-audit?limit=500');
    for (const id of [modelsMeta.requestId, deniedMeta.requestId, nfRec.id]) {
      assert.ok(afterRestart.items.some((x) => x.id === id), '重启后仍包含记录 ' + id);
    }
    const newRes = await agentGet(proxy, reader.key, '/agent/v1/project');
    assert.equal(newRes.status, 200, '重启后密钥仍有效');
    const newMeta = (await newRes.json()).meta;
    const afterNew = await adminJson(proxy, '/admin/api/agent-audit?limit=500');
    const newRec = afterNew.items.find((x) => x.id === newMeta.requestId);
    assert.ok(newRec, '新调用生成审计记录');
    assert.ok(newRec.seq > maxSeq, '重启后 seq 递增：' + newRec.seq + ' > ' + maxSeq);

    // 8) 审计文件存在且不包含完整密钥明文
    const auditFile = join(dir, 'agent-audit.jsonl');
    assert.ok(existsSync(auditFile), 'agent-audit.jsonl 应存在');
    const auditText = readFileSync(auditFile, 'utf8');
    for (const k of createdKeys) {
      assert.ok(!auditText.includes(k), '审计文件不应包含完整 Agent 密钥');
    }
    assert.ok(!auditText.includes(CC_KEY), '审计文件不含账号密钥');
    assert.ok(!auditText.includes(TOKEN), '审计文件不含管理员 token');
  } finally {
    if (proxy) await proxy.kill();
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Agent 接口：响应不泄露账号密钥、管理员 token 与完整 Agent 密钥', async () => {
  const dir = mkdir();
  const mock = await startMockUpstream();
  const proxy = await startProxy({ upstreamPort: mock.port, cwd: dir, env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    assert.equal((await chat(proxy)).status, 200, 'chat 应 200');
    const reader = await createAgentKey(proxy, {
      name: 'leak-check',
      permissions: allReadPerms(),
    });
    const reqList = await (await agentGet(proxy, reader.key, '/agent/v1/requests')).json();
    const reqId = reqList.data.items[0].id;

    const paths = [
      '/agent/v1/project', '/agent/v1/overview', '/agent/v1/account',
      '/agent/v1/config', '/agent/v1/requests', '/agent/v1/requests/' + reqId,
    ];
    let joined = '';
    for (const p of paths) {
      const r = await agentGet(proxy, reader.key, p);
      assert.equal(r.status, 200, p + ' 应 200');
      joined += await r.text();
    }
    assert.ok(!joined.includes(CC_KEY), '响应不泄露账号 apiKey');
    assert.ok(!joined.includes(TOKEN), '响应不泄露管理员 token');
    assert.ok(!joined.includes(reader.key), '响应不泄露完整 Agent 密钥');
    assert.ok(!joined.includes('"hash"'), '响应不泄露密钥哈希');
  } finally {
    await proxy.kill();
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
