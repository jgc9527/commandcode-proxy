import { EyeInvisibleOutlined, EyeTwoTone, KeyOutlined, LockOutlined, LoginOutlined } from '@ant-design/icons';
import { history, useModel } from '@umijs/max';
import { Alert, Button, Input, theme } from 'antd';
import type { InputRef } from 'antd';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '@/services/admin';
import { loginPath, safeRedirect, stripBase } from '@/utils/route';
import { useLoginStage } from './useLoginStage';

/**
 * 登录舞台宿主：挂在 rootContainer 之外、路由树之上（app.tsx 的 dataflowProvider 导出），
 * 因此 history.push('/overview') 让路由切到总览页时，粒子画布与卡片不会被卸载 ——
 * 它们继续盖在真实总览页上方完成 “卡片碎成粒子 → 散开 → 拼成整页 → 淡出” 的过渡。
 *
 * 显示时机：当前路由是 /user/login（首次进入、退出登录后 history.replace 回到登录页）。
 * 过渡期间（transitioningRef=true）即使路由已离开登录页也保持挂载，直到动画结束再卸载。
 */
export function LoginStageHost() {
  const [visible, setVisible] = useState(() => stripBase(history.location.pathname) === loginPath);
  const transitioningRef = useRef(false);
  useEffect(() => {
    const unlisten = history.listen(({ location }: { location: { pathname: string } }) => {
      const p = stripBase(location.pathname);
      if (p === loginPath) { setVisible(true); return; }
      if (!transitioningRef.current) setVisible(false);
    });
    return () => { try { unlisten(); } catch { /* ignore */ } };
  }, []);
  if (!visible) return null;
  return (
    <LoginStageView
      transitioningRef={transitioningRef}
      onFinished={() => { transitioningRef.current = false; setVisible(false); }}
    />
  );
}

type Mode = 'account' | 'apikey' | 'token';

const MODES: { key: Mode; label: string; hint: string }[] = [
  { key: 'account', label: '账号登录', hint: '使用 Command Code 账号登录' },
  { key: 'apikey', label: 'API 密钥', hint: '粘贴你的 Command Code API 密钥' },
  { key: 'token', label: '管理令牌', hint: '输入管理令牌以继续' },
];

const POPUP_FEATURES = 'popup=yes,width=520,height=720,menubar=no,toolbar=no,location=yes,resizable=yes,scrollbars=yes';
const POLL_INTERVAL_MS = 1500;
const ACCOUNT_FLOW_TIMEOUT_MS = 10 * 60 * 1000;

interface PollState {
  state: string;
  cancelled: boolean;
  popup: Window | null;
  timer: number;
  deadline: number;
}

const LoginStageView: React.FC<{
  transitioningRef: React.MutableRefObject<boolean>;
  onFinished: () => void;
}> = ({ transitioningRef, onFinished }) => {
  const { setInitialState } = useModel('@@initialState');
  const { token } = theme.useToken();
  const [mode, setMode] = useState<Mode>('account');
  const [tokenValue, setTokenValue] = useState('');
  const [apiKeyValue, setApiKeyValue] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [authUrl, setAuthUrl] = useState('');
  const [shake, setShake] = useState(false);
  const inputRef = useRef<InputRef | null>(null);
  const apiKeyRef = useRef<InputRef | null>(null);
  const modeRef = useRef<Mode>(mode);
  modeRef.current = mode;
  const pollRef = useRef<PollState | null>(null);
  const tickRef = useRef<() => void>(() => {});
  const { canvasRef, cardRef, leaving, fading, busyRef, leaveTo } = useLoginStage();

  const showError = useCallback((msg: string) => {
    setError(msg);
    if (msg) {
      setShake(false);
      // 下一帧再加 class，保证连续错误时抖动动画能重放
      requestAnimationFrame(() => setShake(true));
      requestAnimationFrame(() => {
        if (modeRef.current === 'token') inputRef.current?.focus();
        else if (modeRef.current === 'apikey') apiKeyRef.current?.focus();
      });
    }
  }, []);

  const stopPolling = useCallback(() => {
    const p = pollRef.current;
    if (p) {
      p.cancelled = true;
      window.clearInterval(p.timer);
      pollRef.current = null;
    }
  }, []);

  useEffect(() => {
    const t = setTimeout(() => {
      if (modeRef.current === 'token') inputRef.current?.focus({ preventScroll: true });
      if (modeRef.current === 'apikey') apiKeyRef.current?.focus({ preventScroll: true });
    }, 60);
    return () => clearTimeout(t);
  }, []);

  // 组件卸载时停止轮询（不关闭已打开的授权窗口，用户可能仍在浏览器里操作）
  useEffect(() => () => { stopPolling(); }, [stopPolling]);

  /** 会话已建立（令牌 / API 密钥 / 浏览器账号登录都走这里）：切到目标页并播放粒子过渡 */
  const completeLogin = useCallback(async (version?: string) => {
    const ok = await api.session().catch(() => ({ authenticated: false }));
    if (!ok.authenticated) {
      setBusy(false);
      setWaiting(false);
      showError('登录状态未生效，请重试。');
      return;
    }
    setInitialState((s) => ({ ...(s || {}), currentUser: { authenticated: true, version: ok.version ?? version } }));
    const target = safeRedirect(new URL(window.location.href).searchParams.get('redirect'));
    // 粒子过渡：先让路由切到目标页（舞台盖在上面，用户看不到真实页面），
    // 等目标页 DOM 挂载后采样它作为粒子目标，再 morph → 淡出 → onFinished 卸载舞台。
    transitioningRef.current = true;
    await leaveTo({
      prepareTarget: async () => { history.push(target); },
      rootSelector: '.ant-pro-layout',
      readySelector: '.ant-pro-layout .ant-card',
    });
    onFinished();
  }, [leaveTo, onFinished, setInitialState, showError, transitioningRef]);

  // ── 账号登录（浏览器授权回调 + 轮询） ──
  tickRef.current = () => {
    const cur = pollRef.current;
    if (!cur || cur.cancelled) return;
    if (Date.now() > cur.deadline) {
      stopPolling();
      setWaiting(false);
      showError('登录请求已过期，请重试。');
      return;
    }
    api.accountStatus(cur.state).then(async (res) => {
      if (cur.cancelled || pollRef.current !== cur) return;
      if (res.status === 'ok') {
        stopPolling();
        setWaiting(false);
        setBusy(true);
        try { cur.popup?.close(); } catch { /* ignore */ }
        try { await completeLogin(); } catch { setBusy(false); showError('进入控制台失败，请重试。'); }
        return;
      }
      if (res.status === 'error') {
        stopPolling();
        setWaiting(false);
        showError(res.error || '账号登录失败，请重试。');
        return;
      }
      if (res.status === 'expired') {
        stopPolling();
        setWaiting(false);
        showError('登录请求已过期，请重试。');
      }
    }).catch(() => { /* 网络抖动：继续轮询 */ });
  };

  // 回到本页（弹窗关闭 / 切回标签页）时立即检查一次状态，不必等下一个轮询周期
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

  const startAccountLogin = async () => {
    if (busy || waiting || busyRef.current) return;
    setError('');
    // 先在点击手势内同步开窗（避免 await 之后被浏览器拦截弹窗），拿到地址后再导航
    let popup: Window | null = null;
    try { popup = window.open('about:blank', 'ccp-account-login', POPUP_FEATURES); } catch { popup = null; }
    let started: { state: string; authUrl: string };
    try {
      started = await api.accountStart();
    } catch (err: any) {
      try { popup?.close(); } catch { /* ignore */ }
      showError(err?.message || '无法发起账号登录，请检查服务是否可用。');
      return;
    }
    setAuthUrl(started.authUrl);
    if (popup && !popup.closed) {
      try { popup.location.href = started.authUrl; popup.focus(); } catch { /* ignore */ }
    } else {
      // 弹窗被拦截：当前页跳转到 commandcode.ai，回调页完成登录后会跳回 /ui/overview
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
    if (!authUrl || busy || busyRef.current) return;
    let w: Window | null = null;
    try { w = window.open(authUrl, 'ccp-account-login', POPUP_FEATURES); } catch { w = null; }
    if (w) {
      try { w.focus(); } catch { /* ignore */ }
      if (pollRef.current) pollRef.current.popup = w;
    } else {
      window.location.href = authUrl;
    }
  };

  const cancelAccountLogin = () => {
    const cur = pollRef.current;
    stopPolling();
    try { cur?.popup?.close(); } catch { /* ignore */ }
    setWaiting(false);
  };

  // ── API 密钥登录（whoami 校验后保存到 config.json） ──
  const submitApiKey = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (busy || waiting || busyRef.current) return;
    const v = apiKeyValue.trim();
    if (!v) { showError('请输入 API 密钥。'); return; }
    setBusy(true);
    setError('');
    try {
      await api.accountToken(v);
      await completeLogin();
    } catch (err: any) {
      setBusy(false);
      showError(err?.message || 'API 密钥验证失败。');
    }
  };

  // ── 管理令牌登录（控制台管理员令牌） ──
  const submitToken = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (busy || waiting || busyRef.current) return;
    const v = tokenValue.trim();
    if (!v) { showError('请输入管理令牌。'); return; }
    setBusy(true);
    setError('');
    try {
      await api.login(v);
      await completeLogin();
    } catch (err: any) {
      setBusy(false);
      showError(err?.message || '令牌不正确。');
    }
  };

  const switchMode = (m: Mode) => {
    if (busy || waiting || leaving) return;
    setMode(m);
    setError('');
  };

  const stageClass = [
    'login-stage fixed inset-0 z-[1000] overflow-hidden',
    leaving ? 'leaving' : '',
    fading ? 'fadeout' : '',
  ].join(' ');

  // 设计令牌：从 antd 主题 token 派生，亮/暗主题自动跟随（与设计稿 --bg-layout / --text-1 … 同名）
  const stageVars = {
    '--bg-layout': token.colorBgLayout,
    '--bg-container': token.colorBgContainer,
    '--text-1': token.colorText,
    '--text-2': token.colorTextSecondary,
    '--text-3': token.colorTextTertiary,
    '--text-4': token.colorTextQuaternary,
    '--split': token.colorSplit,
    '--fill': token.colorFillTertiary,
    '--control-border': token.colorBorder,
    '--code-bg': token.colorFillTertiary,
  } as React.CSSProperties;

  const current = MODES.find((m) => m.key === mode) || MODES[0];
  const primaryStyle: React.CSSProperties = { height: 40, fontSize: 15, fontWeight: 500 };
  const inputStyle: React.CSSProperties = { height: 40, fontSize: 14, borderRadius: 8 };

  return (
    <div id="loginStage" className={stageClass} style={stageVars} role="dialog" aria-modal="true" aria-labelledby="loginTitle">
      <div className="stage-bg absolute inset-0" />
      <div className="stage-grid pointer-events-none absolute inset-0" />
      <canvas ref={canvasRef} id="loginCanvas" className="pointer-events-none absolute inset-0 block h-full w-full" aria-hidden="true" />

      {/* 卡片：Tailwind 工具类；颜色走设计令牌变量 */}
      <div
        ref={cardRef}
        className={`login-card absolute left-1/2 top-1/2 w-[380px] max-w-[calc(100vw-32px)] -translate-x-1/2 -translate-y-1/2 rounded-[10px] bg-[var(--bg-container)] px-8 pb-6 pt-7 shadow-[0_18px_50px_-24px_rgba(0,21,41,.28)] ring-1 ring-(--split) ${shake ? 'shake' : ''}`}
        onAnimationEnd={() => setShake(false)}
      >
        <div className="mb-6 flex items-baseline justify-between">
          <div>
            <div className="text-[15px] font-semibold tracking-tight text-[var(--text-1)]">CCP 控制台</div>
            <div className="mt-0.5 font-mono text-[10px] tracking-[.14em] text-[var(--text-3)]">COMMAND CODE PROXY</div>
          </div>
        </div>

        <h2 id="loginTitle" className="m-0 text-[20px] font-semibold leading-7 text-[var(--text-1)]">进入控制台</h2>
        <p className="mb-4 mt-1 text-[13px] leading-5 text-[var(--text-3)]">{current.hint}</p>

        <div className="mb-4 flex gap-1 rounded-[8px] bg-[var(--fill)] p-1" role="tablist" aria-label="登录方式">
          {MODES.map((m) => {
            const active = mode === m.key;
            return (
              <button
                key={m.key}
                type="button"
                role="tab"
                aria-selected={active}
                disabled={busy || waiting || leaving}
                onClick={() => switchMode(m.key)}
                className={`flex-1 cursor-pointer rounded-[6px] border-0 px-2 py-1.5 text-[13px] font-medium transition-colors disabled:cursor-not-allowed ${active ? 'bg-[var(--bg-container)] text-[var(--text-1)] shadow-[0_1px_2px_rgba(0,0,0,.08)]' : 'bg-transparent text-[var(--text-3)] hover:text-[var(--text-1)]'}`}
              >
                {m.label}
              </button>
            );
          })}
        </div>

        {mode === 'account' && (
          <div>
            {!waiting ? (
              <Button
                type="primary"
                size="large"
                block
                icon={<LoginOutlined />}
                loading={busy}
                disabled={leaving}
                onClick={startAccountLogin}
                style={primaryStyle}
              >
                使用 Command Code 账号登录
              </Button>
            ) : (
              <>
                <Button type="primary" size="large" block loading style={primaryStyle}>等待浏览器完成登录…</Button>
                <div className="mt-3 rounded-[8px] border border-[var(--split)] bg-[var(--code-bg)] px-3 py-2 text-[12px] leading-5 text-[var(--text-3)]">
                  已在新窗口打开 commandcode.ai 登录页，完成登录后会自动返回并进入控制台。
                  <div className="mt-1 flex items-center gap-3">
                    <a className="cursor-pointer text-[var(--text-2)] underline" onClick={reopenAuthPage}>重新打开登录页</a>
                    <a className="cursor-pointer text-[var(--text-2)] underline" onClick={cancelAccountLogin}>取消</a>
                  </div>
                </div>
              </>
            )}
          </div>
        )}

        {mode === 'apikey' && (
          <form onSubmit={submitApiKey} noValidate>
            <label htmlFor="apiKeyInput" className="sr-only">API 密钥</label>
            <Input.Password
              ref={apiKeyRef}
              id="apiKeyInput"
              size="large"
              variant="outlined"
              placeholder="user_xxxxxxxxx"
              prefix={<KeyOutlined style={{ color: token.colorTextQuaternary }} />}
              iconRender={(vis) => (vis ? <EyeTwoTone /> : <EyeInvisibleOutlined />)}
              value={apiKeyValue}
              status={error ? 'error' : undefined}
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => { setApiKeyValue(e.target.value); if (error) setError(''); }}
              className="login-input"
              style={inputStyle}
            />
            <Button
              type="primary"
              htmlType="submit"
              size="large"
              block
              loading={busy}
              disabled={leaving || waiting}
              className="mt-4"
              style={primaryStyle}
            >
              {busy ? '验证中…' : '验证并登录'}
            </Button>
          </form>
        )}

        {mode === 'token' && (
          <form onSubmit={submitToken} noValidate>
            <label htmlFor="loginInput" className="sr-only">访问令牌</label>
            <Input.Password
              ref={inputRef}
              id="loginInput"
              size="large"
              variant="outlined"
              placeholder="访问令牌"
              prefix={<LockOutlined style={{ color: token.colorTextQuaternary }} />}
              iconRender={(vis) => (vis ? <EyeTwoTone /> : <EyeInvisibleOutlined />)}
              value={tokenValue}
              status={error ? 'error' : undefined}
              autoComplete="current-password"
              spellCheck={false}
              onChange={(e) => { setTokenValue(e.target.value); if (error) setError(''); }}
              className="login-input"
              style={inputStyle}
            />
            <Button
              type="primary"
              htmlType="submit"
              size="large"
              block
              loading={busy}
              disabled={leaving || waiting}
              className="mt-4"
              style={primaryStyle}
            >
              {busy ? '验证中…' : '进入控制台'}
            </Button>
          </form>
        )}

        <div className={`login-err text-[12px] leading-5 text-[#cf1322] ${error ? 'show' : ''}`} role="alert" aria-live="polite">
          {error && <Alert type="error" showIcon title={error} style={{ padding: '4px 10px' }} />}
        </div>

        <details className="group mt-4 rounded-[8px] border border-[var(--split)] bg-[var(--code-bg)] px-3 py-2 text-[12px] leading-5 text-[var(--text-3)]">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-[var(--text-2)] [&::-webkit-details-marker]:hidden">
            登录方式说明
            <svg className="h-3.5 w-3.5 transition-transform group-open:rotate-180" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="m6 9 6 6 6-6" strokeLinecap="round" strokeLinejoin="round" /></svg>
          </summary>
          <div className="mt-2 space-y-1">
            <p className="m-0">
              <b className="font-medium text-[var(--text-2)]">账号登录</b>：在浏览器中登录 commandcode.ai，授权后自动返回；账号密钥保存在本机 <code className="font-mono text-[11px] text-[var(--text-2)]">config.json</code>，用于未在请求头携带密钥时的代理兜底。
            </p>
            <p className="m-0">
              <b className="font-medium text-[var(--text-2)]">API 密钥</b>：在 commandcode.ai/studio 创建以 <code className="font-mono text-[11px] text-[var(--text-2)]">user_</code> 开头的密钥后粘贴登录。
            </p>
            <p className="m-0">
              <b className="font-medium text-[var(--text-2)]">管理令牌</b>：来自 <code className="font-mono text-[11px] text-[var(--text-2)]">config.json</code> 的 <code className="font-mono text-[11px] text-[var(--text-2)]">adminToken</code>，或环境变量 <code className="font-mono text-[11px] text-[var(--text-2)]">CC_ADMIN_TOKEN</code>；首次启动若都未配置，会自动生成并写入 <code className="font-mono text-[11px] text-[var(--text-2)]">config.json</code>。
            </p>
          </div>
        </details>
      </div>

      <div className="login-foot absolute bottom-4 left-0 right-0 z-[2] text-center text-[12px] text-[var(--text-3)]">CCP 控制台 © 2026</div>
    </div>
  );
};

export default LoginStageHost;
