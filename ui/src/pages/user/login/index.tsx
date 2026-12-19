import { history } from '@umijs/max';
import React, { useEffect } from 'react';
import { safeRedirect } from '@/utils/route';

/**
 * 路由占位：登录页的 UI 由常驻的 <LoginStageHost />（app.tsx dataflowProvider 层，位于路由树之外）渲染。
 * 这里什么都不画，只在用户已登录（直接访问 /user/login）时立刻跳回 redirect 或总览页。
 */
const Login: React.FC = () => {
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const res = await fetch('/admin/api/session', { credentials: 'same-origin' });
        if (!res.ok) return;
        const data = await res.json();
        if (alive && data?.authenticated) {
          const urlParams = new URL(window.location.href).searchParams;
          history.replace(safeRedirect(urlParams.get('redirect')));
        }
      } catch { /* 未登录：等待登录舞台 */ }
    })();
    return () => { alive = false; };
  }, []);
  return null;
};

export default Login;
