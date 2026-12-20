import {
  LoginOutlined, KeyOutlined, EyeInvisibleOutlined, EyeTwoTone, DownOutlined, UpOutlined,
  MoreOutlined, ReloadOutlined, CopyOutlined, DisconnectOutlined, ExclamationCircleFilled,
} from '@ant-design/icons';
import { Alert, Button, Card, Descriptions, Dropdown, Input, Modal, Segmented, Tag, Tooltip, message, theme } from 'antd';
import type { InputRef } from 'antd';
import type { MenuProps } from 'antd';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, type AccountCredits, type AccountDetails, type AccountSummary, type AccountUsage, type AccountWindow } from '@/services/admin';
import { Mono, fmtAgo } from '@/components/kit';

const POPUP_FEATURES = 'popup=yes,width=520,height=720,menubar=no,toolbar=no,location=yes,resizable=yes,scrollbars=yes';
const POLL_INTERVAL_MS = 1000;
const ACCOUNT_FLOW_TIMEOUT_MS = 120 * 1000;
const AUTO_REFRESH_MS = 60 * 1000;

const SOURCE_LABEL: Record<string, string> = {
  browser: '浏览器授权登录',
  manual: '手动粘贴 API 密钥',
  config: 'config.json',
};

const TIER_COLORS: Record<string, string> = { go: 'green', goat: 'blue', pro: 'purple', provider: 'orange', max: 'red' };

interface PollState {
  state: string;
  cancelled: boolean;
  popup: Window | null;
  timer: number;
  deadline: number;
}

/** 登录失败 / 取消的用户可读文案（与后端 errCode 一一对应）。 */
function loginErrorMessage(code?: string, fallback?: string): string {
  switch (code) {
    case 'cancelled': return '登录已取消。';
    case 'denied': return '授权被拒绝，请重试或粘贴密钥。';
    case 'timeout': return '登录超时：未在 2 分钟内完成浏览器授权，请重试。';
    case 'invalid-key': return '获取到的密钥未通过校验（401），请重试或粘贴密钥。';
    case 'network': return '无法连接 Command Code 校验密钥，请检查网络后重试。';
    case 'unavailable': return '登录失败：服务暂时不可用或密钥无法保存，请稍后重试。';
    case 'expired': return '登录请求已过期，请重试。';
    default: return fallback || '登录失败，请重试或粘贴密钥。';
  }
}

function money(v: number | null | undefined, exact = false): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  if (exact && Math.abs(v) > 0 && Math.abs(v) < 0.01) return '$' + v.toFixed(4);
  return '$' + v.toFixed(2);
}

function compact(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '0';
  const abs = Math.abs(n);
  if (abs < 1000) return String(Math.round(n));
  if (abs >= 1e9) return (n / 1e9).toFixed(1).replace(/\.0$/, '') + 'B';
  if (abs >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
  return (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'K';
}

function dateOnly(ms: number): string {
  const d = new Date(ms);
  return d.getFullYear() + '/' + (d.getMonth() + 1) + '/' + d.getDate();
}

function shortReset(ms: number): string {
  if (!ms || ms <= 0) return '';
  const d = new Date(ms);
  const p = (x: number) => String(x).padStart(2, '0');
  return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

function rateText(v: number): string {
  if (!Number.isFinite(v)) return '0';
  return String(Number(v.toFixed(2)));
}

function blockedTitle(code: string): string {
  switch (code) {
    case 'invalid-key': return 'API 密钥无效或已过期';
    case 'service-unavailable': return 'Command Code 服务暂时不可用';
    case 'network': return '无法连接 Command Code 服务';
    case 'invalid-response': return 'Command Code 响应无法读取';
    default: return '账号详情获取失败';
  }
}

function blockedHint(code: string): string {
  switch (code) {
    case 'invalid-key': return '服务端拒绝了全部请求（401）。请检查密钥，或到 commandcode.ai 控制台重新生成后重新绑定。';
    case 'service-unavailable': return '服务端返回了错误（5xx），稍后点击刷新重试。';
    case 'network': return '所有请求都没有到达服务端。请检查网络连接、上游代理或服务地址。';
    case 'invalid-response': return '已收到响应，但正文不是可解析的 JSON，请稍后重试。';
    default: return '请稍后点击刷新重试。';
  }
}

/**
 * 「账号」页：Command Code 账号详情（身份 / 套餐 / 额度 / 用量）+ 绑定（浏览器授权 / 粘贴 API 密钥）。
 * 控制台登录只认管理令牌；这里的账号密钥仅保存到 config.json 的 apiKey，
 * 在代理请求未携带 Authorization / x-api-key 时作为兜底。
 */
export default function AccountPage() {
  const { token } = theme.useToken();
  const [summary, setSummary] = useState<AccountSummary | null>(null);
  const [details, setDetails] = useState<AccountDetails | null>(null);
  const [loading, setLoading] = useState(false);
  const [detailsLoading, setDetailsLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [authUrl, setAuthUrl] = useState('');
  const [callbackPort, setCallbackPort] = useState<number | null>(null);
  const [apiKeyValue, setApiKeyValue] = useState('');
  const [apiKeyErr, setApiKeyErr] = useState('');
  const [bindErr, setBindErr] = useState('');
  const [collapsed, setCollapsed] = useState(false);
  const [scope, setScope] = useState<'today' | 'period'>('today');
  const [msg, ctx] = message.useMessage();
  const pollRef = useRef<PollState | null>(null);
  const tickRef = useRef<() => void>(() => {});
  const apiKeyRef = useRef<InputRef | null>(null);

  const loadDetails = useCallback(async (refresh = false, silent = false) => {
    if (!silent) setDetailsLoading(true);
    try { setDetails(await api.accountDetails(refresh)); } catch { /* 忽略：下次刷新重试 */ } finally { if (!silent) setDetailsLoading(false); }
  }, []);

  const refreshAll = useCallback(async (force = false) => {
    setLoading(true);
    try {
      const s = await api.account();
      setSummary(s);
      if (s.loggedIn) await loadDetails(force); else setDetails(null);
    } catch { /* 401 由全局 onPageChange 处理 */ } finally { setLoading(false); }
  }, [loadDetails]);

  useEffect(() => { refreshAll(); }, [refreshAll]);

  // 页面可见时每 60s 静默刷新账号详情
  useEffect(() => {
    if (!summary?.loggedIn) return;
    const timer = window.setInterval(() => { if (document.visibilityState === 'visible') loadDetails(false, true); }, AUTO_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [summary?.loggedIn, loadDetails]);

  const stopPolling = useCallback(() => {
    const p = pollRef.current;
    if (p) {
      p.cancelled = true;
      window.clearInterval(p.timer);
      pollRef.current = null;
    }
  }, []);

  useEffect(() => () => { stopPolling(); }, [stopPolling]);

  const finishBind = useCallback(async (label: string) => {
    stopPolling();
    setWaiting(false);
    setBindErr('');
    setBusy(true);
    try {
      const s = await api.account();
      setSummary(s);
      if (s.loggedIn) await loadDetails(true);
      msg.success(label);
    } catch (e: any) {
      msg.error(e?.message || '刷新账号状态失败');
    } finally {
      setBusy(false);
    }
  }, [loadDetails, msg, stopPolling]);

  tickRef.current = () => {
    const cur = pollRef.current;
    if (!cur || cur.cancelled) return;
    if (Date.now() > cur.deadline) {
      stopPolling();
      setWaiting(false);
      setBindErr(loginErrorMessage('expired'));
      return;
    }
    api.accountStatus(cur.state).then(async (res) => {
      if (cur.cancelled || pollRef.current !== cur) return;
      if (res.status === 'ok') {
        try { cur.popup?.close(); } catch { /* ignore */ }
        await finishBind('Command Code 账号已绑定');
        return;
      }
      if (res.status === 'error') {
        stopPolling();
        setWaiting(false);
        setBindErr(loginErrorMessage(res.errCode, res.error));
        return;
      }
      if (res.status === 'expired') {
        stopPolling();
        setWaiting(false);
        setBindErr(loginErrorMessage(res.errCode || 'expired', res.error));
      }
    }).catch(() => { /* 网络抖动：继续轮询 */ });
  };

  // 回到本页（弹窗关闭 / 切回标签页）时立即检查一次状态；兼容回调页 postMessage
  useEffect(() => {
    if (!waiting) return;
    const onFocus = () => tickRef.current();
    const onVisible = () => { if (document.visibilityState === 'visible') tickRef.current(); };
    const onMessage = (ev: MessageEvent) => {
      if (ev.origin !== window.location.origin) return;
      if (ev.data && (ev.data as any).type === 'ccp-account-login') tickRef.current();
    };
    window.addEventListener('focus', onFocus);
    window.addEventListener('message', onMessage);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('message', onMessage);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [waiting]);

  const beginPolling = (state: string, popup: Window | null, expiresInMs: number) => {
    stopPolling();
    const entry: PollState = {
      state, cancelled: false, popup, timer: 0,
      deadline: Date.now() + (expiresInMs > 0 ? expiresInMs : ACCOUNT_FLOW_TIMEOUT_MS),
    };
    pollRef.current = entry;
    entry.timer = window.setInterval(() => tickRef.current(), POLL_INTERVAL_MS);
  };

  const startBrowserBind = async () => {
    if (busy || waiting) return;
    setBindErr('');
    // 先在点击手势内同步开窗（避免 await 之后被浏览器拦截弹窗），拿到地址后再导航
    let popup: Window | null = null;
    try { popup = window.open('about:blank', 'ccp-account-bind', POPUP_FEATURES); } catch { popup = null; }
    let started: { state: string; authUrl: string; expiresInMs: number; callbackPort?: number };
    try {
      started = await api.accountStart();
    } catch (err: any) {
      try { popup?.close(); } catch { /* ignore */ }
      setBindErr(err?.message || '无法发起账号登录，请检查服务是否可用。');
      return;
    }
    setAuthUrl(started.authUrl);
    setCallbackPort(started.callbackPort ?? null);
    if (popup && !popup.closed) {
      try { popup.location.href = started.authUrl; popup.focus(); } catch { /* ignore */ }
    } else {
      // 弹窗被拦截：当前页跳转到 commandcode.ai；界面始终保留手动入口
      setBindErr('弹窗被浏览器拦截，请点击下方「打开授权页面」手动继续。');
    }
    setWaiting(true);
    beginPolling(started.state, popup, started.expiresInMs);
  };

  const reopenAuthPage = () => {
    if (!authUrl || busy) return;
    let w: Window | null = null;
    try { w = window.open(authUrl, 'ccp-account-bind', POPUP_FEATURES); } catch { w = null; }
    if (w) {
      try { w.focus(); } catch { /* ignore */ }
      if (pollRef.current) pollRef.current.popup = w;
    }
  };

  const cancelBind = () => {
    const cur = pollRef.current;
    stopPolling();
    try { cur?.popup?.close(); } catch { /* ignore */ }
    setWaiting(false);
    if (cur?.state) { api.accountCancel(cur.state).catch(() => { /* ignore */ }); }
    setBindErr(loginErrorMessage('cancelled'));
  };

  const submitApiKey = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (busy || waiting) return;
    const v = apiKeyValue.trim();
    if (!v) { setApiKeyErr('请输入 API 密钥。'); apiKeyRef.current?.focus(); return; }
    setBusy(true);
    setApiKeyErr('');
    try {
      await api.accountToken(v);
      setApiKeyValue('');
      setBindErr('');
      await refreshAll(true);
      msg.success('Command Code 账号已绑定');
    } catch (err: any) {
      setApiKeyErr(err?.message || 'API 密钥验证失败。');
    } finally {
      setBusy(false);
    }
  };

  const unlink = () => {
    Modal.confirm({
      title: '解除 Command Code 账号绑定？',
      content: '将清除 config.json 中保存的 apiKey；之后未携带密钥的请求会被拒绝。',
      okText: '解除绑定', cancelText: '取消', okButtonProps: { danger: true },
      onOk: async () => {
        setBusy(true);
        try {
          await api.accountUnlink();
          setDetails(null);
          setBindErr('');
          await refreshAll(true);
          msg.success('已解除绑定');
        } catch (e: any) {
          msg.error(e?.message || '解除绑定失败');
        } finally {
          setBusy(false);
        }
      },
    });
  };

  const menuItems: MenuProps['items'] = useMemo(() => [
    { key: 'refresh', icon: <ReloadOutlined spin={detailsLoading} />, label: '刷新' },
    { key: 'copy', icon: <CopyOutlined />, label: '复制账号 ID', disabled: !details?.account?.id },
    { type: 'divider' as const },
    { key: 'unlink', icon: <DisconnectOutlined />, label: '解除绑定', danger: true, disabled: !summary?.loggedIn },
  ], [details?.account?.id, detailsLoading, summary?.loggedIn]);

  const onMenuClick: MenuProps['onClick'] = ({ key }) => {
    if (key === 'refresh') refreshAll(true);
    else if (key === 'copy' && details?.account?.id) navigator.clipboard?.writeText(details.account.id).then(() => msg.success('已复制账号 ID')).catch(() => {});
    else if (key === 'unlink') unlink();
  };

  const loggedIn = !!summary?.loggedIn;
  const accountId = details?.account?.id || summary?.userId || '';
  const plan = details?.plan;
  const credits = details?.credits;
  const usage = details?.usage;
  const todayUsage = details?.todayUsage;
  const planName = plan?.name || summary?.planName || '';
  const planTier = plan?.tier || summary?.planTier || '';
  const planStatus = plan?.status && plan.status !== 'active' ? plan.status : '';
  const failures = details?.failures || [];
  const blocked = details?.blocked || '';
  const hasFacts = !!(credits || usage || todayUsage || plan);

  const activeScope: 'today' | 'period' = todayUsage && scope === 'today' ? 'today' : (usage ? 'period' : 'today');
  const activeUsage: AccountUsage | undefined = activeScope === 'today' ? todayUsage : usage;

  const periodStart = plan?.currentPeriodStart || 0;
  const periodEnd = plan?.currentPeriodEnd || 0;
  const rangeConfirmed = !!(usage?.periodStart && periodStart > 0 && usage.periodStart === periodStart && periodEnd > periodStart);
  const periodRange = rangeConfirmed ? dateOnly(periodStart) + ' – ' + dateOnly(periodEnd) : '';
  const periodTail = planStatus ? ' · 套餐状态 ' + planStatus : '';

  const balanceLabel = credits
    ? '月额度剩余' + (periodRange ? ' · ' + periodRange : periodEnd > 0 ? ' · 账期截止 ' + dateOnly(periodEnd) : '') + periodTail
    : (periodRange ? '官方账期用量 · ' + periodRange : periodEnd > 0 ? '账期截止 ' + dateOnly(periodEnd) + periodTail : periodTail.replace(/^ · /, ''));

  const monthlyKnown = credits?.monthlyReported !== false;
  const monthlyValue = credits?.monthlyCredits ?? 0;
  const depleted = !!credits && monthlyKnown && monthlyValue <= 0;

  const windows: { label: string; w: AccountWindow }[] = [];
  if (credits?.fiveHour) windows.push({ label: '5 小时窗口', w: credits.fiveHour });
  if (credits?.weekly) windows.push({ label: '每周窗口', w: credits.weekly });

  const isLoopbackHost = (() => {
    const h = window.location.hostname;
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
  })();

  const binding = details?.binding || {};
  const sourceLabel = SOURCE_LABEL[binding.source || summary?.source || ''] || binding.source || summary?.source || '—';

  const dotColor = loggedIn ? '#52c41a' : token.colorTextQuaternary;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
      {ctx}

      {/* ── 账号详情卡（默认账户 / 套餐 / 额度 / 用量） ── */}
      <Card variant="borderless" styles={{ body: { padding: '16px 20px 20px' } }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', minHeight: 32 }}>
          <span style={{ width: 8, height: 8, borderRadius: '50%', background: dotColor, display: 'inline-block', flex: 'none' }} />
          <span style={{ fontSize: 15, fontWeight: 600 }}>默认账户</span>
          {accountId && <Mono style={{ color: token.colorTextSecondary }}>{accountId}</Mono>}
          {planName && (
            <Tag color={TIER_COLORS[planTier] || 'default'} style={{ marginInlineEnd: 0 }}>
              {planName}
              {plan?.source === 'override' ? ' · 手动' : ''}
            </Tag>
          )}
          {!loggedIn && <span style={{ fontSize: 12, color: token.colorTextTertiary }}>未绑定</span>}
          <span style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 2 }}>
            <Button
              type="text" size="small" aria-label={collapsed ? '展开账号详情' : '收起账号详情'}
              icon={collapsed ? <DownOutlined /> : <UpOutlined />}
              onClick={() => setCollapsed((v) => !v)}
            />
            <Dropdown menu={{ items: menuItems, onClick: onMenuClick }} trigger={['click']} placement="bottomRight">
              <Button type="text" size="small" aria-label="更多账号操作" icon={<MoreOutlined />} loading={busy && !waiting} />
            </Dropdown>
          </span>
        </div>

        {!collapsed && (
          <div style={{ marginTop: 12 }}>
            {bindErr && (
              <Alert
                type="error" showIcon role="alert" style={{ marginBottom: 12 }}
                icon={<ExclamationCircleFilled />} title={bindErr}
              />
            )}
            {loggedIn && blocked && (
              <Alert
                type="error" showIcon style={{ marginBottom: 12 }}
                title={blockedTitle(blocked)}
                description={<span>{blockedHint(blocked)}{failures.length > 0 && <span style={{ display: 'block', marginTop: 4, opacity: 0.75, fontSize: 12 }} title={failures.join('; ')}>{failures.join(' · ')}</span>}</span>}
              />
            )}
            {loggedIn && !blocked && failures.length > 0 && (
              <div style={{ marginBottom: 12, fontSize: 12, color: '#d46b08' }} title={failures.join('; ')}>
                部分端点数据不可用（{failures.length} 项）：{failures.join(' · ')}
              </div>
            )}

            {!loggedIn ? (
              <div style={{ fontSize: 13, lineHeight: '22px', color: token.colorTextSecondary }}>
                还没有绑定 Command Code 账号。绑定后，未在请求头携带 API 密钥的代理请求会自动使用该账号的密钥，这里会显示套餐、额度与用量。
              </div>
            ) : !hasFacts && !blocked ? (
              <div style={{ fontSize: 13, color: token.colorTextTertiary, padding: '16px 0' }}>正在获取账户用量…</div>
            ) : (
              <>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', marginTop: 4 }}>
                  {/* 左：月额度剩余 */}
                  <div style={{ padding: '6px 24px 6px 0', minWidth: 0 }}>
                    <div style={{ fontSize: 12, color: token.colorTextTertiary, lineHeight: '20px' }}>{balanceLabel || '月额度剩余'}</div>
                    <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, marginTop: 4 }}>
                      <span style={{ fontSize: 30, fontWeight: 600, lineHeight: '38px', fontVariantNumeric: 'tabular-nums' }}>
                        {credits ? (monthlyKnown ? money(Math.max(0, monthlyValue)) : '—') : '—'}
                      </span>
                      {depleted && <Tag color="error" style={{ marginInlineEnd: 0 }}>已用尽</Tag>}
                    </div>
                    <div style={{ fontSize: 12, color: token.colorTextTertiary, marginTop: 2 }}>
                      {credits ? (
                        <>已购 {credits.purchasedReported === false ? '—' : money(credits.purchasedCredits)} · 赠送 {credits.freeReported === false ? '—' : money(credits.freeCredits)}</>
                      ) : '额度接口未返回数据'}
                    </div>
                    {planStatus && credits && (
                      <div style={{ fontSize: 12, color: '#d46b08', marginTop: 4 }}>套餐状态：{planStatus}</div>
                    )}
                    {depleted && (
                      <div role="status" style={{ fontSize: 12, color: '#d46b08', marginTop: 4 }}>月额度已用完，已购与赠送余额将无法使用。</div>
                    )}
                  </div>

                  {/* 右：今日花费 / 本账期 */}
                  <div style={{ padding: '6px 0 6px 24px', borderLeft: '1px solid ' + token.colorBorderSecondary, minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                      <span style={{ fontSize: 12, color: token.colorTextTertiary }}>{activeScope === 'today' ? '今日花费' : '本账期花费'}</span>
                      <Segmented
                        size="small"
                        value={activeScope}
                        onChange={(v) => setScope(v as 'today' | 'period')}
                        options={[
                          { label: '今日', value: 'today', disabled: !todayUsage },
                          { label: '本账期', value: 'period', disabled: !usage },
                        ]}
                      />
                    </div>
                    {activeUsage ? (
                      <>
                        <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, marginTop: 4 }}>
                          <span style={{ fontSize: 30, fontWeight: 600, lineHeight: '38px', fontVariantNumeric: 'tabular-nums' }}>{money(activeUsage.totalCost, true)}</span>
                          <span style={{ fontSize: 12, color: token.colorTextTertiary }}>{compact(activeUsage.totalTokensIn + activeUsage.totalTokensOut)} tok</span>
                        </div>
                        <Tooltip title={'成功 ' + activeUsage.completedCount + ' · 失败 ' + activeUsage.failedCount}>
                          <div style={{ fontSize: 12, color: token.colorTextTertiary, marginTop: 2 }}>
                            {compact(activeUsage.totalCount)} 请求 · {rateText(activeUsage.successRate)}% · {compact(activeUsage.totalTokensIn)} 入 / {compact(activeUsage.totalTokensOut)} 出
                          </div>
                        </Tooltip>
                      </>
                    ) : (
                      <div style={{ fontSize: 12, color: token.colorTextTertiary, marginTop: 14 }}>用量接口未返回数据</div>
                    )}
                  </div>
                </div>

                {windows.length > 0 && (
                  <div style={{ marginTop: 16, display: 'flex', flexDirection: 'column', gap: 12 }}>
                    {windows.map(({ label, w }) => {
                      const pct = w.cap > 0 ? (w.used / w.cap) * 100 : 0;
                      const barPct = Math.max(0, Math.min(100, pct));
                      const reset = shortReset(w.resetAt);
                      return (
                        <div key={label}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, lineHeight: '20px', flexWrap: 'wrap' }}>
                            <span style={{ color: token.colorTextSecondary, minWidth: 72 }}>{label}</span>
                            <span style={{ fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>{money(w.used)}{w.cap > 0 ? ' / ' + money(w.cap) : ' / 不限'}</span>
                            {w.exceeded && <Tag color="error" style={{ marginInlineEnd: 0 }}>已超限</Tag>}
                            {w.cap > 0 && !w.exceeded && <span style={{ color: token.colorTextQuaternary }}>{Math.round(pct)}%</span>}
                            <span style={{ marginLeft: 'auto', color: token.colorTextTertiary }}>{reset ? '重置于 ' + reset : ''}</span>
                          </div>
                          <div style={{ height: 4, borderRadius: 2, background: token.colorFillTertiary, marginTop: 6, overflow: 'hidden' }}>
                            <div style={{ width: barPct + '%', height: '100%', borderRadius: 2, background: w.exceeded ? token.colorError : (barPct >= 80 ? token.colorWarning : token.colorPrimary), transition: 'width .3s' }} />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                <div style={{ marginTop: 14, fontSize: 12, color: token.colorTextQuaternary, display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                  <span>更新于 {details?.fetchedAt ? new Date(details.fetchedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—'}</span>
                  {plan?.planId && <span>订阅 planId：{plan.planId}</span>}
                  {credits && (credits.purchasedCredits + credits.freeCredits) > 0 && <span>按需余额生效：全部模型可见</span>}
                </div>
              </>
            )}

            {loggedIn && (
              <div style={{ marginTop: 16, borderTop: '1px solid ' + token.colorBorderSecondary, paddingTop: 14 }}>
                <Descriptions
                  column={{ xs: 1, sm: 2, lg: 3 }} size="small"
                  title={<span style={{ fontSize: 13, fontWeight: 500, color: token.colorTextSecondary }}>密钥与绑定信息</span>}
                  items={[
                    { key: 'user', label: '用户', children: details?.account?.userName || details?.account?.name || summary?.userName || binding.userName || '—' },
                    { key: 'uid', label: '用户 ID', children: summary?.userId ? <Mono>{summary.userId}</Mono> : '—' },
                    { key: 'key', label: 'API 密钥', children: (binding.keyMask || summary?.keyMask) ? <Mono>{binding.keyMask || summary?.keyMask}</Mono> : '—' },
                    { key: 'keyName', label: '密钥名称', children: summary?.keyName || binding.keyName || '—' },
                    { key: 'source', label: '绑定方式', children: sourceLabel },
                    { key: 'at', label: '绑定时间', children: summary?.authenticatedAt ? fmtAgo(Date.parse(summary.authenticatedAt)) : '—' },
                  ]}
                />
                <div style={{ marginTop: 10, fontSize: 12, color: token.colorTextTertiary, lineHeight: '20px' }}>
                  密钥保存在本机 <span style={{ fontFamily: 'monospace' }}>config.json</span> 的 <span style={{ fontFamily: 'monospace' }}>apiKey</span>，仅在代理请求未携带 <span style={{ fontFamily: 'monospace' }}>Authorization</span> / <span style={{ fontFamily: 'monospace' }}>x-api-key</span> 时作为兜底；请求头里的密钥始终优先。
                </div>
                <div style={{ marginTop: 12, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <Button icon={<ReloadOutlined spin={detailsLoading || loading} />} onClick={() => refreshAll(true)} loading={loading || detailsLoading}>刷新</Button>
                  <Button danger onClick={unlink} loading={busy && !waiting}>解除绑定</Button>
                </div>
              </div>
            )}
          </div>
        )}
      </Card>

      {/* ── 绑定账号 ── */}
      <Card variant="borderless" styles={{ body: { padding: '20px 24px' } }}>
        <h2 style={{ margin: '0 0 6px', fontSize: 16, fontWeight: 600 }}>绑定账号</h2>
        <div style={{ fontSize: 12, color: token.colorTextTertiary, marginBottom: 16 }}>两种方式任选其一；重新绑定会覆盖已保存的密钥。</div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 24 }}>
          <div>
            <div style={{ fontSize: 14, fontWeight: 500, marginBottom: 8 }}>浏览器授权</div>
            <div style={{ fontSize: 12, lineHeight: '20px', color: token.colorTextTertiary, marginBottom: 12 }}>
              在新窗口打开 commandcode.ai 登录页（与官方 CLI 同一授权入口）。控制台会在本机回环地址起一个临时回调服务接收授权结果，完成后自动保存密钥并刷新上方账号详情。
            </div>
            {!isLoopbackHost && (
              <div style={{ fontSize: 12, lineHeight: '20px', color: '#d46b08', marginBottom: 12 }}>
                Command Code 只接受本机回环回调：当前是通过 {window.location.host} 访问的，浏览器授权需在运行本服务的机器上用 localhost / 127.0.0.1 打开控制台；远程访问请使用右侧「粘贴 API 密钥」。
              </div>
            )}
            {!waiting ? (
              <Button type="primary" icon={<LoginOutlined />} loading={busy} onClick={startBrowserBind} disabled={loading}>使用 Command Code 账号登录</Button>
            ) : (
              <>
                <Button type="primary" icon={<LoginOutlined />} loading>等待浏览器完成登录…</Button>
                <div style={{ marginTop: 10, padding: '8px 12px', borderRadius: 8, background: token.colorFillTertiary, border: '1px solid ' + token.colorSplit, fontSize: 12, lineHeight: '20px', color: token.colorTextTertiary }}>
                  已在新窗口打开 commandcode.ai 登录页，完成授权后会自动返回并绑定。
                  {callbackPort ? <span style={{ marginLeft: 6 }}>本地回调端口：<Mono style={{ color: token.colorTextSecondary }}>{callbackPort}</Mono></span> : null}
                  <div style={{ marginTop: 4, display: 'flex', gap: 12 }}>
                    <a style={{ cursor: 'pointer', textDecoration: 'underline', color: token.colorTextSecondary }} onClick={reopenAuthPage}>打开授权页面</a>
                    <a style={{ cursor: 'pointer', textDecoration: 'underline', color: token.colorTextSecondary }} onClick={cancelBind}>取消</a>
                  </div>
                </div>
              </>
            )}
          </div>

          <div>
            <div style={{ fontSize: 14, fontWeight: 500, marginBottom: 8 }}>粘贴 API 密钥</div>
            <div style={{ fontSize: 12, lineHeight: '20px', color: token.colorTextTertiary, marginBottom: 12 }}>
              在 commandcode.ai/studio 创建以 <span style={{ fontFamily: 'monospace' }}>user_</span> 开头的密钥后粘贴；保存前会调用 <span style={{ fontFamily: 'monospace' }}>/v1/whoami</span> 校验。
            </div>
            <form onSubmit={submitApiKey} noValidate>
              <label htmlFor="accountApiKey" style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>API 密钥</label>
              <Input.Password
                ref={apiKeyRef}
                id="accountApiKey"
                size="large"
                variant="outlined"
                placeholder="user_xxxxxxxxx"
                prefix={<KeyOutlined style={{ color: token.colorTextQuaternary }} />}
                iconRender={(vis) => (vis ? <EyeTwoTone /> : <EyeInvisibleOutlined />)}
                value={apiKeyValue}
                status={apiKeyErr ? 'error' : undefined}
                autoComplete="off"
                spellCheck={false}
                onChange={(e) => { setApiKeyValue(e.target.value); if (apiKeyErr) setApiKeyErr(''); }}
                style={{ height: 40, fontSize: 14, borderRadius: 8 }}
              />
              {apiKeyErr && <div style={{ marginTop: 6, fontSize: 12, lineHeight: '20px', color: '#cf1322' }} role="alert">{apiKeyErr}</div>}
              <Button type="primary" htmlType="submit" loading={busy && !waiting} disabled={waiting} style={{ marginTop: 12 }}>验证并绑定</Button>
            </form>
          </div>
        </div>
      </Card>
    </div>
  );
}
