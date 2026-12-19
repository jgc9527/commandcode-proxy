/**
 * 静态资源托管（WebUI）：
 *  - 优先从磁盘读取（CCP_UI_DIR 或 <root>/web/dist，开发/容器用）；
 *  - 没有磁盘文件时回落到编译时嵌入的 ui-bundle.mjs（单二进制发行用）。
 *  - /ui/* 是 SPA（history 路由）：无扩展名且非文件 → index.html。
 *  - / → UI 外壳（有 UI 时）；UI 不存在时返回纯文本 OK（兼容旧探活）。
 */
import { readFileSync, existsSync, statSync } from 'node:fs';
import { resolve, extname, join } from 'node:path';
import { rootDir } from '../runtime.mjs';

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8', '.map': 'application/json', '.webmanifest': 'application/manifest+json',
};

let embedded = null;       // { files: { 'index.html': {type, body(Buffer|string), base64?} } }
let embeddedTried = false;

async function loadEmbedded() {
  if (embeddedTried) return embedded;
  embeddedTried = true;
  if (process.env.CCP_UI_DISABLE_EMBED === '1') { embedded = null; return embedded; }
  try {
    const mod = await import('../ui-bundle.mjs');
    embedded = mod.UI_BUNDLE || null;
  } catch { embedded = null; }
  return embedded;
}

function uiDir() {
  return process.env.CCP_UI_DIR || resolve(rootDir(), 'web', 'dist');
}

function readDisk(pathname) {
  const dir = uiDir();
  const full = resolve(join(dir, pathname));
  if (!full.startsWith(resolve(dir))) return null; // 目录穿越
  try {
    const st = statSync(full);
    if (!st.isFile()) return null;
    return { body: readFileSync(full), type: MIME[extname(full).toLowerCase()] || 'application/octet-stream', mtime: st.mtimeMs };
  } catch { return null; }
}

function readEmbeddedFile(name) {
  if (!embedded) return null;
  const f = embedded.files[name];
  if (!f) return null;
  return { body: f.base64 ? Buffer.from(f.body, 'base64') : f.body, type: f.type || MIME[extname(name).toLowerCase()] || 'application/octet-stream' };
}

export async function uiAvailable() {
  const dir = uiDir();
  if (existsSync(join(dir, 'index.html'))) return { source: 'disk', build: '' };
  const emb = await loadEmbedded();
  if (emb && emb.files && emb.files['index.html']) return { source: 'embedded', build: emb.build || '' };
  return null;
}

function send(res, file, { cache = 'no-cache' } = {}) {
  res.writeHead(200, { 'Content-Type': file.type, 'Cache-Control': cache });
  res.end(file.body);
}

/**
 * 处理 / 与 /ui/* 的静态请求。返回 true 表示已响应。
 */
export async function handleStatic(req, res, url) {
  const path = url.pathname;
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;

  if (path === '/') {
    const ui = await uiAvailable();
    if (!ui) return false; // 交给调用方：/ 在无 UI 时回 OK
    const idx = readDisk('index.html') || readEmbeddedFile('index.html');
    if (idx) { send(res, idx); return true; }
    return false;
  }

  if (path === '/ui' || path.startsWith('/ui/')) {
    const rel = path === '/ui' ? '' : path.slice('/ui/'.length);
    // 1) 真实文件
    if (rel) {
      const onDisk = readDisk(rel);
      if (onDisk) {
        const hashed = /\.[0-9a-f]{8,}\./.test(rel) || rel.startsWith('static/');
        send(res, onDisk, { cache: hashed ? 'public, max-age=31536000, immutable' : 'no-cache' });
        return true;
      }
      const embFile = readEmbeddedFile(rel);
      if (embFile) {
        const hashed = /\.[0-9a-f]{8,}\./.test(rel) || rel.startsWith('static/');
        send(res, embFile, { cache: hashed ? 'public, max-age=31536000, immutable' : 'no-cache' });
        return true;
      }
    }
    // 2) SPA 回退：无扩展名 → index.html；有扩展名 → 404
    if (!extname(rel)) {
      const idx = readDisk('index.html') || readEmbeddedFile('index.html');
      if (idx) { send(res, idx); return true; }
    }
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: { message: 'UI asset not found', type: 'not_found' } }));
    return true;
  }
  return false;
}
