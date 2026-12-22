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

/** 自更新状态机：检查、启动更新、轮询下载进度，重启阶段等待新版本接管后再刷新页面。 */
export function useUpdater(active = true): UpdaterState {
  const [info, setInfo] = useState<UpdateInfo | null>(null);
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState('');
  const intervalRef = useRef<number | null>(null);
  const timeoutRef = useRef<number | null>(null);
  const infoRef = useRef<UpdateInfo | null>(null);
  infoRef.current = info;
  // 记录当前进程的启动时间（更新前）：重启后新进程的 startedAt 必然不同，用于判断重启是否完成（版本号不变时也可靠）
  const startedAtRef = useRef<number | null>(null);
  const rememberStartedAt = useCallback(async () => {
    try {
      const r = await fetch('/admin/api/session', { cache: 'no-store' });
      const j = r.ok ? await r.json().catch(() => null) as { startedAt?: number } | null : null;
      startedAtRef.current = typeof j?.startedAt === 'number' ? j.startedAt : null;
    } catch { startedAtRef.current = null; }
  }, []);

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

  /**
   * 等待服务重启完成。旧进程关闭前仍可能响应请求，因此不能只看 /health：
   *   - 会话接口返回的版本号等于目标版本 → 新进程已接管；
   *   - 会话接口返回的 startedAt 与更新前不同 → 新进程已接管（同版本/测试包也可靠）；
   *   - 或者期间观察到服务不可达、随后恢复 → 新进程已接管。
   * 满足任一条件后刷新页面（新进程的会话在内存中，刷新后需要重新登录）。
   */
  const waitForRestart = useCallback((targetVersion?: string) => {
    const deadline = Date.now() + 120 * 1000;
    let sawDown = false;
    const before = startedAtRef.current;
    const tick = async () => {
      try {
        const r = await fetch('/admin/api/session', { cache: 'no-store' });
        if (r.ok) {
          const j = await r.json().catch(() => null) as { version?: string; startedAt?: number } | null;
          const v = typeof j?.version === 'string' ? j.version : '';
          const startedAt = typeof j?.startedAt === 'number' ? j.startedAt : 0;
          const versionMatched = !!targetVersion && v === targetVersion;
          const processChanged = before !== null && startedAt > 0 && startedAt !== before;
          if (versionMatched || processChanged || sawDown) {
            window.location.reload();
            return;
          }
        } else {
          sawDown = true;
        }
      } catch { /* 重启中连接被拒绝是正常的 */ sawDown = true; }
      if (Date.now() > deadline) {
        setError('服务重启超时：新版本已就绪，但服务未能自动重启。请检查服务状态（如 systemctl status ccp-console）后手动重启，再刷新页面。');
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
          waitForRestart(s.targetVersion || infoRef.current?.latestVersion);
        } else if (s.phase === 'done') {
          setApplying(false);
          stop();
          // 自动更新在后台完成（NO_RESTART 等未重启场景）后刷新一次信息，让「已自动更新」提示及时出现。
          void check(false);
        } else if (s.phase === 'error') {
          setApplying(false);
          setError(s.error || '更新失败');
          stop();
        }
      } catch {
        // 状态接口失败通常意味着旧进程已关闭（重启中）：停止轮询状态，改为等待新进程接管。
        stop();
        waitForRestart(infoRef.current?.latestVersion);
      }
    }, 800);
  }, [stop, waitForRestart, check]);

  // 已有更新任务在进行中（例如开启自动更新后，检查更新在后台触发了自动下载）：
  // 进入页面/打开设置时直接附着到该任务的进度，而不是仍显示「立即更新」按钮（点击会得到「已有更新任务」）。
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    (async () => {
      try {
        const s = await api.updateStatus();
        if (cancelled) return;
        if (s.phase === 'downloading' || s.phase === 'verifying' || s.phase === 'applying' || s.phase === 'restarting') {
          await rememberStartedAt();
          if (cancelled) return;
          setStatus(s);
          setApplying(true);
          startPolling();
        }
      } catch { /* 状态接口失败（如未登录）时忽略，由后续操作处理 */ }
    })();
    return () => { cancelled = true; };
  }, [active, rememberStartedAt, startPolling]);

  // 检查结果里后端已在执行更新任务（如开启自动更新后，打开页面/点击「检查更新」触发了自动下载）：
  // 接管进度轮询，不显示「立即更新」按钮；若轮询尚未启动（如状态接口竞态错过），这里补上。
  useEffect(() => {
    if (!active || !info?.applying) return;
    if (intervalRef.current !== null || timeoutRef.current !== null) return;
    let cancelled = false;
    (async () => {
      await rememberStartedAt();
      if (cancelled || intervalRef.current !== null || timeoutRef.current !== null) return;
      setApplying(true);
      startPolling();
    })();
    return () => { cancelled = true; };
  }, [active, info?.applying, rememberStartedAt, startPolling]);

  const apply = useCallback(async () => {
    setError('');
    setApplying(true);
    setStatus({ phase: 'downloading', downloaded: 0, total: info?.assetSize || 0 });
    try {
      // 记录旧进程的 startedAt（更新前）
      await rememberStartedAt();
      // 若后台已有更新任务（如自动更新），后端返回 200 {ok:true, alreadyRunning:true}，这里直接附着到进度。
      await api.updateApply();
      startPolling();
    } catch (e: any) {
      setError(e?.message || '更新失败');
      setApplying(false);
    }
  }, [info?.assetSize, rememberStartedAt, startPolling]);

  return { info, status, applying, error, check, apply };
}
