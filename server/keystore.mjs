/**
 * 每 Key 状态（fingerprint + 初始化节流）+ 初始化预请求。
 */
import crypto from 'node:crypto';
import { CFG, DEVICE_PROFILE, UPSTREAM_PROXY, CC_VERSION_URLS } from './runtime.mjs';
import { log } from './logger.mjs';
import { generateFingerprint } from './fingerprint.mjs';
import { upstreamFetch } from './upstream.mjs';
import { getCCVersion } from './upstream.mjs';

// ── 每 Key 独立状态（fingerprint + 初始化节流） ──
// 指纹现在是确定性派生的，所以这个 Map 只是缓存：淘汰它不会改变该 key 的设备身份，
// 只是下次多算一次 HMAC。淘汰按「空闲」而非「session 过期」判定，
// 这样活跃 key 的 nextInitAt 不会被重置（否则会重复发送指纹/lifecycle 预请求）。
export const KEY_STATE_IDLE_MS = 24 * 60 * 60 * 1000; // 24h 未活动即淘汰
export const keyStateStore = new Map(); // apiKey → { fingerprint, nextInitAt, lastSeen }

export function getOrCreateKeyState(apiKey) {
  let state = keyStateStore.get(apiKey);
  if (!state) {
    state = {
      fingerprint: generateFingerprint(apiKey),
      nextInitAt: 0,
      lastSeen: 0,
    };
    keyStateStore.set(apiKey, state);
    log('info', 'Fingerprint derived for key', {
      keyPrefix: apiKey.slice(0, 8),
      thumbmark: state.fingerprint.thumbmark.slice(0, 12),
    });
  }
  state.lastSeen = Date.now();
  return state;
}

// 空闲淘汰：纯内存卫生，不影响设备身份（见上）
setInterval(() => {
  const now = Date.now();
  let evicted = 0;
  for (const [key, state] of keyStateStore) {
    if (now - state.lastSeen > KEY_STATE_IDLE_MS) { keyStateStore.delete(key); evicted++; }
  }
  if (evicted > 0) log('info', 'Key state evicted (idle)', { evicted, remaining: keyStateStore.size });
}, 60 * 60 * 1000); // 每小时

// ── 初始化预请求（fingerprint + lifecycle，首次 + 每 8h+2h 抖动） ────
const INIT_REFRESH_MS = 8 * 60 * 60 * 1000;    // 8h
const INIT_JITTER_MS  = 2 * 60 * 60 * 1000;    // 2h 抖动

export async function ensureInitialized(apiKey, signal) {
  const state = getOrCreateKeyState(apiKey);
  const now = Date.now();
  if (now < state.nextInitAt) return;

  try {
    // 并行发两个预请求
    const headers = {
      'Content-Type': 'application/json',
      // 官方 CLI 的指纹预请求与生成请求共用同一个 header 常量表（lb = vy = "cli"），
      // 因此预请求同样是 User-Agent: cli。此前只有 forwardToCC 设了它，
      // 预请求走 Node 默认的 "node" —— 同一账号的指纹注册与生成请求来自两种 UA，
      // 是可直接观测的破绽。
      'User-Agent': 'cli',
      'x-cli-environment': 'production',
      'x-cli-surface': 'cli',
      'Authorization': `Bearer ${apiKey}`,
      'x-command-code-version': getCCVersion(),
      ...(CFG.zdr ? { 'x-cmd-zdr': '1' } : {}),
    };
    const fingerprint = state.fingerprint || {};

    await Promise.all([
      upstreamFetch(`${CFG.apiBase}/v1/fingerprint/record`, {
        method: 'POST', headers, signal,
        body: JSON.stringify(fingerprint),
      }).then(r => {
        if (!r.ok) log('warn', 'Fingerprint record failed', { status: r.status });
        else log('info', 'Fingerprint recorded');
      }).catch(e => {
        if (e.name !== 'AbortError') log('warn', 'Fingerprint record error', { error: e.message });
      }),

      upstreamFetch(`${CFG.apiBase}/v1/lifecycle-events`, {
        method: 'POST', headers, signal,
        body: JSON.stringify({
          eventType: 'cli_session_exists',
          metadata: {
            sessionId: `sess_${crypto.randomBytes(8).toString('hex')}`,
            cliVersion: getCCVersion(),
            mode: CFG.cliSessionMode || 'interactive',
            os: `${fingerprint.components.platform}-${fingerprint.components.arch}`,
          },
        }),
      }).then(r => {
        if (!r.ok) log('warn', 'Lifecycle event failed', { status: r.status });
        else log('info', 'Lifecycle event sent');
      }).catch(e => {
        if (e.name !== 'AbortError') log('warn', 'Lifecycle event error', { error: e.message });
      }),
    ]);

    // 成功：8h + 2h 随机抖动
    const jitter = Math.floor(Math.random() * INIT_JITTER_MS);
    state.nextInitAt = Date.now() + INIT_REFRESH_MS + jitter;
    log('info', 'Fingerprint/lifecycle next refresh', { nextIn: `${(INIT_REFRESH_MS + jitter) / 3600000}h` });
  } catch (e) {
    if (e.name !== 'AbortError') log('warn', 'Fingerprint/lifecycle refresh error, will retry next request', { error: e.message });
  }
}


/** 管理面用：掩码列表。 */
export function keyStateList() {
  const now = Date.now();
  const out = [];
  for (const [key, st] of keyStateStore) {
    const f = st.fingerprint || {};
    const comp = f.components || {};
    out.push({
      keyMask: key.slice(0, 8) + '…' + key.slice(-2),
      keyHash: crypto.createHash('sha256').update(key).digest('hex').slice(0, 12),
      thumbmark: (f.thumbmark || '').slice(0, 12),
      thumbmarkFull: f.thumbmark || '',
      components: comp,
      initialized: st.nextInitAt > 0,
      nextInitAt: st.nextInitAt || null,
      lastSeen: st.lastSeen || null,
      nextInitInMs: st.nextInitAt ? Math.max(0, st.nextInitAt - now) : null,
    });
  }
  return out.sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0));
}
export function resetKeyState(keyHash) {
  for (const [key, st] of keyStateStore) {
    if (crypto.createHash('sha256').update(key).digest('hex').slice(0, 12) === keyHash) {
      keyStateStore.delete(key);
      return { ok: true, key: key.slice(0, 8) + '…' };
    }
  }
  return { ok: false };
}
export function clearKeyStates() { keyStateStore.clear(); }
