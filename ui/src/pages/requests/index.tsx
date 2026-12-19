import { useCallback, useEffect, useMemo, useState } from 'react';
import { Button, Card, Descriptions, Drawer, Input, Select, Segmented } from 'antd';
import { PauseCircleOutlined, PlayCircleOutlined, ReloadOutlined, SearchOutlined } from '@ant-design/icons';
import { api, type RequestRecord } from '@/services/admin';
import { useAdminEvents } from '@/hooks/useAdminEvents';
import { EmptyHint, Mono, OutcomeTag, ProtocolTag, fmtDateTime, fmtMs, fmtNum, fmtTime } from '@/components/kit';

const PAGE = 12;
const OUTCOMES = [
  { label: '全部结果', value: 'all' },
  { label: '成功', value: 'ok' },
  { label: '重试后成功', value: 'retry_recovered' },
  { label: '失败', value: 'error' },
];
const PROTOCOLS = [
  { label: '全部协议', value: 'all' },
  { label: 'Chat', value: 'chat' },
  { label: 'Responses', value: 'responses' },
  { label: 'Messages', value: 'messages' },
];

export default function RequestsPage() {
  const [items, setItems] = useState<RequestRecord[]>([]);
  const [protocol, setProtocol] = useState('all');
  const [outcome, setOutcome] = useState('all');
  const [q, setQ] = useState('');
  const [live, setLive] = useState(true);
  const [page, setPage] = useState(1);
  const [detail, setDetail] = useState<RequestRecord | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const r = await api.requests({ protocol, outcome, q, limit: 200 });
      setItems(r.items); setPage(1);
    } catch { /* ignore */ } finally { setLoading(false); }
  }, [protocol, outcome, q]);
  useEffect(() => { load(); }, [load]);

  useAdminEvents({
    enabled: live,
    onRequest: (r) => {
      if (!live) return;
      if (protocol !== 'all' && r.protocol !== protocol) return;
      if (outcome !== 'all' && (outcome === 'error' ? r.outcome !== 'error' : r.outcome !== outcome)) return;
      if (q && !`${r.id} ${r.model} ${r.protocol} ${r.outcome}`.toLowerCase().includes(q.toLowerCase())) return;
      setItems((cur) => [r, ...cur].slice(0, 500));
    },
  });

  const filtered = useMemo(() => items.filter((r) => {
    if (outcome !== 'all' && (outcome === 'error' ? !['error', 'rate_limited', 'upstream_error', 'timeout', 'zero_output', 'incomplete'].includes(r.outcome) : r.outcome !== outcome)) return false;
    if (q && !`${r.id} ${r.model} ${r.protocol} ${r.outcome} ${r.errorType || ''}`.toLowerCase().includes(q.toLowerCase())) return false;
    return true;
  }), [items, outcome, q]);

  const pages = Math.max(1, Math.ceil(filtered.length / PAGE));
  const view = filtered.slice((page - 1) * PAGE, page * PAGE);
  const openDetail = async (r: RequestRecord) => { setDetail(r); try { setDetail(await api.request(r.id)); } catch { /* keep current */ } };

  return (
    <Card variant="borderless" styles={{ body: { padding: '20px 24px' } }}>
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center', marginBottom: 16 }}>
        <Input allowClear prefix={<SearchOutlined style={{ color: 'rgba(0,0,0,.25)' }} />} placeholder="搜索请求 ID / 模型 / 结果" value={q} onChange={(e) => setQ(e.target.value)} style={{ width: 240 }} />
        <Select value={protocol} options={PROTOCOLS} onChange={setProtocol} style={{ width: 140 }} />
        <Select value={outcome} options={OUTCOMES} onChange={setOutcome} style={{ width: 140 }} />
        <Button icon={<ReloadOutlined />} onClick={load} loading={loading}>刷新</Button>
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 8, alignItems: 'center' }}>
          <span style={{ fontSize: 12, color: live ? '#389e0d' : 'rgba(0,0,0,.45)' }}>{live ? '● 实时' : '○ 已暂停'}</span>
          <Button size="small" icon={live ? <PauseCircleOutlined /> : <PlayCircleOutlined />} onClick={() => setLive((v) => !v)}>{live ? '暂停' : '继续'}</Button>
        </div>
      </div>

      {filtered.length === 0 && !loading ? (
        <EmptyHint>还没有符合条件的请求。调整筛选条件，或去「接入」页发一条 curl 试试。</EmptyHint>
      ) : (
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
            <thead>
              <tr>{['时间', '协议', '模型', '流式', '结果', '耗时', '首字', '输入', '输出', '缓存', '重试'].map((h) => <th key={h} style={{ textAlign: 'left', fontWeight: 500, color: 'rgba(0,0,0,.45)', fontSize: 12, padding: '8px 10px', borderBottom: '1px solid rgba(5,5,5,.06)', whiteSpace: 'nowrap' }}>{h}</th>)}</tr>
            </thead>
            <tbody>
              {view.map((r) => (
                <tr key={r.id} style={{ cursor: 'pointer' }} onClick={() => openDetail(r)} onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.background = 'rgba(0,0,0,.02)'; }} onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.background = ''; }}>
                  <td style={{ padding: '11px 10px', borderBottom: '1px solid rgba(5,5,5,.06)', whiteSpace: 'nowrap' }}><Mono dim>{fmtTime(r.ts)}</Mono></td>
                  <td style={{ padding: '11px 10px', borderBottom: '1px solid rgba(5,5,5,.06)', whiteSpace: 'nowrap' }}><ProtocolTag protocol={r.protocol} /></td>
                  <td style={{ padding: '11px 10px', borderBottom: '1px solid rgba(5,5,5,.06)', whiteSpace: 'nowrap' }}><Mono>{r.model || '—'}</Mono></td>
                  <td style={{ padding: '11px 10px', borderBottom: '1px solid rgba(5,5,5,.06)', whiteSpace: 'nowrap' }}><span style={{ fontSize: 12, padding: '2px 6px', borderRadius: 4, background: 'rgba(0,0,0,.04)', color: 'rgba(0,0,0,.65)' }}>{r.stream ? '流式' : '非流式'}</span></td>
                  <td style={{ padding: '11px 10px', borderBottom: '1px solid rgba(5,5,5,.06)', whiteSpace: 'nowrap' }}><OutcomeTag outcome={r.outcome} status={r.status} /></td>
                  <td style={{ padding: '11px 10px', borderBottom: '1px solid rgba(5,5,5,.06)', whiteSpace: 'nowrap' }}><Mono>{fmtMs(r.latencyMs)}</Mono></td>
                  <td style={{ padding: '11px 10px', borderBottom: '1px solid rgba(5,5,5,.06)', whiteSpace: 'nowrap' }}><Mono>{fmtMs(r.ttftMs)}</Mono></td>
                  <td style={{ padding: '11px 10px', borderBottom: '1px solid rgba(5,5,5,.06)', whiteSpace: 'nowrap' }}><Mono>{r.inputTokens ? fmtNum(r.inputTokens) : '—'}</Mono></td>
                  <td style={{ padding: '11px 10px', borderBottom: '1px solid rgba(5,5,5,.06)', whiteSpace: 'nowrap' }}><Mono>{r.outputTokens ? fmtNum(r.outputTokens) : '—'}</Mono></td>
                  <td style={{ padding: '11px 10px', borderBottom: '1px solid rgba(5,5,5,.06)', whiteSpace: 'nowrap' }}><Mono>{r.inputTokens ? `${Math.round(((r.cachedTokens || 0) / Math.max(1, r.inputTokens)) * 100)}%` : '—'}</Mono></td>
                  <td style={{ padding: '11px 10px', borderBottom: '1px solid rgba(5,5,5,.06)', whiteSpace: 'nowrap' }}><Mono>{r.retries}</Mono></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'flex-end', paddingTop: 14, fontSize: 13 }}>
        <span style={{ marginRight: 'auto', fontSize: 12, color: 'rgba(0,0,0,.45)' }}>内存环形缓冲：保留最近 2000 条 · 不保存请求体与密钥 · 当前筛选 {filtered.length} 条</span>
        <Button size="small" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>‹</Button>
        {Array.from({ length: Math.min(7, pages) }, (_, i) => {
          const start = Math.max(1, Math.min(page - 3, pages - 6));
          const p = i + start;
          if (p > pages) return null;
          return <Button key={p} size="small" type={p === page ? 'primary' : 'text'} onClick={() => setPage(p)}>{p}</Button>;
        })}
        <Button size="small" disabled={page >= pages} onClick={() => setPage((p) => p + 1)}>›</Button>
      </div>

      <Drawer open={!!detail} onClose={() => setDetail(null)} width={600} title={detail ? <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}><ProtocolTag protocol={detail.protocol} /><Mono>{detail.id}</Mono></span> : ''}>
        {detail && (
          <>
            <Descriptions column={2} size="small" items={[
              { key: 't', label: '时间', children: fmtDateTime(detail.ts) },
              { key: 'p', label: '协议', children: <span>{detail.protocol} <Mono dim>{ProtocolPath(detail.protocol)}</Mono></span> },
              { key: 'm', label: '模型', children: <Mono>{detail.model || '—'}</Mono> },
              { key: 's', label: '流式', children: detail.stream ? '是' : '否' },
              { key: 'o', label: '结果', children: <OutcomeTag outcome={detail.outcome} status={detail.status} /> },
              { key: 'l', label: '耗时 / 首字', children: <Mono>{fmtMs(detail.latencyMs)} / {fmtMs(detail.ttftMs)}</Mono> },
              { key: 'i', label: '输入 Tokens', children: <Mono>{fmtNum(detail.inputTokens)}（缓存 {fmtNum(detail.cachedTokens)}）</Mono> },
              { key: 'u', label: '输出 Tokens', children: <Mono>{fmtNum(detail.outputTokens)}</Mono> },
              { key: 'r', label: '重试', children: <Mono>{detail.retries}</Mono> },
              { key: 'k', label: '密钥', children: <Mono>{detail.keyId ? `key#${detail.keyId}` : '—'}</Mono> },
            ]} />
            <h4 style={{ margin: '22px 0 12px', fontSize: 14, fontWeight: 600 }}>时间线</h4>
            <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
              <TimelineItem t={detail.ts} label="收到请求" />
              {detail.retries > 0 && <TimelineItem t={detail.ts} label={`上游闪断，未吐字前重试 ${detail.retries} 次`} color="#faad14" />}
              {detail.ttftMs != null && <TimelineItem t={detail.ts + detail.ttftMs} label="首字输出" />}
              <TimelineItem t={detail.endTs} label={detail.outcome === 'ok' || detail.outcome === 'retry_recovered' ? `完成（${detail.outcome === 'retry_recovered' ? '重试后成功' : '成功'}）` : `结束：${detail.outcome}`} color={detail.outcome === 'ok' ? '#1677ff' : detail.outcome === 'retry_recovered' ? '#faad14' : '#ff4d4f'} />
            </ul>
            <div style={{ marginTop: 20, fontSize: 12, color: 'rgba(0,0,0,.45)' }}>遥测只记录元数据：不保存请求体、响应体与密钥明文。</div>
          </>
        )}
      </Drawer>
    </Card>
  );
}

function ProtocolPath(p: string) { return p === 'chat' ? '/v1/chat/completions' : p === 'responses' ? '/v1/responses' : '/v1/messages'; }

const TimelineItem: React.FC<{ t: number; label: string; color?: string }> = ({ t, label, color = '#1677ff' }) => (
  <li style={{ position: 'relative', padding: '0 0 14px 20px', fontSize: 13, listStyle: 'none' }}>
    <span style={{ position: 'absolute', left: 2, top: 7, width: 7, height: 7, borderRadius: '50%', background: color }} />
    <Mono dim style={{ marginRight: 8 }}>{fmtTime(t)}</Mono>{label}
  </li>
);
