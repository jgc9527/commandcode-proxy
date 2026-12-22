import { useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, Button, Card, Input, InputNumber, Modal, Select, Switch, Tabs, Tag, message, theme } from 'antd';
import { EyeInvisibleOutlined, EyeTwoTone, ReloadOutlined, ThunderboltOutlined } from '@ant-design/icons';
import { api, type ConfigSnapshot, type RequestLogStats } from '@/services/admin';
import { UpdateCard } from '@/components/update/UpdateNotice';
import { fmtDateTime, fmtNum } from '@/components/kit';

type FieldDef = {
  key: string; label: string; desc: string; tab: string;
  kind: 'string' | 'int' | 'number' | 'bool' | 'enum';
  unit?: string; options?: string[]; labels?: Record<string, string>;
  secret?: boolean; hint?: string; wide?: boolean;
};
const F: FieldDef[] = [
  { key: 'port', label: '监听端口', desc: '由环境变量覆写，界面只读。', tab: 'basic', kind: 'int', hint: 'env' },
  { key: 'host', label: '监听地址', desc: '对外监听地址；只在本机使用时建议改为 127.0.0.1。', tab: 'basic', kind: 'string', hint: 'restart' },
  { key: 'adminToken', label: '管理令牌', desc: '登录控制台用的令牌；至少 8 个字符。修改后当前会话立即失效。', tab: 'basic', kind: 'string', secret: true },
  { key: 'apiBase', label: '上游地址', desc: 'Command Code API 基址；生成、指纹登记、目录拉取都发往这里。', tab: 'upstream', kind: 'string', wide: true },
  { key: 'upstreamProxy', label: '上游 HTTP 代理', desc: '仅作用于发往 Command Code 的请求；仅支持 http:// CONNECT 代理。', tab: 'upstream', kind: 'string', wide: true },
  { key: 'zdr', label: 'ZDR 路由', desc: '为请求附加 x-cmd-zdr: 1，请求 ZDR-only 路由。', tab: 'upstream', kind: 'bool' },
  { key: 'cliMode', label: '信封模式', desc: 'CC 请求信封的 mode 字段。', tab: 'behavior', kind: 'enum', options: ['agent', 'learning', 'custom-agent', 'custom-agent-create', 'title-gen', 'tool-desc', 'compact', 'vision'] },
  { key: 'cliSessionMode', label: '会话模式', desc: 'lifecycle 事件元数据里的 mode。', tab: 'behavior', kind: 'enum', options: ['interactive', 'non-interactive'] },
  { key: 'emptySystemPlaceholder', label: '空 system 占位', desc: '无 system prompt 时发送空格占位，阻止上游注入约 7.5K token 默认提示词。', tab: 'behavior', kind: 'bool' },
  { key: 'webSearch', label: '服务端网页搜索', desc: '由本代理调用 /v1/web-search 执行 Anthropic 的 web_search_20250305 工具。', tab: 'behavior', kind: 'bool' },
  { key: 'webSearchTimeoutMs', label: '搜索超时', desc: '单次 /v1/web-search 调用的超时。', tab: 'behavior', kind: 'int', unit: 'ms' },
  { key: 'requireAccessKey', label: '强制访问密钥', desc: '开启后 /v1/* 只接受控制台签发的 sk-ccp-… 访问密钥（在「密钥」页创建）；关闭时仍允许 user_ 密钥与账号兜底。', tab: 'access', kind: 'bool' },
  { key: 'maxBodyMb', label: '请求体上限', desc: '超过返回 413；单请求内存峰值约为体积的 5–7 倍。', tab: 'limits', kind: 'int', unit: 'MB' },
  { key: 'maxInflight', label: '在途上限', desc: '超过返回 503 + Retry-After: 5；/health 与 / 除外；0 = 不限。', tab: 'limits', kind: 'int', unit: '个' },
  { key: 'streamIdleMs', label: '流式空闲超时', desc: '首字产出之后，等待上游下一段数据的最长时间（收到数据即重置）；超时返回 429 让客户端重试。', tab: 'limits', kind: 'int', unit: 'ms' },
  { key: 'nonstreamIdleMs', label: '非流式空闲超时', desc: '非流式请求在首字产出之后等待上游完成的最长时间；超时返回 429。', tab: 'limits', kind: 'int', unit: 'ms' },
  { key: 'firstTokenTimeoutMs', label: '首字超时', desc: '上游尚未产出任何输出（首字之前）的最长等待时间。推理模型长上下文预填充常超过 30s，默认 300000（5 分钟）；首字出现后改用上面的空闲超时。', tab: 'limits', kind: 'int', unit: 'ms' },
  { key: 'upstreamRetryMax', label: '上游重试次数', desc: '仅在尚未向下游写出任何字节时重试；0 = 关闭。', tab: 'limits', kind: 'int', unit: '次' },
  { key: 'upstreamRetryBaseMs', label: '重试退避基数', desc: '实际退避 = 基数 × 尝试序号。', tab: 'limits', kind: 'int', unit: 'ms' },
  { key: 'clientDrainTimeoutMs', label: '客户端背压超时', desc: '客户端既不读也不断开超过此时长即断开；0 = 关闭。', tab: 'limits', kind: 'int', unit: 'ms' },
  { key: 'maxToolImageMb', label: '工具截图预算', desc: '单请求内工具结果图片的总预算，超出时保留最新；0 = 关闭。', tab: 'limits', kind: 'number', unit: 'MB' },
  { key: 'keepaliveTimeoutMs', label: 'Keep-Alive 超时', desc: '须大于反向代理侧的 keepalive_timeout。', tab: 'limits', kind: 'int', unit: 'ms' },
  { key: 'fingerprintSalt', label: '指纹盐', desc: '更改后全部密钥将重新派生设备指纹（每把密钥仍是独立设备）。', tab: 'device', kind: 'string', secret: true, wide: true },
  { key: 'deviceProjectDir', label: '伪造项目目录', desc: '与 x-project-slug 同源；留空使用内置值。', tab: 'device', kind: 'string', wide: true },
  { key: 'useProviderModels', label: '动态模型列表', desc: '从 Provider API 拉取目录；关闭或失败时使用内置列表。', tab: 'models', kind: 'bool' },
  { key: 'modelRefreshIntervalMs', label: '刷新间隔', desc: '目录缓存有效期。', tab: 'models', kind: 'int', unit: 'ms' },
  { key: 'modelPlanFilter', label: '按套餐过滤模型', desc: '开启后 GET /v1/models 只返回当前套餐可用的模型；关闭时返回完整目录（未知套餐/未知模型始终可用）。', tab: 'models', kind: 'bool' },
  { key: 'modelPlanOverride', label: '手动指定套餐', desc: '留空按订阅自动识别；逐模型的「最低套餐 / 隐藏」覆盖在「模型」页的模型列表配置中编辑（modelPlanOverrides）。', tab: 'models', kind: 'enum', options: ['', 'go', 'goat', 'pro', 'provider', 'max'], labels: { '': '自动（按订阅识别）', go: 'Go', goat: 'GOAT', pro: 'Pro', provider: 'Provider', max: 'Max' } },
  { key: 'logLevel', label: '日志级别', desc: '低于该级别的日志不进入环形缓冲，也不写入 logFile。', tab: 'log', kind: 'enum', options: ['debug', 'info', 'warn', 'error'] },
  { key: 'logFile', label: '日志文件', desc: '同步追加写入，高负载下建议留空并收集 stdout。', tab: 'log', kind: 'string', wide: true },
  { key: 'requestLogMaxCount', label: '最多保留条数', desc: '请求记录（SQLite requests.db）最多保留的条数，超出时淘汰最旧记录；0 = 不限条数。', tab: 'records', kind: 'int', unit: '条' },
  { key: 'requestLogMaxMb', label: '数据库容量上限', desc: 'requests.db 的最大占用（MB），超出时按最旧记录开始淘汰直到不超过上限；0 = 不限容量。', tab: 'records', kind: 'int', unit: 'MB' },
  { key: 'requestLogBodyMaxKb', label: '正文捕获上限', desc: '每条请求的请求体 / 响应体各自最多保存的字节数（1–1024 KB），超出部分截断并标记。', tab: 'records', kind: 'int', unit: 'KB' },
  { key: 'updateCheckIntervalHours', label: '自动检查间隔', desc: '后台每隔多少小时检查一次 GitHub Release（默认 6）；0 = 关闭后台自动检查（仍可在上方手动检查）。', tab: 'update', kind: 'int', unit: '小时' },
  { key: 'autoUpdate', label: '自动更新', desc: '开启后，后台检查发现新版本会自动下载、校验 SHA-256、替换可执行文件并重启服务；重启后已登录用户会看到一次「已自动更新」提示。', tab: 'update', kind: 'bool' },
  { key: 'updateSnoozeMinutes', label: '延后提醒时间', desc: '更新弹窗点击「稍后提醒」后，经过多少分钟再次弹出提醒（默认 30）。', tab: 'update', kind: 'int', unit: '分钟' },
];
const TABS = [
  { key: 'basic', label: '基础' }, { key: 'upstream', label: '上游' }, { key: 'behavior', label: '请求行为' },
  { key: 'limits', label: '限额与超时' }, { key: 'access', label: '访问控制' }, { key: 'device', label: '设备指纹' }, { key: 'models', label: '模型目录' }, { key: 'log', label: '日志' }, { key: 'records', label: '请求记录' }, { key: 'update', label: '版本与更新' },
];

export default function SettingsPage() {
  const { token } = theme.useToken();
  const [snap, setSnap] = useState<ConfigSnapshot | null>(null);
  const [draft, setDraft] = useState<Record<string, unknown>>({});
  const [tab, setTab] = useState('basic');
  const [saving, setSaving] = useState(false);
  const [logStats, setLogStats] = useState<RequestLogStats | null>(null);
  const [msg, ctx] = message.useMessage();

  const loadStats = useCallback(async () => {
    try { setLogStats(await api.requestStats()); } catch { /* ignore */ }
  }, []);

  const load = useCallback(async () => {
    try { const s = await api.config(); setSnap(s); setDraft({ ...s.values }); } catch (e: any) { msg.error(e.message); }
    loadStats();
  }, [msg, loadStats]);
  useEffect(() => { load(); }, [load]);

  const isLocked = (f: FieldDef) => f.hint === 'env' || snap?.sources[f.key] === 'env';
  const dirtyKeys = useMemo(() => {
    if (!snap) return [] as string[];
    return F.filter((f) => {
      if (isLocked(f)) return false;
      const a = draft[f.key], b = snap.values[f.key];
      if (f.secret) return typeof a === 'string' && a !== '' && a !== b && !String(a).startsWith('••');
      return a !== b;
    }).map((f) => f.key);
  }, [draft, snap]);
  const dirtyByTab = useMemo(() => {
    const s = new Set<string>();
    for (const f of F) if (dirtyKeys.includes(f.key)) s.add(f.tab);
    return s;
  }, [dirtyKeys]);

  const reset = () => { if (snap) setDraft({ ...snap.values }); };
  useEffect(() => { if (tab === 'records') loadStats(); }, [tab, loadStats]);
  const save = async () => {
    if (!snap) return;
    const patch: Record<string, unknown> = {};
    for (const k of dirtyKeys) patch[k] = draft[k];
    if (!Object.keys(patch).length) return;
    const doSave = async () => {
      setSaving(true);
      try {
        const r = await api.saveConfig(patch);
        if (r.ok) {
          const bits = [`已保存并生效 ${Object.keys(r.applied).length} 项`];
          if (r.restartRequired.length) bits.push(`需重启：${r.restartRequired.join('、')}`);
          if (r.fingerprintChanged) bits.push('指纹盐/项目目录已变更，设备指纹将重新派生');
          msg.success(bits.join('；'));
          if (r.rejected && Object.keys(r.rejected).length) msg.warning(`拒绝：${Object.entries(r.rejected).map(([k, v]) => `${k}（${v}）`).join('、')}`);
          await load();
        } else {
          msg.error(`未保存：${Object.entries(r.rejected).map(([k, v]) => `${k}（${v}）`).join('、')}`);
        }
      } catch (e: any) { msg.error(e.message || '保存失败'); } finally { setSaving(false); }
    };
    if (dirtyKeys.includes('fingerprintSalt') || dirtyKeys.includes('deviceProjectDir')) {
      Modal.confirm({
        title: '修改设备指纹设置？',
        content: '保存后全部密钥将重新派生设备指纹：现有密钥的设备身份会变化。确定继续？',
        okText: '保存并生效', cancelText: '取消', onOk: doSave,
      });
    } else doSave();
  };

  const randomSalt = () => {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    setDraft((d) => ({ ...d, fingerprintSalt: hex }));
    setTab('device');
  };

  const renderField = (f: FieldDef) => {
    const locked = isLocked(f);
    const val = draft[f.key];
    const dirty = dirtyKeys.includes(f.key);
    const set = (v: unknown) => setDraft((d) => ({ ...d, [f.key]: v }));
    const isSalt = f.key === 'fingerprintSalt';
    const isSaltMasked = isSalt && typeof val === 'string' && val.startsWith('••');
    let ctl: React.ReactNode;
    if (f.kind === 'bool') ctl = <Switch checked={!!val} disabled={locked} onChange={(c) => set(c)} />;
    else if (f.kind === 'enum') ctl = <Select value={val as string} disabled={locked} options={(f.options || []).map((o) => ({ label: f.labels?.[o] ?? o, value: o }))} onChange={(v) => set(v)} style={{ width: 280 }} />;
    else if (f.kind === 'int' || f.kind === 'number') ctl = <InputNumber value={val as number} disabled={locked} onChange={(v) => set(v)} style={{ width: 180 }} />;
    else if (f.secret) {
      if (isSalt) {
        ctl = (
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <Input.Password value={isSaltMasked ? String(val) : String(val ?? '')} disabled={locked} onChange={(e) => set(e.target.value)} style={{ width: 360 }} placeholder="留空或已设置（••••）时可点「随机生成」" iconRender={(vis) => (vis ? <EyeTwoTone /> : <EyeInvisibleOutlined />)} />
            <Button icon={<ThunderboltOutlined />} onClick={randomSalt} disabled={locked}>随机生成</Button>
          </div>
        );
      } else {
        ctl = <Input.Password value={String(val ?? '')} disabled={locked} onChange={(e) => set(e.target.value)} style={{ width: 360 }} placeholder="留空 = 不修改" autoComplete="new-password" />;
      }
    } else ctl = <Input value={String(val ?? '')} disabled={locked} onChange={(e) => set(e.target.value)} style={{ width: f.wide ? 360 : 280 }} />;
    return (
      <div key={f.key} style={{ display: 'grid', gridTemplateColumns: '260px minmax(0,1fr)', gap: 24, padding: '14px 0', borderBottom: '1px solid rgba(5,5,5,.06)' }}>
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', fontSize: 14 }}>
            {f.label} <span style={{ fontFamily: 'monospace', fontSize: 11, color: 'token.colorTextTertiary' }}>{f.key}</span>
            {locked && <Tag color="default" style={{ marginInlineEnd: 0 }}>环境变量</Tag>}
            {f.hint === 'restart' && <Tag color="orange" style={{ marginInlineEnd: 0 }}>需重启</Tag>}
          </div>
          <div style={{ fontSize: 12, color: 'token.colorTextTertiary', marginTop: 2, lineHeight: '18px' }}>{locked ? `${f.desc}（由环境变量 ${envNameOf(f.key)} 覆写，界面只读）` : f.desc}</div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', minHeight: 32 }}>
          <span style={{ borderColor: dirty ? '#1677ff' : undefined, borderRadius: 6 }}>{ctl}</span>
          {f.unit && <span style={{ fontFamily: 'monospace', fontSize: 12, color: 'token.colorTextTertiary' }}>{f.unit}</span>}
          {dirty && <span style={{ color: '#1677ff', fontSize: 12 }}>未保存（原 {f.secret ? '••' : String(snap?.values[f.key] ?? '∅')}）</span>}
        </div>
      </div>
    );
  };

  if (!snap) return <Card variant="borderless" loading styles={{ body: { padding: 24 } }} />;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {ctx}
      <UpdateCard />
      <Alert type="info" showIcon title={<span>保存后立即写入 <span style={{ fontFamily: 'monospace' }}>config.json</span> 并热生效；带「需重启」标记的字段在下次启动时生效，带「环境变量」标记的字段由环境变量覆写、界面只读。修改指纹盐或伪造项目目录会使全部密钥重新派生设备指纹。</span>} />
      <Tabs activeKey={tab} onChange={setTab} items={TABS.map((t) => ({ key: t.key, label: <span>{t.label}{dirtyByTab.has(t.key) && <span style={{ display: 'inline-block', width: 6, height: 6, borderRadius: '50%', background: '#1677ff', marginLeft: 6, verticalAlign: 'middle' }} />}</span> }))} />
      {tab === 'records' && (
        <Card variant="borderless" styles={{ body: { padding: '16px 24px' } }} data-testid="request-log-stats">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', marginBottom: 10 }}>
            <div style={{ fontSize: 14, fontWeight: 500 }}>当前占用</div>
            <Button size="small" icon={<ReloadOutlined />} onClick={loadStats}>刷新</Button>
          </div>
          {!logStats ? (
            <div style={{ fontSize: 12, color: 'token.colorTextTertiary' }}>加载中…</div>
          ) : (
            <>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '12px 24px', fontSize: 13 }}>
                <div><span style={{ color: 'token.colorTextTertiary' }}>记录条数：</span><b>{fmtNum(logStats.count)}</b>{logStats.maxCount > 0 ? <span style={{ color: 'token.colorTextTertiary' }}> / 上限 {fmtNum(logStats.maxCount)} 条</span> : <span style={{ color: 'token.colorTextTertiary' }}>（不限条数）</span>}</div>
                <div><span style={{ color: 'token.colorTextTertiary' }}>数据库占用：</span><b>{fmtBytes(logStats.dbBytes + logStats.walBytes)}</b>{logStats.maxMb > 0 ? <span style={{ color: 'token.colorTextTertiary' }}> / 上限 {fmtNum(logStats.maxMb)} MB</span> : <span style={{ color: 'token.colorTextTertiary' }}>（不限容量）</span>}</div>
                <div><span style={{ color: 'token.colorTextTertiary' }}>正文捕获上限：</span><b>{fmtNum(logStats.bodyMaxKb)} KB</b></div>
                <div><span style={{ color: 'token.colorTextTertiary' }}>时间范围：</span>{logStats.oldestTs ? <span>{fmtDateTime(logStats.oldestTs)} ~ {fmtDateTime(logStats.newestTs)}</span> : '—'}</div>
              </div>
              <div style={{ marginTop: 10, fontSize: 12, color: 'token.colorTextTertiary', wordBreak: 'break-all' }}>
                存储：SQLite · <span style={{ fontFamily: 'monospace' }}>{logStats.path || '—'}</span>
                {!logStats.available && <Tag color="red" style={{ marginLeft: 8 }}>数据库不可用，当前仅内存记录</Tag>}
                {logStats.maxMb > 0 && logStats.dbBytes > 0 && logStats.dbBytes > logStats.maxMb * 1024 * 1024 * 0.9 && <Tag color="orange" style={{ marginLeft: 8 }}>接近容量上限</Tag>}
              </div>
              <div style={{ marginTop: 6, fontSize: 12, color: 'token.colorTextTertiary' }}>保存限制后立即生效：条数 / 容量超出时从最旧的记录开始淘汰；正文捕获上限只影响之后的新请求。</div>
            </>
          )}
        </Card>
      )}
      <Card variant="borderless" styles={{ body: { padding: '6px 24px 2px' } }}>
        {F.filter((f) => f.tab === tab).map(renderField)}
      </Card>
      {dirtyKeys.length > 0 && (
        <div style={{ position: 'sticky', bottom: 0, background: token.colorBgContainer, borderTop: `1px solid ${token.colorSplit}`, padding: '12px 24px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', margin: '0 -24px -24px', borderRadius: 8 }}>
          <span style={{ fontSize: 13, color: 'token.colorTextSecondary' }}><span style={{ color: '#1677ff' }}>●</span> <b style={{ color: '#1677ff', fontWeight: 500 }}>{dirtyKeys.length} 项未保存</b>：{dirtyKeys.map((k) => `${F.find((f) => f.key === k)?.label}`).join(' · ')}</span>
          <span style={{ display: 'flex', gap: 8 }}><Button onClick={reset}>放弃更改</Button><Button type="primary" loading={saving} onClick={save}>保存并生效</Button></span>
        </div>
      )}
    </div>
  );
}

function fmtBytes(n?: number | null): string {
  if (n === null || n === undefined) return '—';
  if (n >= 1024 * 1024 * 1024) return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(2) + ' MB';
  if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
  return n + ' B';
}

function envNameOf(key: string): string {
  const m: Record<string, string> = { port: 'PORT', host: 'HOST', apiBase: 'CC_API_BASE', upstreamProxy: 'CC_UPSTREAM_PROXY', fingerprintSalt: 'CC_FINGERPRINT_SALT', deviceProjectDir: 'CC_DEVICE_PROJECT_DIR', zdr: 'CMD_ZDR', cliMode: 'CC_CLI_MODE', cliSessionMode: 'CC_CLI_SESSION_MODE', webSearch: 'CC_WEB_SEARCH', requireAccessKey: 'CC_REQUIRE_ACCESS_KEY', emptySystemPlaceholder: 'CC_EMPTY_SYSTEM_PLACEHOLDER', useProviderModels: 'CC_USE_PROVIDER_MODELS', modelPlanFilter: 'CC_MODEL_PLAN_FILTER', modelPlanOverride: 'CC_MODEL_PLAN_OVERRIDE', maxBodyMb: 'CC_MAX_BODY_MB', maxInflight: 'CC_MAX_INFLIGHT', streamIdleMs: 'CC_STREAM_IDLE_MS', nonstreamIdleMs: 'CC_NONSTREAM_IDLE_MS', firstTokenTimeoutMs: 'CC_FIRST_TOKEN_TIMEOUT_MS', upstreamRetryMax: 'CC_UPSTREAM_RETRY_MAX', upstreamRetryBaseMs: 'CC_UPSTREAM_RETRY_BASE_MS', clientDrainTimeoutMs: 'CC_CLIENT_DRAIN_TIMEOUT_MS', maxToolImageMb: 'CC_MAX_TOOL_IMAGE_MB', keepaliveTimeoutMs: 'CC_KEEPALIVE_TIMEOUT_MS', webSearchTimeoutMs: 'CC_WEB_SEARCH_TIMEOUT_MS', requestLogMaxCount: 'CC_REQUEST_LOG_MAX_COUNT', requestLogMaxMb: 'CC_REQUEST_LOG_MAX_MB', requestLogBodyMaxKb: 'CC_REQUEST_LOG_BODY_MAX_KB', updateCheckIntervalHours: 'CC_UPDATE_CHECK_INTERVAL_HOURS', autoUpdate: 'CC_AUTO_UPDATE', updateSnoozeMinutes: 'CC_UPDATE_SNOOZE_MINUTES', adminToken: 'CC_ADMIN_TOKEN' };
  return m[key] || key;
}
