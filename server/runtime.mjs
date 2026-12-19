/**
 * 运行时配置：config.json 加载 / 环境变量覆写 / 热重算 / 原子写回。
 *
 * 约定：
 *  - 环境变量永远优先于 config.json（UI 上置灰、PUT 拒绝）。
 *  - 所有模块从本文件 import 的 `let` 绑定是 ESM live binding：
 *    applyRuntime() 重新赋值后，其他模块无需重载即可看到新值。
 *  - 需要重启才能生效的只有 host / port。
 */
import { readFileSync, writeFileSync, existsSync, renameSync, copyFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { randomBytes } from 'node:crypto';

export const APP_VERSION = '2.0.0';

export const DEFAULTS = {
  port: 3000,
  host: '0.0.0.0',
  apiBase: 'https://api.commandcode.ai',
  projectSlug: 'cc-proxy',
  apiKey: '',
  logFile: '',
  logLevel: 'info',
  zdr: false,
  upstreamProxy: '',
  fingerprintSalt: '',
  deviceProjectDir: '',
  cliMode: 'agent',
  cliSessionMode: 'interactive',
  emptySystemPlaceholder: true,
  webSearch: false,
  useProviderModels: true,
  modelRefreshIntervalMs: 5 * 60 * 1000,
  webSearchTimeoutMs: 8000,
  streamIdleMs: 30000,
  nonstreamIdleMs: 90000,
  upstreamRetryMax: 2,
  upstreamRetryBaseMs: 400,
  maxInflight: 0,
  clientDrainTimeoutMs: 0,
  maxBodyMb: 100,
  maxToolImageMb: 6,
  keepaliveTimeoutMs: 65000,
  cliVersion: '',
  cliVersionRefreshMs: 24 * 60 * 60 * 1000,
  cliVersionUrl: '',
  adminToken: '',
};

/** 可经环境变量覆写的字段：key → [envName, parser] */
const ENV_MAP = {
  port: ['PORT', (v) => Number.parseInt(v, 10)],
  host: ['HOST', (v) => v],
  apiBase: ['CC_API_BASE', (v) => v],
  projectSlug: ['PROJECT_SLUG', (v) => v],
  logFile: ['LOG_FILE', (v) => v],
  useProviderModels: ['CC_USE_PROVIDER_MODELS', (v) => v !== 'false'],
  zdr: ['CMD_ZDR', (v) => v === '1'],
  fingerprintSalt: ['CC_FINGERPRINT_SALT', (v) => v],
  deviceProjectDir: ['CC_DEVICE_PROJECT_DIR', (v) => v],
  cliMode: ['CC_CLI_MODE', (v) => v],
  cliSessionMode: ['CC_CLI_SESSION_MODE', (v) => v],
  emptySystemPlaceholder: ['CC_EMPTY_SYSTEM_PLACEHOLDER', (v) => v !== 'false'],
  upstreamProxy: ['CC_UPSTREAM_PROXY', (v) => v],
  webSearch: ['CC_WEB_SEARCH', (v) => v === '1'],
  webSearchTimeoutMs: ['CC_WEB_SEARCH_TIMEOUT_MS', (v) => Number.parseInt(v, 10)],
  streamIdleMs: ['CC_STREAM_IDLE_MS', (v) => Number.parseInt(v, 10)],
  nonstreamIdleMs: ['CC_NONSTREAM_IDLE_MS', (v) => Number.parseInt(v, 10)],
  upstreamRetryMax: ['CC_UPSTREAM_RETRY_MAX', (v) => Number.parseInt(v, 10)],
  upstreamRetryBaseMs: ['CC_UPSTREAM_RETRY_BASE_MS', (v) => Number.parseInt(v, 10)],
  maxInflight: ['CC_MAX_INFLIGHT', (v) => Number.parseInt(v, 10)],
  clientDrainTimeoutMs: ['CC_CLIENT_DRAIN_TIMEOUT_MS', (v) => Number.parseInt(v, 10)],
  maxBodyMb: ['CC_MAX_BODY_MB', (v) => Number.parseInt(v, 10)],
  maxToolImageMb: ['CC_MAX_TOOL_IMAGE_MB', (v) => Number.parseFloat(v)],
  keepaliveTimeoutMs: ['CC_KEEPALIVE_TIMEOUT_MS', (v) => Number.parseInt(v, 10)],
  cliVersion: ['CC_VERSION', (v) => v],
  cliVersionRefreshMs: ['CC_VERSION_REFRESH_MS', (v) => Number.parseInt(v, 10)],
  cliVersionUrl: ['CC_VERSION_URL', (v) => v],
  adminToken: ['CC_ADMIN_TOKEN', (v) => v],
};

/** 在启动时由 proxy.mjs 传入的根目录（proxy.mjs 所在目录）。 */
let _rootDir = process.cwd();
export function setRootDir(dir) { _rootDir = dir; }
export function rootDir() { return _rootDir; }
export function configPath() { return resolve(_rootDir, 'config.json'); }

/** 生效配置（原地 mutate，对象引用恒定）。 */
export const CFG = { ...DEFAULTS };

/** 每个字段的来源：'file' | 'env' | 'default' */
const _sources = {};
export function configSource(key) { return _sources[key] || 'default'; }
export function envCoveredKeys() {
  return Object.keys(ENV_MAP).filter((k) => process.env[ENV_MAP[k][0]] !== undefined);
}

/** 读取 config.json（不存在/损坏时返回 {} 并记录解析错误）。 */
let _parseError = null;
export function readConfigFile() {
  _parseError = null;
  const p = configPath();
  if (!existsSync(p)) return {};
  try {
    const v = JSON.parse(readFileSync(p, 'utf-8'));
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('config.json 不是 JSON 对象');
    return v;
  } catch (e) {
    _parseError = e.message;
    return {};
  }
}
export function configParseError() { return _parseError; }

function applyEnvAndFile(fileValues) {
  for (const key of Object.keys(DEFAULTS)) {
    const env = ENV_MAP[key];
    let value;
    let source = 'default';
    if (env && process.env[env[0]] !== undefined) {
      const parsed = env[1](process.env[env[0]]);
      if (parsed !== undefined && !Number.isNaN(parsed)) { value = parsed; source = 'env'; }
    }
    if (source !== 'env' && Object.prototype.hasOwnProperty.call(fileValues, key)) {
      value = fileValues[key];
      source = typeof value === 'undefined' ? 'default' : 'file';
    }
    if (source === 'default') value = DEFAULTS[key];
    _sources[key] = source;
    CFG[key] = value;
  }
  // 保留用户 config.json 里的未知字段（写回时不丢）
  for (const key of Object.keys(fileValues)) {
    if (!Object.prototype.hasOwnProperty.call(DEFAULTS, key)) CFG[key] = fileValues[key];
  }
}

/* ── 由 CFG 派生的运行时数值（live binding，热生效） ── */
export let MAX_BODY_SIZE = 100 * 1024 * 1024;
export let STREAM_IDLE_TIMEOUT_MS = 30000;
export let NONSTREAM_IDLE_TIMEOUT_MS = 90000;
export let UPSTREAM_RETRY_MAX = 2;
export let UPSTREAM_RETRY_BASE_MS = 400;
export let MAX_INFLIGHT = 0;
export let CLIENT_DRAIN_TIMEOUT_MS = 0;
export let WEB_SEARCH_TIMEOUT_MS = 8000;
export let MAX_TOOL_IMAGE_BYTES = 6 * 1024 * 1024;
export let KEEPALIVE_TIMEOUT_MS = 65000;
export let UPSTREAM_PROXY = '';
export let CC_VERSION_PIN = null;
export let CC_VERSION_REFRESH_MS = 24 * 60 * 60 * 1000;
export let CC_VERSION_URLS = [];
export const DEVICE_PROFILE = {
  platform: 'win32',
  arch: 'x64',
  osRelease: '10.0.22631',
  isContainer: false,
  projectDir: 'C:\\Users\\dev\\projects\\app',
};

function positiveInt(v, dflt) {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : dflt;
}
function nonNegativeInt(v, dflt) {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) && n >= 0 ? n : dflt;
}

/** 重新计算派生值。任何 CFG 变更之后都必须调用。 */
export function applyRuntime() {
  MAX_BODY_SIZE = positiveInt(CFG.maxBodyMb, 100) * 1024 * 1024;
  STREAM_IDLE_TIMEOUT_MS = positiveInt(CFG.streamIdleMs, 30000);
  NONSTREAM_IDLE_TIMEOUT_MS = positiveInt(CFG.nonstreamIdleMs, 90000);
  UPSTREAM_RETRY_MAX = nonNegativeInt(CFG.upstreamRetryMax, 2);
  UPSTREAM_RETRY_BASE_MS = positiveInt(CFG.upstreamRetryBaseMs, 400);
  MAX_INFLIGHT = positiveInt(CFG.maxInflight, 0) === 1 && CFG.maxInflight === 0 ? 0 : positiveInt(CFG.maxInflight, 0);
  CLIENT_DRAIN_TIMEOUT_MS = nonNegativeInt(CFG.clientDrainTimeoutMs, 0);
  WEB_SEARCH_TIMEOUT_MS = positiveInt(CFG.webSearchTimeoutMs, 8000);
  const imgMb = Number.parseFloat(CFG.maxToolImageMb);
  MAX_TOOL_IMAGE_BYTES = Number.isFinite(imgMb) && imgMb > 0 ? Math.round(imgMb * 1024 * 1024) : 0;
  KEEPALIVE_TIMEOUT_MS = positiveInt(CFG.keepaliveTimeoutMs, 65000);
  UPSTREAM_PROXY = CFG.upstreamProxy || '';
  DEVICE_PROFILE.projectDir = CFG.deviceProjectDir || 'C:\\Users\\dev\\projects\\app';
  CC_VERSION_PIN = String(CFG.cliVersion || '').trim() || null;
  CC_VERSION_REFRESH_MS = nonNegativeInt(CFG.cliVersionRefreshMs, 24 * 60 * 60 * 1000);
  const custom = String(CFG.cliVersionUrl || '').trim();
  CC_VERSION_URLS = custom ? [custom] : [
    'https://registry.npmjs.org/command-code/latest',
    'https://registry.npmmirror.com/command-code/latest',
  ];
}

/**
 * 启动初始化：读 config.json → 应用 env → 首次运行生成 adminToken 并写回 → 应用派生值。
 * 返回 { createdAdminToken }。
 */
export function initRuntime() {
  const fileValues = readConfigFile();
  applyEnvAndFile(fileValues);
  let createdAdminToken = false;
  if (!CFG.adminToken) {
    CFG.adminToken = randomBytes(16).toString('hex');
    _sources.adminToken = 'file';
    createdAdminToken = true;
    try { writeConfigFile({ ...fileValues, adminToken: CFG.adminToken }); } catch { /* 只读目录时仅内存生效 */ }
  }
  applyRuntime();
  return { createdAdminToken };
}

/** 原子写回 config.json：保留文件中未识别的字段，先写 .tmp 再 rename，并备份一份 .bak。 */
export function writeConfigFile(values) {
  const p = configPath();
  const tmp = p + '.tmp';
  const body = JSON.stringify(values, null, 2) + '\n';
  writeFileSync(tmp, body, 'utf-8');
  if (existsSync(p)) {
    try { copyFileSync(p, p + '.bak'); } catch { /* best effort */ }
  }
  renameSync(tmp, p);
}

/* ── 供配置页使用：校验 + 应用到 CFG，并写回文件 ── */

const FIELD_RULES = {
  port: { type: 'int', min: 1, max: 65535 },
  host: { type: 'string', restart: true },
  apiBase: { type: 'url' },
  projectSlug: { type: 'string' },
  apiKey: { type: 'string' },
  logFile: { type: 'string' },
  logLevel: { type: 'enum', values: ['debug', 'info', 'warn', 'error'] },
  zdr: { type: 'bool' },
  upstreamProxy: { type: 'proxyUrl' },
  fingerprintSalt: { type: 'string', sensitive: true },
  deviceProjectDir: { type: 'string' },
  cliMode: { type: 'enum', values: ['agent', 'learning', 'custom-agent', 'custom-agent-create', 'title-gen', 'tool-desc', 'compact', 'vision'] },
  cliSessionMode: { type: 'enum', values: ['interactive', 'non-interactive'] },
  emptySystemPlaceholder: { type: 'bool' },
  webSearch: { type: 'bool' },
  useProviderModels: { type: 'bool' },
  modelRefreshIntervalMs: { type: 'int', min: 0 },
  webSearchTimeoutMs: { type: 'int', min: 1 },
  streamIdleMs: { type: 'int', min: 1 },
  nonstreamIdleMs: { type: 'int', min: 1 },
  upstreamRetryMax: { type: 'int', min: 0 },
  upstreamRetryBaseMs: { type: 'int', min: 1 },
  maxInflight: { type: 'int', min: 0 },
  clientDrainTimeoutMs: { type: 'int', min: 0 },
  maxBodyMb: { type: 'int', min: 1 },
  maxToolImageMb: { type: 'number', min: 0 },
  keepaliveTimeoutMs: { type: 'int', min: 1 },
  cliVersion: { type: 'string' },
  cliVersionRefreshMs: { type: 'int', min: 0 },
  cliVersionUrl: { type: 'string' },
  adminToken: { type: 'adminToken' },
};

function validateField(key, value) {
  const rule = FIELD_RULES[key];
  if (!rule) return { ok: false, reason: '未知字段' };
  switch (rule.type) {
    case 'int': {
      const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
      if (typeof n !== 'number' || !Number.isInteger(n)) return { ok: false, reason: '需要整数' };
      if (rule.min !== undefined && n < rule.min) return { ok: false, reason: `不能小于 ${rule.min}` };
      if (rule.max !== undefined && n > rule.max) return { ok: false, reason: `不能大于 ${rule.max}` };
      return { ok: true, value: n };
    }
    case 'number': {
      const n = typeof value === 'string' ? Number(value) : value;
      if (typeof n !== 'number' || !Number.isFinite(n)) return { ok: false, reason: '需要数字' };
      if (rule.min !== undefined && n < rule.min) return { ok: false, reason: `不能小于 ${rule.min}` };
      return { ok: true, value: n };
    }
    case 'bool':
      if (typeof value !== 'boolean') return { ok: false, reason: '需要布尔值' };
      return { ok: true, value };
    case 'enum':
      if (!rule.values.includes(value)) return { ok: false, reason: `可选值：${rule.values.join(' / ')}` };
      return { ok: true, value };
    case 'url': {
      try {
        const u = new URL(String(value));
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, reason: '只支持 http(s):// 地址' };
        return { ok: true, value: String(value).replace(/\/+$/, '') };
      } catch { return { ok: false, reason: '不是有效的 URL' }; }
    }
    case 'proxyUrl': {
      const v = String(value || '').trim();
      if (!v) return { ok: true, value: '' };
      try {
        const u = new URL(v);
        if (u.protocol !== 'http:') return { ok: false, reason: '只支持 http:// CONNECT 代理' };
        return { ok: true, value: v };
      } catch { return { ok: false, reason: '不是有效的 URL（格式 http://host:port）' }; }
    }
    case 'adminToken': {
      const v = String(value || '');
      if (v.length < 8) return { ok: false, reason: '管理令牌至少需要 8 个字符' };
      return { ok: true, value: v };
    }
    case 'string':
    default:
      return { ok: true, value: String(value ?? '') };
  }
}

/**
 * 应用一次配置更新：校验 → 写 config.json（保留未知字段）→ 更新 CFG → 重算派生值。
 * 返回 { ok, applied, rejected, restartRequired, fingerprintChanged }。
 */
export function updateConfig(patch) {
  const applied = {};
  const rejected = {};
  const fileValues = readConfigFile();
  for (const [key, raw] of Object.entries(patch || {})) {
    if (!Object.prototype.hasOwnProperty.call(DEFAULTS, key)) { rejected[key] = '未知字段'; continue; }
    if (configSource(key) === 'env') { rejected[key] = `由环境变量 ${ENV_MAP[key][0]} 覆写，界面不可修改`; continue; }
    const v = validateField(key, raw);
    if (!v.ok) { rejected[key] = v.reason; continue; }
    applied[key] = v.value;
  }
  if (Object.keys(applied).length === 0) {
    return { ok: false, applied: {}, rejected, restartRequired: [], fingerprintChanged: false };
  }
  // 需要重启的字段在写文件后由 runtime 反映，但监听不重启
  const restartRequired = Object.keys(applied).filter((k) => FIELD_RULES[k]?.restart);
  const fingerprintChanged = ('fingerprintSalt' in applied && applied.fingerprintSalt !== CFG.fingerprintSalt)
    || ('deviceProjectDir' in applied && applied.deviceProjectDir !== CFG.deviceProjectDir);
  const nextFile = { ...fileValues, ...applied };
  writeConfigFile(nextFile);
  _sources[Object.keys(applied)[0]] = 'file';
  for (const k of Object.keys(applied)) _sources[k] = 'file';
  Object.assign(CFG, applied);
  applyRuntime();
  return { ok: true, applied, rejected, restartRequired, fingerprintChanged };
}

/** 配置页需要的快照（敏感字段只给掩码/布尔）。 */
export function configSnapshot() {
  const values = {};
  for (const key of Object.keys(DEFAULTS)) {
    let v = CFG[key];
    if (key === 'adminToken') v = undefined; // 不回显
    if (key === 'fingerprintSalt' && v) v = '••••••（已设置）';
    values[key] = v;
  }
  return {
    values,
    sources: Object.fromEntries(Object.keys(DEFAULTS).map((k) => [k, configSource(k)])),
    envCovered: envCoveredKeys(),
    restartRequired: ['host', 'port'],
    parseError: configParseError(),
    configFile: 'config.json',
    adminTokenSet: !!CFG.adminToken,
    adminTokenSource: configSource('adminToken'),
  };
}

export const FIELD_META = FIELD_RULES;
