import { history, useModel } from '@umijs/max';
import { Alert, Button, Card, Descriptions, Modal, Progress, Spin, Tag, theme } from 'antd';
import { CloudDownloadOutlined, ReloadOutlined } from '@ant-design/icons';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api, type UpdateInfo, type UpdateStatus } from '@/services/admin';
import { isStageTransitioning, subscribeStageTransition } from '@/components/login/LoginStage';
import { useUpdater } from './useUpdater';

const PHASE_TEXT: Record<string, string> = {
  idle: '准备中…',
  downloading: '正在下载更新包…',
  verifying: '正在校验 SHA-256…',
  applying: '正在替换可执行文件…',
  restarting: '正在重启服务…',
  done: '更新包已部署',
  error: '更新失败',
};

function sizeText(n?: number): string {
  if (!n || n <= 0) return '—';
  if (n < 1024) return n + ' B';
  if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
  return Math.round(n / 1024) + ' KB';
}

function percentOf(status: UpdateStatus | null): number {
  if (!status) return 0;
  if (status.total > 0 && status.downloaded > 0) return Math.min(100, Math.round((status.downloaded / status.total) * 100));
  if (status.phase === 'verifying' || status.phase === 'applying' || status.phase === 'restarting' || status.phase === 'done') return 100;
  return 0;
}

const DISMISS_PREFIX = 'ccp-update-dismissed:';      // 旧版已用：知道了（有可用更新）
const SNOOZE_PREFIX = 'ccp-update-snooze:';          // 稍后提醒到期时间戳 ms（有可用更新）
const AUTO_ACK_PREFIX = 'ccp-update-auto-ack:';      // 知道了（已自动更新）
const AUTO_SNOOZE_PREFIX = 'ccp-update-auto-snooze:';// 稍后提醒到期时间戳 ms（已自动更新）

function dismissKey(version?: string): string {
  return DISMISS_PREFIX + (version || '');
}

function storageGet(key: string): string {
  try { return localStorage.getItem(key) || ''; } catch { return ''; }
}

function storageSet(key: string, value: string): void {
  try { localStorage.setItem(key, value); } catch { /* ignore */ }
}

function storageRemove(key: string): void {
  try { localStorage.removeItem(key); } catch { /* ignore */ }
}

function snoozeUntil(key: string): number {
  const raw = storageGet(key);
  if (!raw) return 0;
  const n = Number(raw);
  return Number.isFinite(n) ? n : 0;
}

/** 发现新版本（只读提示）：手动更新在「配置 · 版本与更新」卡片的 UpdateCard 中完成。 */
function UpdateAvailableDialog({ open, info, onSnooze, onAck, onGoSettings }: {
  open: boolean; info: UpdateInfo | null; onSnooze: () => void; onAck: () => void; onGoSettings: () => void;
}) {
  const { token } = theme.useToken();
  return (
    <Modal
      open={open}
      width={640}
      title={info ? <span>发现新版本 <Tag color="blue" style={{ marginInlineEnd: 0 }}>v{info.latestVersion}</Tag></span> : '发现新版本'}
      onCancel={onSnooze}
      footer={(
        <>
          <Button onClick={onSnooze}>稍后提醒</Button>
          <Button type="primary" onClick={onAck}>知道了</Button>
        </>
      )}
    >
      {info?.disabled && <Alert type="info" showIcon style={{ marginBottom: 12 }} title="自更新已通过 CC_UPDATE_DISABLE 关闭。" />}
      {info && (
        <Descriptions column={2} size="small" items={[
          { key: 'cur', label: '当前版本', children: <span style={{ fontFamily: 'monospace' }}>v{info.currentVersion}</span> },
          { key: 'latest', label: '最新版本', children: <span style={{ fontFamily: 'monospace' }}>v{info.latestVersion || '—'}</span> },
          { key: 'at', label: '发布时间', children: info.publishedAt ? new Date(info.publishedAt).toLocaleString('zh-CN') : '—' },
          { key: 'size', label: '安装包', children: sizeText(info.assetSize) + (info.assetName ? ' · ' + info.assetName : '') },
        ]} />
      )}
      <div style={{ marginTop: 4, fontSize: 12, color: token.colorTextTertiary }}>更新说明</div>
      <pre style={{
        margin: '6px 0 0', padding: '10px 12px', maxHeight: 220, overflow: 'auto', whiteSpace: 'pre-wrap',
        background: token.colorFillQuaternary, border: '1px solid ' + token.colorBorderSecondary,
        borderRadius: 8, fontSize: 12, lineHeight: '20px', color: token.colorTextSecondary,
      }}>{info?.notes || '（该版本没有填写更新说明）'}</pre>
      <div style={{ marginTop: 10, fontSize: 12, display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap' }}>
        {info?.releaseUrl && <a href={info.releaseUrl} target="_blank" rel="noreferrer">查看 Release 页面</a>}
        <a onClick={onGoSettings} style={{ cursor: 'pointer' }}>前往「配置 · 版本与更新」立即更新</a>
      </div>
    </Modal>
  );
}

/** 已自动更新（只读提示）：服务在后台完成自动更新并重启后提示一次。 */
function AutoUpdatedDialog({ open, info, onSnooze, onAck }: {
  open: boolean; info: UpdateInfo | null; onSnooze: () => void; onAck: () => void;
}) {
  const { token } = theme.useToken();
  const at = info?.autoUpdated?.at || 0;
  return (
    <Modal
      open={open}
      width={640}
      title={<span>已自动更新至 <Tag color="green" style={{ marginInlineEnd: 0 }}>v{info?.autoUpdated?.version}</Tag></span>}
      onCancel={onSnooze}
      footer={(
        <>
          <Button onClick={onSnooze}>稍后提醒</Button>
          <Button type="primary" onClick={onAck}>知道了</Button>
        </>
      )}
    >
      <div style={{ fontSize: 13, lineHeight: '22px', color: token.colorTextSecondary }}>
        服务已在后台完成自动更新并重启，当前运行版本为 <span style={{ fontFamily: 'monospace' }}>v{info?.currentVersion || '—'}</span>
        {at > 0 && <>，更新时间 {new Date(at).toLocaleString('zh-CN')}</>}。
      </div>
      {info?.notes && (
        <>
          <div style={{ marginTop: 12, fontSize: 12, color: token.colorTextTertiary }}>更新说明</div>
          <pre style={{
            margin: '6px 0 0', padding: '10px 12px', maxHeight: 220, overflow: 'auto', whiteSpace: 'pre-wrap',
            background: token.colorFillQuaternary, border: '1px solid ' + token.colorBorderSecondary,
            borderRadius: 8, fontSize: 12, lineHeight: '20px', color: token.colorTextSecondary,
          }}>{info.notes}</pre>
        </>
      )}
      {info?.releaseUrl && (
        <div style={{ marginTop: 10, fontSize: 12 }}>
          <a href={info.releaseUrl} target="_blank" rel="noreferrer">查看 Release 页面</a>
        </div>
      )}
    </Modal>
  );
}

type NoticeMode = 'none' | 'auto' | 'available';

/** 全局更新检测：登录后挂载。优先提示「已自动更新」，其次「发现新版本」；每个版本可稍后提醒（snooze）或永久确认。 */
export const UpdateNoticeHost: React.FC = () => {
  const { initialState } = useModel('@@initialState');
  const authed = !!initialState?.currentUser?.authenticated;
  const { info, check } = useUpdater(authed);
  // 登录成功后的粒子过渡期间不弹出更新提示：等舞台卸载、主页面完成绘制后再提示。
  const [stageBusy, setStageBusy] = useState(() => isStageTransitioning());
  const [mode, setMode] = useState<NoticeMode>('none');
  const timerRef = useRef<number | null>(null);
  const evaluateRef = useRef<() => void>(() => {});

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const schedule = useCallback((delay: number) => {
    clearTimer();
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      evaluateRef.current();
    }, Math.max(500, delay));
  }, [clearTimer]);

  const snoozeMs = (info?.snoozeMinutes && info.snoozeMinutes > 0 ? info.snoozeMinutes : 30) * 60 * 1000;

  const evaluate = useCallback(() => {
    clearTimer();
    if (!authed || stageBusy) { setMode('none'); return; }
    const now = Date.now();
    const autoVersion = info?.autoUpdated?.version;
    if (autoVersion && storageGet(AUTO_ACK_PREFIX + autoVersion) !== '1') {
      const until = snoozeUntil(AUTO_SNOOZE_PREFIX + autoVersion);
      if (until > now) {
        schedule(until - now);
        setMode('none');
        return;
      }
      setMode('auto');
      return;
    }
    if (info?.updateAvailable && info?.latestVersion) {
      const v = info.latestVersion;
      if (storageGet(dismissKey(v)) === '1') { setMode('none'); return; }
      const until = snoozeUntil(SNOOZE_PREFIX + v);
      if (until > now) {
        schedule(until - now);
        setMode('none');
        return;
      }
      setMode('available');
      return;
    }
    setMode('none');
  }, [authed, stageBusy, info, clearTimer, schedule]);

  evaluateRef.current = evaluate;

  useEffect(() => subscribeStageTransition(() => setStageBusy(isStageTransitioning())), []);
  useEffect(() => { evaluate(); }, [evaluate]);
  useEffect(() => () => clearTimer(), [clearTimer]);

  const onAutoSnooze = () => {
    const v = info?.autoUpdated?.version;
    if (v) storageSet(AUTO_SNOOZE_PREFIX + v, String(Date.now() + snoozeMs));
    setMode('none');
    schedule(snoozeMs);
  };

  const onAutoAck = () => {
    const v = info?.autoUpdated?.version;
    if (v) {
      storageSet(AUTO_ACK_PREFIX + v, '1');
      storageRemove(AUTO_SNOOZE_PREFIX + v);
    }
    setMode('none');
    api.updateAck().catch(() => {});
    check(false);
  };

  const onAvailSnooze = () => {
    const v = info?.latestVersion;
    if (v) storageSet(SNOOZE_PREFIX + v, String(Date.now() + snoozeMs));
    setMode('none');
    schedule(snoozeMs);
  };

  const onAvailAck = () => {
    const v = info?.latestVersion;
    if (v) {
      storageSet(dismissKey(v), '1');
      storageRemove(SNOOZE_PREFIX + v);
    }
    setMode('none');
  };

  const onGoSettings = () => {
    onAvailSnooze();
    history.push('/settings');
  };

  if (!authed) return null;
  return (
    <>
      <UpdateAvailableDialog
        open={mode === 'available'}
        info={info}
        onSnooze={onAvailSnooze}
        onAck={onAvailAck}
        onGoSettings={onGoSettings}
      />
      <AutoUpdatedDialog
        open={mode === 'auto'}
        info={info}
        onSnooze={onAutoSnooze}
        onAck={onAutoAck}
      />
    </>
  );
};

/** 配置页「版本与更新」卡片：手动检查 / 立即更新，展示进度与错误。 */
export const UpdateCard: React.FC = () => {
  const { token } = theme.useToken();
  const { info, status, applying, error, check, apply } = useUpdater(true);
  const [checking, setChecking] = useState(false);
  const percent = percentOf(status);
  const phase = status?.phase || 'idle';
  // 后端正在执行更新任务（含后台自动更新触发、尚未被轮询接管）时，不显示「立即更新」按钮，避免点击得到「已有更新任务」。
  const busy = applying || !!info?.applying;
  const doCheck = async () => { setChecking(true); await check(true); setChecking(false); };
  return (
    <Card variant="borderless" styles={{ body: { padding: '18px 24px' } }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
        <div>
          <h2 style={{ margin: 0, fontSize: 16, fontWeight: 600 }}>版本与更新</h2>
          <div style={{ fontSize: 12, color: token.colorTextTertiary, marginTop: 4 }}>
            当前版本 <span style={{ fontFamily: 'monospace' }}>v{info?.currentVersion || '—'}</span> · 从 GitHub Release 检查更新，下载后校验 SHA-256 并替换可执行文件、自动重启。
            {info && (
              <span>
                {' · 后台检查：'}{info.checkIntervalMs ? `每 ${Math.round((info.checkIntervalMs / 3600000) * 10) / 10} 小时` : '已关闭'}{' · 自动更新：'}{info.autoUpdate ? '已开启' : '已关闭'}
              </span>
            )}
          </div>
        </div>
        <span style={{ display: 'inline-flex', gap: 8 }}>
          <Button icon={<CloudDownloadOutlined />} loading={checking} onClick={doCheck}>检查更新</Button>
          {info?.updateAvailable && !busy && (
            <Button type="primary" icon={<ReloadOutlined />} disabled={!info.canApply} onClick={apply}>立即更新到 v{info.latestVersion}</Button>
          )}
        </span>
      </div>
      {info?.disabled && <Alert style={{ marginTop: 12 }} type="info" showIcon title="自更新已通过 CC_UPDATE_DISABLE 关闭（仍可查看版本与发布信息）。" />}
      {info?.error && <Alert style={{ marginTop: 12 }} type="warning" showIcon title={'最近一次检查失败：' + info.error} />}
      {error && <Alert style={{ marginTop: 12 }} type="error" showIcon title={error} description={error.includes('重启超时') ? <span>Linux systemd 部署请确认 unit 中为 <code>Restart=always</code>（旧版安装脚本写入的是 <code>Restart=on-failure</code>）：重新运行安装脚本即可修复 unit，或手动执行 <code>sudo systemctl restart ccp-console</code>。</span> : undefined} />}
      {info?.updateAvailable && (
        <Alert
          style={{ marginTop: 12 }} type="info" showIcon
          title={<span>发现新版本 <b>v{info.latestVersion}</b>{info.publishedAt ? '（' + new Date(info.publishedAt).toLocaleDateString('zh-CN') + ' 发布）' : ''}</span>}
          description={<span>当前 v{info.currentVersion} → 最新 v{info.latestVersion}{info.assetName ? '，安装包 ' + info.assetName + '（' + sizeText(info.assetSize) + '）' : ''}。更新后服务会自动重启，控制台会话需要重新登录。</span>}
        />
      )}
      {(busy || phase === 'done' || phase === 'error') && (
        <div style={{ marginTop: 14 }}>
          <Progress percent={percent} size="small" status={phase === 'error' ? 'exception' : (phase === 'done' ? 'success' : 'active')} />
          <div style={{ fontSize: 12, color: token.colorTextTertiary, display: 'flex', gap: 8, alignItems: 'center' }}>
            {phase === 'restarting' && <Spin size="small" />}
            <span>{PHASE_TEXT[phase] || phase}</span>
            {status && status.total > 0 && phase === 'downloading' && <span style={{ marginLeft: 'auto', fontFamily: 'monospace' }}>{sizeText(status.downloaded)} / {sizeText(status.total)}</span>}
          </div>
          {phase === 'done' && <div style={{ fontSize: 12, color: token.colorTextTertiary, marginTop: 4 }}>已下载并部署；测试模式（CC_UPDATE_NO_RESTART）下不会自动重启。</div>}
        </div>
      )}
      {info?.releaseUrl && (
        <div style={{ marginTop: 10, fontSize: 12 }}>
          <a href={info.releaseUrl} target="_blank" rel="noreferrer">查看最新 Release</a>
        </div>
      )}
    </Card>
  );
};
