import { LogoutOutlined, MoonOutlined, SunOutlined } from '@ant-design/icons';
import type { Settings as LayoutSettings } from '@ant-design/pro-components';
import { history, Link, setLocale, useModel } from '@umijs/max';
import type { RequestConfig, RunTimeLayoutConfig } from '@umijs/max';
import { App, Button, ConfigProvider, theme as antdTheme } from 'antd';
import React, { useCallback, useEffect, useState } from 'react';
import zhCN from 'antd/locale/zh_CN';
import defaultSettings from '../config/defaultSettings';
import zhMessages from './locales/zh-CN';
import { errorConfig } from './requestErrorConfig';
import { api } from './services/admin';

const loginPath = '/user/login';

export type InitialState = {
  settings?: Partial<LayoutSettings>;
  currentUser?: { authenticated: boolean; version?: string };
  fetchUserInfo?: () => Promise<{ authenticated: boolean } | undefined>;
};

export async function getInitialState(): Promise<InitialState> {
  // 控制台固定中文（单语言），避免受浏览器语言/残留 localStorage 影响
  try { if (localStorage.getItem('umi_locale') !== 'zh-CN') setLocale('zh-CN', false); } catch { /* ignore */ }
  const fetchUserInfo = async () => {
    try {
      return await api.session();
    } catch {
      return undefined;
    }
  };
  const { location } = history;
  const settings = (() => {
    try {
      const saved = localStorage.getItem('ccp-theme');
      if (saved === 'dark' || saved === 'light') {
        return { ...defaultSettings, navTheme: saved === 'dark' ? 'realDark' : 'light' } as Partial<LayoutSettings>;
      }
    } catch { /* ignore */ }
    return defaultSettings as Partial<LayoutSettings>;
  })();

  if (location.pathname !== loginPath) {
    const currentUser = await fetchUserInfo();
    if (!currentUser?.authenticated) {
      history.replace(`${loginPath}?redirect=${encodeURIComponent(location.pathname + location.search + location.hash)}`);
    }
    return { fetchUserInfo, currentUser, settings };
  }
  return { fetchUserInfo, settings };
}

/** 顶栏：明暗切换 + 退出登录（无头像；管理面只有一个管理员令牌） */
const HeaderActions: React.FC<{ onToggleTheme: () => void; dark: boolean }> = ({ onToggleTheme, dark }) => {
  const { initialState, setInitialState } = useModel('@@initialState');
  const doLogout = async () => {
    try { await api.logout(); } catch { /* ignore */ }
    setInitialState((s) => ({ ...s, currentUser: { authenticated: false } }));
    history.replace(loginPath);
  };
  return (
    <>
      <Button
        type="text"
        aria-label={dark ? '切换到亮色主题' : '切换到暗色主题'}
        title={dark ? '切换到亮色主题' : '切换到暗色主题'}
        icon={dark ? <SunOutlined /> : <MoonOutlined />}
        onClick={onToggleTheme}
      />
      <Button type="text" icon={<LogoutOutlined />} onClick={doLogout}>
        退出登录
      </Button>
    </>
  );
};

export const layout: RunTimeLayoutConfig = ({ initialState, setInitialState }) => {
  const dark = initialState?.settings?.navTheme === 'realDark';
  const toggleTheme = () => {
    const next = !dark;
    try { localStorage.setItem('ccp-theme', next ? 'dark' : 'light'); } catch { /* ignore */ }
    setInitialState((s) => ({
      ...s,
      settings: { ...(s?.settings || {}), navTheme: next ? 'realDark' : 'light' },
    }));
  };
  return {
    logo: false as any, // 无图形 logo：侧栏只显示文字字标（评审已否蓝色色块）
    menuHeaderRender: undefined,
    // 菜单名固定用内置 zh-CN 字典（不依赖 Umi locale 插件是否生效）
    formatMessage: (({ id, defaultMessage }: { id?: string; defaultMessage?: string }) => ((zhMessages as Record<string, string>)[id || ''] ?? defaultMessage ?? id ?? '')) as any,
    menuItemRender: (item, dom) => {
      if (item.path) {
        return (
          <Link to={item.path} prefetch>
            {dom}
          </Link>
        );
      }
      return dom;
    },
    actionsRender: () => [
      <HeaderActions key="actions" onToggleTheme={toggleTheme} dark={dark} />,
    ],
    avatarProps: undefined,
    footerRender: () => (
      <div style={{ textAlign: 'center', padding: '12px 24px 20px', color: '#8c8c8c', fontSize: 12 }}>
        CCP 控制台 © 2026 · <span style={{ fontFamily: 'monospace' }}>Command Code Proxy v{initialState?.currentUser?.version || '2.0.0'}</span>
      </div>
    ),
    onPageChange: () => {
      const { location } = history;
      if (!initialState?.currentUser?.authenticated && location.pathname !== loginPath) {
        history.replace(`${loginPath}?redirect=${encodeURIComponent(location.pathname + location.search + location.hash)}`);
      }
    },
    ...initialState?.settings,
  };
};

export const request: RequestConfig = {
  baseURL: '',
  ...errorConfig,
};

export function rootContainer(container: React.ReactNode) {
  const Wrapper: React.FC = () => {
    const [dark, setDark] = useState(false);
    useEffect(() => {
      const read = () => {
        try { setDark(localStorage.getItem('ccp-theme') === 'dark'); } catch { /* ignore */ }
      };
      read();
      window.addEventListener('ccp-theme-change', read);
      return () => window.removeEventListener('ccp-theme-change', read);
    }, []);
    return (
      <ConfigProvider
        locale={zhCN}
        theme={{
          algorithm: dark ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm,
          token: {
            colorPrimary: '#1677ff',
            fontFamily: 'AlibabaSans, -apple-system, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif',
            fontFamilyCode: '"JetBrains Mono", ui-monospace, "Cascadia Mono", Consolas, monospace',
          },
        }}
      >
        <App>{container}</App>
      </ConfigProvider>
    );
  };
  return <Wrapper />;
}
