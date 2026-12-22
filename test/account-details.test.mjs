// 账号详情：internal/account 聚合 whoami / billing / usage 的字段映射、缓存与降级。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startProxy } from './helpers.mjs';
import { startAccountUpstream, GOOD_KEY, PLAN_START, PLAN_END } from './account-mock.mjs';

const TOKEN = 'test-admin-token-details-01';
const auth = { Authorization: 'Bearer ' + TOKEN };

function mkdir(cfg) {
  const dir = mkdtempSync(join(tmpdir(), 'ccp-details-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify(cfg));
  return dir;
}

function localMidnightMs(now = new Date()) {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
}
function isoZ(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

async function details(proxy, query = '') {
  const res = await fetch(proxy.base + '/admin/api/account/details' + query, { headers: auth });
  return { status: res.status, body: await res.json(), raw: '' };
}

test('账号详情：whoami / credits / subscriptions / usage 聚合与账期换算', async () => {
  const dir = mkdir({ apiKey: GOOD_KEY });
  const mock = await startAccountUpstream();
  const proxy = await startProxy({ upstreamPort: mock.port, cwd: dir, env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    // 未登录控制台 → 401
    assert.equal((await fetch(proxy.base + '/admin/api/account/details')).status, 401);

    const r = await details(proxy);
    assert.equal(r.status, 200);
    const j = r.body;
    assert.equal(j.loggedIn, true);
    assert.equal(typeof j.fetchedAt, 'number');
    assert.ok(!JSON.stringify(j).includes(GOOD_KEY), '详情不回显完整密钥');
    // binding
    assert.equal(j.binding.keyMask, 'user_goo…56');
    assert.equal(j.binding.source, 'config');
    // identity
    assert.equal(j.account.id, 'krun3533ttp9');
    assert.equal(j.account.userName, 'alice');
    assert.equal(j.account.orgId, 'org_test');
    // plan
    assert.equal(j.plan.planId, 'individual-go-v1');
    assert.equal(j.plan.name, 'Go');
    assert.equal(j.plan.tier, 'go');
    assert.equal(j.plan.tierWeight, 0);
    assert.equal(j.plan.status, 'active');
    assert.equal(j.plan.monthlyCredits, 10);
    assert.equal(j.plan.currentPeriodStart, PLAN_START);
    assert.equal(j.plan.currentPeriodEnd, PLAN_END);
    assert.equal(j.plan.source, 'subscription');
    // credits（余额含义）
    assert.equal(j.credits.monthlyCredits, 9.7);
    assert.equal(j.credits.purchasedCredits, 0);
    assert.equal(j.credits.freeCredits, 0);
    assert.equal(j.credits.monthlyReported, true);
    assert.equal(j.credits.purchasedReported, true);
    assert.equal(j.credits.freeReported, true);
    assert.equal(j.credits.fiveHour.used, 0);
    assert.equal(j.credits.fiveHour.cap, 3);
    assert.equal(j.credits.fiveHour.exceeded, false);
    assert.ok(j.credits.fiveHour.resetAt > Date.now());
    assert.equal(j.credits.weekly.used, 0.5);
    assert.equal(j.credits.weekly.cap, 6);
    // 「全部」月额度池：官方无 monthly 窗口对象，按套餐表上限 10 − 剩余 9.7 = 已用 0.3
    assert.equal(j.credits.all.cap, 10);
    assert.equal(j.credits.all.used, 0.3);
    assert.equal(j.credits.all.exceeded, false);
    assert.equal(j.credits.all.resetAt, PLAN_END);
    // usage（账期）与 todayUsage（本地零点起，服务端回显一致才采纳）
    assert.equal(j.usage.totalCount, 12);
    assert.equal(j.usage.totalCost, 0.3);
    assert.equal(j.usage.successRate, 91.67);
    assert.equal(j.usage.completedCount, 11);
    assert.equal(j.usage.failedCount, 1);
    assert.equal(j.usage.totalTokensIn, 1200);
    assert.equal(j.usage.totalTokensOut, 600);
    assert.equal(j.usage.periodStart, PLAN_START);
    assert.equal(j.todayUsage.totalCount, 2);
    assert.equal(j.todayUsage.totalCost, 0.02);
    assert.equal(j.todayUsage.periodStart, localMidnightMs());
    assert.deepEqual(j.failures, []);
    assert.equal(j.blocked, undefined);

    // 上游请求带 orgId 与正确的 since
    const urls = mock.seen.map((s) => s.url);
    const creditsUrl = urls.find((u) => u.startsWith('/v1/billing/credits'));
    const subsUrl = urls.find((u) => u.startsWith('/v1/billing/subscriptions'));
    assert.ok(creditsUrl.includes('orgId=org_test'), 'credits 带 orgId');
    assert.ok(subsUrl.includes('orgId=org_test'), 'subscriptions 带 orgId');
    const usageUrls = urls.filter((u) => u.startsWith('/v1/usage/summary'));
    assert.equal(usageUrls.length, 2, '两次 usage/summary：账期 + 今日');
    assert.ok(usageUrls.some((u) => u.includes('since=' + encodeURIComponent(isoZ(PLAN_START)))), '账期 since = currentPeriodStart');
    assert.ok(usageUrls.some((u) => u.includes('since=' + encodeURIComponent(isoZ(localMidnightMs())))), '今日 since = 本地零点');
    assert.ok(usageUrls.every((u) => u.includes('orgId=org_test')));
    const who = mock.seen.find((s) => s.url === '/v1/whoami');
    assert.equal(who.headers['x-cli-environment'], 'production');
    assert.ok(who.headers['x-command-code-version'], '带 CLI 版本头');
    assert.equal(who.headers['accept-encoding'], 'identity');

    // overview / account 摘要从缓存补充套餐与余额（不阻塞）
    const ov = await (await fetch(proxy.base + '/admin/api/overview', { headers: auth })).json();
    assert.equal(ov.account.planName, 'Go');
    assert.equal(ov.account.planTier, 'go');
    assert.equal(ov.account.credits.monthlyCredits, 9.7);
    assert.equal(ov.account.credits.fiveHour.cap, 3);
    assert.equal(ov.account.credits.weekly.used, 0.5);
    assert.equal(ov.account.credits.all.cap, 10);
    assert.equal(ov.account.credits.all.used, 0.3);
    const acc = await (await fetch(proxy.base + '/admin/api/account', { headers: auth })).json();
    assert.equal(acc.planName, 'Go');
    assert.equal(acc.loggedIn, true);
    assert.equal(acc.userName, 'alice');
  } finally { await proxy.kill(); await mock.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('账号详情：30s 缓存与 ?refresh=1；今日回显不一致时不采纳；无密钥 / 全失败 / 部分失败降级', async () => {
  // 1) 缓存与强制刷新
  const dir = mkdir({ apiKey: GOOD_KEY });
  const mock = await startAccountUpstream();
  const proxy = await startProxy({ upstreamPort: mock.port, cwd: dir, env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    const count = (prefix) => mock.seen.filter((s) => s.url.startsWith(prefix)).length;
    await details(proxy);
    assert.equal(count('/v1/whoami'), 1);
    assert.equal(count('/v1/usage/summary'), 2);
    const cached = await details(proxy);
    assert.equal(cached.body.loggedIn, true);
    assert.equal(count('/v1/whoami'), 1, '30s 内二次请求命中缓存');
    assert.equal(count('/v1/usage/summary'), 2);
    const forced = await details(proxy, '?refresh=1');
    assert.equal(forced.body.loggedIn, true);
    assert.equal(count('/v1/whoami'), 2, '?refresh=1 强制回源');
    assert.equal(count('/v1/usage/summary'), 4);
  } finally { await proxy.kill(); await mock.close(); rmSync(dir, { recursive: true, force: true }); }

  // 2) 今日数据回显 periodStart 与请求不一致 → 不采纳 todayUsage，其余照常
  const dir2 = mkdir({ apiKey: GOOD_KEY });
  const mock2 = await startAccountUpstream({ noEchoPeriodStart: true });
  const proxy2 = await startProxy({ upstreamPort: mock2.port, cwd: dir2, env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    const j = (await details(proxy2)).body;
    assert.equal(j.todayUsage, undefined, '未确认统计起点的今日数据不得展示');
    assert.equal(j.usage.totalCount, 12);
    assert.equal(j.credits.monthlyCredits, 9.7);
  } finally { await proxy2.kill(); await mock2.close(); rmSync(dir2, { recursive: true, force: true }); }

  // 3) 部分端点失败：其余数据照常返回并列出 failures
  const dir3 = mkdir({ apiKey: GOOD_KEY });
  const mock3 = await startAccountUpstream({ down: { '/v1/usage/summary': 503, '/v1/billing/subscriptions': 500 } });
  const proxy3 = await startProxy({ upstreamPort: mock3.port, cwd: dir3, env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    const j = (await details(proxy3)).body;
    assert.equal(j.blocked, undefined, '部分失败不归类为整体不可用');
    assert.ok(Array.isArray(j.failures) && j.failures.length >= 2);
    assert.ok(j.failures.some((f) => f.includes('/v1/usage/summary') && f.includes('HTTP 503')));
    assert.ok(j.failures.some((f) => f.includes('/v1/billing/subscriptions') && f.includes('HTTP 500')));
    assert.equal(j.usage, undefined);
    assert.equal(j.todayUsage, undefined);
    assert.equal(j.credits.monthlyCredits, 9.7, 'credits 仍可用');
    assert.equal(j.plan.name, 'Go', '订阅缺失时回退到 credits.planId 识别套餐');
    assert.equal(j.plan.source, 'credits');
    assert.equal(j.account.userName, 'alice');
  } finally { await proxy3.kill(); await mock3.close(); rmSync(dir3, { recursive: true, force: true }); }

  // 4) 全部 401（密钥失效）→ blocked=invalid-key，failures 5 条
  const dir4 = mkdir({ apiKey: 'user_revokedkey00000' });
  const mock4 = await startAccountUpstream();
  const proxy4 = await startProxy({ upstreamPort: mock4.port, cwd: dir4, env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    const j = (await details(proxy4)).body;
    assert.equal(j.loggedIn, true);
    assert.equal(j.blocked, 'invalid-key');
    assert.equal(j.failures.length, 5);
    assert.equal(j.credits, undefined);
    assert.equal(j.plan, undefined);
    // overview 摘要不受影响
    const ov = await (await fetch(proxy4.base + '/admin/api/overview', { headers: auth })).json();
    assert.equal(ov.account.loggedIn, true);
  } finally { await proxy4.kill(); await mock4.close(); rmSync(dir4, { recursive: true, force: true }); }

  // 5) 未绑定：details 只返回 loggedIn:false
  const dir5 = mkdir({});
  const mock5 = await startAccountUpstream();
  const proxy5 = await startProxy({ upstreamPort: mock5.port, cwd: dir5, env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    const j = (await details(proxy5)).body;
    assert.deepEqual(j, { loggedIn: false });
    assert.equal(mock5.seen.filter((s) => s.url.startsWith('/v1/whoami')).length, 0, '无密钥不应请求上游');
  } finally { await proxy5.kill(); await mock5.close(); rmSync(dir5, { recursive: true, force: true }); }
});

test('账号详情：未上报字段用 *Reported 表达；未知套餐回显 planId；空用量不写假值', async () => {
  const dir = mkdir({ apiKey: GOOD_KEY });
  const now = Date.now();
  const mock = await startAccountUpstream({
    payloads: {
      credits: { credits: { purchasedCredits: 1.5 }, windowLimits: { fiveHour: { used: 0.2, cap: 3, exceeded: true, resetAt: now + 60000 } } },
      subscriptions: { data: { planId: 'mystery-plan', status: 'trialing', currentPeriodStart: PLAN_START, currentPeriodEnd: PLAN_END } },
      periodUsage: {},
      todayUsage: {},
    },
  });
  const proxy = await startProxy({ upstreamPort: mock.port, cwd: dir, env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    const j = (await details(proxy)).body;
    assert.equal(j.plan.name, 'mystery-plan', '未知套餐回显原始 planId');
    assert.equal(j.plan.tierWeight, -1);
    assert.equal(j.plan.tier, '');
    assert.equal(j.plan.monthlyCredits, null);
    assert.equal(j.plan.status, 'trialing');
    assert.equal(j.credits.monthlyReported, false);
    assert.equal(j.credits.monthlyCredits, 0);
    assert.equal(j.credits.purchasedReported, true);
    assert.equal(j.credits.purchasedCredits, 1.5);
    assert.equal(j.credits.freeReported, false);
    assert.equal(j.credits.fiveHour.exceeded, true);
    assert.equal(j.credits.weekly, undefined, '未上报的窗口不出现（不是 0）');
    assert.equal(j.credits.all, undefined, '月额度上限未知时不臆造「全部」窗口');
    assert.equal(j.usage.totalCount, 0);
    assert.equal(j.usage.periodBasis, 'unreported');
    // 未知套餐在模型页应为 fail-open（detected=false）
    const models = await (await fetch(proxy.base + '/admin/api/models', { headers: auth })).json();
    assert.equal(models.plan.source, 'subscription');
    assert.equal(models.plan.detected, false);
    assert.equal(models.counts.available, models.counts.total);
  } finally { await proxy.kill(); await mock.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('账号详情：「全部」月额度池优先用 monthlyCreditsGranted；兼容 credits 内嵌 windowLimits；剩余为 0 时标记超限', async () => {
  const dir = mkdir({ apiKey: GOOD_KEY });
  const now = Date.now();
  const mock = await startAccountUpstream({
    payloads: {
      credits: {
        credits: {
          monthlyCredits: 0, monthlyCreditsGranted: 12, purchasedCredits: 0, freeCredits: 0, planId: 'individual-go',
          windowLimits: {
            fiveHour: { used: 1, cap: 3, exceeded: false, resetAt: now + 60_000 },
            weekly: { used: 2, cap: 6, exceeded: false, resetAt: now + 120_000 },
          },
        },
      },
      subscriptions: { data: { planId: 'individual-go-v1', status: 'active', currentPeriodStart: PLAN_START, currentPeriodEnd: PLAN_END } },
    },
  });
  const proxy = await startProxy({ upstreamPort: mock.port, cwd: dir, env: { CC_ADMIN_TOKEN: TOKEN } });
  try {
    const j = (await details(proxy)).body;
    assert.equal(j.credits.fiveHour.cap, 3, '兼容 windowLimits 位于 credits 对象内');
    assert.equal(j.credits.weekly.used, 2);
    assert.equal(j.credits.monthlyCreditsGranted, 12);
    assert.equal(j.credits.all.cap, 12, '服务端上报的 monthlyCreditsGranted 优先于套餐表');
    assert.equal(j.credits.all.used, 12);
    assert.equal(j.credits.all.exceeded, true);
    assert.equal(j.credits.all.resetAt, PLAN_END);
    const ov = await (await fetch(proxy.base + '/admin/api/overview', { headers: auth })).json();
    assert.equal(ov.account.credits.fiveHour.used, 1);
    assert.equal(ov.account.credits.weekly.cap, 6);
    assert.equal(ov.account.credits.all.cap, 12);
    assert.equal(ov.account.credits.all.exceeded, true);
  } finally { await proxy.kill(); await mock.close(); rmSync(dir, { recursive: true, force: true }); }
});
