import { store } from '../core/store.js';
import { bus } from '../core/eventBus.js';
import { escapeHtml, formatTime } from '../core/utils.js';
import { audioEngine } from '../audio/engine.js';
import { t } from '../i18n/index.js';
import { sanitizeImageUrl } from './icons.js';

/**
 * ODINE — Full-Option Minimal Hardware-Style Mini Player
 * · Strictly stacked non-overlapping vertical bands with exact pixel heights:
 *     1. Integrated top seek + marquee strip: Title · Artist + Timer over live progress fill (30px / 26px compact)
 *     2. Main control row (72px expanded / 56px compact)
 *     3. Collapsible compact 2-line synced lyrics strip (56px, Now Playing blur-morph)
 * · Optional buttons (collapse, lyrics, volume, shuffle, repeat) are toggleable in Settings > Playback > Mini Player.
 * · All UI labels strictly use i18n t('miniPlayer.*').
 */

const SVG = {
  play: '<svg viewBox="0 0 24 24"><path d="M8 5.5v13l11-6.5z"/></svg>',
  pause: '<svg viewBox="0 0 24 24"><rect x="6.5" y="5" width="4" height="14" rx="1.2"/><rect x="13.5" y="5" width="4" height="14" rx="1.2"/></svg>',
  // Standard physical audio direction: Prev points left (|<), Next points right (>|)
  prev: '<svg viewBox="0 0 24 24"><path d="M18 6v12l-9-6 9-6zM6 6h2v12H6V6z"/></svg>',
  next: '<svg viewBox="0 0 24 24"><path d="M6 18V6l9 6-9 6zm10-12h2v12h-2V6z"/></svg>',
  shuffle: '<svg viewBox="0 0 24 24"><path d="M16 3h5v5M4 20L21 3M21 16v5h-5M15 15l6 6M4 4l5 5"/></svg>',
  repeat: '<svg viewBox="0 0 24 24"><path d="M17 1l4 4-4 4"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><path d="M7 23l-4-4 4-4"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/></svg>',
  repeatOne: '<svg viewBox="0 0 24 24"><path d="M17 1l4 4-4 4"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><path d="M7 23l-4-4 4-4"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/><path d="M11 10h1.5v5"/></svg>',
  // Crisp diagonal expand / compact icons
  expand: '<svg viewBox="0 0 24 24"><path d="M15 4h5v5M20 4l-6 6M9 20H4v-5M4 20l6-6"/></svg>',
  compact: '<svg viewBox="0 0 24 24"><path d="M4 14h6v6M10 14l-6 6M20 10h-6V4M14 10l6-6"/></svg>',
  // Minimal synced lyrics icon (two clean text lines + subtle dot)
  lyrics: '<svg viewBox="0 0 24 24"><path d="M4 7h11M4 12h16M4 17h9"/><circle cx="19" cy="7" r="1.4" fill="currentColor" stroke="none"/></svg>',
  close: '<svg viewBox="0 0 24 24"><path d="M18 6L6 18M6 6l12 12"/></svg>'
};

const COMPACT_INNER = { width: 396, height: 82 };   // 26px top progress+ticker + 56px main row
const EXPANDED_INNER = { width: 460, height: 102 }; // 30px top progress+ticker + 72px main row
const LYRICS_INNER_H = 56;

const DEFAULT_BUTTONS = {
  collapse: true,
  lyrics: true,
  volume: true,
  shuffle: true,
  repeat: true
};

function getOptButtons() {
  return { ...DEFAULT_BUTTONS, ...(store.get('settings')?.miniPlayerButtons || {}) };
}

function getTargetInnerSize(collapsed, showLyrics) {
  const base = collapsed ? COMPACT_INNER : EXPANDED_INNER;
  return {
    width: base.width,
    height: base.height + (showLyrics ? LYRICS_INNER_H : 0)
  };
}

function buildMarkup(collapsed, showLyrics) {
  const collapseLabel = t(collapsed ? 'miniPlayer.expand' : 'miniPlayer.compact');
  const lyricsLabel = t('miniPlayer.lyrics');
  const volLabel = t('miniPlayer.volumeHint');
  const shuffleLabel = t('miniPlayer.shuffle');
  const repeatLabel = t('miniPlayer.repeatOff');

  return `
    <div class="mp-shell ${collapsed ? 'is-collapsed' : ''} ${showLyrics ? 'has-lyrics' : ''}" data-mp-root>
      <div class="mp-ambient" data-mp-ambient aria-hidden="true"></div>

      <div class="mp-top-progress" data-mp-seek role="slider" aria-label="Seek">
        <div class="mp-top-progress-fill" data-mp-fill></div>
        <div class="mp-top-progress-line" data-mp-line></div>
        <div class="mp-top-content">
          <div class="mp-ticker-viewport" data-mp-viewport>
            <div class="mp-ticker-track" data-mp-track>
              <span class="mp-ticker-title" data-mp-title>ODINE</span>
              <span class="mp-ticker-sep" data-mp-sep>·</span>
              <span class="mp-ticker-artist" data-mp-artist></span>
            </div>
          </div>
          <span class="mp-ticker-time" data-mp-time>0:00</span>
        </div>
      </div>

      <div class="mp-main-row">
        <div class="mp-side-left">
          <button class="mp-btn mp-icon-chip" type="button" data-mp-act="collapse" data-mp-opt-el="collapse" title="${escapeHtml(collapseLabel)}" aria-label="${escapeHtml(collapseLabel)}">
            ${collapsed ? SVG.expand : SVG.compact}
          </button>
          <button class="mp-btn mp-icon-chip ${showLyrics ? 'is-active' : ''}" type="button" data-mp-act="lyrics" data-mp-opt-el="lyrics" title="${escapeHtml(lyricsLabel)}" aria-label="${escapeHtml(lyricsLabel)}" aria-pressed="${showLyrics ? 'true' : 'false'}">
            ${SVG.lyrics}
          </button>
          <button class="mp-vol-chip" type="button" data-mp-act="mute" data-mp-opt-el="volume" data-mp-vol-chip title="${escapeHtml(volLabel)}" aria-label="${escapeHtml(volLabel)}">
            <span class="mp-vol-num" data-mp-vol-num>82%</span>
            <span class="mp-vol-bar" aria-hidden="true"><span class="mp-vol-bar-fill" data-mp-vol-fill></span></span>
          </button>
        </div>

        <div class="mp-transport">
          <button class="mp-btn mp-mode" type="button" data-mp-act="shuffle" data-mp-opt-el="shuffle" title="${escapeHtml(shuffleLabel)}" aria-label="${escapeHtml(shuffleLabel)}" aria-pressed="false">${SVG.shuffle}</button>
          <button class="mp-btn mp-skip" type="button" data-mp-act="prev" aria-label="Previous">${SVG.prev}</button>
          <button class="mp-btn mp-play" type="button" data-mp-act="play" aria-label="Play / Pause">${SVG.play}</button>
          <button class="mp-btn mp-skip" type="button" data-mp-act="next" aria-label="Next">${SVG.next}</button>
          <button class="mp-btn mp-mode" type="button" data-mp-act="repeat" data-mp-opt-el="repeat" title="${escapeHtml(repeatLabel)}" aria-label="${escapeHtml(repeatLabel)}" aria-pressed="false">${SVG.repeat}</button>
        </div>

        <div class="mp-side-right">
          <div class="mp-art" data-mp-art aria-hidden="true"></div>
          <button class="mp-btn mp-close-fallback" type="button" data-mp-act="close" aria-label="Close">${SVG.close}</button>
        </div>
      </div>

      <div class="mp-band mp-lyrics-band">
        <div class="mp-band-inner">
          <div class="mp-lyrics-strip" data-mp-lyrics-strip aria-live="polite">
            <div class="mp-lyric-line is-current" data-mp-lyric-cur></div>
            <div class="mp-lyric-line is-next" data-mp-lyric-next></div>
          </div>
        </div>
      </div>
    </div>
  `;
}

function copyThemeAndStyles(targetDoc) {
  const srcRoot = document.documentElement;
  const dstRoot = targetDoc.documentElement;
  dstRoot.lang = srcRoot.lang || 'fa';
  dstRoot.dir = srcRoot.dir || 'rtl';
  if (srcRoot.dataset.theme) dstRoot.dataset.theme = srcRoot.dataset.theme;
  if (srcRoot.dataset.accent) dstRoot.dataset.accent = srcRoot.dataset.accent;

  ['./styles/tokens.css', './styles/base.css', './styles/miniPlayer.css'].forEach((href) => {
    const link = targetDoc.createElement('link');
    link.rel = 'stylesheet';
    link.href = new URL(href, window.location.href).href;
    targetDoc.head.appendChild(link);
  });
}

export function initMiniPlayer(handlers) {
  let pipWin = null;
  let floatHost = null;
  let collapsed = false;
  let showLyrics = false;
  let activeRoot = null;
  let volChipTimer = null;
  let lastNonZeroVolume = 0.82;
  let wheelAcc = 0;
  let lastLyricText = '';
  let lastNextText = '';

  // Load remembered per-mode widths so toggling never snaps back to hardcoded values
  let savedWidths = { expanded: EXPANDED_INNER.width, compact: COMPACT_INNER.width };
  try {
    const raw = JSON.parse(localStorage.getItem('odine_mp_widths') || 'null');
    if (raw && typeof raw === 'object') {
      if (Number(raw.expanded) >= 240) savedWidths.expanded = Math.round(Number(raw.expanded));
      if (Number(raw.compact) >= 240) savedWidths.compact = Math.round(Number(raw.compact));
    }
  } catch { /* ignore */ }
  let saveWidthTimer = 0;

  const persistWidths = () => {
    clearTimeout(saveWidthTimer);
    saveWidthTimer = setTimeout(() => {
      try {
        localStorage.setItem('odine_mp_widths', JSON.stringify(savedWidths));
      } catch { /* ignore */ }
    }, 180);
  };

  const getActiveDoc = () => (pipWin && !pipWin.closed ? pipWin.document : document);

  const getMinInnerWidth = () => {
    const opts = getOptButtons();
    let w = 132; // prev + play + next + padding (art & shuffle/repeat hide below 340px)
    if (opts.collapse !== false) w += 30;
    if (opts.lyrics !== false) w += 30;
    if (opts.volume !== false) w += 46;
    return Math.max(collapsed ? 240 : 260, w);
  };

  const enforceMinWidth = () => {
    if (!pipWin || pipWin.closed) return;
    const minInner = getMinInnerWidth();
    if (pipWin.innerWidth > 0 && pipWin.innerWidth < minInner - 2) {
      const chromeW = Math.max(0, pipWin.outerWidth - pipWin.innerWidth);
      try {
        pipWin.resizeTo(Math.round(minInner + chromeW), pipWin.outerHeight);
      } catch { /* ignore */ }
      return;
    }
    if (pipWin.innerWidth >= minInner - 2) {
      const key = collapsed ? 'compact' : 'expanded';
      savedWidths[key] = Math.round(pipWin.innerWidth);
      persistWidths();
    }
  };

  const resizePipSync = ({ preserveCurrentWidth = false } = {}) => {
    if (!pipWin || pipWin.closed) return;
    const base = getTargetInnerSize(collapsed, showLyrics);
    const desiredW = preserveCurrentWidth
      ? (pipWin.innerWidth || savedWidths[collapsed ? 'compact' : 'expanded'])
      : savedWidths[collapsed ? 'compact' : 'expanded'];
    const targetW = Math.max(desiredW, getMinInnerWidth());
    const chromeW = Math.max(0, pipWin.outerWidth - pipWin.innerWidth);
    const chromeH = Math.max(0, pipWin.outerHeight - pipWin.innerHeight);
    try {
      pipWin.resizeTo(Math.round(targetW + chromeW), Math.round(base.height + chromeH));
    } catch { /* ignore */ }
  };

  const measureMarquee = () => {
    if (!activeRoot) return;
    const viewport = activeRoot.querySelector('[data-mp-viewport]');
    const track = activeRoot.querySelector('[data-mp-track]');
    if (!viewport || !track) return;

    viewport.classList.remove('is-overflowing');
    track.style.removeProperty('--mp-mq-dist');
    track.style.removeProperty('--mp-mq-dur');

    const overflow = track.scrollWidth - viewport.clientWidth;
    if (overflow > 6) {
      const dist = -(overflow + 16);
      const dur = Math.max(6, Math.min(22, (Math.abs(dist) / 28) + 3.6));
      viewport.style.setProperty('--mp-mq-dist', `${dist}px`);
      viewport.style.setProperty('--mp-mq-dur', `${dur.toFixed(1)}s`);
      viewport.classList.add('is-overflowing');
    }
  };

  const replayMorph = (el) => {
    if (!el) return;
    el.classList.remove('is-entering');
    void el.offsetWidth;
    el.classList.add('is-entering');
  };

  const syncVolume = () => {
    if (!activeRoot) return;
    const rawVol = Math.max(0, Math.min(1, Number(store.get('volume')) || 0));
    if (rawVol > 0.01) lastNonZeroVolume = rawVol;
    const isMuted = Boolean(store.get('muted'));
    const volPct = isMuted ? 0 : Math.round(rawVol * 100);

    const numEl = activeRoot.querySelector('[data-mp-vol-num]');
    const fillEl = activeRoot.querySelector('[data-mp-vol-fill]');
    const chipEl = activeRoot.querySelector('[data-mp-vol-chip]');

    if (numEl) numEl.textContent = `${volPct}%`;
    if (fillEl) fillEl.style.transform = `scaleX(${volPct / 100})`;
    if (chipEl) {
      chipEl.classList.toggle('is-muted', isMuted || volPct === 0);
      chipEl.title = t('miniPlayer.volumeHint');
      chipEl.setAttribute('aria-label', `${t('miniPlayer.volumeHint')} (${volPct}%)`);
    }
  };

  const syncLyrics = (overrideIdx) => {
    if (!activeRoot) return;
    const curEl = activeRoot.querySelector('[data-mp-lyric-cur]');
    const nextEl = activeRoot.querySelector('[data-mp-lyric-next]');
    if (!curEl || !nextEl) return;

    const lyricsObj = store.get('lyrics');
    const lines = Array.isArray(lyricsObj?.lines) ? lyricsObj.lines : [];

    let nextCurText = '';
    let nextSubText = '';

    if (!lines.length) {
      nextCurText = t('miniPlayer.noLyrics');
      nextSubText = '';
      curEl.classList.add('is-empty');
    } else {
      curEl.classList.remove('is-empty');
      const rawIdx = typeof overrideIdx === 'number' ? overrideIdx : store.get('activeLyricIndex');
      const idx = Math.max(-1, Math.min(lines.length - 1, Number(rawIdx)));

      const currentText = idx >= 0 ? (lines[idx]?.text || '').trim() : '';
      const nextLine = lines.slice(idx + 1).find((l) => (l?.text || '').trim().length > 0);
      const fallbackWaiting = lines[0]?.text?.trim() || '♪ …';

      nextCurText = currentText || (idx < 0 ? fallbackWaiting : '♪');
      nextSubText = nextLine ? nextLine.text.trim() : '';
    }

    if (nextCurText !== lastLyricText) {
      curEl.textContent = nextCurText;
      lastLyricText = nextCurText;
      if (showLyrics) replayMorph(curEl);
    }
    if (nextSubText !== lastNextText) {
      nextEl.textContent = nextSubText;
      lastNextText = nextSubText;
      if (showLyrics && nextSubText) replayMorph(nextEl);
    }
  };

  const syncProgress = (currentTime, duration) => {
    if (!activeRoot) return;
    const useFa = store.get('settings').lang === 'fa' && store.get('settings').persianDigits;
    const ratio = duration > 0 ? Math.max(0, Math.min(1, currentTime / duration)) : 0;
    const fill = activeRoot.querySelector('[data-mp-fill]');
    const line = activeRoot.querySelector('[data-mp-line]');
    const timeEl = activeRoot.querySelector('[data-mp-time]');
    if (fill) fill.style.transform = `scaleX(${ratio})`;
    if (line) line.style.transform = `scaleX(${ratio})`;
    if (timeEl) timeEl.textContent = formatTime(currentTime, useFa);
  };

  const syncOptionalButtons = () => {
    if (!activeRoot) return;
    const opts = getOptButtons();
    activeRoot.querySelectorAll('[data-mp-opt-el]').forEach((el) => {
      const key = el.dataset.mpOptEl;
      const visible = opts[key] !== false;
      el.classList.toggle('is-opt-hidden', !visible);
    });
    const sideLeft = activeRoot.querySelector('.mp-side-left');
    if (sideLeft) {
      const anyLeftVisible = opts.collapse !== false || opts.lyrics !== false || opts.volume !== false;
      sideLeft.classList.toggle('is-empty', !anyLeftVisible);
    }
    if (opts.lyrics === false && showLyrics) {
      showLyrics = false;
      activeRoot.classList.remove('has-lyrics');
      if (floatHost) floatHost.classList.remove('has-lyrics');
    }
  };

  const syncState = () => {
    if (!activeRoot) return;
    const track = store.getCurrentTrack();
    const isPlaying = Boolean(store.get('isPlaying'));
    const isShuffle = Boolean(store.get('shuffle'));
    const repeatMode = store.get('repeat') || 'off';
    const safeCover = sanitizeImageUrl(track?.cover);

    const titleEl = activeRoot.querySelector('[data-mp-title]');
    const sepEl = activeRoot.querySelector('[data-mp-sep]');
    const artistEl = activeRoot.querySelector('[data-mp-artist]');
    const artEl = activeRoot.querySelector('[data-mp-art]');
    const ambientEl = activeRoot.querySelector('[data-mp-ambient]');
    const colBtn = activeRoot.querySelector('[data-mp-act="collapse"]');
    const lyrBtn = activeRoot.querySelector('[data-mp-act="lyrics"]');
    const shufBtn = activeRoot.querySelector('[data-mp-act="shuffle"]');
    const repBtn = activeRoot.querySelector('[data-mp-act="repeat"]');

    if (titleEl) titleEl.textContent = track ? track.title : 'ODINE';
    if (artistEl) artistEl.textContent = track?.artist || '';
    if (sepEl) sepEl.style.display = track?.artist ? '' : 'none';

    if (artEl) {
      artEl.className = `mp-art ph-${Number(track?.ph) || 1}`;
      artEl.innerHTML = safeCover ? `<img src="${escapeHtml(safeCover)}" alt="">` : '';
    }
    if (ambientEl) {
      ambientEl.style.backgroundImage = safeCover ? `url("${safeCover.replace(/["\\]/g, '')}")` : '';
      ambientEl.style.opacity = safeCover ? '0.14' : '0';
    }

    activeRoot.querySelectorAll('[data-mp-act="play"]').forEach((btn) => {
      btn.innerHTML = isPlaying ? SVG.pause : SVG.play;
    });
    if (colBtn) {
      const colLabel = t(collapsed ? 'miniPlayer.expand' : 'miniPlayer.compact');
      colBtn.innerHTML = collapsed ? SVG.expand : SVG.compact;
      colBtn.title = colLabel;
      colBtn.setAttribute('aria-label', colLabel);
    }
    if (lyrBtn) {
      const lyrLabel = t('miniPlayer.lyrics');
      lyrBtn.classList.toggle('is-active', showLyrics);
      lyrBtn.title = lyrLabel;
      lyrBtn.setAttribute('aria-label', lyrLabel);
      lyrBtn.setAttribute('aria-pressed', showLyrics ? 'true' : 'false');
    }
    if (shufBtn) {
      const shufLabel = t('miniPlayer.shuffle');
      shufBtn.classList.toggle('is-active', isShuffle);
      shufBtn.title = shufLabel;
      shufBtn.setAttribute('aria-label', shufLabel);
      shufBtn.setAttribute('aria-pressed', isShuffle ? 'true' : 'false');
    }
    if (repBtn) {
      const repLabel = t(
        repeatMode === 'one'
          ? 'miniPlayer.repeatOne'
          : repeatMode === 'all'
            ? 'miniPlayer.repeatAll'
            : 'miniPlayer.repeatOff'
      );
      repBtn.classList.toggle('is-active', repeatMode !== 'off');
      repBtn.innerHTML = repeatMode === 'one' ? SVG.repeatOne : SVG.repeat;
      repBtn.setAttribute('aria-pressed', repeatMode !== 'off' ? 'true' : 'false');
      repBtn.title = repLabel;
      repBtn.setAttribute('aria-label', repLabel);
    }

    syncOptionalButtons();
    activeRoot.classList.toggle('is-collapsed', collapsed);
    activeRoot.classList.toggle('has-lyrics', showLyrics);
    if (floatHost) {
      floatHost.classList.toggle('is-collapsed', collapsed);
      floatHost.classList.toggle('has-lyrics', showLyrics);
    }

    syncVolume();
    syncLyrics();
    syncProgress(store.get('currentTime') || 0, store.get('duration') || 0);
    requestAnimationFrame(measureMarquee);
  };

  const toggleCollapse = () => {
    if (pipWin && !pipWin.closed && pipWin.innerWidth >= 240) {
      savedWidths[collapsed ? 'compact' : 'expanded'] = Math.round(pipWin.innerWidth);
      persistWidths();
    }
    collapsed = !collapsed;
    resizePipSync({ preserveCurrentWidth: false });
    syncState();
  };

  const toggleLyrics = () => {
    showLyrics = !showLyrics;
    resizePipSync({ preserveCurrentWidth: true });
    syncState();
  };

  const toggleMute = () => {
    const currentlyMuted = Boolean(store.get('muted')) || (Number(store.get('volume')) || 0) <= 0.005;
    if (currentlyMuted) {
      const restore = Math.max(0.1, lastNonZeroVolume || 0.82);
      store.set('muted', false);
      store.set('volume', restore);
      audioEngine.setMuted(false);
      audioEngine.setVolume(restore);
    } else {
      lastNonZeroVolume = Number(store.get('volume')) || lastNonZeroVolume;
      store.set('muted', true);
      audioEngine.setMuted(true);
    }
    syncVolume();
  };

  const close = () => {
    if (pipWin && !pipWin.closed) {
      try { pipWin.close(); } catch { /* ignore */ }
    }
    pipWin = null;
    if (floatHost) {
      floatHost.classList.remove('open');
      floatHost.setAttribute('aria-hidden', 'true');
    }
    activeRoot = null;
  };

  const bindRootEvents = (rootEl) => {
    rootEl.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-mp-act]');
      if (!btn) return;
      const act = btn.dataset.mpAct;
      if (act === 'play') handlers.togglePlay();
      else if (act === 'prev') handlers.prevTrack();
      else if (act === 'next') handlers.nextTrack();
      else if (act === 'shuffle') handlers.toggleShuffle?.();
      else if (act === 'repeat') handlers.cycleRepeat?.();
      else if (act === 'collapse') toggleCollapse();
      else if (act === 'lyrics') toggleLyrics();
      else if (act === 'mute') toggleMute();
      else if (act === 'close') close();
    });

    const seekEl = rootEl.querySelector('[data-mp-seek]');
    if (seekEl) {
      seekEl.addEventListener('pointerdown', (e) => {
        const rect = seekEl.getBoundingClientRect();
        const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        const dur = store.get('duration') || 0;
        if (dur > 0) audioEngine.seek(ratio * dur);
      });
    }

    const volChip = rootEl.querySelector('[data-mp-vol-chip]');
    if (volChip) {
      volChip.addEventListener('wheel', (e) => {
        e.preventDefault();
        const curVol = Boolean(store.get('muted')) ? 0 : Math.max(0, Math.min(1, Number(store.get('volume')) || 0));
        const normalizedDelta = Math.max(-1, Math.min(1, -e.deltaY / 100));
        wheelAcc += normalizedDelta * 0.04;
        const step = Math.round(wheelAcc * 100) / 100;
        if (Math.abs(step) < 0.01) return;
        wheelAcc -= step;

        const nextVol = Math.max(0, Math.min(1, Math.round((curVol + step) * 100) / 100));
        if (nextVol > 0) lastNonZeroVolume = nextVol;
        store.set('muted', nextVol === 0);
        store.set('volume', nextVol);
        audioEngine.setMuted(nextVol === 0);
        audioEngine.setVolume(nextVol);
        syncVolume();

        volChip.classList.add('is-adjusting');
        clearTimeout(volChipTimer);
        volChipTimer = setTimeout(() => volChip.classList.remove('is-adjusting'), 300);
      }, { passive: false });
    }
  };

  const openFloatingFallback = () => {
    if (!floatHost) {
      floatHost = document.createElement('aside');
      floatHost.className = 'mp-float-host';
      floatHost.setAttribute('aria-label', t('miniPlayer.title'));
      floatHost.innerHTML = buildMarkup(collapsed, showLyrics);
      document.body.appendChild(floatHost);
      const root = floatHost.querySelector('[data-mp-root]');
      if (root) bindRootEvents(root);
    }
    activeRoot = floatHost.querySelector('[data-mp-root]');
    lastLyricText = '';
    lastNextText = '';
    floatHost.classList.add('open');
    floatHost.setAttribute('aria-hidden', 'false');
    syncState();
  };

  let openedAutomatically = false;

  const openPipWindow = async ({ auto = false } = {}) => {
    if (pipWin && !pipWin.closed) return true;
    if (!('documentPictureInPicture' in window) || typeof window.documentPictureInPicture.requestWindow !== 'function') {
      return false;
    }
    try {
      const sz = getTargetInnerSize(collapsed, showLyrics);
      const startW = Math.max(savedWidths[collapsed ? 'compact' : 'expanded'] || sz.width, getMinInnerWidth());
      pipWin = await window.documentPictureInPicture.requestWindow({
        width: startW,
        height: sz.height
      });
      openedAutomatically = auto;
      const pDoc = pipWin.document;
      pDoc.title = 'ODINE';
      pDoc.body.className = 'mp-pip-body';
      copyThemeAndStyles(pDoc);
      pDoc.body.innerHTML = buildMarkup(collapsed, showLyrics);
      activeRoot = pDoc.querySelector('[data-mp-root]');
      lastLyricText = '';
      lastNextText = '';
      if (activeRoot) bindRootEvents(activeRoot);
      syncState();
      pipWin.addEventListener('resize', () => {
        enforceMinWidth();
        requestAnimationFrame(measureMarquee);
      });
      pipWin.addEventListener('pagehide', () => {
        pipWin = null;
        activeRoot = null;
        openedAutomatically = false;
      }, { once: true });
      return true;
    } catch (err) {
      console.info('[ODINE MiniPlayer] requestWindow failed:', err?.name || err, err?.message || '');
      return false;
    }
  };

  const open = async () => {
    if ((pipWin && !pipWin.closed) || floatHost?.classList.contains('open')) {
      close();
      return;
    }

    const ok = await openPipWindow({ auto: false });
    if (!ok) {
      openFloatingFallback();
    }
  };

  const shouldAutoOpen = () => (
    store.get('settings')?.miniPlayerAutoOpen !== false &&
    Boolean(store.get('isPlaying')) &&
    !(pipWin && !pipWin.closed)
  );

  const handleAutoEnterPip = async () => {
    console.info('[ODINE MiniPlayer] enterpictureinpicture fired', {
      enabled: store.get('settings')?.miniPlayerAutoOpen !== false,
      isPlaying: Boolean(store.get('isPlaying')),
      pipOpen: Boolean(pipWin && !pipWin.closed)
    });
    if (!shouldAutoOpen()) return;
    await openPipWindow({ auto: true });
  };

  // Dynamically register/unregister enterpictureinpicture so Chromium knows the tab is eligible
  const syncAutoPipHandler = () => {
    if (!('mediaSession' in navigator) || typeof navigator.mediaSession.setActionHandler !== 'function') {
      console.info('[ODINE MiniPlayer] mediaSession.setActionHandler not available');
      return;
    }
    try {
      const enabled = store.get('settings')?.miniPlayerAutoOpen !== false;
      navigator.mediaSession.setActionHandler('enterpictureinpicture', enabled ? handleAutoEnterPip : null);
      console.info('[ODINE MiniPlayer] enterpictureinpicture handler synced:', { enabled, isPlaying: Boolean(store.get('isPlaying')) });
    } catch (err) {
      console.info('[ODINE MiniPlayer] enterpictureinpicture unsupported:', err?.name || err);
    }
  };
  syncAutoPipHandler();

  // Auto-close auto-opened PiP when returning to ODINE
  document.addEventListener('visibilitychange', () => {
    console.info('[ODINE MiniPlayer] visibilitychange', {
      hidden: document.hidden,
      enabled: store.get('settings')?.miniPlayerAutoOpen !== false,
      isPlaying: Boolean(store.get('isPlaying')),
      pipOpen: Boolean(pipWin && !pipWin.closed)
    });
    if (!document.hidden) {
      if (openedAutomatically && pipWin && !pipWin.closed) {
        openedAutomatically = false;
        close();
      }
      return;
    }
    // Attempt silent open only as a fallback; Chromium normally triggers enterpictureinpicture above
    if (shouldAutoOpen()) {
      openPipWindow({ auto: true }).then((ok) => {
        if (!ok) console.info('[ODINE MiniPlayer] visibilitychange auto-open blocked by browser policy');
      });
    }
  });

  document.querySelectorAll('[data-action="open-mini-player"]').forEach((btn) => {
    btn.addEventListener('click', open);
  });

  // Live reactive sync via EventBus
  bus.on('state:currentTrackId', syncState);
  bus.on('state:isPlaying', () => {
    syncAutoPipHandler();
    syncState();
  });
  bus.on('state:shuffle', syncState);
  bus.on('state:repeat', syncState);
  bus.on('state:volume', syncVolume);
  bus.on('state:muted', syncVolume);
  bus.on('state:lyrics', () => syncLyrics());
  bus.on('lyrics:linechange', ({ index }) => syncLyrics(index));
  bus.on('i18n:changed', () => {
    lastLyricText = '';
    syncState();
  });
  bus.on('settings:changed', () => {
    syncAutoPipHandler();
    const doc = getActiveDoc();
    if (doc !== document) {
      doc.documentElement.lang = document.documentElement.lang;
      doc.documentElement.dir = document.documentElement.dir;
      if (document.documentElement.dataset.theme) doc.documentElement.dataset.theme = document.documentElement.dataset.theme;
      if (document.documentElement.dataset.accent) doc.documentElement.dataset.accent = document.documentElement.dataset.accent;
    }
    syncState();
  });
  bus.on('audio:timeupdate', ({ currentTime, duration }) => {
    syncProgress(currentTime, duration);
  });

  return { open, close, isOpen: () => Boolean((pipWin && !pipWin.closed) || floatHost?.classList.contains('open')) };
}
