// 账号相关测试共用的 mock 上游：/v1/whoami、/v1/billing/credits、/v1/billing/subscriptions、/v1/usage/summary。
// 其它路径返回 false，交回 startMockUpstream 的默认 NDJSON 响应（供 /v1/generate 等既有流程使用）。
import { startMockUpstream } from './helpers.mjs';

export const GOOD_KEY = 'user_goodkey123456';
export const PLAN_START = Date.parse('2026-12-08T00:00:00Z');
export const PLAN_END = Date.parse('2027-01-08T00:00:00Z');

export function defaultAccountPayloads(now = Date.now()) {
  return {
    whoami: { success: true, user: { id: 'krun3533ttp9', name: 'Alice', userName: 'alice', email: 'alice@example.com' }, org: { id: 'org_test' } },
    credits: {
      credits: { monthlyCredits: 9.7, purchasedCredits: 0, freeCredits: 0, planId: 'individual-go' },
      windowLimits: {
        fiveHour: { used: 0, cap: 3, exceeded: false, resetAt: now + 3600_000 },
        weekly: { used: 0.5, cap: 6, exceeded: false, resetAt: now + 86400_000 },
      },
    },
    subscriptions: { data: { planId: 'individual-go-v1', status: 'active', currentPeriodStart: PLAN_START, currentPeriodEnd: PLAN_END } },
    periodUsage: { totalCount: 12, totalCost: 0.3, successRate: 91.67, completedCount: 11, failedCount: 1, totalTokensIn: 1200, totalTokensOut: 600, totalCredits: 0.3, periodBasis: 'subscription', periodStart: PLAN_START },
    todayUsage: { totalCount: 2, totalCost: 0.02, successRate: 100, completedCount: 2, failedCount: 0, totalTokensIn: 100, totalTokensOut: 50, totalCredits: 0.02, periodBasis: 'local_day' },
  };
}

/**
 * opts.payloads：覆盖默认响应体（credits / subscriptions / whoami / periodUsage / todayUsage）
 * opts.validKeys：允许的 API 密钥（默认只有 GOOD_KEY）
 * opts.down：{ '/v1/usage/summary': 503 } 让某个路由返回指定状态码
 * opts.raw：若为 true，原样返回 payload（不注入 periodStart）
 */
export async function startAccountUpstream(opts = {}) {
  const state = { ...defaultAccountPayloads(), ...(opts.payloads || {}), validKeys: opts.validKeys || [GOOD_KEY] };
  const mock = await startMockUpstream({
    onRequest: async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const route = url.pathname;
      const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); return true; };
      const key = (req.headers.authorization || '').replace(/^Bearer\s+/, '');
      if (route === '/v1/whoami') {
        if (!state.validKeys.includes(key)) return json(401, { success: false, error: { code: 'UNAUTHORIZED', status: 401 } });
        if (opts.whoamiStatus && opts.whoamiStatus !== 200) return json(opts.whoamiStatus, { error: 'whoami down' });
        return json(200, typeof state.whoami === 'function' ? state.whoami(key) : state.whoami);
      }
      if (!['/v1/billing/credits', '/v1/billing/subscriptions', '/v1/usage/summary'].includes(route)) return false;
      if (!state.validKeys.includes(key)) return json(401, { error: { code: 'UNAUTHORIZED', status: 401 } });
      const downStatus = (opts.down || {})[route];
      if (downStatus) return json(downStatus, { error: 'down' });
      if (route === '/v1/billing/credits') return json(200, state.credits);
      if (route === '/v1/billing/subscriptions') return json(200, state.subscriptions);
      // /v1/usage/summary：按 since 区分「账期」与「今日」
      const since = url.searchParams.get('since');
      const subStart = state.subscriptions?.data?.currentPeriodStart;
      const planStartMs = typeof subStart === 'number' ? subStart : Date.parse(subStart || '');
      const sinceMs = since ? Date.parse(since) : NaN;
      const isPeriodRequest = !since || (Number.isFinite(sinceMs) && Number.isFinite(planStartMs) && sinceMs === planStartMs);
      if (isPeriodRequest) {
        return json(200, typeof state.periodUsage === 'function' ? state.periodUsage(url) : state.periodUsage);
      }
      const today = typeof state.todayUsage === 'function' ? state.todayUsage(url, sinceMs) : state.todayUsage;
      // 参考实现要求服务端回显的 periodStart 与请求的今日起点完全一致才采纳今日数据
      return json(200, opts.noEchoPeriodStart ? today : { ...today, periodStart: sinceMs });
    },
  });
  return { ...mock, state };
}
