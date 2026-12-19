/**
 * 进程级共享状态：在途计数、重试统计、连续超时（原 proxy.mjs 的模块级 let）。
 */
export let inflightCount = 0;
export const upstreamRetryStats = { rewinds: 0, recovered: 0 };
export let consecutiveTimeouts = 0;
export const TIMEOUT_REDUCE_CONTEXT_THRESHOLD = 3;

export function incInflight() { inflightCount++; }
export function decInflight() { if (inflightCount > 0) inflightCount--; }
export function getInflight() { return inflightCount; }
export function resetConsecutiveTimeouts() { consecutiveTimeouts = 0; }
export function incConsecutiveTimeouts() { consecutiveTimeouts++; return consecutiveTimeouts; }
export function getConsecutiveTimeouts() { return consecutiveTimeouts; }
export function onRetryRewind() { upstreamRetryStats.rewinds++; }
export function onRetryRecovered() { upstreamRetryStats.recovered++; }
