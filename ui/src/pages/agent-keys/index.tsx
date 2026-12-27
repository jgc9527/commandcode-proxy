import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert, Button, Card, Checkbox, Descriptions, Drawer, Dropdown, Form, Grid, Input, InputNumber, Modal,
  Popconfirm, Select, Switch, Tabs, Tag, Tooltip, message, theme,
} from 'antd';
import type { MenuProps } from 'antd';
import {
  CopyOutlined, DeleteOutlined, EditOutlined, MoreOutlined, PlusOutlined, ReloadOutlined, RobotOutlined,
  StopOutlined, SyncOutlined,
} from '@ant-design/icons';
import {
  api, type AgentAuditRecord, type AgentKeyDataScope, type AgentKeyItem, type AgentKeyPermissions,
  type AgentKeyResourcePerm, type AgentKeysPayload,
} from '@/services/admin';
import { EmptyHint, Mono, fmtAgo, fmtNum } from '@/components/kit';
import { copyToClipboard } from '@/utils/clipboard';

/** 配额周期中文名 */
const PERIOD_LABEL: Record<string, string> = { total: '累计', daily: '每日', monthly: '每月' };

/** 资源权限矩阵定义（顺序与后端资源名保持一致） */
const RESOURCES: { key: string; label: string; desc: string }[] = [
  { key: 'project', label: '项目信息', desc: '当前项目标识、版本与配置摘要' },
  { key: 'account', label: '账号信息', desc: '账号档案、套餐、额度与用量' },
  { key: 'models', label: '模型列表', desc: '可用模型目录' },
  { key: 'config', label: '配置参数', desc: '运行配置项，可额外允许写入配置' },
  { key: 'logs', label: '运行日志', desc: '按级别读取运行日志' },
  { key: 'requests', label: '请求记录', desc: '请求明细与统计' },
  { key: 'audit', label: '审计日志', desc: 'Agent 操作审计记录' },
];

/** 账号字段可选项（留空时后端仅返回 basic） */
const ACCOUNT_FIELD_OPTIONS = ['basic', 'plan', 'credits', 'usage', 'todayUsage'].map((v) => ({ value: v, label: v }));

/** 日志级别可选项 */
const LOG_LEVEL_OPTIONS = ['debug', 'info', 'warn', 'error'].map((v) => ({ value: v, label: v }));

/** 操作日志筛选：资源下拉选项 */
const AUDIT_RESOURCES = [{ value: 'all', label: '全部资源' }, ...RESOURCES.map((r) => ({ value: r.key, label: r.key }))];

/** 操作日志筛选：结果下拉选项 */
const AUDIT_RESULTS = [
  { value: 'all', label: '全部结果' },
  { value: 'ok', label: 'ok' },
  { value: 'denied', label: 'denied' },
  { value: 'rate_limited', label: 'rate_limited' },
  { value: 'error', label: 'error' },
];

/** 操作日志单页条数可选项 */
const AUDIT_LIMITS = [50, 100, 200].map((v) => ({ value: v, label: v + ' 条' }));

/** 判断配置键是否敏感：配置键白名单下拉中排除 adminToken/apiKey/fingerprintSalt 等密钥类配置 */
function isSensitiveConfigKey(key: string): boolean {
  return /(admintoken|apikey|api_key|secret|password|salt)/i.test(key);
}

/** 判断 Agent 密钥是否已达请求数配额（未撤销且 maxRequests > 0 且已用 >= 上限） */
function limitHit(item: AgentKeyItem): boolean {
  const l = item.limits || { period: 'total', maxRequests: 0, rpm: 0 };
  return l.maxRequests > 0 && (item.usage?.requests || 0) >= l.maxRequests;
}

/** 生成 Agent 密钥的 curl 调用示例（/agent/v1/project） */
function curlSnippet(key: string): string {
  return 'curl ' + window.location.origin + '/agent/v1/project -H "Authorization: Bearer ' + key + '"';
}

/** 把毫秒时间戳格式化为本地完整时间字符串（用于 Tooltip title） */
function fullTime(ts?: number): string {
  return ts ? new Date(ts).toLocaleString() : '—';
}

/** 汇总密钥已勾选的资源权限标签（如 project、account、config.write） */
function permTags(item: AgentKeyItem): { text: string; write?: boolean }[] {
  const res = item.permissions?.resources || {};
  const tags: { text: string; write?: boolean }[] = [];
  for (const r of RESOURCES) {
    const p = res[r.key];
    if (!p) continue;
    if (p.read) tags.push({ text: r.key });
    if (r.key === 'config' && p.write) tags.push({ text: 'config.write', write: true });
  }
  return tags;
}

/** 列表项过长时截断显示（如配置键白名单） */
function joinShort(list: string[], max = 4): string {
  return list.length > max ? list.slice(0, max).join(', ') + ' 等 ' + list.length + ' 项' : list.join(', ');
}

/** 生成数据范围的简短摘要行（用于表格与移动端卡片；空数组字段省略） */
function dataScopeSummary(item: AgentKeyItem): string[] {
  const d = item.permissions?.data || {};
  const out: string[] = [];
  const projects = d.projects || [];
  out.push('项目: ' + (!projects.length ? '当前' : projects.includes('*') ? '全部' : joinShort(projects)));
  if (d.accountFields?.length) out.push('账号字段: ' + d.accountFields.join(', '));
  if (d.configKeys?.length) out.push('配置键: ' + joinShort(d.configKeys));
  if (d.logLevels?.length) out.push('日志级别: ' + d.logLevels.join(', '));
  if (d.includeBodies) out.push('请求正文: 允许');
  if (d.maxRows) out.push('最大行数: ' + d.maxRows);
  return out;
}

/** 构造资源矩阵表单默认值：全部未勾选（默认拒绝） */
function emptyResources(): Record<string, { read: boolean; write: boolean }> {
  const r: Record<string, { read: boolean; write: boolean }> = {};
  for (const res of RESOURCES) r[res.key] = { read: false, write: false };
  return r;
}

/** 用量进度条：无上限时只显示数值，灰色轨道表示“不限”；token 由调用方传入以适配明暗主题 */
function UsageLine({ label, used, limit, thick, token }: {
  label: string; used: number; limit: number; thick?: boolean;
  token: ReturnType<typeof theme.useToken>['token'];
}) {
  const hasLimit = limit > 0;
  const pct = hasLimit ? Math.min(100, (used / limit) * 100) : 0;
  const color = !hasLimit ? token.colorTextQuaternary : pct >= 100 ? token.colorError : pct >= 80 ? token.colorWarning : token.colorPrimary;
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
      <span style={{ fontSize: 11, color: token.colorTextTertiary, width: 34, flex: 'none' }}>{label}</span>
      <div style={{ flex: 1, height: thick ? 6 : 4, borderRadius: 3, background: token.colorFillSecondary, overflow: 'hidden', minWidth: 40 }}>
        <div style={{ width: (hasLimit ? pct : 0) + '%', height: '100%', background: color, borderRadius: 3, transition: 'width .3s' }} />
      </div>
      <span style={{ fontSize: 11, color: hasLimit ? token.colorTextSecondary : token.colorTextTertiary, width: 96, textAlign: 'right', fontVariantNumeric: 'tabular-nums', flex: 'none' }}>
        {fmtNum(used) + ' / ' + (hasLimit ? fmtNum(limit) : '不限')}
      </span>
    </div>
  );
}

/** Agent 密钥管理页：Agent 密钥（sk-agt-…）的增删改查、轮换、撤销、用量重置与操作日志查询 */
export default function AgentKeysPage() {
  const { token } = theme.useToken();
  const [msg, ctx] = message.useMessage();
  const screens = Grid.useBreakpoint();
  const isMobile = !screens.md;
  const [form] = Form.useForm();

  // 密钥列表与详情
  const [keysPayload, setKeysPayload] = useState<AgentKeysPayload | null>(null);
  const [keysLoaded, setKeysLoaded] = useState(false);
  const [keysLoading, setKeysLoading] = useState(false);
  const [detail, setDetail] = useState<AgentKeyItem | null>(null);
  const [configKeyOptions, setConfigKeyOptions] = useState<{ value: string; label: string }[]>([]);

  // 新建 / 编辑与完整密钥弹窗
  const [editorOpen, setEditorOpen] = useState(false);
  const [editing, setEditing] = useState<AgentKeyItem | null>(null);
  const [saving, setSaving] = useState(false);
  const [reveal, setReveal] = useState<{ key: string; name: string; mode: 'create' | 'rotate' } | null>(null);

  // Tab 与操作日志
  const [tab, setTab] = useState('keys');
  const [auditItems, setAuditItems] = useState<AgentAuditRecord[]>([]);
  const [auditTotal, setAuditTotal] = useState(0);
  const [auditLoaded, setAuditLoaded] = useState(false);
  const [auditLoading, setAuditLoading] = useState(false);
  const [auditResource, setAuditResource] = useState('all');
  const [auditResult, setAuditResult] = useState('all');
  const [auditKeyId, setAuditKeyId] = useState('all');
  const [auditLimit, setAuditLimit] = useState(100);

  /** 加载 Agent 密钥列表；成功时同步更新已打开的详情抽屉，返回是否成功 */
  const loadKeys = useCallback(async (showLoading = false): Promise<boolean> => {
    if (showLoading) setKeysLoading(true);
    try {
      const p = await api.agentKeys();
      setKeysPayload(p);
      setDetail((d) => (d ? p.items.find((x) => x.id === d.id) || null : null));
      return true;
    } catch {
      return false;
    } finally {
      setKeysLoaded(true);
      if (showLoading) setKeysLoading(false);
    }
  }, []);

  /** 加载配置键白名单选项（来自 /admin/api/config，排除敏感键） */
  const loadConfigKeys = useCallback(async () => {
    try {
      const c = await api.config();
      const keys = Object.keys(c.values || {}).filter((k) => !isSensitiveConfigKey(k)).sort();
      setConfigKeyOptions(keys.map((k) => ({ value: k, label: k })));
    } catch { /* 忽略：白名单下拉允许手动输入 */ }
  }, []);

  /** 加载 Agent 操作日志（按当前筛选条件），返回是否成功 */
  const loadAudit = useCallback(async (showLoading = false): Promise<boolean> => {
    if (showLoading) setAuditLoading(true);
    try {
      const r = await api.agentAudit({
        resource: auditResource,
        result: auditResult,
        keyId: auditKeyId,
        limit: auditLimit,
      });
      setAuditItems(r.items || []);
      setAuditTotal(r.total ?? (r.items ? r.items.length : 0));
      return true;
    } catch {
      return false;
    } finally {
      setAuditLoaded(true);
      if (showLoading) setAuditLoading(false);
    }
  }, [auditResource, auditResult, auditKeyId, auditLimit]);

  // 密钥列表：挂载即加载并每 5 秒轮询；配置键白名单只加载一次
  useEffect(() => {
    loadKeys();
    loadConfigKeys();
    const t = setInterval(() => { loadKeys(); }, 5000);
    return () => clearInterval(t);
  }, [loadKeys, loadConfigKeys]);

  // 操作日志：仅在日志 Tab 激活时加载并每 5 秒刷新；切换筛选条件或卸载时清理定时器
  useEffect(() => {
    if (tab !== 'audit') return;
    loadAudit();
    const t = setInterval(() => { loadAudit(); }, 5000);
    return () => clearInterval(t);
  }, [tab, loadAudit]);

  /** 手动刷新：刷新密钥列表，并在日志 Tab 激活时同时刷新操作日志 */
  const refreshAll = async () => {
    const keysOk = await loadKeys(true);
    let auditOk = true;
    if (tab === 'audit') auditOk = await loadAudit(true);
    if (!keysOk || !auditOk) msg.error('刷新失败，请稍后重试');
  };

  /** 复制文本并在成功/失败时给出提示 */
  const copyText = (text: string, label: string) => {
    copyToClipboard(text).then((ok) => {
      if (ok) msg.success(label);
      else msg.error('复制失败：浏览器禁止访问剪贴板，请手动选中复制');
    });
  };

  /** 打开新建弹窗并重置表单为默认值（默认拒绝全部资源） */
  const openCreate = () => {
    setEditing(null);
    form.setFieldsValue({
      name: '',
      resources: emptyResources(),
      projects: [],
      accountFields: [],
      configKeys: [],
      logLevels: [],
      includeBodies: false,
      maxRows: 100,
      period: 'total',
      maxRequests: 0,
      rpm: 0,
    });
    setEditorOpen(true);
  };

  /** 打开编辑弹窗并回填该密钥的名称、权限矩阵、数据范围与用量限制 */
  const openEdit = (item: AgentKeyItem) => {
    setEditing(item);
    const resources: Record<string, { read: boolean; write: boolean }> = {};
    for (const r of RESOURCES) {
      const p = item.permissions?.resources?.[r.key];
      resources[r.key] = { read: !!p?.read, write: !!p?.write };
    }
    const d = item.permissions?.data || {};
    const l = item.limits || { period: 'total', maxRequests: 0, rpm: 0 };
    form.setFieldsValue({
      name: item.name,
      resources,
      projects: d.projects || [],
      accountFields: d.accountFields || [],
      configKeys: d.configKeys || [],
      logLevels: d.logLevels || [],
      includeBodies: !!d.includeBodies,
      maxRows: d.maxRows ?? 100,
      period: l.period || 'total',
      maxRequests: l.maxRequests || 0,
      rpm: l.rpm || 0,
    });
    setEditorOpen(true);
  };

  /** 应用用量限制预设（不限 / 每日 200 次 / 严格：每日 100 次、RPM 20） */
  const applyPreset = (kind: 'none' | 'light' | 'strict') => {
    if (kind === 'none') form.setFieldsValue({ period: 'total', maxRequests: 0, rpm: 0 });
    if (kind === 'light') form.setFieldsValue({ period: 'daily', maxRequests: 200, rpm: 0 });
    if (kind === 'strict') form.setFieldsValue({ period: 'daily', maxRequests: 100, rpm: 20 });
  };

  /** 校验并提交新建/编辑表单：构造权限矩阵与数据范围后调用 API，成功后刷新列表 */
  const submitEditor = async () => {
    let v: any;
    try {
      v = await form.validateFields();
    } catch {
      return;
    }
    const resources: Record<string, AgentKeyResourcePerm> = {};
    for (const r of RESOURCES) {
      const rv = v.resources?.[r.key] || {};
      const read = !!rv.read;
      const write = r.key === 'config' ? !!rv.write : undefined;
      if (read || write) {
        resources[r.key] = write === undefined ? { read } : { read, write };
      }
    }
    const data: AgentKeyDataScope = {
      projects: v.projects || [],
      accountFields: v.accountFields || [],
      configKeys: v.configKeys || [],
      logLevels: v.logLevels || [],
      includeBodies: !!v.includeBodies,
      maxRows: Number(v.maxRows) || 100,
    };
    const limits = {
      period: String(v.period || 'total'),
      maxRequests: Number(v.maxRequests) || 0,
      rpm: Number(v.rpm) || 0,
    };
    const permissions: AgentKeyPermissions = { resources, data };
    setSaving(true);
    try {
      if (editing) {
        await api.updateAgentKey(editing.id, { name: v.name || '', permissions, limits });
        msg.success('Agent 密钥已更新');
      } else {
        const r = await api.createAgentKey({ name: v.name || '', permissions, limits });
        setReveal({ key: r.key, name: r.item.name, mode: 'create' });
      }
      setEditorOpen(false);
      await loadKeys();
    } catch (e: any) {
      msg.error(e?.message || '保存失败');
    } finally {
      setSaving(false);
    }
  };

  /** 执行密钥动作（撤销 / 轮换 / 重置用量），成功后刷新列表；轮换成功时弹出完整密钥 */
  const action = async (item: AgentKeyItem, kind: 'revoke' | 'rotate' | 'reset-usage') => {
    try {
      const r = await api.agentKeyAction(item.id, kind);
      if (kind === 'rotate' && r.key) setReveal({ key: r.key, name: item.name, mode: 'rotate' });
      else if (kind === 'revoke') msg.success('Agent 密钥已撤销');
      else msg.success('用量已重置');
      await loadKeys();
    } catch (e: any) {
      msg.error(e?.message || '操作失败');
    }
  };

  /** 删除 Agent 密钥，成功后关闭对应详情抽屉并刷新列表 */
  const remove = async (item: AgentKeyItem) => {
    try {
      await api.deleteAgentKey(item.id);
      msg.success('Agent 密钥已删除');
      setDetail((d) => (d && d.id === item.id ? null : d));
      await loadKeys();
    } catch (e: any) {
      msg.error(e?.message || '删除失败');
    }
  };

  /** 行操作菜单项 */
  const rowMenu = (item: AgentKeyItem): MenuProps['items'] => [
    { key: 'detail', label: '查看详情' },
    { key: 'edit', label: '编辑名称 / 权限', icon: <EditOutlined /> },
    { key: 'rotate', label: '轮换密钥', icon: <SyncOutlined /> },
    { key: 'reset', label: '重置用量' },
    { type: 'divider' as const },
    { key: 'revoke', label: '撤销密钥', danger: true, disabled: !!item.revokedAt, icon: <StopOutlined /> },
    { key: 'delete', label: '删除', danger: true, icon: <DeleteOutlined /> },
  ];

  /** 处理行操作菜单点击：详情 / 编辑直接执行，其余动作先弹确认框 */
  const onRowMenu = (item: AgentKeyItem, key: string) => {
    if (key === 'detail') setDetail(item);
    else if (key === 'edit') openEdit(item);
    else if (key === 'rotate') {
      Modal.confirm({
        title: '轮换 Agent 密钥？',
        content: '旧密钥将立即失效，新密钥只显示一次，请及时替换 Agent 配置。',
        okText: '轮换', cancelText: '取消',
        onOk: () => action(item, 'rotate'),
      });
    } else if (key === 'reset') {
      Modal.confirm({
        title: '重置该 Agent 密钥的用量计数？',
        content: '仅清零当前周期内的请求数，不改变限制。',
        okText: '重置', cancelText: '取消',
        onOk: () => action(item, 'reset-usage'),
      });
    } else if (key === 'revoke') {
      Modal.confirm({
        title: '撤销 Agent 密钥？',
        content: '撤销后该密钥立即失效，但会保留记录与统计；可随时删除。',
        okText: '撤销', okButtonProps: { danger: true }, cancelText: '取消',
        onOk: () => action(item, 'revoke'),
      });
    } else if (key === 'delete') {
      Modal.confirm({
        title: '永久删除 Agent 密钥？',
        content: '删除后记录与统计一并消失，不可恢复。',
        okText: '删除', okButtonProps: { danger: true }, cancelText: '取消',
        onOk: () => remove(item),
      });
    }
  };

  /** 统计密钥总数 / 有效 / 已撤销 / 已达配额 */
  const stats = useMemo(() => {
    const list = keysPayload?.items || [];
    const total = list.length;
    const revoked = list.filter((i) => !!i.revokedAt).length;
    const active = total - revoked;
    const exhausted = list.filter((i) => !i.revokedAt && limitHit(i)).length;
    return { total, active, revoked, exhausted };
  }, [keysPayload]);

  const keyItems = keysPayload?.items || [];
  const projectSlug = keysPayload?.projectSlug || '';

  /** 操作日志的密钥筛选下拉选项（由密钥列表生成） */
  const keyFilterOptions = useMemo(() => [
    { value: 'all', label: '全部密钥' },
    ...keyItems.map((k) => ({ value: k.id, label: k.name + '（' + k.mask + '）' })),
  ], [keyItems]);

  /** 状态标签：已撤销 / 已达配额 / 有效 */
  const statusTag = (item: AgentKeyItem) => {
    if (item.revokedAt) return <Tag color="error" style={{ marginInlineEnd: 0 }}>已撤销</Tag>;
    if (limitHit(item)) return <Tag color="warning" style={{ marginInlineEnd: 0 }}>已达配额</Tag>;
    return <Tag color="success" style={{ marginInlineEnd: 0 }}>有效</Tag>;
  };

  /** 审计结果标签：ok 绿 / denied 红橙 / rate_limited 橙 / error 红，并附 HTTP 状态码 */
  const resultTag = (r: AgentAuditRecord) => {
    const map: Record<string, { color: string; label: string }> = {
      ok: { color: 'success', label: 'ok' },
      denied: { color: 'volcano', label: 'denied' },
      rate_limited: { color: 'warning', label: 'rate_limited' },
      error: { color: 'error', label: 'error' },
    };
    const m = map[r.result] || { color: 'default', label: r.result || 'unknown' };
    return (
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
        <Tag color={m.color} style={{ marginInlineEnd: 0 }}>{m.label}</Tag>
        <Mono style={{ color: token.colorTextTertiary }}>{r.status}</Mono>
      </span>
    );
  };

  /** 权限摘要单元格：资源标签 + 数据范围摘要行 */
  const permCell = (item: AgentKeyItem) => {
    const tags = permTags(item);
    const lines = dataScopeSummary(item);
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 5, minWidth: 150 }}>
        {tags.length === 0 ? (
          <span style={{ fontSize: 12, color: token.colorTextQuaternary }}>未授予任何资源</span>
        ) : (
          <span style={{ display: 'inline-flex', gap: 4, flexWrap: 'wrap' }}>
            {tags.map((t) => (
              <Tag key={t.text} color={t.write ? 'orange' : undefined} style={{ marginInlineEnd: 0, fontFamily: 'monospace', fontSize: 11 }}>{t.text}</Tag>
            ))}
          </span>
        )}
        <div style={{ fontSize: 11, color: token.colorTextTertiary, lineHeight: '17px' }}>
          {lines.map((l, i) => (
            <span key={l}>
              {i > 0 && <span style={{ color: token.colorTextQuaternary }}> · </span>}
              {l}
            </span>
          ))}
        </div>
      </div>
    );
  };

  /** 最近使用单元格：来源 IP + 相对时间 */
  const lastUsedCell = (item: AgentKeyItem) => (
    item.lastIP ? (
      <>
        <Mono>{item.lastIP}</Mono>
        <div style={{ fontSize: 11, color: token.colorTextTertiary }} title={fullTime(item.lastUsedAt)}>
          {item.lastUsedAt ? fmtAgo(item.lastUsedAt) : '—'}
        </div>
      </>
    ) : <span style={{ fontSize: 12, color: token.colorTextQuaternary }}>未使用</span>
  );

  const thStyle: React.CSSProperties = {
    textAlign: 'left', fontWeight: 500, color: token.colorTextTertiary, fontSize: 12,
    padding: '8px 10px', borderBottom: '1px solid ' + token.colorBorderSecondary, whiteSpace: 'nowrap',
  };
  const tdStyle: React.CSSProperties = { padding: '11px 10px', borderBottom: '1px solid ' + token.colorBorderSecondary, verticalAlign: 'middle' };

  // ── Agent 密钥 Tab ──
  const keysPane = !keysLoaded ? (
    <div style={{ padding: '36px 0', textAlign: 'center', fontSize: 13, color: token.colorTextTertiary }}>正在加载 Agent 密钥…</div>
  ) : keyItems.length === 0 ? (
    <EmptyHint action={<Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>新建 Agent 密钥</Button>}>
      还没有 Agent 密钥。创建后把 <Mono>sk-agt-…</Mono> 交给 AI Agent，即可按最小权限访问 <Mono>/agent/v1/*</Mono>；每个密钥可单独限制资源、数据范围与用量。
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
          {keyItems.map((item) => {
            const revoked = !!item.revokedAt;
            const limits = item.limits || { period: 'total', maxRequests: 0, rpm: 0 };
            const tags = permTags(item);
            const lines = dataScopeSummary(item);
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
                  <UsageLine label="请求" used={item.usage?.requests || 0} limit={limits.maxRequests || 0} token={token} />
                </div>
                <div style={{ marginTop: 8, fontSize: 11, color: token.colorTextTertiary, display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                    {tags.length === 0 ? <span style={{ color: token.colorTextQuaternary }}>未授予任何资源</span> : tags.map((t) => (
                      <Tag key={t.text} color={t.write ? 'orange' : undefined} style={{ marginInlineEnd: 0, fontFamily: 'monospace', fontSize: 11 }}>{t.text}</Tag>
                    ))}
                  </div>
                  <div style={{ lineHeight: '17px' }}>{lines.join(' · ')}</div>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    <span>{(PERIOD_LABEL[limits.period] || '累计') + (limits.rpm ? ' · ' + limits.rpm + ' RPM' : '')}</span>
                    <span>·</span>
                    {item.lastIP
                      ? <><Mono>{item.lastIP}</Mono><span>{item.lastUsedAt ? fmtAgo(item.lastUsedAt) : ''}</span></>
                      : <span>未使用</span>}
                  </div>
                </div>
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 2, marginTop: 6 }}>
                  <Button type="text" size="small" onClick={() => setDetail(item)}>详情</Button>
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
                <th style={{ ...thStyle, width: '22%' }}>名称 / 密钥</th>
                <th style={{ ...thStyle, width: 88 }}>状态</th>
                <th style={{ ...thStyle, width: '20%' }}>用量</th>
                <th style={{ ...thStyle, width: '30%' }}>权限摘要</th>
                <th style={{ ...thStyle, width: '14%' }}>最近使用</th>
                <th style={{ ...thStyle, textAlign: 'right', width: 96 }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {keyItems.map((item) => {
                const revoked = !!item.revokedAt;
                const limits = item.limits || { period: 'total', maxRequests: 0, rpm: 0 };
                return (
                  <tr key={item.id} style={{ opacity: revoked ? 0.55 : 1 }}>
                    <td style={tdStyle}>
                      <div title={'创建于 ' + fmtAgo(item.createdAt) + ' · ' + item.id} style={{ display: 'flex', alignItems: 'center', gap: 4, minWidth: 0 }}>
                        <span style={{ fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{item.name}</span>
                        <Button
                          type="text" size="small" icon={<CopyOutlined />} aria-label="复制名称" title="复制名称"
                          onClick={() => copyText(item.name, '已复制名称')}
                          style={{ padding: 0, height: 20, minWidth: 20, flex: 'none' }}
                        />
                      </div>
                      <Mono style={{ color: token.colorTextTertiary }}>{item.mask}</Mono>
                    </td>
                    <td style={tdStyle}>{statusTag(item)}</td>
                    <td style={tdStyle}>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 5, minWidth: 190 }}>
                        <UsageLine label="请求" used={item.usage?.requests || 0} limit={limits.maxRequests || 0} token={token} />
                      </div>
                      <div style={{ fontSize: 11, color: token.colorTextQuaternary, marginTop: 4 }}>
                        {(PERIOD_LABEL[limits.period] || '累计') + (limits.rpm ? ' · ' + limits.rpm + ' RPM' : '')}
                      </div>
                    </td>
                    <td style={tdStyle}>{permCell(item)}</td>
                    <td style={{ ...tdStyle, whiteSpace: 'nowrap' }}>{lastUsedCell(item)}</td>
                    <td style={{ ...tdStyle, textAlign: 'right', whiteSpace: 'nowrap' }}>
                      <Button type="text" size="small" onClick={() => setDetail(item)}>详情</Button>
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
        共 {stats.total} 个密钥，有效 {stats.active} 个 · 完整密钥只在创建或轮换时显示一次；未勾选的资源默认拒绝，配额按周期自动滚动。
      </div>
    </>
  );

  // ── 操作日志 Tab ──
  const auditPane = (
    <>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', margin: '4px 0 14px' }}>
        <Select value={auditResource} onChange={setAuditResource} options={AUDIT_RESOURCES} style={{ width: 140 }} aria-label="按资源筛选" />
        <Select value={auditResult} onChange={setAuditResult} options={AUDIT_RESULTS} style={{ width: 140 }} aria-label="按结果筛选" />
        <Select
          value={auditKeyId} onChange={setAuditKeyId} options={keyFilterOptions} style={{ width: 220 }}
          showSearch optionFilterProp="label" aria-label="按密钥筛选"
        />
        <Select value={auditLimit} onChange={setAuditLimit} options={AUDIT_LIMITS} style={{ width: 110 }} aria-label="单页条数" />
        <Button icon={<ReloadOutlined />} loading={auditLoading} onClick={async () => { if (!(await loadAudit(true))) msg.error('刷新操作日志失败'); }}>刷新</Button>
      </div>

      {!auditLoaded ? (
        <div style={{ padding: '36px 0', textAlign: 'center', fontSize: 13, color: token.colorTextTertiary }}>正在加载操作日志…</div>
      ) : auditItems.length === 0 ? (
        <EmptyHint>还没有匹配的 Agent 操作日志。Agent 使用 <Mono>sk-agt-…</Mono> 调用 <Mono>/agent/v1/*</Mono> 后，这里会记录每次访问的资源、结果与耗时。</EmptyHint>
      ) : (
        <>
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13, minWidth: 1040 }}>
              <thead>
                <tr>
                  <th style={{ ...thStyle, width: 110 }}>时间</th>
                  <th style={{ ...thStyle, width: 150 }}>密钥</th>
                  <th style={{ ...thStyle, width: 140 }}>资源 / 操作</th>
                  <th style={{ ...thStyle, width: 140 }}>结果与状态</th>
                  <th style={{ ...thStyle, width: 80 }}>耗时</th>
                  <th style={{ ...thStyle, width: 120 }}>客户端 IP</th>
                  <th style={{ ...thStyle, width: 170 }}>请求 ID</th>
                  <th style={{ ...thStyle, width: 120 }}>错误码</th>
                </tr>
              </thead>
              <tbody>
                {auditItems.map((r) => (
                  <tr key={r.id || r.seq}>
                    <td style={{ ...tdStyle, whiteSpace: 'nowrap' }} title={fullTime(r.ts)}>{fmtAgo(r.ts)}</td>
                    <td style={tdStyle}>
                      {r.keyName || r.keyMask ? (
                        <>
                          <div style={{ fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 150 }}>{r.keyName || '—'}</div>
                          {r.keyMask && <Mono style={{ color: token.colorTextTertiary }}>{r.keyMask}</Mono>}
                        </>
                      ) : <span style={{ fontSize: 12, color: token.colorTextQuaternary }}>—</span>}
                    </td>
                    <td style={{ ...tdStyle, whiteSpace: 'nowrap' }}>
                      {r.resource || r.action
                        ? <Mono>{r.resource || '—'} / {r.action || '—'}</Mono>
                        : <span style={{ fontSize: 12, color: token.colorTextQuaternary }}>—</span>}
                    </td>
                    <td style={{ ...tdStyle, whiteSpace: 'nowrap' }}>{resultTag(r)}</td>
                    <td style={{ ...tdStyle, whiteSpace: 'nowrap' }}><Mono>{r.durationMs}ms</Mono></td>
                    <td style={{ ...tdStyle, whiteSpace: 'nowrap' }}>
                      {r.clientIp ? <Mono>{r.clientIp}</Mono> : <span style={{ color: token.colorTextQuaternary }}>—</span>}
                    </td>
                    <td style={{ ...tdStyle, whiteSpace: 'nowrap' }}>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                        <Mono>{r.id}</Mono>
                        <Button
                          type="text" size="small" icon={<CopyOutlined />} aria-label="复制请求 ID" title="复制请求 ID"
                          onClick={() => copyText(r.id, '已复制请求 ID')}
                          style={{ padding: 0, height: 20, minWidth: 20 }}
                        />
                      </span>
                    </td>
                    <td style={{ ...tdStyle, whiteSpace: 'nowrap' }}>
                      {r.errorCode ? (
                        <Tooltip title={r.errorMessage || r.errorCode}>
                          <Mono style={{ color: token.colorError }}>{r.errorCode}</Mono>
                        </Tooltip>
                      ) : <span style={{ color: token.colorTextQuaternary }}>—</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div style={{ marginTop: 14, fontSize: 12, color: token.colorTextTertiary, lineHeight: '20px' }}>
            显示最近 {auditItems.length} 条 / 共 {fmtNum(auditTotal)} 条 · 每 5 秒自动刷新；可按资源、结果或密钥筛选。
          </div>
        </>
      )}
    </>
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {ctx}
      <Card variant="borderless" styles={{ body: { padding: isMobile ? '14px 16px 6px' : '18px 24px 8px' } }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap', alignItems: 'flex-start' }}>
          <div style={{ minWidth: 260 }}>
            <h2 style={{ margin: 0, fontSize: 18, lineHeight: '26px', fontWeight: 600 }}>Agent 密钥</h2>
            <div style={{ fontSize: 12, lineHeight: '20px', color: token.colorTextTertiary, marginTop: 6 }}>
              <Mono style={{ color: token.colorTextSecondary }}>sk-agt-…</Mono> 用于 AI Agent 访问 <Mono style={{ color: token.colorTextSecondary }}>/agent/v1/*</Mono>，独立于模型访问密钥。
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <Button icon={<ReloadOutlined />} loading={keysLoading} onClick={refreshAll}>刷新</Button>
            <Button style={{ flex: isMobile ? '1 1 100%' : undefined }} type="primary" icon={<PlusOutlined />} onClick={openCreate}>新建 Agent 密钥</Button>
          </div>
        </div>

        <Tabs
          activeKey={tab}
          onChange={setTab}
          style={{ marginTop: 4 }}
          items={[
            {
              key: 'keys',
              label: <span>Agent 密钥 <span style={{ color: token.colorTextTertiary, fontSize: 12 }}>{stats.total}</span></span>,
              children: keysPane,
            },
            {
              key: 'audit',
              label: <span>操作日志 <span style={{ color: token.colorTextTertiary, fontSize: 12 }}>{auditLoaded ? fmtNum(auditTotal) : ''}</span></span>,
              children: auditPane,
            },
          ]}
        />
      </Card>

      {/* ── 新建 / 编辑 Agent 密钥 ── */}
      <Modal
        open={editorOpen} title={editing ? '编辑 Agent 密钥' : '新建 Agent 密钥'} onCancel={() => setEditorOpen(false)} onOk={submitEditor}
        okText={editing ? '保存' : '创建'} cancelText="取消" confirmLoading={saving} destroyOnHidden width={isMobile ? '94vw' : 680}
      >
        <Form form={form} layout="vertical" style={{ marginTop: 8 }}>
          <div style={{ fontSize: 13, fontWeight: 600, color: token.colorTextSecondary, margin: '4px 0 10px' }}>基本信息</div>
          <Form.Item name="name" label="名称" rules={[{ max: 64, message: '最多 64 个字符' }]}>
            <Input placeholder="例如：claude-code / cursor-agent / 自动化巡检" maxLength={64} showCount />
          </Form.Item>

          <div style={{ fontSize: 13, fontWeight: 600, color: token.colorTextSecondary, margin: '8px 0 6px' }}>权限范围</div>
          <div style={{ fontSize: 12, color: token.colorTextTertiary, marginBottom: 10, lineHeight: '18px' }}>
            按资源勾选允许的操作；<b>未勾选的资源将被拒绝（默认拒绝）</b>。仅 <Mono>config</Mono> 可额外勾选写入配置。
          </div>
          <div style={{ overflowX: 'auto', border: '1px solid ' + token.colorBorderSecondary, borderRadius: 8, marginBottom: 16 }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
              <thead>
                <tr>
                  <th style={{ ...thStyle, width: '56%' }}>资源</th>
                  <th style={{ ...thStyle, width: 80 }}>读取</th>
                  <th style={{ ...thStyle, width: 80 }}>写入</th>
                </tr>
              </thead>
              <tbody>
                {RESOURCES.map((r) => (
                  <tr key={r.key}>
                    <td style={tdStyle}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <Mono style={{ color: token.colorText }}>{r.key}</Mono>
                        <span style={{ color: token.colorTextSecondary }}>{r.label}</span>
                      </div>
                      <div style={{ fontSize: 11, color: token.colorTextTertiary }}>{r.desc}</div>
                    </td>
                    <td style={tdStyle}>
                      <Form.Item name={['resources', r.key, 'read']} valuePropName="checked" noStyle>
                        <Checkbox />
                      </Form.Item>
                    </td>
                    <td style={tdStyle}>
                      {r.key === 'config' ? (
                        <Form.Item name={['resources', 'config', 'write']} valuePropName="checked" noStyle>
                          <Checkbox />
                        </Form.Item>
                      ) : <span style={{ color: token.colorTextQuaternary }}>—</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div style={{ fontSize: 13, fontWeight: 600, color: token.colorTextSecondary, margin: '8px 0 10px' }}>数据范围</div>
          <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', gap: '0 16px' }}>
            <Form.Item
              name="projects" label="项目范围"
              style={{ gridColumn: isMobile ? undefined : '1 / -1' }}
              extra={`留空 = 仅当前项目 ${projectSlug || '（当前）'}；* = 全部`}
            >
              <Select
                mode="tags" tokenSeparators={[',', ' ']} maxTagCount="responsive"
                placeholder={`留空 = 仅当前项目 ${projectSlug || '（当前）'}；* = 全部`}
                options={[{ value: '*', label: '*（全部项目）' }]}
              />
            </Form.Item>
            <Form.Item name="accountFields" label="账号字段" extra="留空仅返回 basic 字段">
              <Select mode="multiple" placeholder="留空 = 仅 basic" options={ACCOUNT_FIELD_OPTIONS} maxTagCount="responsive" />
            </Form.Item>
            <Form.Item name="logLevels" label="日志级别" extra="留空 = 全部级别">
              <Select mode="multiple" placeholder="留空 = 全部级别" options={LOG_LEVEL_OPTIONS} maxTagCount="responsive" />
            </Form.Item>
            <Form.Item
              name="configKeys" label="配置键白名单"
              style={{ gridColumn: isMobile ? undefined : '1 / -1' }}
              extra="留空 = 全部非敏感配置键；选项来自当前配置（已排除敏感键）"
            >
              <Select
                mode="tags" tokenSeparators={[',', ' ']} maxTagCount="responsive"
                placeholder="留空 = 全部非敏感配置键" options={configKeyOptions} showSearch optionFilterProp="label"
              />
            </Form.Item>
            <Form.Item name="includeBodies" label="允许读取请求正文" valuePropName="checked" extra="默认关闭">
              <Switch />
            </Form.Item>
            <Form.Item name="maxRows" label="最大返回行数" extra="1–500，默认 100">
              <InputNumber min={1} max={500} precision={0} style={{ width: '100%' }} />
            </Form.Item>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, margin: '8px 0 10px', flexWrap: 'wrap' }}>
            <span style={{ fontSize: 13, fontWeight: 600, color: token.colorTextSecondary }}>用量限制</span>
            <span style={{ display: 'inline-flex', gap: 6, flexWrap: 'wrap' }}>
              <Button size="small" onClick={() => applyPreset('none')}>不限</Button>
              <Button size="small" onClick={() => applyPreset('light')}>每日 200 次</Button>
              <Button size="small" title="每日 100 次、RPM 20" onClick={() => applyPreset('strict')}>严格</Button>
            </span>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', gap: '0 16px' }}>
            <Form.Item name="period" label="配额周期">
              <Select options={[{ value: 'total', label: '累计' }, { value: 'daily', label: '每日' }, { value: 'monthly', label: '每月' }]} />
            </Form.Item>
            <Form.Item name="maxRequests" label="请求数上限" extra="0 = 不限">
              <InputNumber min={0} precision={0} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item name="rpm" label="每分钟请求上限（RPM）" extra="0 = 不限">
              <InputNumber min={0} max={100000} precision={0} style={{ width: '100%' }} />
            </Form.Item>
          </div>
        </Form>
      </Modal>

      {/* ── 完整密钥（仅显示一次） ── */}
      <Modal
        open={!!reveal} title={reveal?.mode === 'rotate' ? '新 Agent 密钥（请立即保存）' : 'Agent 密钥已创建（请立即保存）'}
        onCancel={() => setReveal(null)} width={isMobile ? '94vw' : 560}
        footer={<Button type="primary" onClick={() => setReveal(null)}>我已保存</Button>}
      >
        <Alert type="warning" showIcon title="密钥仅显示一次，关闭后无法再次查看；丢失请轮换。" />
        <div style={{ display: 'flex', gap: 8, marginTop: 14 }}>
          <div
            data-testid="agent-reveal-key"
            style={{
              flex: 1, minWidth: 0, background: token.colorFillQuaternary, border: '1px solid ' + token.colorBorderSecondary,
              borderRadius: 8, padding: '10px 12px', wordBreak: 'break-all',
            }}
          >
            <Mono style={{ fontSize: 13, lineHeight: '20px' }}>{reveal?.key}</Mono>
          </div>
          <Button icon={<CopyOutlined />} onClick={() => reveal && copyText(reveal.key, '已复制 Agent 密钥')}>复制</Button>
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

      {/* ── Agent 密钥详情 ── */}
      <Drawer
        open={!!detail} onClose={() => setDetail(null)}
        width={Math.min(640, typeof window !== 'undefined' ? window.innerWidth - 24 : 640)}
        title={detail ? (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <RobotOutlined />
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{detail.name}</span>
            {statusTag(detail)}
          </span>
        ) : ''}
      >
        {detail && (() => {
          const item = detail;
          const limits = item.limits || { period: 'total', maxRequests: 0, rpm: 0 };
          const ips = item.ips || [];
          const res = item.permissions?.resources || {};
          const d = item.permissions?.data || {};
          return (
            <>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <Mono style={{ fontSize: 13 }}>{item.mask}</Mono>
                <span style={{ fontSize: 12, color: token.colorTextTertiary }}>ID {item.id}</span>
                <span style={{ marginLeft: 'auto', fontSize: 12, color: token.colorTextTertiary }}>创建于 {fmtAgo(item.createdAt)}</span>
              </div>
              <div style={{ marginTop: 6, fontSize: 12, color: token.colorTextTertiary }}>
                更新于 <span title={fullTime(item.updatedAt)}>{fmtAgo(item.updatedAt)}</span>
                {item.revokedAt ? <> · 撤销于 <span title={fullTime(item.revokedAt)}>{fmtAgo(item.revokedAt)}</span></> : null}
              </div>

              <div style={{ marginTop: 18, padding: '14px 16px', border: '1px solid ' + token.colorBorderSecondary, borderRadius: 8, background: token.colorFillQuaternary }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, color: token.colorTextTertiary, marginBottom: 10 }}>
                  <span>当前周期用量（{PERIOD_LABEL[limits.period] || '累计'}）</span>
                  <span>{limits.rpm ? 'RPM 上限 ' + limits.rpm : '不限 RPM'}</span>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <UsageLine label="请求" used={item.usage?.requests || 0} limit={limits.maxRequests || 0} thick token={token} />
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: token.colorTextQuaternary, marginTop: 10 }}>
                  <span>请求数 {fmtNum(item.usage?.requests || 0)}</span>
                  <span>窗口 {item.usage?.window || '累计'}</span>
                </div>
              </div>

              <h4 style={{ margin: '20px 0 8px', fontSize: 13, fontWeight: 600 }}>权限范围</h4>
              <div style={{ overflowX: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12, minWidth: 380 }}>
                  <thead>
                    <tr>
                      {['资源', '读取', '写入'].map((h) => (
                        <th key={h} style={{ ...thStyle, padding: '6px 8px' }}>{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {RESOURCES.map((r) => {
                      const p = res[r.key];
                      const hasWrite = r.key === 'config' || (p && p.write !== undefined);
                      return (
                        <tr key={r.key}>
                          <td style={{ padding: '8px', borderBottom: '1px solid ' + token.colorBorderSecondary }}>
                            <Mono>{r.key}</Mono>
                            <span style={{ marginLeft: 6, color: token.colorTextTertiary }}>{r.label}</span>
                          </td>
                          <td style={{ padding: '8px', borderBottom: '1px solid ' + token.colorBorderSecondary }}>
                            {p?.read
                              ? <Tag color="success" style={{ marginInlineEnd: 0 }}>允许</Tag>
                              : <Tag style={{ marginInlineEnd: 0 }}>拒绝</Tag>}
                          </td>
                          <td style={{ padding: '8px', borderBottom: '1px solid ' + token.colorBorderSecondary }}>
                            {hasWrite
                              ? (p?.write
                                ? <Tag color="success" style={{ marginInlineEnd: 0 }}>允许</Tag>
                                : <Tag style={{ marginInlineEnd: 0 }}>拒绝</Tag>)
                              : <span style={{ color: token.colorTextQuaternary }}>—</span>}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              <h4 style={{ margin: '20px 0 8px', fontSize: 13, fontWeight: 600 }}>数据范围</h4>
              <Descriptions
                column={1}
                size="small"
                items={[
                  {
                    key: 'projects',
                    label: '项目',
                    children: d.projects?.length
                      ? (d.projects.includes('*') ? '全部项目（*）' : d.projects.join('、'))
                      : ('仅当前项目' + (projectSlug ? '（' + projectSlug + '）' : '')),
                  },
                  { key: 'accountFields', label: '账号字段', children: d.accountFields?.length ? d.accountFields.join('、') : 'basic（默认）' },
                  { key: 'configKeys', label: '配置键白名单', children: d.configKeys?.length ? d.configKeys.join('、') : '全部非敏感配置键' },
                  { key: 'logLevels', label: '日志级别', children: d.logLevels?.length ? d.logLevels.join('、') : '全部级别' },
                  { key: 'includeBodies', label: '请求正文', children: d.includeBodies ? '允许读取' : '禁止读取' },
                  { key: 'maxRows', label: '最大返回行数', children: String(d.maxRows ?? 100) },
                ]}
              />

              <h4 style={{ margin: '20px 0 8px', fontSize: 13, fontWeight: 600 }}>
                使用 IP <span style={{ fontWeight: 400, fontSize: 12, color: token.colorTextTertiary }}>（最近 {ips.length} 个）</span>
              </h4>
              {ips.length === 0 ? (
                <div style={{ fontSize: 13, color: token.colorTextTertiary }}>尚未使用。Agent 第一次用它调用 /agent/v1/* 后，这里会记录来源 IP。</div>
              ) : (
                <div style={{ overflowX: 'auto' }}>
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12, minWidth: 380 }}>
                    <thead>
                      <tr>
                        {['IP', '请求数', '首次', '最近'].map((h) => (
                          <th key={h} style={{ textAlign: 'left', fontWeight: 500, color: token.colorTextTertiary, padding: '6px 8px', borderBottom: '1px solid ' + token.colorBorderSecondary, whiteSpace: 'nowrap' }}>{h}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {ips.slice().reverse().map((ip) => (
                        <tr key={ip.ip}>
                          <td style={{ padding: '8px', borderBottom: '1px solid ' + token.colorBorderSecondary }}><Mono>{ip.ip}</Mono></td>
                          <td style={{ padding: '8px', borderBottom: '1px solid ' + token.colorBorderSecondary }}>{fmtNum(ip.count)}</td>
                          <td style={{ padding: '8px', borderBottom: '1px solid ' + token.colorBorderSecondary, color: token.colorTextTertiary, whiteSpace: 'nowrap' }} title={fullTime(ip.first)}>{fmtAgo(ip.first)}</td>
                          <td style={{ padding: '8px', borderBottom: '1px solid ' + token.colorBorderSecondary, color: token.colorTextTertiary, whiteSpace: 'nowrap' }} title={fullTime(ip.last)}>{fmtAgo(ip.last)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              <div style={{ marginTop: 22, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <Button icon={<EditOutlined />} onClick={() => { setDetail(null); openEdit(item); }}>编辑</Button>
                <Button icon={<SyncOutlined />} onClick={() => { setDetail(null); onRowMenu(item, 'rotate'); }}>轮换密钥</Button>
                <Button onClick={() => { setDetail(null); onRowMenu(item, 'reset'); }}>重置用量</Button>
                {!item.revokedAt && <Button danger icon={<StopOutlined />} onClick={() => { setDetail(null); onRowMenu(item, 'revoke'); }}>撤销</Button>}
                <Popconfirm title="永久删除该 Agent 密钥？" okText="删除" okButtonProps={{ danger: true }} cancelText="取消" onConfirm={() => remove(item)}>
                  <Button danger icon={<DeleteOutlined />}>删除</Button>
                </Popconfirm>
              </div>
            </>
          );
        })()}
      </Drawer>
    </div>
  );
}
