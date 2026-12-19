/**
 * 管理面鉴权：单管理员令牌（CFG.adminToken）→ 会话 Cookie（HttpOnly / SameSite=Strict）。
 * 同时接受 Authorization: Bearer <adminToken>（脚本用）。
 */
import crypto from 'node:crypto';
import { CFG } from '../runtime.mjs';

const COOKIE_NAME = 'ccp_session';
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const sessions = new Map(); // sid -> { expiresAt }
const loginAttempts = new Map(); // ip -> { count, resetAt }

function sha256(s) { return crypto.createHash('sha256').update(String(s)).digest(); }

/** 常量时间比较。 */
export function tokenMatches(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  return crypto.timingSafeEqual(sha256(a), sha256(b));
}

export function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie;
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i === -1) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

export function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd) return fwd.split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

function pruneSessions() {
  const now = Date.now();
  for (const [sid, s] of sessions) if (s.expiresAt <= now) sessions.delete(sid);
}

/** 尝试登录：限速 + 校验。成功返回 { ok:true, sid } 并注册会话。 */
export function login(token, ip) {
  const now = Date.now();
  const att = loginAttempts.get(ip);
  if (att && att.resetAt > now && att.count >= 10) {
    return { ok: false, status: 429, error: '尝试过于频繁，请 1 分钟后再试' };
  }
  if (!tokenMatches(token, CFG.adminToken)) {
    const cur = att && att.resetAt > now ? att : { count: 0, resetAt: now + 60_000 };
    cur.count++;
    loginAttempts.set(ip, cur);
    return { ok: false, status: 401, error: '令牌不正确。' };
  }
  loginAttempts.delete(ip);
  pruneSessions();
  const sid = crypto.randomBytes(24).toString('hex');
  sessions.set(sid, { expiresAt: now + SESSION_TTL_MS });
  return { ok: true, sid };
}

export function logout(req) {
  const sid = parseCookies(req)[COOKIE_NAME];
  if (sid) sessions.delete(sid);
}

export function sessionCookie(sid) {
  return `${COOKIE_NAME}=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`;
}
export function clearCookie() {
  return `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
}

/** 请求是否已认证（Cookie 会话 或 Bearer adminToken）。 */
export function isAuthed(req) {
  const sid = parseCookies(req)[COOKIE_NAME];
  if (sid) {
    const s = sessions.get(sid);
    if (s && s.expiresAt > Date.now()) return true;
    if (s) sessions.delete(sid);
  }
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ') && tokenMatches(auth.slice(7).trim(), CFG.adminToken)) return true;
  return false;
}

/** 同源校验：改了 Origin 的跨站写请求一律拒绝。 */
export function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // 非浏览器客户端（curl / 脚本）不带 Origin
  try {
    const o = new URL(origin);
    const host = req.headers.host || '';
    return o.host === host;
  } catch { return false; }
}

/** 没有管理员令牌时（理论上不会发生：启动会生成）——拒绝一切登录。 */
export function adminTokenSet() { return !!CFG.adminToken; }
