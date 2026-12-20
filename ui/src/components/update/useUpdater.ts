import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type UpdateInfo, type UpdateStatus } from '@/services/admin';

export interface UpdaterState {
  info: UpdateInfo | null;
  status: UpdateStatus | null;
  applying: boolean;
  error: string;
  check: (refresh?: boolean) => Promise<UpdateInfo | null>;
  apply: () => Promise<void>;
}

/** 自更新状态机：检查、启动更新、轮询下载进度，重启阶段轮询 /health 后自动刷新页面。 */
export function useUpdater(active = true): UpdaterState {
  const [info, setInfo] = useState<UpdateInfo | null>(null);
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState('');
  const intervalRef = useRef<number | null>(null);
  const timeoutRef = useRef<number | null>(null);

  const stop = useCallback(() => {
    if (intervalRef.current !== null) { window.clearInterval(intervalRef.current); intervalRef.current = null; }
    if (timeoutRef.current !== null) { window.clearTimeout(timeoutRef.current); timeoutRef.current = null; }
  }, []);

  const check = useCallback(async (refresh = false) => {
    try {
      const next = await api.updateInfo(refresh);
      setInfo(next);
      if (next.error) setError(next.error);
      return next;
    } catch (e: any) {
      if (e?.status !== 401) setError(e?.message || '检查更新失败');
      return null;
    }
  }, []);

  useEffect(() => {
    if (active) check(false);
  }, [active, check]);

  useEffect(() => () => stop(), [stop]);

  const waitForRestart = useCallback(() => {
    const deadline = Date.now() + 120 * 1000;
    const tick = async () => {
      try {
        const r = await fetch('/health', { cache: 'no-store' });
        if (r.ok) { window.location.reload(); return; }
      } catch { /* 重启中连接被拒绝是正常的 */ }
      if (Date.now() > deadline) {
        setError('服务重启超时，请手动刷新页面。');
        setApplying(false);
        return;
      }
      timeoutRef.current = window.setTimeout(tick, 900);
    };
    timeoutRef.current = window.setTimeout(tick, 900);
  }, []);

  const startPolling = useCallback(() => {
    stop();
    intervalRef.current = window.setInterval(async () => {
      try {
        const s = await api.updateStatus();
        setStatus(s);
        if (s.phase === 'restarting') {
          stop();
          waitForRestart();
        } else if (s.phase === 'done') {
          setApplying(false);
          stop();
        } else if (s.phase === 'error') {
          setApplying(false);
          setError(s.error || '更新失败');
          stop();
        }
      } catch { /* 服务重启期间请求会失败，保持轮询 */ }
    }, 800);
  }, [stop, waitForRestart]);

  const apply = useCallback(async () => {
    setError('');
    setApplying(true);
    setStatus({ phase: 'downloading', downloaded: 0, total: info?.assetSize || 0 });
    try {
      await api.updateApply();
      startPolling();
    } catch (e: any) {
      setError(e?.message || '更新失败');
      setApplying(false);
    }
  }, [info?.assetSize, startPolling]);

  return { info, status, applying, error, check, apply };
}
