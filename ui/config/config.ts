// Umi Max 配置（基于 Ant Design Pro v6 的 config.ts 裁剪：去掉 GA / OpenAPI / mock / 演示插件）
import { defineConfig } from '@umijs/max';
import defaultSettings from './defaultSettings';
import routes from './routes';

export default defineConfig({
  /**
   * 部署在 /ui/ 下：base 让前端路由（browser history）与生成的链接都带 /ui 前缀；
   * publicPath 让静态资源从 /ui/ 取。
   */
  base: '/ui/',
  publicPath: '/ui/',
  hash: true,

  routes,
  ignoreMomentLocale: true,
  fastRefresh: true,
  esbuildMinifyIIFE: true,
  routePrefetch: {},
  manifest: {},

  // ============== max 插件 ==============
  model: {},
  initialState: {},
  title: 'CCP 控制台',
  layout: {
    locale: true,
    ...defaultSettings,
  },
  moment2dayjs: {
    preset: 'antd',
    plugins: ['duration', 'relativeTime'],
  },
  locale: {
    default: 'zh-CN',
    antd: true,
    baseNavigator: false,
  },
  antd: {
    appConfig: {},
    configProvider: {
      variant: 'filled',
      theme: {
        token: {
          fontFamily: 'AlibabaSans, -apple-system, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif',
          fontFamilyCode: '"JetBrains Mono", ui-monospace, "Cascadia Mono", Consolas, monospace',
        },
      },
    },
  },
  request: {},
  reactQuery: {},
  access: {},
  // Tailwind CSS v4（@tailwindcss/webpack 4.3.5 预编译，入口 ui/tailwind.css）：登录页粒子舞台与卡片使用工具类
  tailwindcss: {},

  headScripts: [
    { src: '/ui/scripts/loading.js', async: true },
  ],

  // 产物可直接以静态目录形式放进 proxy 的 web/dist
  outputPath: 'dist',
});
