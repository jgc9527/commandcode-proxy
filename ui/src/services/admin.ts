/**
 * 管理面 API 客户端（/admin/api/*）。会话走 HttpOnly Cookie，credentials 默认 same-origin。
 */
export type Protocol = 'chat' | 'responses' | 'messages';
export type Outcome = 'pending' | 'ok' | 'retry_recovered' | 'error' | 'rate_limited' | 'upstream_error' | 'aborted' | 'timeout' | 'zero_output' | 'incomplete';

export interface RequestRecord {
  id: string;
  ts: number;
  endTs: number;
  protocol: Protocol;
  model: string;
  stream: boolean;
  status: number;
  outcome: Outcome;
  errorType: string | null;
  latencyMs: number;
  ttftMs: number | null;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  retries: number;
  keyId: string | null;
  bytesIn: number;
  bytesOut: number;
  // 以下字段仅单条详情（GET /admin/api/requests/:id）返回；列表与 SSE 摘要不含。
  apiKey?: string;
  upstreamKey?: string;
  requestBody?: string;
  responseBody?: string;
  requestBodyTruncated?: boolean;
  responseBodyTruncated?: boolean;
}

export interface Overview {
  ts: number;
  version: string;
  uptimeMs: number;
  rssMB: number;
  inflight: number;
  maxInflight: number;
  rps: number;
  rpm: number;
  req1m: number;
  errorRate1m: number;
  p50Ms: number | null;
  spark: { chat: number[]; responses: number[]; messages: number[] };
  sparkTokens?: number[];
  tokens1m?: number;
  tokensIn1m?: number;
  tokensOut1m?: number;
  cachedTokens1m?: number;
  tokens?: {
    today: TokenTotals;
    dayStart: number;
  };
  retry: { rewinds: number; recovered: number };
  consecutiveTimeouts: number;
  upstream: {
    base: string; host: string; version: string; versionSource: string | null;
    versionCheckedAt: number | null; versionError: string | null; ok: boolean; proxy: string;
  };
  models: { count: number; version: string | null; source: string; fetchedAt: number | null; refreshIntervalMs: number };
  requests: number;
  keys: number;
  webSearch: boolean;
  zdr: boolean;
  logLevel: string;
  account?: AccountSummary;
}

export interface TokenTotals {
  inputTokens: number; outputTokens: number; cachedTokens: number; totalTokens: number; requests?: number;
}

/** 已登录的 Command Code 账号（来自 config.json 的 apiKey，不含密钥明文） */
export interface AccountSummary {
  loggedIn: boolean;
  userId?: string;
  userName?: string;
  keyName?: string;
  keyMask?: string;
  source?: string;
  authenticatedAt?: string;
  planName?: string;
  planTier?: string;
  planStatus?: string;
  credits?: AccountCredits;
  usage?: AccountUsage;
  todayUsage?: AccountUsage;
}

export interface AccountStartResult {
  state: string; authUrl: string; expiresInMs: number;
  callbackPort?: number; callbackHost?: string; scope?: string; callbackUrl?: string;
}
export interface AccountStatusResult {
  status: 'pending' | 'ok' | 'error' | 'expired';
  errCode?: string;
  error?: string;
  expiresAt?: number;
  user?: { userId?: string; userName?: string; keyName?: string; keyMask?: string };
}

export interface AccountWindow { used: number; cap: number; exceeded: boolean; resetAt: number }

export interface AccountCredits {
  monthlyCredits: number; purchasedCredits: number; freeCredits: number;
  monthlyReported: boolean; purchasedReported: boolean; freeReported?: boolean;
  monthlyCreditsGranted?: number;
  fiveHour?: AccountWindow; weekly?: AccountWindow; all?: AccountWindow;
}

export interface AccountPlan {
  planId: string; name: string; tier: string; tierWeight: number;
  status?: string; monthlyCredits: number | null;
  currentPeriodStart?: number; currentPeriodEnd?: number; source?: string;
}

export interface AccountUsage {
  totalCount: number; totalCost: number; successRate: number; completedCount: number; failedCount: number;
  totalTokensIn: number; totalTokensOut: number; totalTokens?: number; totalCredits: number; periodBasis: string; periodStart?: number;
}

export interface AccountDetails {
  loggedIn: boolean; fetchedAt?: number;
  binding?: { keyMask?: string; keyName?: string; source?: string; authenticatedAt?: string; userName?: string; userId?: string };
  account?: { id: string; name: string; userName: string; orgId?: string };
  plan?: AccountPlan;
  credits?: AccountCredits;
  usage?: AccountUsage;
  todayUsage?: AccountUsage;
  failures?: string[];
  blocked?: string;
}

export interface AccessKeyLimits { period: 'total' | 'daily' | 'monthly'; maxRequests: number; maxTokens: number; rpm: number }

export interface AccessKeyUsage { window: string; requests: number; tokensIn: number; tokensOut: number }

export interface AccessKeyIP { ip: string; count: number; first: number; last: number }

export interface AccessKeyItem {
  id: string; name: string; mask: string; createdAt: number; revokedAt?: number;
  limits: AccessKeyLimits; models?: string[]; usage: AccessKeyUsage; tokens: number;
  lastUsedAt?: number; lastIP?: string; ips?: AccessKeyIP[];
}

export interface AccessKeysPayload { items: AccessKeyItem[]; count: number; active: number; requireAccessKey: boolean }

export interface AccessKeyCreateResult { ok: true; key: string; item: AccessKeyItem }

/** Agent 密钥用量限制（周期配额 + RPM） */
export interface AgentKeyLimits { period: string; maxRequests: number; rpm: number }

/** Agent 密钥单个资源的操作权限（read 必填，write 目前仅 config 使用） */
export interface AgentKeyResourcePerm { read: boolean; write?: boolean }

/** Agent 密钥数据范围（项目 / 账号字段 / 配置键 / 日志级别 / 请求正文 / 最大行数） */
export interface AgentKeyDataScope {
  projects?: string[];
  accountFields?: string[];
  configKeys?: string[];
  logLevels?: string[];
  includeBodies?: boolean;
  maxRows?: number;
}

/** Agent 密钥权限集合：资源权限矩阵 + 数据范围 */
export interface AgentKeyPermissions { resources: Record<string, AgentKeyResourcePerm>; data: AgentKeyDataScope }

/** Agent 密钥当前周期用量 */
export interface AgentKeyUsage { window: string; requests: number }

/** Agent 密钥来源 IP 使用记录 */
export interface AgentKeyIPUse { ip: string; count: number; first: number; last: number }

/** Agent 密钥列表/详情条目（mask 为掩码，完整密钥只在创建/轮换时返回一次） */
export interface AgentKeyItem {
  id: string; name: string; mask: string;
  createdAt: number; updatedAt: number; revokedAt?: number;
  permissions: AgentKeyPermissions; limits: AgentKeyLimits; usage: AgentKeyUsage;
  lastUsedAt?: number; lastIP?: string; ips?: AgentKeyIPUse[];
}

/** Agent 密钥列表响应（projectSlug 为当前项目标识，用于数据范围提示） */
export interface AgentKeysPayload { items: AgentKeyItem[]; count: number; active: number; projectSlug: string }

/** Agent 操作审计记录（items 按时间倒序） */
export interface AgentAuditRecord {
  seq: number; id: string; ts: number; endTs: number; durationMs: number;
  method: string; path: string; query?: string;
  resource?: string; action?: string; project?: string;
  keyId?: string; keyName?: string; keyMask?: string;
  clientIp?: string; userAgent?: string;
  status: number; ok: boolean; result: string;
  errorCode?: string; errorMessage?: string;
  dataScope?: { resource?: string; maxRows?: number; includeBodies?: boolean; returned?: number };
  bytesOut: number;
}

/** Agent 操作审计查询响应 */
export interface AgentAuditPayload { items: AgentAuditRecord[]; total: number }

export interface AutoUpdatedInfo { version: string; at: number }

export interface UpdateInfo {
  currentVersion: string; latestVersion?: string; updateAvailable: boolean;
  releaseName?: string; releaseUrl?: string; notes?: string; publishedAt?: string;
  checkedAt: number; assetName?: string; assetSize?: number; platform: string;
  canApply: boolean; disabled: boolean; error?: string;
  checkIntervalMs?: number; autoUpdate?: boolean; snoozeMinutes?: number; autoUpdated?: AutoUpdatedInfo;
  applying?: boolean;
}

export interface UpdateStatus {
  phase: 'idle' | 'downloading' | 'verifying' | 'applying' | 'restarting' | 'done' | 'error';
  downloaded: number; total: number; targetVersion?: string; error?: string;
}

export interface LogEntry { seq: number; ts: string; level: string; msg: string; data?: unknown }

export interface KeyState {
  keyMask: string; keyHash: string; thumbmark: string; thumbmarkFull: string;
  components: Record<string, unknown>; initialized: boolean; nextInitAt: number | null;
  lastSeen: number | null; nextInitInMs: number | null;
}

export interface ConfigSnapshot {
  values: Record<string, unknown>;
  sources: Record<string, 'file' | 'env' | 'default'>;
  envCovered: string[];
  restartRequired: string[];
  parseError: string | null;
  configFile: string;
  adminTokenSet: boolean;
  adminTokenSource: string;
}

export interface ConfigUpdateResult {
  ok: boolean; applied: Record<string, unknown>; rejected: Record<string, string>;
  restartRequired: string[]; fingerprintChanged: boolean;
}

export interface RequestLogStats {
  count: number; dbBytes: number; walBytes: number;
  maxCount: number; maxMb: number; bodyMaxKb: number;
  path: string; oldestTs: number | null; newestTs: number | null;
  available: boolean; fileExists: boolean;
}

export interface ModelPlanInfo {
  planId?: string; name?: string; tier?: string; tierWeight?: number; status?: string;
  monthlyCredits?: number | null; currentPeriodStart?: number; currentPeriodEnd?: number;
  source?: string; detected?: boolean; onDemand?: boolean;
}

export interface ModelTierInfo { key: string; label: string }

export interface AnnotatedModel {
  id: string; name: string; tier?: string; tierLabel?: string; tierKnown?: boolean; free?: boolean; available?: boolean;
}

export interface ModelsPayload {
  source: 'provider' | 'builtin' | 'cache' | 'builtin-off';
  version: string | null; fetchedAt: number | null; refreshIntervalMs: number;
  useProviderModels: boolean; error: string | null;
  usePlanFilter?: boolean; plan?: ModelPlanInfo; tiers?: ModelTierInfo[];
  counts?: { total: number; available: number; unknown: number };
  models: AnnotatedModel[];
}

async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401 && path !== '/admin/api/session') {
    throw new ApiAuthError('未登录或会话已过期');
  }
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  if (!res.ok) {
    const msg = (json && (json.error?.message || json.error)) || `HTTP ${res.status}`;
    throw new ApiError(typeof msg === 'string' ? msg : JSON.stringify(msg), res.status);
  }
  return json as T;
}

export class ApiError extends Error { status: number; constructor(message: string, status: number) { super(message); this.status = status; } }
export class ApiAuthError extends ApiError { constructor(message: string) { super(message, 401); } }

export const api = {
  session: () => req<{ authenticated: boolean; version?: string }>('GET', '/admin/api/session'),
  login: (token: string) => req<{ ok: true }>('POST', '/admin/api/session', { token }),
  logout: () => req<{ ok: true }>('DELETE', '/admin/api/session'),
  // Command Code 账号绑定（控制台内「账号」页使用，需已登录控制台）
  accountStart: () => req<AccountStartResult>('POST', '/admin/api/account/start', {}),
  accountStatus: (state: string) => req<AccountStatusResult>('GET', `/admin/api/account/status?state=${encodeURIComponent(state)}`),
  accountCancel: (state: string) => req<{ ok: true }>('POST', '/admin/api/account/cancel', { state }),
  accountDetails: (refresh = false) => req<AccountDetails>('GET', '/admin/api/account/details' + (refresh ? '?refresh=1' : '')),
  accountToken: (apiKey: string) => req<{ ok: true; user: { userId?: string; userName?: string; keyMask?: string } }>('POST', '/admin/api/account/token', { apiKey }),
  account: () => req<AccountSummary>('GET', '/admin/api/account'),
  accountUnlink: () => req<{ ok: true }>('DELETE', '/admin/api/account'),
  overview: () => req<Overview>('GET', '/admin/api/overview'),
  requests: (q: { protocol?: string; outcome?: string; model?: string; q?: string; limit?: number; before?: string; from?: number; to?: number } = {}) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== '' && v !== 'all') p.set(k, String(v));
    return req<{ items: RequestRecord[]; total?: number }>('GET', '/admin/api/requests' + (p.toString() ? '?' + p : ''));
  },
  request: (id: string) => req<RequestRecord>('GET', `/admin/api/requests/${id}`),
  keys: () => req<{ items: KeyState[]; maxInflight: number }>('GET', '/admin/api/keys'),
  resetKey: (hash: string) => req<{ ok: true }>('DELETE', `/admin/api/keys/${hash}`),
  models: (opts: { plan?: string; available?: boolean } = {}) => {
    const p = new URLSearchParams();
    if (opts.plan && opts.plan !== 'all') p.set('plan', opts.plan);
    if (opts.available) p.set('available', '1');
    return req<ModelsPayload>('GET', '/admin/api/models' + (p.toString() ? '?' + p : ''));
  },
  refreshModels: () => req<{ ok: boolean; error: string | null; source: string; version: string | null; fetchedAt: number | null; count: number }>('POST', '/admin/api/models/refresh'),
  config: () => req<ConfigSnapshot>('GET', '/admin/api/config'),
  saveConfig: (patch: Record<string, unknown>) => req<ConfigUpdateResult>('PUT', '/admin/api/config', patch),
  logs: (q: { level?: string; limit?: number; before?: number } = {}) => {
    const p = new URLSearchParams();
    if (q.level && q.level !== 'all') p.set('level', q.level);
    if (q.limit) p.set('limit', String(q.limit));
    if (q.before) p.set('before', String(q.before));
    return req<{ items: LogEntry[]; seq: number; cap: number; level: string }>('GET', '/admin/api/logs' + (p.toString() ? '?' + p : ''));
  },
  logsDownloadUrl: (level = 'all') => `/admin/api/logs/download?level=${encodeURIComponent(level)}`,
  requestStats: () => req<RequestLogStats>('GET', '/admin/api/requests/stats'),
  // 代理访问密钥（sk-ccp-…）
  accessKeys: () => req<AccessKeysPayload>('GET', '/admin/api/access-keys'),
  createAccessKey: (body: { name: string; models: string[]; limits: AccessKeyLimits }) => req<AccessKeyCreateResult>('POST', '/admin/api/access-keys', body),
  updateAccessKey: (id: string, body: { name?: string; models?: string[]; limits?: AccessKeyLimits }) => req<{ ok: true; item: AccessKeyItem }>('PUT', `/admin/api/access-keys/${id}`, body),
  deleteAccessKey: (id: string) => req<{ ok: true }>('DELETE', `/admin/api/access-keys/${id}`),
  accessKeyAction: (id: string, action: 'revoke' | 'rotate' | 'reset-usage') => req<{ ok: true; item?: AccessKeyItem; key?: string }>('POST', `/admin/api/access-keys/${id}/${action}`, {}),
  // Agent 密钥（sk-agt-…，供 AI Agent 访问 /agent/v1/*）
  agentKeys: () => req<AgentKeysPayload>('GET', '/admin/api/agent-keys'),
  createAgentKey: (body: { name: string; permissions: AgentKeyPermissions; limits: AgentKeyLimits }) =>
    req<{ ok: boolean; key: string; item: AgentKeyItem }>('POST', '/admin/api/agent-keys', body),
  updateAgentKey: (id: string, body: { name?: string; permissions?: AgentKeyPermissions; limits?: AgentKeyLimits }) =>
    req<{ ok: boolean; item: AgentKeyItem }>('PUT', `/admin/api/agent-keys/${id}`, body),
  deleteAgentKey: (id: string) => req<{ ok: boolean }>('DELETE', `/admin/api/agent-keys/${id}`),
  agentKeyAction: (id: string, action: 'revoke' | 'rotate' | 'reset-usage') =>
    req<{ ok: boolean; item: AgentKeyItem; key?: string }>('POST', `/admin/api/agent-keys/${id}/${action}`, {}),
  agentAudit: (params: Record<string, string | number | undefined> = {}) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '' && v !== 'all') p.set(k, String(v));
    return req<AgentAuditPayload>('GET', '/admin/api/agent-audit' + (p.toString() ? '?' + p : ''));
  },
  // 自更新
  updateInfo: (refresh = false) => req<UpdateInfo>('GET', '/admin/api/update' + (refresh ? '?refresh=1' : '')),
  updateApply: () => req<{ ok: true; targetVersion?: string; alreadyRunning?: boolean }>('POST', '/admin/api/update/apply', {}),
  updateStatus: () => req<UpdateStatus>('GET', '/admin/api/update/status'),
  updateAck: () => req<{ ok: true }>('POST', '/admin/api/update/ack', {}),
};

/** SSE 事件流：断线指数退避重连。返回关闭函数。 */
export function openEvents(handlers: {
  onMetrics?: (m: Overview) => void;
  onRequest?: (r: RequestRecord) => void;
  onLog?: (l: LogEntry) => void;
  onOpen?: () => void;
  onError?: () => void;
}): () => void {
  let es: EventSource | null = null;
  let closed = false;
  let retry = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const connect = () => {
    if (closed) return;
    es = new EventSource('/admin/api/events', { withCredentials: true });
    es.addEventListener('metrics', (e) => { try { handlers.onMetrics?.(JSON.parse((e as MessageEvent).data)); } catch { /* ignore */ } });
    es.addEventListener('request', (e) => { try { handlers.onRequest?.(JSON.parse((e as MessageEvent).data)); } catch { /* ignore */ } });
    es.addEventListener('log', (e) => { try { handlers.onLog?.(JSON.parse((e as MessageEvent).data)); } catch { /* ignore */ } });
    es.onopen = () => { retry = 0; handlers.onOpen?.(); };
    es.onerror = () => {
      handlers.onError?.();
      try { es?.close(); } catch { /* ignore */ }
      es = null;
      if (closed) return;
      const delay = Math.min(15000, 500 * Math.pow(2, retry++));
      timer = setTimeout(connect, delay);
    };
  };
  connect();
  return () => {
    closed = true;
    if (timer) clearTimeout(timer);
    try { es?.close(); } catch { /* ignore */ }
  };
}
