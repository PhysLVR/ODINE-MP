import { store } from '../core/store.js';
import { bus } from '../core/eventBus.js';
import { t } from '../i18n/index.js';
import { formatTime } from '../core/utils.js';
import { renderArt, sanitizeImageUrl } from './icons.js';
import { audioEngine } from '../audio/engine.js';
import { computeMusicalGaps, isBlankLyricLine } from '../lyrics/controller.js';

/**
 * ODINE — ODINE Fullscreen Kinetic Lyrics Stage
 *
 * Architecture:
 *  - Deterministic seeded PRNG keyed by trackId (seeking never reshuffles!)
 *  - Word-level timing (Enhanced LRC native + smart length-weighted fallback)
 *  - Phrase blocks laid out in 2D world space with anchored edge chaining
 *    and alternating 0° / ±90° L-turns (zero overlap via real DOM sizing)
 *  - Exponential-damped Stage Camera smoothly tracking the active word
 *    (pan + shortest-angle rotate + dynamic zoom) at 60–120fps
 *  - Full RTL (Persian/Arabic) ligature protection (whole-word animation only)
 */

const PREFS_KEY = 'odine_tm_prefs';
const RTL_RE = /[\u0591-\u07FF\uFB1D-\uFDFD\uFE70-\uFEFC]/;
const STYLES = ['kinetic', 'cinema', 'glitch', 'ink', 'poster'];
const THEMES = ['ambient', 'noir', 'gold', 'neon'];

/* Deterministic seeded PRNG (Mulberry32) */
function hashString(str) {
  let h = 1779033703 ^ str.length;
  for (let i = 0; i < str.length; i++) {
    h = Math.imul(h ^ str.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  return () => {
    h = Math.imul(h ^ (h >>> 16), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    return ((h ^= h >>> 16) >>> 0) / 4294967296;
  };
}

function loadPrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
    const migratedStyle = raw.style === 'wave' ? 'ink' : raw.style;
    return {
      style: STYLES.includes(migratedStyle) ? migratedStyle : 'kinetic',
      theme: THEMES.includes(raw.theme) ? raw.theme : 'ambient',
      turns: typeof raw.turns === 'boolean' ? raw.turns : true,
    };
  } catch {
    return { style: 'kinetic', theme: 'ambient', turns: true };
  }
}

function savePrefs(prefs) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    /* ignore quota errors */
  }
}

function isRtlText(text) {
  return RTL_RE.test(text || '');
}

function lerpAngle(current, target, alpha) {
  let diff = ((target - current + 540) % 360) - 180;
  return current + diff * alpha;
}

/**
 * Convert parsed ODINE lyrics into normalized phrase blocks with exact
 * word-level start/end timestamps.
 */
function buildNormalizedBlocks(lyrics, duration = 0) {
  if (!lyrics || !Array.isArray(lyrics.lines) || !lyrics.lines.length) {
    return { blocks: [], hasEnhanced: false };
  }

  const rawLines = lyrics.lines;
  const blocks = [];
  let hasEnhanced = false;

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (isBlankLyricLine(line)) continue;
    const text = (line.text || '').trim();
    if (!text) continue;

    // Determine end time of this line from the next line's start time
    let nextTime = null;
    for (let j = i + 1; j < rawLines.length; j++) {
      if (rawLines[j].time !== null && Number.isFinite(rawLines[j].time)) {
        nextTime = rawLines[j].time;
        break;
      }
    }

    const lineStart = Number.isFinite(line.time) ? line.time : i * 3.5;
    const fallbackDur = Math.max(1.2, Math.min(6.5, text.split(/\s+/).length * 0.45 + 0.6));
    const lineEnd = nextTime !== null && nextTime > lineStart + 0.25
      ? Math.min(nextTime, lineStart + 12)
      : (duration > lineStart + 0.4 ? Math.min(duration, lineStart + fallbackDur) : lineStart + fallbackDur);

    const isRtl = isRtlText(text);
    let words = [];

    if (Array.isArray(line.words) && line.words.length > 0) {
      hasEnhanced = true;
      // Merge pure-whitespace word tokens onto neighbors so each span is a crisp word
      const cleaned = [];
      for (const w of line.words) {
        const wText = (w.text || '').trim();
        if (!wText) continue;
        cleaned.push({
          text: wText,
          time: Number.isFinite(w.time) ? w.time : lineStart,
        });
      }
      if (cleaned.length > 0) {
        words = cleaned.map((w, wi) => {
          const endTime = wi < cleaned.length - 1
            ? Math.max(w.time + 0.08, cleaned[wi + 1].time)
            : Math.max(w.time + 0.16, lineEnd);
          return { text: w.text, time: w.time, endTime };
        });
      }
    }

    if (!words.length) {
      // Smart weighted word distribution for standard synced / plain lyrics
      const tokens = text.split(/\s+/).filter(Boolean);
      const weights = tokens.map((tok) => Math.max(1.6, tok.length + 0.8));
      const totalWeight = weights.reduce((a, b) => a + b, 0);
      const usableSpan = Math.max(0.4, (lineEnd - lineStart) * 0.92);
      let cursor = lineStart;
      words = tokens.map((tok, wi) => {
        const dur = (weights[wi] / totalWeight) * usableSpan;
        const start = cursor;
        cursor += dur;
        return { text: tok, time: start, endTime: cursor };
      });
    }

    blocks.push({
      lineIndex: i,
      text,
      startTime: lineStart,
      endTime: lineEnd,
      isRtl,
      words,
    });
  }

  return { blocks, hasEnhanced };
}

/**
 * Group a block's words into balanced visual rows (balanced stacked block layout)
 * and assign deterministic size classes (is-lg, is-md, is-sm).
 */
function buildBlockRows(block, rand) {
  const words = block.words;
  const count = words.length;
  const maxPerRow = count <= 3 ? count : count <= 6 ? 3 : count <= 10 ? 4 : 5;
  const rows = [];

  for (let i = 0; i < count; i += maxPerRow) {
    const slice = words.slice(i, i + maxPerRow);
    rows.push(slice.map((w, idx) => ({ ...w, wordIdx: i + idx })));
  }

  // Assign harmonic typographic scale per word (larger on punchy/shorter key words)
  rows.forEach((row, rIdx) => {
    row.forEach((w) => {
      const len = w.text.length;
      if (count <= 2) {
        w.sizeCls = 'is-lg';
      } else if (len <= 3 && rIdx === 0 && rand() > 0.48) {
        w.sizeCls = 'is-sm';
      } else if (len <= 7 && (rand() > 0.36 || rIdx === rows.length - 1)) {
        w.sizeCls = 'is-lg';
      } else {
        w.sizeCls = 'is-md';
      }
    });
  });

  return rows;
}

export function initKineticLyrics(handlers = {}) {
  const prefs = loadPrefs();
  let isOpen = false;
  let rafId = 0;
  let lastTs = 0;
  let hudTimer = null;
  let resizeObserver = null;
  let nativeFsActive = false;

  // Data state
  let currentTrackKey = '';
  let blocks = [];
  let hasEnhanced = false;
  let gaps = [];
  let blockEls = [];
  let wordElsByBlock = []; // array of array of { el, time, endTime, cx, cy }
  let blockMeta = [];      // array of { x, y, rot, w, h }

  // Camera state
  const cam = { x: 0, y: 0, rot: 0, scale: 1, zoomKick: 0, shakeX: 0, shakeY: 0, shakeRot: 0 };
  let lastActiveBlock = -1;
  let lastActiveWord = -1;
  let lastEffectiveTime = -999;

  // Build overlay DOM once
  const overlay = document.createElement('div');
  overlay.className = 'tm-overlay';
  overlay.id = 'tm-fullscreen-overlay';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', 'Fullscreen Kinetic Lyrics');
  overlay.dataset.tmStyle = prefs.style;
  overlay.dataset.tmTheme = prefs.theme;

  overlay.innerHTML = `
    <svg class="tm-ink-defs" aria-hidden="true" width="0" height="0">
      <defs>
        <filter id="tm-ink-bleed-active" x="-25%" y="-35%" width="150%" height="170%" color-interpolation-filters="sRGB">
          <feTurbulence id="tm-ink-turb-active" type="fractalNoise" baseFrequency="0.032 0.052" numOctaves="3" seed="7" result="noise"/>
          <feDisplacementMap id="tm-ink-disp-active" in="SourceGraphic" in2="noise" scale="5.8" xChannelSelector="R" yChannelSelector="G" result="disp"/>
          <feGaussianBlur in="disp" stdDeviation="0.55" result="blur"/>
          <feMerge>
            <feMergeNode in="blur"/>
            <feMergeNode in="disp"/>
          </feMerge>
        </filter>
        <filter id="tm-ink-bleed-soft" x="-15%" y="-25%" width="130%" height="150%" color-interpolation-filters="sRGB">
          <feTurbulence type="fractalNoise" baseFrequency="0.042 0.064" numOctaves="2" seed="19" result="noise"/>
          <feDisplacementMap in="SourceGraphic" in2="noise" scale="2.4" xChannelSelector="R" yChannelSelector="G"/>
        </filter>
      </defs>
    </svg>

    <div class="tm-bg" aria-hidden="true">
      <div class="tm-bg-art" id="tm-bg-art"></div>
      <div class="tm-bg-glow"></div>
      <div class="tm-bg-vignette"></div>
    </div>

    <div class="tm-stage" id="tm-stage">
      <canvas class="tm-ink-canvas" id="tm-ink-canvas" aria-hidden="true"></canvas>
      <div class="tm-camera" id="tm-camera">
        <div class="tm-world" id="tm-world"></div>
      </div>

      <div class="tm-interlude" id="tm-interlude" aria-hidden="true">
        <span class="tm-eq-bar"></span>
        <span class="tm-eq-bar"></span>
        <span class="tm-eq-bar"></span>
        <span class="tm-eq-bar"></span>
        <span class="tm-eq-bar"></span>
      </div>

      <div class="tm-trans-bar" id="tm-trans-bar"></div>

      <div class="tm-empty" id="tm-empty" hidden>
        <div class="tm-empty-title" id="tm-empty-title"></div>
        <div class="tm-empty-desc" id="tm-empty-desc"></div>
      </div>
    </div>

    <header class="tm-hud-top">
      <div class="tm-track-meta">
        <div class="tm-cover" id="tm-cover"></div>
        <div class="tm-meta-text">
          <div class="tm-title" id="tm-title">—</div>
          <div class="tm-artist" id="tm-artist">—</div>
        </div>
      </div>
      <div class="tm-top-actions">
        <span class="tm-sync-badge" id="tm-sync-badge">SYNC</span>
        <button class="tm-icon-btn" id="tm-btn-turns" type="button" title="Toggle 90° turns">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M21 12a9 9 0 1 1-2.64-6.36"/>
            <path d="M21 3v6h-6"/>
          </svg>
        </button>
        <button class="tm-icon-btn" id="tm-btn-fs" type="button" title="Toggle browser fullscreen">
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/>
          </svg>
        </button>
        <button class="tm-icon-btn" id="tm-btn-close" type="button" title="Close">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M18 6 6 18M6 6l12 12"/>
          </svg>
        </button>
      </div>
    </header>

    <footer class="tm-hud-bottom">
      <div class="tm-progress-row">
        <span class="tm-time" id="tm-cur-time">0:00</span>
        <input class="tm-seek" id="tm-seek" type="range" min="0" max="100" step="0.1" value="0" aria-label="Seek" />
        <span class="tm-time" id="tm-dur-time">0:00</span>
      </div>
      <div class="tm-controls-row">
        <div class="tm-transport">
          <button class="tm-icon-btn" id="tm-btn-prev" type="button" aria-label="Previous">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M6 6h2v12H6zm3.5 6 8.5 6V6z"/></svg>
          </button>
          <button class="tm-icon-btn is-primary" id="tm-btn-play" type="button" aria-label="Play / Pause">
            <svg id="tm-play-icon" width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>
          </button>
          <button class="tm-icon-btn" id="tm-btn-next" type="button" aria-label="Next">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M16 6h2v12h-2zm-1.5 6L6 18V6z"/></svg>
          </button>
        </div>

        <div class="tm-pill-group" role="tablist" aria-label="Animation style">
          <button class="tm-pill" type="button" data-tm-style-btn="kinetic">Kinetic</button>
          <button class="tm-pill" type="button" data-tm-style-btn="cinema">Cinema</button>
          <button class="tm-pill" type="button" data-tm-style-btn="glitch">Glitch</button>
          <button class="tm-pill" type="button" data-tm-style-btn="ink">Ink</button>
          <button class="tm-pill" type="button" data-tm-style-btn="poster">Poster</button>
        </div>

        <div class="tm-theme-swatches" role="group" aria-label="Theme">
          <button class="tm-swatch" type="button" data-theme="ambient" title="Ambient"></button>
          <button class="tm-swatch" type="button" data-theme="noir" title="Noir"></button>
          <button class="tm-swatch" type="button" data-theme="gold" title="Gold"></button>
          <button class="tm-swatch" type="button" data-theme="neon" title="Neon"></button>
        </div>
      </div>
    </footer>
  `;

  document.body.appendChild(overlay);

  // Refs
  const stageEl = overlay.querySelector('#tm-stage');
  const inkCanvasEl = overlay.querySelector('#tm-ink-canvas');
  const inkCtx = inkCanvasEl ? inkCanvasEl.getContext('2d') : null;
  const inkDispEl = overlay.querySelector('#tm-ink-disp-active');
  const cameraEl = overlay.querySelector('#tm-camera');
  const worldEl = overlay.querySelector('#tm-world');
  const bgArtEl = overlay.querySelector('#tm-bg-art');
  const coverEl = overlay.querySelector('#tm-cover');
  const titleEl = overlay.querySelector('#tm-title');
  const artistEl = overlay.querySelector('#tm-artist');
  const syncBadgeEl = overlay.querySelector('#tm-sync-badge');
  const interludeEl = overlay.querySelector('#tm-interlude');
  const transBarEl = overlay.querySelector('#tm-trans-bar');
  const emptyEl = overlay.querySelector('#tm-empty');
  const emptyTitleEl = overlay.querySelector('#tm-empty-title');
  const emptyDescEl = overlay.querySelector('#tm-empty-desc');
  const seekEl = overlay.querySelector('#tm-seek');
  const curTimeEl = overlay.querySelector('#tm-cur-time');
  const durTimeEl = overlay.querySelector('#tm-dur-time');
  const playIconEl = overlay.querySelector('#tm-play-icon');
  const turnsBtn = overlay.querySelector('#tm-btn-turns');

  // ── Continuous Fluid Sumi-e Ink Atmosphere Engine (AMOLED Depth) ──
  const inkState = {
    plumes: [],
    ribbons: [],
    blooms: [],
    flowTime: 0,
    flowSurge: 0,
    dispScale: 2.3,
    w: 0,
    h: 0,
    dpr: 1,
  };

  function getInkPalette() {
    const theme = prefs.theme;
    if (theme === 'gold') {
      return {
        ink: '245, 208, 138',
        seal: '200, 62, 43',
        mist: '243, 196, 107',
        shadow: '48, 34, 16',
      };
    }
    if (theme === 'neon') {
      return {
        ink: '230, 250, 255',
        seal: '255, 45, 85',
        mist: '56, 232, 255',
        shadow: '16, 36, 56',
      };
    }
    if (theme === 'noir') {
      return {
        ink: '247, 240, 226',
        seal: '214, 54, 44',
        mist: '214, 196, 166',
        shadow: '38, 32, 26',
      };
    }
    return {
      ink: '246, 240, 228',
      seal: '201, 54, 43',
      mist: '198, 186, 168',
      shadow: '36, 32, 30',
    };
  }

  function resizeInkCanvas() {
    if (!inkCanvasEl || !stageEl) return;
    const w = stageEl.clientWidth || window.innerWidth;
    const h = stageEl.clientHeight || window.innerHeight;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (inkState.w === w && inkState.h === h && inkState.dpr === dpr) return;
    inkState.w = w;
    inkState.h = h;
    inkState.dpr = dpr;
    inkCanvasEl.width = Math.round(w * dpr);
    inkCanvasEl.height = Math.round(h * dpr);

    // Initialize long-lived volumetric ink clouds drifting in layered depth
    if (!inkState.plumes.length) {
      inkState.plumes = [
        { cx: 0.24, cy: 0.34, rx: 0.44, ry: 0.28, sx: 0.08, sy: 0.06, fx: 0.09, fy: 0.07, ph: 0.4, tone: 'shadow', alpha: 0.3 },
        { cx: 0.76, cy: 0.66, rx: 0.46, ry: 0.3, sx: 0.09, sy: 0.07, fx: 0.08, fy: 0.1, ph: 2.1, tone: 'shadow', alpha: 0.28 },
        { cx: 0.5, cy: 0.5, rx: 0.36, ry: 0.24, sx: 0.1, sy: 0.07, fx: 0.11, fy: 0.08, ph: 3.7, tone: 'seal', alpha: 0.065 },
        { cx: 0.38, cy: 0.6, rx: 0.36, ry: 0.2, sx: 0.09, sy: 0.07, fx: 0.07, fy: 0.1, ph: 5.0, tone: 'mist', alpha: 0.045 },
      ];
    }

    // Initialize 3 faint continuous silk-ink currents for velvet AMOLED depth
    if (!inkState.ribbons.length) {
      inkState.ribbons = [
        { yBase: 0.36, amp1: 0.1, amp2: 0.04, freq1: 1.5, freq2: 3.1, speed: 0.18, width: 42, alpha: 0.032, tone: 'mist', ph: 0.0 },
        { yBase: 0.6, amp1: 0.11, amp2: 0.045, freq1: 1.2, freq2: 2.6, speed: -0.15, width: 58, alpha: 0.03, tone: 'shadow', ph: 2.2 },
        { yBase: 0.48, amp1: 0.08, amp2: 0.032, freq1: 1.9, freq2: 3.8, speed: 0.22, width: 20, alpha: 0.042, tone: 'seal', ph: 4.1 },
      ];
    }
  }

  // ── Invisible Calligraphy Pen State (world-space flourish trail) ──
  const penState = {
    trail: [],       // { wx, wy, age, maxAge, width, isFlourish }
    active: false,
    mode: 'idle',    // 'idle' | 'flourish' | 'write'
    t: 1,
    dur: 0.54,
    p0: { x: 0, y: 0 },
    c1: { x: 0, y: 0 },
    c2: { x: 0, y: 0 },
    p3: { x: 0, y: 0 },
    curX: 0,
    curY: 0,
    prevX: 0,
    prevY: 0,
  };

  function getWordAnchorWorld(bIdx, wIdx, edge = 'center') {
    const bm = blockMeta[bIdx];
    const refs = wordElsByBlock[bIdx];
    if (!bm || !refs || !refs.length) return null;
    const safeIdx = Math.max(0, Math.min(refs.length - 1, wIdx));
    const wr = refs[safeIdx];
    const isRtl = Boolean(blocks[bIdx]?.isRtl);
    const halfW = (wr.el?.offsetWidth || 44) * 0.44;
    let xOff = 0;
    if (edge === 'start') xOff = isRtl ? halfW : -halfW;
    else if (edge === 'end') xOff = isRtl ? -halfW : halfW;
    const yOff = (wr.el?.offsetHeight || 28) * 0.16; // baseline kiss
    const rad = (bm.rot * Math.PI) / 180;
    const lx = wr.cx + xOff;
    const ly = wr.cy + yOff;
    return {
      x: bm.x + lx * Math.cos(rad) - ly * Math.sin(rad),
      y: bm.y + lx * Math.sin(rad) + ly * Math.cos(rad),
    };
  }

  function cubicBezier(p0, c1, c2, p3, t) {
    const u = 1 - t;
    const uu = u * u;
    const tt = t * t;
    return {
      x: uu * u * p0.x + 3 * uu * t * c1.x + 3 * u * tt * c2.x + tt * t * p3.x,
      y: uu * u * p0.y + 3 * uu * t * c1.y + 3 * u * tt * c2.y + tt * t * p3.y,
    };
  }

  function startPenFlourish(fromB, toB) {
    if (prefs.style !== 'ink') return;
    const fromRefs = wordElsByBlock[fromB];
    const toRefs = wordElsByBlock[toB];
    if (!fromRefs?.length || !toRefs?.length) return;
    const p0 = getWordAnchorWorld(fromB, fromRefs.length - 1, 'end');
    const p3 = getWordAnchorWorld(toB, 0, 'start');
    if (!p0 || !p3) return;

    const isRtl = Boolean(blocks[fromB]?.isRtl);
    const outDir = isRtl ? -1 : 1;
    const dist = Math.hypot(p3.x - p0.x, p3.y - p0.y);
    const swing = Math.max(95, Math.min(260, dist * 0.48));
    const loopSign = (toB % 2 === 0 ? 1 : -1);

    // Expressive calligraphic S-loop lifting off the last letter and sweeping to the next line
    const c1 = {
      x: p0.x + outDir * swing * 0.85,
      y: p0.y + loopSign * swing * 0.36,
    };
    const c2 = {
      x: p3.x - outDir * swing * 0.72,
      y: p3.y - loopSign * swing * 0.42,
    };

    penState.mode = 'flourish';
    penState.active = true;
    penState.t = 0;
    penState.dur = Math.max(0.42, Math.min(0.72, dist / 680));
    penState.p0 = p0;
    penState.c1 = c1;
    penState.c2 = c2;
    penState.p3 = p3;
    penState.curX = p0.x;
    penState.curY = p0.y;
    penState.prevX = p0.x;
    penState.prevY = p0.y;
    inkState.flowSurge = Math.min(1.6, inkState.flowSurge + 0.65);
  }

  function movePenToWord(bIdx, wIdx, durSec = 0.34) {
    if (prefs.style !== 'ink') return;
    const startPt = getWordAnchorWorld(bIdx, wIdx, 'start');
    const endPt = getWordAnchorWorld(bIdx, wIdx, 'end');
    if (!startPt || !endPt) return;

    const isRtl = Boolean(blocks[bIdx]?.isRtl);
    const lift = isRtl ? 14 : -14;
    const p0 = penState.active
      ? { x: penState.curX, y: penState.curY }
      : startPt;
    const midX = (p0.x + endPt.x) * 0.5;
    const midY = (p0.y + endPt.y) * 0.5 + lift;

    penState.mode = 'write';
    penState.active = true;
    penState.t = 0;
    penState.dur = Math.max(0.24, Math.min(0.85, durSec));
    penState.p0 = p0;
    penState.c1 = { x: midX, y: midY };
    penState.c2 = { x: midX, y: endPt.y + lift * 0.4 };
    penState.p3 = endPt;
    penState.prevX = p0.x;
    penState.prevY = p0.y;
    inkState.dispScale = Math.min(7.4, 4.4 + 1.8);
  }

  function resetPenTrail() {
    penState.trail.length = 0;
    penState.active = false;
    penState.mode = 'idle';
    penState.t = 1;
  }

  function renderInkCanvas(dt, camView) {
    if (!inkCtx || !inkCanvasEl) return;
    if (prefs.style !== 'ink') return;
    resizeInkCanvas();
    const { w, h, dpr } = inkState;
    if (!w || !h) return;

    // Continuous slow breathing for ambient AMOLED depth
    inkState.flowSurge *= Math.exp(-1.5 * dt);
    inkState.flowTime += dt * (1 + inkState.flowSurge * 0.55);
    const ft = inkState.flowTime;

    inkCtx.save();
    inkCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    inkCtx.clearRect(0, 0, w, h);

    const pal = getInkPalette();

    // 1. Subtle deep volumetric sumi-e ink clouds breathing behind matte black cardstock
    for (let i = 0; i < inkState.plumes.length; i++) {
      const p = inkState.plumes[i];
      const px = w * (p.cx + Math.sin(ft * p.fx + p.ph) * p.sx);
      const py = h * (p.cy + Math.cos(ft * p.fy + p.ph * 0.8) * p.sy);
      const rx = w * p.rx * (0.92 + 0.12 * Math.sin(ft * 0.16 + p.ph));
      const ry = h * p.ry * (0.92 + 0.12 * Math.cos(ft * 0.14 + p.ph));
      const rgb = pal[p.tone] || pal.shadow;

      inkCtx.save();
      inkCtx.translate(px, py);
      inkCtx.rotate(Math.sin(ft * 0.08 + p.ph) * 0.3);
      inkCtx.scale(1, ry / Math.max(1, rx));
      const grad = inkCtx.createRadialGradient(0, 0, 0, 0, 0, rx);
      grad.addColorStop(0, `rgba(${rgb}, ${p.alpha})`);
      grad.addColorStop(0.55, `rgba(${rgb}, ${(p.alpha * 0.32).toFixed(3)})`);
      grad.addColorStop(1, `rgba(${rgb}, 0)`);
      inkCtx.fillStyle = grad;
      inkCtx.beginPath();
      inkCtx.arc(0, 0, rx, 0, Math.PI * 2);
      inkCtx.fill();
      inkCtx.restore();
    }

    // 2. Very faint continuous silk-ink currents across the viewport
    const segs = 36;
    for (let r = 0; r < inkState.ribbons.length; r++) {
      const rib = inkState.ribbons[r];
      const rgb = pal[rib.tone] || pal.mist;
      const pts = [];
      for (let s = 0; s <= segs; s++) {
        const u = s / segs;
        const x = -w * 0.08 + u * (w * 1.16);
        const wave =
          Math.sin(u * Math.PI * rib.freq1 + ft * rib.speed + rib.ph) * h * rib.amp1 +
          Math.cos(u * Math.PI * rib.freq2 - ft * rib.speed * 0.72 + rib.ph * 1.4) * h * rib.amp2;
        pts.push({ x, y: h * rib.yBase + wave });
      }
      inkCtx.beginPath();
      inkCtx.moveTo(pts[0].x, pts[0].y);
      for (let s = 1; s < pts.length; s++) {
        const prev = pts[s - 1];
        const curr = pts[s];
        inkCtx.quadraticCurveTo(prev.x, prev.y, (prev.x + curr.x) * 0.5, (prev.y + curr.y) * 0.5);
      }
      inkCtx.strokeStyle = `rgba(${rgb}, ${rib.alpha})`;
      inkCtx.lineWidth = rib.width;
      inkCtx.lineCap = 'round';
      inkCtx.lineJoin = 'round';
      inkCtx.stroke();
    }

    // 3. Advance invisible calligraphy pen & sample world-space tapered ink trail
    if (penState.active && penState.t < 1) {
      penState.prevX = penState.curX;
      penState.prevY = penState.curY;
      penState.t = Math.min(1, penState.t + dt / Math.max(0.08, penState.dur));
      // Smooth calligraphic ease-in-out
      const t = penState.t;
      const eased = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
      const pos = cubicBezier(penState.p0, penState.c1, penState.c2, penState.p3, eased);
      penState.curX = pos.x;
      penState.curY = pos.y;

      const stepDist = Math.hypot(pos.x - penState.prevX, pos.y - penState.prevY);
      const speedFactor = Math.min(1, stepDist / 46);
      const isFlourish = penState.mode === 'flourish';
      const nibWidth = isFlourish
        ? (4.8 - speedFactor * 2.8) * Math.sin(Math.min(1, Math.max(0.08, t)) * Math.PI)
        : (2.8 - speedFactor * 1.1);

      penState.trail.push({
        wx: pos.x,
        wy: pos.y,
        age: 0,
        maxAge: isFlourish ? 1.55 : 0.95,
        width: Math.max(0.9, nibWidth),
        isFlourish,
      });
      if (penState.trail.length > 96) penState.trail.shift();
    }

    // Age & prune trail points
    for (let i = penState.trail.length - 1; i >= 0; i--) {
      const pt = penState.trail[i];
      pt.age += dt;
      if (pt.age >= pt.maxAge) penState.trail.splice(i, 1);
    }

    // Project world-space ink ribbon directly onto screen using exact active camera matrix
    if (camView && penState.trail.length > 1) {
      const rad = (camView.rot * Math.PI) / 180;
      const cosR = Math.cos(rad);
      const sinR = Math.sin(rad);
      const project = (wx, wy) => {
        const dx = wx - camView.x;
        const dy = wy - camView.y;
        return {
          x: w * 0.5 + (dx * cosR - dy * sinR) * camView.scale,
          y: h * 0.5 + (dx * sinR + dy * cosR) * camView.scale,
        };
      };

      const pts = penState.trail;
      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1];
        const b = pts[i];
        const life = Math.max(0, 1 - b.age / b.maxAge);
        const sa = project(a.wx, a.wy);
        const sb = project(b.wx, b.wy);
        const segLen = Math.hypot(sb.x - sa.x, sb.y - sa.y);
        if (segLen > w * 0.45) continue; // guard against seek jump

        const alpha = (b.isFlourish ? 0.68 : 0.36) * Math.pow(life, 1.35);
        const strokeW = b.width * camView.scale * (0.35 + 0.65 * life);
        const rgb = b.isFlourish && life > 0.55 ? pal.ink : (b.isFlourish ? pal.seal : pal.mist);

        // Soft feathered wet-ink outer wash
        inkCtx.beginPath();
        inkCtx.moveTo(sa.x, sa.y);
        inkCtx.lineTo(sb.x, sb.y);
        inkCtx.strokeStyle = `rgba(${rgb}, ${(alpha * 0.32).toFixed(3)})`;
        inkCtx.lineWidth = Math.max(1.2, strokeW * 2.4);
        inkCtx.lineCap = 'round';
        inkCtx.stroke();

        // Crisp core ink nib stroke
        inkCtx.beginPath();
        inkCtx.moveTo(sa.x, sa.y);
        inkCtx.lineTo(sb.x, sb.y);
        inkCtx.strokeStyle = `rgba(${b.isFlourish ? pal.ink : pal.mist}, ${(alpha * 0.92).toFixed(3)})`;
        inkCtx.lineWidth = Math.max(0.7, strokeW);
        inkCtx.lineCap = 'round';
        inkCtx.stroke();
      }

      // Delicate luminous wet-ink tip glint only while the invisible pen is moving
      if (penState.active && penState.t < 0.98) {
        const tip = project(penState.curX, penState.curY);
        const tipR = Math.max(3, 5.5 * camView.scale);
        const grad = inkCtx.createRadialGradient(tip.x, tip.y, 0, tip.x, tip.y, tipR * 2.6);
        grad.addColorStop(0, `rgba(${pal.ink}, 0.85)`);
        grad.addColorStop(0.35, `rgba(${pal.seal}, 0.38)`);
        grad.addColorStop(1, `rgba(${pal.ink}, 0)`);
        inkCtx.fillStyle = grad;
        inkCtx.beginPath();
        inkCtx.arc(tip.x, tip.y, tipR * 2.6, 0, Math.PI * 2);
        inkCtx.fill();
      }
    }

    inkCtx.restore();

    // Gently settle live SVG ink-bleed displacement like wet ink drying on matte black cardstock
    inkState.dispScale += (2.3 - inkState.dispScale) * (1 - Math.exp(-3.0 * dt));
    if (inkDispEl) {
      inkDispEl.setAttribute('scale', inkState.dispScale.toFixed(2));
    }
  }

  function syncLabels() {
    emptyTitleEl.textContent = t('panel.noLyricsTitle');
    emptyDescEl.textContent = t('panel.noLyricsDesc');
    const isFa = (store.get('settings')?.lang || 'fa') === 'fa';
    const styleLabels = isFa
      ? { kinetic: 'کینتیک', cinema: 'سینمایی', glitch: 'گلیچ', ink: 'جوهر', poster: 'پوستر' }
      : { kinetic: 'Kinetic', cinema: 'Cinema', glitch: 'Glitch', ink: 'Ink', poster: 'Poster' };
    overlay.querySelectorAll('[data-tm-style-btn]').forEach((btn) => {
      const k = btn.dataset.tmStyleBtn;
      btn.textContent = styleLabels[k] || k;
      btn.classList.toggle('active', k === prefs.style);
    });
    overlay.querySelectorAll('.tm-swatch').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.theme === prefs.theme);
    });
    turnsBtn.style.opacity = prefs.turns ? '1' : '0.42';
    turnsBtn.style.display = prefs.style === 'kinetic' ? 'inline-flex' : 'none';
    turnsBtn.title = isFa ? 'چرخش ۹۰ درجه' : '90° Turns';
    syncBadgeEl.textContent = hasEnhanced
      ? (isFa ? 'کلمه‌به‌کلمه' : 'WORD-SYNC')
      : (isFa ? 'سینک هوشمند' : 'AUTO-SYNC');
    syncBadgeEl.classList.toggle('is-enhanced', hasEnhanced);
  }

  function updateTrackHeader() {
    const track = store.getCurrentTrack();
    titleEl.textContent = track?.title || '—';
    artistEl.textContent = track?.artist || '—';
    const coverUrl = sanitizeImageUrl(track?.cover);
    if (coverUrl) {
      bgArtEl.style.backgroundImage = `url("${coverUrl}")`;
    } else {
      bgArtEl.style.backgroundImage = 'none';
    }
    coverEl.innerHTML = track ? renderArt(track) : '';
    const dur = store.get('duration') || 0;
    seekEl.max = dur > 0 ? dur : 100;
    durTimeEl.textContent = formatTime(dur);
  }

  function updatePlayButton(playing) {
    overlay.classList.toggle('is-playing', Boolean(playing));
    playIconEl.innerHTML = playing
      ? '<path d="M6 5h4v14H6zm8 0h4v14h-4z"/>'
      : '<path d="M8 5v14l11-7z"/>';
  }

  function bumpHud() {
    overlay.classList.remove('hud-idle');
    clearTimeout(hudTimer);
    if (store.get('isPlaying')) {
      hudTimer = setTimeout(() => {
        if (isOpen && store.get('isPlaying')) {
          overlay.classList.add('hud-idle');
        }
      }, 2800);
    }
  }

  /**
   * Build the full DOM of blocks and compute anchored 2D world coordinates
   * using real measured element sizes so blocks never overlap.
   */
  function rebuildWorld() {
    const track = store.getCurrentTrack();
    const lyrics = store.get('lyrics');
    const dur = store.get('duration') || 0;
    currentTrackKey = `${track?.id || 'none'}:${lyrics?.lines?.length || 0}:${lyrics?.format || ''}`;

    const normalized = buildNormalizedBlocks(lyrics, dur);
    blocks = normalized.blocks;
    hasEnhanced = normalized.hasEnhanced;
    gaps = lyrics && lyrics.format !== 'plain' ? computeMusicalGaps(lyrics.lines, dur) : [];

    syncLabels();
    worldEl.innerHTML = '';
    blockEls = [];
    wordElsByBlock = [];
    blockMeta = [];
    lastActiveBlock = -1;
    lastActiveWord = -1;

    if (!blocks.length) {
      emptyEl.hidden = false;
      return;
    }
    emptyEl.hidden = true;

    const rand = hashString(`${track?.id || 'odine'}:${track?.title || ''}`);
    const frag = document.createDocumentFragment();

    blocks.forEach((block, bIdx) => {
      const el = document.createElement('div');
      el.className = `tm-block${block.isRtl ? ' is-rtl' : ''}`;
      el.dataset.bIdx = String(bIdx);
      el.dataset.lineNum = String(bIdx + 1).padStart(2, '0');
      if (block.isRtl) el.setAttribute('dir', 'rtl');

      const rows = buildBlockRows(block, rand);
      const wordRefs = [];

      rows.forEach((row) => {
        const rowEl = document.createElement('div');
        rowEl.className = 'tm-row';
        row.forEach((w) => {
          const span = document.createElement('span');
          span.className = `tm-word ${w.sizeCls} is-future`;
          span.textContent = w.text;
          span.dataset.time = String(w.time);
          span.dataset.bIdx = String(bIdx);
          span.dataset.wIdx = String(w.wordIdx);
          const wordDur = Math.max(0.28, Math.min(1.65, (w.endTime || w.time + 0.55) - w.time));
          span.style.setProperty('--tm-word-dur', `${wordDur.toFixed(2)}s`);
          rowEl.appendChild(span);
          wordRefs.push({
            el: span,
            time: w.time,
            endTime: w.endTime,
            cx: 0,
            cy: 0,
          });
        });
        el.appendChild(rowEl);
      });

      frag.appendChild(el);
      blockEls.push(el);
      wordElsByBlock.push(wordRefs);
    });

    worldEl.appendChild(frag);
    layoutWorld(rand);
  }

  /**
   * World-space layout engine:
   * Each style arranges blocks in 2D space using real measured DOM sizes
   * so lines NEVER overlap, and the camera flies/zooms/rotates between them.
   * (`kinetic` remains 100% untouched.)
   */
  function layoutWorld(randFn) {
    if (!blockEls.length) return;
    const track = store.getCurrentTrack();
    const rand = randFn || hashString(`${track?.id || 'odine'}:${track?.title || ''}`);
    const style = prefs.style;
    const useTurns = style === 'kinetic' && prefs.turns;

    // 1. Measure natural un-rotated sizes
    const sizes = blockEls.map((el) => {
      el.style.left = '0px';
      el.style.top = '0px';
      el.style.transform = 'none';
      const w = Math.max(80, el.offsetWidth || 200);
      const h = Math.max(40, el.offsetHeight || 60);
      return { w, h };
    });

    // 2. Measure each word's local center relative to its block center
    blockEls.forEach((el, bIdx) => {
      const bW = sizes[bIdx].w;
      const bH = sizes[bIdx].h;
      const refs = wordElsByBlock[bIdx];
      refs.forEach((ref) => {
        const span = ref.el;
        ref.cx = span.offsetLeft + span.offsetWidth / 2 - bW / 2;
        ref.cy = span.offsetTop + span.offsetHeight / 2 - bH / 2;
      });
    });

    // 3. Place blocks in world space according to the active style
    let curX = 0;
    let curY = 0;
    let curRot = 0;
    blockMeta = [];

    if (style === 'kinetic') {
      const GAP = 42;
      for (let i = 0; i < blockEls.length; i++) {
        const { w, h } = sizes[i];
        if (i === 0) {
          curX = 0;
          curY = 0;
          curRot = 0;
        } else {
          const prev = blockMeta[i - 1];
          const rad = (prev.rot * Math.PI) / 180;
          const cos = Math.cos(rad);
          const sin = Math.sin(rad);
          let nextRot = 0;
          if (useTurns) {
            const r = rand();
            if (prev.rot === 0) {
              const turnChance = blocks[i].isRtl ? 0.5 : 0.72;
              if (r < turnChance) nextRot = rand() > 0.5 ? 90 : -90;
            } else {
              nextRot = rand() > 0.25 ? 0 : prev.rot;
            }
          }
          const prevHalfH = prev.h / 2;
          const nextHalfExt = nextRot === prev.rot ? h / 2 : w / 2;
          const stepDown = prevHalfH + nextHalfExt + GAP;
          const sideShift = useTurns && nextRot !== prev.rot
            ? (rand() > 0.5 ? 1 : -1) * Math.min(90, Math.abs(prev.w - h) * 0.35)
            : (rand() - 0.5) * 32;
          curX = prev.x + sideShift * cos - stepDown * sin;
          curY = prev.y + sideShift * sin + stepDown * cos;
          curRot = nextRot;
        }
        blockMeta.push({ x: curX, y: curY, rot: curRot, w, h });
        const el = blockEls[i];
        el.style.left = `${(curX - w / 2).toFixed(1)}px`;
        el.style.top = `${(curY - h / 2).toFixed(1)}px`;
        el.style.transform = `rotate(${curRot}deg)`;
      }
    } else if (style === 'cinema') {
      // Wide sweeping filmstrip path: spacious horizontal + subtle vertical drift
      for (let i = 0; i < blockEls.length; i++) {
        const { w, h } = sizes[i];
        if (i === 0) {
          curX = 0;
          curY = 0;
          curRot = 0;
        } else {
          const prev = blockMeta[i - 1];
          const dir = blocks[i].isRtl ? -1 : 1;
          const stepX = (prev.w / 2 + w / 2 + 240) * dir;
          const stepY = (i % 2 === 0 ? -1 : 1) * (prev.h * 0.55 + h * 0.55 + 95);
          curX = prev.x + stepX;
          curY = prev.y + stepY;
          curRot = 0;
        }
        blockMeta.push({ x: curX, y: curY, rot: curRot, w, h });
        const el = blockEls[i];
        el.style.left = `${(curX - w / 2).toFixed(1)}px`;
        el.style.top = `${(curY - h / 2).toFixed(1)}px`;
        el.style.transform = 'rotate(0deg)';
      }
    } else if (style === 'glitch') {
      // Jagged high-energy diagonal staircase with alternating tilted angles
      for (let i = 0; i < blockEls.length; i++) {
        const { w, h } = sizes[i];
        if (i === 0) {
          curX = 0;
          curY = 0;
          curRot = -3;
        } else {
          const prev = blockMeta[i - 1];
          const side = i % 2 === 0 ? -1 : 1;
          const stepY = prev.h / 2 + h / 2 + 125;
          const stepX = side * Math.min(360, Math.max(160, (prev.w + w) * 0.36));
          curX = prev.x + stepX;
          curY = prev.y + stepY;
          curRot = side * (4 + rand() * 5);
        }
        blockMeta.push({ x: curX, y: curY, rot: curRot, w, h });
        const el = blockEls[i];
        el.style.left = `${(curX - w / 2).toFixed(1)}px`;
        el.style.top = `${(curY - h / 2).toFixed(1)}px`;
        el.style.transform = `rotate(${curRot.toFixed(1)}deg)`;
      }
    } else if (style === 'ink') {
      // Samurai scroll calligraphy trail: spacious vertical flow with subtle diagonal brush tilt
      for (let i = 0; i < blockEls.length; i++) {
        const { w, h } = sizes[i];
        if (i === 0) {
          curX = 0;
          curY = 0;
          curRot = -1.5;
        } else {
          const prev = blockMeta[i - 1];
          const side = i % 2 === 0 ? -1 : 1;
          const stepY = prev.h / 2 + h / 2 + 165;
          curY = prev.y + stepY;
          curX = side * Math.min(260, 120 + rand() * 140);
          curRot = side * (1.4 + rand() * 2.2);
        }
        blockMeta.push({ x: curX, y: curY, rot: curRot, w, h });
        const el = blockEls[i];
        el.style.left = `${(curX - w / 2).toFixed(1)}px`;
        el.style.top = `${(curY - h / 2).toFixed(1)}px`;
        el.style.transform = `rotate(${curRot.toFixed(1)}deg)`;
      }
    } else if (style === 'poster') {
      // Editorial magazine spread: staggered bold drops with subtle counter-angles
      for (let i = 0; i < blockEls.length; i++) {
        const { w, h } = sizes[i];
        if (i === 0) {
          curX = 0;
          curY = 0;
          curRot = 0;
        } else {
          const prev = blockMeta[i - 1];
          const side = i % 2 === 0 ? -1 : 1;
          const stepY = prev.h / 2 + h / 2 + 150;
          const stepX = side * Math.min(320, Math.max(130, prev.w * 0.3 + 120));
          curX = prev.x + stepX;
          curY = prev.y + stepY;
          curRot = side * (2.2 + rand() * 2.8);
        }
        blockMeta.push({ x: curX, y: curY, rot: curRot, w, h });
        const el = blockEls[i];
        el.style.left = `${(curX - w / 2).toFixed(1)}px`;
        el.style.top = `${(curY - h / 2).toFixed(1)}px`;
        el.style.transform = `rotate(${curRot.toFixed(1)}deg)`;
      }
    }

    // Snap camera immediately on fresh layout
    lastEffectiveTime = -999;
  }

  function computeTargetScale(blockInfo, wordCount) {
    const vw = stageEl.clientWidth || window.innerWidth;
    const vh = stageEl.clientHeight || window.innerHeight;
    if (!blockInfo) return 1;
    const padX = vw * 0.78;
    const padY = vh * 0.62;
    const fitW = padX / Math.max(120, blockInfo.w);
    const fitH = padY / Math.max(60, blockInfo.h);
    const base = Math.min(fitW, fitH);
    const clampMax = wordCount <= 2 ? 1.55 : 1.24;
    return Math.max(0.56, Math.min(clampMax, base));
  }

  function applyBlockClasses(activeIdx) {
    const farDist = prefs.style === 'cinema' ? 1 : 2;
    for (let i = 0; i < blockEls.length; i++) {
      const el = blockEls[i];
      const dist = i - activeIdx;
      const isActive = i === activeIdx;
      el.classList.toggle('is-active', isActive);
      el.classList.toggle('is-past', dist < 0);
      el.classList.toggle('is-near-future', dist > 0 && dist <= 2);
      el.classList.toggle('is-far', Math.abs(dist) > farDist);
      el.classList.remove('is-prev-one', 'is-next-one');
    }
  }

  function updateFrame(ts) {
    if (!isOpen) return;
    rafId = requestAnimationFrame(updateFrame);

    const dt = lastTs ? Math.min(0.06, Math.max(0.004, (ts - lastTs) / 1000)) : 0.016;
    lastTs = ts;

    const rawTime = audioEngine.audio ? (audioEngine.audio.currentTime || 0) : (store.get('currentTime') || 0);
    const lyrics = store.get('lyrics');
    const userOffset = (store.get('settings')?.lyricOffsetMs || 0) / 1000;
    const fileOffset = (lyrics?.offsetMs || 0) / 1000;
    const effTime = rawTime + userOffset + fileOffset;

    // Update progress UI smoothly
    if (document.activeElement !== seekEl) {
      seekEl.value = String(rawTime);
    }
    curTimeEl.textContent = formatTime(rawTime);

    if (!blocks.length) return;

    // Instrumental interlude detection
    let inGap = false;
    for (let g = 0; g < gaps.length; g++) {
      if (effTime >= gaps[g].appearAt && effTime < gaps[g].hideAt) {
        inGap = true;
        break;
      }
    }
    interludeEl.classList.toggle('visible', inGap);

    // Find active block (binary search)
    let lo = 0;
    let hi = blocks.length - 1;
    let activeB = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (blocks[mid].startTime <= effTime + 0.04) {
        activeB = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    // Before first line: gently tease block 0
    const displayB = activeB >= 0 ? activeB : 0;

    // Find active word inside activeB
    let activeW = -1;
    if (activeB >= 0) {
      const words = wordElsByBlock[activeB];
      for (let w = 0; w < words.length; w++) {
        if (words[w].time <= effTime + 0.03) activeW = w;
        else break;
      }
    }

    const jumped = Math.abs(effTime - lastEffectiveTime) > 1.25;
    lastEffectiveTime = effTime;

    // Update DOM classes only when block/word changed
    if (displayB !== lastActiveBlock || activeW !== lastActiveWord || jumped) {
      // If jumped, reset words of all blocks cleanly
      if (jumped || displayB !== lastActiveBlock) {
        applyBlockClasses(displayB);
        for (let b = 0; b < wordElsByBlock.length; b++) {
          const wList = wordElsByBlock[b];
          const isPastBlock = b < displayB;
          const isFutureBlock = b > displayB;
          for (let w = 0; w < wList.length; w++) {
            const cls = wList[w].el.classList;
            if (isPastBlock) {
              cls.add('is-past');
              cls.remove('is-current', 'is-future');
            } else if (isFutureBlock || activeB < 0) {
              cls.add('is-future');
              cls.remove('is-current', 'is-past');
            }
          }
        }

        // Update optional translation caption
        const showTrans = Boolean(store.get('showTranslation'));
        const transArr = showTrans ? store.get('lyricsTranslation') : null;
        const transText = transArr && blocks[displayB] ? transArr[blocks[displayB].lineIndex] : '';
        if (transText && !inGap) {
          transBarEl.textContent = transText;
          transBarEl.classList.add('visible');
        } else {
          transBarEl.classList.remove('visible');
        }
      }

      if (activeB >= 0 && wordElsByBlock[activeB]) {
        const wList = wordElsByBlock[activeB];
        for (let w = 0; w < wList.length; w++) {
          const cls = wList[w].el.classList;
          if (w < activeW) {
            cls.add('is-past');
            cls.remove('is-current', 'is-future');
          } else if (w === activeW) {
            cls.add('is-current');
            cls.remove('is-past', 'is-future');
          } else {
            cls.add('is-future');
            cls.remove('is-current', 'is-past');
          }
        }
      }

      // Smooth camera recoil on new word or block hits (non-kinetic modes)
      if (!jumped && (activeW !== lastActiveWord || displayB !== lastActiveBlock)) {
        if (prefs.style === 'glitch') {
          cam.zoomKick = Math.min(0.11, cam.zoomKick + (displayB !== lastActiveBlock ? 0.08 : 0.055));
          const dir = (activeW % 2 === 0 ? 1 : -1);
          cam.shakeX = dir * 5.5;
          cam.shakeY = -3;
          cam.shakeRot = dir * 1.1;
        } else if (prefs.style === 'poster') {
          cam.zoomKick = Math.min(0.12, cam.zoomKick + (displayB !== lastActiveBlock ? -0.1 : 0.055));
          cam.shakeX = 0;
          cam.shakeY = 0;
        } else if (prefs.style === 'cinema' && displayB !== lastActiveBlock) {
          cam.zoomKick = -0.12; // smooth pull-back reveal before dolly push-in
        } else if (prefs.style === 'ink') {
          if (displayB !== lastActiveBlock) {
            cam.zoomKick = -0.075; // dramatic brush pull-back before writing glide
            if (lastActiveBlock >= 0) {
              startPenFlourish(lastActiveBlock, displayB);
            } else if (activeW >= 0) {
              const wr = wordElsByBlock[displayB]?.[activeW];
              movePenToWord(displayB, activeW, wr ? Math.max(0.28, wr.endTime - wr.time) : 0.42);
            }
          } else if (activeW >= 0) {
            cam.zoomKick = Math.min(0.045, cam.zoomKick + 0.018);
            const wr = wordElsByBlock[displayB]?.[activeW];
            movePenToWord(displayB, activeW, wr ? Math.max(0.26, wr.endTime - wr.time) : 0.36);
          }
        }
      } else if (jumped && prefs.style === 'ink') {
        resetPenTrail();
      }

      lastActiveBlock = displayB;
      lastActiveWord = activeW;
    }

    // Stage camera choreography for ALL modes (kinetic kept untouched)
    let activeCamView = null;
    if (blockMeta[displayB]) {
      const bm = blockMeta[displayB];
      const baseScale = computeTargetScale(bm, blocks[displayB].words.length);
      const style = prefs.style;
      let targetX = bm.x;
      let targetY = bm.y;
      let targetRot = -bm.rot;
      let targetScale = inGap ? baseScale * 0.86 : baseScale;
      let followRate = 6.8;
      let rotRate = 5.4;
      let scaleRate = 5.8;

      if (activeB >= 0 && activeW >= 0 && wordElsByBlock[activeB]?.[activeW]) {
        const wr = wordElsByBlock[activeB][activeW];
        const rad = (bm.rot * Math.PI) / 180;
        const wordWeight = style === 'cinema' ? 0.48
          : style === 'glitch' ? 0.36
          : style === 'poster' ? 0.42
          : style === 'ink' ? 0.44
          : 0.34;
        const wx = wr.cx * wordWeight;
        const wy = wr.cy * wordWeight;
        targetX = bm.x + wx * Math.cos(rad) - wy * Math.sin(rad);
        targetY = bm.y + wx * Math.sin(rad) + wy * Math.cos(rad);

        if (style === 'cinema') {
          const progress = blocks[activeB].words.length > 1 ? activeW / (blocks[activeB].words.length - 1) : 0.5;
          targetScale = baseScale * (1.01 + progress * 0.14); // slow dolly push-in
        } else if (style === 'glitch') {
          targetScale = baseScale * 1.07;
        } else if (style === 'poster') {
          targetScale = baseScale * (activeW % 2 === 0 ? 1.06 : 1.01);
        } else if (style === 'ink') {
          const progress = blocks[activeB].words.length > 1 ? activeW / (blocks[activeB].words.length - 1) : 0.5;
          targetScale = baseScale * (0.98 + progress * 0.11); // calm calligraphic push-in
        } else {
          targetScale = baseScale * 1.04;
        }
      }

      // Signature smooth camera motion dynamics per style
      if (style === 'cinema') {
        followRate = 3.2;
        rotRate = 2.8;
        scaleRate = 2.4;
        targetX += Math.sin(ts * 0.0005) * 12;
        targetY += Math.cos(ts * 0.0004) * 7;
      } else if (style === 'glitch') {
        followRate = 5.6;
        rotRate = 5.0;
        scaleRate = 5.2;
      } else if (style === 'ink') {
        followRate = 3.1;
        rotRate = 2.6;
        scaleRate = 2.5;
        targetX += Math.sin(ts * 0.00065) * 14;
        targetY += Math.cos(ts * 0.00052) * 9;
        targetRot += Math.sin(ts * 0.00045) * 1.4;
      } else if (style === 'poster') {
        followRate = 5.2;
        rotRate = 4.6;
        scaleRate = 4.8;
      }

      if (jumped) {
        cam.x = targetX;
        cam.y = targetY;
        cam.rot = targetRot;
        cam.scale = targetScale;
        cam.zoomKick = 0;
        cam.shakeX = 0;
        cam.shakeY = 0;
        cam.shakeRot = 0;
      } else {
        const followAlpha = 1 - Math.exp(-followRate * dt);
        const rotAlpha = 1 - Math.exp(-rotRate * dt);
        const scaleAlpha = 1 - Math.exp(-scaleRate * dt);
        cam.x += (targetX - cam.x) * followAlpha;
        cam.y += (targetY - cam.y) * followAlpha;
        cam.rot = lerpAngle(cam.rot, targetRot, rotAlpha);
        cam.scale += (targetScale - cam.scale) * scaleAlpha;

        const decay = Math.exp(-5.8 * dt);
        const shakeDecay = Math.exp(-8.5 * dt);
        cam.zoomKick *= decay;
        cam.shakeX *= shakeDecay;
        cam.shakeY *= shakeDecay;
        cam.shakeRot *= shakeDecay;
      }

      const finalScale = Math.max(0.46, cam.scale + cam.zoomKick);
      const finalRot = cam.rot + cam.shakeRot;
      const finalX = cam.x + cam.shakeX;
      const finalY = cam.y + cam.shakeY;

      cameraEl.style.transform =
        `scale(${finalScale.toFixed(4)}) rotate(${finalRot.toFixed(2)}deg) translate3d(${(-finalX).toFixed(1)}px, ${(-finalY).toFixed(1)}px, 0px)`;
      activeCamView = { x: finalX, y: finalY, rot: finalRot, scale: finalScale };
    }

    // Render continuous AMOLED sumi-e backdrop + world-pinned invisible calligraphy pen
    if (prefs.style === 'ink') {
      renderInkCanvas(dt, activeCamView);
    }
  }

  function open() {
    if (isOpen) return;
    isOpen = true;
    overlay.classList.add('open');
    document.body.style.overflow = 'hidden';
    updateTrackHeader();
    updatePlayButton(store.get('isPlaying'));
    syncLabels();
    bumpHud();

    // Wait a frame so fonts & layout are ready before measuring world blocks
    requestAnimationFrame(() => {
      rebuildWorld();
      lastTs = 0;
      if (!rafId) rafId = requestAnimationFrame(updateFrame);
    });

    // Request native browser fullscreen gently (graceful fallback on iOS/WebView)
    try {
      if (!document.fullscreenElement && overlay.requestFullscreen) {
        overlay.requestFullscreen().catch(() => {});
      }
    } catch {
      /* fallback CSS fixed fullscreen stays active */
    }

    if (!resizeObserver && typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        if (isOpen && blockEls.length) layoutWorld();
      });
      resizeObserver.observe(stageEl);
    }
  }

  function close() {
    if (!isOpen) return;
    isOpen = false;
    overlay.classList.remove('open', 'hud-idle');
    document.body.style.overflow = '';
    clearTimeout(hudTimer);
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }
    if (document.fullscreenElement === overlay) {
      document.exitFullscreen?.().catch(() => {});
    }
  }

  function toggle() {
    if (isOpen) close();
    else open();
  }

  // Click any word to seek right to it
  worldEl.addEventListener('click', (e) => {
    const wordEl = e.target.closest('.tm-word');
    if (!wordEl) return;
    e.stopPropagation();
    const tSec = Number(wordEl.dataset.time);
    if (Number.isFinite(tSec)) {
      audioEngine.seek(Math.max(0, tSec - 0.02));
      bumpHud();
    }
  });

  // Tap empty stage to toggle HUD / play state
  stageEl.addEventListener('click', (e) => {
    if (e.target.closest('.tm-word')) return;
    if (overlay.classList.contains('hud-idle')) {
      bumpHud();
    } else if (handlers.togglePlay) {
      handlers.togglePlay();
      bumpHud();
    }
  });

  // Activity reveals HUD
  ['pointermove', 'touchstart', 'keydown'].forEach((evt) => {
    overlay.addEventListener(evt, () => {
      if (isOpen) bumpHud();
    }, { passive: true });
  });

  // Transport controls
  overlay.querySelector('#tm-btn-close')?.addEventListener('click', close);
  overlay.querySelector('#tm-btn-play')?.addEventListener('click', () => {
    handlers.togglePlay?.();
    bumpHud();
  });
  overlay.querySelector('#tm-btn-prev')?.addEventListener('click', () => {
    handlers.prevTrack?.();
    bumpHud();
  });
  overlay.querySelector('#tm-btn-next')?.addEventListener('click', () => {
    handlers.nextTrack?.(false);
    bumpHud();
  });

  overlay.querySelector('#tm-btn-fs')?.addEventListener('click', () => {
    try {
      if (document.fullscreenElement) {
        document.exitFullscreen?.().catch(() => {});
      } else {
        overlay.requestFullscreen?.().catch(() => {});
      }
    } catch {
      /* ignore */
    }
    bumpHud();
  });

  turnsBtn?.addEventListener('click', () => {
    prefs.turns = !prefs.turns;
    savePrefs(prefs);
    syncLabels();
    layoutWorld();
    bumpHud();
  });

  seekEl.addEventListener('input', () => {
    const val = Number(seekEl.value) || 0;
    curTimeEl.textContent = formatTime(val);
    audioEngine.seek(val);
    bumpHud();
  });

  // Style switcher
  overlay.querySelectorAll('[data-tm-style-btn]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.tmStyleBtn;
      if (!STYLES.includes(next)) return;
      prefs.style = next;
      savePrefs(prefs);
      overlay.dataset.tmStyle = next;
      syncLabels();
      layoutWorld();
      applyBlockClasses(lastActiveBlock >= 0 ? lastActiveBlock : 0);
      bumpHud();
    });
  });

  // Theme switcher
  overlay.querySelectorAll('.tm-swatch').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.theme;
      if (!THEMES.includes(next)) return;
      prefs.theme = next;
      savePrefs(prefs);
      overlay.dataset.tmTheme = next;
      syncLabels();
      bumpHud();
    });
  });

  // Sync with native fullscreen exit (Esc on desktop browser)
  document.addEventListener('fullscreenchange', () => {
    const nowFs = document.fullscreenElement === overlay;
    if (nativeFsActive && !nowFs && isOpen) {
      // User exited native browser fullscreen via Esc — close overlay cleanly
      close();
    }
    nativeFsActive = nowFs;
  });

  // Subscribe to app events
  bus.on('state:isPlaying', (playing) => {
    updatePlayButton(playing);
    if (isOpen) bumpHud();
  });

  bus.on('state:currentTrackId', () => {
    if (!isOpen) return;
    updateTrackHeader();
    requestAnimationFrame(() => rebuildWorld());
  });

  bus.on('state:lyrics', () => {
    if (!isOpen) return;
    const track = store.getCurrentTrack();
    const lyrics = store.get('lyrics');
    const nextKey = `${track?.id || 'none'}:${lyrics?.lines?.length || 0}:${lyrics?.format || ''}`;
    if (nextKey !== currentTrackKey) {
      rebuildWorld();
    }
  });

  bus.on('state:lyricsTranslation', () => {
    if (isOpen) lastActiveBlock = -1;
  });
  bus.on('state:showTranslation', () => {
    if (isOpen) lastActiveBlock = -1;
  });

  bus.on('audio:loaded', ({ duration }) => {
    if (!isOpen) return;
    seekEl.max = duration > 0 ? duration : 100;
    durTimeEl.textContent = formatTime(duration || 0);
  });

  bus.on('i18n:changed', () => {
    if (isOpen) syncLabels();
  });

  // Wire dock activation button inside Now Playing
  const dockBtn = document.getElementById('np-kinetic-btn');
  if (dockBtn) {
    dockBtn.addEventListener('click', () => {
      dockBtn.blur?.();
      open();
    });
  }

  return {
    open,
    close,
    toggle,
    isOpen: () => isOpen,
  };
}
