/**
 * 管理面 API（/admin/api/*）。
 *  - 不发 CORS 通配头，只服务同源；
 *  - 除 session 登录接口外全部要求已认证；
 *  - 不回显完整密钥 / 管理令牌 / 代理凭据。
 */
import { CFG, APP_VERSION, configSnapshot, updateConfig, configSource, DEFAULTS, FIELD_META, rootDir } from '../runtime.mjs';
import { log, queryLogs, exportLogs, subscribeLogs, ringSeqNow, RING_CAP } from '../logger.mjs';
import { queryRequests, getRequest, subscribeRequests, requestCount, windowStats } from '../telemetry.mjs';
import { getInflight, getConsecutiveTimeouts, upstreamRetryStats } from '../state.mjs';
import { keyStateList, resetKeyState, clearKeyStates } from '../keystore.mjs';
import { getCCVersion, getVersionState, redactProxyUrl, validateUpstreamProxy } from '../upstream.mjs';
import { getModelCatalog, refreshModelsNow, fetchModels } from '../handlers-models.mjs';
import { MODELS } from '../models-builtin.mjs';
import { login, logout, isAuthed, sessionCookie, clearCookie, clientIp, sameOrigin, parseCookies } from './auth.mjs';
import { sendJSON } from '../http.mjs';

import { consecutiveTimeouts } from '../state.mjs';
const STARTED_AT = Date.now();
let sseClients = 0;
const MAX_SSE = 32;

function maskKey(k) { return k ? k.slice(0, 8) + '…' + k.slice(-2) : ''; }

function overviewPayload() {
  const ws = windowStats();
  const cat = getModelCatalog();
  const vs = getVersionState();
  const proxyErr = validateUpstreamProxy();
  return {
    ts: Date.now(),
    version: APP_VERSION,
    uptimeMs: Date.now() - STARTED_AT,
    rssMB: Math.round(process.memoryUsage().rss / 1048576),
    inflight: getInflight(),
    maxInflight: CFG.maxInflight || 0,
    rps: ws.rps,
    rpm: ws.rpm,
    req1m: ws.req1m,
    errorRate1m: ws.errorRate1m,
    p50Ms: ws.p50Ms,
    spark: ws.spark,
    retry: { rewinds: upstreamRetryStats.rewinds, recovered: upstreamRetryStats.recovered },
    consecutiveTimeouts: getConsecutiveTimeouts(),
    upstream: {
      base: CFG.apiBase,
      host: (() => { try { return new URL(CFG.apiBase).host; } catch { return CFG.apiBase; } })(),
      version: getCCVersion(),
      versionSource: vs.source || (vs.pinned ? 'pinned' : null),
      versionCheckedAt: vs.lastCheckedAt,
      versionError: vs.lastError,
      ok: !proxyErr && !vs.lastError,
      proxy: UPSTREAM_PROXY_LABEL(),
    },
    models: {
      count: cat ? cat.models.length : MODELS.length,
      version: cat ? cat.version : null,
      source: cat ? 'provider' : (CFG.useProviderModels ? 'builtin' : 'builtin-off'),
      fetchedAt: cat ? cat.fetchedAt : null,
      refreshIntervalMs: CFG.modelRefreshIntervalMs,
    },
    requests: requestCount(),
    keys: keyStateList().length,
    webSearch: !!CFG.webSearch,
    zdr: !!CFG.zdr,
    logLevel: CFG.logLevel,
  };
}
function UPSTREAM_PROXY_LABEL() { return CFG.upstreamProxy ? redactProxyUrl(CFG.upstreamProxy) : '直连'; }

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size > 1024 * 1024) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(new Error('Invalid JSON body')); } });
    req.on('error', reject);
  });
}

function sseWrite(res, event, data) {
  try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch { /* client gone */ }
}

/**
 * 处理 /admin/api/*。返回 true 表示已处理。
 */
export async function handleAdmin(req, res, url) {
  const path = url.pathname;
  const method = req.method;

  // 管理面不发 CORS 通配头（客户端可能已带，这里不覆盖为 *，也不要让浏览器把跨站请求当同源）
  res.setHeader('Cache-Control', 'no-store');

  // ── 登录 / 会话（无需认证） ──
  if (path === '/admin/api/session') {
    if (method === 'POST') {
      if (!sameOrigin(req)) { sendJSON(res, 403, { error: '跨站请求被拒绝' }); return true; }
      const body = await readJson(req).catch(() => ({}));
      const r = login(body.token, clientIp(req));
      if (!r.ok) { log('warn', 'Admin login failed', { ip: clientIp(req) }); sendJSON(res, r.status, { error: r.error }); return true; }
      res.setHeader('Set-Cookie', sessionCookie(r.sid));
      log('info', 'Admin login', { ip: clientIp(req) });
      sendJSON(res, 200, { ok: true });
      return true;
    }
    if (method === 'GET') {
      sendJSON(res, 200, { authenticated: isAuthed(req), version: APP_VERSION, startedAt: STARTED_AT, uiBuild: process.env.CCP_UI_BUILD || '' });
      return true;
    }
    if (method === 'DELETE') {
      logout(req);
      res.setHeader('Set-Cookie', clearCookie());
      sendJSON(res, 200, { ok: true });
      return true;
    }
    sendJSON(res, 405, { error: 'Method Not Allowed' });
    return true;
  }

  // 其余全部需要认证
  if (!isAuthed(req)) { sendJSON(res, 401, { error: '未登录或会话已过期' }); return true; }
  const mutating = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
  if (mutating && !sameOrigin(req)) { sendJSON(res, 403, { error: '跨站请求被拒绝' }); return true; }

  try {
    if (path === '/admin/api/overview' && method === 'GET') {
      sendJSON(res, 200, overviewPayload());
      return true;
    }
    if (path === '/admin/api/events' && method === 'GET') {
      if (sseClients >= MAX_SSE) { sendJSON(res, 503, { error: 'SSE 连接数已满' }); return true; }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
      });
      res.write(': connected\n\n');
      sseClients++;
      let closed = false;
      let logUnsub = null, reqUnsub = null, metricsTimer = null, hbTimer = null;
      const send = (evt, data) => { if (!closed) sseWrite(res, evt, data); };
      logUnsub = subscribeLogs((entry) => send('log', entry));
      reqUnsub = subscribeRequests((entry) => send('request', entry));
      metricsTimer = setInterval(() => send('metrics', overviewPayload()), 1000);
      hbTimer = setInterval(() => { if (!closed) { try { res.write(': keepalive\n\n'); } catch { /* gone */ } } }, 15000);
      const cleanup = () => {
        if (closed) return;
        closed = true; sseClients--;
        logUnsub && logUnsub(); reqUnsub && reqUnsub();
        clearInterval(metricsTimer); clearInterval(hbTimer);
      };
      req.on('close', cleanup); res.on('close', cleanup); res.on('error', cleanup);
      return true;
    }
    if (path === '/admin/api/requests' && method === 'GET') {
      const q = url.searchParams;
      sendJSON(res, 200, { items: queryRequests({
        protocol: q.get('protocol') || undefined, outcome: q.get('outcome') || undefined,
        model: q.get('model') || undefined, q: q.get('q') || undefined,
        before: q.get('before') || undefined, limit: Math.min(500, Number(q.get('limit')) || 100),
      }) });
      return true;
    }
    const mReq = path.match(/^\/admin\/api\/requests\/([A-Za-z0-9_]+)$/);
    if (mReq && method === 'GET') {
      const r = getRequest(mReq[1]);
      if (!r) { sendJSON(res, 404, { error: '请求记录不存在（可能已被环形缓冲淘汰）' }); return true; }
      sendJSON(res, 200, r);
      return true;
    }
    if (path === '/admin/api/keys' && method === 'GET') {
      sendJSON(res, 200, { items: keyStateList(), maxInflight: CFG.maxInflight || 0 });
      return true;
    }
    const mKey = path.match(/^\/admin\/api\/keys\/([a-f0-9]{8,16})$/);
    if (mKey && method === 'DELETE') {
      const r = resetKeyState(mKey[1]);
      if (!r.ok) { sendJSON(res, 404, { error: '未找到该密钥状态' }); return true; }
      log('info', 'Key state reset via admin', { keyPrefix: r.key });
      sendJSON(res, 200, { ok: true });
      return true;
    }
    if (path === '/admin/api/models' && method === 'GET') {
      const cat = getModelCatalog();
      const models = cat ? cat.models : MODELS;
      sendJSON(res, 200, {
        source: cat ? 'provider' : (CFG.useProviderModels ? 'builtin' : 'builtin'),
        version: cat ? cat.version : null,
        fetchedAt: cat ? cat.fetchedAt : null,
        refreshIntervalMs: CFG.modelRefreshIntervalMs,
        useProviderModels: CFG.useProviderModels,
        error: null,
        models,
      });
      return true;
    }
    if (path === '/admin/api/models/refresh' && method === 'POST') {
      let apiKey = null;
      try { apiKey = getApiKeyFromReq(req); } catch { /* ignore */ }
      let err = null;
      try { await refreshModelsNow(apiKey); } catch (e) { err = e.message; }
      const cat = getModelCatalog();
      sendJSON(res, 200, { ok: !err, error: err, source: cat ? 'provider' : 'builtin', version: cat ? cat.version : null, fetchedAt: cat ? cat.fetchedAt : null, count: cat ? cat.models.length : MODELS.length });
      return true;
    }
    if (path === '/admin/api/config' && method === 'GET') {
      sendJSON(res, 200, configSnapshot());
      return true;
    }
    if (path === '/admin/api/config' && method === 'PUT') {
      const body = await readJson(req).catch(() => null);
      if (!body || typeof body !== 'object') { sendJSON(res, 400, { error: '需要 JSON 对象' }); return true; }
      // 先校验，再应用
      const result = updateConfig(body);
      if (result.fingerprintChanged) clearKeyStates();
      if (result.ok) {
        const changed = Object.keys(result.applied).filter((k) => k !== 'adminToken');
        if (changed.length) log('info', 'Config updated via admin', { fields: changed });
      }
      sendJSON(res, result.ok ? 200 : 400, result);
      return true;
    }
    if (path === '/admin/api/logs' && method === 'GET') {
      const q = url.searchParams;
      sendJSON(res, 200, {
        items: queryLogs({ level: q.get('level') || undefined, limit: Math.min(1000, Number(q.get('limit')) || 200), before: q.get('before') ? Number(q.get('before')) : undefined }),
        seq: ringSeqNow(), cap: RING_CAP, level: CFG.logLevel,
      });
      return true;
    }
    if (path === '/admin/api/logs/download' && method === 'GET') {
      const level = url.searchParams.get('level') || 'all';
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': `attachment; filename="ccp-logs-${new Date().toISOString().replace(/[:.]/g, '-')}.txt"`,
      });
      res.end(exportLogs({ level }));
      return true;
    }
    sendJSON(res, 404, { error: 'Not found' });
    return true;
  } catch (e) {
    log('error', 'Admin API error', { path, method, error: e.message });
    sendJSON(res, 500, { error: e.message || 'internal error' });
    return true;
  }
}

/** 刷新模型时可从管理请求的 cookie 之外没有 key，回落到 config.json 的 apiKey。 */
function getApiKeyFromReq(req) {
  const auth = req.headers.authorization || '';
  const m = auth.match(/user_[a-zA-Z0-9_-]+/);
  if (m) return m[0];
  return CFG.apiKey || null;
}
