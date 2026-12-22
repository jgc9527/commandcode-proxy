import { ThunderboltOutlined } from '@ant-design/icons';
import { Tag } from 'antd';
import React from 'react';

export const PROTOCOL_META: Record<string, { label: string; color: string; bg: string; path: string }> = {
  chat: { label: 'Chat', color: '#1677ff', bg: 'rgba(22,119,255,.1)', path: '/v1/chat/completions' },
  responses: { label: 'Responses', color: '#722ed1', bg: 'rgba(114,46,209,.1)', path: '/v1/responses' },
  messages: { label: 'Messages', color: '#08979c', bg: 'rgba(19,194,194,.12)', path: '/v1/messages' },
};

/** 协议胶囊：小圆点 + 名称，协议色只出现在 6px 圆点与文字上（无大色块） */
export const ProtocolTag: React.FC<{ protocol?: string; showPath?: boolean }> = ({ protocol, showPath }) => {
  const m = PROTOCOL_META[protocol || 'chat'] || PROTOCOL_META.chat;
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '1px 8px', borderRadius: 999, fontSize: 12, fontWeight: 500, color: m.color, background: m.bg, whiteSpace: 'nowrap' }}>
      <span style={{ width: 6, height: 6, borderRadius: '50%', background: m.color, display: 'inline-block' }} />
      {m.label}
      {showPath && <span style={{ fontFamily: 'monospace', fontWeight: 400, opacity: 0.7 }}>{m.path}</span>}
    </span>
  );
};

export const OutcomeTag: React.FC<{ outcome?: string; status?: number }> = ({ outcome, status }) => {
  const map: Record<string, { text: string; color: string }> = {
    pending: { text: '进行中', color: '#1677ff' },
    ok: { text: String(status || 200), color: '#389e0d' },
    retry_recovered: { text: '重试后 200', color: '#d48806' },
    error: { text: String(status || '错误'), color: '#cf1322' },
    rate_limited: { text: '429 限流', color: '#cf1322' },
    upstream_error: { text: `${status || 502} 上游错误`, color: '#cf1322' },
    aborted: { text: '客户端断开', color: 'rgba(0,0,0,.45)' },
    timeout: { text: '超时 429', color: '#cf1322' },
    zero_output: { text: '零输出 429', color: '#cf1322' },
    incomplete: { text: '上游流截断 502', color: '#cf1322' },
  };
  const m = map[outcome || 'ok'] || map.ok;
  if (outcome === 'pending') {
    return <span style={{ color: m.color, fontWeight: 500, fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 6 }}><span className="ccp-pending-dot" />进行中</span>;
  }
  return <span style={{ color: m.color, fontWeight: 500, fontSize: 13 }}>{m.text}</span>;
};

export const fmtMs = (ms?: number | null) => (ms === null || ms === undefined ? '—' : ms >= 60000 ? `${Math.floor(ms / 60000)}m${Math.round((ms % 60000) / 1000)}s` : ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`);
export const fmtNum = (n?: number | null) => (n === null || n === undefined ? '—' : Number(n).toLocaleString('en-US'));
/** 请求速率（req/s）：0 显示 0.0；不足 1 时最多保留 3 位小数，避免低频请求被四舍五入成 0.0 */
export const fmtRate = (r?: number | null): string => {
  const v = Number(r ?? 0);
  if (!Number.isFinite(v) || v <= 0) return '0.0';
  if (v >= 1) return v.toFixed(1);
  const s = v.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
  return s === '0' ? '<0.001' : s;
};
export const fmtTime = (ts?: number | null) => {
  if (!ts) return '—';
  const d = new Date(ts);
  const p = (x: number) => String(x).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};
export const fmtDateTime = (ts?: number | null) => {
  if (!ts) return '—';
  const d = new Date(ts);
  const p = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};
/** 列表用的紧凑日期时间：当年 `MM-DD HH:mm:ss`，跨年 `YYYY-MM-DD HH:mm:ss`（按本地时区） */
export const fmtDateTimeShort = (ts?: number | null) => {
  if (!ts) return '—';
  const d = new Date(ts);
  const p = (x: number) => String(x).padStart(2, '0');
  const rest = `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  return d.getFullYear() === new Date().getFullYear() ? rest : `${d.getFullYear()}-${rest}`;
};
export const fmtAgo = (ts?: number | null) => {
  if (!ts) return '—';
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return `${s} 秒前`;
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  return `${Math.floor(s / 86400)} 天前`;
};
export const fmtUptime = (ms: number) => {
  const s = Math.floor(ms / 1000), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return `${h}h ${m}m`;
};

/** 紧凑数字：1234 → 1.2K，1_240_000 → 1.24M（用于 token 用量展示） */
export const fmtCompact = (n?: number | null): string => {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '—';
  const v = Number(n);
  const abs = Math.abs(v);
  if (abs < 1000) return String(Math.round(v));
  if (abs >= 1e9) return (v / 1e9).toFixed(2).replace(/\.?0+$/, '') + 'B';
  if (abs >= 1e6) return (v / 1e6).toFixed(2).replace(/\.?0+$/, '') + 'M';
  return (v / 1e3).toFixed(1).replace(/\.?0+$/, '') + 'K';
};

/** 卡片内标题栏（ADP 风格：16px 600 + 右侧 mono 说明） */
export const CardTitle: React.FC<{ title: React.ReactNode; extra?: React.ReactNode }> = ({ title, extra }) => (
  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 16, gap: 12, flexWrap: 'wrap' }}>
    <h2 style={{ margin: 0, fontSize: 16, lineHeight: '24px', fontWeight: 600 }}>{title}</h2>
    {extra && <span style={{ fontSize: 12, color: 'rgba(0,0,0,.45)', display: 'inline-flex', alignItems: 'center', gap: 6 }}>{extra}</span>}
  </div>
);

export const Mono: React.FC<{ children: React.ReactNode; dim?: boolean; style?: React.CSSProperties }> = ({ children, dim, style }) => (
  <span style={{ fontFamily: '"JetBrains Mono", ui-monospace, Consolas, monospace', fontSize: 12, fontVariantNumeric: 'tabular-nums', color: dim ? 'rgba(0,0,0,.45)' : undefined, ...style }}>{children}</span>
);

/** 空状态：邀请动作，不写“暂无数据” */
export const EmptyHint: React.FC<{ children: React.ReactNode; action?: React.ReactNode }> = ({ children, action }) => (
  <div style={{ padding: '40px 16px', textAlign: 'center', color: 'rgba(0,0,0,.45)', fontSize: 13, lineHeight: 1.7 }}>
    <ThunderboltOutlined style={{ fontSize: 20, opacity: 0.35, display: 'block', marginBottom: 8 }} />
    {children}
    {action && <div style={{ marginTop: 12 }}>{action}</div>}
  </div>
);

export { Tag };
