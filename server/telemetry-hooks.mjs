/**
 * 遥测钩子：
 *  - wrapHandler(protocol, fn)：路由层统一包装 —— 计时、res 字节/首字计数、finish/close 时落一条遥测记录。
 *  - handler 成功路径可额外设置：
 *      res._ccpUsage = { inputTokens, outputTokens, cachedTokens }
 *      res._ccpOutcome = 'ok' | 'retry_recovered' | 'zero_output' | 'incomplete' | 'timeout'
 *      res._ccpRetries = n
 *      res._ccpErrorType = 'rate_limit' | ...
 *  - initTelemetry()：仅打一条启动日志（占位）。
 */
import { log } from './logger.mjs';
import { instrumentRes } from './reporter.mjs';
import { finishTelemetry } from './reporter.mjs';
import { recordRequest } from './telemetry.mjs';
import { keyIdOf } from './util.mjs';
import { getApiKey } from './http.mjs';

export function initTelemetry() {
  // 遥测是内存环，无需初始化；保留入口以便将来扩展（如持久化）。
}

export function wrapHandler(protocol, fn) {
  return async function wrapped(req, res) {
    const startedAt = Date.now();
    instrumentRes(res);
    let finalized = false;
    const finalize = (aborted) => {
      if (finalized) return; finalized = true;
      try {
        const body = req._ccpParsedBody || null;
        const model = (body && typeof body === 'object' && (body.model || '')) || '';
        const stream = !!(body && body.stream === true);
        let outcome = res._ccpOutcome || null;
        let errorType = res._ccpErrorType || null;
        const status = res.statusCode || 0;
        if (aborted && !res.writableEnded) outcome = outcome || 'aborted';
        if (!outcome) {
          if (status >= 400) { outcome = status === 429 ? 'rate_limited' : (status >= 500 ? 'upstream_error' : 'error'); errorType = errorType || String(status); }
          else outcome = 'ok';
        }
        const usage = res._ccpUsage || {};
        const st = res._ccpMetrics;
        const ttft = st && st.firstByteAt !== null ? st.firstByteAt - startedAt : null;
        finishTelemetry({
          protocol, model, stream, status, outcome, errorType,
          startedAt, ttftMs: ttft,
          inputTokens: usage.inputTokens || 0, outputTokens: usage.outputTokens || 0, cachedTokens: usage.cachedTokens || 0,
          retries: res._ccpRetries || 0,
          apiKey: safeKey(req),
          bytesOut: st ? st.bytesOut : 0,
        });
      } catch { /* 遥测绝不能影响请求 */ }
    };
    res.once('finish', () => finalize(false));
    res.once('close', () => finalize(!res.writableEnded));
    try {
      return await fn(req, res);
    } catch (e) {
      res._ccpErrorType = e?.code || e?.name || 'unhandled';
      throw e;
    }
  };
}

function safeKey(req) { try { return getApiKey(req.headers); } catch { return null; } }
