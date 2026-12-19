/**
 * 遥测：请求环形缓冲（只存元数据，不存请求体/密钥明文）+ 每秒桶 + 订阅（SSE 用）。
 */
const REQ_CAP = 2000;
const records = [];
let seq = 0;
const subscribers = new Set();

/* 秒桶：60 个。每桶 {t, total, errors, byProto:{chat,responses,messages}, tokensIn, tokensOut} */
const BUCKETS = 60;
const buckets = Array.from({ length: BUCKETS }, () => newBucket(0));
let lastBucketSecond = 0;

function newBucket(sec) {
  return { t: sec, total: 0, errors: 0, byProto: { chat: 0, responses: 0, messages: 0 }, tokensIn: 0, tokensOut: 0 };
}
function nowSec() { return Math.floor(Date.now() / 1000); }
function bucketFor(sec) {
  const b = buckets[((sec % BUCKETS) + BUCKETS) % BUCKETS];
  if (b.t !== sec) { b.t = sec; b.total = 0; b.errors = 0; b.byProto.chat = 0; b.byProto.responses = 0; b.byProto.messages = 0; b.tokensIn = 0; b.tokensOut = 0; }
  return b;
}

export function isErrorOutcome(outcome) {
  return outcome !== 'ok' && outcome !== 'retry_recovered' && outcome !== 'aborted';
}

export function subscribeRequests(fn) {
  subscribers.add(fn);
  return () => subscribers.delete(fn);
}

/**
 * record：在协议 handler 的出口调用。
 * { protocol:'chat'|'responses'|'messages', model, stream, status, outcome, errorType?, latencyMs, ttftMs?, inputTokens, outputTokens, cachedTokens, retries, keyId, bytesIn?, bytesOut? }
 */
export function recordRequest(rec) {
  const ts = Date.now();
  const entry = {
    id: `req_${(++seq).toString(36)}_${ts.toString(36)}`,
    ts,
    endTs: ts,
    protocol: rec.protocol || 'chat',
    model: rec.model || '',
    stream: !!rec.stream,
    status: rec.status ?? 200,
    outcome: rec.outcome || 'ok',
    errorType: rec.errorType || null,
    latencyMs: Math.max(0, Math.round(rec.latencyMs ?? 0)),
    ttftMs: rec.ttftMs === undefined || rec.ttftMs === null ? null : Math.round(rec.ttftMs),
    inputTokens: rec.inputTokens ?? 0,
    outputTokens: rec.outputTokens ?? 0,
    cachedTokens: rec.cachedTokens ?? 0,
    retries: rec.retries ?? 0,
    keyId: rec.keyId || null,
    bytesIn: rec.bytesIn ?? 0,
    bytesOut: rec.bytesOut ?? 0,
  };
  records.push(entry);
  if (records.length > REQ_CAP) records.shift();
  const b = bucketFor(Math.floor(ts / 1000));
  b.total++;
  if (isErrorOutcome(entry.outcome)) b.errors++;
  if (entry.protocol in b.byProto) b.byProto[entry.protocol]++;
  b.tokensIn += entry.inputTokens;
  b.tokensOut += entry.outputTokens;
  for (const cb of subscribers) { try { cb(entry); } catch { /* ignore */ } }
  return entry;
}

/** 查询请求记录：倒序，过滤 protocol/outcome/model/q，游标 before（id），limit。 */
export function queryRequests({ protocol, outcome, model, q, limit = 100, before } = {}) {
  const out = [];
  let start = records.length - 1;
  if (before) { const idx = records.findIndex((r) => r.id === before); if (idx >= 0) start = idx - 1; }
  for (let i = start; i >= 0; i--) {
    const r = records[i];
    if (protocol && protocol !== 'all' && r.protocol !== protocol) continue;
    if (outcome && outcome !== 'all') {
      if (outcome === 'error' ? !isErrorOutcome(r.outcome) : r.outcome !== outcome) continue;
    }
    if (model && model !== 'all' && r.model !== model) continue;
    if (q) {
      const needle = String(q).toLowerCase();
      const hay = `${r.id} ${r.model} ${r.protocol} ${r.outcome} ${r.errorType || ''}`.toLowerCase();
      if (!hay.includes(needle)) continue;
    }
    out.push(r);
    if (out.length >= limit) break;
  }
  return out;
}

export function getRequest(id) {
  return records.find((r) => r.id === id) || null;
}

export function requestCount() { return records.length; }

/** 滚动窗口聚合（给 overview / SSE metrics 用）。 */
export function windowStats() {
  const sec = nowSec();
  let total1m = 0, errors1m = 0, req1m = 0, errors1m2 = 0, rpm = 0, retries1m = 0;
  const spark = { chat: [], responses: [], messages: [] };
  for (let i = BUCKETS - 1; i >= 0; i--) {
    const b = buckets[((sec - i) % BUCKETS + BUCKETS) % BUCKETS];
    const valid = b.t === sec - i;
    const total = valid ? b.total : 0;
    rpm += total;
    if (i < 60) { /* 全窗口就是 60s */ }
    spark.chat.push(valid ? b.byProto.chat : 0);
    spark.responses.push(valid ? b.byProto.responses : 0);
    spark.messages.push(valid ? b.byProto.messages : 0);
  }
  for (let i = 0; i < BUCKETS; i++) {
    const b = buckets[((sec - i) % BUCKETS + BUCKETS) % BUCKETS];
    if (b.t !== sec - i) continue;
    if (i < 60) { req1m += b.total; errors1m += b.errors; }
  }
  // 最近一条（当前秒）与上一秒的速率：rps 用最近 5s 平均更稳
  let recent = 0;
  for (let i = 0; i < 5; i++) {
    const b = buckets[((sec - i) % BUCKETS + BUCKETS) % BUCKETS];
    if (b.t === sec - i) recent += b.total;
  }
  // 近 1 分钟延迟中位数（取最近最多 200 条已结束请求）
  const lat = [];
  for (let i = records.length - 1; i >= 0 && lat.length < 200; i--) {
    if (records[i].ts >= Date.now() - 60000) lat.push(records[i].latencyMs);
    else break;
  }
  lat.sort((a, b) => a - b);
  const p50 = lat.length ? lat[Math.floor(lat.length / 2)] : null;
  return {
    rpm,
    rps: +(recent / 5).toFixed(2),
    errors1m,
    errorRate1m: req1m ? +(errors1m / req1m).toFixed(4) : 0,
    p50Ms: p50,
    spark,
    req1m,
  };
}
