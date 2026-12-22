import React, { useCallback, useEffect, useRef } from 'react';
import { theme } from 'antd';
import type { Overview } from '@/services/admin';
import { fmtUptime } from './kit';
import { createRailFx, type LaneKey, type RailFx } from './railFx';

/**
 * 数据流信号轨（签名元素）：浅色细线 + 粒子流，无填充色块。
 * 三条协议 lane → 代理节点（外圈弧 = inflight / maxInflight）→ 主干 → 上游节点。
 * 线条由 SVG 绘制；叠在上面的 canvas 粒子层由 railFx 驱动 —— 每个请求是一颗粒子，
 * 沿「lane 曲线 → 汇流 → 代理 → 主干 → 上游」流动，失败请求以告警色闪烁。
 * 每个元素都绑定真实字段：rps / spark[60] / inflight / maxInflight / apiBase / version / models.count / retry / timeouts / uptime / rss。
 */
export interface RailEvent { id: string; protocol: string; outcome: string }

const laneOf = (protocol: string): LaneKey => (protocol === 'responses' ? 'responses' : protocol === 'messages' ? 'messages' : 'chat');

export const SignalRail: React.FC<{ ov?: Overview; port?: string; event?: RailEvent | null }> = ({ ov, port, event }) => {
  const { token } = theme.useToken();
  const v = {
    text1: token.colorTextHeading, text3: token.colorTextTertiary, split: token.colorSplit,
    bg: token.colorBgContainer, border: token.colorBorder, ok: token.colorSuccess, err: token.colorError,
  };
  const P = { chat: '#1677ff', responses: '#722ed1', messages: '#13c2c2', pulse: '#6294FA' };
  const rps = {
    chat: (ov?.spark.chat || []).slice(-1)[0] || 0,
    responses: (ov?.spark.responses || []).slice(-1)[0] || 0,
    messages: (ov?.spark.messages || []).slice(-1)[0] || 0,
  };
  // 用最近 60s 的每分钟总量换算 req/s：spark 是每秒桶（.byProto），这里直接用 Overview 的 rps 总量近似到各 lane 的瞬时值
  const laneRate = (arr?: number[]) => {
    const a = (arr || []).slice(-5);
    if (!a.length) return 0;
    return a.reduce((s, x) => s + x, 0) / 5;
  };
  const rate = { chat: laneRate(ov?.spark.chat), responses: laneRate(ov?.spark.responses), messages: laneRate(ov?.spark.messages) };
  const inflight = ov?.inflight ?? 0;
  const maxInflight = ov?.maxInflight ?? 0;
  const util = maxInflight > 0 ? Math.min(1, inflight / maxInflight) : 0;
  // 54px 圆环，周长 2πr = 339.3；从 12 点顺时针
  const C = 2 * Math.PI * 54;
  const arcLen = Math.max(0, util * C);
  const up = ov?.upstream;
  const upOk = up ? up.ok : true;
  const retrying = (ov?.retry?.rewinds || 0) > 0 && (ov?.retry?.rewinds || 0) !== (ov?.retry?.recovered || 0);
  const trunkColor = !upOk ? '#ff4d4f' : retrying ? '#faad14' : 'url(#trunk)';

  const lanes = [
    { key: 'chat', label: 'CHAT COMPLETIONS', path: '/v1/chat/completions', color: P.chat, y: 30 },
    { key: 'responses', label: 'RESPONSES', path: '/v1/responses', color: P.responses, y: 78 },
    { key: 'messages', label: 'MESSAGES', path: '/v1/messages', color: P.messages, y: 126 },
  ] as const;

  // 迷你 sparkline：把最近 60 桶中的 16 点折线画成 polyline
  const sparkPoints = (key: keyof typeof rps, y: number) => {
    const arr = (ov?.spark?.[key] || []).slice(-16);
    const max = Math.max(1, ...arr);
    const pts = arr.map((v, i) => `${196 + i * 6},${y + 7 - (v / max) * 14}`).join(' ');
    return pts || `196,${y + 7} 286,${y + 7}`;
  };

  // ── 粒子层：canvas 叠在 SVG 之上，与 viewBox 同坐标系 ──
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const fxRef = useRef<RailFx | null>(null);
  const rafRef = useRef(0);
  const visibleRef = useRef(true);
  const rateRef = useRef(rate);
  rateRef.current = rate;
  const inflightRef = useRef(inflight);
  inflightRef.current = inflight;
  const seenEventRef = useRef<string>('');

  const syncRates = useCallback(() => {
    const fx = fxRef.current;
    if (!fx) return;
    const r = rateRef.current;
    fx.setRates({ chat: r.chat, responses: r.responses, messages: r.messages }, inflightRef.current);
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap) return;
    const reduce = typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reduce) return; // 减少动效：只保留静态 SVG 线条
    const isDark = () => {
      try { return localStorage.getItem('ccp-theme') === 'dark'; } catch { return false; }
    };
    const fx = createRailFx({
      canvas,
      isDark,
      getSize: () => ({ width: wrap.clientWidth, height: wrap.clientHeight }),
    });
    if (!fx) return;
    fxRef.current = fx;
    syncRates();

    const t0 = performance.now();
    const loop = (now: number) => {
      if (visibleRef.current && !document.hidden) fx.render((now - t0) / 1000);
      rafRef.current = requestAnimationFrame(loop);
    };
    rafRef.current = requestAnimationFrame(loop);

    const onTheme = () => fx.refreshTheme();
    window.addEventListener('ccp-theme-change', onTheme);
    const io = typeof IntersectionObserver !== 'undefined'
      ? new IntersectionObserver((entries) => { visibleRef.current = entries.some((e) => e.isIntersecting); }, { threshold: 0.01 })
      : null;
    io?.observe(wrap);
    return () => {
      window.removeEventListener('ccp-theme-change', onTheme);
      io?.disconnect();
      cancelAnimationFrame(rafRef.current);
      fx.dispose();
      fxRef.current = null;
    };
  }, [syncRates]);

  // 速率 / 在途变化 → 传给粒子引擎
  useEffect(() => { syncRates(); }, [rate.chat, rate.responses, rate.messages, inflight, syncRates]);

  // 新请求事件 → 从对应通道放出一颗粒子。
  // 同一请求会有两条事件：开始时 outcome=pending（进行中），结束时 outcome=ok/error/…；
  // 用 id + outcome 作为去重键，两次都放粒子（开始 = 入口火花，结束 = 结果色火花）。
  useEffect(() => {
    if (!event || !fxRef.current) return;
    const key = `${event.id}:${event.outcome}`;
    if (seenEventRef.current === key) return;
    seenEventRef.current = key;
    const ok = event.outcome === 'pending' || event.outcome === 'ok' || event.outcome === 'retry_recovered' || event.outcome === 'aborted';
    fxRef.current.push(laneOf(event.protocol), ok);
  }, [event]);

  return (
    <section className="card rail" aria-label="数据流" style={{ background: v.bg, borderRadius: 8, padding: '18px 24px 0' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
        <h2 style={{ margin: 0, fontSize: 16, fontWeight: 600 }}>数据流</h2>
        <span style={{ fontSize: 12, color: v.text3 }}>近 60 秒 · 实时</span>
      </div>
      <div style={{ overflowX: 'auto', margin: '0 -4px' }}>
        <div ref={wrapRef} style={{ position: 'relative', minWidth: 660 }}>
          <svg viewBox="0 0 1000 164" style={{ display: 'block', width: '100%', height: 'auto' }} role="img" aria-label={`三条协议通道汇聚到代理节点，在途 ${inflight}，上限 ${maxInflight}；再经主干到达 ${up?.host || 'Command Code'} 上游`}>
            <defs>
              <linearGradient id="trunk" x1="758" y1="0" x2="808" y2="0" gradientUnits="userSpaceOnUse">
                <stop offset="0" stopColor="#1677ff" />
                <stop offset="1" stopColor="#722ed1" />
              </linearGradient>
              {/* 汇流曲线：从通道色渐隐到汇合点，粒子层叠在上面形成「流」 */}
              <linearGradient id="lane-chat" x1="372" y1="30" x2="648" y2="78" gradientUnits="userSpaceOnUse">
                <stop offset="0" stopColor={P.chat} stopOpacity=".7" />
                <stop offset="1" stopColor={P.chat} stopOpacity=".18" />
              </linearGradient>
              <linearGradient id="lane-resp" x1="372" y1="78" x2="648" y2="78" gradientUnits="userSpaceOnUse">
                <stop offset="0" stopColor={P.responses} stopOpacity=".7" />
                <stop offset="1" stopColor={P.responses} stopOpacity=".18" />
              </linearGradient>
              <linearGradient id="lane-msg" x1="372" y1="126" x2="648" y2="78" gradientUnits="userSpaceOnUse">
                <stop offset="0" stopColor={P.messages} stopOpacity=".7" />
                <stop offset="1" stopColor={P.messages} stopOpacity=".18" />
              </linearGradient>
              <radialGradient id="proxy-glow" cx="50%" cy="50%" r="50%">
                <stop offset="0" stopColor="#1677ff" stopOpacity=".10" />
                <stop offset="1" stopColor="#1677ff" stopOpacity="0" />
              </radialGradient>
            </defs>
            {/* 代理节点的柔光底 */}
            <circle cx="700" cy="78" r="78" fill="url(#proxy-glow)" />
            {/* 汇聚线 */}
            <path d="M372 30 C 470 30, 520 78, 648 78" fill="none" stroke="url(#lane-chat)" strokeWidth="1.4" />
            <path d="M372 78 L 648 78" fill="none" stroke="url(#lane-resp)" strokeWidth="1.4" />
            <path d="M372 126 C 470 126, 520 78, 648 78" fill="none" stroke="url(#lane-msg)" strokeWidth="1.4" />
            {lanes.map((l) => (
              <g key={l.key}>
                <circle cx="8" cy={l.y} r="3.5" fill={l.color} />
                <text x="20" y={l.y - 4} style={{ fontFamily: 'AlibabaSans, sans-serif', fontSize: 11, fontWeight: 600, letterSpacing: 1.6, fill: v.text1 }}>{l.label}</text>
                <text x="20" y={l.y + 12} style={{ fontFamily: 'monospace', fontSize: 11, fill: v.text3 }}>{l.path}</text>
                <polyline points={sparkPoints(l.key, l.y)} fill="none" stroke={l.color} strokeWidth="1.6" strokeLinejoin="round" strokeLinecap="round" />
                <text x="300" y={l.y + 5} style={{ fontFamily: 'monospace', fontSize: 15, fontWeight: 600, fill: v.text1, fontVariantNumeric: 'tabular-nums' }}>{rate[l.key].toFixed(1)}</text>
                <text x="334" y={l.y + 5} style={{ fontFamily: 'monospace', fontSize: 10, fill: v.text3 }}>req/s</text>
              </g>
            ))}
            {/* 代理节点：外圈轨道 + 进度弧（= inflight / 上限） */}
            <circle cx="700" cy="78" r="54" fill="none" stroke={v.split} strokeWidth="3" />
            <circle cx="700" cy="78" r="54" fill="none" stroke="#1677ff" strokeWidth="3" strokeLinecap="round"
              strokeDasharray={`${arcLen} ${C}`} transform="rotate(-90 700 78)" style={{ transition: 'stroke-dasharray .4s ease' }} />
            <circle cx="700" cy="78" r="46" fill={v.bg} stroke={v.border} strokeWidth="1.2" />
            <text x="700" y="84" textAnchor="middle" style={{ fontFamily: 'AlibabaSans, sans-serif', fontSize: 30, fontWeight: 600, fill: v.text1, fontVariantNumeric: 'tabular-nums' }}>{inflight}</text>
            <text x="700" y="101" textAnchor="middle" style={{ fontFamily: 'AlibabaSans, sans-serif', fontSize: 10, fill: v.text3 }}>在途 / 上限 {maxInflight || '∞'}</text>
            <text x="700" y="152" textAnchor="middle" style={{ fontFamily: 'monospace', fontSize: 10, letterSpacing: 1.2, fill: v.text3 }}>PROXY · :{port || '3050'}</text>
            {/* 主干：2px 渐变线（粒子由上层 canvas 绘制） */}
            <line x1="758" y1="78" x2="808" y2="78" stroke={trunkColor} strokeWidth="2" strokeLinecap="round" strokeDasharray={!upOk ? '6 6' : undefined} />
            {/* 上游节点 */}
            <circle cx="836" cy="78" r="26" fill={v.bg} stroke={upOk ? v.border : v.err} strokeWidth="1.2" />
            <text x="836" y="82" textAnchor="middle" style={{ fontFamily: 'AlibabaSans, sans-serif', fontSize: 12, fontWeight: 600, letterSpacing: 1, fill: v.text1 }}>CC</text>
            <text x="872" y="72" style={{ fontFamily: 'AlibabaSans, sans-serif', fontSize: 13, fontWeight: 600, fill: v.text1 }}>Command Code</text>
            <text x="872" y="89" style={{ fontFamily: 'monospace', fontSize: 11, fill: v.text3 }}>{up?.host || 'api.commandcode.ai'}</text>
            <text x="872" y="104" style={{ fontFamily: 'monospace', fontSize: 11, fill: v.text3 }}>v{up?.version || '1.96.2'} · {ov?.models?.count ?? 0} 模型</text>
          </svg>
          {/* 粒子层：与 SVG 同尺寸叠放，不拦截鼠标 */}
          <canvas ref={canvasRef} data-testid="rail-particles" role="presentation"
            style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', pointerEvents: 'none' }} />
        </div>
      </div>
      <div style={{ margin: '10px -24px 0', padding: '10px 24px 12px', borderTop: `1px solid ${v.split}`, fontFamily: 'monospace', fontSize: 12, lineHeight: '20px', color: token.colorTextTertiary, display: 'flex', flexWrap: 'wrap', gap: '4px 14px', alignItems: 'center' }}>
        <span style={{ color: upOk ? v.ok : v.err }}>● {upOk ? '上游正常' : '上游异常'}</span>
        <span>CC <b style={{ color: v.text1, fontWeight: 500 }}>v{up?.version || '—'}</b></span>
        <span>模型 <b style={{ color: v.text1, fontWeight: 500 }}>{ov?.models?.count ?? 0}</b></span>
        <span>重试 <b style={{ color: v.text1, fontWeight: 500 }}>{ov?.retry?.rewinds ?? 0}</b> / 已恢复 <b style={{ color: v.text1, fontWeight: 500 }}>{ov?.retry?.recovered ?? 0}</b></span>
        <span>连续超时 <b style={{ color: v.text1, fontWeight: 500 }}>{ov?.consecutiveTimeouts ?? 0}</b></span>
        <span>运行 <b style={{ color: v.text1, fontWeight: 500 }}>{ov ? fmtUptime(ov.uptimeMs) : '—'}</b></span>
        <span>内存 <b style={{ color: v.text1, fontWeight: 500 }}>{ov?.rssMB ?? '—'} MB</b></span>
      </div>
    </section>
  );
};
