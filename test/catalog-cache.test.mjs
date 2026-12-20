// 模型目录的列表和版本必须始终来自同一次有效响应。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setup } from './helpers.mjs';

async function withCatalog(replies, check) {
  const dir = mkdtempSync(join(tmpdir(), 'ccp-catalog-'));
  const validators = [];
  let s;
  try {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ modelRefreshIntervalMs: 0 }));
    s = await setup({
      cwd: dir,
      env: { CC_USE_PROVIDER_MODELS: 'true' },
      onRequest(req, res) {
        if (req.url !== '/provider/v1/models?view=client') return;
        const reply = replies[validators.length] ?? 500;
        validators.push(req.headers['if-none-match']);
        if (typeof reply === 'number') {
          res.writeHead(reply);
          res.end();
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(reply));
        }
      },
    });
    await check(async () => {
      const r = await s.proxy.get('/v1/models', { headers: { Authorization: 'Bearer user_test' } });
      assert.equal(r.status, 200);
      return (await r.json()).data.map(m => m.id);
    }, validators);
  } finally {
    if (s) await s.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const v1 = { catalogVersion: 'v1', data: [{ id: 'test/one' }] };
const v2 = { catalogVersion: 'v2', data: [{ id: 'test/two' }] };

test('目录刷新收到空列表后，304 仍复用上一次有效目录', async () => {
  await withCatalog([v1, { data: [] }, 304, v2, 304], async (get, tags) => {
    for (const id of ['one', 'one', 'one', 'two', 'two']) {
      assert.deepEqual(await get(), ['test/' + id]);
    }
    assert.deepEqual(tags, [undefined, '"v1"', '"v1"', '"v1"', '"v2"']);
  });
});

test('异常目录或上游错误不能覆盖模型、污染版本或阻止下一次刷新', async () => {
  const bad = [
    { catalogVersion: 'v2', data: [] },
    { catalogVersion: 'v2', data: [null] },
    { catalogVersion: 'v2', data: [{ id: ' ' }] },
    { data: v2.data },
    { catalogVersion: 'bad"tag', data: v2.data },
    503,
  ];
  await withCatalog([v1, ...bad, v2], async (get, tags) => {
    assert.deepEqual(await get(), ['test/one']);
    for (const _ of bad) assert.deepEqual(await get(), ['test/one']);
    assert.deepEqual(await get(), ['test/two']);
    assert.deepEqual(tags, [undefined, ...Array(bad.length + 1).fill('"v1"')]);
  });
});

test('冷启动无有效目录时回退内置列表，不发送无效版本', async () => {
  await withCatalog([{ catalogVersion: 'v0', data: [] }, 304, v1], async (get, tags) => {
    assert.ok((await get()).length > 0);
    assert.deepEqual(await get(), ['test/one']);
    assert.deepEqual(tags, [undefined, undefined, undefined]);
  });
});

test('目录响应分片到达时不被取消（回归：请求上下文必须覆盖到读完响应体）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ccp-catalog-slow-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ modelRefreshIntervalMs: 0 }));
  const s = await setup({
    cwd: dir,
    env: { CC_USE_PROVIDER_MODELS: 'true' },
    onRequest(req, res) {
      if (req.url !== '/provider/v1/models?view=client') return false;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"catalogVersion":"v1","data":[{"id":"slow/one"}');
      setTimeout(() => res.end(']}'), 40);
      return true;
    },
  });
  try {
    const r = await s.proxy.get('/v1/models', { headers: { Authorization: 'Bearer user_test' } });
    assert.equal(r.status, 200);
    assert.deepEqual((await r.json()).data.map((m) => m.id), ['slow/one']);
  } finally { await s.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('/admin/api/models：目录失败时暴露原因并回退，刷新成功后恢复 provider', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ccp-catalog-admin-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ modelRefreshIntervalMs: 0 }));
  let mode = 'fail';
  const s = await setup({
    cwd: dir,
    env: { CC_USE_PROVIDER_MODELS: 'true', CC_ADMIN_TOKEN: 'catalog-admin-token' },
    onRequest(req, res) {
      if (req.url !== '/provider/v1/models?view=client') return false;
      if (mode === 'fail') {
        res.writeHead(503);
        res.end();
        return true;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ catalogVersion: 'fixed-v1', data: [{ id: 'fixed/one', name: 'Fixed' }] }));
      return true;
    },
  });
  const auth = { Authorization: 'Bearer catalog-admin-token' };
  try {
    const before = await (await fetch(s.proxy.base + '/admin/api/models', { headers: auth })).json();
    assert.equal(before.source, 'builtin');
    assert.match(String(before.error), /HTTP 503/);
    assert.equal(before.models.length > 0, true, '失败时回退内置列表');
    mode = 'ok';
    const refresh = await (await s.proxy.post('/admin/api/models/refresh', {}, { ...auth, Origin: s.proxy.base })).json();
    assert.equal(refresh.ok, true);
    assert.equal(refresh.source, 'provider');
    assert.equal(refresh.error, null);
    assert.equal(refresh.count, 1);
    const after = await (await fetch(s.proxy.base + '/admin/api/models', { headers: auth })).json();
    assert.equal(after.source, 'provider');
    assert.equal(after.error, null);
    assert.deepEqual(after.models.map((m) => m.id), ['fixed/one']);
  } finally { await s.close(); rmSync(dir, { recursive: true, force: true }); }
});
