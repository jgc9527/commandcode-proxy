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
  const gate = opts.gate || null; // 可选 Promise：下载响应等它 resolve 后再返回（模拟慢速下载 / 进行中的任务）
  let base = '';
  const server = http.createServer(async (req, res) => {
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
      if (gate) await gate;
      if (res.destroyed) return;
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

async function startUpdateProxy({ release, bin, env = {}, config = {} }) {
  const upstreamPort = await allocPort();
  const cfgDir = mkConfigDir();
  if (Object.keys(config).length) {
    writeFileSync(join(cfgDir, 'config.json'), JSON.stringify(config));
  }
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

async function putConfig(proxy, patch) {
  const res = await fetch(proxy.base + '/admin/api/config', {
    method: 'PUT', headers: { 'Content-Type': 'application/json', ...auth, Origin: proxy.base }, body: JSON.stringify(patch),
  });
  return { status: res.status, body: await res.json() };
}

async function ackUpdate(proxy, headers = {}) {
  const res = await fetch(proxy.base + '/admin/api/update/ack', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...auth, Origin: proxy.base, ...headers }, body: '{}',
  });
  return { status: res.status, body: await res.json() };
}

async function getConfigSnapshot(proxy) {
  const res = await fetch(proxy.base + '/admin/api/config', { headers: auth });
  return res.json();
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

test('自更新：已有任务进行中时再次 apply 幂等返回 alreadyRunning，不会报错也不会重复下载', async () => {
  const bin = copyBinary();
  let openGate;
  const gate = new Promise((resolve) => { openGate = resolve; });
  const release = await startReleaseServer({ version: 'v9.9.9', gate });
  const s = await startUpdateProxy({ release, bin });
  try {
    const first = await applyUpdate(s.proxy);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.ok, true);
    assert.equal(first.body.targetVersion, '9.9.9');
    assert.notEqual(first.body.alreadyRunning, true);

    // 任务进行中：/admin/api/update 的 applying=true；再次点击「立即更新」返回 200 alreadyRunning（不是 400 错误）
    const infoDuring = await getInfo(s.proxy);
    assert.equal(infoDuring.body.applying, true, JSON.stringify(infoDuring.body));
    const second = await applyUpdate(s.proxy);
    assert.equal(second.status, 200, '进行中重复点击不应报错：' + JSON.stringify(second.body));
    assert.equal(second.body.ok, true);
    assert.equal(second.body.alreadyRunning, true);
    assert.equal(second.body.targetVersion, '9.9.9');
    // runApply 先重新拉取 release 再开始下载；等下载请求到达后确认只发起了 1 次下载。
    for (let i = 0; i < 50 && release.state.downloads < 1; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(release.state.downloads, 1, '不应启动第二个下载任务');

    openGate();
    const done = await waitPhase(s.proxy, ['done', 'error']);
    assert.equal(done.phase, 'done', JSON.stringify(done));
    assert.equal(done.auto, undefined, '手动点击触发的任务不应标记为自动更新');
    const infoAfter = await getInfo(s.proxy);
    assert.ok(!infoAfter.body.applying, '任务结束后 applying 应复位');
    assert.deepEqual(readFileSync(bin.dst), release.payload);
  } finally {
    openGate();
    await s.proxy.kill();
    await release.close();
    rmSync(bin.dir, { recursive: true, force: true });
    rmSync(s.cfgDir, { recursive: true, force: true });
  }
});

test('自更新：任务失败后 applying 复位，可立即重试而不是一直提示「已有更新任务」', async () => {
  const bin = copyBinary();
  const release = await startReleaseServer({
    version: 'v9.9.9',
    checksums: '0'.repeat(64) + '  ' + platformAsset() + '\n',
  });
  const s = await startUpdateProxy({ release, bin });
  try {
    const applied = await applyUpdate(s.proxy);
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    const failed = await waitPhase(s.proxy, ['error', 'done']);
    assert.equal(failed.phase, 'error');
    const infoAfter = await getInfo(s.proxy);
    assert.ok(!infoAfter.body.applying, '失败后 applying 应复位：' + JSON.stringify(infoAfter.body));
    const retry = await applyUpdate(s.proxy);
    assert.equal(retry.status, 200, '失败后应允许重试：' + JSON.stringify(retry.body));
    assert.notEqual(retry.body.alreadyRunning, true, '失败后重试应启动新任务而不是 alreadyRunning');
    const failed2 = await waitPhase(s.proxy, ['error', 'done']);
    assert.equal(failed2.phase, 'error');
  } finally {
    await s.proxy.kill();
    await release.close();
    rmSync(bin.dir, { recursive: true, force: true });
    rmSync(s.cfgDir, { recursive: true, force: true });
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

test('更新配置：默认值、校验、热生效与旧环境变量 CC_UPDATE_INTERVAL_MS 优先', async () => {
  // 1) 配置文件值生效 + 校验 + 热生效
  const bin = copyBinary();
  const release = await startReleaseServer({ version: 'v9.9.9' });
  const s = await startUpdateProxy({
    release, bin,
    config: { updateCheckIntervalHours: 4, updateSnoozeMinutes: 15 },
    env: { CC_UPDATE_INTERVAL_MS: '' },
  });
  try {
    const cfg = await getConfigSnapshot(s.proxy);
    assert.equal(cfg.values.updateCheckIntervalHours, 4);
    assert.equal(cfg.sources.updateCheckIntervalHours, 'file');
    assert.equal(cfg.values.autoUpdate, false);
    assert.equal(cfg.sources.autoUpdate, 'default');
    assert.equal(cfg.values.updateSnoozeMinutes, 15);
    assert.equal(cfg.sources.updateSnoozeMinutes, 'file');

    const info = await getInfo(s.proxy);
    assert.equal(info.status, 200, JSON.stringify(info.body));
    assert.equal(info.body.checkIntervalMs, 4 * 3600000);
    assert.equal(info.body.autoUpdate, false);
    assert.equal(info.body.snoozeMinutes, 15);
    assert.equal(info.body.autoUpdated, undefined);

    // 非法值：三个字段全部被拒
    const bad = await putConfig(s.proxy, { updateCheckIntervalHours: -1, updateSnoozeMinutes: 0, autoUpdate: 'yes' });
    assert.equal(bad.status, 400, JSON.stringify(bad.body));
    assert.ok(bad.body.rejected.updateCheckIntervalHours, JSON.stringify(bad.body));
    assert.ok(bad.body.rejected.updateSnoozeMinutes, JSON.stringify(bad.body));
    assert.ok(bad.body.rejected.autoUpdate, JSON.stringify(bad.body));

    // 合法更新热生效
    const put = await putConfig(s.proxy, { updateCheckIntervalHours: 2, updateSnoozeMinutes: 60 });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    const info2 = await getInfo(s.proxy);
    assert.equal(info2.body.checkIntervalMs, 7200000);
    assert.equal(info2.body.snoozeMinutes, 60);

    const put0 = await putConfig(s.proxy, { updateCheckIntervalHours: 0 });
    assert.equal(put0.status, 200, JSON.stringify(put0.body));
    const info3 = await getInfo(s.proxy);
    assert.equal(info3.body.checkIntervalMs, 0, '0 = 关闭后台检查');
  } finally {
    await s.proxy.kill();
    await release.close();
    rmSync(bin.dir, { recursive: true, force: true });
    rmSync(s.cfgDir, { recursive: true, force: true });
  }

  // 2) 旧环境变量 CC_UPDATE_INTERVAL_MS=0 优先于配置文件（默认 env）
  const bin2 = copyBinary();
  const release2 = await startReleaseServer({ version: 'v9.9.9' });
  const s2 = await startUpdateProxy({ release: release2, bin: bin2, config: { updateCheckIntervalHours: 1 } });
  try {
    const info = await getInfo(s2.proxy);
    assert.equal(info.body.checkIntervalMs, 0, 'CC_UPDATE_INTERVAL_MS=0 应优先于配置的 1 小时');
  } finally {
    await s2.proxy.kill();
    await release2.close();
    rmSync(bin2.dir, { recursive: true, force: true });
    rmSync(s2.cfgDir, { recursive: true, force: true });
  }

  // 3) 旧环境变量 CC_UPDATE_INTERVAL_MS=7200000 优先于配置的 0
  const bin3 = copyBinary();
  const release3 = await startReleaseServer({ version: 'v9.9.9' });
  const s3 = await startUpdateProxy({
    release: release3, bin: bin3,
    config: { updateCheckIntervalHours: 0 },
    env: { CC_UPDATE_INTERVAL_MS: '7200000', CC_UPDATE_INITIAL_DELAY_MS: '60000' },
  });
  try {
    const info = await getInfo(s3.proxy);
    assert.equal(info.body.checkIntervalMs, 7200000, '非空 CC_UPDATE_INTERVAL_MS 应优先于配置');
  } finally {
    await s3.proxy.kill();
    await release3.close();
    rmSync(bin3.dir, { recursive: true, force: true });
    rmSync(s3.cfgDir, { recursive: true, force: true });
  }

  // 4) 环境变量覆写配置字段（只读，PUT 被拒）
  const bin4 = copyBinary();
  const release4 = await startReleaseServer({ version: 'v0.0.1' });
  const s4 = await startUpdateProxy({
    release: release4, bin: bin4,
    env: {
      CC_UPDATE_INTERVAL_MS: '',
      CC_UPDATE_CHECK_INTERVAL_HOURS: '2',
      CC_UPDATE_SNOOZE_MINUTES: '20',
      CC_AUTO_UPDATE: '1',
      CC_UPDATE_INITIAL_DELAY_MS: '60000',
    },
  });
  try {
    const cfg = await getConfigSnapshot(s4.proxy);
    assert.equal(cfg.sources.updateCheckIntervalHours, 'env');
    assert.equal(cfg.values.updateCheckIntervalHours, 2);
    assert.equal(cfg.sources.autoUpdate, 'env');
    assert.equal(cfg.values.autoUpdate, true);
    assert.equal(cfg.sources.updateSnoozeMinutes, 'env');
    assert.equal(cfg.values.updateSnoozeMinutes, 20);

    const info = await getInfo(s4.proxy);
    assert.equal(info.body.checkIntervalMs, 7200000);
    assert.equal(info.body.autoUpdate, true);
    assert.equal(info.body.snoozeMinutes, 20);

    const put = await putConfig(s4.proxy, { updateCheckIntervalHours: 3, autoUpdate: false, updateSnoozeMinutes: 10 });
    assert.equal(put.status, 400, JSON.stringify(put.body));
    assert.ok(put.body.rejected.updateCheckIntervalHours, JSON.stringify(put.body));
    assert.ok(put.body.rejected.autoUpdate, JSON.stringify(put.body));
    assert.ok(put.body.rejected.updateSnoozeMinutes, JSON.stringify(put.body));
  } finally {
    await s4.proxy.kill();
    await release4.close();
    rmSync(bin4.dir, { recursive: true, force: true });
    rmSync(s4.cfgDir, { recursive: true, force: true });
  }
});

test('自动更新：后台检查发现新版本自动下载应用，状态持久化且不重复应用；ack 清除提示标记', async () => {
  const bin = copyBinary();
  const release = await startReleaseServer({ version: 'v9.9.9' });
  const s = await startUpdateProxy({
    release, bin,
    config: { autoUpdate: true },
    env: { CC_UPDATE_INTERVAL_MS: '200', CC_UPDATE_INITIAL_DELAY_MS: '50' },
  });
  try {
    const done = await waitPhase(s.proxy, ['done', 'error']);
    assert.equal(done.phase, 'done', JSON.stringify(done));
    assert.equal(done.targetVersion, '9.9.9');
    assert.equal(done.auto, true, '自动更新触发的任务 status.auto 应为 true');
    assert.deepEqual(readFileSync(bin.dst), release.payload, '二进制应已被替换为新版本');
    assert.equal(existsSync(bin.dst + '.old'), true, '旧二进制应保留为 .old');

    const info = await getInfo(s.proxy);
    assert.equal(info.status, 200, JSON.stringify(info.body));
    assert.equal(info.body.autoUpdated?.version, '9.9.9', JSON.stringify(info.body));
    assert.ok(info.body.autoUpdated.at > 0);
    assert.equal(info.body.autoUpdate, true);

    const statePath = join(s.cfgDir, 'update-state.json');
    assert.equal(existsSync(statePath), true, '应写入 update-state.json');
    const state = JSON.parse(readFileSync(statePath, 'utf-8'));
    assert.equal(state.autoUpdatedVersion, '9.9.9');
    assert.ok(state.autoUpdatedAt > 0);

    // 后台继续按 200ms 检查，不得对同一版本重复下载/应用
    await new Promise((r) => setTimeout(r, 800));
    assert.equal(release.state.downloads, 1, '同一版本不应重复自动更新');

    // ack：未认证 401；认证 + 同源 200 {ok:true}
    const unauth = await fetch(s.proxy.base + '/admin/api/update/ack', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    assert.equal(unauth.status, 401);
    const acked = await ackUpdate(s.proxy);
    assert.equal(acked.status, 200, JSON.stringify(acked.body));
    assert.deepEqual(acked.body, { ok: true });

    const after = await getInfo(s.proxy);
    assert.equal(after.body.autoUpdated, undefined, 'ack 后不再返回 autoUpdated');
    const state2 = JSON.parse(readFileSync(statePath, 'utf-8'));
    assert.ok(state2.autoUpdatedVersion === undefined || state2.autoUpdatedVersion === '', JSON.stringify(state2));
  } finally {
    await s.proxy.kill();
    await release.close();
    rmSync(bin.dir, { recursive: true, force: true });
    rmSync(s.cfgDir, { recursive: true, force: true });
  }
});

test('自动更新：关闭时只检查不应用，通过配置开启后立即应用', async () => {
  const bin = copyBinary();
  const release = await startReleaseServer({ version: 'v9.9.9' });
  const s = await startUpdateProxy({ release, bin });
  try {
    const info = await getInfo(s.proxy);
    assert.equal(info.status, 200, JSON.stringify(info.body));
    assert.equal(info.body.updateAvailable, true);
    assert.equal(info.body.autoUpdate, false);
    const st = await statusOf(s.proxy);
    assert.equal(st.phase, 'idle');
    assert.equal(release.state.downloads, 0, '未开启自动更新时不应下载');
    assert.deepEqual(readFileSync(bin.dst), bin.original, '未开启自动更新时不得改动二进制');

    const put = await putConfig(s.proxy, { autoUpdate: true });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    assert.equal(put.body.applied.autoUpdate, true);

    const done = await waitPhase(s.proxy, ['done', 'error']);
    assert.equal(done.phase, 'done', JSON.stringify(done));
    assert.equal(done.targetVersion, '9.9.9');
    assert.equal(done.auto, true);
    assert.deepEqual(readFileSync(bin.dst), release.payload, '二进制应已被替换为新版本');
    assert.equal(existsSync(bin.dst + '.old'), true);

    const after = await getInfo(s.proxy);
    assert.equal(after.body.autoUpdated?.version, '9.9.9', JSON.stringify(after.body));
    assert.equal(release.state.downloads, 1);
  } finally {
    await s.proxy.kill();
    await release.close();
    rmSync(bin.dir, { recursive: true, force: true });
    rmSync(s.cfgDir, { recursive: true, force: true });
  }
});

test('自动更新：spawn 重启后的新进程保留「已自动更新」提示标记', async () => {
  const bin = copyBinary();
  const release = await startReleaseServer({ version: 'v9.9.9', payload: readFileSync(bin.dst) });
  const s = await startUpdateProxy({
    release, bin,
    config: { autoUpdate: true },
    env: { CC_UPDATE_NO_RESTART: '0', CCP_UPDATE_RESTART_MODE: 'spawn', CC_UPDATE_INTERVAL_MS: '200', CC_UPDATE_INITIAL_DELAY_MS: '50' },
  });
  let newPid = 0;
  try {
    const exited = await new Promise((resolve) => {
      if (s.proxy.child.exitCode !== null) { resolve({ code: s.proxy.child.exitCode }); return; }
      s.proxy.child.once('exit', (code, signal) => resolve({ code, signal }));
      setTimeout(() => resolve({ timeout: true }), 20000);
    });
    assert.equal(exited.timeout, undefined, '旧进程应在自动更新完成后退出');
    assert.equal(exited.code, 0, 'spawn 模式旧进程以 0 退出');
    // 新进程接管同一端口
    let healthy = false;
    for (let i = 0; i < 100; i++) {
      try { const r = await fetch(s.proxy.base + '/health'); if (r.ok) { healthy = true; break; } } catch { /* starting */ }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(healthy, true, '新进程应接管端口并通过健康检查');
    const info = await getInfo(s.proxy);
    assert.equal(info.status, 200, JSON.stringify(info.body));
    assert.equal(info.body.autoUpdated?.version, '9.9.9', JSON.stringify(info.body));
    assert.ok(info.body.autoUpdated.at > 0);
    assert.deepEqual(readFileSync(bin.dst), release.payload, '新二进制已就位');
    // 记录新进程 pid 以便清理（Windows：按端口找监听进程；Unix：按命令行匹配可执行路径）
    if (process.platform === 'win32') {
      try {
        const { execSync } = await import('node:child_process');
        const out = execSync('netstat -ano -p tcp', { encoding: 'utf8' });
        const line = out.split(/\r?\n/).find((l) => l.includes('LISTENING') && l.includes(':' + s.proxy.port + ' '));
        if (line) newPid = Number(line.trim().split(/\s+/).pop()) || 0;
      } catch { /* ignore */ }
    } else {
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
