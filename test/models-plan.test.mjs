// 模型列表按套餐区分：/admin/api/models 标注与预览、modelPlan* 配置、/v1/models 过滤与 fail-open。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startProxy } from './helpers.mjs';
import { startAccountUpstream, GOOD_KEY } from './account-mock.mjs';

const TOKEN = 'test-admin-token-models-001';
const auth = { Authorization: 'Bearer ' + TOKEN };

function mkdir(cfg) {
  const dir = mkdtempSync(join(tmpdir(), 'ccp-models-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify(cfg));
  return dir;
}

async function models(proxy, query = '') {
  const res = await fetch(proxy.base + '/admin/api/models' + query, { headers: auth });
  assert.equal(res.status, 200);
  return res.json();
}

async function putConfig(proxy, patch) {
  const res = await fetch(proxy.base + '/admin/api/config', {
    method: 'PUT', headers: { 'Content-Type': 'application/json', ...auth, Origin: proxy.base }, body: JSON.stringify(patch),
  });
  return { status: res.status, body: await res.json() };
}

async function v1Models(proxy, headers = {}) {
  const res = await fetch(proxy.base + '/v1/models', { headers });
  assert.equal(res.status, 200);
  const j = await res.json();
  return j.data.map((m) => m.id);
}

// 内置列表（CC_USE_PROVIDER_MODELS=false）的套餐分布：Go 14 / Pro 8 / Provider 2 / 未收录 2
const BUILTIN_TOTAL = 26;
const GO_IDS = [
  'deepseek/deepseek-v4-pro', 'deepseek/deepseek-v4-flash', 'moonshotai/Kimi-K2.6', 'moonshotai/Kimi-K2.5',
  'zai-org/GLM-5.1', 'zai-org/GLM-5', 'MiniMaxAI/MiniMax-M3', 'MiniMaxAI/MiniMax-M2.7', 'MiniMaxAI/MiniMax-M2.5',
  'Qwen/Qwen3.6-Max-Preview', 'Qwen/Qwen3.6-Plus', 'Qwen/Qwen3.7-Max', 'stepfun/Step-3.7-Flash', 'stepfun/Step-3.5-Flash',
];
const UNKNOWN_IDS = ['xiaomi/mimo-v2.5-pro', 'xiaomi/mimo-v2.5'];

test('模型目录套餐标注：未识别套餐 fail-open；拿到 Go 套餐后按权重区分；?plan= 预览与 ?available=1', async () => {
  const dir = mkdir({ apiKey: GOOD_KEY });
  const mock = await startAccountUpstream();
  const proxy = await startProxy({ upstreamPort: mock.port, cwd: dir, env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    assert.equal((await fetch(proxy.base + '/admin/api/models')).status, 401, '模型管理接口需控制台登录');

    // 尚未取过账号事实：套餐未知 → 全部可用
    let m = await models(proxy);
    assert.equal(m.source, 'builtin');
    assert.equal(m.models.length, BUILTIN_TOTAL);
    assert.equal(m.plan.source, 'unknown');
    assert.equal(m.plan.detected, false);
    assert.equal(m.plan.tierWeight, -1);
    assert.deepEqual(m.counts, { total: BUILTIN_TOTAL, available: BUILTIN_TOTAL, unknown: 2 });
    assert.deepEqual(m.tiers.map((t) => t.key), ['go', 'goat', 'pro', 'provider', 'max']);
    assert.equal(m.usePlanFilter, false);
    assert.ok(m.models.every((x) => x.available === true), '未知套餐 fail-open');

    // 拉一次账号详情，填充账号事实缓存
    await (await fetch(proxy.base + '/admin/api/account/details', { headers: auth })).json();

    m = await models(proxy);
    assert.equal(m.plan.source, 'subscription');
    assert.equal(m.plan.detected, true);
    assert.equal(m.plan.planId, 'individual-go-v1');
    assert.equal(m.plan.name, 'Go');
    assert.equal(m.plan.tier, 'go');
    assert.equal(m.plan.tierWeight, 0);
    assert.equal(m.plan.monthlyCredits, 10);
    assert.equal(m.plan.onDemand, false);
    assert.deepEqual(m.counts, { total: BUILTIN_TOTAL, available: 16, unknown: 2 });
    const byId = Object.fromEntries(m.models.map((x) => [x.id, x]));
    for (const id of GO_IDS) {
      assert.equal(byId[id].tier, 'go', id + ' 最低套餐 Go');
      assert.equal(byId[id].tierLabel, 'Go');
      assert.equal(byId[id].available, true, id + ' 在 Go 套餐可用');
    }
    assert.equal(byId['gpt-5.5'].tier, 'pro');
    assert.equal(byId['gpt-5.5'].tierLabel, 'Pro');
    assert.equal(byId['gpt-5.5'].available, false, 'Pro 模型在 Go 套餐不可用');
    assert.equal(byId['claude-opus-4-8'].tier, 'provider');
    assert.equal(byId['claude-opus-4-8'].available, false);
    for (const id of UNKNOWN_IDS) {
      assert.equal(byId[id].tierKnown, false, id + ' 未收录');
      assert.equal(byId[id].tier, undefined);
      assert.equal(byId[id].available, true, '未收录模型 fail-open');
    }
    assert.ok(byId['gpt-5.5'].free === false);

    // ?plan=pro 预览：Go + Pro + 未收录可用；Provider 仍不可用
    const pro = await models(proxy, '?plan=pro');
    assert.equal(pro.counts.available, 24);
    const proById = Object.fromEntries(pro.models.map((x) => [x.id, x]));
    assert.equal(proById['gpt-5.5'].available, true);
    assert.equal(proById['claude-sonnet-4-6'].available, true);
    assert.equal(proById['claude-opus-4-8'].available, false);
    assert.equal(pro.plan.tier, 'go', '预览不改写当前套餐标记');

    // ?plan=provider / max / all / 未知值
    assert.equal((await models(proxy, '?plan=provider')).counts.available, 26);
    assert.equal((await models(proxy, '?plan=max')).counts.available, 26);
    assert.equal((await models(proxy, '?plan=all')).counts.available, 16);
    assert.equal((await models(proxy, '?plan=nonsense')).counts.available, 16, '未知预览值忽略');

    // ?available=1
    const avail = await models(proxy, '?available=1');
    assert.equal(avail.models.length, 16);
    assert.ok(avail.models.every((x) => x.available === true));
    assert.equal(avail.counts.total, BUILTIN_TOTAL, 'counts 仍反映完整目录');
  } finally { await proxy.kill(); await mock.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('模型列表配置：modelPlanFilter 过滤 /v1/models；modelPlanOverride 手动套餐；modelPlanOverrides 覆盖与 hidden；非法值被拒', async () => {
  const dir = mkdir({ apiKey: GOOD_KEY });
  const mock = await startAccountUpstream();
  const proxy = await startProxy({ upstreamPort: mock.port, cwd: dir, env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    await (await fetch(proxy.base + '/admin/api/account/details', { headers: auth })).json();

    // 默认：完整目录，不受套餐限制
    let ids = await v1Models(proxy);
    assert.equal(ids.length, BUILTIN_TOTAL, '默认 /v1/models 返回完整目录');
    assert.ok(ids.includes('gpt-5.5') && ids.includes('claude-opus-4-8'));
    // /v1/models 条目补充 tier/tierLabel（旧字段保持不变）
    const raw = await (await fetch(proxy.base + '/v1/models')).json();
    assert.equal(raw.object, 'list');
    const gpt = raw.data.find((x) => x.id === 'gpt-5.5');
    assert.equal(gpt.object, 'model');
    assert.equal(gpt.owned_by, 'command-code');
    assert.equal(gpt.tier, 'pro');
    assert.equal(gpt.tierLabel, 'Pro');

    // 开启过滤：Go 套餐 → 14 个 Go + 2 个未收录；Pro/Provider 被剔除
    let r = await putConfig(proxy, { modelPlanFilter: true });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.equal(r.body.applied.modelPlanFilter, true);
    ids = await v1Models(proxy);
    assert.equal(ids.length, 16);
    for (const id of GO_IDS) assert.ok(ids.includes(id), id + ' 应保留');
    for (const id of UNKNOWN_IDS) assert.ok(ids.includes(id), id + ' 未收录 fail-open');
    assert.ok(!ids.includes('gpt-5.5') && !ids.includes('claude-opus-4-8'));
    assert.equal((await models(proxy)).usePlanFilter, true);
    assert.equal(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf-8')).modelPlanFilter, true);

    // 手动指定套餐 Pro：Go+Pro+未收录
    r = await putConfig(proxy, { modelPlanOverride: 'pro' });
    assert.equal(r.body.ok, true);
    ids = await v1Models(proxy);
    assert.equal(ids.length, 24);
    assert.ok(ids.includes('gpt-5.5') && ids.includes('claude-sonnet-4-6'));
    assert.ok(!ids.includes('claude-opus-4-8'));
    let m = await models(proxy);
    assert.equal(m.plan.source, 'override');
    assert.equal(m.plan.tier, 'pro');
    assert.equal(m.plan.tierWeight, 2);
    assert.equal(m.plan.name, 'Pro');
    assert.equal(m.plan.detected, false);
    // 预览仍以当前生效套餐（手动 Pro）为基准再覆盖
    assert.equal((await models(proxy, '?plan=go')).counts.available, 16);

    // 逐模型覆盖：deepseek-v4-pro → provider；gpt-5.5 → go；mimo-v2.5-pro → hidden
    r = await putConfig(proxy, { modelPlanOverrides: { 'deepseek/deepseek-v4-pro': 'provider', 'gpt-5.5': 'go', 'xiaomi/mimo-v2.5-pro': 'hidden' } });
    assert.equal(r.body.ok, true);
    assert.deepEqual(r.body.applied.modelPlanOverrides, { 'deepseek/deepseek-v4-pro': 'provider', 'gpt-5.5': 'go', 'xiaomi/mimo-v2.5-pro': 'hidden' });
    ids = await v1Models(proxy);
    assert.equal(ids.length, 22, 'Pro 基准 24 − deepseek-v4-pro（需 Provider）− mimo-v2.5-pro（hidden）');
    assert.ok(!ids.includes('deepseek/deepseek-v4-pro'), '覆盖为更高套餐后在 Pro 下不可用');
    assert.ok(ids.includes('gpt-5.5') && ids.includes('xiaomi/mimo-v2.5'), 'gpt-5.5 覆盖为 Go 仍可用；另一个未收录模型仍在');
    m = await models(proxy);
    let byId = Object.fromEntries(m.models.map((x) => [x.id, x]));
    assert.equal(byId['deepseek/deepseek-v4-pro'].tier, 'provider');
    assert.equal(byId['deepseek/deepseek-v4-pro'].available, false);
    assert.equal(byId['gpt-5.5'].tier, 'go');
    assert.equal(byId['gpt-5.5'].available, true);
    assert.equal(byId['xiaomi/mimo-v2.5-pro'].available, false);
    assert.equal(byId['xiaomi/mimo-v2.5-pro'].tierKnown, false);
    assert.equal(m.counts.available, 22);

    // 回到自动（Go 套餐）：覆盖仍生效
    r = await putConfig(proxy, { modelPlanOverride: '' });
    assert.equal(r.body.ok, true);
    ids = await v1Models(proxy);
    // Go 基准 16（14 Go + 2 未收录）：deepseek-v4-pro 被提到 Provider(−1)；mimo-v2.5-pro hidden(−1)；gpt-5.5 被降到 Go 进入列表(+1) → 15
    assert.equal(ids.length, 15);
    assert.ok(ids.includes('gpt-5.5'), '覆盖为 Go 的 gpt-5.5 在 Go 套餐可用');
    assert.ok(!ids.includes('deepseek/deepseek-v4-pro'));
    assert.ok(!ids.includes('xiaomi/mimo-v2.5-pro'));
    m = await models(proxy);
    assert.equal(m.plan.source, 'subscription');
    assert.equal(m.plan.tier, 'go');
    byId = Object.fromEntries(m.models.map((x) => [x.id, x]));
    assert.equal(byId['gpt-5.5'].tier, 'go');
    assert.equal(byId['gpt-5.5'].tierLabel, 'Go');
  } finally { await proxy.kill(); await mock.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('配置校验：modelPlanOverride / modelPlanOverrides 非法值进入 rejected 且不写盘', async () => {
  const dir = mkdir({ apiKey: GOOD_KEY });
  const mock = await startAccountUpstream();
  const proxy = await startProxy({ upstreamPort: mock.port, cwd: dir, env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    const before = readFileSync(join(dir, 'config.json'), 'utf-8');
    let r = await putConfig(proxy, { modelPlanOverride: 'gold' });
    assert.equal(r.body.ok, false);
    assert.ok(r.body.rejected.modelPlanOverride, '非法套餐被拒');
    r = await putConfig(proxy, { modelPlanOverride: 'hidden' });
    assert.equal(r.body.ok, false, 'hidden 只能用于逐模型覆盖，不能作为当前套餐');
    r = await putConfig(proxy, { modelPlanOverrides: { 'gpt-5.5': 'gold' } });
    assert.equal(r.body.ok, false);
    assert.match(r.body.rejected.modelPlanOverrides, /gpt-5\.5/);
    r = await putConfig(proxy, { modelPlanOverrides: ['gpt-5.5'] });
    assert.equal(r.body.ok, false);
    r = await putConfig(proxy, { modelPlanOverrides: { '': 'go' } });
    assert.equal(r.body.ok, false);
    r = await putConfig(proxy, { modelPlanOverrides: { 'gpt-5.5': 3 } });
    assert.equal(r.body.ok, false);
    assert.equal(readFileSync(join(dir, 'config.json'), 'utf-8'), before, '被拒的更新不得写盘');
    // 合法值规范化（大小写/空白）
    r = await putConfig(proxy, { modelPlanOverrides: { 'gpt-5.5': ' PRO ' } });
    assert.equal(r.body.ok, true);
    assert.deepEqual(r.body.applied.modelPlanOverrides, { 'gpt-5.5': 'pro' });
    // 清空覆盖
    r = await putConfig(proxy, { modelPlanOverrides: {} });
    assert.equal(r.body.ok, true);
    assert.deepEqual(r.body.applied.modelPlanOverrides, {});
  } finally { await proxy.kill(); await mock.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('fail-open：未知套餐 / 无事实缓存不误伤；按需余额（已购+赠送>0）放开全部模型', async () => {
  // 1) 未知套餐（mystery-plan）：开启过滤也返回完整目录
  const dir = mkdir({ apiKey: GOOD_KEY, modelPlanFilter: true });
  const mock = await startAccountUpstream({
    payloads: { subscriptions: { data: { planId: 'mystery-plan', status: 'active', currentPeriodStart: Date.parse('2026-12-08T00:00:00Z'), currentPeriodEnd: Date.parse('2027-01-08T00:00:00Z') } }, credits: { credits: { monthlyCredits: 5, purchasedCredits: 0, freeCredits: 0 }, windowLimits: {} } },
  });
  const proxy = await startProxy({ upstreamPort: mock.port, cwd: dir, env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    // 无缓存：fail-open（并触发异步预热）
    assert.equal((await v1Models(proxy)).length, BUILTIN_TOTAL);
    await (await fetch(proxy.base + '/admin/api/account/details', { headers: auth })).json();
    const m = await models(proxy);
    assert.equal(m.plan.detected, false);
    assert.equal(m.plan.source, 'subscription');
    assert.equal(m.counts.available, BUILTIN_TOTAL);
    assert.equal((await v1Models(proxy)).length, BUILTIN_TOTAL, '未知套餐不误伤');
  } finally { await proxy.kill(); await mock.close(); rmSync(dir, { recursive: true, force: true }); }

  // 2) 按需余额：Go 套餐 + 已购 $5 → 全部模型可用（即使开启过滤）
  const dir2 = mkdir({ apiKey: GOOD_KEY, modelPlanFilter: true });
  const mock2 = await startAccountUpstream({
    payloads: { credits: { credits: { monthlyCredits: 9.7, purchasedCredits: 5, freeCredits: 0, planId: 'individual-go' }, windowLimits: {} } },
  });
  const proxy2 = await startProxy({ upstreamPort: mock2.port, cwd: dir2, env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    await (await fetch(proxy2.base + '/admin/api/account/details', { headers: auth })).json();
    const m = await models(proxy2);
    assert.equal(m.plan.onDemand, true);
    assert.equal(m.counts.available, BUILTIN_TOTAL, '按需余额账户放开全部模型');
    assert.equal((await v1Models(proxy2)).length, BUILTIN_TOTAL);
    // 显式预览某个套餐时仍按该套餐权重（不被按需余额放开）
    assert.equal((await models(proxy2, '?plan=go')).counts.available, 16);
  } finally { await proxy2.kill(); await mock2.close(); rmSync(dir2, { recursive: true, force: true }); }
});
