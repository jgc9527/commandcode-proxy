import { useEffect, useRef, useState } from 'react';
import { openEvents, type LogEntry, type Overview, type RequestRecord } from '@/services/admin';

/**
 * 订阅 /admin/api/events 的 SSE 流：metrics / request / log。
 * 页面隐藏（document.hidden）时不关闭连接（SSE 由服务端 1s 推一次），只是调用方自行决定是否渲染。
 */
export function useAdminEvents(opts: {
  onMetrics?: (m: Overview) => void;
  onRequest?: (r: RequestRecord) => void;
  onLog?: (l: LogEntry) => void;
  /** SSE 连接建立 / 重连成功（可用于重新拉一次列表，补齐断线期间漏掉的 pending → 完结事件） */
  onOpen?: () => void;
  enabled?: boolean;
}) {
  const [connected, setConnected] = useState(false);
  const ref = useRef(opts);
  ref.current = opts;
  useEffect(() => {
    if (opts.enabled === false) return;
    const close = openEvents({
      onMetrics: (m) => ref.current.onMetrics?.(m),
      onRequest: (r) => ref.current.onRequest?.(r),
      onLog: (l) => ref.current.onLog?.(l),
      onOpen: () => { setConnected(true); ref.current.onOpen?.(); },
      onError: () => setConnected(false),
    });
    return () => { close(); setConnected(false); };
  }, [opts.enabled]);
  return connected;
}
