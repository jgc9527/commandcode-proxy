import { useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, Button, Card, Col, Drawer, Input, Row, Segmented, Select, Switch, Tag, Tooltip, message, theme } from 'antd';
import { DeleteOutlined, PlusOutlined, ReloadOutlined, SearchOutlined, SettingOutlined } from '@ant-design/icons';
import { api, type AnnotatedModel, type ModelsPayload } from '@/services/admin';
import { Mono, fmtAgo } from '@/components/kit';
import { copyToClipboard } from '@/utils/clipboard';

const TIER_COLORS: Record<string, string> = { go: 'green', goat: 'blue', pro: 'purple', provider: 'orange', max: 'red' };
const OVERRIDE_OPTIONS = [
  { value: 'go', label: 'Go' }, { value: 'goat', label: 'GOAT' }, { value: 'pro', label: 'Pro' },
  { value: 'provider', label: 'Provider' }, { value: 'max', label: 'Max' }, { value: 'hidden', label: '隐藏（不可用）' },
];
const PLAN_OVERRIDE_OPTIONS = [
  { value: '', label: '自动（按订阅识别）' },
  { value: 'go', label: 'Go' }, { value: 'goat', label: 'GOAT' }, { value: 'pro', label: 'Pro' },
  { value: 'provider', label: 'Provider' }, { value: 'max', label: 'Max' },
];

function providerOf(id: string): string {
  const s = id.toLowerCase();
  if (s.startsWith('claude')) return 'Anthropic';
  if (s.startsWith('gpt')) return 'OpenAI';
  if (s.startsWith('deepseek')) return 'DeepSeek';
  if (s.startsWith('moonshotai')) return 'Moonshot';
  if (s.startsWith('zai-org') || s.startsWith('z-ai')) return 'Z.ai';
  if (s.startsWith('minimaxai') || s.startsWith('minimax')) return 'MiniMax';
  if (s.startsWith('qwen')) return 'Qwen';
  if (s.startsWith('stepfun')) return 'StepFun';
  if (s.startsWith('xiaomi')) return 'Xiaomi';
  if (s.startsWith('google')) return 'Google';
  return id.split('/')[0] || '—';
}

function planSourceLabel(source?: string): string {
  switch (source) {
    case 'subscription': return '订阅自动识别';
    case 'credits': return '额度接口回退';
    case 'override': return '手动指定';
    default: return '未识别（全部模型按可用处理）';
  }
}

export default function ModelsPage() {
  const { token } = theme.useToken();
  const [data, setData] = useState<ModelsPayload | null>(null);
  const [q, setQ] = useState('');
  const [view, setView] = useState<'all' | 'available'>('all');
  const [refreshing, setRefreshing] = useState(false);
  const [msg, ctx] = message.useMessage();

  // 模型列表配置（Drawer）
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [cfgLoading, setCfgLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [planFilter, setPlanFilter] = useState(false);
  const [planOverride, setPlanOverride] = useState('');
  const [overrides, setOverrides] = useState<Record<string, string>>({});
  const [newModel, setNewModel] = useState<string | undefined>(undefined);
  const [newTier, setNewTier] = useState<string>('pro');

  const load = useCallback(async () => { try { setData(await api.models()); } catch { /* ignore */ } }, []);
  useEffect(() => { load(); }, [load]);

  const loadConfig = useCallback(async () => {
    setCfgLoading(true);
    try {
      const snap = await api.config();
      const v = snap.values || {};
      setPlanFilter(!!v.modelPlanFilter);
      setPlanOverride(typeof v.modelPlanOverride === 'string' ? v.modelPlanOverride : '');
      const ov = v.modelPlanOverrides;
      setOverrides(ov && typeof ov === 'object' && !Array.isArray(ov) ? { ...(ov as Record<string, string>) } : {});
    } catch (e: any) { msg.error(e?.message || '读取配置失败'); } finally { setCfgLoading(false); }
  }, [msg]);

  const refresh = async () => {
    setRefreshing(true);
    try {
      const r = await api.refreshModels();
      if (r.ok) msg.success('已刷新（' + r.count + ' 个模型）');
      else msg.warning('Provider 目录拉取失败：' + (r.error || '未知错误') + '，正在使用内置列表');
      await load();
    } catch (e: any) { msg.error(e.message || '刷新失败'); } finally { setRefreshing(false); }
  };

  const openDrawer = () => { setDrawerOpen(true); loadConfig(); };

  const saveConfig = async () => {
    setSaving(true);
    try {
      const r = await api.saveConfig({ modelPlanFilter: planFilter, modelPlanOverride: planOverride, modelPlanOverrides: overrides });
      if (r.rejected && Object.keys(r.rejected).length) {
        msg.warning('部分配置未保存：' + Object.entries(r.rejected).map(([k, v]) => k + '（' + v + '）').join('、'));
      }
      if (r.ok) msg.success('模型列表配置已保存并生效');
      setDrawerOpen(false);
      await load();
    } catch (e: any) { msg.error(e.message || '保存失败'); } finally { setSaving(false); }
  };

  const plan = data?.plan;
  const models = data?.models || [];
  const counts = data?.counts || { total: models.length, available: models.filter((m) => m.available !== false).length, unknown: 0 };
  const planKnown = !!plan?.tier && typeof plan.tierWeight === 'number' && plan.tierWeight >= 0;
  const planName = plan?.name || '';

  const list = useMemo(() => models.filter((m) => {
    if (view === 'available' && m.available === false) return false;
    if (!q) return true;
    const s = q.toLowerCase();
    return m.id.toLowerCase().includes(s) || (m.name || '').toLowerCase().includes(s) || (m.tierLabel || '').toLowerCase().includes(s);
  }), [models, q, view]);

  const sourceLabel = data?.source === 'provider' ? 'Provider API' : '内置列表';
  const sourceColor = data?.source === 'provider' ? '#389e0d' : '#d46b08';
  const overrideCount = Object.keys(overrides).length;
  const addOverride = () => {
    if (!newModel || !newTier) return;
    setOverrides((o) => ({ ...o, [newModel]: newTier }));
    setNewModel(undefined);
  };
  const selectableModels = models.filter((m) => !(m.id in overrides)).map((m) => ({ value: m.id, label: m.id }));

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
      {ctx}
      {data && data.source !== 'provider' && (
        <Alert
          type="warning" showIcon
          title={'Provider 目录不可用，当前使用' + (data.useProviderModels ? '内置回退列表' : '内置列表（动态模型列表已关闭）') + '。'}
          description={data.useProviderModels && data.error ? '原因：' + data.error + '。检查网络/上游代理后点「立即刷新」重试。' : undefined}
        />
      )}
      <Row gutter={[24, 24]}>
        <Col xs={24} md={6}>
          <div style={{ background: token.colorBgContainer, borderRadius: 8, padding: '18px 24px', height: '100%' }}>
            <div style={{ fontSize: 13, color: token.colorTextTertiary }}>目录来源</div>
            <div style={{ marginTop: 6 }}><span style={{ fontSize: 13, padding: '3px 10px', borderRadius: 4, background: sourceColor + '1a', color: sourceColor, fontWeight: 500 }}>{sourceLabel}</span></div>
            <div style={{ fontSize: 12, color: token.colorTextTertiary, marginTop: 6 }}>
              {data?.fetchedAt ? fmtAgo(data.fetchedAt) + '刷新' : '尚未从 Provider 拉取'} · {(data?.refreshIntervalMs || 0) <= 0 ? '每次打开时自动拉取' : '每 ' + Math.round((data?.refreshIntervalMs || 0) / 60000) + ' 分钟自动刷新'}
            </div>
          </div>
        </Col>
        <Col xs={24} md={6}>
          <div style={{ background: token.colorBgContainer, borderRadius: 8, padding: '18px 24px', height: '100%' }}>
            <div style={{ fontSize: 13, color: token.colorTextTertiary }}>目录版本 catalogVersion</div>
            <div style={{ fontSize: 20, fontWeight: 600, marginTop: 6, fontFamily: 'monospace' }}>{data?.version || '—'}</div>
            <div style={{ fontSize: 12, color: token.colorTextTertiary, marginTop: 4 }}>/provider/v1/models?view=client</div>
          </div>
        </Col>
        <Col xs={24} md={6}>
          <div style={{ background: token.colorBgContainer, borderRadius: 8, padding: '18px 24px', height: '100%' }}>
            <div style={{ fontSize: 13, color: token.colorTextTertiary }}>当前套餐</div>
            <div style={{ marginTop: 6, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 24, fontWeight: 600, lineHeight: '28px' }}>{planName || '—'}</span>
              {plan?.tier && <Tag color={TIER_COLORS[plan.tier] || 'default'} style={{ marginInlineEnd: 0 }}>{plan.tier === 'goat' ? 'GOAT' : plan.tier === 'pro' ? 'Pro' : plan.tier === 'provider' ? 'Provider' : plan.tier === 'max' ? 'Max' : 'Go'}</Tag>}
              {plan?.onDemand && <Tag color="gold" style={{ marginInlineEnd: 0 }}>按需余额生效</Tag>}
            </div>
            <div style={{ fontSize: 12, color: token.colorTextTertiary, marginTop: 6 }}>{planSourceLabel(plan?.source)}{plan?.monthlyCredits != null ? ' · 月额度 $' + plan.monthlyCredits : ''}</div>
          </div>
        </Col>
        <Col xs={24} md={6}>
          <div style={{ background: token.colorBgContainer, borderRadius: 8, padding: '18px 24px', height: '100%' }}>
            <div style={{ fontSize: 13, color: token.colorTextTertiary }}>模型数 · 当前套餐可用</div>
            <div style={{ fontSize: 24, fontWeight: 600, marginTop: 6 }}>{counts.available}<span style={{ fontSize: 14, fontWeight: 400, color: token.colorTextTertiary }}> / {counts.total}</span></div>
            <div style={{ fontSize: 12, color: token.colorTextTertiary, marginTop: 4 }}>{planKnown ? '按套餐权重判定；未知套餐模型一律可用' : '未识别到套餐，全部按可用处理'} · /v1/models 过滤：{data?.usePlanFilter ? '已开启' : '未开启'}</div>
          </div>
        </Col>
      </Row>

      <Card variant="borderless" styles={{ body: { padding: '20px 24px' } }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16, gap: 12, flexWrap: 'wrap' }}>
          <h2 style={{ margin: 0, fontSize: 16, fontWeight: 600 }}>模型列表</h2>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <Segmented
              value={view}
              onChange={(v) => setView(v as 'all' | 'available')}
              options={[{ label: '全部 (' + counts.total + ')', value: 'all' }, { label: '当前套餐可用 (' + counts.available + ')', value: 'available' }]}
            />
            <Input allowClear prefix={<SearchOutlined style={{ color: token.colorTextQuaternary }} />} placeholder="搜索模型 ID / 名称 / 套餐" value={q} onChange={(e) => setQ(e.target.value)} style={{ width: 220 }} />
            <Button icon={<ReloadOutlined spin={refreshing} />} onClick={refresh} loading={refreshing}>立即刷新</Button>
            <Button icon={<SettingOutlined />} onClick={openDrawer}>模型列表配置{overrideCount > 0 ? ' (' + overrideCount + ')' : ''}</Button>
          </div>
        </div>
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
            <thead>
              <tr>{['模型 ID', '名称', '提供方', '最低套餐', '状态', ''].map((h, i) => <th key={i} style={{ textAlign: i === 5 ? 'right' : 'left', fontWeight: 500, color: token.colorTextTertiary, fontSize: 12, padding: '8px 10px', borderBottom: '1px solid ' + token.colorBorderSecondary, whiteSpace: 'nowrap' }}>{h}</th>)}</tr>
            </thead>
            <tbody>
              {list.map((m: AnnotatedModel) => {
                const unavailable = m.available === false;
                return (
                  <tr key={m.id} style={{ opacity: unavailable ? 0.55 : 1 }}>
                    <td style={{ padding: '11px 10px', borderBottom: '1px solid ' + token.colorBorderSecondary }}><Mono>{m.id}</Mono></td>
                    <td style={{ padding: '11px 10px', borderBottom: '1px solid ' + token.colorBorderSecondary }}>{m.name}</td>
                    <td style={{ padding: '11px 10px', borderBottom: '1px solid ' + token.colorBorderSecondary, color: token.colorTextTertiary }}>{providerOf(m.id)}</td>
                    <td style={{ padding: '11px 10px', borderBottom: '1px solid ' + token.colorBorderSecondary }}>
                      {m.tier && m.tierKnown ? <Tag color={TIER_COLORS[m.tier] || 'default'} style={{ marginInlineEnd: 0 }}>{m.tierLabel || m.tier}</Tag> : <span style={{ color: token.colorTextQuaternary }}>—</span>}
                    </td>
                    <td style={{ padding: '11px 10px', borderBottom: '1px solid ' + token.colorBorderSecondary }}>
                      <span style={{ display: 'inline-flex', gap: 6, flexWrap: 'wrap' }}>
                        {unavailable
                          ? <span style={{ color: '#cf1322' }}>套餐外</span>
                          : <span style={{ color: '#389e0d' }}>可用</span>}
                        {m.free && <Tag color="green" style={{ marginInlineEnd: 0 }}>免费</Tag>}
                        {!m.tierKnown && m.available !== false && <span style={{ color: token.colorTextQuaternary }}>未收录</span>}
                      </span>
                    </td>
                    <td style={{ padding: '11px 10px', borderBottom: '1px solid ' + token.colorBorderSecondary, textAlign: 'right' }}>
                      <Button type="text" size="small" onClick={() => { copyToClipboard(m.id).then((ok) => { if (ok) msg.success('已复制 ' + m.id); else msg.error('复制失败：浏览器禁止访问剪贴板，请手动选中复制'); }); }}>复制 ID</Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div style={{ marginTop: 14, fontSize: 12, color: token.colorTextTertiary }}>
          共 {counts.total} 个模型，当前套餐可用 {counts.available} 个{counts.unknown > 0 ? '，' + counts.unknown + ' 个未收录（按全部套餐可用处理）' : ''} · 最低套餐为静态快照（可在「模型列表配置」中覆盖），服务端仍是最终裁决者。
        </div>
      </Card>

      <Drawer
        title="模型列表配置" width={520} open={drawerOpen} onClose={() => setDrawerOpen(false)} destroyOnHidden
        extra={<span style={{ display: 'inline-flex', gap: 8 }}><Button onClick={() => setDrawerOpen(false)}>取消</Button><Button type="primary" loading={saving} disabled={cfgLoading} onClick={saveConfig}>保存并生效</Button></span>}
      >
        {cfgLoading ? (
          <div style={{ color: token.colorTextTertiary, fontSize: 13 }}>正在读取配置…</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
            <div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                <div style={{ fontSize: 14, fontWeight: 500 }}>按套餐过滤 <Mono dim>modelPlanFilter</Mono></div>
                <Switch checked={planFilter} onChange={setPlanFilter} />
              </div>
              <div style={{ fontSize: 12, color: token.colorTextTertiary, lineHeight: '20px', marginTop: 4 }}>
                开启后 <Mono style={{ color: token.colorTextSecondary }}>GET /v1/models</Mono> 只返回当前套餐可用的模型（套餐外模型、隐藏模型被剔除；未知套餐或未知模型仍全部返回）。默认关闭，保持完整目录。
              </div>
            </div>
            <div>
              <div style={{ fontSize: 14, fontWeight: 500 }}>手动指定套餐 <Mono dim>modelPlanOverride</Mono></div>
              <div style={{ fontSize: 12, color: token.colorTextTertiary, lineHeight: '20px', marginTop: 4, marginBottom: 8 }}>
                留空时按账号订阅（<Mono style={{ color: token.colorTextSecondary }}>/v1/billing/subscriptions</Mono>）自动识别；识别失败或想预览其它套餐时可在此指定。
              </div>
              <Select value={planOverride} onChange={setPlanOverride} options={PLAN_OVERRIDE_OPTIONS} style={{ width: 260 }} />
            </div>
            <div>
              <div style={{ fontSize: 14, fontWeight: 500 }}>模型 → 最低套餐覆盖 <Mono dim>modelPlanOverrides</Mono></div>
              <div style={{ fontSize: 12, color: token.colorTextTertiary, lineHeight: '20px', marginTop: 4, marginBottom: 10 }}>
                覆盖内置快照（114 条，2026-12-03）。把模型设为更高套餐可限制其可用范围；设为「隐藏」则任何套餐都不可用（仅在开启过滤 / 可用视图生效）。
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {Object.entries(overrides).length === 0 && <div style={{ fontSize: 12, color: token.colorTextQuaternary }}>暂无覆盖项</div>}
                {Object.entries(overrides).map(([id, tier]) => (
                  <div key={id} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px', borderRadius: 6, background: token.colorFillQuaternary, border: '1px solid ' + token.colorBorderSecondary }}>
                    <Mono style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{id}</Mono>
                    <Select
                      size="small" value={tier} style={{ width: 130 }} options={OVERRIDE_OPTIONS}
                      onChange={(v) => setOverrides((o) => ({ ...o, [id]: v }))}
                    />
                    <Button type="text" size="small" danger icon={<DeleteOutlined />} aria-label={'删除 ' + id + ' 的覆盖'} onClick={() => setOverrides((o) => { const n = { ...o }; delete n[id]; return n; })} />
                  </div>
                ))}
              </div>
              <div style={{ display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap' }}>
                <Select
                  showSearch allowClear placeholder="选择模型 ID" value={newModel} onChange={setNewModel}
                  options={selectableModels} style={{ flex: 1, minWidth: 200 }} optionFilterProp="label"
                />
                <Select value={newTier} onChange={setNewTier} options={OVERRIDE_OPTIONS} style={{ width: 150 }} />
                <Button icon={<PlusOutlined />} onClick={addOverride} disabled={!newModel}>添加</Button>
              </div>
            </div>
            <div style={{ fontSize: 12, color: token.colorTextQuaternary, lineHeight: '20px' }}>
              保存后立即写入 <Mono style={{ color: token.colorTextSecondary }}>config.json</Mono> 并热生效；模型页的「最低套餐 / 状态」列与 <Mono style={{ color: token.colorTextSecondary }}>/v1/models</Mono> 过滤都会随之更新。
            </div>
          </div>
        )}
      </Drawer>
    </div>
  );
}
