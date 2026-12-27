import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, Card, DatePicker, Descriptions, Drawer, Input, Select, message, theme } from 'antd';
import { CopyOutlined, PauseCircleOutlined, PlayCircleOutlined, ReloadOutlined, SearchOutlined } from '@ant-design/icons';
import dayjs, { type Dayjs } from 'dayjs';
import { api, type RequestRecord } from '@/services/admin';
import { useAdminEvents } from '@/hooks/useAdminEvents';
import { EmptyHint, Mono, OutcomeTag, ProtocolTag, fmtDateTime, fmtDateTimeShort, fmtMs, fmtNum, fmtTime } from '@/components/kit';
import { copyToClipboard } from '@/utils/clipboard';

const PAGE = 12;
/** 服务端单次查询上限（/admin/api/requests 的 limit 最大 500）。 */
const LIMIT = 500;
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

type TimeRange = [Dayjs | null, Dayjs | null] | null;

/** 时间范围预设：点击时动态取当前时刻（本地时区；按「天」的范围取当天 00:00:00 – 23:59:59.999）。 */
const RANGE_PRESETS: { label: string; value: () => [Dayjs, Dayjs] }[] = [
  { label: '今天', value: () => [dayjs().startOf('day'), dayjs().endOf('day')] },
  { label: '昨天', value: () => [dayjs().subtract(1, 'day').startOf('day'), dayjs().subtract(1, 'day').endOf('day')] },
  { label: '最近 1 小时', value: () => [dayjs().subtract(1, 'hour'), dayjs()] },
  { label: '最近 24 小时', value: () => [dayjs().subtract(24, 'hour'), dayjs()] },
  { label: '近 7 天', value: () => [dayjs().subtract(6, 'day').startOf('day'), dayjs().endOf('day')] },
  { label: '近 30 天', value: () => [dayjs().subtract(29, 'day').startOf('day'), dayjs().endOf('day')] },
];

/** 把选择器给出的区间整理成闭区间毫秒：保持顺序（起 > 止时交换）、精确到秒。 */
const rangeMs = (r: TimeRange): [number | undefined, number | undefined] => {
  if (!r) return [undefined, undefined];
  let a = r[0] ? Math.floor(r[0].valueOf() / 1000) * 1000 : undefined;
  let b = r[1] ? Math.floor(r[1].valueOf() / 1000) * 1000 : undefined;
  if (a !== undefined && b !== undefined && a > b) [a, b] = [b, a];
  return [a, b];
};

export default function RequestsPage() {
  const { token } = theme.useToken();
  const [msg, ctx] = message.useMessage();
  const [items, setItems] = useState<RequestRecord[]>([]);
  const [total, setTotal] = useState<number | null>(null);
  const [protocol, setProtocol] = useState('all');
  const [outcome, setOutcome] = useState('all');
  const [q, setQ] = useState('');
  const [range, setRange] = useState<TimeRange>(null);
  const [live, setLive] = useState(true);
  const [page, setPage] = useState(1);
  const [detail, setDetail] = useState<RequestRecord | null>(null);
  const [loading, setLoading] = useState(false);
  const itemsRef = useRef<RequestRecord[]>([]);
  itemsRef.current = items;
  // 进行中请求的实时耗时：每 500ms 触发一次重渲染（只有存在 pending 行时才跑定时器）
  const [, setTick] = useState(0);
  const hasPending = items.some((r) => r.outcome === 'pending') || detail?.outcome === 'pending';
  useEffect(() => {
    if (!hasPending) return;
    const t = window.setInterval(() => setTick((x) => x + 1), 500);
    return () => window.clearInterval(t);
  }, [hasPending]);

  // 选中的时间范围 → 毫秒时间戳（闭区间）；任一端为空表示该侧不限。
  const [fromMs, toMs] = rangeMs(range);
  const hasTimeFilter = fromMs !== undefined || toMs !== undefined;
  const inRange = useCallback((ts: number) => (fromMs === undefined || ts >= fromMs) && (toMs === undefined || ts <= toMs), [fromMs, toMs]);
  const dayDefaults = useMemo(() => [dayjs().startOf('day'), dayjs().endOf('day')] as [Dayjs, Dayjs], []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const r = await api.requests({ protocol, outcome, q, limit: LIMIT, from: fromMs, to: toMs });
      setItems(r.items); setTotal(r.total ?? r.items.length); setPage(1);
    } catch { /* ignore */ } finally { setLoading(false); }
  }, [protocol, outcome, q, fromMs, toMs]);
  useEffect(() => { load(); }, [load]);

  useAdminEvents({
    enabled: live,
    // SSE 连接（重）建立后重新拉取列表，补齐断线期间漏掉的 pending → 完结事件
    onOpen: () => { if (live) load(); },
    onRequest: (r) => {
      if (!live) return;
      if (!inRange(r.ts)) return;
      // 同一 ID 的 pending → 完结事件：原地替换（不重复计数、不移动位置）
      const exists = itemsRef.current.some((x) => x.id === r.id);
      if (!exists) {
        if (protocol !== 'all' && r.protocol !== protocol) return;
        if (outcome !== 'all' && (outcome === 'error' ? r.outcome !== 'error' : r.outcome !== outcome)) return;
        if (q && !`${r.id} ${r.model} ${r.protocol} ${r.outcome}`.toLowerCase().includes(q.toLowerCase())) return;
      }
      setItems((cur) => {
        const idx = cur.findIndex((x) => x.id === r.id);
        if (idx >= 0) {
          const next = cur.slice();
          next[idx] = r;
          return next;
        }
        return [r, ...cur].slice(0, LIMIT);
      });
      if (!exists) setTotal((t) => (t === null ? null : t + 1));
      // 抽屉正开着这条记录：完结时重新拉完整详情（含响应体）
      setDetail((d) => {
        if (d && d.id === r.id) {
          api.request(r.id).then(setDetail).catch(() => {});
          return r;
        }
        return d;
      });
    },
  });

  const filtered = useMemo(() => items.filter((r) => {
    if (!inRange(r.ts)) return false;
    if (outcome !== 'all' && (outcome === 'error' ? !['error', 'rate_limited', 'upstream_error', 'timeout', 'zero_output', 'incomplete'].includes(r.outcome) : r.outcome !== outcome)) return false;
    if (q && !`${r.id} ${r.model} ${r.protocol} ${r.outcome} ${r.errorType || ''}`.toLowerCase().includes(q.toLowerCase())) return false;
    return true;
  }), [items, outcome, q, inRange]);

  const pages = Math.max(1, Math.ceil(filtered.length / PAGE));
  const view = filtered.slice((page - 1) * PAGE, page * PAGE);
  const openDetail = async (r: RequestRecord) => { setDetail(r); try { setDetail(await api.request(r.id)); } catch { /* keep current */ } };
  const copyText = (text: string, label: string) => {
    copyToClipboard(text).then((ok) => { if (ok) msg.success(label); else msg.error('复制失败：浏览器禁止访问剪贴板，请手动选中复制'); });
  };
  const copyRequestAndResponse = () => {
    if (!detail) return;
    const hasRequest = !!detail.requestBody;
    const hasResponse = !!detail.responseBody;
    if (!hasRequest && !hasResponse) return;
    const scope = hasRequest && hasResponse
      ? '请求体和响应体'
      : hasRequest
        ? '请求体（响应体暂未记录）'
        : '响应体（请求体暂未记录）';
    const truncatedNote = detail.requestBodyTruncated || detail.responseBodyTruncated ? '（截断正文按已保存部分复制）' : '';
    copyText(formatBodiesForCopy(detail.requestBody, detail.responseBody), `已复制${scope}${truncatedNote}`);
  };

  return (
    <Card variant="borderless" styles={{ body: { padding: '20px 24px' } }}>
      {ctx}
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center', marginBottom: 16 }}>
        <Input allowClear prefix={<SearchOutlined style={{ color: 'rgba(0,0,0,.25)' }} />} placeholder="搜索请求 ID / 模型 / 结果" value={q} onChange={(e) => setQ(e.target.value)} style={{ width: 240 }} />
        <Select value={protocol} options={PROTOCOLS} onChange={setProtocol} style={{ width: 140 }} />
        <Select value={outcome} options={OUTCOMES} onChange={setOutcome} style={{ width: 140 }} />
        <span data-testid="requests-time-range" style={{ display: 'inline-flex', maxWidth: '100%' }}>
          <DatePicker.RangePicker
            aria-label="按时间范围筛选请求"
            value={range}
            onChange={(v) => setRange(v as TimeRange)}
            showTime={{ format: 'HH:mm:ss', defaultOpenValue: dayDefaults }}
            format="YYYY-MM-DD HH:mm:ss"
            placeholder={['开始时间', '结束时间']}
            presets={RANGE_PRESETS}
            allowEmpty={[true, true]}
            needConfirm={false}
            style={{ width: 372, maxWidth: '100%' }}
          />
        </span>
        {hasTimeFilter && (
          <Button type="text" onClick={() => setRange(null)} style={{ paddingInline: 6 }}>清除时间</Button>
        )}
        <Button icon={<ReloadOutlined />} onClick={load} loading={loading}>刷新</Button>
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 8, alignItems: 'center' }}>
          <span style={{ fontSize: 12, color: live ? '#389e0d' : 'rgba(0,0,0,.45)' }}>{live ? '● 实时' : '○ 已暂停'}</span>
          <Button size="small" icon={live ? <PauseCircleOutlined /> : <PlayCircleOutlined />} onClick={() => setLive((v) => !v)}>{live ? '暂停' : '继续'}</Button>
        </div>
      </div>

      {filtered.length === 0 && !loading ? (
        <EmptyHint action={hasTimeFilter ? <Button size="small" onClick={() => setRange(null)}>清除时间筛选</Button> : undefined}>
          {hasTimeFilter
            ? `所选时间范围内（${rangeLabel(fromMs, toMs)}）没有符合条件的请求。`
            : '还没有符合条件的请求。调整筛选条件，或去「接入」页发一条 curl 试试。'}
        </EmptyHint>
      ) : (
        <div style={{ overflowX: 'auto' }}>
          <table data-testid="requests-table" style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
            <thead>
              <tr>{['时间', '协议', '模型', '流式', '结果', '耗时', '首字', '输入', '输出', '缓存', '重试'].map((h) => <th key={h} style={{ textAlign: 'left', fontWeight: 500, color: 'rgba(0,0,0,.45)', fontSize: 12, padding: '8px 10px', borderBottom: '1px solid rgba(5,5,5,.06)', whiteSpace: 'nowrap' }}>{h}</th>)}</tr>
            </thead>
            <tbody>
              {view.map((r) => (
                <tr key={r.id} style={{ cursor: 'pointer' }} onClick={() => openDetail(r)} onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.background = 'rgba(0,0,0,.02)'; }} onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.background = ''; }}>
                  <td style={{ padding: '11px 10px', borderBottom: '1px solid rgba(5,5,5,.06)', whiteSpace: 'nowrap' }} title={fmtDateTime(r.ts)}><Mono dim>{fmtDateTimeShort(r.ts)}</Mono></td>
                  <td style={{ padding: '11px 10px', borderBottom: '1px solid rgba(5,5,5,.06)', whiteSpace: 'nowrap' }}><ProtocolTag protocol={r.protocol} /></td>
                  <td style={{ padding: '11px 10px', borderBottom: '1px solid rgba(5,5,5,.06)', whiteSpace: 'nowrap' }}><Mono>{r.model || '—'}</Mono></td>
                  <td style={{ padding: '11px 10px', borderBottom: '1px solid rgba(5,5,5,.06)', whiteSpace: 'nowrap' }}><span style={{ fontSize: 12, padding: '2px 6px', borderRadius: 4, background: 'rgba(0,0,0,.04)', color: 'rgba(0,0,0,.65)' }}>{r.stream ? '流式' : '非流式'}</span></td>
                  <td style={{ padding: '11px 10px', borderBottom: '1px solid rgba(5,5,5,.06)', whiteSpace: 'nowrap' }}><OutcomeTag outcome={r.outcome} status={r.status} /></td>
                  <td style={{ padding: '11px 10px', borderBottom: '1px solid rgba(5,5,5,.06)', whiteSpace: 'nowrap' }}><Mono>{r.outcome === 'pending' ? fmtMs(Math.max(0, Date.now() - r.ts)) : fmtMs(r.latencyMs)}</Mono></td>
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
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'flex-end', paddingTop: 14, fontSize: 13, flexWrap: 'wrap' }}>
        <span style={{ marginRight: 'auto', fontSize: 12, color: token.colorTextTertiary }}>
          SQLite 持久化（requests.db）· 保存请求体、响应体与密钥明文 · 条数 / 容量上限在「设置 → 请求记录」中配置
          {hasTimeFilter ? ` · 时间 ${rangeLabel(fromMs, toMs)}` : ''}
          {' · '}当前筛选 {total ?? filtered.length} 条{total !== null && total > filtered.length ? `（已载入最新 ${fmtNum(filtered.length)} 条，缩小时间范围或加筛选条件）` : ''}
        </span>
        <Button size="small" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>‹</Button>
        {Array.from({ length: Math.min(7, pages) }, (_, i) => {
          const start = Math.max(1, Math.min(page - 3, pages - 6));
          const p = i + start;
          if (p > pages) return null;
          return <Button key={p} size="small" type={p === page ? 'primary' : 'text'} onClick={() => setPage(p)}>{p}</Button>;
        })}
        <Button size="small" disabled={page >= pages} onClick={() => setPage((p) => p + 1)}>›</Button>
      </div>

      <Drawer
        open={!!detail}
        onClose={() => setDetail(null)}
        width={Math.min(680, typeof window !== 'undefined' ? window.innerWidth - 24 : 680)}
        title={detail ? <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}><ProtocolTag protocol={detail.protocol} /><Mono>{detail.id}</Mono></span> : ''}
        extra={detail ? (
          <Button
            type="primary"
            size="small"
            icon={<CopyOutlined />}
            disabled={!detail.requestBody && !detail.responseBody}
            onClick={copyRequestAndResponse}
            title="一键复制已保存的请求体和响应体原文"
            data-testid="copy-request-response"
          >
            复制请求与响应
          </Button>
        ) : undefined}
      >
        {detail && (
          <>
            <Descriptions column={2} size="small" items={[
              { key: 't', label: '时间', children: fmtDateTime(detail.ts) },
              { key: 'p', label: '协议', children: <span>{detail.protocol} <Mono dim>{ProtocolPath(detail.protocol)}</Mono></span> },
              { key: 'm', label: '模型', children: <Mono>{detail.model || '—'}</Mono> },
              { key: 's', label: '流式', children: detail.stream ? '是' : '否' },
              { key: 'o', label: '结果', children: <OutcomeTag outcome={detail.outcome} status={detail.status} /> },
              { key: 'l', label: '耗时 / 首字', children: <Mono>{detail.outcome === 'pending' ? fmtMs(Math.max(0, Date.now() - detail.ts)) + ' …' : fmtMs(detail.latencyMs)} / {fmtMs(detail.ttftMs)}</Mono> },
              { key: 'i', label: '输入 Tokens', children: <Mono>{fmtNum(detail.inputTokens)}（缓存 {fmtNum(detail.cachedTokens)}）</Mono> },
              { key: 'u', label: '输出 Tokens', children: <Mono>{fmtNum(detail.outputTokens)}</Mono> },
              { key: 'r', label: '重试', children: <Mono>{detail.retries}</Mono> },
              { key: 'k', label: '密钥', children: <Mono>{detail.keyId ? `key#${detail.keyId}` : '—'}</Mono> },
              {
                key: 'pk', label: '密钥明文', span: 2,
                children: detail.apiKey || detail.upstreamKey ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {detail.apiKey && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <Mono style={{ wordBreak: 'break-all' }}>{detail.apiKey}</Mono>
                        <Button size="small" type="text" icon={<CopyOutlined />} onClick={() => copyText(detail.apiKey!, '已复制密钥明文')}>复制</Button>
                        {detail.upstreamKey && <span style={{ fontSize: 12, color: token.colorTextTertiary }}>请求携带（{detail.apiKey.startsWith('sk-ccp-') ? '访问密钥' : 'Command Code 密钥'}）</span>}
                      </div>
                    )}
                    {detail.upstreamKey && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <Mono style={{ wordBreak: 'break-all' }}>{detail.upstreamKey}</Mono>
                        <Button size="small" type="text" icon={<CopyOutlined />} onClick={() => copyText(detail.upstreamKey!, '已复制账号密钥')}>复制</Button>
                        <span style={{ fontSize: 12, color: token.colorTextTertiary }}>上游实际使用的账号密钥</span>
                      </div>
                    )}
                  </div>
                ) : '—',
              },
            ]} />
            <h4 style={{ margin: '22px 0 12px', fontSize: 14, fontWeight: 600 }}>时间线</h4>
            <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
              <TimelineItem t={detail.ts} label="收到请求" />
              {detail.retries > 0 && <TimelineItem t={detail.ts} label={`上游闪断，未吐字前重试 ${detail.retries} 次`} color="#faad14" />}
              {detail.ttftMs != null && <TimelineItem t={detail.ts + detail.ttftMs} label="首字输出" />}
              {detail.outcome === 'pending'
                ? <TimelineItem t={detail.endTs} label="进行中…" color="#1677ff" />
                : <TimelineItem t={detail.endTs} label={detail.outcome === 'ok' || detail.outcome === 'retry_recovered' ? `完成（${detail.outcome === 'retry_recovered' ? '重试后成功' : '成功'}）` : `结束：${detail.outcome}`} color={detail.outcome === 'ok' ? '#1677ff' : detail.outcome === 'retry_recovered' ? '#faad14' : '#ff4d4f'} />}
            </ul>
            <BodyBlock
              title="请求体"
              body={detail.requestBody}
              bytes={detail.bytesIn}
              truncated={!!detail.requestBodyTruncated}
              onCopy={(text) => copyText(text, '已复制请求体')}
            />
            <BodyBlock
              title="响应体"
              body={detail.responseBody}
              bytes={detail.bytesOut}
              truncated={!!detail.responseBodyTruncated}
              onCopy={(text) => copyText(text, '已复制响应体')}
            />
            <div style={{ marginTop: 20, fontSize: 12, color: token.colorTextTertiary }}>请求记录持久化到本机 SQLite 数据库 requests.db（CCP_ROOT 下，重启后保留），每条含请求体、响应体（各自最多 64 KB，可在「设置 → 请求记录」调整）与密钥明文；数据库含明文密钥，请勿公开。保留条数 / 容量上限超出时从最旧记录开始淘汰。</div>
          </>
        )}
      </Drawer>
    </Card>
  );
}

function ProtocolPath(p: string) { return p === 'chat' ? '/v1/chat/completions' : p === 'responses' ? '/v1/responses' : '/v1/messages'; }

/** 把请求体和响应体原文合并为一段带分区的纯文本，兼容 JSON 与流式 SSE 正文。 */
function formatBodiesForCopy(requestBody?: string, responseBody?: string): string {
  return [
    '===== 请求体 =====',
    requestBody || '（未记录）',
    '',
    '===== 响应体 =====',
    responseBody || '（未记录）',
  ].join('\n');
}

/** 当前时间范围的文字描述（闭区间；只选了单边时写「≥ / ≤」）。 */
function rangeLabel(from?: number, to?: number): string {
  if (from !== undefined && to !== undefined) return `${fmtDateTime(from)} ~ ${fmtDateTime(to)}`;
  if (from !== undefined) return `≥ ${fmtDateTime(from)}`;
  if (to !== undefined) return `≤ ${fmtDateTime(to)}`;
  return '全部时间';
}

/** 正文块：JSON 尝试格式化，超长截断并提示；支持一键复制。 */
const BodyBlock: React.FC<{ title: string; body?: string; bytes: number; truncated: boolean; onCopy: (text: string) => void }> = ({ title, body, bytes, truncated, onCopy }) => {
  const { token } = theme.useToken();
  const text = body || '';
  const pretty = useMemo(() => {
    if (!text) return '';
    const trimmed = text.trim();
    if (!(trimmed.startsWith('{') || trimmed.startsWith('['))) return text;
    try { return JSON.stringify(JSON.parse(trimmed), null, 2); } catch { return text; }
  }, [text]);
  return (
    <div style={{ marginTop: 20 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
        <h4 style={{ margin: 0, fontSize: 14, fontWeight: 600 }}>{title}</h4>
        <span style={{ fontSize: 12, color: token.colorTextTertiary }}>
          {bytes > 0 ? `${fmtNum(bytes)} 字节` : ''}{truncated ? ' · 已截断，仅保留前 64 KB' : ''}{!text ? ' · 未记录' : ''}
        </span>
        {text && (
          <Button size="small" style={{ marginLeft: 'auto' }} icon={<CopyOutlined />} onClick={() => onCopy(text)}>复制</Button>
        )}
      </div>
      {text ? (
        <pre style={{
          margin: 0, padding: '12px 14px', borderRadius: 8, background: token.colorFillQuaternary,
          border: '1px solid ' + token.colorBorderSecondary, fontSize: 12, lineHeight: '19px',
          fontFamily: '"JetBrains Mono", ui-monospace, Consolas, monospace',
          whiteSpace: 'pre-wrap', wordBreak: 'break-all', maxHeight: 360, overflow: 'auto', color: token.colorText,
        }}>{pretty}</pre>
      ) : (
        <div style={{ fontSize: 12, color: token.colorTextTertiary, padding: '8px 0' }}>无正文（空请求 / 空响应，或该记录的正文在内存中已因正文总量超出预算被释放；磁盘上的完整记录仍在）。</div>
      )}
    </div>
  );
};

const TimelineItem: React.FC<{ t: number; label: string; color?: string }> = ({ t, label, color = '#1677ff' }) => (
  <li style={{ position: 'relative', padding: '0 0 14px 20px', fontSize: 13, listStyle: 'none' }}>
    <span style={{ position: 'absolute', left: 2, top: 7, width: 7, height: 7, borderRadius: '50%', background: color }} />
    <Mono dim style={{ marginRight: 8 }}>{fmtTime(t)}</Mono>{label}
  </li>
);
