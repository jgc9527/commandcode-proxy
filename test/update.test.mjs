// 自更新：检查 GitHub Release、SHA-256 校验、二进制替换、失败不覆盖、启动清理。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, copyFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startProxy, allocPort, REPO } from './helpers.mjs';

const TOKEN = 'test-admin-token-update-1';
const auth = { Authorization: 'Bearer ' + TOKEN };

function platformAsset() {
  const p = process.platform;
  const a = process.arch;
  if (p === 'win32') return 'ccp-console-windows-x64.exe';
  if (p === 'linux' && a === 'x64') return 'ccp-console-linux-x64';
  if (p === 'linux' && a === 'arm64') return 'ccp-console-linux-arm64';
  if (p === 'darwin' && a === 'arm64') return 'ccp-console-darwin-arm64';
  throw new Error('unsupported test platform: ' + p + '/' + a);
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

/** 模拟 GitHub Release 服务：/repos/{repo}/releases/latest + 资产下载。 */
async function startReleaseServer(opts = {}) {
  const assetName = opts.assetName || platformAsset();
  const payload = opts.payload || Buffer.from('new-binary-' + Date.now());
  const checksums = opts.checksums || (sha256(payload) + '  ' + assetName + '\n');
  const version = opts.version || 'v9.9.9';
  const state = { downloads: 0, latestHits: 0 };
  let base = '';
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/repos/jgc9527/commandcode-proxy/releases/latest') {
      state.latestHits++;
      const body = {
        tag_name: version,
        name: version,
        body: '## 测试版本\n- 修复了一些问题\n- 新增自更新',
        html_url: base + '/releases/tag/' + version,
        published_at: '2026-12-20T00:00:00Z',
        assets: [
          { name: assetName, size: payload.length, browser_download_url: base + '/download/' + assetName },
          { name: 'checksums.txt', size: checksums.length, browser_download_url: base + '/download/checksums.txt' },
        ],
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
      return;
    }
    if (url.pathname === '/download/' + assetName) {
      state.downloads++;
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(payload.length) });
      res.end(payload);
      return;
    }
    if (url.pathname === '/download/checksums.txt') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(checksums);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + server.address().port;
  return {
    base, assetName, payload, version, state,
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
  };
}

function copyBinary() {
  const dir = mkdtempSync(join(tmpdir(), 'ccp-upd-bin-'));
  const name = process.platform === 'win32' ? 'ccp-console.exe' : 'ccp-console';
  const src = process.env.CCP_BIN || join(REPO, 'backend', 'bin', name);
  const dst = join(dir, name);
  copyFileSync(src, dst);
  return { dir, dst, original: readFileSync(dst) };
}

function mkConfigDir() {
  const dir = mkdtempSync(join(tmpdir(), 'ccp-upd-cfg-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({}));
  return dir;
}

async function startUpdateProxy({ release, bin, env = {} }) {
  const upstreamPort = await allocPort();
  const cfgDir = mkConfigDir();
  const p = await startProxy({
    upstreamPort,
    cwd: cfgDir,
    bin: bin.dst,
    env: {
      CC_ADMIN_TOKEN: TOKEN,
      CC_UPDATE_API_BASE: release.base,
      CC_UPDATE_REPO: 'jgc9527/commandcode-proxy',
      CC_UPDATE_INTERVAL_MS: '0',
      CC_UPDATE_NO_RESTART: '1',
      ...env,
    },
  });
  return { proxy: p, cfgDir };
}

async function getInfo(proxy, query = '') {
  const res = await fetch(proxy.base + '/admin/api/update' + query, { headers: auth });
  return { status: res.status, body: await res.json() };
}

async function applyUpdate(proxy, headers = {}) {
  const res = await fetch(proxy.base + '/admin/api/update/apply', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...auth, Origin: proxy.base, ...headers }, body: '{}',
  });
  return { status: res.status, body: await res.json() };
}

async function statusOf(proxy) {
  return (await fetch(proxy.base + '/admin/api/update/status', { headers: auth })).json();
}

async function waitPhase(proxy, phases, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await statusOf(proxy);
    if (phases.includes(last.phase)) return last;
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error('等待更新状态超时，最后状态：' + JSON.stringify(last));
}

test('自更新：检测最新版本、鉴权、禁用开关与无更新场景', async () => {
  const bin = copyBinary();
  const release = await startReleaseServer({ version: 'v9.9.9' });
  const s = await startUpdateProxy({ release, bin });
  try {
    // 未登录 → 401
    assert.equal((await fetch(s.proxy.base + '/admin/api/update')).status, 401);
    // 检测结果
    const info = await getInfo(s.proxy);
    assert.equal(info.status, 200);
    assert.equal(info.body.updateAvailable, true, JSON.stringify(info.body));
    assert.equal(info.body.latestVersion, '9.9.9');
    assert.equal(info.body.currentVersion, info.body.currentVersion.trim());
    assert.ok(info.body.currentVersion.length > 0);
    assert.equal(info.body.assetName, release.assetName);
    assert.equal(info.body.assetSize, release.payload.length);
    assert.equal(info.body.canApply, true);
    assert.equal(info.body.disabled, false);
    assert.match(info.body.notes, /测试版本/);
    assert.ok(info.body.platform.includes('/'));
    assert.ok(info.body.checkedAt > 0);
    // 强制刷新
    const refreshed = await getInfo(s.proxy, '?refresh=1');
    assert.equal(refreshed.body.updateAvailable, true);
    assert.ok(release.state.latestHits >= 2);
    // 跨站 apply 被拒
    const cross = await applyUpdate(s.proxy, { Origin: 'https://evil.example' });
    assert.equal(cross.status, 403);
  } finally {
    await s.proxy.kill();
    await release.close();
    rmSync(bin.dir, { recursive: true, force: true });
    rmSync(s.cfgDir, { recursive: true, force: true });
  }

  // 无更新：latest <= current
  const bin2 = copyBinary();
  const release2 = await startReleaseServer({ version: 'v0.0.1' });
  const s2 = await startUpdateProxy({ release: release2, bin: bin2 });
  try {
    const info = await getInfo(s2.proxy);
    assert.equal(info.body.updateAvailable, false);
    assert.equal(info.body.canApply, false);
    const applied = await applyUpdate(s2.proxy);
    assert.equal(applied.status, 400);
    assert.match(applied.body.error, /没有可用的新版本/);
  } finally {
    await s2.proxy.kill();
    await release2.close();
    rmSync(bin2.dir, { recursive: true, force: true });
    rmSync(s2.cfgDir, { recursive: true, force: true });
  }

  // 禁用开关
  const bin3 = copyBinary();
  const release3 = await startReleaseServer({ version: 'v9.9.9' });
  const s3 = await startUpdateProxy({ release: release3, bin: bin3, env: { CC_UPDATE_DISABLE: '1' } });
  try {
    const info = await getInfo(s3.proxy);
    assert.equal(info.body.disabled, true);
    assert.equal(info.body.updateAvailable, false);
    const applied = await applyUpdate(s3.proxy);
    assert.equal(applied.status, 400);
    assert.match(applied.body.error, /CC_UPDATE_DISABLE/);
  } finally {
    await s3.proxy.kill();
    await release3.close();
    rmSync(bin3.dir, { recursive: true, force: true });
    rmSync(s3.cfgDir, { recursive: true, force: true });
  }
});

test('自更新：下载 → SHA-256 校验 → 替换二进制（CC_UPDATE_NO_RESTART）', async () => {
  const bin = copyBinary();
  const release = await startReleaseServer({ version: 'v9.9.9' });
  const s = await startUpdateProxy({ release, bin });
  try {
    const applied = await applyUpdate(s.proxy);
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    assert.equal(applied.body.ok, true);
    assert.equal(applied.body.targetVersion, '9.9.9');
    const done = await waitPhase(s.proxy, ['done', 'error']);
    assert.equal(done.phase, 'done', JSON.stringify(done));
    assert.equal(done.targetVersion, '9.9.9');
    assert.ok(done.downloaded >= release.payload.length);
    assert.equal(done.total, release.payload.length);
    // 新二进制已就位、旧二进制已备份
    assert.deepEqual(readFileSync(bin.dst), release.payload);
    assert.equal(existsSync(bin.dst + '.old'), true, '旧二进制应保留为 .old');
    assert.deepEqual(readFileSync(bin.dst + '.old'), bin.original);
    // 进程仍在运行（NO_RESTART）
    assert.equal((await fetch(s.proxy.base + '/health')).status, 200);
  } finally {
    await s.proxy.kill();
    await release.close();
    rmSync(bin.dir, { recursive: true, force: true });
    rmSync(s.cfgDir, { recursive: true, force: true });
  }
});

test('自更新：SHA-256 不匹配时不替换二进制，状态进入 error', async () => {
  const bin = copyBinary();
  const release = await startReleaseServer({
    version: 'v9.9.9',
    checksums: '0'.repeat(64) + '  ' + platformAsset() + '\n',
  });
  const s = await startUpdateProxy({ release, bin });
  try {
    const applied = await applyUpdate(s.proxy);
    assert.equal(applied.status, 200, '更新任务已启动，失败通过 status 暴露：' + JSON.stringify(applied.body));
    const failed = await waitPhase(s.proxy, ['error', 'done']);
    assert.equal(failed.phase, 'error');
    assert.match(failed.error, /SHA-256/);
    assert.deepEqual(readFileSync(bin.dst), bin.original, '校验失败不得替换原二进制');
    assert.equal(existsSync(bin.dst + '.old'), false);
    assert.equal((await fetch(s.proxy.base + '/health')).status, 200);
  } finally {
    await s.proxy.kill();
    await release.close();
    rmSync(bin.dir, { recursive: true, force: true });
    rmSync(s.cfgDir, { recursive: true, force: true });
  }
});

test('自更新：安装目录不可写时在下载前返回明确错误且不改动二进制', {
  skip: process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0),
}, async () => {
  const bin = copyBinary();
  const release = await startReleaseServer({ version: 'v9.9.9' });
  const s = await startUpdateProxy({ release, bin });
  try {
    chmodSync(bin.dir, 0o555);
    const applied = await applyUpdate(s.proxy);
    assert.equal(applied.status, 400, JSON.stringify(applied.body));
    assert.match(applied.body.error, /写权限|只读|不可写/);
    assert.equal(release.state.downloads, 0, '目录不可写时不应先下载更新包');
    assert.deepEqual(readFileSync(bin.dst), bin.original, '不得改动原二进制');
    const st = await statusOf(s.proxy);
    assert.equal(st.phase, 'idle');
  } finally {
    try { chmodSync(bin.dir, 0o755); } catch { /* ignore */ }
    await s.proxy.kill();
    await release.close();
    rmSync(bin.dir, { recursive: true, force: true });
    rmSync(s.cfgDir, { recursive: true, force: true });
  }
});

test('自更新：启动时清理上次残留的 .old / .new', async () => {
  const bin = copyBinary();
  writeFileSync(bin.dst + '.old', 'stale-old');
  writeFileSync(bin.dst + '.new', 'stale-new');
  const release = await startReleaseServer({ version: 'v9.9.9' });
  const s = await startUpdateProxy({ release, bin });
  try {
    assert.equal(existsSync(bin.dst + '.old'), false, '.old 应在启动时清理');
    assert.equal(existsSync(bin.dst + '.new'), false, '.new 应在启动时清理');
    assert.deepEqual(readFileSync(bin.dst), bin.original, '清理不得改动当前二进制');
  } finally {
    await s.proxy.kill();
    await release.close();
    rmSync(bin.dir, { recursive: true, force: true });
    rmSync(s.cfgDir, { recursive: true, force: true });
  }
});

test('自更新：systemd 重启模式退出非零码（旧进程关闭监听后以 1 退出，交给 Restart 策略拉起新版本）', async () => {
  const bin = copyBinary();
  const release = await startReleaseServer({ version: 'v9.9.9', payload: readFileSync(bin.dst) });
  const s = await startUpdateProxy({ release, bin, env: { CC_UPDATE_NO_RESTART: '0', CCP_UPDATE_RESTART_MODE: 'systemd' } });
  try {
    const applied = await applyUpdate(s.proxy);
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    const exited = await new Promise((resolve) => {
      if (s.proxy.child.exitCode !== null) { resolve({ code: s.proxy.child.exitCode }); return; }
      s.proxy.child.once('exit', (code, signal) => resolve({ code, signal }));
      setTimeout(() => resolve({ timeout: true }), 15000);
    });
    assert.equal(exited.timeout, undefined, '旧进程应在替换完成后自行退出');
    assert.equal(exited.code, 1, 'systemd 模式必须以非零退出码退出（Restart=on-failure/always 才会拉起新进程）');
    assert.deepEqual(readFileSync(bin.dst), release.payload, '新二进制已就位');
  } finally {
    try { s.proxy.child.kill(); } catch { /* ignore */ }
    await release.close();
    rmSync(bin.dir, { recursive: true, force: true });
    rmSync(s.cfgDir, { recursive: true, force: true });
  }
});

test('自更新：spawn 重启模式退出 0 并拉起新进程接管端口', async () => {
  const bin = copyBinary();
  const release = await startReleaseServer({ version: 'v9.9.9', payload: readFileSync(bin.dst) });
  const s = await startUpdateProxy({ release, bin, env: { CC_UPDATE_NO_RESTART: '0', CCP_UPDATE_RESTART_MODE: 'spawn' } });
  let newPid = 0;
  try {
    const applied = await applyUpdate(s.proxy);
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    const exited = await new Promise((resolve) => {
      if (s.proxy.child.exitCode !== null) { resolve({ code: s.proxy.child.exitCode }); return; }
      s.proxy.child.once('exit', (code, signal) => resolve({ code, signal }));
      setTimeout(() => resolve({ timeout: true }), 15000);
    });
    assert.equal(exited.timeout, undefined, '旧进程应退出');
    assert.equal(exited.code, 0, 'spawn 模式旧进程以 0 退出');
    // 新进程接管同一端口
    let healthy = false;
    for (let i = 0; i < 100; i++) {
      try { const r = await fetch(s.proxy.base + '/health'); if (r.ok) { healthy = true; break; } } catch { /* starting */ }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(healthy, true, '新进程应接管端口并通过健康检查');
    const sess = await (await fetch(s.proxy.base + '/admin/api/session')).json();
    assert.equal(typeof sess.version, 'string');
    // 记录新进程 pid 以便清理（Windows：按端口找监听进程）
    if (process.platform === 'win32') {
      try {
        const { execSync } = await import('node:child_process');
        const out = execSync('netstat -ano -p tcp', { encoding: 'utf8' });
        const line = out.split(/\r?\n/).find((l) => l.includes('LISTENING') && l.includes(':' + s.proxy.port + ' '));
        if (line) newPid = Number(line.trim().split(/\s+/).pop()) || 0;
      } catch { /* ignore */ }
    } else {
      // Unix：按命令行匹配可执行路径找子进程
      try {
        const { execSync } = await import('node:child_process');
        const out = execSync('pgrep -f ' + JSON.stringify(bin.dst) + ' || true', { encoding: 'utf8' });
        newPid = Number(out.trim().split(/\s+/).find((x) => Number(x) > 0 && Number(x) !== s.proxy.child.pid)) || 0;
      } catch { /* ignore */ }
    }
  } finally {
    if (newPid) { try { process.kill(newPid); } catch { /* ignore */ } }
    try { s.proxy.child.kill(); } catch { /* ignore */ }
    await release.close();
    await new Promise((r) => setTimeout(r, 300));
    rmSync(bin.dir, { recursive: true, force: true });
    rmSync(s.cfgDir, { recursive: true, force: true });
  }
});
