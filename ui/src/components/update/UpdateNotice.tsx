import { useModel } from '@umijs/max';
import { Alert, Button, Card, Descriptions, Modal, Progress, Spin, Tag, theme } from 'antd';
import { CloudDownloadOutlined, ReloadOutlined } from '@ant-design/icons';
import React, { useEffect, useState } from 'react';
import { type UpdateStatus } from '@/services/admin';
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

function dismissKey(version?: string): string {
  return 'ccp-update-dismissed:' + (version || '');
}

function UpdateDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { token } = theme.useToken();
  const { info, status, applying, error, apply } = useUpdater(open);
  const percent = percentOf(status);
  const phase = status?.phase || 'idle';
  const canApply = !!info?.canApply;
  const done = phase === 'done';
  return (
    <Modal
      open={open}
      width={640}
      title={info ? <span>发现新版本 <Tag color="blue" style={{ marginInlineEnd: 0 }}>v{info.latestVersion}</Tag></span> : '发现新版本'}
      onCancel={() => { if (!applying) onClose(); }}
      closable={!applying}
      maskClosable={!applying}
      footer={applying || done ? (
        <Button onClick={onClose} disabled={applying}>{done ? '关闭' : '更新中…'}</Button>
      ) : (
        <>
          <Button onClick={onClose}>稍后</Button>
          <Button type="primary" disabled={!canApply} icon={<ReloadOutlined />} onClick={apply}>立即更新</Button>
        </>
      )}
    >
      {info?.disabled && <Alert type="info" showIcon style={{ marginBottom: 12 }} title="自更新已通过 CC_UPDATE_DISABLE 关闭。" />}
      {error && <Alert type="error" showIcon style={{ marginBottom: 12 }} title={error} />}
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
      {(applying || done) && (
        <div style={{ marginTop: 14 }}>
          <Progress percent={percent} size="small" status={phase === 'error' ? 'exception' : (done ? 'success' : 'active')} />
          <div style={{ fontSize: 12, color: token.colorTextTertiary, display: 'flex', alignItems: 'center', gap: 8 }}>
            {phase === 'restarting' && <Spin size="small" />}
            <span>{PHASE_TEXT[phase] || phase}</span>
            {status && status.total > 0 && phase === 'downloading' && (
              <span style={{ marginLeft: 'auto', fontFamily: 'monospace' }}>{sizeText(status.downloaded)} / {sizeText(status.total)}</span>
            )}
          </div>
          {phase === 'restarting' && <div style={{ marginTop: 6, fontSize: 12, color: token.colorTextTertiary }}>更新完成后服务会重启，当前控制台会话保存在内存中，需要重新登录。</div>}
          {done && <Alert style={{ marginTop: 10 }} type="success" showIcon title="已下载并部署（CC_UPDATE_NO_RESTART：测试模式未重启）。" />}
        </div>
      )}
      {!applying && !done && info?.releaseUrl && (
        <div style={{ marginTop: 10, fontSize: 12 }}>
          <a href={info.releaseUrl} target="_blank" rel="noreferrer">查看 Release 页面</a>
        </div>
      )}
    </Modal>
  );
}

/** 全局更新检测：登录后挂载，发现新版本时弹窗（每个版本只自动弹一次）。 */
export const UpdateNoticeHost: React.FC = () => {
  const { initialState } = useModel('@@initialState');
  const authed = !!initialState?.currentUser?.authenticated;
  const [open, setOpen] = useState(false);
  const { info } = useUpdater(authed);

  useEffect(() => {
    if (!authed || !info?.updateAvailable || !info.latestVersion) return;
    let dismissed = '';
    try { dismissed = localStorage.getItem(dismissKey(info.latestVersion)) || ''; } catch { /* ignore */ }
    if (dismissed !== '1') setOpen(true);
  }, [authed, info?.updateAvailable, info?.latestVersion]);

  const close = () => {
    try { if (info?.latestVersion) localStorage.setItem(dismissKey(info.latestVersion), '1'); } catch { /* ignore */ }
    setOpen(false);
  };

  if (!authed) return null;
  return <UpdateDialog open={open} onClose={close} />;
};

/** 配置页「版本与更新」卡片：手动检查 / 立即更新，展示进度与错误。 */
export const UpdateCard: React.FC = () => {
  const { token } = theme.useToken();
  const { info, status, applying, error, check, apply } = useUpdater(true);
  const [checking, setChecking] = useState(false);
  const percent = percentOf(status);
  const phase = status?.phase || 'idle';
  const doCheck = async () => { setChecking(true); await check(true); setChecking(false); };
  return (
    <Card variant="borderless" styles={{ body: { padding: '18px 24px' } }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
        <div>
          <h2 style={{ margin: 0, fontSize: 16, fontWeight: 600 }}>版本与更新</h2>
          <div style={{ fontSize: 12, color: token.colorTextTertiary, marginTop: 4 }}>
            当前版本 <span style={{ fontFamily: 'monospace' }}>v{info?.currentVersion || '—'}</span> · 从 GitHub Release 检查更新，下载后校验 SHA-256 并替换可执行文件、自动重启。
          </div>
        </div>
        <span style={{ display: 'inline-flex', gap: 8 }}>
          <Button icon={<CloudDownloadOutlined />} loading={checking} onClick={doCheck}>检查更新</Button>
          {info?.updateAvailable && !applying && (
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
      {(applying || phase === 'done' || phase === 'error') && (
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
