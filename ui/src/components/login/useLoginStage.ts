/**
 * 登录页的粒子舞台：把 three.js 粒子画布、空闲数据流母题、登录卡片与
 * “登录成功后卡片碎成粒子 → 散开 → 拼成目标页面”的过渡编排放在一起。
 *
 * 关键流程（leaveTo）：
 *   1. 先让 Umi 路由切到目标页（例如 /overview），等目标页的 DOM 真正挂载完成（readySelector 出现）；
 *   2. 采样目标页真实 DOM 作为粒子目标，同时把目标粒子的出生点设为卡片矩形；
 *   3. 卡片淡出、粒子 burst → morph（2.2s，ease 由 shader 内的 smoothstep 控制）；
 *   4. 汇聚到约 80% 时舞台整体淡出（交叉淡入真实页面），470ms 后 resolve，由宿主卸载舞台并释放 WebGL。
 */
import { useEffect, useRef, useState } from 'react';
import { createParticleFx, type ParticleFx } from './particles';

export interface StageTransition {
  /** 把目标页挂载出来（由调用方切换路由/视图） */
  prepareTarget: () => Promise<void> | void;
  /** 采样目标页时的根节点选择器（默认 .ant-pro-layout） */
  rootSelector?: string;
  /** 目标页已挂载完成的标志选择器（默认 .ant-pro-layout .ant-card） */
  readySelector?: string;
}

const DURATION = 2200;
const FADE_START = 0.80;
const FADE_MS = 470;
const READY_TIMEOUT_MS = 3500;

function waitForDom(readySelector: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const exists = () => !!document.querySelector(readySelector);
    if (exists()) { resolve(true); return; }
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      mo.disconnect();
      clearTimeout(timer);
      resolve(ok);
    };
    const mo = new MutationObserver(() => { if (exists()) finish(true); });
    mo.observe(document.body, { childList: true, subtree: true });
    const timer = setTimeout(() => finish(exists()), timeoutMs);
  });
}

export function useLoginStage() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const fxRef = useRef<ParticleFx | null>(null);
  const rafRef = useRef(0);
  const startedAtRef = useRef(0);
  const busyRef = useRef(false);
  const [leaving, setLeaving] = useState(false);
  const [fading, setFading] = useState(false);
  // ready：粒子画布已完成首帧绘制。登录卡片/网格等页面内容在 ready 之前保持隐藏，
  // 保证“页面显示”与“粒子出现”在同一帧完成，不会先看到页面再等粒子补上。
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) { setReady(true); return; }
    const isDark = () => {
      try { return localStorage.getItem('ccp-theme') === 'dark'; } catch { return false; }
    };
    const fx = createParticleFx({ canvas, isDark });
    fxRef.current = fx;
    if (!fx) { setReady(true); return; } // 无 WebGL：舞台退化为静态网格背景 + 卡片

    const loop = (now: number) => {
      if (!startedAtRef.current) startedAtRef.current = now;
      fx.render((now - startedAtRef.current) / 1000);
      rafRef.current = requestAnimationFrame(loop);
    };
    fx.setOpacity(1);
    fx.setMorph(0);
    fx.setScene(1);
    const w = window.innerWidth;
    const h = window.innerHeight;
    fx.setBgSpawnFrom({ left: w / 2 - 190, top: h / 2 - 200, right: w / 2 + 190, bottom: h / 2 + 200 });
    startedAtRef.current = 0;
    cancelAnimationFrame(rafRef.current);
    // 先同步渲染首帧再揭示舞台：setReady 触发的重渲染与首帧在同一帧提交给合成器。
    fx.render(0);
    setReady(true);
    rafRef.current = requestAnimationFrame(loop);

    const onResize = () => { if (!busyRef.current) fx.resize(); };
    const onTheme = () => fx.setTheme();
    window.addEventListener('resize', onResize);
    window.addEventListener('ccp-theme-change', onTheme);
    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('ccp-theme-change', onTheme);
      cancelAnimationFrame(rafRef.current);
      fx.dispose();
      fxRef.current = null;
    };
  }, []);

  /**
   * 登录成功后的舞台退场 + 粒子拼装目标页。
   * 用户偏好减少动效或 WebGL 不可用：直接切到目标页（无动画）。
   */
  const leaveTo = async (t: StageTransition) => {
    if (busyRef.current) return;
    busyRef.current = true;
    const fx = fxRef.current;
    const card = cardRef.current;
    const reduce = typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

    if (!fx || !card || reduce) {
      await Promise.resolve(t.prepareTarget()).catch(() => {});
      return;
    }

    const rect = card.getBoundingClientRect();
    // 1) 卡片淡出；路由先切到目标页（粒子舞台盖在上面，用户暂时看不到真实页面）
    setLeaving(true);
    const readySelector = t.readySelector || '.ant-pro-layout .ant-card';
    const readyPromise = waitForDom(readySelector, READY_TIMEOUT_MS);
    await Promise.resolve(t.prepareTarget()).catch(() => {});
    await readyPromise;
    // 等两帧：确保布局稳定、卡片测量完成，再采样
    await new Promise<void>((res) => requestAnimationFrame(() => requestAnimationFrame(() => res())));

    try { fx.resize(); } catch { /* ignore */ }
    try { fx.setTargetsFromFullPage(); } catch { /* 采样失败也不阻塞登录 */ }
    fx.setBgSpawnFrom(rect);

    // 2) 粒子从卡片位置浮现，同一帧开始 morph
    const t0 = performance.now();
    let fadingStarted = false;
    await new Promise<void>((resolve) => {
      const tick = (now: number) => {
        const p = Math.min(1, (now - t0) / DURATION);
        fx.setOpacity(1);
        fx.setScene(1 - Math.min(1, p / 0.22));
        fx.setMorph(p);
        if (!fadingStarted && p >= FADE_START) {
          fadingStarted = true;
          setFading(true);
          setTimeout(() => resolve(), FADE_MS);
        }
        if (p < 1) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
  };

  return { canvasRef, cardRef, leaving, fading, ready, busyRef, leaveTo };
}
