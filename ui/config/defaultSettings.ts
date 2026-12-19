import type { ProLayoutProps } from '@ant-design/pro-components';

/**
 * 布局默认设置（ADP v6 的 defaultSettings，按本项目裁剪）：
 *  - layout: 'side'（7 个平级菜单，不用 mix）
 *  - 去掉 SettingDrawer / 主题色选择器；只保留顶栏明暗切换
 */
const Settings: ProLayoutProps & { logo?: string } = {
  navTheme: 'light',
  colorPrimary: '#1677ff',
  layout: 'side',
  contentWidth: 'Fluid',
  fixedHeader: false,
  fixSiderbar: true,
  colorWeak: false,
  title: 'CCP 控制台',
  iconfontUrl: '',
  token: {},
};

export default Settings;
