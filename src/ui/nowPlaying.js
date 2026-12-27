import { store } from '../core/store.js';
import { bus } from '../core/eventBus.js';
import { audioEngine } from '../audio/engine.js';
import { updateActiveLyricHighlight } from './rightPanel.js';
import { num } from '../i18n/index.js';

/**
 * ODINE — Full-Screen Now Playing Overlay
 * Upgraded Reactive Cover-Perimeter Acoustic Halo (#np-cover-stroke):
 *  - Per-point FFT-mapped trembling contour ribbon hugging the album cover
 *  - Soft translucent acoustic fill wash between cover edge & crest
 *  - Trailing slower-decay whisper echo stroke for liquid hi-fi depth
 *  - 64 razor-thin radial perimeter spectrum ticks responding to live frequencies
 *  - Subtle bass-reactive GPU scale pulse on the cover artwork itself
 *  - Playback Speed cycler (0.75× / 1× / 1.25× / 1.5× / 2×)
 *  - Sleep Timer (Off / 15m / 30m / 45m / 60m) with classy 1.8s fade-out
 */

function hexToRgba(color, alpha) {
  const c = (color || '').trim();
  if (c.startsWith('#')) {
    const hex = c.slice(1);
    const full = hex.length === 3
      ? hex.split('').map((ch) => ch + ch).join('')
      : hex;
    const n = parseInt(full, 16);
    if (!Number.isNaN(n)) {
      const r = (n >> 16) & 255;
      const g = (n >> 8) & 255;
      const b = n & 255;
      return `rgba(${r}, ${g}, ${b}, ${alpha})`;
    }
  }
  const m = c.match(/rgba?\((\d+)[,\s]+(\d+)[,\s]+(\d+)/i);
  if (m) return `rgba(${m[1]}, ${m[2]}, ${m[3]}, ${alpha})`;
  return `rgba(99, 102, 241, ${alpha})`;
}

/* ── Accurate Cover Art Color Extraction (24-hue saturation-weighted bucketing) ── */
function rgbToHsl(r, g, b) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) * 0.5;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) / 6;
  else if (max === gn) h = ((bn - rn) / d + 2) / 6;
  else h = ((rn - gn) / d + 4) / 6;
  return [h * 360, s, l];
}

function hslToHex(h, s, l) {
  const hue = ((h % 360) + 360) % 360;
  const sat = Math.max(0, Math.min(1, s));
  const lig = Math.max(0, Math.min(1, l));
  const c = (1 - Math.abs(2 * lig - 1)) * sat;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = lig - c * 0.5;
  let r1 = 0; let g1 = 0; let b1 = 0;
  if (hue < 60) { r1 = c; g1 = x; }
  else if (hue < 120) { r1 = x; g1 = c; }
  else if (hue < 180) { g1 = c; b1 = x; }
  else if (hue < 240) { g1 = x; b1 = c; }
  else if (hue < 300) { r1 = x; b1 = c; }
  else { r1 = c; b1 = x; }
  const toHex = (v) => Math.round((v + m) * 255).toString(16).padStart(2, '0');
  return `#${toHex(r1)}${toHex(g1)}${toHex(b1)}`;
}

const coverPaletteCache = new Map();
const _paletteCanvas = document.createElement('canvas');
_paletteCanvas.width = 48;
_paletteCanvas.height = 48;
const _paletteCtx = _paletteCanvas.getContext('2d', { willReadFrequently: true });

function extractCoverPalette(imgEl) {
  if (!imgEl || !imgEl.src || !imgEl.complete || !imgEl.naturalWidth || !_paletteCtx) return null;
  const key = imgEl.currentSrc || imgEl.src;
  if (coverPaletteCache.has(key)) return coverPaletteCache.get(key);
  try {
    _paletteCtx.clearRect(0, 0, 48, 48);
    _paletteCtx.drawImage(imgEl, 0, 0, 48, 48);
    const { data } = _paletteCtx.getImageData(0, 0, 48, 48);
    const BUCKETS = 24;
    const weights = new Float32Array(BUCKETS);
    const sumSin = new Float32Array(BUCKETS);
    const sumCos = new Float32Array(BUCKETS);
    const sumS = new Float32Array(BUCKETS);
    const sumL = new Float32Array(BUCKETS);
    let totalValid = 0;

    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < 128) continue;
      const [h, s, l] = rgbToHsl(data[i], data[i + 1], data[i + 2]);
      // Skip dead black, blown-out white, and muddy greys so vivid accents (like red on black) win
      if (l < 0.08 || l > 0.94 || s < 0.14) continue;
      const lumBal = 1 - Math.abs(l - 0.5) * 1.35;
      if (lumBal <= 0.08) continue;
      const w = (s * s) * lumBal;
      const b = Math.floor(h / (360 / BUCKETS)) % BUCKETS;
      const rad = (h * Math.PI) / 180;
      weights[b] += w;
      sumSin[b] += Math.sin(rad) * w;
      sumCos[b] += Math.cos(rad) * w;
      sumS[b] += s * w;
      sumL[b] += l * w;
      totalValid += w;
    }

    if (totalValid < 0.6) {
      coverPaletteCache.set(key, null);
      return null;
    }

    const candidates = [];
    for (let b = 0; b < BUCKETS; b++) {
      if (weights[b] <= 0.05) continue;
      const avgH = ((Math.atan2(sumSin[b], sumCos[b]) * 180) / Math.PI + 360) % 360;
      const avgS = sumS[b] / weights[b];
      const avgL = sumL[b] / weights[b];
      candidates.push({ h: avgH, s: avgS, l: avgL, w: weights[b] });
    }
    candidates.sort((a, b) => b.w - a.w);
    if (!candidates.length) {
      coverPaletteCache.set(key, null);
      return null;
    }

    const hueDist = (h1, h2) => {
      const d = Math.abs(h1 - h2) % 360;
      return Math.min(d, 360 - d);
    };
    const boostColor = (c, lMin = 0.48, lMax = 0.64, sFloor = 0.68) => (
      hslToHex(
        c.h,
        Math.max(sFloor, Math.min(0.96, c.s * 1.12)),
        Math.max(lMin, Math.min(lMax, c.l < 0.45 ? 0.50 + c.l * 0.16 : c.l))
      )
    );

    const p = candidates[0];
    const picked = [p];
    for (let i = 1; i < candidates.length && picked.length < 3; i++) {
      const cand = candidates[i];
      if (cand.w < p.w * 0.14) break;
      if (picked.every((x) => hueDist(x.h, cand.h) >= 24)) picked.push(cand);
    }

    const c1 = boostColor(picked[0], 0.49, 0.62, 0.74);
    const c2 = picked[1]
      ? boostColor(picked[1], 0.52, 0.65, 0.70)
      : hslToHex(p.h + 24, Math.max(0.76, Math.min(0.96, p.s * 1.1)), 0.58);
    const c3 = picked[2]
      ? boostColor(picked[2], 0.48, 0.62, 0.68)
      : hslToHex(p.h - 22, Math.max(0.72, Math.min(0.95, p.s * 1.08)), 0.50);

    const palette = [c1, c2, c3];
    coverPaletteCache.set(key, palette);
    return palette;
  } catch {
    coverPaletteCache.set(key, null);
    return null;
  }
}

/**
 * Samples a point + outward normal on a rounded-rectangle perimeter at normalized position u in [0, 1).
 */
function sampleRoundedRect(u, x, y, size, radius) {
  const r = Math.min(radius, size * 0.5);
  const straight = size - 2 * r;
  const arcLen = Math.PI * 0.5 * r;
  const totalLen = 4 * straight + 4 * arcLen;
  let d = (((u * totalLen) % totalLen) + totalLen) % totalLen;

  if (d < straight) {
    return { px: x + r + d, py: y, nx: 0, ny: -1 };
  }
  d -= straight;
  if (d < arcLen) {
    const a = -Math.PI / 2 + d / r;
    const nx = Math.cos(a); const ny = Math.sin(a);
    return { px: x + size - r + nx * r, py: y + r + ny * r, nx, ny };
  }
  d -= arcLen;
  if (d < straight) {
    return { px: x + size, py: y + r + d, nx: 1, ny: 0 };
  }
  d -= straight;
  if (d < arcLen) {
    const a = d / r;
    const nx = Math.cos(a); const ny = Math.sin(a);
    return { px: x + size - r + nx * r, py: y + size - r + ny * r, nx, ny };
  }
  d -= arcLen;
  if (d < straight) {
    return { px: x + size - r - d, py: y + size, nx: 0, ny: 1 };
  }
  d -= straight;
  if (d < arcLen) {
    const a = Math.PI / 2 + d / r;
    const nx = Math.cos(a); const ny = Math.sin(a);
    return { px: x + r + nx * r, py: y + size - r + ny * r, nx, ny };
  }
  d -= arcLen;
  if (d < straight) {
    return { px: x, py: y + size - r - d, nx: -1, ny: 0 };
  }
  d -= straight;
  const a = Math.PI + d / r;
  const nx = Math.cos(a); const ny = Math.sin(a);
  return { px: x + r + nx * r, py: y + r + ny * r, nx, ny };
}

function traceClosedCurve(ctx, pts) {
  const n = pts.length;
  ctx.beginPath();
  const last = pts[n - 1];
  const first = pts[0];
  ctx.moveTo((last.x + first.x) * 0.5, (last.y + first.y) * 0.5);
  for (let i = 0; i < n; i++) {
    const p = pts[i];
    const next = pts[(i + 1) % n];
    ctx.quadraticCurveTo(p.x, p.y, (p.x + next.x) * 0.5, (p.y + next.y) * 0.5);
  }
  ctx.closePath();
}

export function initNowPlaying() {
  const np = document.querySelector('.np');
  const strokeCanvas = document.getElementById('np-cover-stroke');
  const sCtx = strokeCanvas ? strokeCanvas.getContext('2d') : null;
  const coverEl = document.getElementById('np-cover');
  const speedBtn = document.getElementById('np-speed-btn');
  const sleepBtn = document.getElementById('np-sleep-btn');
  const toggleLyricsBtn = document.getElementById('np-toggle-lyrics');
  const lyricsBtnLbl = document.getElementById('np-lyrics-btn-lbl');
  const focusFavBtn = document.getElementById('np-focus-fav');
  const mobTabsWrap = np?.querySelector('.np-mob-tabs');
  const mobTabBtns = np?.querySelectorAll('[data-np-tab-btn]') || [];
  const TAB_ORDER = { cover: 0, lyrics: 1, queue: 2 };
  let currentNpTab = 'cover';

  const npLeft = np?.querySelector('.np-left');
  const npMeta = np?.querySelector('.np-meta');
  const npStage = np?.querySelector('.np-stage');
  const npProgress = np?.querySelector('.np-progress');
  const npControls = np?.querySelector('.np-controls');
  const npFooter = np?.querySelector('.np-footer');
  let activeGhost = null;
  let activeAnims = [];

  const cleanupTabMorph = () => {
    activeAnims.forEach((a) => { try { a.cancel(); } catch {} });
    activeAnims = [];
    if (activeGhost) {
      activeGhost.remove();
      activeGhost = null;
    }
  };

  const makeLeftGhost = (rect) => {
    if (!npLeft || !rect || rect.height === 0) return null;
    const ghost = npLeft.cloneNode(true);
    ghost.className = 'np-left np-left-morph-ghost';
    ghost.setAttribute('aria-hidden', 'true');
    ghost.style.position = 'fixed';
    ghost.style.left = `${rect.left}px`;
    ghost.style.top = `${rect.top}px`;
    ghost.style.width = `${rect.width}px`;
    ghost.style.height = `${rect.height}px`;
    ghost.style.margin = '0';
    ghost.style.padding = '0';
    ghost.style.pointerEvents = 'none';
    ghost.style.zIndex = '65';
    ghost.style.transformOrigin = 'center center';
    ghost.style.willChange = 'transform, opacity';

    // Copy live visualizer canvas pixels onto the cloned canvas so it exits intact
    const srcCanvas = npLeft.querySelector('canvas');
    const dstCanvas = ghost.querySelector('canvas');
    if (srcCanvas && dstCanvas && srcCanvas.width > 0 && srcCanvas.height > 0) {
      dstCanvas.width = srcCanvas.width;
      dstCanvas.height = srcCanvas.height;
      const ctx = dstCanvas.getContext('2d');
      if (ctx) {
        try { ctx.drawImage(srcCanvas, 0, 0); } catch {}
      }
    }
    np.appendChild(ghost);
    return ghost;
  };

  const flipElement = (el, prevRect, easing, duration, extraKeyframes = null) => {
    if (!el || !prevRect || prevRect.height === 0 || !el.animate) return;
    const nextRect = el.getBoundingClientRect();
    if (!nextRect || nextRect.height === 0) return;
    const dx = prevRect.left - nextRect.left;
    const dy = prevRect.top - nextRect.top;
    if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return;
    const anim = el.animate(
      extraKeyframes || [
        { transform: `translate3d(${dx}px, ${dy}px, 0)` },
        { transform: 'translate3d(0, 0, 0)' }
      ],
      { duration, easing, fill: 'none' }
    );
    activeAnims.push(anim);
  };

  const setNpTab = (tabName = 'cover') => {
    const valid = tabName === 'lyrics' || tabName === 'queue' ? tabName : 'cover';
    const prevTab = currentNpTab;
    const isMobile = window.innerWidth <= 820;
    const reduced = document.documentElement.dataset.motion === 'reduced' ||
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const shouldMorph = Boolean(
      np && isMobile && !reduced && prevTab !== valid &&
      (prevTab === 'cover' || valid === 'cover')
    );

    cleanupTabMorph();

    const leavingCover = shouldMorph && prevTab === 'cover' && valid !== 'cover';
    const enteringCover = shouldMorph && prevTab !== 'cover' && valid === 'cover';

    const leftBefore = leavingCover ? npLeft?.getBoundingClientRect() : null;
    const metaBefore = shouldMorph ? npMeta?.getBoundingClientRect() : null;
    const progressBefore = shouldMorph ? npProgress?.getBoundingClientRect() : null;
    const controlsBefore = shouldMorph ? npControls?.getBoundingClientRect() : null;

    if (leavingCover && leftBefore) {
      activeGhost = makeLeftGhost(leftBefore);
    }

    currentNpTab = valid;
    if (np) np.dataset.npTab = valid;
    if (mobTabsWrap) mobTabsWrap.style.setProperty('--np-tab-idx', String(TAB_ORDER[valid] ?? 0));
    mobTabBtns.forEach((btn) => {
      const active = btn.dataset.npTabBtn === valid;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    });

    if (shouldMorph) {
      const duration = 430;
      const easing = 'cubic-bezier(0.22, 1, 0.36, 1)';

      // Morph shared elements (title/artist, seekbar, transport) between old & new positions
      flipElement(npMeta, metaBefore, easing, duration);
      flipElement(npProgress, progressBefore, easing, duration);
      flipElement(npControls, controlsBefore, easing, duration);

      if (leavingCover) {
        // Cover + visualizer travel smoothly upward and exit the top edge
        if (activeGhost && activeGhost.animate) {
          const exitY = -(leftBefore.bottom + 44);
          const anim = activeGhost.animate([
            { transform: 'translate3d(0, 0, 0) scale(1)', opacity: 1 },
            { transform: `translate3d(0, ${exitY}px, 0) scale(0.92)`, opacity: 0 }
          ], { duration, easing, fill: 'forwards' });
          activeAnims.push(anim);
          anim.onfinish = () => {
            if (activeGhost) { activeGhost.remove(); activeGhost = null; }
          };
        }
        // Fade incoming stage (Lyrics / Queue) softly into place
        if (npStage?.animate) {
          activeAnims.push(npStage.animate([
            { opacity: 0, transform: 'translate3d(0, 18px, 0)' },
            { opacity: 1, transform: 'translate3d(0, 0, 0)' }
          ], { duration: 360, delay: 70, easing, fill: 'both' }));
        }
      } else if (enteringCover) {
        // Cover + visualizer glide back down from above the top edge into the hero slot
        if (npLeft?.animate) {
          const leftAfter = npLeft.getBoundingClientRect();
          const enterY = -(leftAfter.bottom + 44);
          activeAnims.push(npLeft.animate([
            { transform: `translate3d(0, ${enterY}px, 0) scale(0.92)`, opacity: 0 },
            { transform: 'translate3d(0, 0, 0) scale(1)', opacity: 1 }
          ], { duration, easing, fill: 'none' }));
        }
        // Soft fade-in for the cover footer (volume & quick actions)
        if (npFooter?.animate) {
          activeAnims.push(npFooter.animate([
            { opacity: 0 },
            { opacity: 1 }
          ], { duration: 300, delay: 80, easing, fill: 'both' }));
        }
      }
    }

    if (valid === 'lyrics') {
      requestAnimationFrame(() => {
        updateActiveLyricHighlight(document.getElementById('np-lyrics'), store.get('activeLyricIndex'), true);
      });
    } else if (valid === 'cover') {
      requestAnimationFrame(syncCanvasSize);
    }
  };
  if (mobTabsWrap) mobTabsWrap.style.setProperty('--np-tab-idx', '0');

  mobTabBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      setNpTab(btn.dataset.npTabBtn);
      btn.blur?.();
    });
  });

  const syncFocusFav = () => {
    if (!focusFavBtn) return;
    const trackId = store.get('currentTrackId');
    const isFav = Boolean(trackId && store.get('favorites').has(trackId));
    focusFavBtn.classList.toggle('on', isFav);
    focusFavBtn.setAttribute('aria-pressed', String(isFav));
  };
  if (focusFavBtn) {
    syncFocusFav();
    bus.on('state:currentTrackId', syncFocusFav);
    bus.on('state:favorites', syncFocusFav);
    focusFavBtn.addEventListener('click', () => {
      document.querySelector('.pb-left .js-fav')?.click();
      focusFavBtn.blur?.();
    });
  }

  /* ── Hide / Show Lyrics (Album-Focus Mode) ──
     Focus-action labels are declarative (data-i18n) — only the dock lyrics
     chip needs a manual sync because its label flips with lyric visibility. */
  const syncLyricsToggleLabel = () => {
    const isFa = store.get('settings').lang === 'fa';
    if (lyricsBtnLbl) lyricsBtnLbl.textContent = isFa ? 'متن' : 'Lyrics';
  };
  if (toggleLyricsBtn) {
    syncLyricsToggleLabel();
    bus.on('i18n:changed', syncLyricsToggleLabel);
    const toggleLyricsVisibility = () => {
      const hidden = np.classList.toggle('lyrics-hidden');
      toggleLyricsBtn.classList.toggle('active', !hidden);
      toggleLyricsBtn.setAttribute('aria-pressed', String(!hidden));
      toggleLyricsBtn.blur?.();
      requestAnimationFrame(() => {
        syncCanvasSize();
        if (!hidden) {
          updateActiveLyricHighlight(document.getElementById('np-lyrics'), store.get('activeLyricIndex'), true);
        }
      });
    };
    const openLyricsSourceMenu = () => {
      const isFa = store.get('settings').lang === 'fa';
      const items = [
        { value: 'lyricsplus', label: isFa ? 'دریافت Enhanced (BetterLyrics / Bini)' : 'Fetch Enhanced (BetterLyrics / Bini)' },
        { value: 'lrclib', label: isFa ? 'دریافت از LRCLIB' : 'Fetch from LRCLIB' },
        { value: 'netease', label: isFa ? 'دریافت از NetEase' : 'Fetch from NetEase' },
        { value: 'auto', label: isFa ? 'جست‌وجوی ترکیبی' : 'Auto (All sources)' },
        { value: 'studio', label: isFa ? 'باز کردن استودیو' : 'Open Lyrics Studio' }
      ];
      activePopoverBtn = toggleLyricsBtn;
      popover.innerHTML = items.map((item) => `
        <button class="np-pop-item" type="button" data-lyr-src="${item.value}" role="menuitem">
          <span>${item.label}</span>
          <span class="np-pop-dot" aria-hidden="true"></span>
        </button>
      `).join('');
      popover.querySelectorAll('[data-lyr-src]').forEach((el) => {
        el.addEventListener('click', () => {
          const src = el.dataset.lyrSrc;
          closePopover();
          toggleLyricsBtn.blur?.();
          if (src === 'studio') {
            document.querySelector('[data-action="open-lyrics-studio"]')?.click();
          } else {
            bus.emit('lyrics:fetch-source', { source: src, trackId: store.get('currentTrackId') });
          }
        });
      });
      const rect = toggleLyricsBtn.getBoundingClientRect();
      popover.classList.add('open');
      const popRect = popover.getBoundingClientRect();
      const left = Math.max(12, Math.min(window.innerWidth - popRect.width - 12, rect.left + rect.width / 2 - popRect.width / 2));
      const top = Math.max(12, rect.top - popRect.height - 10);
      popover.style.left = `${left}px`;
      popover.style.top = `${top}px`;
    };
    let lyrHoldTimer = null;
    let lyrHeld = false;
    toggleLyricsBtn.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      lyrHeld = false;
      if (lyrHoldTimer) clearTimeout(lyrHoldTimer);
      lyrHoldTimer = setTimeout(() => {
        lyrHeld = true;
        if (navigator.vibrate) try { navigator.vibrate(10); } catch {}
        openLyricsSourceMenu();
      }, 420);
    });
    const clearLyrHold = () => { if (lyrHoldTimer) { clearTimeout(lyrHoldTimer); lyrHoldTimer = null; } };
    toggleLyricsBtn.addEventListener('pointerup', clearLyrHold);
    toggleLyricsBtn.addEventListener('pointerleave', clearLyrHold);
    toggleLyricsBtn.addEventListener('pointercancel', clearLyrHold);
    toggleLyricsBtn.addEventListener('click', (e) => {
      if (lyrHeld) { e.preventDefault(); e.stopPropagation(); lyrHeld = false; return; }
      toggleLyricsVisibility();
    });
  }

  let returnFocus = null;
  let vizRaf = null;
  let lastVizTs = 0;
  let phase = 0;
  let strokeSize = 360;

  // Upgraded per-point FFT halo physics
  const SEGMENTS = 108;
  const TICKS = 112;
  const primaryDisp = new Float32Array(SEGMENTS);
  const echoDisp = new Float32Array(SEGMENTS);
  const tickEnergy = new Float32Array(TICKS);
  const peakEnergy = new Float32Array(TICKS);
  let smoothBass = 0;
  let smoothMid = 0;
  let smoothHigh = 0;
  let bassBaseline = 0;
  let beatPulse = 0;
  let beatCooldown = 0;
  let orbitAngle = 0;
  let shockwaves = [];
  let smoothCoverScale = 1;

  let accentHex = '#6366f1';
  let textHex = '#f4f4f5';
  let lastPaletteSrc = '';
  let activeCoverPalette = null;
  const auroraBands = new Float32Array(8);

  const syncCoverPalette = () => {
    const img = coverEl?.querySelector('img');
    const src = img ? (img.currentSrc || img.src || '') : '';
    if (!src) {
      lastPaletteSrc = '';
      activeCoverPalette = null;
      return;
    }
    if (!img.complete || !img.naturalWidth) {
      if (!img.dataset.vizPalBound) {
        img.dataset.vizPalBound = '1';
        img.addEventListener('load', () => {
          lastPaletteSrc = '';
          syncCoverPalette();
        }, { once: true });
      }
      return;
    }
    if (src === lastPaletteSrc) return;
    lastPaletteSrc = src;
    activeCoverPalette = extractCoverPalette(img);
  };

  const refreshColors = () => {
    const cs = getComputedStyle(document.documentElement);
    accentHex = cs.getPropertyValue('--accent').trim() || '#6366f1';
    textHex = cs.getPropertyValue('--text').trim() || '#f4f4f5';
    syncCoverPalette();
  };

  const syncCanvasSize = () => {
    if (!strokeCanvas || !sCtx) return;
    const dpr = Math.min(2.5, window.devicePixelRatio || 1);
    const sRect = strokeCanvas.getBoundingClientRect();
    const size = Math.max(180, Math.round(sRect.width || 360));
    if (strokeCanvas.width !== Math.round(size * dpr) || strokeCanvas.height !== Math.round(size * dpr)) {
      strokeCanvas.width = Math.round(size * dpr);
      strokeCanvas.height = Math.round(size * dpr);
      strokeSize = size;
      sCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
  };

  if (strokeCanvas && typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(syncCanvasSize);
    ro.observe(strokeCanvas);
  }

  bus.on('state:settings', refreshColors);
  bus.on('i18n:changed', refreshColors);

  const drawHalo = (now = performance.now()) => {
    if (!np.classList.contains('open') || !sCtx || !strokeCanvas) {
      vizRaf = null;
      return;
    }

    const dt = lastVizTs ? Math.min(0.05, Math.max(0.001, (now - lastVizTs) / 1000)) : 1 / 60;
    lastVizTs = now;
    phase += dt;

    const size = strokeSize;
    sCtx.clearRect(0, 0, size, size);

    const bins = audioEngine.getFrequencyBins();
    const isPlaying = store.get('isPlaying');
    const reduced = document.documentElement.dataset.motion === 'reduced';
    const isSwitching = np.dataset.animating === '1';

    // Crisp, punchy envelopes tuned for sharper beat response
    const fastAttack = 1 - Math.exp(-42 * dt);
    const fastDecay = 1 - Math.exp(-11.5 * dt);
    const echoAttack = 1 - Math.exp(-18 * dt);
    const echoDecay = 1 - Math.exp(-5.4 * dt);

    // Compute weighted sub-bass/kick, mid/vocal, and high/air energy (fftSize=512 -> 256 bins)
    let bassRaw = 0;
    let midRaw = 0;
    let highRaw = 0;
    if (bins && isPlaying && bins.length > 24) {
      const bLen = Math.min(bins.length, 9);
      let bWeight = 0;
      for (let i = 0; i < bLen; i++) {
        const w = i < 4 ? 1.45 : 1.0;
        bassRaw += (bins[i] / 255) * w;
        bWeight += w;
      }
      bassRaw = Math.min(1, Math.pow(bassRaw / Math.max(1, bWeight), 0.88) * 1.18);

      const mEnd = Math.min(bins.length, 38);
      for (let i = 9; i < mEnd; i++) midRaw += bins[i];
      midRaw = Math.min(1, Math.pow(midRaw / (Math.max(1, mEnd - 9) * 255), 0.9) * 1.25);

      const hEnd = Math.min(bins.length, 96);
      for (let i = 38; i < hEnd; i++) highRaw += bins[i];
      highRaw = Math.min(1, Math.pow(highRaw / (Math.max(1, hEnd - 38) * 255), 0.85) * 1.38);
    }

    smoothBass += (bassRaw - smoothBass) * (bassRaw > smoothBass ? fastAttack : fastDecay);
    smoothMid += (midRaw - smoothMid) * (midRaw > smoothMid ? fastAttack : fastDecay);
    smoothHigh += (highRaw - smoothHigh) * (highRaw > smoothHigh ? fastAttack : fastDecay);

    // Adaptive transient beat detector (works at both loud and soft listening volumes)
    if (beatCooldown > 0) beatCooldown -= dt;
    const baseRate = bassRaw > bassBaseline ? (1 - Math.exp(-3.2 * dt)) : (1 - Math.exp(-1.5 * dt));
    bassBaseline += (bassRaw - bassBaseline) * baseRate;
    const deltaBass = bassRaw - bassBaseline;
    if (isPlaying && bassRaw > 0.14 && deltaBass > 0.085 && beatCooldown <= 0) {
      const strength = Math.min(1, 0.55 + deltaBass * 2.4);
      beatPulse = Math.max(beatPulse, strength);
      beatCooldown = 0.17;
      if (!reduced && shockwaves.length < 6) {
        shockwaves.push({ r: 0, alpha: 0.72 * strength, speed: 95 + strength * 70, w: 1.4 + strength * 1.6 });
      }
    }
    beatPulse *= Math.exp(-8.5 * dt);
    if (beatPulse < 0.004) beatPulse = 0;
    orbitAngle += dt * (isPlaying ? (0.75 + smoothBass * 1.4 + beatPulse * 2.2) : 0.22);

    // Elastic damped play/pause pullback + expressive beat-reactive pulse on cover art
    if (coverEl) {
      if (isSwitching) {
        if (coverEl.style.transform) coverEl.style.transform = '';
      } else {
        const targetCoverScale = reduced
          ? 1
          : (isPlaying ? 1 + smoothBass * 0.032 + beatPulse * 0.022 : 0.955);
        const coverRate = isPlaying ? 9.5 : 5.2;
        smoothCoverScale += (targetCoverScale - smoothCoverScale) * (1 - Math.exp(-coverRate * dt));
        coverEl.style.transform = `translate3d(0, 0, 0) scale(${smoothCoverScale.toFixed(4)})`;
      }
    }

    // Geometry: derive padding dynamically from real cover size so visualizer never clips flat
    const coverW = coverEl ? coverEl.offsetWidth : 0;
    const insetPad = (coverW > 0 && coverW < size - 16)
      ? Math.round((size - coverW) * 0.5)
      : Math.round(size * 0.16);
    const rectSize = size - insetPad * 2;
    const maxSafeR = size * 0.482;
    const radius = 22;
    const sObj = store.get('settings');
    const vizStyle = sObj.visualizerStyle || 'halo';
    const isEmptyCover = Boolean(coverEl?.classList.contains('is-empty'));
    const rawInt = Number(sObj.visualizerIntensity);
    const intensity = Math.max(0.5, Math.min(2.0, Number.isFinite(rawInt) ? rawInt : 1));
    const bassI = smoothBass * intensity;
    const midI = smoothMid * intensity;
    const highI = smoothHigh * intensity;
    const beatI = beatPulse * intensity;

    // Resolve live palette: extracted cover art colors when enabled, otherwise app theme accent
    syncCoverPalette();
    const useCoverColor = sObj.visualizerCoverColor !== false;
    const [cPrimary, cSecondary, cTertiary] = (useCoverColor && activeCoverPalette)
      ? activeCoverPalette
      : [accentHex, '#38bdf8', '#c084fc'];

    // Consistent primary color on empty covers prevents abrupt color shifting between play/pause
    const activeTickColor = isEmptyCover ? cPrimary : textHex;

    /* ── 1. High-Density Spectrum (112 razor-thin bars + peak-hold dots) ── */
    if (vizStyle === 'bars') {
      const BAR_COUNT = TICKS; // 112 crisp radial lines
      const maxLen = 28 * intensity;
      for (let i = 0; i < BAR_COUNT; i++) {
        const u = i / BAR_COUNT;
        const sym = Math.abs(Math.sin(u * Math.PI * 2));
        const logIdx = Math.pow(sym, 1.35);
        let target = isPlaying ? 0.08 : 0.04;
        if (bins && isPlaying && bins.length > 0) {
          const bIdx = Math.min(bins.length - 1, Math.floor(logIdx * (bins.length * 0.44)));
          target = Math.min(1.35, Math.max(0.05, Math.pow(bins[bIdx] / 255, 0.84) * 1.15 * intensity + beatI * 0.18));
        }
        const prev = tickEnergy[i];
        const e = prev + (target - prev) * (target > prev ? fastAttack : fastDecay);
        tickEnergy[i] = e;

        if (e > peakEnergy[i]) peakEnergy[i] = e;
        else peakEnergy[i] = Math.max(0, peakEnergy[i] - dt * 0.42);

        const s = sampleRoundedRect(u, insetPad, insetPad, rectSize, radius);
        const baseOff = 4 + beatI * 1.8;
        const len = reduced ? 3.5 : Math.min(34, 2.2 + e * maxLen * 0.78);
        const x0 = s.px + s.nx * baseOff;
        const y0 = s.py + s.ny * baseOff;
        const x1 = s.px + s.nx * (baseOff + len);
        const y1 = s.py + s.ny * (baseOff + len);

        const alpha = isPlaying ? Math.min(1, 0.28 + e * 0.62) : 0.18;
        sCtx.strokeStyle = e > 0.68
          ? hexToRgba(textHex, Math.min(0.95, alpha))
          : (e > 0.34 ? hexToRgba(cSecondary, alpha) : hexToRgba(cPrimary, alpha));
        sCtx.lineWidth = 1.5;
        sCtx.lineCap = 'round';
        sCtx.beginPath();
        sCtx.moveTo(x0, y0);
        sCtx.lineTo(x1, y1);
        sCtx.stroke();

        if (isPlaying && !reduced && peakEnergy[i] > 0.22) {
          const pOff = baseOff + Math.min(37, 4.5 + peakEnergy[i] * maxLen * 0.78);
          sCtx.fillStyle = hexToRgba(cSecondary, Math.min(0.92, peakEnergy[i] * 0.88));
          sCtx.beginPath();
          sCtx.arc(s.px + s.nx * pOff, s.py + s.ny * pOff, 0.95, 0, Math.PI * 2);
          sCtx.fill();
        }
      }
      vizRaf = requestAnimationFrame(drawHalo);
      return;
    }

    /* ── 2. Harmonic Resonance Rings (5 layered dashed/solid rings) ── */
    if (vizStyle === 'rings') {
      const cx = size * 0.5;
      const cy = size * 0.5;
      const baseR = rectSize * 0.5;
      const configs = [
        { e: bassI + beatI * 0.55, gap: 6, amp: 11, w: 2.0, dash: [], color: cPrimary, baseA: 0.62 },
        { e: midI + beatI * 0.3, gap: 13, amp: 14, w: 1.2, dash: [6, 8], color: cSecondary, baseA: 0.44 },
        { e: bassI * 0.7 + highI * 0.5, gap: 20, amp: 16, w: 1.4, dash: [], color: cPrimary, baseA: 0.34 },
        { e: highI + beatI * 0.25, gap: 27, amp: 18, w: 1.0, dash: [2, 6], color: cTertiary, baseA: 0.3 },
        { e: midI * 0.6 + bassI * 0.5, gap: 34, amp: 20, w: 0.9, dash: [14, 10], color: textHex, baseA: 0.16 }
      ];
      configs.forEach((c, idx) => {
        const breathe = reduced ? 0 : Math.sin(phase * (1.2 + idx * 0.28) + idx * 1.1) * 2.6;
        const rad = baseR + c.gap + (isPlaying ? Math.min(26, c.e * c.amp) : 0) + breathe;
        sCtx.save();
        sCtx.translate(cx, cy);
        sCtx.rotate((idx % 2 === 0 ? 1 : -1) * phase * (0.08 + idx * 0.03));
        sCtx.setLineDash(c.dash);
        sCtx.strokeStyle = hexToRgba(c.color, isPlaying ? Math.min(0.95, c.baseA + c.e * 0.28) : c.baseA * 0.45);
        sCtx.lineWidth = c.w + (idx === 0 ? beatI * 0.9 : 0);
        sCtx.beginPath();
        sCtx.arc(0, 0, rad, 0, Math.PI * 2);
        sCtx.stroke();
        sCtx.restore();
      });
      vizRaf = requestAnimationFrame(drawHalo);
      return;
    }

    /* ── 3. Dual-Phase Liquid Waveform (3 counter-phase ribbons) ── */
    if (vizStyle === 'wave') {
      const ribbons = [
        { color: cPrimary, freq: 10, spd: 4.8, off: 0, gain: 1.0, w: 2.0, fillA: 0.09 },
        { color: cSecondary, freq: 7, spd: -3.6, off: 1.7, gain: 0.78, w: 1.4, fillA: 0.05 },
        { color: cTertiary, freq: 14, spd: 6.2, off: 3.1, gain: 0.52, w: 1.0, fillA: 0.03 }
      ];
      ribbons.forEach((rb) => {
        const pts = [];
        for (let i = 0; i < SEGMENTS; i++) {
          const u = i / SEGMENTS;
          const th = u * Math.PI * 2;
          const sym = Math.abs(Math.sin(th * 2));
          let binVal = 0;
          if (bins && isPlaying && bins.length > 0) {
            const bIdx = Math.min(bins.length - 1, Math.floor(sym * (bins.length * 0.36)));
            binVal = Math.pow(bins[bIdx] / 255, 0.84);
          }
          const wave = reduced ? 0 : Math.sin(th * rb.freq + phase * rb.spd + rb.off) * (isPlaying ? ((3 + binVal * 15 + beatI * 5) * rb.gain) : 2.0);
          const disp = 7 + bassI * 7 * rb.gain + beatI * 4 * rb.gain + wave;
          const s = sampleRoundedRect(u, insetPad, insetPad, rectSize, radius);
          pts.push({ x: s.px + s.nx * disp, y: s.py + s.ny * disp });
        }
        traceClosedCurve(sCtx, pts);
        sCtx.fillStyle = hexToRgba(rb.color, isPlaying ? rb.fillA + bassI * 0.04 : 0.015);
        sCtx.fill();
        sCtx.strokeStyle = hexToRgba(rb.color, isPlaying ? Math.min(0.95, 0.56 + beatI * 0.22) : 0.22);
        sCtx.lineWidth = rb.w + (rb.gain === 1 ? beatI * 0.7 : 0);
        sCtx.stroke();
      });
      vizRaf = requestAnimationFrame(drawHalo);
      return;
    }

    /* ── 4. Celestial Orbitals (3 tilted tracks + fading trails) ── */
    if (vizStyle === 'orbit') {
      const cx = size * 0.5;
      const cy = size * 0.5;
      const rxBase = rectSize * 0.55 + bassI * 9 + beatI * 6;
      const ryBase = rectSize * 0.24 + midI * 8 + beatI * 4;
      const orbits = [
        { tilt: -0.44, dir: 1, rx: rxBase, ry: ryBase, color: cPrimary, alpha: 0.72, speed: 1.0, nodes: 3 },
        { tilt: 0.52, dir: -1, rx: rxBase * 0.94, ry: ryBase * 1.15, color: cSecondary, alpha: 0.5, speed: 0.72, nodes: 2 },
        { tilt: 0.08, dir: 1, rx: rxBase * 1.03, ry: ryBase * 0.72, color: cTertiary, alpha: 0.4, speed: 1.28, nodes: 2 }
      ];
      orbits.forEach((o, oi) => {
        sCtx.save();
        sCtx.translate(cx, cy);
        sCtx.rotate(o.tilt + (reduced ? 0 : Math.sin(phase * 0.35 + oi * 1.2) * 0.07));
        sCtx.strokeStyle = hexToRgba(o.color, isPlaying ? Math.min(0.85, o.alpha * (0.55 + bassI * 0.3 + beatI * 0.22)) : o.alpha * 0.28);
        sCtx.lineWidth = 1.05 + beatI * 0.45;
        sCtx.beginPath();
        sCtx.ellipse(0, 0, o.rx, o.ry, 0, 0, Math.PI * 2);
        sCtx.stroke();

        for (let n = 0; n < o.nodes; n++) {
          const ang = orbitAngle * o.speed * o.dir + (n * Math.PI * 2) / o.nodes;
          if (isPlaying && !reduced) {
            for (let tStep = 1; tStep <= 5; tStep++) {
              const ta = ang - o.dir * tStep * 0.085;
              const tx = Math.cos(ta) * o.rx;
              const ty = Math.sin(ta) * o.ry;
              sCtx.fillStyle = hexToRgba(o.color, (1 - tStep / 6) * (0.38 + beatI * 0.22));
              sCtx.beginPath();
              sCtx.arc(tx, ty, Math.max(0.8, 2.8 - tStep * 0.42), 0, Math.PI * 2);
              sCtx.fill();
            }
          }
          const nx = Math.cos(ang) * o.rx;
          const ny = Math.sin(ang) * o.ry;
          const nr = isPlaying ? 2.8 + bassI * 1.8 + beatI * 2.8 : 2.3;
          const glow = sCtx.createRadialGradient(nx, ny, 0, nx, ny, nr * 4.2);
          glow.addColorStop(0, hexToRgba(o.color, isPlaying ? 0.92 : 0.38));
          glow.addColorStop(1, hexToRgba(o.color, 0));
          sCtx.fillStyle = glow;
          sCtx.beginPath();
          sCtx.arc(nx, ny, nr * 4.2, 0, Math.PI * 2);
          sCtx.fill();

          sCtx.fillStyle = hexToRgba(textHex, isPlaying ? 0.96 : 0.65);
          sCtx.beginPath();
          sCtx.arc(nx, ny, nr * 0.62, 0, Math.PI * 2);
          sCtx.fill();
        }
        sCtx.restore();
      });
      vizRaf = requestAnimationFrame(drawHalo);
      return;
    }

    /* ── 5. Refractive Prism (12-vertex crystalline facets + vertex sparks) ── */
    if (vizStyle === 'prism') {
      const cx = size * 0.5;
      const cy = size * 0.5;
      const sides = 12;
      const baseR = rectSize * 0.525;
      const layers = [
        { color: cPrimary, rot: phase * 0.14, scale: 1.0, alpha: 0.8, shift: 0 },
        { color: cSecondary, rot: -phase * 0.11 + 0.26, scale: 0.98 + beatI * 0.04, alpha: 0.48, shift: 5 },
        { color: cTertiary, rot: phase * 0.09 + 0.52, scale: 1.02 + bassI * 0.03 + beatI * 0.05, alpha: 0.4, shift: 9 }
      ];
      layers.forEach((lay, li) => {
        const verts = [];
        sCtx.beginPath();
        for (let i = 0; i < sides; i++) {
          const a = (i / sides) * Math.PI * 2 + (reduced ? 0 : lay.rot);
          let b = 0;
          if (bins && isPlaying && bins.length > 0) {
            const bi = Math.min(bins.length - 1, i * 4 + li * 3);
            b = Math.pow(bins[bi] / 255, 0.84) * intensity;
          }
          const r = Math.min(maxSafeR - 2, (baseR + lay.shift) * lay.scale + (isPlaying ? (b * 16 + beatI * (7 + li * 3)) : 2));
          const px = cx + Math.cos(a) * r;
          const py = cy + Math.sin(a) * r;
          verts.push({ x: px, y: py, b });
          if (i === 0) sCtx.moveTo(px, py);
          else sCtx.lineTo(px, py);
        }
        sCtx.closePath();
        sCtx.fillStyle = hexToRgba(lay.color, isPlaying ? 0.04 + beatI * 0.045 : 0.014);
        sCtx.fill();
        sCtx.strokeStyle = hexToRgba(lay.color, isPlaying ? Math.min(0.95, lay.alpha + beatI * 0.18) : lay.alpha * 0.34);
        sCtx.lineWidth = li === 0 ? (1.65 + beatI * 0.8) : 1.05;
        sCtx.stroke();

        if (li === 0 && isPlaying && !reduced) {
          for (const v of verts) {
            const vr = 1.1 + v.b * 1.4 + beatI * 1.2;
            sCtx.fillStyle = hexToRgba(textHex, Math.min(0.95, 0.35 + v.b * 0.55));
            sCtx.beginPath();
            sCtx.arc(v.x, v.y, vr, 0, Math.PI * 2);
            sCtx.fill();
          }
        }
      });
      vizRaf = requestAnimationFrame(drawHalo);
      return;
    }

    /* ── 6. Seismic Pulse (expanding beat shockwaves + rippling rim + 64 needles) ── */
    if (vizStyle === 'pulse') {
      const cx = size * 0.5;
      const cy = size * 0.5;
      const baseR = rectSize * 0.49;

      for (let i = shockwaves.length - 1; i >= 0; i--) {
        const sw = shockwaves[i];
        sw.r += sw.speed * (0.85 + intensity * 0.28) * dt;
        sw.alpha -= dt * 1.08;
        if (sw.alpha <= 0.01 || baseR + sw.r > size * 0.54) {
          shockwaves.splice(i, 1);
          continue;
        }
        sCtx.strokeStyle = hexToRgba(i % 2 === 0 ? cPrimary : cSecondary, sw.alpha);
        sCtx.lineWidth = sw.w;
        sCtx.beginPath();
        sCtx.arc(cx, cy, baseR + sw.r, 0, Math.PI * 2);
        sCtx.stroke();
      }

      const pts = [];
      for (let i = 0; i < 72; i++) {
        const u = i / 72;
        const ang = u * Math.PI * 2;
        const bIdx = Math.min(bins ? bins.length - 1 : 0, Math.floor(Math.abs(Math.sin(ang * 3)) * 44));
        const val = (bins && isPlaying && bins.length > 0) ? Math.pow(bins[bIdx] / 255, 0.85) * intensity : 0.04;
        const r = baseR + 5 + bassI * 6 + beatI * 5 + (reduced ? 0 : Math.sin(ang * 12 + phase * 6) * val * 4.5);
        pts.push({ x: cx + Math.cos(ang) * r, y: cy + Math.sin(ang) * r });
      }
      traceClosedCurve(sCtx, pts);
      sCtx.strokeStyle = hexToRgba(cPrimary, isPlaying ? Math.min(0.95, 0.42 + bassI * 0.36 + beatI * 0.25) : 0.2);
      sCtx.lineWidth = 1.6 + beatI * 1.1;
      sCtx.stroke();

      const SPARKS = 64;
      for (let i = 0; i < SPARKS; i++) {
        const u = i / SPARKS;
        const ang = u * Math.PI * 2 - Math.PI / 2;
        const bIdx = Math.min(bins ? bins.length - 1 : 0, Math.floor(Math.abs(Math.cos(ang * 2)) * 58));
        const val = (bins && isPlaying && bins.length > 0) ? Math.pow(bins[bIdx] / 255, 0.85) * intensity : 0.04;
        const len = reduced ? 2.5 : 1.5 + val * 14 + highI * 6 + beatI * 3.5;
        const r0 = baseR + 8 + bassI * 3.5;
        sCtx.strokeStyle = val > 0.48 || beatI > 0.5
          ? hexToRgba(cSecondary, Math.min(1, 0.45 + val * 0.52))
          : hexToRgba(activeTickColor, isPlaying ? 0.2 + val * 0.28 : 0.12);
        sCtx.lineWidth = 1.25;
        sCtx.lineCap = 'round';
        sCtx.beginPath();
        sCtx.moveTo(cx + Math.cos(ang) * r0, cy + Math.sin(ang) * r0);
        sCtx.lineTo(cx + Math.cos(ang) * (r0 + len), cy + Math.sin(ang) * (r0 + len));
        sCtx.stroke();
      }
      vizRaf = requestAnimationFrame(drawHalo);
      return;
    }

    /* ── 7. Spectral Aurora (3-layer audio-accurate FFT curtain ribbons — zero orbiting blobs) ── */
    if (vizStyle === 'aurora') {
      const layers = [
        { color: cTertiary,  scale: 1.0,  gain: 1.18, base: 10, freqSpan: 0.52, strokeA: 0.34, rayA: 0.24, rotSpeed: -0.018 },
        { color: cSecondary, scale: 0.94, gain: 0.96, base: 6,  freqSpan: 0.42, strokeA: 0.52, rayA: 0.32, rotSpeed:  0.024 },
        { color: cPrimary,   scale: 0.88, gain: 0.78, base: 2,  freqSpan: 0.34, strokeA: 0.82, rayA: 0.42, rotSpeed:  0.014 }
      ];
      const maxDisp = Math.max(18, maxSafeR - rectSize * 0.5 - 6);

      for (let li = 0; li < layers.length; li++) {
        const lay = layers[li];
        const rotOff = reduced ? 0 : phase * lay.rotSpeed;
        const pts = new Array(SEGMENTS);

        for (let i = 0; i < SEGMENTS; i++) {
          const u = i / SEGMENTS;
          const uPos = ((u + rotOff) % 1 + 1) % 1;
          // Symmetrical logarithmic mapping from real live FFT bins around the cover perimeter
          const sym = Math.abs(Math.sin(u * Math.PI * 2));
          const logPos = Math.pow(sym, 1.45);
          let rawVal = 0;
          if (bins && isPlaying && bins.length > 0) {
            const bIdx = Math.min(bins.length - 1, Math.floor(logPos * (bins.length * lay.freqSpan)));
            const nextIdx = Math.min(bins.length - 1, bIdx + 1);
            const avg = (bins[bIdx] * 0.65 + bins[nextIdx] * 0.35) / 255;
            rawVal = Math.pow(avg, 0.86) * intensity * lay.gain;
          }

          const target = isPlaying ? Math.min(maxDisp, lay.base + rawVal * (maxDisp * 0.72) + beatI * 2.5 * lay.scale) : 1.5 + li * 1.4;
          const prev = li === 2 ? primaryDisp[i] : (li === 1 ? echoDisp[i] : tickEnergy[i] * maxDisp * 0.65);
          const disp = prev + (target - prev) * (target > prev ? fastAttack : fastDecay);
          if (li === 2) primaryDisp[i] = disp;
          else if (li === 1) echoDisp[i] = disp;
          else tickEnergy[i] = disp / Math.max(1, maxDisp * 0.65);

          const s = sampleRoundedRect(uPos, insetPad, insetPad, rectSize, radius);
          const p0 = { x: s.px + s.nx * 2, y: s.py + s.ny * 2 };
          const p1 = { x: s.px + s.nx * disp, y: s.py + s.ny * disp };
          pts[i] = p1;

          // Fine vertical/normal aurora shimmer rays strictly tied to real FFT amplitude
          if (isPlaying && !reduced && i % 2 === 0 && disp > 4) {
            const rayG = sCtx.createLinearGradient(p0.x, p0.y, p1.x, p1.y);
            rayG.addColorStop(0, hexToRgba(lay.color, 0));
            rayG.addColorStop(0.55, hexToRgba(lay.color, lay.rayA * Math.min(1, 0.45 + rawVal * 0.65)));
            rayG.addColorStop(1, hexToRgba(lay.color, lay.rayA * 0.2));
            sCtx.strokeStyle = rayG;
            sCtx.lineWidth = li === 2 ? 1.5 : 1.1;
            sCtx.beginPath();
            sCtx.moveTo(p0.x, p0.y);
            sCtx.lineTo(p1.x, p1.y);
            sCtx.stroke();
          }
        }

        // Translucent spectral curtain fill + crisp high-precision crest contour
        traceClosedCurve(sCtx, pts);
        sCtx.fillStyle = hexToRgba(lay.color, isPlaying ? 0.045 + li * 0.015 : 0.012);
        sCtx.fill();
        sCtx.strokeStyle = hexToRgba(lay.color, isPlaying ? lay.strokeA : lay.strokeA * 0.28);
        sCtx.lineWidth = li === 2 ? 1.55 : 1.05;
        sCtx.stroke();
      }

      vizRaf = requestAnimationFrame(drawHalo);
      return;
    }

    /* ── 8. Luminous Double Halo (112 ultra-fine micro-ticks + dual contour) ── */
    const primaryPts = new Array(SEGMENTS);
    const echoPts = new Array(SEGMENTS);

    for (let i = 0; i < SEGMENTS; i++) {
      const u = i / SEGMENTS;
      const sym = Math.abs(Math.sin(u * Math.PI * 2));
      let binVal = 0;
      if (bins && isPlaying && bins.length > 0) {
        const bIdx = Math.min(bins.length - 1, Math.floor(sym * (bins.length * 0.4)));
        binVal = Math.pow(bins[bIdx] / 255, 0.86) * intensity;
      }

      const theta = u * Math.PI * 2;
      const harmonic = reduced
        ? 0
        : Math.sin(theta * 8 + phase * 5.2) * 0.55 + Math.cos(theta * 14 - phase * 7.8) * 0.45;
      const idleBreath = reduced ? 0.6 : 1.1 + Math.sin(theta * 4 + phase * 1.4) * 0.5;

      const targetPrimary = isPlaying
        ? (2.5 + binVal * 13 + bassI * 6.5 + beatI * 5.5 + harmonic * (1.4 + binVal * 5.2 + midI * 2.4))
        : idleBreath;
      const targetEcho = targetPrimary * 1.38 + (isPlaying ? bassI * 6.5 + beatI * 5.5 : 1.8);

      const pPrev = primaryDisp[i];
      primaryDisp[i] = pPrev + (targetPrimary - pPrev) * (targetPrimary > pPrev ? fastAttack : fastDecay);

      const ePrev = echoDisp[i];
      echoDisp[i] = ePrev + (targetEcho - ePrev) * (targetEcho > ePrev ? echoAttack : echoDecay);

      const s = sampleRoundedRect(u, insetPad, insetPad, rectSize, radius);
      primaryPts[i] = { x: s.px + s.nx * primaryDisp[i], y: s.py + s.ny * primaryDisp[i] };
      echoPts[i] = { x: s.px + s.nx * echoDisp[i], y: s.py + s.ny * echoDisp[i] };
    }

    traceClosedCurve(sCtx, echoPts);
    sCtx.fillStyle = hexToRgba(cSecondary, isPlaying ? 0.055 + bassI * 0.07 + beatI * 0.045 : 0.025);
    sCtx.fill();
    sCtx.strokeStyle = hexToRgba(cSecondary, isPlaying ? Math.min(0.82, 0.18 + bassI * 0.28 + beatI * 0.2) : 0.08);
    sCtx.lineWidth = 1.05 + beatI * 0.6;
    sCtx.stroke();

    traceClosedCurve(sCtx, primaryPts);
    sCtx.fillStyle = hexToRgba(cPrimary, isPlaying ? 0.09 + bassI * 0.08 + beatI * 0.05 : 0.03);
    sCtx.fill();
    sCtx.strokeStyle = hexToRgba(cPrimary, isPlaying ? Math.min(1, 0.45 + bassI * 0.4 + beatI * 0.2) : 0.18);
    sCtx.lineWidth = isPlaying ? 1.65 + beatI * 0.8 : 1;
    sCtx.stroke();

    for (let i = 0; i < TICKS; i++) {
      const u = i / TICKS;
      const sym = Math.abs(Math.cos(u * Math.PI * 2));
      let target = isPlaying ? 0.08 : 0.03;
      if (bins && isPlaying && bins.length > 0) {
        const bIdx = Math.min(bins.length - 1, Math.floor(sym * (bins.length * 0.42)));
        target = Math.max(0.05, Math.pow(bins[bIdx] / 255, 0.88) * 1.12 * intensity + beatI * 0.18);
      }
      const prev = tickEnergy[i];
      const e = prev + (target - prev) * (target > prev ? fastAttack : fastDecay);
      tickEnergy[i] = e;

      const s = sampleRoundedRect(u, insetPad, insetPad, rectSize, radius);
      const segIdx = Math.min(SEGMENTS - 1, Math.round(u * SEGMENTS) % SEGMENTS);
      const baseOffset = primaryDisp[segIdx] + 2.5;
      const len = reduced ? 2 : Math.min(22, 1.2 + e * 12.5 + beatI * 3);

      const x0 = s.px + s.nx * baseOffset;
      const y0 = s.py + s.ny * baseOffset;
      const x1 = s.px + s.nx * (baseOffset + len);
      const y1 = s.py + s.ny * (baseOffset + len);

      sCtx.strokeStyle = e > 0.32 || beatI > 0.45
        ? hexToRgba(cPrimary, Math.min(1, 0.36 + e * 0.54))
        : hexToRgba(activeTickColor, isEmptyCover ? 0.2 + e * 0.22 : 0.1 + e * 0.22);
      sCtx.lineWidth = 1.05;
      sCtx.lineCap = 'round';
      sCtx.beginPath();
      sCtx.moveTo(x0, y0);
      sCtx.lineTo(x1, y1);
      sCtx.stroke();
    }

    vizRaf = requestAnimationFrame(drawHalo);
  };

  /* ── Shared minimalist glass popover menu for dock long-press ── */
  const popover = document.createElement('div');
  popover.className = 'np-popover';
  popover.setAttribute('role', 'menu');
  document.body.appendChild(popover);

  let activePopoverBtn = null;
  const closePopover = () => {
    popover.classList.remove('open');
    activePopoverBtn = null;
  };

  document.addEventListener('pointerdown', (e) => {
    if (!popover.classList.contains('open')) return;
    if (popover.contains(e.target) || activePopoverBtn?.contains(e.target)) return;
    closePopover();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closePopover();
  });

  const openPopover = (btn, items, currentValue, onSelect) => {
    activePopoverBtn = btn;
    popover.innerHTML = items.map((item) => `
      <button class="np-pop-item ${item.value === currentValue ? 'selected' : ''}" type="button" data-val="${item.value}" role="menuitemradio" aria-checked="${item.value === currentValue}">
        <span class="t-num">${item.label}</span>
        <span class="np-pop-dot" aria-hidden="true"></span>
      </button>
    `).join('');

    popover.querySelectorAll('.np-pop-item').forEach((el) => {
      el.addEventListener('click', () => {
        onSelect(Number(el.dataset.val));
        closePopover();
        btn.blur?.();
      });
    });

    const rect = btn.getBoundingClientRect();
    popover.classList.add('open');
    const popRect = popover.getBoundingClientRect();
    const left = Math.max(12, Math.min(window.innerWidth - popRect.width - 12, rect.left + rect.width / 2 - popRect.width / 2));
    const top = Math.max(12, rect.top - popRect.height - 10);
    popover.style.left = `${left}px`;
    popover.style.top = `${top}px`;
  };

  const bindTapOrLongPress = (btn, { onTap, onLongPress }) => {
    let timer = null;
    let held = false;

    const clear = () => {
      if (timer) { clearTimeout(timer); timer = null; }
    };

    btn.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      held = false;
      clear();
      timer = setTimeout(() => {
        held = true;
        if (navigator.vibrate) try { navigator.vibrate(10); } catch {}
        onLongPress();
      }, 320);
    });
    btn.addEventListener('pointerup', () => {
      clear();
      btn.blur?.();
    });
    btn.addEventListener('pointerleave', clear);
    btn.addEventListener('pointercancel', clear);
    btn.addEventListener('click', (e) => {
      if (held) {
        e.preventDefault();
        e.stopPropagation();
        held = false;
        return;
      }
      if (popover.classList.contains('open') && activePopoverBtn === btn) {
        closePopover();
        btn.blur?.();
        return;
      }
      onTap();
      btn.blur?.();
    });
  };

  /* ── Quick Playback Speed (tap cycles silently, long-press opens full menu) ── */
  const SPEEDS_CYCLE = [0.75, 1, 1.25, 1.5, 2];
  const SPEEDS_MENU = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
  let currentSpeed = 1;

  const applySpeed = (rate) => {
    currentSpeed = rate;
    audioEngine.setPlaybackRate(rate);
    if (speedBtn) {
      speedBtn.textContent = `${num(rate)}×`;
      speedBtn.classList.toggle('active', rate !== 1);
    }
  };

  if (speedBtn) {
    bindTapOrLongPress(speedBtn, {
      onTap: () => {
        const idx = SPEEDS_CYCLE.indexOf(currentSpeed);
        const next = SPEEDS_CYCLE[(idx + 1) % SPEEDS_CYCLE.length];
        applySpeed(next);
      },
      onLongPress: () => {
        const items = SPEEDS_MENU.map((v) => ({ value: v, label: `${num(v)}×` }));
        openPopover(speedBtn, items, currentSpeed, applySpeed);
      }
    });
  }

  /* ── Sleep Timer (tap cycles silently, long-press opens full menu; fades out 1.8s on expire) ── */
  const SLEEP_CYCLE = [0, 15, 30, 45, 60];
  const SLEEP_MENU = [0, 5, 15, 30, 45, 60, 90];
  let currentSleepMins = 0;
  let sleepEndAt = 0;
  let sleepInterval = null;

  const updateSleepLabel = () => {
    if (!sleepBtn) return;
    const isFa = store.get('settings').lang === 'fa';
    if (!sleepEndAt) {
      sleepBtn.textContent = isFa ? 'تایمر' : 'Sleep';
      sleepBtn.classList.remove('active');
      return;
    }
    const minsLeft = Math.max(1, Math.ceil((sleepEndAt - Date.now()) / 60000));
    sleepBtn.textContent = isFa ? `${num(minsLeft)} د` : `${minsLeft}m`;
    sleepBtn.classList.add('active');
  };

  const applySleep = (mins) => {
    currentSleepMins = mins;
    if (sleepInterval) {
      clearInterval(sleepInterval);
      sleepInterval = null;
    }
    if (mins === 0) {
      sleepEndAt = 0;
      updateSleepLabel();
      return;
    }
    sleepEndAt = Date.now() + mins * 60000;
    updateSleepLabel();

    sleepInterval = setInterval(() => {
      if (!sleepEndAt) return;
      if (sleepEndAt - Date.now() <= 0) {
        clearInterval(sleepInterval);
        sleepInterval = null;
        sleepEndAt = 0;
        currentSleepMins = 0;
        updateSleepLabel();
        audioEngine.pause({ fadeOutMs: 1800 });
      } else {
        updateSleepLabel();
      }
    }, 10000);
  };

  if (sleepBtn) {
    updateSleepLabel();
    bus.on('i18n:changed', updateSleepLabel);
    bindTapOrLongPress(sleepBtn, {
      onTap: () => {
        const idx = SLEEP_CYCLE.indexOf(currentSleepMins);
        const next = SLEEP_CYCLE[(idx + 1) % SLEEP_CYCLE.length];
        applySleep(next);
      },
      onLongPress: () => {
        const isFa = store.get('settings').lang === 'fa';
        const items = SLEEP_MENU.map((m) => ({
          value: m,
          label: m === 0 ? (isFa ? 'خاموش' : 'Off') : (isFa ? `${num(m)} دقیقه` : `${m} min`)
        }));
        openPopover(sleepBtn, items, currentSleepMins, applySleep);
      }
    });
  }

  const open = (trigger, initialTab = null) => {
    returnFocus = trigger || null;
    refreshColors();
    if (initialTab) {
      setNpTab(initialTab);
    } else if (window.matchMedia('(max-width: 820px)').matches) {
      setNpTab(currentNpTab || 'cover');
    }
    np.classList.add('open');
    syncCanvasSize();
    const back = np.querySelector('[data-action="close-nowplaying"]');
    if (back) back.focus();
    updateActiveLyricHighlight(document.getElementById('np-lyrics'), store.get('activeLyricIndex'), true);
    if (!vizRaf && sCtx) {
      lastVizTs = performance.now();
      vizRaf = requestAnimationFrame(drawHalo);
    }
  };

  const close = () => {
    np.classList.remove('open');
    if (vizRaf) {
      cancelAnimationFrame(vizRaf);
      vizRaf = null;
    }
    if (coverEl) coverEl.style.transform = '';
    if (returnFocus) returnFocus.focus();
    returnFocus = null;
  };

  document.querySelectorAll('[data-action="open-nowplaying"]').forEach((el) => {
    el.addEventListener('click', () => open(el));
  });
  document.querySelectorAll('[data-action="close-nowplaying"]').forEach((el) => {
    el.addEventListener('click', close);
  });

  /* ── Mobile Touch Gestures (Portrait + Landscape): Drag down to close, Swipe left/right for Prev/Next, Swipe up to reveal lyrics ── */
  const attachNpGestures = () => {
    const hdr = np.querySelector('.np-header');
    const body = np.querySelector('.np-body');
    const coverWrap = np.querySelector('.np-cover-wrap');
    const rightCol = np.querySelector('.np-right');
    let startX = 0;
    let startY = 0;
    let dx = 0;
    let dy = 0;
    let tracking = false;
    let mode = null; // 'detect' | 'dismiss' | 'swipe'
    let dismissTimer = null;

    const isLandscapeMobile = () =>
      window.matchMedia('(max-height: 520px) and (orientation: landscape) and (min-width: 560px)').matches;

    const clearInline = () => {
      np.style.transition = '';
      np.style.transform = '';
      np.style.opacity = '';
    };

    const resetSwipeFeedback = () => {
      if (coverWrap) {
        coverWrap.style.transition = 'transform 0.24s cubic-bezier(0.22, 1, 0.36, 1)';
        coverWrap.style.transform = '';
      }
      if (rightCol) {
        rightCol.style.transition = '';
        rightCol.style.transform = '';
      }
    };

    const onStart = (e, allowSwipe) => {
      if (!np.classList.contains('open')) return;
      if (e.target.closest('button, a, input, .seek-bar, .np-lyrics, .np-queue-list, .np-ayah-dock-slot, .np-related-popover')) return;
      const t = e.touches?.[0];
      if (!t) return;
      if (dismissTimer) { clearTimeout(dismissTimer); dismissTimer = null; }
      startX = t.clientX;
      startY = t.clientY;
      dx = 0;
      dy = 0;
      tracking = true;
      mode = allowSwipe ? 'detect' : 'dismiss';
      np.style.transition = 'none';
      if (coverWrap) coverWrap.style.transition = 'none';
    };

    const onMove = (e) => {
      if (!tracking) return;
      const t = e.touches?.[0];
      if (!t) return;
      dx = t.clientX - startX;
      dy = t.clientY - startY;

      if (mode === 'detect') {
        if (Math.abs(dx) > 12 || Math.abs(dy) > 12) {
          mode = Math.abs(dx) > Math.abs(dy) ? 'swipe' : 'dismiss';
        } else {
          return;
        }
      }

      if (mode === 'dismiss' && dy > 0) {
        const y = Math.min(dy * 0.92, window.innerHeight || 640);
        np.style.transform = `translate3d(0, ${y}px, 0)`;
        np.style.opacity = String(Math.max(0.58, 1 - dy / 620));
      } else if (mode === 'swipe') {
        const coverVisible = !isLandscapeMobile() || np.classList.contains('lyrics-hidden');
        if (coverVisible && coverWrap) {
          coverWrap.style.transform = `translate3d(${Math.max(-96, Math.min(96, dx * 0.55))}px, 0, 0) rotate(${Math.max(-4, Math.min(4, dx * 0.02))}deg)`;
        } else if (rightCol) {
          rightCol.style.transition = 'none';
          rightCol.style.transform = `translate3d(${Math.max(-42, Math.min(42, dx * 0.25))}px, 0, 0)`;
        }
      }
    };

    const onEnd = () => {
      if (!tracking) return;
      tracking = false;

      resetSwipeFeedback();

      const dismissThreshold = isLandscapeMobile()
        ? Math.min(72, Math.max(48, (window.innerHeight || 400) * 0.16))
        : 82;

      if (mode === 'dismiss' && dy > dismissThreshold) {
        np.style.transition = 'transform 0.32s cubic-bezier(0.32, 0.72, 0, 1), opacity 0.26s ease';
        np.style.transform = 'translate3d(0, 100%, 0)';
        np.style.opacity = '0';
        dismissTimer = setTimeout(() => {
          dismissTimer = null;
          close();
          requestAnimationFrame(clearInline);
        }, 300);
      } else if (mode === 'dismiss' && dy < -54 && isLandscapeMobile() && np.classList.contains('lyrics-hidden')) {
        clearInline();
        toggleLyricsBtn?.click();
      } else if (mode === 'dismiss') {
        np.style.transition = 'transform 0.28s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.22s ease';
        np.style.transform = 'translate3d(0, 0, 0)';
        np.style.opacity = '1';
        dismissTimer = setTimeout(() => {
          dismissTimer = null;
          clearInline();
        }, 280);
      } else {
        clearInline();
        if (mode === 'swipe' && Math.abs(dx) > 54) {
          if (dx < 0) {
            document.querySelector('.pb-controls .js-next')?.click();
          } else {
            document.querySelector('.pb-controls .js-prev')?.click();
          }
        }
      }
      mode = null;
    };

    const bind = (el, allowSwipe) => {
      if (!el) return;
      el.addEventListener('touchstart', (e) => onStart(e, allowSwipe), { passive: true });
      el.addEventListener('touchmove', onMove, { passive: true });
      el.addEventListener('touchend', onEnd, { passive: true });
      el.addEventListener('touchcancel', onEnd, { passive: true });
    };

    bind(hdr, false);
    bind(coverWrap, true);
    bind(body, true);
  };
  attachNpGestures();

  bus.on('nowplaying:open-tab', (tab) => open(null, tab));
  bus.on('nowplaying:close', close);
  return { open, close, setTab: setNpTab, isOpen: () => np.classList.contains('open') };
}
