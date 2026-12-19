/**
 * 模型目录：Provider API 动态拉取（带缓存/条件请求）+ /v1/models。
 */
import { log } from './logger.mjs';
import { upstreamFetch } from './upstream.mjs';
import { MODELS } from './models-builtin.mjs';
import { sendJSON, getApiKey } from './http.mjs';
import { nowUnix } from './util.mjs';
import { CFG } from './runtime.mjs';

export let modelCatalog = null;

export async function fetchModels(apiKey) {
  const cached = modelCatalog;
  if (cached && Date.now() - cached.fetchedAt < CFG.modelRefreshIntervalMs) {
    return cached.models;
  }
  if (!apiKey || !CFG.useProviderModels) return MODELS;

  // 目录接口使用匿名请求。仅当本地有对应的有效列表时才发送条件头。
  const fetchCatalog = (version) => upstreamFetch(`${CFG.apiBase}/provider/v1/models?view=client`, {
    headers: { accept: 'application/json', ...(version ? { 'if-none-match': `"${version}"` } : {}) },
    signal: AbortSignal.timeout(10000),
  });

  try {
    let response = await fetchCatalog(cached?.version);
    if (response.status === 304) {
      if (cached) {
        // 并发刷新可能已经写入另一版目录，不能让旧响应覆盖新快照。
        if (modelCatalog === cached) cached.fetchedAt = Date.now();
        return modelCatalog.models;
      }
      response = await fetchCatalog();
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    const data = await response.json();
    const version = data?.catalogVersion;
    // 版本用作带双引号的 ETag，不能含引号、空白或控制字符。
    if (typeof version !== 'string' || !/^[\x21\x23-\x7e]+$/.test(version)) {
      throw new Error('Invalid catalog version');
    }
    if (!Array.isArray(data.data) || !data.data.length ||
        data.data.some(m => typeof m?.id !== 'string' || !m.id.trim())) {
      throw new Error('Empty or invalid model list');
    }
    const models = data.data.map(m => ({ id: m.id, name: m.name || m.id }));
    if (modelCatalog !== cached) return modelCatalog.models;
    modelCatalog = { models, version, fetchedAt: Date.now() };
    log('info', 'Fetched models from Provider API', { count: models.length, catalogVersion: version });
    return models;
  } catch (e) {
    log('warn', 'Provider models fetch failed', {
      error: e.message, fallback: modelCatalog ? 'cached' : 'hardcoded',
    });
    return modelCatalog?.models ?? MODELS;
  }
}

export async function handleModels(req, res) {
  const apiKey = getApiKey(req.headers);
  const models = await fetchModels(apiKey);
  const now = nowUnix();
  sendJSON(res, 200, {
    object: 'list',
    data: models.map(m => ({
      id: m.id,
      object: 'model',
      created: now,
      owned_by: 'command-code',
    })),
  });
}

export function getModelCatalog() { return modelCatalog; }
export function getModelList() { return modelCatalog ? modelCatalog.models : null; }
export function setModelCatalogForTest(v) { modelCatalog = v; }
export function modelCatalogInfo() {
  const c = modelCatalog;
  return c ? { source: 'cache', version: c.version, fetchedAt: c.fetchedAt, count: c.models.length } : null;
}
export async function refreshModelsNow(apiKey) {
  if (modelCatalog) modelCatalog.fetchedAt = 0; // 强制过期
  return fetchModels(apiKey);
}
