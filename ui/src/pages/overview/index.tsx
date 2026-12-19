import { useCallback, useEffect, useMemo, useState } from 'react';
import { Button, Card, Col, Row, Tooltip } from 'antd';
import { InfoCircleOutlined, ReloadOutlined } from '@ant-design/icons';
import { Link } from '@umijs/max';
import { api, type Overview, type RequestRecord } from '@/services/admin';
import { useAdminEvents } from '@/hooks/useAdminEvents';
import { SignalRail } from '@/components/SignalRail';
import { EmptyHint, Mono, OutcomeTag, ProtocolTag, fmtAgo, fmtMs, fmtNum, fmtTime } from '@/components/kit';

const KPI: React.FC<{ title: string; hint?: React.ReactNode; total: React.ReactNode; children?: React.ReactNode; footerLabel: string; footerValue: React.ReactNode }> = ({ title, hint, total, children, footerLabel, footerValue }) => (
  <Card variant="borderless" styles={{ body: { padding: '20px 24px 8px' } }}>
    <div style={{ display: 'flex', justifyContent: 'space-between', height: 22, color: 'rgba(0,0,0,.65)', fontSize: 14 }}>
      <span>{title}</span>
      <span style={{ color: 'rgba(0,0,0,.25)' }}>{hint}</span>
    </div>
    <div style={{ height: 38, marginTop: 4, fontSize: 30, lineHeight: '38px', fontWeight: 600, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap', overflow: 'hidden' }}>{total}</div>
    <div style={{ height: 46, marginBottom: 12 }}>{children}</div>
    <div style={{ marginTop: 8, padding: '9px 0 12px', borderTop: '1px solid rgba(5,5,5,.06)', display: 'flex', justifyContent: 'space-between', fontSize: 14, color: 'rgba(0,0,0,.65)' }}>
      <span>{footerLabel}</span><b style={{ fontWeight: 400, color: 'rgba(0,0,0,.88)', fontVariantNumeric: 'tabular-nums' }}>{footerValue}</b>
    </div>
  </Card>
);

function SparkArea({ data }: { data: number[] }) {
  const pts = (data.length ? data : [0]).slice(-30);
  const max = Math.max(1, ...pts);
  const w = 200, h = 46;
  const step = w / Math.max(1, pts.length - 1);
  const line = pts.map((v, i) => `${(i * step).toFixed(1)} ${(h - 4 - (v / max) * (h - 10)).toFixed(1)}`).join(' L ');
  return (
    <svg viewBox="0 0 200 46" preserveAspectRatio="none" style={{ width: '100%', height: 46, display: 'block' }} aria-hidden="true">
      <defs><linearGradient id="spark1" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#6294FA" stopOpacity=".55" /><stop offset="1" stopColor="#fff" stopOpacity="0" /></linearGradient></defs>
      <path d={`M ${line} L 200 46 L 0 46 Z`} fill="url(#spark1)" />
      <path d={`M ${line}`} fill="none" stroke="#6294FA" strokeWidth="1.6" />
    </svg>
  );
}

export default function OverviewPage() {
  const [ov, setOv] = useState<Overview | null>(null);
  const [recent, setRecent] = useState<RequestRecord[]>([]);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    try {
      const [o, r] = await Promise.all([api.overview(), api.requests({ limit: 60 })]);
      setOv(o); setRecent(r.items);
    } catch { /* 401 由全局 onPageChange 处理 */ }
  }, []);

  useEffect(() => { load(); const t = setInterval(() => { api.overview().then(setOv).catch(() => {}); }, 5000); return () => clearInterval(t); }, [load]);
  const connected = useAdminEvents({
    onMetrics: (m) => setOv(m),
    onRequest: (r) => setRecent((cur) => [r, ...cur].slice(0, 60)),
  });

  const retryTotal = ov?.retry?.rewinds ?? 0;
  const retryRecovered = ov?.retry?.recovered ?? 0;
  const cacheHit = useMemo(() => {
    const rs = recent.slice(0, 30);
    const inTok = rs.reduce((s, r) => s + (r.inputTokens || 0), 0);
    const cached = rs.reduce((s, r) => s + (r.cachedTokens || 0), 0);
    return inTok > 0 ? Math.round((cached / inTok) * 100) : 0;
  }, [recent]);
  const rss = ov?.rssMB ?? 0;
  const errRate = ov ? (ov.errorRate1m * 100).toFixed(1) : '0.0';

  const onRefreshModels = async () => {
    setRefreshing(true);
    try { await api.refreshModels(); await load(); } finally { setRefreshing(false); }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
      <SignalRail ov={ov || undefined} port={window.location.port || '3050'} />

      <Row gutter={[24, 24]}>
        <Col xs={24} sm={12} xl={6}>
          <KPI title="请求速率" hint="近 1 分钟" total={<>{ov?.rps?.toFixed(1) ?? '0.0'}<small style={{ fontSize: 14, fontWeight: 400, color: 'rgba(0,0,0,.45)', marginLeft: 4 }}>req/s</small></>}
            footerLabel="近 1 分钟请求" footerValue={fmtNum(ov?.req1m ?? 0)}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 16, fontSize: 12, color: 'rgba(0,0,0,.65)' }}>
              <span><i style={{ color: '#52c41a', fontStyle: 'normal' }}>▲</i> 延迟中位 <b style={{ fontWeight: 400 }}>{ov?.p50Ms != null ? fmtMs(ov.p50Ms) : '—'}</b></span>
              <span style={{ color: ov && ov.errorRate1m > 0.05 ? '#cf1322' : undefined }}>错误率 <b style={{ fontWeight: 400 }}>{errRate}%</b></span>
            </div>
          </KPI>
        </Col>
        <Col xs={24} sm={12} xl={6}>
          <KPI title="在途请求" hint={`上限 ${ov?.maxInflight || '∞'}`} total={<>{ov?.inflight ?? 0}<small style={{ fontSize: 14, fontWeight: 400, color: 'rgba(0,0,0,.45)', marginLeft: 4 }}>/ {ov?.maxInflight || '∞'}</small></>}
            footerLabel={ov?.maxInflight ? '准入上限生效中' : '未启用上限（CC_MAX_INFLIGHT=0）'} footerValue={ov?.maxInflight || '∞'}>
            <div style={{ height: 6, borderRadius: 999, background: 'rgba(0,0,0,.04)', marginTop: 18, overflow: 'hidden' }}>
              <div style={{ width: `${ov?.maxInflight ? Math.min(100, (ov.inflight / ov.maxInflight) * 100) : Math.min(100, (ov?.inflight || 0) * 10)}%`, height: '100%', background: 'linear-gradient(90deg,#1677ff,#722ed1)', transition: 'width .4s ease' }} />
            </div>
          </KPI>
        </Col>
        <Col xs={24} sm={12} xl={6}>
          <KPI title={<Tooltip title="仅在尚未向下游写出任何字节时的上游闪断重试">上游重试 <InfoCircleOutlined style={{ color: 'rgba(0,0,0,.25)', fontSize: 12 }} /></Tooltip> as any} hint="仅在未吐字前" total={<>{retryTotal}<small style={{ fontSize: 14, fontWeight: 400, color: 'rgba(0,0,0,.45)', marginLeft: 4 }}>次</small></>}
            footerLabel="已恢复交付" footerValue={`${retryRecovered} / ${retryTotal}`}>
            <div style={{ height: 46, display: 'flex', alignItems: 'flex-end', gap: 3 }}>
              {(ov?.spark?.chat || []).slice(-10).map((v, i) => (
                <div key={i} style={{ flex: 1, height: `${Math.max(10, Math.min(100, v * 20 + 10))}%`, background: '#c9d9f5', borderRadius: 2 }} />
              ))}
            </div>
          </KPI>
        </Col>
        <Col xs={24} sm={12} xl={6}>
          <KPI title="缓存命中" hint="近 30 条请求" total={<>{cacheHit}<small style={{ fontSize: 14, fontWeight: 400, color: 'rgba(0,0,0,.45)', marginLeft: 4 }}>%</small></>}
            footerLabel="输出 Tokens（近 30 条）" footerValue={fmtNum(recent.slice(0, 30).reduce((s, r) => s + (r.outputTokens || 0), 0))}>
            <div style={{ height: 6, borderRadius: 999, background: 'rgba(0,0,0,.04)', marginTop: 18, overflow: 'hidden' }}>
              <div style={{ width: `${cacheHit}%`, height: '100%', background: 'linear-gradient(90deg,#1677ff,#722ed1)' }} />
            </div>
          </KPI>
        </Col>
      </Row>

      <Row gutter={[24, 24]}>
        <Col xs={24} xl={15}>
          <Card variant="borderless" styles={{ body: { padding: '20px 24px' } }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 }}>
              <h2 style={{ margin: 0, fontSize: 16, fontWeight: 600 }}>实时请求</h2>
              <span style={{ fontSize: 12, color: connected ? '#389e0d' : 'rgba(0,0,0,.45)' }}>{connected ? '● 实时' : '○ 重连中…'} · <Link to="/requests">全部 →</Link></span>
            </div>
            {recent.length === 0 ? (
              <EmptyHint action={<Link to="/connect"><Button size="small" type="primary">去「接入」页看示例</Button></Link>}>
                还没有请求经过代理。复制一段 curl，发第一条试试。
              </EmptyHint>
            ) : (
              <div style={{ overflowX: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                  <thead>
                    <tr>{['时间', '协议', '模型', '结果', '耗时', '首字', 'Tokens'].map((h) => <th key={h} style={{ textAlign: 'left', fontWeight: 500, color: 'rgba(0,0,0,.45)', fontSize: 12, padding: '8px 8px', borderBottom: '1px solid rgba(5,5,5,.06)', whiteSpace: 'nowrap' }}>{h}</th>)}</tr>
                  </thead>
                  <tbody>
                    {recent.slice(0, 7).map((r) => (
                      <tr key={r.id}>
                        <td style={{ padding: '10px 8px', borderBottom: '1px solid rgba(5,5,5,.06)' }}><Mono dim>{fmtTime(r.ts)}</Mono></td>
                        <td style={{ padding: '10px 8px', borderBottom: '1px solid rgba(5,5,5,.06)' }}><ProtocolTag protocol={r.protocol} /></td>
                        <td style={{ padding: '10px 8px', borderBottom: '1px solid rgba(5,5,5,.06)' }}><Mono>{r.model || '—'}</Mono></td>
                        <td style={{ padding: '10px 8px', borderBottom: '1px solid rgba(5,5,5,.06)' }}><OutcomeTag outcome={r.outcome} status={r.status} /></td>
                        <td style={{ padding: '10px 8px', borderBottom: '1px solid rgba(5,5,5,.06)' }}><Mono>{fmtMs(r.latencyMs)}</Mono></td>
                        <td style={{ padding: '10px 8px', borderBottom: '1px solid rgba(5,5,5,.06)' }}><Mono>{fmtMs(r.ttftMs)}</Mono></td>
                        <td style={{ padding: '10px 8px', borderBottom: '1px solid rgba(5,5,5,.06)' }}><Mono>{r.inputTokens ? `${fmtNum(r.inputTokens)}→${fmtNum(r.outputTokens)}` : '—'}</Mono></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </Col>
        <Col xs={24} xl={9}>
          <Card variant="borderless" styles={{ body: { padding: '20px 24px' } }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 }}>
              <h2 style={{ margin: 0, fontSize: 16, fontWeight: 600 }}>上游与模型目录</h2>
              <Button size="small" type="text" icon={<ReloadOutlined spin={refreshing} />} onClick={onRefreshModels} style={{ fontSize: 12, color: 'rgba(0,0,0,.45)' }}>刷新模型</Button>
            </div>
            {[
              ['上游地址', ov?.upstream?.host || '—'],
              ['Command Code 账号', ov?.account?.loggedIn ? (ov.account.userName || ov.account.keyMask || '已绑定') : '未绑定（使用请求头密钥）'],
              ['CLI 版本（自动跟随）', ov ? `v${ov.upstream.version}${ov.upstream.versionCheckedAt ? ' · ' + fmtAgo(ov.upstream.versionCheckedAt) + '更新' : ''}` : '—'],
              ['模型目录来源', ov ? `${ov.models.source === 'provider' ? 'Provider API' : '内置列表'} · ${ov.models.count} 个` : '—'],
              ['目录版本', ov?.models.version ? `${ov.models.version}${ov.models.fetchedAt ? ' · ' + fmtAgo(ov.models.fetchedAt) : ''}` : '—'],
              ['上游代理', ov?.upstream?.proxy || '直连'],
            ].map(([k, v]) => (
              <div key={k} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '10px 0', borderBottom: '1px solid rgba(5,5,5,.06)', fontSize: 13 }}>
                <span style={{ color: 'rgba(0,0,0,.45)' }}>{k}</span>
                <Mono>{v}</Mono>
              </div>
            ))}
            <div style={{ marginTop: 12, fontSize: 12, color: 'rgba(0,0,0,.45)' }}>内存 {rss} MB · 运行 {ov ? `${Math.floor(ov.uptimeMs / 3600000)}h ${Math.floor((ov.uptimeMs % 3600000) / 60000)}m` : '—'} · 已记录 {fmtNum(ov?.requests ?? 0)} 条请求</div>
          </Card>
        </Col>
      </Row>
    </div>
  );
}
