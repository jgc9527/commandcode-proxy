/**
 * 剪贴板工具：优先使用 navigator.clipboard（需要安全上下文：HTTPS 或 localhost），
 * 在普通 HTTP（如 http://<ip>:3050/ui/）下 navigator.clipboard 为 undefined，
 * 自动降级为隐藏 textarea + document.execCommand('copy')（在非安全上下文同样可用）。
 * 返回是否复制成功，调用方据此给出成功/失败提示（不再静默吞掉失败）。
 */
export async function copyToClipboard(text: string): Promise<boolean> {
  if (text === undefined || text === null) return false;
  const value = String(text);
  // 1) Clipboard API（安全上下文且可用）
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    // 权限被拒 / 文档未聚焦等：继续尝试降级方案
  }
  // 2) 降级：隐藏 textarea + execCommand('copy')
  try {
    if (typeof document === 'undefined') return false;
    const ta = document.createElement('textarea');
    ta.value = value;
    ta.setAttribute('readonly', '');
    // 放在视口内但不可见，避免移动端键盘弹出/页面滚动
    ta.style.position = 'fixed';
    ta.style.top = '0';
    ta.style.left = '0';
    ta.style.width = '1px';
    ta.style.height = '1px';
    ta.style.padding = '0';
    ta.style.border = 'none';
    ta.style.outline = 'none';
    ta.style.boxShadow = 'none';
    ta.style.background = 'transparent';
    ta.style.opacity = '0';
    ta.style.pointerEvents = 'none';
    const active = document.activeElement as HTMLElement | null;
    // 弹窗 / 抽屉（antd Drawer、Modal）有焦点陷阱：追加到 body 的 textarea 会被拉回焦点，
    // 导致 execCommand('copy') 复制不到内容 —— 改为挂到当前打开的弹层容器内部。
    const trapHost = active?.closest?.('.ant-drawer-body, .ant-modal-body, .ant-modal-wrap, .ant-drawer-content-wrapper') as HTMLElement | null;
    const host = trapHost || document.body;
    host.appendChild(ta);
    ta.focus({ preventScroll: true });
    ta.select();
    ta.setSelectionRange(0, value.length);
    const ok = document.execCommand('copy');
    ta.remove();
    // 恢复焦点
    try { active?.focus?.({ preventScroll: true }); } catch { /* ignore */ }
    return ok;
  } catch {
    return false;
  }
}
