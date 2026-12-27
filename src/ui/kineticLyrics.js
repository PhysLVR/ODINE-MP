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
const STYLES = ['kinetic', 'cinema', 'glitch', 'wave', 'poster'];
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
    return {
      style: STYLES.includes(raw.style) ? raw.style : 'kinetic',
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
    <div class="tm-bg" aria-hidden="true">
      <div class="tm-bg-art" id="tm-bg-art"></div>
      <div class="tm-bg-glow"></div>
      <div class="tm-bg-vignette"></div>
    </div>

    <div class="tm-stage" id="tm-stage">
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
          <button class="tm-pill" type="button" data-tm-style-btn="wave">Wave</button>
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

  function syncLabels() {
    emptyTitleEl.textContent = t('panel.noLyricsTitle');
    emptyDescEl.textContent = t('panel.noLyricsDesc');
    const isFa = (store.get('settings')?.lang || 'fa') === 'fa';
    const styleLabels = isFa
      ? { kinetic: 'کینتیک', cinema: 'سینمایی', glitch: 'گلیچ', wave: 'موج‌دار', poster: 'پوستر' }
      : { kinetic: 'Kinetic', cinema: 'Cinema', glitch: 'Glitch', wave: 'Wave', poster: 'Poster' };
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
    } else if (style === 'wave') {
      // Flowing S-curve sine wave trail with gentle rhythmic tilt
      for (let i = 0; i < blockEls.length; i++) {
        const { w, h } = sizes[i];
        if (i === 0) {
          curX = 0;
          curY = 0;
          curRot = 0;
        } else {
          const prev = blockMeta[i - 1];
          const stepY = prev.h / 2 + h / 2 + 120;
          curY = prev.y + stepY;
          curX = Math.sin(i * 0.85) * 280;
          curRot = Math.cos(i * 0.85) * 5.5;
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
        } else if (prefs.style === 'wave' && activeW >= 0) {
          cam.zoomKick = 0.035;
        }
      }

      lastActiveBlock = displayB;
      lastActiveWord = activeW;
    }

    // Stage camera choreography for ALL modes (kinetic kept untouched)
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
          : style === 'wave' ? 0.34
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
        } else if (style === 'wave') {
          targetScale = baseScale * (1.03 + Math.sin(ts * 0.0018) * 0.045);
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
      } else if (style === 'wave') {
        followRate = 3.6;
        rotRate = 3.0;
        scaleRate = 3.2;
        targetX += Math.sin(ts * 0.0012) * 20;
        targetY += Math.cos(ts * 0.00095) * 14;
        targetRot += Math.sin(ts * 0.0008) * 2.8;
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
