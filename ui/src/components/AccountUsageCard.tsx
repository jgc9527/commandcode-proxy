import { Card, Tag, Tooltip, theme } from 'antd';
import { Link } from '@umijs/max';
import type { AccountSummary, AccountWindow } from '@/services/admin';
import { fmtDateTime, fmtNum } from '@/components/kit';

/** 美元金额：常规保留 2 位；非零小额保留到 4 位，避免显示成 $0.00 */
const fmtUsd = (v?: number | null): string => {
  const n = Number(v ?? 0);
  if (!Number.isFinite(n)) return '$0.00';
  const abs = Math.abs(n);
  if (abs > 0 && abs < 0.01) return '$' + n.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
  return '$' + n.toFixed(2);
};

/** 重置倒计时：<1 分钟显示「即将重置」，否则按天/小时/分钟取最大两级 */
const fmtResetIn = (resetAt?: number | null): string => {
  if (!resetAt || resetAt <= 0) return '';
  const diff = resetAt - Date.now();
  if (diff <= 0) return '即将重置';
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return '不到 1 分钟';
  const hours = Math.floor(mins / 60);
  const days = Math.floor(hours / 24);
  if (days >= 1) return `${days} 天 ${hours % 24} 小时`;
  if (hours >= 1) return `${hours} 小时 ${mins % 60} 分钟`;
  return `${mins} 分钟`;
};

const pctOf = (w: AccountWindow) => (w.cap > 0 ? (w.used / w.cap) * 100 : 0);

interface WindowItem {
  key: string;
  label: string;
  hint: string;
  w?: AccountWindow;
  missingText: string;
}

/** Command Code 账号用量卡：今日消费 + 5h / 一周 / 全部（月额度池）三个额度窗口的已用、上限、占比与重置时间 */
export const AccountUsageCard: React.FC<{ account?: AccountSummary | null }> = ({ account }) => {
  const { token } = theme.useToken();
  const credits = account?.credits;
  const today = account?.todayUsage;
  const items: WindowItem[] = [
    { key: 'fiveHour', label: '5h', hint: '5 小时滚动窗口', w: credits?.fiveHour, missingText: '未上报 5 小时窗口' },
    { key: 'weekly', label: '一周', hint: '每周滚动窗口', w: credits?.weekly, missingText: '未上报每周窗口' },
    { key: 'all', label: '全部', hint: '月额度池（月额度上限 − 剩余额度）', w: credits?.all, missingText: '月额度上限未上报（未知套餐或额度接口未返回）' },
  ];
  const planText = [account?.planName, account?.userName].filter(Boolean).join(' · ');

  return (
    <Card variant="borderless" styles={{ body: { padding: '20px 24px' } }} data-testid="account-usage">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16, gap: 12, flexWrap: 'wrap' }}>
        <h2 style={{ margin: 0, fontSize: 16, fontWeight: 600 }}>Command Code 账号用量</h2>
        <span style={{ fontSize: 12, color: token.colorTextTertiary }}>{planText || '官方用量与额度窗口 · 后台每 60 秒刷新'}</span>
      </div>

      {!account?.loggedIn ? (
        <div style={{ fontSize: 13, color: token.colorTextTertiary, lineHeight: '22px' }}>
          未绑定 Command Code 账号，<Link to="/account">去「账号」页绑定</Link> 后可查看今日消费与 5h / 一周 / 全部额度用量。
        </div>
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 24 }}>
          <div key="today" data-testid="account-today-spend" style={{ minWidth: 0 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8 }}>
              <Tooltip title="Command Code 官方用量：本地时间今日 00:00 起的消费金额">
                <span style={{ fontSize: 13, fontWeight: 500, color: token.colorTextSecondary }}>今日消费</span>
              </Tooltip>
              {today && (
                <span style={{ fontSize: 12, color: token.colorTextTertiary, fontVariantNumeric: 'tabular-nums' }}>
                  {fmtNum(today.totalCount)} 次请求
                </span>
              )}
            </div>
            {today ? (
              <>
                <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, marginTop: 4, flexWrap: 'wrap' }}>
                  <span style={{ fontSize: 24, lineHeight: '32px', fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>{fmtUsd(today.totalCost)}</span>
                  <span style={{ fontSize: 13, color: token.colorTextTertiary }}>今日累计</span>
                </div>
                {/* 今日消费没有额度上限，不画进度条，避免被误读为已用满 100%。 */}
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, marginTop: 19, fontSize: 12, color: token.colorTextTertiary, flexWrap: 'wrap' }}>
                  <span>官方计费口径</span>
                  {today.periodStart ? (
                    <Tooltip title={`统计起点：${fmtDateTime(today.periodStart)}`}>
                      <span>本地时间 00:00 起</span>
                    </Tooltip>
                  ) : (
                    <span>本地时间 00:00 起</span>
                  )}
                </div>
              </>
            ) : (
              <div style={{ marginTop: 8, fontSize: 12, color: token.colorTextTertiary, lineHeight: '20px' }}>暂未上报今日消费（后台每 60 秒刷新）</div>
            )}
          </div>
          {items.map(({ key, label, hint, w, missingText }) => {
            const pct = w ? pctOf(w) : 0;
            const barPct = Math.max(0, Math.min(100, pct));
            const exceeded = !!w?.exceeded || pct >= 100;
            const barColor = exceeded ? token.colorError : pct >= 80 ? token.colorWarning : token.colorPrimary;
            const resetIn = w ? fmtResetIn(w.resetAt) : '';
            const resetExact = w?.resetAt ? fmtDateTime(w.resetAt) : '';
            return (
              <div key={key} style={{ minWidth: 0 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8 }}>
                  <Tooltip title={hint}>
                    <span style={{ fontSize: 13, fontWeight: 500, color: token.colorTextSecondary }}>{label}</span>
                  </Tooltip>
                  {w ? (
                    <span style={{ fontSize: 12, color: exceeded ? token.colorError : token.colorTextTertiary, fontVariantNumeric: 'tabular-nums' }}>
                      {exceeded ? '已超限' : w.cap > 0 ? `${Math.round(pct)}%` : '—'}
                    </span>
                  ) : null}
                </div>
                {w ? (
                  <>
                    <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, marginTop: 4, flexWrap: 'wrap' }}>
                      <span style={{ fontSize: 24, lineHeight: '32px', fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>{fmtUsd(w.used)}</span>
                      <span style={{ fontSize: 13, color: token.colorTextTertiary, fontVariantNumeric: 'tabular-nums' }}>/ {w.cap > 0 ? fmtUsd(w.cap) : '不限'}</span>
                      {exceeded && <Tag color="error" style={{ marginInlineEnd: 0 }}>已超限</Tag>}
                    </div>
                    <div style={{ height: 5, borderRadius: 3, background: token.colorFillTertiary, marginTop: 8, overflow: 'hidden' }}>
                      <div style={{ width: `${barPct}%`, height: '100%', borderRadius: 3, background: barColor, transition: 'width .4s ease' }} />
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, marginTop: 6, fontSize: 12, color: token.colorTextTertiary, flexWrap: 'wrap' }}>
                      <span>{w.cap > 0 ? `已用 ${fmtUsd(w.used)} / 剩余 ${fmtUsd(Math.max(0, w.cap - w.used))}` : `已用 ${fmtUsd(w.used)}`}</span>
                      {resetIn && (
                        <Tooltip title={resetExact ? `重置时间：${resetExact}` : undefined}>
                          <span>{resetIn}后重置</span>
                        </Tooltip>
                      )}
                    </div>
                  </>
                ) : (
                  <div style={{ marginTop: 8, fontSize: 12, color: token.colorTextTertiary, lineHeight: '20px' }}>{missingText}</div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </Card>
  );
};

export default AccountUsageCard;
