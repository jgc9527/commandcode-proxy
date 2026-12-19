/**
 * 登录舞台粒子系统 —— 从设计稿（design/console-mock.html）移植的 three.js Points 实现。
 *
 * 坐标约定：正交相机 NDC 空间 [-1,1]²，与 DOM 像素坐标一一对应（px2ndc）。
 * 两段粒子：
 *   - 场景粒子 [0, SC)：空闲时的“数据流”母题（一条主干 + 三条协议通道 + 微尘），始终可见；
 *   - 目标粒子 [SC, count)：初始藏在登录卡片矩形内；登录成功后散开、飞向
 *     “整页真实 DOM 的采样点”，把总览页（侧栏/卡片/文字/信号轨 SVG）重新用粒子拼出来。
 *
 * 采样器 setTargetsFromFullPage 针对本项目的 ProLayout DOM（.ant-pro-layout / .ant-pro-sider /
 * .ant-card / .ant-pro-layout-content / svg …）适配，颜色全部取自 getComputedStyle，
 * 因此亮/暗主题都能正确取色。
 */
import * as THREE from 'three';

export interface ParticleFx {
  setOpacity(v: number): void;
  setMorph(v: number): void;
  setTheme(): void;
  setScene(v: number): void;
  resize(): void;
  render(t: number): void;
  /** 目标粒子的出生点 = 登录卡片矩形（屏幕像素坐标），模拟卡片碎成粒子 */
  setBgSpawnFrom(rect: { left: number; top: number; right: number; bottom: number }): void;
  /** 把整页当前真实画面翻译成粒子目标（写满目标粒子段） */
  setTargetsFromFullPage(): void;
  dispose(): void;
}

export interface ParticleOptions {
  canvas: HTMLCanvasElement;
  isDark: () => boolean;
  /** 采样根节点（默认 .ant-pro-layout） */
  getRoot?: () => Element | null;
}

type PickResult = [px: number, py: number, sizePx: number, alpha: number, r: number, g: number, b: number, hue: number, white: number];
type Source = { w: number; pick: () => PickResult };

function parseRGB(str: string | null | undefined): { r: number; g: number; b: number; a: number } | null {
  const m = str && str.match(/rgba?\(([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\)/);
  if (!m) return null;
  return { r: +m[1] / 255, g: +m[2] / 255, b: +m[3] / 255, a: m[4] === undefined ? 1 : +m[4] };
}

function parseColorAny(str: string | null | undefined): { r: number; g: number; b: number; a: number } | null {
  if (!str || str === 'none') return null;
  const c = parseRGB(str);
  if (c) return c;
  const hm = String(str).match(/#([0-9a-f]{3}|[0-9a-f]{6})/i);
  if (!hm) return null;
  let h = hm[1];
  if (h.length === 3) h = h.split('').map((x) => x + x).join('');
  return { r: parseInt(h.slice(0, 2), 16) / 255, g: parseInt(h.slice(2, 4), 16) / 255, b: parseInt(h.slice(4, 6), 16) / 255, a: 1 };
}

const VERTEX_SHADER = `
  attribute vec3 aTarget; attribute vec3 aColor; attribute float aSize; attribute float aRand; attribute float aKind;
  attribute float aAlpha; attribute float aHue; attribute float aWhite;
  uniform float uTime, uMorph, uPixelRatio, uScene;
  varying vec3 vColor; varying float vAlpha; varying float vHue; varying float vWhite;
  void main() {
    vec3 p = position;
    p.x += 0.012 * sin(uTime * 0.50 + aRand * 31.4);
    p.y += 0.009 * cos(uTime * 0.42 + aRand * 17.3);
    float e = uMorph * uMorph * (3.0 - 2.0 * uMorph);
    float burst = sin(3.14159 * e);
    vec3 dir = normalize(vec3(sin(aRand * 43.0 + 1.7), cos(aRand * 29.0 + 0.6), 0.55));
    float mag = 0.05 + 0.30 * fract(aRand * 7.31);
    vec3 q = mix(p, aTarget, e) + dir * mag * burst * mix(0.55, 1.0, aKind);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(q, 1.0);
    gl_PointSize = aSize * uPixelRatio * (1.0 + 0.45 * burst);
    vColor = aColor; vHue = aHue; vWhite = aWhite;
    vAlpha = mix(uScene, mix(0.62, aAlpha, smoothstep(0.25, 0.85, uMorph)) * smoothstep(0.02, 0.30, uMorph), aKind);
  }
`;

const FRAGMENT_SHADER = `
  precision mediump float;
  uniform float uOpacity, uDark;
  uniform highp float uTime;
  varying vec3 vColor; varying float vAlpha; varying float vHue; varying float vWhite;
  void main() {
    float d = length(gl_PointCoord - 0.5);
    if (d > 0.5) discard;
    float a = smoothstep(0.5, 0.10, d);
    vec3 c = mix(vColor, vec3(1.0), vWhite * (1.0 - uDark * 0.5));
    float breathe = 0.5 + 0.5 * sin(uTime * 1.5 + vHue * 6.283);
    c = mix(c, c * 1.28 + vec3(0.02), vHue * breathe);
    vec3 col = mix(c, mix(c, vec3(1.0), 0.45), uDark);
    gl_FragColor = vec4(col, a * vAlpha * uOpacity);
  }
`;

export function createParticleFx(opts: ParticleOptions): ParticleFx | null {
  const { canvas } = opts;
  let gl: WebGLRenderingContext | null = null;
  try {
    gl = (canvas.getContext('webgl') || canvas.getContext('experimental-webgl' as 'webgl')) as WebGLRenderingContext | null;
  } catch {
    gl = null;
  }
  if (!gl) return null;

  let renderer: THREE.WebGLRenderer;
  try {
    renderer = new THREE.WebGLRenderer({ canvas, context: gl, antialias: false, alpha: true, powerPreference: 'low-power' });
  } catch {
    return null;
  }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  const scene = new THREE.Scene();
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, -10, 10);

  const NARROW = window.innerWidth < 768;
  const BG = NARROW ? 4500 : 9500; // 登录卡化成粒子、再拼成整页画面的“目标粒子”
  const SC = NARROW ? 900 : 1400; // 空闲数据流母题的场景粒子
  const count = SC + BG;
  const pos = new Float32Array(count * 3);
  const tgt = new Float32Array(count * 3);
  const col = new Float32Array(count * 3);
  const size = new Float32Array(count);
  const rnd = new Float32Array(count);
  const kind = new Float32Array(count); // 0 = 场景粒子；1 = 目标粒子（空闲时不可见，登录时从卡片位置出现）
  const alphaA = new Float32Array(count);
  const hueA = new Float32Array(count);
  const whiteA = new Float32Array(count);
  for (let i = 0; i < SC; i++) { alphaA[i] = 1; hueA[i] = 0; whiteA[i] = 0; }

  const C = {
    chat: new THREE.Color('#1677ff'),
    responses: new THREE.Color('#722ed1'),
    messages: new THREE.Color('#13c2c2'),
    pulse: new THREE.Color('#6294FA'),
    ink: new THREE.Color('#8fa3bd'),
    dust: new THREE.Color('#b3bfd0'),
  };
  const c = new THREE.Color();
  const r = (a: number, b: number) => a + Math.random() * (b - a);

  /* 母题：一条横贯屏幕的“数据流”主干，三条协议通道汇入（与总览信号轨同一语言，不是色块） */
  const laneY = [0.30, 0, -0.30];
  const laneKey: Array<'chat' | 'responses' | 'messages'> = ['chat', 'responses', 'messages'];
  const streamY = (t: number) => 0.016 * Math.sin(t * Math.PI * 5.2) + 0.010 * Math.sin(t * Math.PI * 13 + 1.3);
  for (let i = 0; i < SC; i++) {
    const u = Math.random();
    let x: number;
    let y: number;
    let s: number;
    if (u < 0.52) {
      // 主干：细密的数据流，左蓝 → 右紫
      const t = Math.random();
      x = t * 2 - 1 + r(-0.004, 0.004);
      const near = Math.pow(Math.random(), 3);
      y = streamY(t) + r(-1, 1) * (0.0025 + 0.014 * near);
      s = r(1.4, 3.0);
      c.copy(C.chat).lerp(C.responses, t);
    } else if (u < 0.86) {
      // 三条协议通道：从左侧 lane 弯向主干汇合点
      const li = (Math.random() * 3) | 0;
      const t = Math.random();
      x = -0.98 + t * 1.30;
      const ease = t * t;
      y = laneY[li] * (1 - ease) + streamY(t * 0.65) * ease + 0.035 * Math.sin(t * Math.PI) * (li - 1);
      s = r(1.4, 2.8);
      c.copy(C[laneKey[li]]);
    } else {
      // 环境微尘：少量、低饱和，提供纵深，不承载信息
      x = r(-1.02, 1.02);
      y = r(-0.72, 0.72);
      s = r(1.0, 1.8);
      c.copy(C.ink);
    }
    pos[i * 3] = x; pos[i * 3 + 1] = y; pos[i * 3 + 2] = 0;
    col[i * 3] = c.r; col[i * 3 + 1] = c.g; col[i * 3 + 2] = c.b;
    size[i] = s; rnd[i] = Math.random(); kind[i] = 0;
  }
  for (let i = SC; i < count; i++) {
    // 目标粒子：初始位置=屏幕随机（未使用），颜色随后按采样结果写入
    pos[i * 3] = r(-1, 1); pos[i * 3 + 1] = r(-1, 1); pos[i * 3 + 2] = 0.02;
    tgt[i * 3] = 0; tgt[i * 3 + 1] = 0; tgt[i * 3 + 2] = 0;
    col[i * 3] = 0.39; col[i * 3 + 1] = 0.58; col[i * 3 + 2] = 0.98;
    size[i] = r(1.6, 3.0); rnd[i] = Math.random(); kind[i] = 1;
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('aTarget', new THREE.BufferAttribute(tgt, 3));
  geo.setAttribute('aColor', new THREE.BufferAttribute(col, 3));
  geo.setAttribute('aSize', new THREE.BufferAttribute(size, 1));
  geo.setAttribute('aRand', new THREE.BufferAttribute(rnd, 1));
  geo.setAttribute('aKind', new THREE.BufferAttribute(kind, 1));
  geo.setAttribute('aAlpha', new THREE.BufferAttribute(alphaA, 1));
  geo.setAttribute('aHue', new THREE.BufferAttribute(hueA, 1));
  geo.setAttribute('aWhite', new THREE.BufferAttribute(whiteA, 1));

  const mat = new THREE.ShaderMaterial({
    transparent: true,
    depthTest: false,
    depthWrite: false,
    uniforms: {
      uTime: { value: 0 },
      uMorph: { value: 0 },
      uOpacity: { value: 0 },
      uPixelRatio: { value: renderer.getPixelRatio() },
      uDark: { value: opts.isDark() ? 1 : 0 },
      uScene: { value: 1 },
    },
    vertexShader: VERTEX_SHADER,
    fragmentShader: FRAGMENT_SHADER,
  });

  const points = new THREE.Points(geo, mat);
  points.frustumCulled = false;
  scene.add(points);

  const px2ndc = (px: number, py: number): [number, number] => [px / window.innerWidth * 2 - 1, 1 - py / window.innerHeight * 2];

  const api: ParticleFx = {
    setOpacity(v) { mat.uniforms.uOpacity.value = v; },
    setMorph(v) { mat.uniforms.uMorph.value = v; },
    setTheme() { mat.uniforms.uDark.value = opts.isDark() ? 1 : 0; },
    setScene(v) { mat.uniforms.uScene.value = v; },
    resize() {
      renderer.setSize(window.innerWidth, window.innerHeight, false);
      mat.uniforms.uPixelRatio.value = renderer.getPixelRatio();
    },
    render(t) {
      mat.uniforms.uTime.value = t;
      renderer.render(scene, camera);
    },

    /* 目标粒子（BG 段）的出生点 = 登录卡片矩形内的随机点（NDC），模拟卡片本身碎成粒子 */
    setBgSpawnFrom(rect) {
      const [x0, y1] = px2ndc(rect.left, rect.top);
      const [x1, y0] = px2ndc(rect.right, rect.bottom);
      for (let i = SC; i < count; i++) {
        pos[i * 3] = r(x0, x1);
        pos[i * 3 + 1] = r(y0, y1);
        pos[i * 3 + 2] = r(-0.02, 0.06);
      }
      geo.attributes.position.needsUpdate = true;
    },

    /* 把整页当前真实画面“翻译”成粒子目标：对根节点内的真实 DOM 做加权随机采样 ——
       SVG 几何按路径描边、文字按行盒撒点并取计算后的颜色、按钮/胶囊/进度条等强调块填充、
       卡片/表格/侧栏/页脚的结构线打底、卡片内部按面积淡填充。写满目标粒子段。 */
    setTargetsFromFullPage() {
      const W = window.innerWidth;
      const H = window.innerHeight;
      const root = opts.getRoot?.() || document.querySelector('.ant-pro-layout') || document.body;
      const overlaps = (rc: { width: number; height: number; bottom: number; top: number; right: number; left: number }) =>
        rc.width > 1 && rc.height > 1 && rc.bottom > 0 && rc.top < H && rc.right > 0 && rc.left < W;

      /* 每个来源：{ w: 权重, pick: () => [px, py, sizePx, alpha, r, g, b, hue, white] } */
      const geoSrc: Source[] = [];
      const text: Source[] = [];
      const accent: Source[] = [];
      const struct: Source[] = [];
      const fill: Source[] = [];

      /* 1) 信号轨与图表 SVG 几何（路径描边 + 圆环 + 折线） */
      root.querySelectorAll('svg polyline').forEach((pl) => {
        const pts = (pl as SVGPolylineElement).points;
        const n = pts.length;
        const m = (pl as SVGGraphicsElement).getScreenCTM();
        if (!m || n < 2) return;
        geoSrc.push({
          w: n * 6,
          pick: (): PickResult => {
            const t = Math.random() * (n - 1);
            const k = Math.floor(t);
            const f = t - k;
            const a = pts[k];
            const b2 = pts[Math.min(n - 1, k + 1)];
            const x = a.x + (b2.x - a.x) * f;
            const y = a.y + (b2.y - a.y) * f;
            return [m.a * x + m.c * y + m.e, m.b * x + m.d * y + m.f, 1.5, 0.9, 0.2, 0.42, 0.85, 1, 0];
          },
        });
      });
      root.querySelectorAll('svg path, svg line').forEach((el) => {
        let len = 0;
        try { len = (el as SVGGeometryElement).getTotalLength(); } catch { len = 0; }
        if (!len || len < 4) return;
        const m = (el as SVGGraphicsElement).getScreenCTM();
        if (!m) return;
        const strokeAttr = el.getAttribute('stroke') || '';
        const isTrunk = strokeAttr === 'url(#trunk)' || el.classList.contains('trunk-shine');
        const cs = getComputedStyle(el);
        const cc = parseColorAny(strokeAttr && !strokeAttr.startsWith('url') ? strokeAttr : null) || parseColorAny(cs.stroke) || { r: 0.3, g: 0.4, b: 0.7 };
        geoSrc.push({
          w: len * 2.2,
          pick: (): PickResult => {
            const pt = (el as SVGGeometryElement).getPointAtLength(Math.random() * len);
            return [m.a * pt.x + m.c * pt.y + m.e, m.b * pt.x + m.d * pt.y + m.f, isTrunk ? 1.8 : 1.3, isTrunk ? 0.95 : 0.6, cc.r, cc.g, cc.b, isTrunk ? 1 : 0, 0];
          },
        });
      });
      root.querySelectorAll('svg circle').forEach((el) => {
        const circle = el as SVGCircleElement;
        const cx = circle.cx.baseVal.value;
        const cy = circle.cy.baseVal.value;
        const r0 = circle.r.baseVal.value;
        const m = (el as SVGGraphicsElement).getScreenCTM();
        if (!m) return;
        const cs = getComputedStyle(el);
        const cc = parseColorAny(el.getAttribute('fill')) || parseColorAny(cs.fill) || { r: 0.3, g: 0.4, b: 0.7 };
        const isDot = r0 <= 5;
        const fillAttr = el.getAttribute('fill') || '';
        const isOutline = fillAttr === 'none' || fillAttr === 'var(--bg-container)';
        const w = isDot ? r0 * 16 : (isOutline ? 2 * Math.PI * r0 : Math.PI * r0 * r0 * 0.12);
        geoSrc.push({
          w,
          pick: (): PickResult => {
            const a = Math.random() * 6.283;
            const rad = isOutline && !isDot ? r0 : Math.sqrt(Math.random()) * r0;
            const x = cx + Math.cos(a) * rad;
            const y = cy + Math.sin(a) * rad;
            return [m.a * x + m.c * y + m.e, m.b * x + m.d * y + m.f, isDot ? 1.9 : 1.3, isDot ? 0.95 : (isOutline ? 0.85 : 0.35), cc.r, cc.g, cc.b, isDot ? 1 : 0, isDot ? 0.3 : 0];
          },
        });
      });
      root.querySelectorAll('svg rect').forEach((el) => {
        const rc = el.getBoundingClientRect();
        if (!overlaps(rc)) return;
        const cs = getComputedStyle(el);
        const cc = parseColorAny(el.getAttribute('fill')) || parseColorAny(cs.fill) || parseColorAny(cs.backgroundColor);
        if (!cc) return;
        accent.push({
          w: rc.width * rc.height * 0.6 + 4,
          pick: (): PickResult => [rc.left + Math.random() * rc.width, rc.top + Math.random() * rc.height, 1.5 + Math.random() * 0.5, 0.9, cc.r, cc.g, cc.b, 0, 0],
        });
      });

      /* 2) 文本：根节点内所有含文本的叶子，按行盒撒点（颜色取计算值，粗体/大字号加权） */
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode: (n) => (n.textContent && n.textContent.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT),
      });
      while (walker.nextNode()) {
        const tn = walker.currentNode;
        const el = tn.parentElement;
        if (!el) continue;
        const tag = el.tagName.toLowerCase();
        if (tag === 'text' || tag === 'tspan' || tag === 'option' || tag === 'script' || tag === 'style') continue;
        const cs = getComputedStyle(el);
        if (cs.visibility === 'hidden' || cs.display === 'none') continue;
        const range = document.createRange();
        range.selectNodeContents(tn);
        const rects = Array.from(range.getClientRects()).filter(overlaps);
        if (!rects.length) continue;
        const cc = parseColorAny(cs.color) || { r: 0.2, g: 0.2, b: 0.2 };
        const fs = parseFloat(cs.fontSize) || 14;
        const fw = parseFloat(cs.fontWeight) || 400;
        const big = fs >= 22;
        for (const rc of rects) {
          const w = rc.width * rc.height * (big ? 1.6 : 1) * (fw >= 600 ? 1.25 : 1);
          text.push({
            w,
            pick: (): PickResult => [
              rc.left + Math.random() * rc.width,
              rc.top + Math.random() * rc.height,
              big ? 1.9 + Math.random() * 0.7 : 1.35 + Math.random() * 0.55,
              big ? 1.0 : 0.9,
              cc.r, cc.g, cc.b, 0, big ? 0.08 : 0.04,
            ],
          });
        }
      }
      root.querySelectorAll('svg text').forEach((t) => {
        const rc = t.getBoundingClientRect();
        if (!overlaps(rc)) return;
        const cs = getComputedStyle(t);
        const cc = parseColorAny(cs.fill) || parseColorAny(cs.color) || { r: 0.3, g: 0.4, b: 0.55 };
        const isNum = (t as SVGTextElement).classList.contains('rail-node-num') || (t as SVGTextElement).classList.contains('rail-rps');
        text.push({
          w: rc.width * rc.height * (isNum ? 2.8 : 1.6),
          pick: (): PickResult => [rc.left + Math.random() * rc.width, rc.top + Math.random() * rc.height, isNum ? 2.1 : 1.35, isNum ? 1.0 : 0.9, cc.r, cc.g, cc.b, 0, isNum ? 0.16 : 0.06],
        });
      });

      /* 3) 强调块：协议胶囊 / Tag / 按钮 / 进度条 / 迷你图柱 / 状态点 / 表头 */
      root.querySelectorAll('.ant-btn, .ant-tag, .ant-switch, .ant-progress-bg, .ant-segmented-item-selected, .ant-menu-item-selected, .ant-alert').forEach((el) => {
        const rc = el.getBoundingClientRect();
        if (!overlaps(rc)) return;
        const cs = getComputedStyle(el);
        let cc = parseColorAny(cs.backgroundColor);
        if (cc && cc.a < 0.08) cc = null;
        if (!cc) cc = parseColorAny(el.getAttribute('fill')) || parseColorAny(el.getAttribute('stroke')) || parseColorAny(cs.fill) || parseColorAny(cs.stroke) || parseColorAny(cs.color);
        if (!cc) return;
        const c3 = cc;
        accent.push({ w: rc.width * rc.height * 0.9 + 4, pick: (): PickResult => [rc.left + Math.random() * rc.width, rc.top + Math.random() * rc.height, 1.5 + Math.random() * 0.5, 0.9, c3.r, c3.g, c3.b, 0, 0] });
      });
      // 迷你柱状图/进度条：页面里带背景色的短条（高度 < 40 的色块）
      root.querySelectorAll('.ant-progress-bg, [style*="linear-gradient"], [style*="borderRadius: 999"]').forEach((el) => {
        const rc = el.getBoundingClientRect();
        if (!overlaps(rc) || rc.height > 40) return;
        const cs = getComputedStyle(el);
        const cc = parseColorAny(cs.backgroundColor) || parseColorAny(cs.backgroundImage);
        if (!cc) return;
        const c3 = cc;
        accent.push({ w: rc.width * rc.height * 0.5 + 2, pick: (): PickResult => [rc.left + Math.random() * rc.width, rc.top + Math.random() * rc.height, 1.4, 0.85, c3.r, c3.g, c3.b, 0, 0] });
      });

      /* 4) 结构线：卡片外框、表头/表行、行内分隔、侧栏、页脚 */
      const addStruct = (rc: { width: number; height: number; bottom: number; top: number; right: number; left: number }, wgt?: number) => {
        if (!overlaps(rc)) return;
        struct.push({
          w: (rc.width + rc.height) * (wgt || 1),
          pick: (): PickResult => {
            const seg = Math.random();
            let x: number;
            let y: number;
            if (seg < 0.42) { x = rc.left + Math.random() * rc.width; y = rc.top; }
            else if (seg < 0.6) { x = rc.left + Math.random() * rc.width; y = rc.bottom; }
            else if (seg < 0.8) { x = rc.left; y = rc.top + Math.random() * rc.height; }
            else { x = rc.right; y = rc.top + Math.random() * rc.height; }
            return [x, y, 1.05, 0.62, 0.58, 0.64, 0.76, 0, 0];
          },
        });
      };
      root.querySelectorAll('.ant-card').forEach((el) => addStruct(el.getBoundingClientRect(), 0.85));
      root.querySelectorAll('.ant-table-thead tr, .ant-table-tbody tr, table tr').forEach((el) => addStruct(el.getBoundingClientRect(), 0.75));
      root.querySelectorAll('.ant-pro-sider-logo, .ant-pro-sider-actions, .ant-pro-sider-collapsed-button').forEach((el) => addStruct(el.getBoundingClientRect(), 0.45));
      const sider = root.querySelector('.ant-pro-sider');
      if (sider) addStruct(sider.getBoundingClientRect(), 0.5);
      root.querySelectorAll('.ant-pro-layout-container > div:last-child').forEach((el) => addStruct(el.getBoundingClientRect(), 0.45));

      /* 5) 卡片内部淡填充：按面积加权 */
      root.querySelectorAll('.ant-card').forEach((el) => {
        const rc = el.getBoundingClientRect();
        if (!overlaps(rc)) return;
        fill.push({ w: rc.width * rc.height, pick: (): PickResult => [rc.left + Math.random() * rc.width, rc.top + Math.random() * rc.height, 1.0, 0.13, 0.70, 0.75, 0.84, 0, 0] });
      });

      /* 加权随机抽样（累计权重 + 二分），保证整页按权重均匀覆盖 */
      const prep = (arr: Source[]) => {
        let acc = 0;
        const cum = arr.map((x) => (acc += x.w));
        return { arr, cum, total: acc };
      };
      const pickFrom = (src: { arr: Source[]; cum: number[]; total: number }): PickResult | null => {
        if (!src.arr.length) return null;
        const x = Math.random() * src.total;
        let lo = 0;
        let hi = src.cum.length - 1;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (src.cum[mid] < x) lo = mid + 1;
          else hi = mid;
        }
        return src.arr[lo].pick();
      };
      const S = { geo: prep(geoSrc), text: prep(text), accent: prep(accent), struct: prep(struct), fill: prep(fill) };
      const MIX: Array<[keyof typeof S, number]> = [['geo', 0.19], ['text', 0.46], ['accent', 0.07], ['struct', 0.16], ['fill', 0.12]];
      const END = count;
      let cursor = SC;
      const emit = (p: PickResult | null) => {
        if (cursor >= END || !p) return;
        const [px, py, sz, al, cr, cg, cb, hue, wh] = p;
        const [nx, ny] = px2ndc(px, py);
        const k = cursor++;
        tgt[k * 3] = nx; tgt[k * 3 + 1] = ny; tgt[k * 3 + 2] = r(0, 0.03);
        col[k * 3] = cr; col[k * 3 + 1] = cg; col[k * 3 + 2] = cb;
        alphaA[k] = al; size[k] = sz; hueA[k] = hue; whiteA[k] = wh;
      };
      for (const [name, frac] of MIX) {
        const n = Math.round(BG * frac);
        for (let i = 0; i < n && cursor < END; i++) emit(pickFrom(S[name]));
      }
      while (cursor < END) emit(pickFrom(S.fill) || pickFrom(S.text) || pickFrom(S.geo));
      geo.attributes.aTarget.needsUpdate = true;
      geo.attributes.aColor.needsUpdate = true;
      geo.attributes.aSize.needsUpdate = true;
      geo.attributes.aAlpha.needsUpdate = true;
      geo.attributes.aHue.needsUpdate = true;
      geo.attributes.aWhite.needsUpdate = true;
    },

    dispose() {
      try {
        geo.dispose();
        mat.dispose();
        renderer.dispose();
        const lose = gl?.getExtension('WEBGL_lose_context');
        lose?.loseContext();
      } catch { /* ignore */ }
    },
  };
  api.resize();
  return api;
}
