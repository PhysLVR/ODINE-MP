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
  const focusQueueBtn = document.getElementById('np-focus-queue');
  const focusStudioLbl = document.getElementById('np-focus-studio-lbl');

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
  if (focusQueueBtn) {
    focusQueueBtn.addEventListener('click', () => {
      close();
      focusQueueBtn.blur?.();
      document.querySelector('[data-action="toggle-panel"][data-panel="queue"]')?.click();
    });
  }

  /* ── Hide / Show Lyrics (Album-Focus Mode) ── */
  const syncLyricsToggleLabel = () => {
    const isFa = store.get('settings').lang === 'fa';
    if (lyricsBtnLbl) lyricsBtnLbl.textContent = isFa ? 'متن' : 'Lyrics';
    if (focusStudioLbl) focusStudioLbl.textContent = isFa ? 'استودیو' : 'Studio';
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
  const SEGMENTS = 96;
  const TICKS = 64;
  const primaryDisp = new Float32Array(SEGMENTS);
  const echoDisp = new Float32Array(SEGMENTS);
  const tickEnergy = new Float32Array(TICKS);
  let smoothBass = 0;
  let smoothMid = 0;

  let accentHex = '#6366f1';
  let textHex = '#f4f4f5';

  const refreshColors = () => {
    const cs = getComputedStyle(document.documentElement);
    accentHex = cs.getPropertyValue('--accent').trim() || '#6366f1';
    textHex = cs.getPropertyValue('--text').trim() || '#f4f4f5';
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

    const fastAttack = 1 - Math.exp(-26 * dt);
    const fastDecay = 1 - Math.exp(-9 * dt);
    const echoAttack = 1 - Math.exp(-12 * dt);
    const echoDecay = 1 - Math.exp(-4.2 * dt);

    // Compute bass & mid energy
    let bassRaw = 0;
    let midRaw = 0;
    if (bins && isPlaying && bins.length > 20) {
      for (let i = 0; i < 6; i++) bassRaw += bins[i];
      bassRaw /= (6 * 255);
      for (let i = 6; i < 24; i++) midRaw += bins[i];
      midRaw /= (18 * 255);
    }
    smoothBass += (bassRaw - smoothBass) * (bassRaw > smoothBass ? fastAttack : fastDecay);
    smoothMid += (midRaw - smoothMid) * (midRaw > smoothMid ? fastAttack : fastDecay);

    // Subtle bass-reactive GPU scale pulse on cover art (never fights track-switch transition)
    if (coverEl) {
      if (isSwitching) {
        if (coverEl.style.transform) coverEl.style.transform = '';
      } else {
        const pulseScale = reduced || !isPlaying ? 1 : 1 + smoothBass * 0.02;
        coverEl.style.transform = `translate3d(0, 0, 0) scale(${pulseScale.toFixed(4)})`;
      }
    }

    // Geometry: align base contour tightly to the album cover edge inside the padded canvas
    const insetPad = 28;
    const rectSize = size - insetPad * 2;
    const radius = 22;
    const vizStyle = store.get('settings').visualizerStyle || 'halo';
    const isEmptyCover = Boolean(coverEl?.classList.contains('is-empty'));
    // Consistent accent color on empty covers prevents abrupt color shifting between play/pause
    const activeTickColor = isEmptyCover ? accentHex : textHex;

    if (vizStyle === 'bars') {
      const BAR_COUNT = 56;
      for (let i = 0; i < BAR_COUNT; i++) {
        const u = i / BAR_COUNT;
        const sym = Math.abs(Math.cos(u * Math.PI * 2));
        let target = isPlaying ? 0.1 : 0.06;
        if (bins && isPlaying && bins.length > 0) {
          const bIdx = Math.min(bins.length - 1, Math.floor(sym * (bins.length * 0.55)));
          target = Math.max(0.06, Math.pow(bins[bIdx] / 255, 1.05));
        }
        const prev = tickEnergy[i % TICKS];
        const e = prev + (target - prev) * (target > prev ? fastAttack : fastDecay);
        tickEnergy[i % TICKS] = e;
        const s = sampleRoundedRect(u, insetPad, insetPad, rectSize, radius);
        const len = reduced ? 4 : 3 + e * 22;
        const x0 = s.px + s.nx * 4;
        const y0 = s.py + s.ny * 4;
        const x1 = s.px + s.nx * (4 + len);
        const y1 = s.py + s.ny * (4 + len);
        sCtx.strokeStyle = hexToRgba(accentHex, isPlaying ? 0.4 + e * 0.56 : 0.24);
        sCtx.lineWidth = 3.2;
        sCtx.lineCap = 'round';
        sCtx.beginPath();
        sCtx.moveTo(x0, y0);
        sCtx.lineTo(x1, y1);
        sCtx.stroke();
      }
      vizRaf = requestAnimationFrame(drawHalo);
      return;
    }

    if (vizStyle === 'rings') {
      const cx = size * 0.5;
      const cy = size * 0.5;
      const baseR = rectSize * 0.5;
      for (let r = 0; r < 3; r++) {
        const energy = r === 0 ? smoothBass : (r === 1 ? smoothMid : (smoothBass + smoothMid) * 0.5);
        const breathe = reduced ? 0 : Math.sin(phase * (1.2 + r * 0.35) + r * 1.4) * 3;
        const rad = baseR + 8 + r * 9 + (isPlaying ? energy * (14 + r * 4) : 0) + breathe;
        const alpha = isPlaying ? Math.max(0.12, (0.58 - r * 0.16) + energy * 0.25) : Math.max(0.08, 0.28 - r * 0.08);
        sCtx.strokeStyle = hexToRgba(accentHex, alpha);
        sCtx.lineWidth = r === 0 ? 2 : 1.25;
        sCtx.beginPath();
        sCtx.arc(cx, cy, rad, 0, Math.PI * 2);
        sCtx.stroke();
      }
      vizRaf = requestAnimationFrame(drawHalo);
      return;
    }

    if (vizStyle === 'wave') {
      const pts = [];
      for (let i = 0; i < SEGMENTS; i++) {
        const u = i / SEGMENTS;
        const theta = u * Math.PI * 2;
        const sym = Math.abs(Math.sin(theta * 2));
        let binVal = 0;
        if (bins && isPlaying && bins.length > 0) {
          const bIdx = Math.min(bins.length - 1, Math.floor(sym * (bins.length * 0.5)));
          binVal = bins[bIdx] / 255;
        }
        const wave = reduced ? 0 : Math.sin(theta * 10 + phase * 4.2) * (isPlaying ? (3 + binVal * 12) : 2.2);
        const disp = 8 + smoothBass * 6 + wave;
        const s = sampleRoundedRect(u, insetPad, insetPad, rectSize, radius);
        pts.push({ x: s.px + s.nx * disp, y: s.py + s.ny * disp });
      }
      traceClosedCurve(sCtx, pts);
      sCtx.fillStyle = hexToRgba(accentHex, isPlaying ? 0.08 + smoothBass * 0.08 : 0.03);
      sCtx.fill();
      sCtx.strokeStyle = hexToRgba(accentHex, isPlaying ? 0.72 : 0.28);
      sCtx.lineWidth = 2.1;
      sCtx.stroke();
      vizRaf = requestAnimationFrame(drawHalo);
      return;
    }

    const primaryPts = new Array(SEGMENTS);
    const echoPts = new Array(SEGMENTS);

    // 1. Update per-point FFT-mapped trembling halo + trailing echo
    for (let i = 0; i < SEGMENTS; i++) {
      const u = i / SEGMENTS;
      // Symmetric mirror around top/bottom so the halo feels balanced and musical
      const sym = Math.abs(Math.sin(u * Math.PI * 2));
      let binVal = 0;
      if (bins && isPlaying && bins.length > 0) {
        const bIdx = Math.min(bins.length - 1, Math.floor(sym * (bins.length * 0.52)));
        binVal = bins[bIdx] / 255;
      }

      const theta = u * Math.PI * 2;
      const harmonic = reduced
        ? 0
        : Math.sin(theta * 8 + phase * 4.8) * 0.55 + Math.cos(theta * 14 - phase * 7.2) * 0.45;
      const idleBreath = reduced ? 0.6 : 1.1 + Math.sin(theta * 4 + phase * 1.4) * 0.5;

      const targetPrimary = isPlaying
        ? (2 + binVal * 11 + smoothBass * 4.5 + harmonic * (1.2 + binVal * 4.8 + smoothMid * 2.2))
        : idleBreath;
      const targetEcho = targetPrimary * 1.32 + (isPlaying ? smoothBass * 5.2 : 1.8);

      const pPrev = primaryDisp[i];
      primaryDisp[i] = pPrev + (targetPrimary - pPrev) * (targetPrimary > pPrev ? fastAttack : fastDecay);

      const ePrev = echoDisp[i];
      echoDisp[i] = ePrev + (targetEcho - ePrev) * (targetEcho > ePrev ? echoAttack : echoDecay);

      const s = sampleRoundedRect(u, insetPad, insetPad, rectSize, radius);
      primaryPts[i] = { x: s.px + s.nx * primaryDisp[i], y: s.py + s.ny * primaryDisp[i] };
      echoPts[i] = { x: s.px + s.nx * echoDisp[i], y: s.py + s.ny * echoDisp[i] };
    }

    // 2. Soft ambient translucent wash inside trailing echo ribbon
    traceClosedCurve(sCtx, echoPts);
    sCtx.fillStyle = hexToRgba(accentHex, isPlaying ? 0.055 + smoothBass * 0.075 : 0.025);
    sCtx.fill();

    // 3. Trailing slower-decay whisper echo stroke
    sCtx.strokeStyle = hexToRgba(accentHex, isPlaying ? 0.16 + smoothBass * 0.26 : 0.08);
    sCtx.lineWidth = 1;
    sCtx.stroke();

    // 4. Primary FFT-reactive trembling contour stroke + delicate inner wash
    traceClosedCurve(sCtx, primaryPts);
    sCtx.fillStyle = hexToRgba(accentHex, isPlaying ? 0.09 + smoothBass * 0.09 : 0.03);
    sCtx.fill();
    sCtx.strokeStyle = hexToRgba(accentHex, isPlaying ? 0.42 + smoothBass * 0.44 : 0.18);
    sCtx.lineWidth = isPlaying ? 1.65 : 1;
    sCtx.stroke();

    // 5. 64 razor-thin radial perimeter spectrum ticks radiating outward
    for (let i = 0; i < TICKS; i++) {
      const u = i / TICKS;
      const sym = Math.abs(Math.cos(u * Math.PI * 2));
      let target = isPlaying ? 0.08 : 0.04;
      if (bins && isPlaying && bins.length > 0) {
        const bIdx = Math.min(bins.length - 1, Math.floor(sym * (bins.length * 0.58)));
        target = Math.max(0.05, Math.pow(bins[bIdx] / 255, 1.15));
      }
      const prev = tickEnergy[i];
      const e = prev + (target - prev) * (target > prev ? fastAttack : fastDecay);
      tickEnergy[i] = e;

      const s = sampleRoundedRect(u, insetPad, insetPad, rectSize, radius);
      const segIdx = Math.min(SEGMENTS - 1, Math.round(u * SEGMENTS) % SEGMENTS);
      const baseOffset = primaryDisp[segIdx] + 2.5;
      const len = reduced ? 2 : 1.5 + e * 11.5;

      const x0 = s.px + s.nx * baseOffset;
      const y0 = s.py + s.ny * baseOffset;
      const x1 = s.px + s.nx * (baseOffset + len);
      const y1 = s.py + s.ny * (baseOffset + len);

      sCtx.strokeStyle = e > 0.34
        ? hexToRgba(accentHex, 0.35 + e * 0.55)
        : hexToRgba(activeTickColor, isEmptyCover ? 0.22 + e * 0.24 : 0.12 + e * 0.22);
      sCtx.lineWidth = 1.4;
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

  const open = (trigger) => {
    returnFocus = trigger || null;
    refreshColors();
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

  bus.on('nowplaying:close', close);
  return { open, close, isOpen: () => np.classList.contains('open') };
}
