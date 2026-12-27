// Umi 路由（ADP v6 声明式路由，按本项目裁剪：8 个业务页 + 登录 + 404）
export default [
  {
    path: '/user',
    layout: false,
    routes: [
      {
        path: '/user/login',
        name: 'login',
        component: './user/login',
      },
      {
        path: '/user',
        redirect: '/user/login',
      },
      {
        path: '/user/*',
        component: './exception/404',
      },
    ],
  },
  {
    path: '/',
    redirect: '/overview',
  },
  {
    path: '/overview',
    name: 'overview',
    icon: 'dashboard',
    access: 'canAdmin',
    component: './overview',
  },
  {
    path: '/account',
    name: 'account',
    icon: 'user',
    access: 'canAdmin',
    component: './account',
  },
  {
    path: '/requests',
    name: 'requests',
    icon: 'thunderbolt',
    access: 'canAdmin',
    component: './requests',
  },
  {
    path: '/keys',
    name: 'keys',
    icon: 'key',
    access: 'canAdmin',
    component: './keys',
  },
  {
    path: '/agent-keys',
    name: 'agentKeys',
    icon: 'robot',
    access: 'canAdmin',
    // 目录名 agent-keys（非 models），不会触发 Umi model 插件
    component: './agent-keys',
  },
  {
    path: '/models',
    name: 'models',
    icon: 'appstore',
    access: 'canAdmin',
    // 目录不能叫 pages/models：Umi model 插件会把 pages/**/models/** 当作全局 model 预加载
    component: './model-catalog',
  },
  {
    path: '/logs',
    name: 'logs',
    icon: 'fileSearch',
    access: 'canAdmin',
    component: './logs',
  },
  {
    path: '/settings',
    name: 'settings',
    icon: 'setting',
    access: 'canAdmin',
    component: './settings',
  },
  {
    path: '/connect',
    name: 'connect',
    icon: 'api',
    access: 'canAdmin',
    component: './connect',
  },
  {
    path: '/*',
    layout: false,
    component: './exception/404',
  },
];
