import { useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, Button, Card, Col, Input, Row, message, theme } from 'antd';
import { ReloadOutlined, SearchOutlined } from '@ant-design/icons';
import { api, type ModelsPayload } from '@/services/admin';
import { Mono, fmtAgo } from '@/components/kit';

function providerOf(id: string): string {
  const s = id.toLowerCase();
  if (s.startsWith('claude')) return 'Anthropic';
  if (s.startsWith('gpt')) return 'OpenAI';
  if (s.startsWith('deepseek')) return 'DeepSeek';
  if (s.startsWith('moonshotai')) return 'Moonshot';
  if (s.startsWith('zai-org')) return 'Z.ai';
  if (s.startsWith('minimaxai')) return 'MiniMax';
  if (s.startsWith('qwen')) return 'Qwen';
  if (s.startsWith('stepfun')) return 'StepFun';
  if (s.startsWith('xiaomi')) return 'Xiaomi';
  if (s.startsWith('google')) return 'Google';
  return id.split('/')[0] || '—';
}

export default function ModelsPage() {
  const { token } = theme.useToken();
  const [data, setData] = useState<ModelsPayload | null>(null);
  const [q, setQ] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [msg, ctx] = message.useMessage();

  const load = useCallback(async () => { try { setData(await api.models()); } catch { /* ignore */ } }, []);
  useEffect(() => { load(); }, [load]);

  const refresh = async () => {
    setRefreshing(true);
    try {
      const r = await api.refreshModels();
      if (r.ok) msg.success(`已刷新（${r.count} 个模型）`);
      else msg.warning(`Provider 目录拉取失败：${r.error || '未知错误'}，正在使用内置列表`);
      await load();
    } catch (e: any) { msg.error(e.message || '刷新失败'); } finally { setRefreshing(false); }
  };

  const list = useMemo(() => (data?.models || []).filter((m) => !q || `${m.id} ${m.name}`.toLowerCase().includes(q.toLowerCase())), [data, q]);
  const sourceLabel = data?.source === 'provider' ? 'Provider API' : '内置列表';
  const sourceColor = data?.source === 'provider' ? '#389e0d' : '#d46b08';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
      {ctx}
      {data && data.source !== 'provider' && (
        <Alert type="warning" showIcon title={`Provider 目录不可用，当前使用${data.useProviderModels ? '内置回退列表' : '内置列表（动态模型列表已关闭）'}。`} />
      )}
      <Row gutter={[24, 24]}>
        <Col xs={24} md={8}>
          <div style={{ background: token.colorBgContainer, borderRadius: 8, padding: '18px 24px' }}>
            <div style={{ fontSize: 13, color: 'rgba(0,0,0,.45)' }}>目录来源</div>
            <div style={{ marginTop: 6 }}><span style={{ fontSize: 13, padding: '3px 10px', borderRadius: 4, background: `${sourceColor}1a`, color: sourceColor, fontWeight: 500 }}>{sourceLabel}</span></div>
            <div style={{ fontSize: 12, color: 'rgba(0,0,0,.45)', marginTop: 6 }}>{data?.fetchedAt ? `${fmtAgo(data.fetchedAt)}刷新` : '尚未从 Provider 拉取'} · 每 {Math.round((data?.refreshIntervalMs || 0) / 60000)} 分钟自动刷新</div>
          </div>
        </Col>
        <Col xs={24} md={8}>
          <div style={{ background: token.colorBgContainer, borderRadius: 8, padding: '18px 24px' }}>
            <div style={{ fontSize: 13, color: 'rgba(0,0,0,.45)' }}>目录版本 catalogVersion</div>
            <div style={{ fontSize: 20, fontWeight: 600, marginTop: 6, fontFamily: 'monospace' }}>{data?.version || '—'}</div>
            <div style={{ fontSize: 12, color: 'rgba(0,0,0,.45)', marginTop: 4 }}>/provider/v1/models?view=client</div>
          </div>
        </Col>
        <Col xs={24} md={8}>
          <div style={{ background: token.colorBgContainer, borderRadius: 8, padding: '18px 24px' }}>
            <div style={{ fontSize: 13, color: 'rgba(0,0,0,.45)' }}>模型数</div>
            <div style={{ fontSize: 24, fontWeight: 600, marginTop: 6 }}>{data?.models.length ?? 0}</div>
            <div style={{ fontSize: 12, color: 'rgba(0,0,0,.45)', marginTop: 4 }}>拉取失败时回退到上次缓存或内置列表</div>
          </div>
        </Col>
      </Row>

      <Card variant="borderless" styles={{ body: { padding: '20px 24px' } }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16, gap: 12, flexWrap: 'wrap' }}>
          <h2 style={{ margin: 0, fontSize: 16, fontWeight: 600 }}>模型列表</h2>
          <div style={{ display: 'flex', gap: 8 }}>
            <Input allowClear prefix={<SearchOutlined style={{ color: 'rgba(0,0,0,.25)' }} />} placeholder="搜索模型 ID / 名称" value={q} onChange={(e) => setQ(e.target.value)} style={{ width: 220 }} />
            <Button icon={<ReloadOutlined spin={refreshing} />} onClick={refresh} loading={refreshing}>立即刷新</Button>
          </div>
        </div>
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
            <thead>
              <tr>{['模型 ID', '名称', '提供方', ''].map((h, i) => <th key={i} style={{ textAlign: i === 3 ? 'right' : 'left', fontWeight: 500, color: 'rgba(0,0,0,.45)', fontSize: 12, padding: '8px 10px', borderBottom: '1px solid rgba(5,5,5,.06)' }}>{h}</th>)}</tr>
            </thead>
            <tbody>
              {list.map((m) => (
                <tr key={m.id}>
                  <td style={{ padding: '11px 10px', borderBottom: '1px solid rgba(5,5,5,.06)' }}><Mono>{m.id}</Mono></td>
                  <td style={{ padding: '11px 10px', borderBottom: '1px solid rgba(5,5,5,.06)' }}>{m.name}</td>
                  <td style={{ padding: '11px 10px', borderBottom: '1px solid rgba(5,5,5,.06)', color: 'rgba(0,0,0,.45)' }}>{providerOf(m.id)}</td>
                  <td style={{ padding: '11px 10px', borderBottom: '1px solid rgba(5,5,5,.06)', textAlign: 'right' }}>
                    <Button type="text" size="small" onClick={() => { navigator.clipboard?.writeText(m.id).then(() => msg.success(`已复制 ${m.id}`)).catch(() => {}); }}>复制 ID</Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div style={{ marginTop: 14, fontSize: 12, color: 'rgba(0,0,0,.45)' }}>共 {data?.models.length ?? 0} 个模型 · 目录由 Provider API 匿名拉取；来源标签为「内置列表」时表示拉取失败回退。</div>
      </Card>
    </div>
  );
}
