import { LoginOutlined, KeyOutlined, EyeInvisibleOutlined, EyeTwoTone } from '@ant-design/icons';
import { Button, Card, Descriptions, Input, Popconfirm, message, theme } from 'antd';
import type { InputRef } from 'antd';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api, type AccountSummary } from '@/services/admin';
import { Mono, fmtAgo } from '@/components/kit';

const POPUP_FEATURES = 'popup=yes,width=520,height=720,menubar=no,toolbar=no,location=yes,resizable=yes,scrollbars=yes';
const POLL_INTERVAL_MS = 1500;
const ACCOUNT_FLOW_TIMEOUT_MS = 10 * 60 * 1000;

const SOURCE_LABEL: Record<string, string> = {
  browser: '浏览器授权登录',
  manual: '手动粘贴 API 密钥',
  config: 'config.json',
};

interface PollState {
  state: string;
  cancelled: boolean;
  popup: Window | null;
  timer: number;
  deadline: number;
}

/**
 * 「账号」页：绑定 Command Code 账号（浏览器授权 / 粘贴 API 密钥），查看当前绑定状态并解绑。
 * 控制台登录只认管理令牌；这里的账号密钥仅保存到 config.json 的 apiKey，
 * 在代理请求未携带 Authorization / x-api-key 时作为兜底。
 */
export default function AccountPage() {
  const { token } = theme.useToken();
  const [summary, setSummary] = useState<AccountSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [authUrl, setAuthUrl] = useState('');
  const [apiKeyValue, setApiKeyValue] = useState('');
  const [apiKeyErr, setApiKeyErr] = useState('');
  const [bindErr, setBindErr] = useState('');
  const [msg, ctx] = message.useMessage();
  const pollRef = useRef<PollState | null>(null);
  const tickRef = useRef<() => void>(() => {});
  const apiKeyRef = useRef<InputRef | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try { setSummary(await api.account()); } catch { /* 401 由全局 onPageChange 处理 */ } finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const stopPolling = useCallback(() => {
    const p = pollRef.current;
    if (p) {
      p.cancelled = true;
      window.clearInterval(p.timer);
      pollRef.current = null;
    }
  }, []);

  useEffect(() => () => { stopPolling(); }, [stopPolling]);

  const finishBind = useCallback(async (label: string) => {
    stopPolling();
    setWaiting(false);
    setBusy(true);
    try {
      const next = await api.account();
      setSummary(next);
      msg.success(label);
    } catch (e: any) {
      msg.error(e?.message || '刷新账号状态失败');
    } finally {
      setBusy(false);
    }
  }, [msg, stopPolling]);

  tickRef.current = () => {
    const cur = pollRef.current;
    if (!cur || cur.cancelled) return;
    if (Date.now() > cur.deadline) {
      stopPolling();
      setWaiting(false);
      setBindErr('登录请求已过期，请重试。');
      return;
    }
    api.accountStatus(cur.state).then(async (res) => {
      if (cur.cancelled || pollRef.current !== cur) return;
      if (res.status === 'ok') {
        try { cur.popup?.close(); } catch { /* ignore */ }
        await finishBind('Command Code 账号已绑定');
        return;
      }
      if (res.status === 'error') {
        stopPolling();
        setWaiting(false);
        setBindErr(res.error || '账号登录失败，请重试。');
        return;
      }
      if (res.status === 'expired') {
        stopPolling();
        setWaiting(false);
        setBindErr('登录请求已过期，请重试。');
      }
    }).catch(() => { /* 网络抖动：继续轮询 */ });
  };

  // 回到本页（弹窗关闭 / 切回标签页）时立即检查一次状态
  useEffect(() => {
    if (!waiting) return;
    const onFocus = () => tickRef.current();
    const onVisible = () => { if (document.visibilityState === 'visible') tickRef.current(); };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [waiting]);

  const startBrowserBind = async () => {
    if (busy || waiting) return;
    setBindErr('');
    // 先在点击手势内同步开窗（避免 await 之后被浏览器拦截弹窗），拿到地址后再导航
    let popup: Window | null = null;
    try { popup = window.open('about:blank', 'ccp-account-bind', POPUP_FEATURES); } catch { popup = null; }
    let started: { state: string; authUrl: string };
    try {
      started = await api.accountStart();
    } catch (err: any) {
      try { popup?.close(); } catch { /* ignore */ }
      setBindErr(err?.message || '无法发起账号登录，请检查服务是否可用。');
      return;
    }
    setAuthUrl(started.authUrl);
    if (popup && !popup.closed) {
      try { popup.location.href = started.authUrl; popup.focus(); } catch { /* ignore */ }
    } else {
      // 弹窗被拦截：当前页跳转到 commandcode.ai，回调页完成后会跳回 /ui/account
      window.location.href = started.authUrl;
      return;
    }
    setWaiting(true);
    stopPolling();
    const entry: PollState = {
      state: started.state, cancelled: false, popup, timer: 0,
      deadline: Date.now() + ACCOUNT_FLOW_TIMEOUT_MS,
    };
    pollRef.current = entry;
    entry.timer = window.setInterval(() => tickRef.current(), POLL_INTERVAL_MS);
  };

  const reopenAuthPage = () => {
    if (!authUrl || busy) return;
    let w: Window | null = null;
    try { w = window.open(authUrl, 'ccp-account-bind', POPUP_FEATURES); } catch { w = null; }
    if (w) {
      try { w.focus(); } catch { /* ignore */ }
      if (pollRef.current) pollRef.current.popup = w;
    } else {
      window.location.href = authUrl;
    }
  };

  const cancelBind = () => {
    const cur = pollRef.current;
    stopPolling();
    try { cur?.popup?.close(); } catch { /* ignore */ }
    setWaiting(false);
  };

  const submitApiKey = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (busy || waiting) return;
    const v = apiKeyValue.trim();
    if (!v) { setApiKeyErr('请输入 API 密钥。'); apiKeyRef.current?.focus(); return; }
    setBusy(true);
    setApiKeyErr('');
    try {
      await api.accountToken(v);
      setApiKeyValue('');
      await load();
      msg.success('Command Code 账号已绑定');
    } catch (err: any) {
      setApiKeyErr(err?.message || 'API 密钥验证失败。');
    } finally {
      setBusy(false);
    }
  };

  const unlink = async () => {
    setBusy(true);
    try {
      await api.accountUnlink();
      await load();
      msg.success('已解除绑定');
    } catch (e: any) {
      msg.error(e?.message || '解除绑定失败');
    } finally {
      setBusy(false);
    }
  };

  const loggedIn = !!summary?.loggedIn;
  const statusText = loggedIn ? '已绑定' : '未绑定';
  const isLoopbackHost = (() => {
    const h = window.location.hostname;
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
  })();

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
      {ctx}

      <Card variant="borderless" styles={{ body: { padding: '20px 24px' } }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16, gap: 12, flexWrap: 'wrap' }}>
          <h2 style={{ margin: 0, fontSize: 16, fontWeight: 600 }}>Command Code 账号</h2>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: loggedIn ? '#389e0d' : token.colorTextTertiary }}>
            <span style={{ width: 6, height: 6, borderRadius: '50%', background: loggedIn ? '#52c41a' : token.colorTextQuaternary, display: 'inline-block' }} />
            {statusText}
          </span>
        </div>

        {loggedIn ? (
          <>
            <Descriptions column={{ xs: 1, sm: 2 }} size="small" items={[
              { key: 'user', label: '用户', children: summary?.userName || '—' },
              { key: 'uid', label: '用户 ID', children: summary?.userId ? <Mono>{summary.userId}</Mono> : '—' },
              { key: 'key', label: 'API 密钥', children: summary?.keyMask ? <Mono>{summary.keyMask}</Mono> : '—' },
              { key: 'keyName', label: '密钥名称', children: summary?.keyName || '—' },
              { key: 'source', label: '绑定方式', children: SOURCE_LABEL[summary?.source || ''] || summary?.source || '—' },
              { key: 'at', label: '绑定时间', children: summary?.authenticatedAt ? fmtAgo(Date.parse(summary.authenticatedAt)) : '—' },
            ]} />
            <div style={{ marginTop: 14, fontSize: 12, color: token.colorTextTertiary, lineHeight: '20px' }}>
              密钥保存在本机 <span style={{ fontFamily: 'monospace' }}>config.json</span> 的 <span style={{ fontFamily: 'monospace' }}>apiKey</span>，仅在代理请求未携带 <span style={{ fontFamily: 'monospace' }}>Authorization</span> / <span style={{ fontFamily: 'monospace' }}>x-api-key</span> 时作为兜底；请求头里的密钥始终优先。
            </div>
            <div style={{ marginTop: 16, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <Popconfirm title="解除 Command Code 账号绑定？" description="将清除 config.json 中保存的 apiKey；之后未携带密钥的请求会被拒绝。" okText="解除绑定" cancelText="取消" okButtonProps={{ danger: true }} onConfirm={unlink}>
                <Button danger loading={busy && !waiting}>解除绑定</Button>
              </Popconfirm>
              <Button onClick={load} loading={loading}>刷新</Button>
            </div>
          </>
        ) : (
          <>
            <div style={{ fontSize: 13, lineHeight: '22px', color: token.colorTextSecondary }}>
              还没有绑定 Command Code 账号。绑定后，未在请求头携带 API 密钥的代理请求会自动使用该账号的密钥。
            </div>
            <div style={{ marginTop: 14, fontSize: 12, color: token.colorTextTertiary }}>当前代理仍可正常使用：客户端在请求头携带自己的 <span style={{ fontFamily: 'monospace' }}>user_</span> 密钥即可。</div>
          </>
        )}
      </Card>

      <Card variant="borderless" styles={{ body: { padding: '20px 24px' } }}>
        <h2 style={{ margin: '0 0 6px', fontSize: 16, fontWeight: 600 }}>绑定账号</h2>
        <div style={{ fontSize: 12, color: token.colorTextTertiary, marginBottom: 16 }}>两种方式任选其一；重新绑定会覆盖已保存的密钥。</div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 24 }}>
          <div>
            <div style={{ fontSize: 14, fontWeight: 500, marginBottom: 8 }}>浏览器授权</div>
            <div style={{ fontSize: 12, lineHeight: '20px', color: token.colorTextTertiary, marginBottom: 12 }}>
              在新窗口打开 commandcode.ai 登录页（与官方 CLI 同一授权入口），授权完成后自动返回并保存密钥。
            </div>
            {!isLoopbackHost && (
              <div style={{ fontSize: 12, lineHeight: '20px', color: '#d46b08', marginBottom: 12 }}>
                Command Code 只接受本机回环回调（127.0.0.1）：当前是通过 {window.location.host} 访问的，浏览器授权需在运行本服务的机器上用 localhost / 127.0.0.1 打开控制台；远程访问请使用右侧「粘贴 API 密钥」。
              </div>
            )}
            {!waiting ? (
              <Button type="primary" icon={<LoginOutlined />} loading={busy} onClick={startBrowserBind} disabled={loading}>使用 Command Code 账号登录</Button>
            ) : (
              <>
                <Button type="primary" icon={<LoginOutlined />} loading>等待浏览器完成登录…</Button>
                <div style={{ marginTop: 10, padding: '8px 12px', borderRadius: 8, background: token.colorFillTertiary, border: `1px solid ${token.colorSplit}`, fontSize: 12, lineHeight: '20px', color: token.colorTextTertiary }}>
                  已在新窗口打开 commandcode.ai 登录页，完成登录后会自动返回并绑定。
                  <div style={{ marginTop: 4, display: 'flex', gap: 12 }}>
                    <a style={{ cursor: 'pointer', textDecoration: 'underline', color: token.colorTextSecondary }} onClick={reopenAuthPage}>重新打开登录页</a>
                    <a style={{ cursor: 'pointer', textDecoration: 'underline', color: token.colorTextSecondary }} onClick={cancelBind}>取消</a>
                  </div>
                </div>
              </>
            )}
            {bindErr && <div style={{ marginTop: 10, fontSize: 12, lineHeight: '20px', color: '#cf1322' }} role="alert">{bindErr}</div>}
          </div>

          <div>
            <div style={{ fontSize: 14, fontWeight: 500, marginBottom: 8 }}>粘贴 API 密钥</div>
            <div style={{ fontSize: 12, lineHeight: '20px', color: token.colorTextTertiary, marginBottom: 12 }}>
              在 commandcode.ai/studio 创建以 <span style={{ fontFamily: 'monospace' }}>user_</span> 开头的密钥后粘贴；保存前会调用 <span style={{ fontFamily: 'monospace' }}>/v1/whoami</span> 校验。
            </div>
            <form onSubmit={submitApiKey} noValidate>
              <label htmlFor="accountApiKey" style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>API 密钥</label>
              <Input.Password
                ref={apiKeyRef}
                id="accountApiKey"
                size="large"
                variant="outlined"
                placeholder="user_xxxxxxxxx"
                prefix={<KeyOutlined style={{ color: token.colorTextQuaternary }} />}
                iconRender={(vis) => (vis ? <EyeTwoTone /> : <EyeInvisibleOutlined />)}
                value={apiKeyValue}
                status={apiKeyErr ? 'error' : undefined}
                autoComplete="off"
                spellCheck={false}
                onChange={(e) => { setApiKeyValue(e.target.value); if (apiKeyErr) setApiKeyErr(''); }}
                style={{ height: 40, fontSize: 14, borderRadius: 8 }}
              />
              {apiKeyErr && <div style={{ marginTop: 6, fontSize: 12, lineHeight: '20px', color: '#cf1322' }} role="alert">{apiKeyErr}</div>}
              <Button type="primary" htmlType="submit" loading={busy && !waiting} disabled={waiting} style={{ marginTop: 12 }}>验证并绑定</Button>
            </form>
          </div>
        </div>
      </Card>
    </div>
  );
}
