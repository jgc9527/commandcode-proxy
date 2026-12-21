import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert, Button, Card, Descriptions, Drawer, Dropdown, Form, Grid, Input, InputNumber, Modal, Popconfirm,
  Select, Switch, Tabs, Tag, Tooltip, message, theme,
} from 'antd';
import type { MenuProps } from 'antd';
import {
  CopyOutlined, DeleteOutlined, EditOutlined, KeyOutlined, LockOutlined, MoreOutlined,
  PlusOutlined, ReloadOutlined, StopOutlined, SyncOutlined,
} from '@ant-design/icons';
import { api, type AccessKeyItem, type AccessKeysPayload, type KeyState } from '@/services/admin';
import { EmptyHint, Mono, fmtAgo, fmtNum } from '@/components/kit';
import { copyToClipboard } from '@/utils/clipboard';

const PERIOD_LABEL: Record<string, string> = { total: '累计', daily: '每日', monthly: '每月' };
const NL = String.fromCharCode(10);

function compactTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1e9) return (n / 1e9).toFixed(1).replace(/\.0$/, '') + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'K';
  return String(Math.round(n));
}

function limitHit(item: AccessKeyItem): boolean {
  const l = item.limits || { period: 'total', maxRequests: 0, maxTokens: 0, rpm: 0 };
  return (l.maxRequests > 0 && item.usage.requests >= l.maxRequests) || (l.maxTokens > 0 && item.tokens >= l.maxTokens);
}

function curlSnippet(key: string): string {
  const bs = String.fromCharCode(92); // 行尾反斜杠：shell 续行
  const q = String.fromCharCode(39);  // 单引号：包住 JSON body
  return [
    'curl ' + window.location.origin + '/v1/chat/completions ' + bs,
    '  -H "Authorization: Bearer ' + key + '" ' + bs,
    '  -H "Content-Type: application/json" ' + bs,
    '  -d ' + q + '{"model":"deepseek/deepseek-v4-flash",',
    '      "messages":[{"role":"user","content":"hi"}]}' + q,
  ].join(NL);
}

export default function KeysPage() {
  const { token } = theme.useToken();
  const [items, setItems] = useState<KeyState[]>([]);
  const [detail, setDetail] = useState<KeyState | null>(null);
  const [ak, setAk] = useState<AccessKeysPayload | null>(null);
  const [akDetail, setAkDetail] = useState<AccessKeyItem | null>(null);
  const [modelOptions, setModelOptions] = useState<{ value: string; label: string }[]>([]);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editing, setEditing] = useState<AccessKeyItem | null>(null);
  const [saving, setSaving] = useState(false);
  const [requireSaving, setRequireSaving] = useState(false);
  const [reveal, setReveal] = useState<{ key: string; name: string; mode: 'create' | 'rotate' } | null>(null);
  const [tab, setTab] = useState('access');
  const [form] = Form.useForm();
  const [msg, ctx] = message.useMessage();
  const screens = Grid.useBreakpoint();
  const isMobile = !screens.md;

  const load = useCallback(async () => {
    try { setItems((await api.keys()).items); } catch { /* ignore */ }
  }, []);
  const loadAk = useCallback(async () => {
    try { setAk(await api.accessKeys()); } catch { /* ignore */ }
  }, []);
  const loadModels = useCallback(async () => {
    try {
      const m = await api.models();
      setModelOptions(m.models.map((x) => ({ value: x.id, label: x.id })));
    } catch { /* ignore */ }
  }, []);

  useEffect(() => {
    load(); loadAk(); loadModels();
    const t = setInterval(() => { load(); loadAk(); }, 5000);
    return () => clearInterval(t);
  }, [load, loadAk, loadModels]);

  const reset = async (k: KeyState) => {
    try { await api.resetKey(k.keyHash); msg.success('已重置，下次请求将重新登记指纹'); setDetail(null); await load(); }
    catch (e: any) { msg.error(e.message || '重置失败'); }
  };

  const openCreate = () => {
    setEditing(null);
    form.setFieldsValue({ name: '', models: [], period: 'total', maxRequests: 0, maxTokens: 0, rpm: 0 });
    setEditorOpen(true);
  };
  const openEdit = (item: AccessKeyItem) => {
    setEditing(item);
    form.setFieldsValue({
      name: item.name,
      models: item.models || [],
      period: item.limits?.period || 'total',
      maxRequests: item.limits?.maxRequests || 0,
      maxTokens: item.limits?.maxTokens || 0,
      rpm: item.limits?.rpm || 0,
    });
    setEditorOpen(true);
  };

  const applyPreset = (kind: 'none' | 'light' | 'strict') => {
    if (kind === 'none') form.setFieldsValue({ period: 'total', maxRequests: 0, maxTokens: 0, rpm: 0 });
    if (kind === 'light') form.setFieldsValue({ period: 'daily', maxRequests: 200, maxTokens: 500000, rpm: 20 });
    if (kind === 'strict') form.setFieldsValue({ period: 'daily', maxRequests: 50, maxTokens: 100000, rpm: 5 });
  };

  const submitEditor = async () => {
    const v = await form.validateFields();
    const limits = {
      period: v.period as 'total' | 'daily' | 'monthly',
      maxRequests: Number(v.maxRequests) || 0,
      maxTokens: Number(v.maxTokens) || 0,
      rpm: Number(v.rpm) || 0,
    };
    setSaving(true);
    try {
      if (editing) {
        await api.updateAccessKey(editing.id, { name: v.name || '', models: v.models || [], limits });
        msg.success('访问密钥已更新');
      } else {
        const r = await api.createAccessKey({ name: v.name || '', models: v.models || [], limits });
        setReveal({ key: r.key, name: r.item.name, mode: 'create' });
      }
      setEditorOpen(false);
      await loadAk();
    } catch (e: any) {
      msg.error(e.message || '保存失败');
    } finally { setSaving(false); }
  };

  const action = async (item: AccessKeyItem, kind: 'revoke' | 'rotate' | 'reset-usage') => {
    try {
      const r = await api.accessKeyAction(item.id, kind);
      if (kind === 'rotate' && r.key) setReveal({ key: r.key, name: item.name, mode: 'rotate' });
      else if (kind === 'revoke') msg.success('访问密钥已撤销');
      else msg.success('用量已重置');
      await loadAk();
    } catch (e: any) { msg.error(e.message || '操作失败'); }
  };

  const remove = async (item: AccessKeyItem) => {
    try { await api.deleteAccessKey(item.id); msg.success('访问密钥已删除'); setAkDetail(null); await loadAk(); }
    catch (e: any) { msg.error(e.message || '删除失败'); }
  };

  const toggleRequire = async (v: boolean) => {
    setRequireSaving(true);
    try {
      await api.saveConfig({ requireAccessKey: v });
      msg.success(v ? '已开启：/v1/* 只接受访问密钥' : '已关闭：允许 user_ 密钥与账号兜底');
      await loadAk();
    } catch (e: any) { msg.error(e.message || '保存失败'); } finally { setRequireSaving(false); }
  };

  const copyText = (text: string, label: string) => {
    copyToClipboard(text).then((ok) => { if (ok) msg.success(label); else msg.error('复制失败：浏览器禁止访问剪贴板，请手动选中复制'); });
  };

  const rowMenu = (item: AccessKeyItem): MenuProps['items'] => [
    { key: 'detail', label: '查看详情' },
    { key: 'edit', label: '编辑名称 / 限制', icon: <EditOutlined /> },
    { key: 'rotate', label: '轮换密钥', icon: <SyncOutlined /> },
    { key: 'reset', label: '重置用量' },
    { type: 'divider' as const },
    { key: 'revoke', label: '撤销密钥', danger: true, disabled: !!item.revokedAt, icon: <StopOutlined /> },
    { key: 'delete', label: '删除', danger: true, icon: <DeleteOutlined /> },
  ];

  const onRowMenu = (item: AccessKeyItem, key: string) => {
    if (key === 'detail') setAkDetail(item);
    else if (key === 'edit') openEdit(item);
    else if (key === 'rotate') Modal.confirm({ title: '轮换访问密钥？', content: '旧密钥将立即失效，新密钥只显示一次，请及时替换客户端配置。', okText: '轮换', cancelText: '取消', onOk: () => action(item, 'rotate') });
    else if (key === 'reset') Modal.confirm({ title: '重置该密钥的用量计数？', content: '仅清零当前周期内的请求数与 token 计数，不改变限制。', okText: '重置', cancelText: '取消', onOk: () => action(item, 'reset-usage') });
    else if (key === 'revoke') Modal.confirm({ title: '撤销访问密钥？', content: '撤销后该密钥立即失效，但会保留记录与统计；可随时删除。', okText: '撤销', okButtonProps: { danger: true }, cancelText: '取消', onOk: () => action(item, 'revoke') });
    else if (key === 'delete') Modal.confirm({ title: '永久删除访问密钥？', content: '删除后记录与统计一并消失，不可恢复。', okText: '删除', okButtonProps: { danger: true }, cancelText: '取消', onOk: () => remove(item) });
  };

  const stats = useMemo(() => {
    const list = ak?.items || [];
    const total = list.length;
    const revoked = list.filter((i) => !!i.revokedAt).length;
    const active = total - revoked;
    const exhausted = list.filter((i) => !i.revokedAt && limitHit(i)).length;
    return { total, active, revoked, exhausted };
  }, [ak]);

  const akItems = ak?.items || [];

  // 用量条：无上限时只显示数值（灰色轨道表示“不限”）
  const UsageLine = ({ label, used, limit, thick }: { label: string; used: number; limit: number; thick?: boolean }) => {
    const hasLimit = limit > 0;
    const pct = hasLimit ? Math.min(100, (used / limit) * 100) : 0;
    const color = !hasLimit ? token.colorTextQuaternary : pct >= 100 ? token.colorError : pct >= 80 ? token.colorWarning : token.colorPrimary;
    return (
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <span style={{ fontSize: 11, color: token.colorTextTertiary, width: 34, flex: 'none' }}>{label}</span>
        <div style={{ flex: 1, height: thick ? 6 : 4, borderRadius: 3, background: token.colorFillSecondary, overflow: 'hidden', minWidth: 40 }}>
          <div style={{ width: (hasLimit ? pct : 0) + '%', height: '100%', background: color, borderRadius: 3, transition: 'width .3s' }} />
        </div>
        <span style={{ fontSize: 11, color: hasLimit ? token.colorTextSecondary : token.colorTextTertiary, width: 84, textAlign: 'right', fontVariantNumeric: 'tabular-nums', flex: 'none' }}>
          {hasLimit ? compactTokens(used) + ' / ' + compactTokens(limit) : compactTokens(used) + ' / 不限'}
        </span>
      </div>
    );
  };

  const statusTag = (item: AccessKeyItem) => {
    if (item.revokedAt) return <Tag color="error" style={{ marginInlineEnd: 0 }}>已撤销</Tag>;
    if (limitHit(item)) return <Tag color="warning" style={{ marginInlineEnd: 0 }}>已达配额</Tag>;
    return <Tag color="success" style={{ marginInlineEnd: 0 }}>有效</Tag>;
  };

  const modelCell = (item: AccessKeyItem) => {
    const list = item.models || [];
    if (list.length === 0) return <span style={{ fontSize: 12, color: token.colorTextTertiary }}>全部模型</span>;
    return (
      <Tooltip title={list.join('、')}>
        <span style={{ display: 'inline-flex', gap: 4, flexWrap: 'wrap' }}>
          {list.slice(0, 2).map((m) => (
            <Tag key={m} style={{ marginInlineEnd: 0, fontFamily: 'monospace', fontSize: 11 }}>{m}</Tag>
          ))}
          {list.length > 2 && <Tag style={{ marginInlineEnd: 0, fontSize: 11 }}>+{list.length - 2}</Tag>}
        </span>
      </Tooltip>
    );
  };

  const thStyle: React.CSSProperties = {
    textAlign: 'left', fontWeight: 500, color: token.colorTextTertiary, fontSize: 12,
    padding: '8px 10px', borderBottom: '1px solid ' + token.colorBorderSecondary, whiteSpace: 'nowrap',
  };
  const tdStyle: React.CSSProperties = { padding: '11px 10px', borderBottom: '1px solid ' + token.colorBorderSecondary, verticalAlign: 'middle' };

  const accessPane = akItems.length === 0 ? (
    <EmptyHint action={<Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>新建访问密钥</Button>}>
      还没有访问密钥。创建后把 <Mono>sk-ccp-…</Mono> 发给客户端即可访问本代理；不创建时行为保持不变（<Mono>user_</Mono> 密钥或账号兜底）。
    </EmptyHint>
  ) : (
    <>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: 10, margin: '4px 0 16px' }}>
        {[
          { label: '密钥总数', value: stats.total, color: token.colorTextHeading },
          { label: '有效', value: stats.active, color: '#389e0d' },
          { label: '已撤销', value: stats.revoked, color: token.colorTextTertiary },
          { label: '已达配额', value: stats.exhausted, color: stats.exhausted > 0 ? '#cf1322' : token.colorTextTertiary },
        ].map((st) => (
          <div key={st.label} style={{ padding: '10px 14px', borderRadius: 8, border: '1px solid ' + token.colorBorderSecondary, background: token.colorFillQuaternary }}>
            <div style={{ fontSize: 12, color: token.colorTextTertiary }}>{st.label}</div>
            <div style={{ fontSize: 22, fontWeight: 600, lineHeight: '30px', color: st.color, fontVariantNumeric: 'tabular-nums' }}>{st.value}</div>
          </div>
        ))}
      </div>

      {isMobile ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {akItems.map((item) => {
            const revoked = !!item.revokedAt;
            const limits = item.limits || { period: 'total', maxRequests: 0, maxTokens: 0, rpm: 0 };
            const models = item.models || [];
            const modelText = models.length === 0 ? '全部模型' : models.slice(0, 2).join(' / ') + (models.length > 2 ? ' +' + (models.length - 2) : '');
            return (
              <div key={item.id} style={{ border: '1px solid ' + token.colorBorderSecondary, borderRadius: 10, padding: '12px 14px', opacity: revoked ? 0.6 : 1 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{item.name}</div>
                    <Mono style={{ color: token.colorTextTertiary }}>{item.mask}</Mono>
                  </div>
                  {statusTag(item)}
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 10 }}>
                  <UsageLine label="请求" used={item.usage.requests} limit={limits.maxRequests} />
                  <UsageLine label="Token" used={item.tokens} limit={limits.maxTokens} />
                </div>
                <div style={{ marginTop: 8, fontSize: 11, color: token.colorTextTertiary, display: 'flex', flexDirection: 'column', gap: 2 }}>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    <span>{(PERIOD_LABEL[limits.period] || '累计') + (limits.rpm ? ' · ' + limits.rpm + ' RPM' : '')}</span>
                    <span>·</span>
                    <span>{modelText}</span>
                  </div>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    {item.lastIP
                      ? <><Mono>{item.lastIP}</Mono><span>{item.lastUsedAt ? fmtAgo(item.lastUsedAt) : ''}</span></>
                      : <span>未使用</span>}
                  </div>
                </div>
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 2, marginTop: 6 }}>
                  <Button type="text" size="small" onClick={() => setAkDetail(item)}>详情</Button>
                  <Dropdown trigger={['click']} menu={{ items: rowMenu(item), onClick: ({ key }) => onRowMenu(item, key) }}>
                    <Button type="text" size="small" icon={<MoreOutlined />} aria-label="更多操作" />
                  </Dropdown>
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
            <thead>
              <tr>
                <th style={{ ...thStyle, width: '24%' }}>名称 / 密钥</th>
                <th style={{ ...thStyle, width: 88 }}>状态</th>
                <th style={{ ...thStyle, width: '26%' }}>用量</th>
                <th style={{ ...thStyle, width: '18%' }}>模型限制</th>
                <th style={{ ...thStyle, width: '14%' }}>最近使用</th>
                <th style={{ ...thStyle, textAlign: 'right', width: 96 }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {akItems.map((item) => {
                const revoked = !!item.revokedAt;
                const limits = item.limits || { period: 'total', maxRequests: 0, maxTokens: 0, rpm: 0 };
                return (
                  <tr key={item.id} style={{ opacity: revoked ? 0.55 : 1 }}>
                    <td style={tdStyle}>
                      <Tooltip title={'创建于 ' + fmtAgo(item.createdAt) + ' · ' + item.id}>
                        <div style={{ fontWeight: 500, cursor: 'default' }}>{item.name}</div>
                      </Tooltip>
                      <Mono style={{ color: token.colorTextTertiary }}>{item.mask}</Mono>
                    </td>
                    <td style={tdStyle}>{statusTag(item)}</td>
                    <td style={tdStyle}>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 5, minWidth: 190 }}>
                        <UsageLine label="请求" used={item.usage.requests} limit={limits.maxRequests} />
                        <UsageLine label="Token" used={item.tokens} limit={limits.maxTokens} />
                      </div>
                      <div style={{ fontSize: 11, color: token.colorTextQuaternary, marginTop: 4 }}>
                        {(PERIOD_LABEL[limits.period] || '累计') + (limits.rpm ? ' · ' + limits.rpm + ' RPM' : '')}
                      </div>
                    </td>
                    <td style={tdStyle}>{modelCell(item)}</td>
                    <td style={{ ...tdStyle, whiteSpace: 'nowrap' }}>
                      {item.lastIP ? (
                        <>
                          <Mono>{item.lastIP}</Mono>
                          <div style={{ fontSize: 11, color: token.colorTextTertiary }}>{item.lastUsedAt ? fmtAgo(item.lastUsedAt) : '—'}</div>
                        </>
                      ) : <span style={{ fontSize: 12, color: token.colorTextQuaternary }}>未使用</span>}
                    </td>
                    <td style={{ ...tdStyle, textAlign: 'right', whiteSpace: 'nowrap' }}>
                      <Button type="text" size="small" onClick={() => setAkDetail(item)}>详情</Button>
                      <Dropdown trigger={['click']} menu={{ items: rowMenu(item), onClick: ({ key }) => onRowMenu(item, key) }}>
                        <Button type="text" size="small" icon={<MoreOutlined />} aria-label="更多操作" />
                      </Dropdown>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <div style={{ marginTop: 14, fontSize: 12, color: token.colorTextTertiary, lineHeight: '20px' }}>
        共 {stats.total} 个密钥，有效 {stats.active} 个 · 用量计数持久化在 <Mono style={{ color: token.colorTextSecondary }}>access-keys.json</Mono>；配额按周期自动滚动。完整密钥只在创建或轮换时显示一次。
      </div>
    </>
  );

  const fingerprintPane = (
    <>
      <Alert
        type="info" showIcon icon={<span style={{ fontSize: 14 }}>ⓘ</span>} style={{ marginBottom: 14 }}
        title={<span>设备指纹由 <b>Command Code 密钥 + 指纹盐</b> 确定性派生：同一密钥在进程重启、多实例、会话过期后始终是同一台设备。修改指纹盐或伪造项目目录会使<b>全部密钥</b>重新派生（见「配置 · 设备指纹」）。</span>}
      />
      {items.length === 0 ? (
        <EmptyHint>还没有设备指纹。任意 Command Code 密钥发起一次请求后，这里就会出现它的设备指纹与登记时间。</EmptyHint>
      ) : (
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13, minWidth: 860 }}>
            <thead>
              <tr>
                <th style={{ ...thStyle, width: '18%' }}>密钥</th>
                <th style={{ ...thStyle, width: '18%' }}>设备指纹 thumbmark</th>
                <th style={{ ...thStyle, width: '26%' }}>设备档案</th>
                <th style={{ ...thStyle, width: '9%' }}>初始化</th>
                <th style={{ ...thStyle, width: '11%' }}>下次登记</th>
                <th style={{ ...thStyle, width: '10%' }}>最近活动</th>
                <th style={{ ...thStyle, textAlign: 'right' }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {items.map((k) => {
                const c = (k.components || {}) as any;
                const profile = c.cpuModel ? String(c.cpuModel).replace(/\(R\)|\(TM\)|CPU /g, '').replace(/\s+/g, ' ').trim() + ' · ' + c.memGiB + ' GB · ' + (c.timezone || '—') : '—';
                return (
                  <tr key={k.keyHash}>
                    <td style={tdStyle}><Mono>{k.keyMask}</Mono></td>
                    <td style={tdStyle}><Mono>{k.thumbmark}</Mono></td>
                    <td style={{ ...tdStyle, whiteSpace: 'nowrap' }}>{profile}</td>
                    <td style={{ ...tdStyle, whiteSpace: 'nowrap' }}>
                      {k.initialized
                        ? <span style={{ color: '#389e0d', fontSize: 12, padding: '2px 8px', borderRadius: 4, background: 'rgba(82,196,26,.1)' }}>已登记</span>
                        : <span style={{ fontSize: 12, padding: '2px 8px', borderRadius: 4, background: token.colorFillQuaternary, color: token.colorTextSecondary }}>待首次请求</span>}
                    </td>
                    <td style={{ ...tdStyle, whiteSpace: 'nowrap' }}><Mono>{k.nextInitInMs != null ? Math.floor(k.nextInitInMs / 3600000) + 'h ' + Math.floor((k.nextInitInMs % 3600000) / 60000) + 'm 后' : '—'}</Mono></td>
                    <td style={{ ...tdStyle, whiteSpace: 'nowrap', color: token.colorTextTertiary }}>{k.lastSeen ? fmtAgo(k.lastSeen) : '未活动'}</td>
                    <td style={{ ...tdStyle, textAlign: 'right', whiteSpace: 'nowrap' }}>
                      <Button type="text" size="small" onClick={() => setDetail(k)}>详情</Button>
                      <Popconfirm title="重置该密钥的设备状态？" description="清除后，下次请求会重新发送指纹登记与 lifecycle 事件（指纹本身不变）。" okText="重置" cancelText="取消" onConfirm={() => reset(k)}>
                        <Button type="text" size="small" danger>重置</Button>
                      </Popconfirm>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <div style={{ marginTop: 14, fontSize: 12, color: token.colorTextTertiary, lineHeight: '20px' }}>
        仅列出本进程内出现过的密钥（内存态，重启后由请求重新填充，指纹不会改变）；完整密钥值不回显。
      </div>
    </>
  );

  const requirePill = (
    <div style={{
      display: 'inline-flex', alignItems: 'center', gap: 8, padding: '4px 12px', borderRadius: 999,
      border: '1px solid ' + token.colorBorderSecondary,
      background: ak?.requireAccessKey ? 'rgba(82,196,26,.08)' : token.colorFillQuaternary,
    }}>
      <LockOutlined style={{ fontSize: 13, color: ak?.requireAccessKey ? '#389e0d' : token.colorTextTertiary }} />
      <span style={{ fontSize: 12, color: token.colorTextSecondary }}>强制访问密钥</span>
      <Switch size="small" checked={!!ak?.requireAccessKey} loading={requireSaving} onChange={toggleRequire} />
    </div>
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {ctx}
      <Card variant="borderless" styles={{ body: { padding: isMobile ? '14px 16px 6px' : '18px 24px 8px' } }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap', alignItems: 'flex-start' }}>
          <div style={{ minWidth: 260 }}>
            <h2 style={{ margin: 0, fontSize: 18, lineHeight: '26px', fontWeight: 600 }}>密钥</h2>
            <div style={{ fontSize: 12, lineHeight: '20px', color: token.colorTextTertiary, marginTop: 6 }}>
              客户端用 <Mono style={{ color: token.colorTextSecondary }}>sk-ccp-…</Mono> 访问本代理，上游使用「账号」页绑定的 Command Code 账号；设备指纹按 Command Code 密钥派生，用于模拟官方 CLI 的设备身份。
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            {requirePill}
            <Button icon={<ReloadOutlined spin={false} />} onClick={() => { load(); loadAk(); }}>刷新</Button>
            <Button style={{ flex: isMobile ? '1 1 100%' : undefined }} type="primary" icon={<PlusOutlined />} onClick={openCreate}>新建访问密钥</Button>
          </div>
        </div>

        <Tabs
          activeKey={tab}
          onChange={setTab}
          style={{ marginTop: 4 }}
          items={[
            { key: 'access', label: <span>访问密钥 <span style={{ color: token.colorTextTertiary, fontSize: 12 }}>{stats.total}</span></span>, children: accessPane },
            { key: 'fingerprint', label: <span>设备指纹 <span style={{ color: token.colorTextTertiary, fontSize: 12 }}>{items.length}</span></span>, children: fingerprintPane },
          ]}
        />
      </Card>

      {/* ── 新建 / 编辑 ── */}
      <Modal
        open={editorOpen} title={editing ? '编辑访问密钥' : '新建访问密钥'} onCancel={() => setEditorOpen(false)} onOk={submitEditor}
        okText={editing ? '保存' : '创建'} cancelText="取消" confirmLoading={saving} destroyOnHidden width={isMobile ? '94vw' : 560}
      >
        <Form form={form} layout="vertical" style={{ marginTop: 8 }}>
          <div style={{ fontSize: 13, fontWeight: 600, color: token.colorTextSecondary, margin: '4px 0 10px' }}>基本信息</div>
          <Form.Item name="name" label="名称" rules={[{ max: 64, message: '最多 64 个字符' }]}>
            <Input placeholder="例如：laptop / ci-pipeline / 给同事临时用" maxLength={64} />
          </Form.Item>

          <div style={{ fontSize: 13, fontWeight: 600, color: token.colorTextSecondary, margin: '8px 0 10px' }}>模型限制</div>
          <Form.Item name="models" extra="留空 = 不限制。支持精确 ID 或通配：deepseek/*、claude-*、*。">
            <Select mode="tags" placeholder="选择或输入模型 ID（留空 = 全部）" options={modelOptions} tokenSeparators={[',', ' ']} maxTagCount="responsive" />
          </Form.Item>

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, margin: '8px 0 10px', flexWrap: 'wrap' }}>
            <span style={{ fontSize: 13, fontWeight: 600, color: token.colorTextSecondary }}>用量限制</span>
            <span style={{ display: 'inline-flex', gap: 6 }}>
              <Button size="small" onClick={() => applyPreset('none')}>不限</Button>
              <Button size="small" onClick={() => applyPreset('light')}>每日 200 次</Button>
              <Button size="small" onClick={() => applyPreset('strict')}>严格</Button>
            </span>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', gap: '0 16px' }}>
            <Form.Item name="period" label="配额周期">
              <Select options={[{ value: 'total', label: '累计' }, { value: 'daily', label: '每日' }, { value: 'monthly', label: '每月' }]} />
            </Form.Item>
            <Form.Item name="rpm" label="每分钟请求上限" extra="0 = 不限">
              <InputNumber min={0} max={100000} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item name="maxRequests" label="请求数上限" extra="0 = 不限">
              <InputNumber min={0} precision={0} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item name="maxTokens" label="Token 上限（入 + 出）" extra="0 = 不限">
              <InputNumber min={0} precision={0} style={{ width: '100%' }} />
            </Form.Item>
          </div>
        </Form>
      </Modal>

      {/* ── 完整密钥（仅一次） ── */}
      <Modal
        open={!!reveal} title={reveal?.mode === 'rotate' ? '新访问密钥（请立即保存）' : '访问密钥已创建（请立即保存）'}
        onCancel={() => setReveal(null)} width={isMobile ? '94vw' : 560}
        footer={<Button type="primary" onClick={() => setReveal(null)}>我已保存</Button>}
      >
        <Alert type="warning" showIcon title="完整密钥只显示这一次，关闭后无法再次查看；丢失请轮换。" />
        <div style={{ display: 'flex', gap: 8, marginTop: 14 }}>
          <div data-testid="reveal-key" style={{
            flex: 1, minWidth: 0, background: token.colorFillQuaternary, border: '1px solid ' + token.colorBorderSecondary,
            borderRadius: 8, padding: '10px 12px', fontFamily: '"JetBrains Mono", ui-monospace, Consolas, monospace',
            fontSize: 13, lineHeight: '20px', wordBreak: 'break-all',
          }}>{reveal?.key}</div>
          <Button icon={<CopyOutlined />} onClick={() => reveal && copyText(reveal.key, '已复制访问密钥')}>复制</Button>
        </div>
        <div style={{ marginTop: 16, fontSize: 12, color: token.colorTextTertiary }}>调用示例</div>
        <pre style={{
          margin: '6px 0 0', padding: '10px 12px', borderRadius: 8, background: token.colorFillQuaternary,
          border: '1px solid ' + token.colorBorderSecondary, fontSize: 11, lineHeight: '18px',
          whiteSpace: 'pre', overflowX: 'auto', color: token.colorTextSecondary,
        }}>{reveal ? curlSnippet(reveal.key) : ''}</pre>
        <Button size="small" style={{ marginTop: 8 }} icon={<CopyOutlined />} onClick={() => reveal && copyText(curlSnippet(reveal.key), '已复制调用示例')}>复制示例</Button>
        <div style={{ marginTop: 12, fontSize: 12, color: token.colorTextTertiary }}>密钥名称：{reveal?.name}</div>
      </Modal>

      {/* ── 访问密钥详情 ── */}
      <Drawer
        open={!!akDetail} onClose={() => setAkDetail(null)}
        width={Math.min(640, typeof window !== 'undefined' ? window.innerWidth - 24 : 640)}
        title={akDetail ? (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <KeyOutlined />
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{akDetail.name}</span>
            {statusTag(akDetail)}
          </span>
        ) : ''}
      >
        {akDetail && (() => {
          const item = akDetail;
          const limits = item.limits || { period: 'total', maxRequests: 0, maxTokens: 0, rpm: 0 };
          const ips = item.ips || [];
          return (
            <>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <Mono style={{ fontSize: 13 }}>{item.mask}</Mono>
                <span style={{ fontSize: 12, color: token.colorTextTertiary }}>ID {item.id}</span>
                <span style={{ marginLeft: 'auto', fontSize: 12, color: token.colorTextTertiary }}>创建于 {fmtAgo(item.createdAt)}</span>
              </div>

              <div style={{ marginTop: 18, padding: '14px 16px', border: '1px solid ' + token.colorBorderSecondary, borderRadius: 8, background: token.colorFillQuaternary }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, color: token.colorTextTertiary, marginBottom: 10 }}>
                  <span>当前周期用量（{PERIOD_LABEL[limits.period] || '累计'}）</span>
                  <span>{limits.rpm ? 'RPM 上限 ' + limits.rpm : '不限 RPM'}</span>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <UsageLine label="请求" used={item.usage.requests} limit={limits.maxRequests} thick />
                  <UsageLine label="Token" used={item.tokens} limit={limits.maxTokens} thick />
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: token.colorTextQuaternary, marginTop: 10 }}>
                  <span>入 {compactTokens(item.usage.tokensIn)} / 出 {compactTokens(item.usage.tokensOut)}</span>
                  <span>窗口 {item.usage.window || '累计'}</span>
                </div>
              </div>

              <h4 style={{ margin: '20px 0 8px', fontSize: 13, fontWeight: 600 }}>模型限制</h4>
              {item.models && item.models.length > 0 ? (
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>{item.models.map((m) => <Tag key={m} style={{ marginInlineEnd: 0, fontFamily: 'monospace' }}>{m}</Tag>)}</div>
              ) : <div style={{ fontSize: 13, color: token.colorTextTertiary }}>不限（全部模型）</div>}

              <h4 style={{ margin: '20px 0 8px', fontSize: 13, fontWeight: 600 }}>使用 IP <span style={{ fontWeight: 400, fontSize: 12, color: token.colorTextTertiary }}>（最近 {ips.length} 个）</span></h4>
              {ips.length === 0 ? (
                <div style={{ fontSize: 13, color: token.colorTextTertiary }}>尚未使用。客户端第一次用它发起请求后，这里会记录来源 IP。</div>
              ) : (
                <div style={{ overflowX: 'auto' }}>
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12, minWidth: 380 }}>
                    <thead>
                      <tr>{['IP', '请求数', '首次', '最近'].map((h) => <th key={h} style={{ textAlign: 'left', fontWeight: 500, color: token.colorTextTertiary, padding: '6px 8px', borderBottom: '1px solid ' + token.colorBorderSecondary, whiteSpace: 'nowrap' }}>{h}</th>)}</tr>
                    </thead>
                    <tbody>
                      {ips.slice().reverse().map((ip) => (
                        <tr key={ip.ip}>
                          <td style={{ padding: '8px', borderBottom: '1px solid ' + token.colorBorderSecondary }}><Mono>{ip.ip}</Mono></td>
                          <td style={{ padding: '8px', borderBottom: '1px solid ' + token.colorBorderSecondary }}>{fmtNum(ip.count)}</td>
                          <td style={{ padding: '8px', borderBottom: '1px solid ' + token.colorBorderSecondary, color: token.colorTextTertiary, whiteSpace: 'nowrap' }}>{fmtAgo(ip.first)}</td>
                          <td style={{ padding: '8px', borderBottom: '1px solid ' + token.colorBorderSecondary, color: token.colorTextTertiary, whiteSpace: 'nowrap' }}>{fmtAgo(ip.last)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              <div style={{ marginTop: 22, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <Button icon={<EditOutlined />} onClick={() => { setAkDetail(null); openEdit(item); }}>编辑</Button>
                <Button icon={<SyncOutlined />} onClick={() => { setAkDetail(null); onRowMenu(item, 'rotate'); }}>轮换密钥</Button>
                <Button onClick={() => { setAkDetail(null); onRowMenu(item, 'reset'); }}>重置用量</Button>
                {!item.revokedAt && <Button danger icon={<StopOutlined />} onClick={() => { setAkDetail(null); onRowMenu(item, 'revoke'); }}>撤销</Button>}
                <Popconfirm title="永久删除该访问密钥？" okText="删除" okButtonProps={{ danger: true }} cancelText="取消" onConfirm={() => remove(item)}>
                  <Button danger icon={<DeleteOutlined />}>删除</Button>
                </Popconfirm>
              </div>
            </>
          );
        })()}
      </Drawer>

      {/* ── 设备指纹详情 ── */}
      <Drawer
        open={!!detail} onClose={() => setDetail(null)}
        width={Math.min(600, typeof window !== 'undefined' ? window.innerWidth - 24 : 600)}
        title={detail ? <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}><Mono>{detail.keyMask}</Mono>{detail.initialized && <span style={{ color: '#389e0d', fontSize: 12 }}>已登记</span>}</span> : ''}
      >
        {detail && (() => {
          const c = (detail.components || {}) as any;
          const hashes: [string, string][] = Object.entries(c).filter(([, v]) => typeof v === 'string' && /^[0-9a-f]{32,64}$/i.test(v)) as any;
          const blockStyle: React.CSSProperties = {
            background: token.colorFillQuaternary, border: '1px solid ' + token.colorBorderSecondary, borderRadius: 8,
            padding: '12px 16px', fontFamily: 'monospace', fontSize: 11, lineHeight: '19px', wordBreak: 'break-all', color: token.colorTextSecondary,
          };
          return (
            <>
              <Descriptions column={2} size="small" items={[
                { key: 'a', label: '最近活动', children: detail.lastSeen ? fmtAgo(detail.lastSeen) : '未活动' },
                { key: 'b', label: '下次登记', children: detail.nextInitInMs != null ? Math.floor(detail.nextInitInMs / 3600000) + 'h ' + Math.floor((detail.nextInitInMs % 3600000) / 60000) + 'm 后（8h + 随机抖动）' : '—' },
                { key: 'c', label: '平台 / 架构', children: <Mono>{c.platform} · {c.arch} · {c.osRelease}</Mono> },
                { key: 'd', label: 'CPU', children: c.cpuModel ? c.cpuModel + ' · ' + c.cpuCount + ' 线程' : '—' },
                { key: 'e', label: '内存 / 时区', children: (c.memGiB ?? '—') + ' GB · ' + (c.timezone || '—') },
                { key: 'f', label: '运行时', children: <Mono>cli · collectorVersion {c.collectorVersion} · isContainer {String(c.isContainer)}</Mono> },
              ]} />
              <h4 style={{ margin: '22px 0 10px', fontSize: 13, fontWeight: 600 }}>thumbmark</h4>
              <div style={blockStyle}>{detail.thumbmarkFull}</div>
              <h4 style={{ margin: '22px 0 10px', fontSize: 13, fontWeight: 600 }}>components 哈希</h4>
              <div style={blockStyle}>
                {hashes.length ? hashes.map(([k, v]) => <div key={k}><span style={{ color: token.colorTextTertiary }}>{k}</span> {v}</div>) : <span>—</span>}
              </div>
              <div style={{ marginTop: 12, fontSize: 12, color: token.colorTextTertiary, lineHeight: 1.7 }}>原始信号值（MachineGuid、MAC、主机名、git 邮箱）只在进程内存中派生，出网的只有上面的哈希。</div>
              <div style={{ marginTop: 16 }}>
                <Popconfirm title="重置该密钥的设备状态？" okText="重置" cancelText="取消" onConfirm={() => reset(detail)}>
                  <Button>重置设备状态</Button>
                </Popconfirm>
              </div>
            </>
          );
        })()}
      </Drawer>
    </div>
  );
}
