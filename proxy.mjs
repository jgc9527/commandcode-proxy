#!/usr/bin/env node
/**
 * Command Code Proxy · CCP 控制台（v2）
 * 反代核心来自原 commandcode-proxy/proxy.mjs（逐段移植到 server/*.mjs），
 * 新增：管理面 /admin/api/*、遥测与日志环、WebUI 托管（/ui/）、单二进制嵌入。
 */
import http from 'node:http';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CFG, APP_VERSION, initRuntime, applyRuntime, MAX_BODY_SIZE, MAX_INFLIGHT, KEEPALIVE_TIMEOUT_MS, STREAM_IDLE_TIMEOUT_MS, NONSTREAM_IDLE_TIMEOUT_MS, UPSTREAM_RETRY_MAX, CLIENT_DRAIN_TIMEOUT_MS, WEB_SEARCH_TIMEOUT_MS, UPSTREAM_PROXY, CC_VERSION_PIN, rootDir, setRootDir } from './server/runtime.mjs';
import { log } from './server/logger.mjs';
import { handleChatCompletions } from './server/handlers-chat.mjs';
import { handleMessages } from './server/handlers-messages.mjs';
import { handleResponses } from './server/handlers-responses.mjs';
import { handleModels } from './server/handlers-models.mjs';
import { handleAdmin } from './server/admin/routes.mjs';
import { handleStatic, uiAvailable } from './server/admin/static.mjs';
import { sendJSON } from './server/http.mjs';
import { incInflight, decInflight, getInflight } from './server/state.mjs';
import { validateUpstreamProxy, redactProxyUrl, scheduleVersionRefresh } from './server/upstream.mjs';
import { initTelemetry, wrapHandler } from './server/telemetry-hooks.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
setRootDir(process.env.CCP_ROOT || __dirname);

// ── 运行时初始化（config.json + env + 首次生成 adminToken） ──
const { createdAdminToken } = initRuntime();
initTelemetry();

// 启动即校验 upstreamProxy：写错地址拒绝启动（原实现 process.exit(1)）
const proxyErr = validateUpstreamProxy();
if (proxyErr) {
  log('error', 'Invalid upstreamProxy, refusing to start', { error: proxyErr, value: redactProxyUrl(UPSTREAM_PROXY) });
  process.exit(1);
}
if (UPSTREAM_PROXY) log('info', 'Upstream requests will go through the configured proxy', { proxy: redactProxyUrl(UPSTREAM_PROXY) });
scheduleVersionRefresh();

function handleHealth(req, res) {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('OK');
}

const server = http.createServer(async (req, res) => {
  const host = req.headers.host || 'localhost';
  let url;
  try { url = new URL(req.url, `http://${host}`); } catch { sendJSON(res, 400, { error: { message: 'Bad URL', type: 'invalid_request_error' } }); return; }
  const pathname = url.pathname;

  // 管理面：不发 CORS 通配头
  if (pathname.startsWith('/admin/api/')) {
    try { await handleAdmin(req, res, url); return; }
    catch (e) { if (!res.headersSent) sendJSON(res, 500, { error: e.message }); return; }
  }

  // WebUI 静态（/ 与 /ui/*）：不发 CORS 通配
  if (pathname === '/' || pathname === '/ui' || pathname.startsWith('/ui/')) {
    try { if (await handleStatic(req, res, url)) return; } catch (e) { if (!res.headersSent) sendJSON(res, 500, { error: e.message }); return; }
    if (pathname === '/') { handleHealth(req, res); return; } // UI 未构建：保持旧行为 OK
    return;
  }

  // ── 以下为原有反代 API：保持 CORS 通配 ──
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  const isLiveness = pathname === '/health';
  if (!isLiveness && MAX_INFLIGHT > 0) {
    if (getInflight() >= MAX_INFLIGHT) {
      log('warn', 'In-flight limit reached, rejecting request', { maxInflight: MAX_INFLIGHT, inflight: getInflight(), path: pathname });
      sendJSON(res, 503, { error: { message: `Too many concurrent requests (limit ${MAX_INFLIGHT}), retry shortly`, type: 'server_busy' }, retry_after: 5 });
      return;
    }
    incInflight();
    let released = false;
    const release = () => { if (released) return; released = true; decInflight(); };
    res.once('finish', release); res.once('close', release);
  }

  try {
    if (pathname === '/v1/chat/completions' && req.method === 'POST') await wrapHandler('chat', handleChatCompletions)(req, res);
    else if (pathname === '/v1/messages' && req.method === 'POST') await wrapHandler('messages', handleMessages)(req, res);
    else if (pathname === '/v1/responses' && req.method === 'POST') await wrapHandler('responses', handleResponses)(req, res);
    else if (pathname === '/v1/models' && req.method === 'GET') await handleModels(req, res);
    else if (pathname === '/health') handleHealth(req, res);
    else sendJSON(res, 404, { error: { message: 'Not found', type: 'not_found' } });
  } catch (e) {
    log('error', 'Unhandled route error', { path: pathname, error: e.message });
    if (!res.headersSent) sendJSON(res, 500, { error: { message: e.message, type: 'internal_error' } });
  }
});

process.on('unhandledRejection', (reason) => {
  if (reason?.name === 'AbortError' || reason?.code === 'ABORT_ERR') log('info', 'Aborted request cleaned up');
  else log('error', 'Unhandled rejection', { message: reason?.message || String(reason), stack: reason?.stack?.split('\n')[0] });
});

server.keepAliveTimeout = KEEPALIVE_TIMEOUT_MS;
server.headersTimeout = KEEPALIVE_TIMEOUT_MS + 1000;

server.listen(CFG.port, CFG.host, async () => {
  const ui = await uiAvailable();
  log('info', 'CC Proxy started', {
    url: `http://${CFG.host}:${CFG.port}`,
    version: APP_VERSION,
    api: CFG.apiBase,
    models: 'dynamic',
    ccVersion: CC_VERSION_PIN || '(auto)',
    zdr: CFG.zdr ? 'enabled' : 'off',
    emptySystemPlaceholder: CFG.emptySystemPlaceholder ? 'on' : 'off',
    webSearch: CFG.webSearch ? `on (${WEB_SEARCH_TIMEOUT_MS}ms)` : 'off',
    logFile: CFG.logFile || '(console only)',
    logLevel: CFG.logLevel,
    clientDrainTimeout: CLIENT_DRAIN_TIMEOUT_MS > 0 ? `${CLIENT_DRAIN_TIMEOUT_MS}ms` : 'disabled',
    keepAliveTimeout: `${KEEPALIVE_TIMEOUT_MS}ms (反代侧 keepalive_timeout 必须小于它)`,
    keepAliveTimeoutMs: KEEPALIVE_TIMEOUT_MS,
    idleTimeouts: `stream ${STREAM_IDLE_TIMEOUT_MS}ms / nonstream ${NONSTREAM_IDLE_TIMEOUT_MS}ms`,
    maxInflight: MAX_INFLIGHT > 0 ? `${MAX_INFLIGHT} (global, /health exempt)` : 'unlimited (CC_MAX_INFLIGHT=0)',
    upstreamProxy: redactProxyUrl(UPSTREAM_PROXY),
    upstreamRetry: UPSTREAM_RETRY_MAX > 0 ? `${UPSTREAM_RETRY_MAX} retries, base ${CFG.upstreamRetryBaseMs}ms (only before first byte)` : 'disabled',
    fingerprint: `derived from API key (salt: ${CFG.fingerprintSalt ? 'set' : 'unset'})`,
    ui: ui ? `http://${CFG.host === '0.0.0.0' ? '127.0.0.1' : CFG.host}:${CFG.port}/ui/ (${ui.source}${ui.build ? ', build ' + ui.build : ''})` : 'not built (npm run build:ui)',
    admin: 'token configured' + (createdAdminToken ? ' (generated on first run, saved to config.json)' : ''),
  });
  if (createdAdminToken) {
    // 首次启动只打印一次，方便本机取用；之后不回显
    log('info', 'Admin token generated', { hint: 'see config.json → adminToken (or set CC_ADMIN_TOKEN)' });
  }
  const bodyCapMB = Math.round(MAX_BODY_SIZE / 1048576);
  if (bodyCapMB * 5.5 >= 500) log('warn', 'Request body limit implies high per-request worst-case memory', { maxBodyMB: bodyCapMB, worstCaseRSSPerRequestMB: Math.round(bodyCapMB * 5.5) });
});
