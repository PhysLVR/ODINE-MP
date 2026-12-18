import { db } from '../storage/db.js';

/**
 * ODINE — Wallpaper Engine
 * Exact wallpaper system with signature masks, CSS patterns, leaves texture,
 * live Canvas animations (galaxy, constellation, particles, flow), and custom images.
 */

export const WALLPAPERS = Object.freeze([
  { id: 'none', kind: 'none', labelFa: 'بدون والپیپر', labelEn: 'None' },
  { id: 'sig-vivid', kind: 'signature', labelFa: 'منشور الماسی', labelEn: 'Diamond Prism' },
  { id: 'galaxy', kind: 'live', labelFa: 'کهکشان', labelEn: 'Galaxy' },
  { id: 'sig-iran', kind: 'signature', labelFa: 'ایران', labelEn: 'Iran' },
  { id: 'sig-petal', kind: 'signature', labelFa: 'گلبرگ نقطه‌ای', labelEn: 'Dotted Petal' },
  { id: 'sig-woven', kind: 'signature', labelFa: 'بافت منشوری', labelEn: 'Woven Prism' },
  { id: 'leaves', kind: 'pattern', labelFa: 'زمینه برگ', labelEn: 'Leaves' },
  { id: 'constellation', kind: 'live', labelFa: 'صورت فلکی', labelEn: 'Constellation' },
  { id: 'particles', kind: 'live', labelFa: 'ذرات آرام', labelEn: 'Calm Particles' },
  { id: 'flow', kind: 'live', labelFa: 'موج جریان', labelEn: 'Flow Waves' },
  { id: 'dots', kind: 'pattern', labelFa: 'نقطه‌چین', labelEn: 'Dots' },
  { id: 'blueprint', kind: 'pattern', labelFa: 'کاغذ میلی‌متری', labelEn: 'Blueprint' },
  { id: 'custom', kind: 'custom', labelFa: 'تصویر شخصی', labelEn: 'Custom Image' }
]);

let layerEl = null;
let liveInstance = null;
let currentId = '';
let pointer = { x: 0, y: 0, active: false };
let customDataUrlCache = null;

export async function hasCustomWallpaper() {
  if (customDataUrlCache) return true;
  const saved = await db.getMeta('customWallpaper', null).catch(() => null);
  if (saved) {
    customDataUrlCache = saved;
    return true;
  }
  return false;
}

function ensureLayer() {
  if (layerEl && layerEl.isConnected) return layerEl;
  const existing = document.getElementById('odine-wallpaper-layer');
  if (existing) {
    layerEl = existing;
    return layerEl;
  }
  const el = document.createElement('div');
  el.id = 'odine-wallpaper-layer';
  el.className = 'odine-wall-layer';
  el.setAttribute('aria-hidden', 'true');
  document.body.prepend(el);
  layerEl = el;
  return el;
}

function readPalette() {
  const cs = getComputedStyle(document.documentElement);
  const pick = (name, fb) => cs.getPropertyValue(name).trim() || fb;
  const theme = document.documentElement.dataset.theme || 'dark';
  return {
    theme,
    accent: pick('--accent', '#6d8bff'),
    text: pick('--text', theme === 'light' ? '#16181d' : '#eceef2')
  };
}

function parseColor(hexOrCss) {
  const s = (hexOrCss || '').trim();
  if (s.startsWith('#')) {
    const h = s.slice(1);
    if (h.length === 3) {
      return [
        parseInt(h[0] + h[0], 16),
        parseInt(h[1] + h[1], 16),
        parseInt(h[2] + h[2], 16)
      ];
    }
    if (h.length >= 6) {
      return [
        parseInt(h.slice(0, 2), 16),
        parseInt(h.slice(2, 4), 16),
        parseInt(h.slice(4, 6), 16)
      ];
    }
  }
  const m = /rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/.exec(s);
  if (m) return [Number(m[1]), Number(m[2]), Number(m[3])];
  return [139, 149, 168];
}

function isReducedMotion() {
  if (document.documentElement.dataset.motion === 'reduced') return true;
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function stopLive() {
  if (liveInstance) {
    liveInstance.destroy();
    liveInstance = null;
  }
}

function mountLiveCanvas(layer, id) {
  const cv = document.createElement('canvas');
  cv.className = 'odine-wall-canvas';
  layer.appendChild(cv);
  const ctx = cv.getContext('2d');
  if (!ctx) return { start() {}, stop() {}, destroy() { cv.remove(); } };

  let w = 0;
  let h = 0;
  let dpr = 1;
  let raf = 0;
  let running = false;
  let lastT = 0;
  let dots = [];
  let nebulae = [];

  function resize() {
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    w = window.innerWidth || 800;
    h = window.innerHeight || 600;
    cv.width = Math.floor(w * dpr);
    cv.height = Math.floor(h * dpr);
    cv.style.width = `${w}px`;
    cv.style.height = `${h}px`;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const area = w * h;
    dots = [];
    nebulae = [];

    if (id === 'galaxy') {
      const nebCount = 3 + Math.floor(Math.random() * 2);
      for (let i = 0; i < nebCount; i++) {
        nebulae.push({
          x: (0.12 + Math.random() * 0.76) * w,
          y: (0.12 + Math.random() * 0.76) * h,
          r: Math.max(w, h) * (0.22 + Math.random() * 0.18),
          tint: i % 3,
          alpha: 0.08 + Math.random() * 0.06
        });
      }
      const clusterCount = 2 + Math.floor(Math.random() * 2);
      for (let c = 0; c < clusterCount; c++) {
        const cx = (0.15 + Math.random() * 0.7) * w;
        const cy = (0.15 + Math.random() * 0.7) * h;
        const spread = Math.min(w, h) * (0.12 + Math.random() * 0.1);
        const starsInCluster = 14 + Math.floor(Math.random() * 12);
        for (let s = 0; s < starsInCluster; s++) {
          const angle = Math.random() * Math.PI * 2;
          const dist = Math.pow(Math.random(), 1.4) * spread;
          dots.push({
            x: cx + Math.cos(angle) * dist,
            y: cy + Math.sin(angle) * dist,
            vx: 0,
            vy: 0,
            r: 0.65 + Math.random() * 1.25,
            phase: Math.random() * Math.PI * 2,
            alpha: 0.35 + Math.random() * 0.5,
            sparkle: s === 0 && Math.random() > 0.35
          });
        }
      }
      const fieldCount = Math.min(55, Math.max(22, Math.round(area / 28000)));
      for (let i = 0; i < fieldCount; i++) {
        dots.push({
          x: Math.random() * w,
          y: Math.random() * h,
          vx: 0,
          vy: 0,
          r: 0.55 + Math.random() * 1.0,
          phase: Math.random() * Math.PI * 2,
          alpha: 0.22 + Math.random() * 0.42,
          sparkle: i < 2
        });
      }
      drawFrame(performance.now());
      return;
    }

    const count = id === 'constellation'
      ? Math.min(95, Math.max(32, Math.round(area / 16000)))
      : id === 'particles'
        ? Math.min(110, Math.max(36, Math.round(area / 14000)))
        : 0;
    for (let i = 0; i < count; i++) {
      dots.push({
        x: Math.random() * w,
        y: Math.random() * h,
        vx: (Math.random() - 0.5) * 0.35,
        vy: (Math.random() - 0.5) * 0.35,
        r: 1 + Math.random() * 1.8,
        phase: Math.random() * Math.PI * 2
      });
    }
  }

  function drawFrame(t) {
    const dt = Math.min(40, Math.max(8, t - (lastT || t - 16)));
    lastT = t;
    const pal = readPalette();
    const [ar, ag, ab] = parseColor(pal.accent);
    const [tr, tg, tb] = parseColor(pal.text);
    const rm = isReducedMotion();

    ctx.clearRect(0, 0, w, h);

    if (id === 'galaxy') {
      for (const neb of nebulae) {
        const g = ctx.createRadialGradient(neb.x, neb.y, 0, neb.x, neb.y, neb.r);
        const nr = neb.tint === 0 ? ar : neb.tint === 1 ? Math.min(255, Math.round(ar * 0.7 + 70)) : Math.min(255, Math.round(ar * 0.6 + 40));
        const ng = neb.tint === 0 ? ag : neb.tint === 1 ? Math.round(ag * 0.65 + 30) : Math.min(255, Math.round(ag * 0.8 + 55));
        const nb = neb.tint === 0 ? ab : neb.tint === 1 ? Math.min(255, Math.round(ab * 0.9 + 60)) : Math.min(255, Math.round(ab * 0.85 + 45));
        g.addColorStop(0, `rgba(${nr},${ng},${nb},${neb.alpha.toFixed(3)})`);
        g.addColorStop(0.55, `rgba(${nr},${ng},${nb},${(neb.alpha * 0.38).toFixed(3)})`);
        g.addColorStop(1, `rgba(${nr},${ng},${nb},0)`);
        ctx.fillStyle = g;
        ctx.fillRect(0, 0, w, h);
      }
      for (const p of dots) {
        const a = p.alpha ?? 0.45;
        const useAccent = p.phase > 4.2;
        ctx.fillStyle = useAccent
          ? `rgba(${ar},${ag},${ab},${a.toFixed(2)})`
          : `rgba(${tr},${tg},${tb},${a.toFixed(2)})`;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        ctx.fill();
        if (p.sparkle) {
          const s = p.r * 3.2;
          ctx.strokeStyle = `rgba(${tr},${tg},${tb},${(a * 0.55).toFixed(2)})`;
          ctx.lineWidth = 0.8;
          ctx.beginPath();
          ctx.moveTo(p.x - s, p.y);
          ctx.lineTo(p.x + s, p.y);
          ctx.moveTo(p.x, p.y - s);
          ctx.lineTo(p.x, p.y + s);
          ctx.stroke();
        }
      }
      return;
    }

    if (id === 'constellation') {
      const linkDist = 135;
      for (let i = 0; i < dots.length; i++) {
        const p = dots[i];
        if (!rm) {
          p.x += p.vx * (dt / 16);
          p.y += p.vy * (dt / 16);
          if (p.x < 0 || p.x > w) p.vx *= -1;
          if (p.y < 0 || p.y > h) p.vy *= -1;
        }
        const alpha = 0.25 + 0.25 * Math.sin(t * 0.0015 + p.phase);
        ctx.fillStyle = `rgba(${ar},${ag},${ab},${alpha.toFixed(2)})`;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        ctx.fill();

        for (let j = i + 1; j < dots.length; j++) {
          const q = dots[j];
          const d = Math.hypot(p.x - q.x, p.y - q.y);
          if (d < linkDist) {
            const la = (1 - d / linkDist) * 0.18;
            ctx.strokeStyle = `rgba(${ar},${ag},${ab},${la.toFixed(3)})`;
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(p.x, p.y);
            ctx.lineTo(q.x, q.y);
            ctx.stroke();
          }
        }
        if (pointer.active && !rm) {
          const pd = Math.hypot(p.x - pointer.x, p.y - pointer.y);
          if (pd < 150) {
            const la = (1 - pd / 150) * 0.28;
            ctx.strokeStyle = `rgba(${ar},${ag},${ab},${la.toFixed(3)})`;
            ctx.beginPath();
            ctx.moveTo(p.x, p.y);
            ctx.lineTo(pointer.x, pointer.y);
            ctx.stroke();
          }
        }
      }
    } else if (id === 'particles') {
      for (const p of dots) {
        if (!rm) {
          p.x += p.vx * (dt / 14);
          p.y += (p.vy - 0.12) * (dt / 14);
          if (pointer.active) {
            const dx = p.x - pointer.x;
            const dy = p.y - pointer.y;
            const d = Math.hypot(dx, dy);
            if (d < 120 && d > 1) {
              p.x += (dx / d) * 0.8;
              p.y += (dy / d) * 0.8;
            }
          }
          if (p.y < -10) p.y = h + 10;
          if (p.y > h + 10) p.y = -10;
          if (p.x < -10) p.x = w + 10;
          if (p.x > w + 10) p.x = -10;
        }
        ctx.fillStyle = `rgba(${ar},${ag},${ab},0.34)`;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r * 1.1, 0, Math.PI * 2);
        ctx.fill();
      }
    } else if (id === 'flow') {
      const lines = 7;
      for (let i = 0; i < lines; i++) {
        ctx.strokeStyle = `rgba(${ar},${ag},${ab},${(0.08 + i * 0.025).toFixed(3)})`;
        ctx.lineWidth = 1.25;
        ctx.beginPath();
        const baseY = (h / (lines + 1)) * (i + 1);
        for (let x = 0; x <= w; x += 28) {
          const phase = rm ? i * 0.7 : t * 0.0007 + i * 0.7;
          const y = baseY + Math.sin(x * 0.004 + phase) * 28 + Math.cos(x * 0.002 - phase) * 14;
          if (x === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.stroke();
      }
    }

    if (running && !rm) {
      raf = requestAnimationFrame(drawFrame);
    }
  }

  function start() {
    if (running) return;
    running = true;
    lastT = 0;
    if (id === 'galaxy') {
      drawFrame(performance.now());
    } else {
      raf = requestAnimationFrame(drawFrame);
    }
  }
  function stop() {
    running = false;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
  }
  function destroy() {
    stop();
    window.removeEventListener('resize', resize);
    cv.remove();
  }

  resize();
  window.addEventListener('resize', resize, { passive: true });
  start();

  return { start, stop, destroy };
}

export async function saveCustomWallpaper(file) {
  if (!file || !file.type.startsWith('image/')) return null;
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
  customDataUrlCache = dataUrl;
  await db.setMeta('customWallpaper', dataUrl);
  return dataUrl;
}

export async function applyWallpaper(id = 'none') {
  const layer = ensureLayer();
  stopLive();
  layer.className = 'odine-wall-layer';
  layer.style.backgroundImage = '';
  layer.innerHTML = '';
  currentId = id || 'none';

  document.documentElement.dataset.wallpaper = currentId;

  if (currentId === 'none') {
    layer.hidden = true;
    return;
  }
  layer.hidden = false;

  if (currentId.startsWith('sig-')) {
    layer.classList.add(`is-sig-${currentId.slice(4)}`);
    return;
  }
  if (currentId === 'dots' || currentId === 'blueprint' || currentId === 'leaves') {
    layer.classList.add(`is-pat-${currentId}`);
    return;
  }
  if (currentId === 'custom') {
    const dataUrl = customDataUrlCache || await db.getMeta('customWallpaper', null);
    if (dataUrl) {
      customDataUrlCache = dataUrl;
      const img = document.createElement('img');
      img.className = 'odine-wall-img';
      img.alt = '';
      img.src = dataUrl;
      layer.appendChild(img);
    }
    return;
  }
  if (['galaxy', 'constellation', 'particles', 'flow'].includes(currentId)) {
    liveInstance = mountLiveCanvas(layer, currentId);
  }
}

window.addEventListener('pointermove', (e) => {
  pointer.x = e.clientX;
  pointer.y = e.clientY;
  pointer.active = true;
}, { passive: true });
window.addEventListener('pointerleave', () => {
  pointer.active = false;
}, { passive: true });
document.addEventListener('visibilitychange', () => {
  if (!liveInstance) return;
  if (document.hidden) liveInstance.stop();
  else liveInstance.start();
});
