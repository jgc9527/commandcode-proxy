/**
 * 日志：级别过滤 + 内存环形缓冲 + 文件追加 + 订阅（SSE 用）。
 * 输出格式与原实现一致：[ISO] [level] msg JSON
 *
 * 级别顺序：debug < info < warn < error。默认 info。
 */
import { appendFileSync } from 'node:fs';
import { CFG } from './runtime.mjs';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
export const RING_CAP = 1000;
const ring = [];
let ringSeq = 0;
const subscribers = new Set();

function levelValue(name) {
  return LEVELS[name] ?? LEVELS.info;
}

/** 内部：压平 data，防超大值 / 循环引用爆日志。 */
function safeData(data) {
  if (data === undefined || data === null) return undefined;
  try {
    const flat = JSON.stringify(data);
    if (flat === undefined) return undefined;
    if (flat.length > 4000) return flat.slice(0, 4000) + '…(truncated)';
    return JSON.parse(flat);
  } catch {
    try { return String(data); } catch { return '[unserializable]'; }
  }
}

export function log(level, msg, data) {
  const lv = levelValue(level);
  if (lv < levelValue(CFG.logLevel)) return;
  const ts = new Date().toISOString();
  const clean = safeData(data);
  const line = `[${ts}] [${level}] ${msg}${clean !== undefined ? ' ' + JSON.stringify(clean) : ''}`;
  console.log(line);
  if (CFG.logFile) {
    try { appendFileSync(CFG.logFile, line + '\n', 'utf-8'); } catch { /* 忽略写文件失败 */ }
  }
  const entry = { seq: ++ringSeq, ts, level, msg, data: clean };
  ring.push(entry);
  if (ring.length > RING_CAP) ring.shift();
  for (const cb of subscribers) {
    try { cb(entry); } catch { /* 订阅者异常不影响日志 */ }
  }
}

/** 订阅：返回取消函数。fn(entry)。 */
export function subscribeLogs(fn) {
  subscribers.add(fn);
  return () => subscribers.delete(fn);
}

export function ringEntries() { return ring; }
export function ringSeqNow() { return ringSeq; }

/** 查询：级别过滤，倒序（最新在前），limit 截断。 */
export function queryLogs({ level, limit = 200, before } = {}) {
  const min = level && level !== 'all' ? levelValue(level) : 0;
  const out = [];
  for (let i = ring.length - 1; i >= 0; i--) {
    const e = ring[i];
    if (before !== undefined && e.seq >= before) continue;
    if (min && levelValue(e.level) < min) continue;
    out.push(e);
    if (out.length >= limit) break;
  }
  return out;
}

/** 导出文本（按时间正序）。 */
export function exportLogs({ level } = {}) {
  const min = level && level !== 'all' ? levelValue(level) : 0;
  return ring
    .filter((e) => !min || levelValue(e.level) >= min)
    .map((e) => `[${e.ts}] [${e.level}] ${e.msg}${e.data !== undefined ? ' ' + JSON.stringify(e.data) : ''}`)
    .join('\n') + (ring.length ? '\n' : '');
}
