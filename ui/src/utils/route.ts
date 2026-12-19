/**
 * 路由小工具：Umi 的 base 是 '/ui/'，而 @umijs/max 导出的 history.location.pathname 带 '/ui' 前缀，
 * 路由内部路径（getInitialState / layout.onPageChange / ProLayout 的 useLocation）则不带。
 * 统一在这里做前缀剥离与登录后跳转目标的安全校验。
 */
export const loginPath = '/user/login';

/** '/ui/overview' → '/overview'；'/ui/' → '/'；其余原样返回 */
export function stripBase(pathname: string | null | undefined): string {
  const p = pathname || '/';
  if (p === '/ui' || p === '/ui/') return '/';
  if (p.startsWith('/ui/')) return p.slice(3) || '/';
  return p;
}

/** 登录后的跳转目标：只允许站内路径；禁止站外、协议相对地址、登录页自身（避免循环） */
export function safeRedirect(redirect: string | null | undefined): string {
  if (!redirect) return '/overview';
  let p = String(redirect).trim();
  // 兼容带 /ui 前缀的历史写法（如旧版 redirect=/ui/overview）
  if (p === '/ui' || p === '/ui/') p = '/';
  else if (p.startsWith('/ui/')) p = p.slice(3);
  if (!p.startsWith('/') || p.startsWith('//')) return '/overview';
  try {
    const u = new URL(p, window.location.origin);
    if (u.origin !== window.location.origin) return '/overview';
    const path = u.pathname;
    if (path === '/' || path === '/user' || path === '/user/login' || path.startsWith('/user/')) return '/overview';
    return path + u.search + u.hash;
  } catch {
    return '/overview';
  }
}
