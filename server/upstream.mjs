/**
 * 上游：CC CLI 版本跟随、HTTP(S) 代理隧道 fetch、forwardToCC。
 */
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { Readable } from 'node:stream';
import { CFG, DEVICE_PROFILE, UPSTREAM_PROXY, CC_VERSION_PIN, CC_VERSION_REFRESH_MS, CC_VERSION_URLS } from './runtime.mjs';
import { log } from './logger.mjs';
import { slugifyProjectPath, generateTraceparent, isWireUuid } from './util.mjs';
import { getSessionId } from './envelope.mjs';

const CC_FALLBACK_VERSION = '1.96.2';
const CC_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
let CC_VERSION = CC_FALLBACK_VERSION;
/** 版本状态（管理面展示用） */
const versionState = { version: CC_VERSION, previous: null, source: null, lastCheckedAt: null, lastError: null, pinned: false };
export function getCCVersion() { return CC_VERSION; }
export function getVersionState() { return { ...versionState, refreshIntervalMs: CC_VERSION_REFRESH_MS, pinned: !!CC_VERSION_PIN }; }

async function fetchLatestCCVersion() {
  let lastError = null;
  for (const url of CC_VERSION_URLS) {
    try {
      const res = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(10000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const pkg = await res.json();
      const latest = typeof pkg?.version === 'string' ? pkg.version.trim() : '';
      if (!CC_VERSION_RE.test(latest)) throw new Error(`invalid version: ${JSON.stringify(pkg?.version)}`);
      return { latest, url };
    } catch (e) { lastError = e; }
  }
  throw lastError || new Error('no version endpoints configured');
}

let refreshInFlight = null;
export function refreshCCVersion() {
  if (CC_VERSION_PIN || CC_VERSION_REFRESH_MS === 0) return Promise.resolve();
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = fetchLatestCCVersion().then(({ latest, url }) => {
    const previous = CC_VERSION;
    CC_VERSION = latest;
    versionState.previous = previous; versionState.version = latest; versionState.source = url;
    versionState.lastCheckedAt = Date.now(); versionState.lastError = null; versionState.pinned = false;
    if (latest !== previous) log('info', 'CC CLI version updated from npm', { version: latest, previous, source: url });
    else log('info', 'CC CLI version is current', { version: latest, source: url });
  }).catch((e) => {
    versionState.lastCheckedAt = Date.now(); versionState.lastError = e?.message || String(e);
    log('warn', 'CC version fetch failed, keeping current', { version: CC_VERSION, error: versionState.lastError });
  }).finally(() => { refreshInFlight = null; });
  return refreshInFlight;
}

let versionTimer = null;
/** 按当前配置重排版本刷新：pin → 固定；refresh 0 → 关闭；否则定时。配置变更后调用。 */
export function scheduleVersionRefresh() {
  if (versionTimer) { clearInterval(versionTimer); versionTimer = null; }
  if (CC_VERSION_PIN) {
    CC_VERSION = CC_VERSION_PIN;
    versionState.version = CC_VERSION; versionState.pinned = true; versionState.source = 'pinned';
    log('info', 'CC CLI version pinned by CC_VERSION', { version: CC_VERSION });
    return;
  }
  versionState.pinned = false;
  if (CC_VERSION_REFRESH_MS > 0) {
    refreshCCVersion();
    versionTimer = setInterval(refreshCCVersion, CC_VERSION_REFRESH_MS);
    versionTimer.unref?.();
  }
}

// ── 上游 HTTP(S) 代理（issue #18）────────────────────
const PROXY_CONNECT_TIMEOUT_MS = 15000;

// 代理 URL 可能带 user:pass —— 任何日志/错误消息都只允许出现 host:port。
// （README 承诺「隐私保护日志」，把口令打进启动横幅是直接违反。）
function redactProxyUrl(raw) {
  if (!raw) return '(direct)';
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.hostname}${u.port ? ':' + u.port : ''}`;
  } catch {
    return '(invalid upstreamProxy)';
  }
}

function parseProxyUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    // 不回显原串：里面可能就是口令
    throw new Error('upstreamProxy is not a valid URL (expected http://host:port)');
  }
  if (u.protocol !== 'http:') {
    throw new Error(`upstreamProxy only supports http:// (CONNECT) proxies, got ${u.protocol}//`);
  }
  const auth = u.username
    ? 'Basic ' + Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64')
    : null;
  return { host: u.hostname, port: Number.parseInt(u.port || '80', 10), auth };
}


/** Response 的 headers 需要字符串值；node 的 set-cookie 是数组，展开为多行。 */
function headersToInit(raw) {
  const out = [];
  for (const [k, v] of Object.entries(raw)) {
    if (Array.isArray(v)) { for (const item of v) out.push([k, String(item)]); }
    else if (v !== undefined) out.push([k, String(v)]);
  }
  return out;
}

/** 经 HTTP 代理发上游请求，返回与 fetch 兼容的 Response（.ok/.status/.text()/.body）。 */
async function proxyFetch(urlStr, options = {}) {
  const proxy = parseProxyUrl(UPSTREAM_PROXY);
  const u = new URL(urlStr);
  const isTls = u.protocol === 'https:';
  const port = Number.parseInt(u.port || (isTls ? '443' : '80'), 10);
  const target = `${u.hostname}:${port}`;
  const { signal, body } = options;
  const onAbort = (fn) => { if (signal) signal.addEventListener('abort', fn, { once: true }); };

  // 1. CONNECT 隧道 —— 代理只做裸字节转发，TLS 由本端端到端完成
  const rawSocket = await new Promise((resolve, reject) => {
    const connectReq = http.request({
      host: proxy.host,
      port: proxy.port,
      method: 'CONNECT',
      path: target,
      headers: { Host: target, ...(proxy.auth ? { 'Proxy-Authorization': proxy.auth } : {}) },
      timeout: PROXY_CONNECT_TIMEOUT_MS,
    });
    connectReq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`upstream proxy CONNECT ${target} failed: HTTP ${res.statusCode}`));
        return;
      }
      resolve(socket);
    });
    connectReq.on('timeout', () => connectReq.destroy(new Error('upstream proxy CONNECT timeout')));
    connectReq.on('error', reject);
    onAbort(() => { try { connectReq.destroy(); } catch {} });
    connectReq.end();
  });

  // 2. 隧道上做 TLS（证书按目标主机名校验，不做任何降级）
  let socket = rawSocket;
  if (isTls) {
    socket = tls.connect({ socket: rawSocket, servername: u.hostname });
    await new Promise((resolve, reject) => {
      socket.once('secureConnect', resolve);
      socket.once('error', reject);
      onAbort(() => { try { socket.destroy(); } catch {} });
    });
  }

  // 3. 复用隧道 socket 发请求
  return await new Promise((resolve, reject) => {
    const mod = isTls ? https : http;
    const req = mod.request({
      host: u.hostname,
      port,
      path: u.pathname + u.search,
      method: options.method || 'GET',
      headers: options.headers || {},
      createConnection: () => socket,
    }, (res) => {
      // 204/205/304 按规范不允许带 body，Response 构造器会直接抛 —— 这两个状态必须传 null，
      // 同时把连接排空，避免隧道 socket 悬着。
      const nullBodyStatus = res.statusCode === 204 || res.statusCode === 205 || res.statusCode === 304;
      if (nullBodyStatus) { try { res.resume(); } catch {} }
      resolve(new Response(nullBodyStatus ? null : Readable.toWeb(res), {
        status: res.statusCode,
        statusText: res.statusMessage,
        headers: headersToInit(res.headers),
      }));
    });
    req.on('error', reject);
    onAbort(() => { try { req.destroy(); } catch {} });
    if (body !== undefined && body !== null) req.write(body);
    req.end();
  });
}

/** 上游请求入口：配了代理走隧道，否则用原生 fetch（默认路径行为完全不变）。 */
function upstreamFetch(urlStr, options) {
  return UPSTREAM_PROXY ? proxyFetch(urlStr, options) : fetch(urlStr, options);
}


async function forwardToCC(body, apiKey, incomingHeaders = {}, signal, promptCacheKey) {
  const url = `${CFG.apiBase}/v1/generate`;
  const traceparent = generateTraceparent();
  const sessionId = getSessionId(incomingHeaders, apiKey, promptCacheKey, body);
  // CLI 的 toWireThreadId：只有合法 UUID 才放进信封，否则整个键省略。
  // 同时按 CLI 的键顺序重排：config, memory, taste, skills, permissionMode, threadId, mode, params
  if (isWireUuid(sessionId)) {
    const ordered = {};
    for (const k of ['config', 'memory', 'taste', 'skills', 'permissionMode']) ordered[k] = body[k];
    ordered.threadId = sessionId;
    for (const k of ['mode', 'promptCache', 'params']) if (k in body) ordered[k] = body[k];
    body = ordered;
  }

  // 与 CLI 的 buildCommandAuthHeaders 对齐：没有 x-co-flag；User-Agent 固定 "cli"
  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': 'cli',
    'x-command-code-version': getCCVersion(),
    'x-cli-environment': 'production',
    'x-cli-surface': 'cli',
    'x-project-slug': slugifyProjectPath(DEVICE_PROFILE.projectDir),
    'x-taste-learning': 'false',
    'x-session-id': sessionId,
    'Authorization': `Bearer ${apiKey}`,
    'traceparent': traceparent,
  };

  if (CFG.zdr || incomingHeaders['x-cmd-zdr'] === '1') {
    headers['x-cmd-zdr'] = '1';
  }

  const response = await upstreamFetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal,
  });

  return response;
}

export { upstreamFetch, proxyFetch, parseProxyUrl, redactProxyUrl, forwardToCC, validateUpstreamProxy };

/** 启动即校验：写错的代理地址拒绝启动（原实现 process.exit(1)）。返回错误消息或 null。 */
function validateUpstreamProxy() {
  if (!UPSTREAM_PROXY) return null;
  try { parseProxyUrl(UPSTREAM_PROXY); } catch (e) {
    return e.message;
  }
  return null;
}
