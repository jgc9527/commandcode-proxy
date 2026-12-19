/**
 * 请求级遥测包装：统计字节 / 首字时间 / 重试次数，并在出口写入遥测环。
 * 只记录元数据，不碰请求体与密钥明文。
 */
import { recordRequest, isErrorOutcome } from './telemetry.mjs';
import { keyIdOf } from './util.mjs';

/** 给 res 挂计数代理（避免改动 handler 里的每个写点）。 */
export function instrumentRes(res) {
  const st = { bytesOut: 0, firstByteAt: null, startedAt: Date.now() };
  const origWrite = res.write.bind(res);
  const origEnd = res.end.bind(res);
  const mark = (chunk) => {
    if (st.firstByteAt === null) st.firstByteAt = Date.now();
    if (chunk) st.bytesOut += typeof chunk === 'string' ? Buffer.byteLength(chunk) : (chunk.length || 0);
  };
  res.write = function (chunk, ...rest) { mark(chunk); return origWrite(chunk, ...rest); };
  res.end = function (chunk, ...rest) { if (chunk) mark(chunk); return origEnd(chunk, ...rest); };
  res._ccpMetrics = st;
  return st;
}

/** 从 res 读出 ttft：首字节时间 - 开始。 */
export function ttftOf(res, startedAt) {
  const m = res._ccpMetrics;
  return m && m.firstByteAt !== null ? m.firstByteAt - startedAt : null;
}
export function bytesOutOf(res) {
  return res._ccpMetrics ? res._ccpMetrics.bytesOut : 0;
}

/**
 * 统一出口：handler 结束时调用一次。res 已发送的 statusCode 作为记录状态。
 * outcome 判定：调用方在已知语义时显式给出（error/timeout/zero_output/incomplete/aborted/ok）。
 */
export function finishTelemetry(opts) {
  try {
    recordRequest({
      protocol: opts.protocol,
      model: opts.model,
      stream: opts.stream,
      status: opts.status ?? (opts.res ? opts.res.statusCode : 200),
      outcome: opts.outcome || (isErrorOutcome(opts.outcome) ? opts.outcome : 'ok'),
      errorType: opts.errorType || null,
      latencyMs: opts.startedAt ? Date.now() - opts.startedAt : 0,
      ttftMs: opts.ttftMs,
      inputTokens: opts.inputTokens ?? 0,
      outputTokens: opts.outputTokens ?? 0,
      cachedTokens: opts.cachedTokens ?? 0,
      retries: opts.retries ?? 0,
      keyId: opts.apiKey ? keyIdOf(opts.apiKey) : null,
      bytesOut: opts.bytesOut ?? 0,
    });
  } catch { /* 遥测失败绝不影响请求 */ }
}
