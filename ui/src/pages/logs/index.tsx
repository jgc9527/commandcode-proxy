import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Card, Input, Segmented, Switch, message } from 'antd';
import { SearchOutlined } from '@ant-design/icons';
import { api, type LogEntry } from '@/services/admin';
import { useAdminEvents } from '@/hooks/useAdminEvents';
import { theme } from 'antd';

const LEVELS = [
  { label: '全部', value: 'all' },
  { label: '错误', value: 'error' },
  { label: '警告', value: 'warn' },
  { label: '信息', value: 'info' },
];
const LV: Record<string, number> = { error: 40, warn: 30, info: 20, debug: 10 };

export default function LogsPage() {
  const { token } = theme.useToken();
  const [items, setItems] = useState<LogEntry[]>([]);
  const [level, setLevel] = useState('all');
  const [q, setQ] = useState('');
  const [follow, setFollow] = useState(true);
  const [paused, setPaused] = useState(false);
  const [cap, setCap] = useState(1000);
  const [msg, ctx] = message.useMessage();
  const pausedRef = useRef(paused); pausedRef.current = paused;
  const levelRef = useRef(level); levelRef.current = level;

  const load = useCallback(async () => {
    try { const r = await api.logs({ level, limit: 500 }); setItems([...r.items].reverse()); setCap(r.cap); } catch { /* ignore */ }
  }, [level]);
  useEffect(() => { load(); }, [load]);

  useAdminEvents({
    enabled: follow,
    onLog: (l) => {
      if (pausedRef.current) return;
      const min = levelRef.current === 'all' ? 0 : LV[levelRef.current] || 0;
      if (min && (LV[l.level] || 0) < min) return;
      setItems((cur) => [...cur, l].slice(-cap));
    },
  });

  const visible = items.filter((l) => !q || `${l.msg} ${JSON.stringify(l.data ?? '')}`.toLowerCase().includes(q.toLowerCase()));
  const lvColor = (lv: string) => lv === 'error' ? '#cf1322' : lv === 'warn' ? '#d48806' : lv === 'info' ? '#1677ff' : token.colorTextTertiary;
  const dark = token.colorBgContainer === '#141414';

  return (
    <Card variant="borderless" styles={{ body: { padding: '20px 24px' } }}>
      {ctx}
      <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap', marginBottom: 14 }}>
        <Segmented options={LEVELS} value={level} onChange={(v) => setLevel(String(v))} />
        <Input allowClear prefix={<SearchOutlined style={{ color: 'rgba(0,0,0,.25)' }} />} placeholder="搜索日志" value={q} onChange={(e) => setQ(e.target.value)} style={{ width: 220 }} />
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 13, color: 'rgba(0,0,0,.65)' }}>
          <Switch size="small" checked={follow} onChange={setFollow} />实时跟随
        </span>
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
          <Button onClick={() => setPaused((p) => !p)}>{paused ? '继续' : '暂停'}</Button>
          <Button onClick={() => setItems([])}>清空</Button>
          <Button onClick={() => { window.location.href = api.logsDownloadUrl(level); }}>下载 .txt</Button>
        </div>
      </div>
      <div style={{ background: dark ? 'rgba(255,255,255,.06)' : '#f6f8fa', border: `1px solid ${token.colorSplit}`, borderRadius: 8, padding: '10px 16px', fontFamily: '"JetBrains Mono", ui-monospace, Consolas, monospace', fontSize: 12, lineHeight: '20px', overflowX: 'auto', maxHeight: '62vh', overflowY: 'auto' }}>
        {visible.length === 0 ? (
          <div style={{ color: token.colorTextTertiary, padding: '24px 0', textAlign: 'center' }}>还没有匹配的日志。当前级别：{level === 'all' ? '全部' : level}。</div>
        ) : visible.map((l) => (
          <div key={l.seq} style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all', color: token.colorText }}>
            <span style={{ color: token.colorTextTertiary }}>[{l.ts.replace('T', ' ').replace('Z', '')}]</span>{' '}
            <span style={{ color: lvColor(l.level) }}>[{l.level}]</span>{' '}
            <span>{l.msg}</span>
            {l.data !== undefined && <span style={{ color: token.colorTextTertiary }}> {JSON.stringify(l.data)}</span>}
          </div>
        ))}
      </div>
      <div style={{ marginTop: 12, fontSize: 12, color: 'rgba(0,0,0,.45)' }}>显示 {visible.length} / {items.length} 行 · 内存环形缓冲（{cap} 行），重启清空；同时输出到控制台与 logFile（若配置）。不记录 API Key 与请求体。</div>
    </Card>
  );
}
