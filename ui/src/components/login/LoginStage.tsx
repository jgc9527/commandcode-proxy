import { EyeInvisibleOutlined, EyeTwoTone, LockOutlined } from '@ant-design/icons';
import { history, useModel } from '@umijs/max';
import { Alert, Button, Input, theme } from 'antd';
import type { InputRef } from 'antd';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '@/services/admin';
import { loginPath, safeRedirect, stripBase } from '@/utils/route';
import { useLoginStage } from './useLoginStage';

/**
 * 登录粒子过渡门控：登录成功后的粒子过渡期间，全局更新弹窗等浮层必须延后出现，
 * 等粒子拼装完成、舞台卸载且主页面完成绘制后再弹出（UpdateNotice 订阅此状态）。
 */
let stageTransitioning = false;
const stageGateListeners = new Set<() => void>();

/** 返回当前是否处于登录成功后的粒子过渡中 */
export function isStageTransitioning(): boolean {
  return stageTransitioning;
}

/** 订阅过渡门控状态变化，返回取消订阅函数 */
export function subscribeStageTransition(fn: () => void): () => void {
  stageGateListeners.add(fn);
  return () => { stageGateListeners.delete(fn); };
}

/** 更新过渡门控状态并通知全部订阅者 */
function setStageTransitioning(v: boolean): void {
  if (stageTransitioning === v) return;
  stageTransitioning = v;
  stageGateListeners.forEach((fn) => { try { fn(); } catch { /* ignore */ } });
}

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
  /** 过渡结束：卸载舞台并等主页面完成一帧绘制后再放行更新弹窗 */
  const handleFinished = useCallback(() => {
    transitioningRef.current = false;
    setVisible(false);
    requestAnimationFrame(() => {
      requestAnimationFrame(() => setStageTransitioning(false));
    });
  }, []);
  if (!visible) return null;
  return (
    <LoginStageView
      transitioningRef={transitioningRef}
      onFinished={handleFinished}
    />
  );
}

const LoginStageView: React.FC<{
  transitioningRef: React.MutableRefObject<boolean>;
  onFinished: () => void;
}> = ({ transitioningRef, onFinished }) => {
  const { setInitialState } = useModel('@@initialState');
  const { token } = theme.useToken();
  const [tokenValue, setTokenValue] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [shake, setShake] = useState(false);
  const inputRef = useRef<InputRef | null>(null);
  const { canvasRef, cardRef, leaving, fading, ready, busyRef, leaveTo } = useLoginStage();

  const showError = useCallback((msg: string) => {
    setError(msg);
    if (msg) {
      setShake(false);
      // 下一帧再加 class，保证连续错误时抖动动画能重放
      requestAnimationFrame(() => setShake(true));
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, []);

  useEffect(() => {
    const t = setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 60);
    return () => clearTimeout(t);
  }, []);

  const submit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (loading || busyRef.current) return;
    const v = tokenValue.trim();
    if (!v) { showError('请输入管理令牌。'); return; }
    setLoading(true);
    setError('');
    try {
      await api.login(v);
      const ok = await api.session().catch((): { authenticated: boolean; version?: string } => ({ authenticated: false }));
      if (!ok.authenticated) { setLoading(false); showError('令牌不正确。'); return; }
      setInitialState((s) => ({ ...(s || {}), currentUser: { authenticated: true, version: ok.version } }));
      const urlParams = new URL(window.location.href).searchParams;
      const target = safeRedirect(urlParams.get('redirect'));
      // 粒子过渡：先让路由切到目标页（舞台盖在上面，用户看不到真实页面），
      // 等目标页 DOM 挂载后采样它作为粒子目标，再 morph → 淡出 → onFinished 卸载舞台。
      transitioningRef.current = true;
      setStageTransitioning(true);
      await leaveTo({
        prepareTarget: async () => { history.push(target); },
        rootSelector: '.ant-pro-layout',
        readySelector: '.ant-pro-layout .ant-card',
      });
      onFinished();
    } catch (err: any) {
      if (transitioningRef.current) {
        transitioningRef.current = false;
        setStageTransitioning(false);
      }
      setLoading(false);
      showError(err?.message || '令牌不正确。');
    }
  };

  const stageClass = [
    'login-stage fixed inset-0 z-[1000] overflow-hidden',
    ready ? 'ready' : '',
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
        <p className="mb-5 mt-1 text-[13px] leading-5 text-[var(--text-3)]">输入管理令牌以继续</p>

        <form onSubmit={submit} noValidate>
          <label htmlFor="loginInput" className="sr-only">访问令牌</label>
          <div className="relative">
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
              style={{ height: 40, fontSize: 14, borderRadius: 8 }}
            />
          </div>
          <div className={`login-err text-[12px] leading-5 text-[#cf1322] ${error ? 'show' : ''}`} role="alert" aria-live="polite">
            {error && <Alert type="error" showIcon title={error} style={{ padding: '4px 10px' }} />}
          </div>
          <Button
            type="primary"
            htmlType="submit"
            size="large"
            block
            loading={loading}
            disabled={leaving}
            className="mt-4"
            style={{ height: 40, fontSize: 15, fontWeight: 500 }}
          >
            {loading ? '验证中…' : '进入控制台'}
          </Button>
        </form>

        <details className="group mt-4 rounded-[8px] border border-[var(--split)] bg-[var(--code-bg)] px-3 py-2 text-[12px] leading-5 text-[var(--text-3)]">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-[var(--text-2)] [&::-webkit-details-marker]:hidden">
            令牌在哪里？
            <svg className="h-3.5 w-3.5 transition-transform group-open:rotate-180" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="m6 9 6 6 6-6" strokeLinecap="round" strokeLinejoin="round" /></svg>
          </summary>
          <div className="mt-2 space-y-1">
            <p className="m-0">
              令牌来自 <code className="font-mono text-[11px] text-[var(--text-2)]">config.json</code> 的 <code className="font-mono text-[11px] text-[var(--text-2)]">adminToken</code>，或环境变量 <code className="font-mono text-[11px] text-[var(--text-2)]">CC_ADMIN_TOKEN</code>；首次启动若都未配置，会自动生成并写入 <code className="font-mono text-[11px] text-[var(--text-2)]">config.json</code>。
            </p>
            <p className="m-0">
              进入控制台后，可在侧边栏「账号」页绑定 Command Code 账号或粘贴 API 密钥。
            </p>
          </div>
        </details>
      </div>

      <div className="login-foot absolute bottom-4 left-0 right-0 z-[2] text-center text-[12px] text-[var(--text-3)]">CCP 控制台 © 2026</div>
    </div>
  );
};

export default LoginStageHost;
