/**
 * 数据流粒子引擎（2D Canvas，无 WebGL 依赖）—— 视觉语言对齐登录舞台的 three.js 粒子母题：
 * 不是「发光大球 + 拖尾」，而是大量细小的尘埃粒子，且**一直在流动**：
 *   - 三条协议通道上各有一条柔和的尘埃带（中心密、两侧稀），粒子沿 lane 曲线向代理节点漂移，
 *     到汇合点淡出后从入口重新进入；速度随该通道速率与在途数提升；
 *   - 汇合后主干上一条蓝→紫的尘埃带，粒子从代理节点右缘流向上游节点；
 *   - 整张卡片散布极淡的环境微尘，缓慢向右（数据流方向）漂浮；
 *   - 流动粒子沿「lane → 代理节点（吸收）→ 主干（发射）→ 上游节点」移动，带一小段拖尾；
 *   - 真实请求 = 一颗更亮的「火花」粒子（拖尾更长），失败请求为红色；穿过代理节点时外圈泛起一圈很淡的脉冲光。
 * 线条仍由 SVG 绘制，本引擎只画叠在上面的粒子层；坐标与 SVG viewBox（1000 × 164）一致。
 */

export type LaneKey = 'chat' | 'responses' | 'messages';

export interface RailFxOptions {
  canvas: HTMLCanvasElement;
  /** 画布当前 CSS 像素尺寸（由调用方 ResizeObserver 提供） */
  getSize: () => { width: number; height: number };
  isDark: () => boolean;
}

export interface RailFx {
  /** 推送一条新请求：lane 决定从哪条通道进入；ok=false 时粒子为告警色 */
  push(lane: LaneKey, ok: boolean): void;
  /** 外部数据（每秒桶）变化时调整各 lane 的基础流量（0..1） */
  setRates(rates: Record<LaneKey, number>, inflight: number): void;
  /** 重绘一帧（调用方用 rAF 驱动） */
  render(t: number): void;
  /** 主题切换（亮/暗）时刷新配色缓存 */
  refreshTheme(): void;
  dispose(): void;
}

/** SVG viewBox 坐标系中的关键几何（与 SignalRail 的路径保持一致）。 */
export const RAIL_GEO = {
  viewW: 1000,
  viewH: 164,
  laneY: { chat: 30, responses: 78, messages: 126 } as Record<LaneKey, number>,
  laneX0: 372,
  mergeX: 648,
  proxy: { x: 700, y: 78, r: 54 },
  trunk: { x0: 758, x1: 808 },
  upstream: { x: 836, y: 78, r: 26 },
};

/** 主干粒子淡出的终点（上游节点左缘）。 */
const FLOW_END_X = 814;

/** 粒子在代理节点内「被处理」的进度区间：0.62–0.76 之间不绘制本体（由节点外圈的脉冲光代替）。 */
export const PROXY_IN = 0.62;
export const PROXY_OUT = 0.76;

/** 路径长度换算（让各段视速度一致）：lane 曲线约 290 单位占 0.62 u，主干 56 单位占 0.24 u。 */
const LANE_UNITS_PER_U = 468;
const TRUNK_UNITS_PER_U = 233;

const LANE_KEYS: LaneKey[] = ['chat', 'responses', 'messages'];

interface Palette {
  lane: Record<LaneKey, string>;
  trunk: [string, string];
  ink: string;
  bad: string;
}

const PALETTES: Record<'light' | 'dark', Palette> = {
  light: {
    lane: { chat: '#1677ff', responses: '#722ed1', messages: '#13c2c2' },
    trunk: ['#1677ff', '#722ed1'],
    ink: '#8fa3bd',
    bad: '#ff4d4f',
  },
  dark: {
    lane: { chat: '#5aa2ff', responses: '#a97bff', messages: '#3fdcdc' },
    trunk: ['#5aa2ff', '#a97bff'],
    ink: '#b6c4d8',
    bad: '#ff7875',
  },
};

function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '');
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

function rgbToHex(r: number, g: number, b: number): string {
  const c = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  return '#' + c(r) + c(g) + c(b);
}

function lerpHex(a: string, b: string, t: number): string {
  const A = hexToRgb(a);
  const B = hexToRgb(b);
  return rgbToHex(A[0] + (B[0] - A[0]) * t, A[1] + (B[1] - A[1]) * t, A[2] + (B[2] - A[2]) * t);
}

/** 主干渐变色按进度量化成 9 档缓存（避免每帧为每个粒子生成新的精灵）。 */
const TRUNK_STEPS = 8;
const trunkCache = new Map<number, string>();
function trunkColor(palette: Palette, t: number): string {
  const k = Math.max(0, Math.min(TRUNK_STEPS, Math.round(t * TRUNK_STEPS)));
  let c = trunkCache.get(k);
  if (!c) {
    c = lerpHex(palette.trunk[0], palette.trunk[1], k / TRUNK_STEPS);
    trunkCache.set(k, c);
  }
  return c;
}

/** 三次贝塞尔（与 SVG path 的 C 命令一致）：P0 起点、P1/P2 控制点、P3 终点。 */
function cubic(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const u = 1 - t;
  return u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3;
}

/** 某条 lane 在「汇流曲线」阶段的 (x, y)：t ∈ [0,1]。 */
function laneCurvePoint(lane: LaneKey, t: number): { x: number; y: number } {
  const g = RAIL_GEO;
  const y0 = g.laneY[lane];
  if (lane === 'responses') {
    return { x: g.laneX0 + (g.mergeX - g.laneX0) * t, y: y0 };
  }
  // chat:     M372 30  C 470 30,  520 78, 648 78
  // messages: M372 126 C 470 126, 520 78, 648 78
  return { x: cubic(g.laneX0, 470, 520, g.mergeX, t), y: cubic(y0, y0, g.proxy.y, g.proxy.y, t) };
}

/**
 * 完整路径上的一点：u ∈ [0,1]。
 *   0.00–0.62  沿 lane 曲线流向代理节点左缘（缓入缓出，在汇合点被吸收）
 *   0.62–0.76  在代理节点内部（不绘制本体）
 *   0.76–1.00  从主干起点发射 → 上游节点左缘淡出
 */
export function railPoint(lane: LaneKey, u: number): { x: number; y: number } {
  const g = RAIL_GEO;
  if (u < PROXY_IN) {
    const t = u / PROXY_IN;
    const e = t * t * (3 - 2 * t);
    return laneCurvePoint(lane, e);
  }
  if (u < PROXY_OUT) {
    return { x: g.proxy.x, y: g.proxy.y };
  }
  const t = (u - PROXY_OUT) / (1 - PROXY_OUT);
  return { x: g.trunk.x0 + (FLOW_END_X - g.trunk.x0) * t, y: g.proxy.y };
}

/** 尘埃云中的一颗粒子：lane / trunk 沿路径漂移并循环，dust 在整张卡片上缓慢右漂。 */
interface CloudDot {
  kind: 'lane' | 'trunk' | 'dust';
  lane: LaneKey;
  /** 沿路径的进度 0..1（dust 复用为 x 坐标）；到达终点后回到起点重新进入 */
  t: number;
  /** 垂直于路径的归一化偏移（约 -1..1，中段更宽）；dust 不用 */
  off: number;
  /** dust 的 y 坐标（viewBox 单位）；lane / trunk 不用 */
  y: number;
  /** 基础速度：lane / trunk 为每秒进度，dust 为每秒 viewBox 单位 */
  speed: number;
  /** 直径（viewBox 单位） */
  size: number;
  alpha: number;
  color: string;
  jx: number;
  jy: number;
  phx: number;
  phy: number;
  spx: number;
  spy: number;
  tw: number;
  tws: number;
}

/** 沿路径移动的粒子：flow = 按速率的持续流；spark = 真实请求。 */
interface Flow {
  lane: LaneKey;
  u: number;
  speed: number;
  size: number;
  alpha: number;
  phase: number;
  spark: boolean;
  bad: boolean;
}

const MAX_FLOWS = 200;

const rnd = (a: number, b: number) => a + Math.random() * (b - a);
/** 近似正态分布（3 个均匀分布之和），范围约 [-1, 1]，中间密。 */
const gauss = () => (Math.random() + Math.random() + Math.random() - 1.5) / 1.5;
/** 偏暗分布：多数粒子较淡，少数较亮。 */
const alphaDist = (lo: number, hi: number) => lo + (hi - lo) * Math.pow(Math.random(), 1.6);

// ── 软圆点精灵缓存（按颜色）：径向渐变，中心实、边缘淡出 ──
const spriteCache = new Map<string, HTMLCanvasElement>();

function spriteFor(color: string): HTMLCanvasElement | null {
  const cached = spriteCache.get(color);
  if (cached) return cached;
  if (typeof document === 'undefined') return null;
  const c = document.createElement('canvas');
  c.width = 32;
  c.height = 32;
  const g = c.getContext('2d');
  if (!g) return null;
  const [r, gr, b] = hexToRgb(color);
  const grad = g.createRadialGradient(16, 16, 0, 16, 16, 16);
  grad.addColorStop(0, 'rgba(' + r + ',' + gr + ',' + b + ',1)');
  grad.addColorStop(0.32, 'rgba(' + r + ',' + gr + ',' + b + ',0.82)');
  grad.addColorStop(0.66, 'rgba(' + r + ',' + gr + ',' + b + ',0.24)');
  grad.addColorStop(1, 'rgba(' + r + ',' + gr + ',' + b + ',0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 32, 32);
  spriteCache.set(color, c);
  return c;
}

function buildCloud(palette: Palette, dark: boolean): CloudDot[] {
  const dots: CloudDot[] = [];
  const baseJitter = () => ({
    jx: rnd(1.0, 2.4), jy: rnd(0.7, 1.6),
    phx: rnd(0, 6.283), phy: rnd(0, 6.283),
    spx: rnd(0.3, 0.7), spy: rnd(0.25, 0.6),
    tw: rnd(0, 6.283), tws: rnd(0.5, 1.4),
  });

  // 三条协议通道的尘埃带：沿 lane 曲线向代理节点漂移；中心密、两侧稀，两端收窄、中段略宽
  for (const lane of LANE_KEYS) {
    const n = lane === 'responses' ? 170 : 200;
    for (let i = 0; i < n; i++) {
      dots.push({
        kind: 'lane', lane,
        t: Math.random(),
        off: gauss(),
        y: 0,
        // 空闲时约 8–17 秒走完一条通道，有流量时按速率提速
        speed: rnd(0.06, 0.12),
        size: rnd(1.8, 3.8),
        alpha: alphaDist(0.24, 0.68),
        color: palette.lane[lane],
        ...baseJitter(),
      });
    }
  }

  // 主干（代理节点右缘 → 上游节点左缘）的尘埃带：蓝 → 紫渐变，随位置实时取色
  for (let i = 0; i < 110; i++) {
    dots.push({
      kind: 'trunk', lane: 'responses',
      t: Math.random(),
      off: gauss(),
      y: 0,
      // 主干只有 56 单位：进度速度取通道的约 5 倍，视速度才与通道一致
      speed: rnd(0.3, 0.6),
      size: rnd(1.8, 3.8),
      alpha: alphaDist(0.24, 0.72),
      color: palette.trunk[0],
      jx: rnd(0.8, 1.8), jy: rnd(0.5, 1.2),
      phx: rnd(0, 6.283), phy: rnd(0, 6.283),
      spx: rnd(0.35, 0.8), spy: rnd(0.3, 0.65),
      tw: rnd(0, 6.283), tws: rnd(0.5, 1.4),
    });
  }

  // 环境微尘：整张卡片极淡的漂浮微粒，缓慢向数据流方向（右）漂移
  for (let i = 0; i < 140; i++) {
    dots.push({
      kind: 'dust', lane: 'chat',
      t: rnd(0, RAIL_GEO.viewW),
      off: 0,
      y: rnd(4, RAIL_GEO.viewH - 4),
      speed: rnd(2.5, 7),
      size: rnd(1.2, 2.4),
      alpha: rnd(0.05, dark ? 0.22 : 0.15),
      color: palette.ink,
      jx: rnd(1.5, 3.5), jy: rnd(1.0, 2.4),
      phx: rnd(0, 6.283), phy: rnd(0, 6.283),
      spx: rnd(0.15, 0.4), spy: rnd(0.12, 0.35),
      tw: rnd(0, 6.283), tws: rnd(0.3, 0.9),
    });
  }
  return dots;
}

export function createRailFx(opts: RailFxOptions): RailFx | null {
  const ctx = opts.canvas.getContext('2d');
  if (!ctx) return null;

  let dark = opts.isDark();
  let palette = dark ? PALETTES.dark : PALETTES.light;
  let cloud = buildCloud(palette, dark);
  const flows: Flow[] = [];
  // 每秒桶驱动的「基础流量」：即使没有实时请求事件，也按当前速率在通道上流动
  const rates: Record<LaneKey, number> = { chat: 0, responses: 0, messages: 0 };
  let inflight = 0;
  const spawnAcc: Record<LaneKey, number> = { chat: 0, responses: 0, messages: 0 };
  let trunkAcc = 0;
  let lastT = 0;
  let disposed = false;

  const spawnFlow = (lane: LaneKey, spark: boolean, bad: boolean, u0 = 0) => {
    if (flows.length >= MAX_FLOWS) return;
    flows.push(spark
      ? { lane, u: u0, speed: rnd(0.2, 0.27), size: rnd(4.4, 6.0), alpha: 1, phase: rnd(0, 6.283), spark: true, bad }
      : { lane, u: u0, speed: rnd(0.07, 0.13), size: rnd(2.4, 4.0), alpha: rnd(0.45, 0.8), phase: rnd(0, 6.283), spark: false, bad: false });
  };

  const fx: RailFx = {
    push(lane, ok) {
      // 真实请求到达：立即从对应 lane 入口放一颗更亮的火花粒子
      spawnFlow(lane, true, !ok, rnd(0, 0.03));
    },
    setRates(r, infl) {
      rates.chat = Math.max(0, r.chat || 0);
      rates.responses = Math.max(0, r.responses || 0);
      rates.messages = Math.max(0, r.messages || 0);
      inflight = Math.max(0, infl || 0);
    },
    refreshTheme() {
      dark = opts.isDark();
      palette = dark ? PALETTES.dark : PALETTES.light;
      trunkCache.clear();
      cloud = buildCloud(palette, dark);
    },
    render(t) {
      if (disposed) return;
      const { width, height } = opts.getSize();
      if (width <= 0 || height <= 0) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const wantW = Math.round(width * dpr);
      const wantH = Math.round(height * dpr);
      if (opts.canvas.width !== wantW || opts.canvas.height !== wantH) {
        opts.canvas.width = wantW;
        opts.canvas.height = wantH;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);
      const dt = lastT ? Math.min(0.05, Math.max(0, t - lastT)) : 0.016;
      lastT = t;

      // 坐标换算：viewBox 1000×164 → 画布 CSS 像素（与 SVG 的 preserveAspectRatio 默认 xMidYMid meet 一致）
      const scale = Math.min(width / RAIL_GEO.viewW, height / RAIL_GEO.viewH);
      const offX = (width - RAIL_GEO.viewW * scale) / 2;
      const offY = (height - RAIL_GEO.viewH * scale) / 2;
      const X = (v: number) => offX + v * scale;
      const Y = (v: number) => offY + v * scale;

      const rateNorm = (k: LaneKey) => Math.min(1, rates[k] / 3); // 3 req/s 视为满速
      const totalNorm = Math.min(1, (rates.chat + rates.responses + rates.messages) / 4);

      // 画一颗软圆点（按颜色取缓存精灵）
      const dot = (x: number, y: number, size: number, alpha: number, color: string) => {
        if (alpha <= 0.004) return;
        const sp = spriteFor(color);
        if (!sp) return;
        ctx.globalAlpha = Math.min(1, alpha);
        ctx.drawImage(sp, x - size / 2, y - size / 2, size, size);
      };

      // ── 1) 尘埃云：通道带沿曲线流向代理、主干带流向上游、环境微尘缓慢右漂 ──
      const laneBoost = (k: LaneKey) => 1 + 2.4 * rateNorm(k) + Math.min(0.6, inflight * 0.06);
      const trunkBoost = 1 + 2.4 * totalNorm + Math.min(0.6, inflight * 0.06);
      for (let i = 0; i < cloud.length; i++) {
        const d = cloud[i];
        let px: number;
        let py: number;
        let env = 1;
        let mul = 1;
        let color = d.color;
        if (d.kind === 'dust') {
          d.t += d.speed * dt;
          if (d.t > RAIL_GEO.viewW + 8) d.t = -8;
          px = d.t;
          py = d.y;
          env = Math.min(1, (d.t + 8) / 40, (RAIL_GEO.viewW + 8 - d.t) / 40);
        } else {
          const trunk = d.kind === 'trunk';
          d.t += d.speed * (trunk ? trunkBoost : laneBoost(d.lane)) * dt;
          if (d.t >= 1) {
            d.t -= 1;
            d.off = gauss(); // 重新进入时换一个横向位置
          }
          // 入口淡入、终点淡出，循环时不跳变
          env = Math.min(1, d.t / 0.07, (1 - d.t) / 0.1);
          if (trunk) {
            px = RAIL_GEO.trunk.x0 + (FLOW_END_X - RAIL_GEO.trunk.x0) * d.t;
            py = RAIL_GEO.proxy.y + d.off * 1.7;
            mul = 0.72 + 0.28 * totalNorm;
            color = trunkColor(palette, d.t);
          } else {
            const pt = laneCurvePoint(d.lane, d.t);
            const mid = Math.sin(Math.PI * d.t);
            px = pt.x;
            py = pt.y + d.off * (d.lane === 'responses' ? 0.9 + 2.1 * mid : 1.2 + 3.9 * mid);
            mul = 0.72 + 0.28 * rateNorm(d.lane);
          }
        }
        const twinkle = 0.72 + 0.28 * Math.sin(t * d.tws + d.tw);
        const x = X(px + Math.sin(t * d.spx + d.phx) * d.jx);
        const y = Y(py + Math.cos(t * d.spy + d.phy) * d.jy);
        dot(x, y, d.size * scale, d.alpha * mul * twinkle * env, color);
      }

      // ── 2) 按当前速率补充持续流动的粒子 ──
      for (const lane of LANE_KEYS) {
        const perSec = 1.4 + rateNorm(lane) * 8 + Math.min(3, inflight * 0.5);
        spawnAcc[lane] += perSec * dt;
        while (spawnAcc[lane] >= 1) {
          spawnAcc[lane] -= 1;
          spawnFlow(lane, false, false, rnd(0, 0.04));
        }
      }
      trunkAcc += (1.6 + totalNorm * 9 + Math.min(3, inflight * 0.5)) * dt;
      while (trunkAcc >= 1) {
        trunkAcc -= 1;
        spawnFlow('responses', false, false, PROXY_OUT + rnd(0, 0.02));
      }

      // ── 3) 流动粒子 / 火花粒子 ──
      ctx.lineCap = 'round';
      const unitsPerU = (u: number) => (u < PROXY_OUT ? LANE_UNITS_PER_U : TRUNK_UNITS_PER_U);
      const posOf = (f: Flow, u: number) => {
        const pt = railPoint(f.lane, u);
        const sway = u < PROXY_IN ? Math.sin(t * 2.2 + f.phase) * 1.1 * (1 - u / PROXY_IN) : 0;
        return { x: X(pt.x), y: Y(pt.y + sway) };
      };
      // 进入代理节点前淡出（被吸收），从主干起点淡入（被发射），到达上游节点前淡出
      const envOf = (u: number) => {
        const fadeIn = u < PROXY_IN ? Math.min(1, u / 0.05) : Math.min(1, (u - PROXY_OUT) / 0.05);
        const fadeOut = u < PROXY_IN ? Math.min(1, (PROXY_IN - u) / 0.07) : Math.min(1, (1 - u) / 0.08);
        return Math.max(0, fadeIn * fadeOut);
      };
      for (let i = flows.length - 1; i >= 0; i--) {
        const f = flows[i];
        const boost = f.spark
          ? 1 + 0.25 * rateNorm(f.lane)
          : 0.8 + 0.5 * rateNorm(f.lane) + Math.min(0.4, inflight * 0.05);
        // 按各段路径长度归一：主干的 u 跨度短，同样的 u 速度在主干上要乘以约 2 倍才显得同速
        f.u += (f.speed * boost * dt * unitsPerU(f.u)) / LANE_UNITS_PER_U;
        if (f.u >= 1) { flows.splice(i, 1); continue; }
        const col = f.bad ? palette.bad : palette.lane[f.lane];

        // 代理节点内部：不画本体；火花粒子在节点外圈泛一圈很淡的脉冲光
        if (f.u >= PROXY_IN && f.u < PROXY_OUT) {
          if (f.spark) {
            const k = (f.u - PROXY_IN) / (PROXY_OUT - PROXY_IN);
            const rr = (46 + 8 * k) * scale;
            ctx.globalAlpha = 0.34 * Math.sin(Math.PI * k);
            ctx.strokeStyle = col;
            ctx.lineWidth = Math.max(1, 1.4 * scale);
            ctx.beginPath();
            ctx.arc(X(RAIL_GEO.proxy.x), Y(RAIL_GEO.proxy.y), rr, 0, Math.PI * 2);
            ctx.stroke();
          }
          continue;
        }

        const env = envOf(f.u);
        const head = posOf(f, f.u);
        if (f.spark) {
          // 柔光 + 核心
          dot(head.x, head.y, f.size * 2.4 * scale, f.alpha * env * 0.26, col);
        }
        dot(head.x, head.y, f.size * scale, f.alpha * env, col);
        // 拖尾：沿路径向后等距取样，越远越淡越小（只在可见段内取，跨过代理节点的不画）
        const gap = (f.spark ? 5.5 : 4) / unitsPerU(f.u);
        const steps = f.spark ? 3 : 1;
        for (let k = 1; k <= steps; k++) {
          const u = f.u - gap * k;
          if (u <= 0 || (u >= PROXY_IN && u < PROXY_OUT)) continue;
          const p = posOf(f, u);
          const fall = 1 - k / (steps + 1);
          dot(p.x, p.y, f.size * scale * (0.45 + 0.4 * fall), f.alpha * envOf(u) * 0.55 * fall, col);
        }
      }
      ctx.globalAlpha = 1;
    },
    dispose() {
      disposed = true;
      flows.length = 0;
    },
  };
  return fx;
}
