import { EyeInvisibleOutlined, EyeTwoTone, LockOutlined } from '@ant-design/icons';
import { history, useModel } from '@umijs/max';
import { Alert, Button, ConfigProvider, Input, Tooltip, theme } from 'antd';
import React, { useState } from 'react';
import { api } from '@/services/admin';

const getSafeRedirectUrl = (redirect: string | null): string => {
  if (!redirect?.startsWith('/ui')) {
    // 兼容以 / 开头的站内路径
    if (!redirect?.startsWith('/')) return '/overview';
    if (redirect.startsWith('//')) return '/overview';
  }
  try {
    const parsed = new URL(redirect, window.location.origin);
    if (parsed.origin !== window.location.origin) return '/overview';
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch { return '/overview'; }
};

const Login: React.FC = () => {
  const { setInitialState } = useModel('@@initialState');
  const { token } = theme.useToken();
  const [tokenValue, setTokenValue] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  const submit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (loading) return;
    const v = tokenValue.trim();
    if (!v) { setError('请输入管理令牌。'); return; }
    setLoading(true); setError('');
    try {
      await api.login(v);
      const ok = await api.session().catch(() => ({ authenticated: false }));
      if (!ok.authenticated) { setError('令牌不正确。'); return; }
      setInitialState((s) => ({ ...(s || {}), currentUser: { authenticated: true } }));
      const urlParams = new URL(window.location.href).searchParams;
      window.location.href = getSafeRedirectUrl(urlParams.get('redirect'));
      return;
    } catch (err: any) {
      setError(err?.message || '令牌不正确。');
    } finally { setLoading(false); }
  };

  return (
    <ConfigProvider theme={{ token: { colorPrimary: '#1677ff' } }}>
      <div data-ccp-login style={{ position: 'fixed', inset: 0, background: 'var(--ccp-login-bg, #f5f5f5)', display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden' }}>
        {/* 背景：24px 细网格 + 椭圆遮罩（纯静态 SVG，无大色块） */}
        <div aria-hidden style={{ position: 'absolute', inset: 0, WebkitMaskImage: 'radial-gradient(ellipse 70% 60% at 50% 45%, #000 30%, transparent 100%)', maskImage: 'radial-gradient(ellipse 70% 60% at 50% 45%, #000 30%, transparent 100%)', backgroundImage: 'linear-gradient(rgba(5,5,5,.06) 1px, transparent 1px), linear-gradient(90deg, rgba(5,5,5,.06) 1px, transparent 1px)', backgroundSize: '24px 24px' }} />
        {/* 空闲数据流细线：一条主干 + 三条协议通道（SVG polyline，与总览信号轨同语言，非色块） */}
        <svg aria-hidden viewBox="0 0 1200 360" preserveAspectRatio="none" style={{ position: 'absolute', left: 0, right: 0, top: '50%', transform: 'translateY(-50%)', width: '100%', height: 360, opacity: 0.55, pointerEvents: 'none' }}>
          <polyline points="0,180 60,176 120,182 180,172 240,184 300,176 360,180 420,170 480,182 540,178 600,184 660,174 720,180 780,176 840,182 900,174 960,180 1020,176 1080,182 1140,178 1200,180" fill="none" stroke="#1677ff" strokeWidth="1.4" />
          <polyline points="0,110 80,114 140,104 200,112 260,106 320,116 400,108 480,118 560,180 600,180" fill="none" stroke="#722ed1" strokeWidth="1.2" strokeOpacity=".6" />
          <polyline points="0,250 80,246 140,256 200,248 260,256 320,244 400,252 480,244 560,180 600,180" fill="none" stroke="#13c2c2" strokeWidth="1.2" strokeOpacity=".6" />
        </svg>

        <div className="login-card" style={{ position: 'relative', zIndex: 2, width: 380, maxWidth: 'calc(100vw - 32px)', background: token.colorBgContainer, borderRadius: 10, padding: '28px 32px 24px', boxShadow: '0 18px 50px -24px rgba(0,21,41,.28)', border: `1px solid ${token.colorSplit}` }}>
          <div style={{ marginBottom: 22 }}>
            <div style={{ fontSize: 15, fontWeight: 600, letterSpacing: '-.01em' }}>CCP 控制台</div>
            <div style={{ marginTop: 2, fontFamily: 'monospace', fontSize: 10, letterSpacing: '.14em', color: token.colorTextTertiary }}>COMMAND CODE PROXY</div>
          </div>
          <h2 style={{ margin: 0, fontSize: 20, lineHeight: '28px', fontWeight: 600 }}>进入控制台</h2>
          <p style={{ margin: '4px 0 20px', fontSize: 13, color: token.colorTextTertiary }}>输入管理令牌以继续</p>
          <form onSubmit={submit} noValidate>
            <label htmlFor="loginInput" style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>访问令牌</label>
            <Input.Password id="loginInput" size="large" placeholder="访问令牌" prefix={<LockOutlined style={{ color: token.colorTextQuaternary }} />}
              iconRender={(vis) => (vis ? <EyeTwoTone /> : <EyeInvisibleOutlined />)}
              value={tokenValue} status={error ? 'error' : undefined} autoComplete="current-password" spellCheck={false}
              onChange={(e) => { setTokenValue(e.target.value); if (error) setError(''); }} />
            {error && <Alert type="error" showIcon title={error} style={{ marginTop: 8, padding: '4px 10px' }} role="alert" />}
            <Button type="primary" htmlType="submit" size="large" block loading={loading} style={{ marginTop: 16, height: 40, fontSize: 15, fontWeight: 500 }}>
              {loading ? '验证中…' : '进入控制台'}
            </Button>
          </form>
          <details style={{ marginTop: 16, borderRadius: 8, border: `1px solid ${token.colorSplit}`, background: token.colorFillTertiary, padding: '8px 12px', fontSize: 12, lineHeight: '19px', color: token.colorTextTertiary }}>
            <summary style={{ cursor: 'pointer', color: token.colorTextSecondary }}>令牌在哪里？</summary>
            <div style={{ marginTop: 6 }}>
              <p style={{ margin: 0 }}>令牌来自 <code style={{ fontSize: 11 }}>config.json</code> 的 <code style={{ fontSize: 11 }}>adminToken</code>，或环境变量 <code style={{ fontSize: 11 }}>CC_ADMIN_TOKEN</code>；首次启动若都未配置，会自动生成并写入 <code style={{ fontSize: 11 }}>config.json</code>。</p>
            </div>
          </details>
        </div>
        <div style={{ position: 'absolute', bottom: 16, left: 0, right: 0, textAlign: 'center', fontSize: 12, color: token.colorTextTertiary, zIndex: 2 }}>CCP 控制台 © 2026</div>
      </div>
    </ConfigProvider>
  );
};

export default Login;
