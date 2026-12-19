/**
 * 无依赖的公共工具（原 proxy.mjs 的「工具函数」段 + 无副作用的纯函数）。
 */
import crypto from 'node:crypto';


// CLI 的 slug 规则：对**完整工作目录**做 slugify（@sindresorhus/slugify），空则 "root"，无随机后缀；
// 同一个 slug 也是 CLI 本地会话目录名。所以 slug 与 config.workingDir 同源：slug = slugify(workingDir)。
export function slugifyProjectPath(p) {
  const s = String(p || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return s || 'root';
}

export function generateTraceparent() {
  const traceId = crypto.randomBytes(16).toString('hex');
  const parentId = crypto.randomBytes(8).toString('hex');
  return `00-${traceId}-${parentId}-01`;
}

export function nowUnix() {
  return Math.floor(Date.now() / 1000);
}

export function getDateStr() {
  return new Date().toISOString().slice(0, 10);
}

// CLI 的 toWireToolOutput：只取文本块，用 '\n' 拼接
export function toWireToolOutputValue(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.filter(c => c && c.type === 'text').map(c => c.text ?? '').join('\n');
  }
  return content == null ? '' : String(content);
}

export function tryParseJSON(str) {
  try { return JSON.parse(str); } catch { return {}; }
}

export function isWireUuid(v) {
  return typeof v === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
}

export function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

export function hostnameOf(url) { try { return new URL(url).hostname.toLowerCase(); } catch { return ''; } }
export function domainMatches(hostname, domain) {
  const d = String(domain || '').toLowerCase().replace(/^\*\./, '');
  return !!d && (hostname === d || hostname.endsWith('.' + d));
}

/** 由 apiKey 派生 8 位 keyId（用于遥测关联，不可逆）。 */
export function keyIdOf(apiKey) {
  return crypto.createHash('sha256').update(String(apiKey || '')).digest('hex').slice(0, 8);
}

// 把上游错误体摘要成单行，便于日志排查（截断到 limit 字符、压掉换行）。
export function summarizeUpstreamError(text, limit = 500) {
  if (!text) return '';
  const flat = String(text).replace(/\s+/g, ' ').trim();
  return flat.length > limit ? flat.slice(0, limit) + '…(' + (flat.length - limit) + ' more)' : flat;
}
