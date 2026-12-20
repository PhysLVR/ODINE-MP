import { store } from '../core/store.js';
import { bus } from '../core/eventBus.js';
import { t, num } from '../i18n/index.js';
import { escapeHtml, formatTime } from '../core/utils.js';
import { icon, renderArt } from './icons.js';
import { audioEngine } from '../audio/engine.js';
import { computeMusicalGaps, isBlankLyricLine } from '../lyrics/controller.js';
import { detectQuranRecitation, normArabic } from '../lyrics/quran.js';
import { buildPublicSearchLinks, fetchRelatedPublicTracks } from '../core/relatedTracks.js';
import { multiSelect } from './multiSelect.js';

/**
 * ODINE — Right Panel Controller (Synced Lyrics + Queue with Drag Reorder)
 */

function getSourceLabel(source) {
  switch (source) {
    case 'embedded-sylt': return t('panel.srcEmbeddedSylt');
    case 'embedded-uslt': return t('panel.srcEmbeddedUslt');
    case 'embedded-flac': return t('panel.srcEmbeddedFlac');
    case 'sidecar-lrc': return t('panel.srcSidecarLrc');
    case 'lrclib': return t('panel.srcLrclib');
    case 'karalyr': return t('panel.srcKaralyr');
    case 'quran': return t('panel.srcQuran');
    case 'quran-plain': return t('panel.srcQuranPlain');
    case 'netease': return 'NetEase';
    case 'custom': return t('panel.srcCustom');
    case 'demo': return t('panel.srcDemo');
    default: return t('panel.srcNone');
  }
}

export function renderLyricsInto(container) {
  if (!container) return;
  const lyrics = store.get('lyrics');
  const activeIdx = store.get('activeLyricIndex');

  if (!lyrics || !lyrics.lines.length) {
    if (container.id === 'np-lyrics') {
      const slot = document.getElementById('np-ayah-dock-slot');
      if (slot) { slot.innerHTML = ''; slot.hidden = true; }
    }
    const curTrack = store.getCurrentTrack();
    const isInst = Boolean(curTrack?.isInstrumental);
    const searchLinks = curTrack ? buildPublicSearchLinks(curTrack) : [];
    const relatedHtml = curTrack
      ? `
        <div class="lyr-related-wrap">
          ${searchLinks.length ? `
            <div class="lyr-related-chips">
              ${searchLinks.map((lnk) => `<a class="lyr-related-chip" href="${escapeHtml(lnk.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(lnk.label)} ↗</a>`).join('')}
            </div>
          ` : ''}
          <button class="btn" type="button" data-action="find-related">${escapeHtml(t('panel.findRelated'))}</button>
          <div class="lyr-related-list" data-related-list></div>
        </div>
      `
      : '';
    if (isInst) {
      container.innerHTML = `
        <div class="lyr-state-card is-instrumental">
          <div class="lyr-state-icon">${icon('i-music')}</div>
          <p class="lyr-state-title">${escapeHtml(t('panel.instrumentalTitle'))}</p>
          <p class="lyr-state-desc">${escapeHtml(t('panel.instrumentalDesc'))}</p>
          <div class="lyr-state-actions">
            <button class="btn" type="button" data-action="fetch-lrclib">${escapeHtml(t('panel.fetchLrclib'))}</button>
            <button class="btn" type="button" data-action="open-lyrics-studio">${escapeHtml(t('panel.openStudio'))}</button>
          </div>
          ${relatedHtml}
        </div>
      `;
    } else {
      const isQuran = Boolean(curTrack && detectQuranRecitation(curTrack));
      const fetchLabel = isQuran ? t('panel.fetchQuran') : t('panel.fetchLrclib');
      container.innerHTML = `
        <div class="lyr-state-card">
          <div class="lyr-state-icon">${icon('i-lyrics')}</div>
          <p class="lyr-state-title">${escapeHtml(t('panel.noLyricsTitle'))}</p>
          <p class="lyr-state-desc">${escapeHtml(t('panel.noLyricsDesc'))}</p>
          <div class="lyr-state-actions">
            <button class="btn btn-primary" type="button" data-action="fetch-lrclib">${escapeHtml(fetchLabel)}</button>
            <button class="btn" type="button" data-action="open-lyrics-studio">${escapeHtml(t('panel.openStudio'))}</button>
            <button class="btn" type="button" data-action="import-lrc">${escapeHtml(t('panel.importLrc'))}</button>
          </div>
          ${relatedHtml}
        </div>
      `;
    }
    return;
  }

  const interludeMarkup = (gap) =>
    `<div class="lyric-interlude" data-gap-id="${gap.id}" data-after-idx="${gap.anchorLineIdx}" aria-hidden="true"><div class="lyric-interlude-inner"><span class="il-dot"></span><span class="il-dot"></span><span class="il-dot"></span></div></div>`;

  const gaps = lyrics.format !== 'plain'
    ? computeMusicalGaps(lyrics.lines, store.get('duration') || 0)
    : [];
  const gapByAnchor = new Map();
  gaps.forEach((g) => {
    gapByAnchor.set(g.anchorLineIdx, g);
  });

  const chunks = [];
  if (gapByAnchor.has(-1)) {
    chunks.push(interludeMarkup(gapByAnchor.get(-1)));
  }

  const showTrans = Boolean(store.get('showTranslation'));
  const transLines = showTrans ? (store.get('lyricsTranslation') || null) : null;

  const activeTime =
    activeIdx >= 0 && lyrics.lines[activeIdx]?.time !== null && lyrics.lines[activeIdx]?.time !== undefined
      ? Number(lyrics.lines[activeIdx].time)
      : null;

  lyrics.lines.forEach((line, i) => {
    // Collapse empty timestamped lines completely — they are represented by a single musical gap
    if (isBlankLyricLine(line)) {
      if (gapByAnchor.has(i)) chunks.push(interludeMarkup(gapByAnchor.get(i)));
      return;
    }

    const lineTime = line.time !== null && line.time !== undefined ? Number(line.time) : null;
    const isActive = activeTime !== null && lineTime !== null
      ? Math.abs(lineTime - activeTime) < 0.02
      : i === activeIdx;
    const isPast = !isActive && (
      activeTime !== null && lineTime !== null
        ? lineTime < activeTime - 0.02
        : i < activeIdx
    );
    const isSurahSep = /^──\s*.+\s*──$/.test(String(line.text || '').trim());
    const cls = `${isActive ? 'active' : isPast ? 'past' : ''}${isSurahSep ? ' lyric-surah-sep' : ''}`.trim();
    const timeAttr = line.time !== null ? `data-time="${line.time}"` : '';
    const sepAttr = isSurahSep ? 'data-surah-sep="1"' : '';
    const content = line.words
      ? line.words.map((w, wi) => `<span class="l-word" data-w-idx="${wi}">${escapeHtml(w.text)}</span>`).join('')
      : escapeHtml(line.text);
    const transText = transLines && transLines[i] ? `<div class="lyric-trans">${escapeHtml(transLines[i])}</div>` : '';
    chunks.push(`<div class="lyric-line ${cls}" data-l-idx="${i}" ${timeAttr} ${sepAttr}>${content}${transText}</div>`);

    if (gapByAnchor.has(i)) {
      chunks.push(interludeMarkup(gapByAnchor.get(i)));
    }
  });

  const curTrack = store.getCurrentTrack();
  const isQuranLyrics = Boolean(
    lyrics.source === 'quran' ||
    lyrics.source === 'quran-plain' ||
    (curTrack && detectQuranRecitation(curTrack))
  );

  // Extract surah jump chips from section divider lines ("── سورة ... ──")
  const surahChips = [];
  if (isQuranLyrics) {
    lyrics.lines.forEach((ln, idx) => {
      const m = String(ln.text || '').trim().match(/^──\s*(.+?)\s*──$/);
      if (m) surahChips.push({ name: m[1].trim(), idx });
    });
  }

  const ayahDock = isQuranLyrics
    ? `
      <div class="lyr-ayah-dock" data-ayah-search-bar>
        ${surahChips.length > 1 ? `
          <div class="lyr-surah-chips">
            ${surahChips.map((s) => `<button class="lyr-surah-chip" type="button" data-jump-line="${s.idx}">${escapeHtml(s.name)}</button>`).join('')}
          </div>
        ` : ''}
        <div class="lyr-ayah-search">
          <svg class="lyr-ayah-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
          <input class="lyr-ayah-input" type="search" dir="auto" data-ayah-search placeholder="${escapeHtml(t('panel.ayahSearchPlaceholder'))}" autocomplete="off" spellcheck="false" />
          <button class="lyr-ayah-clear" type="button" data-ayah-clear aria-label="Clear" hidden>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>
          </button>
          <span class="lyr-ayah-count" data-ayah-count></span>
          <button class="lyr-ayah-nav" type="button" data-ayah-prev aria-label="Previous" disabled>↑</button>
          <button class="lyr-ayah-nav" type="button" data-ayah-next aria-label="Next" disabled>↓</button>
        </div>
      </div>
    `
    : '';

  container.dataset.stepScroll = isQuranLyrics || lyrics.format === 'plain' ? '1' : '0';

  // For Now Playing, mount the ayah dock directly above the bottom control bar (.np-footer slot)
  if (container.id === 'np-lyrics') {
    container.innerHTML = chunks.join('');
    const slot = document.getElementById('np-ayah-dock-slot');
    if (slot) {
      if (ayahDock) {
        slot.innerHTML = ayahDock;
        slot.hidden = false;
      } else {
        slot.innerHTML = '';
        slot.hidden = true;
      }
    }
    return;
  }

  container.innerHTML = chunks.join('') + ayahDock;
}

/* Butter-smooth frame-rate-independent exponential-lerp lyric scroller */
const scrollStates = new WeakMap();

function getScrollState(container) {
  let state = scrollStates.get(container);
  if (!state) {
    state = {
      raf: 0,
      lastTs: 0,
      targetY: 0,
      currentY: container.scrollTop,
      userPausedUntil: 0,
      lastStepTs: 0,
      wired: false
    };
    scrollStates.set(container, state);
  }
  if (!state.wired) {
    state.wired = true;
    const pauseAuto = () => {
      state.userPausedUntil = performance.now() + 2200;
      if (state.raf) {
        cancelAnimationFrame(state.raf);
        state.raf = 0;
      }
      state.currentY = container.scrollTop;
    };
    const onWheel = (e) => {
      if (e.target.closest('.lyr-related-list')) return;
      if (container.dataset.stepScroll === '1' && !e.target.closest('[data-ayah-search-bar]')) {
        const lines = [...container.querySelectorAll('.lyric-line')];
        if (lines.length > 1 && Math.abs(e.deltaY) >= 4) {
          e.preventDefault();
          const now = performance.now();
          if (now - state.lastStepTs < 190) return;
          state.lastStepTs = now;
          const dir = e.deltaY > 0 ? 1 : -1;
          let curPos = lines.findIndex((el) => el.classList.contains('active'));
          if (curPos === -1) curPos = dir > 0 ? -1 : lines.length;
          const nextPos = Math.max(0, Math.min(lines.length - 1, curPos + dir));
          const targetEl = lines[nextPos];
          if (targetEl) {
            state.userPausedUntil = 0;
            lines.forEach((el, idx) => {
              el.classList.toggle('active', idx === nextPos);
              el.classList.toggle('past', idx < nextPos);
            });
            const desiredY = targetEl.offsetTop - container.clientHeight / 2 + targetEl.offsetHeight / 2;
            smoothScrollTo(container, desiredY, false);
          }
          return;
        }
      }
      pauseAuto();
    };
    container.addEventListener('wheel', onWheel, { passive: false });
    container.addEventListener('touchstart', pauseAuto, { passive: true });
    container.addEventListener('pointerdown', pauseAuto, { passive: true });
  }
  return state;
}

function smoothScrollTo(container, targetY, instant = false) {
  const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
  const clampedTarget = Math.max(0, Math.min(maxScroll, targetY));
  const state = getScrollState(container);

  if (instant || document.documentElement.dataset.motion === 'reduced') {
    if (state.raf) {
      cancelAnimationFrame(state.raf);
      state.raf = 0;
    }
    state.targetY = clampedTarget;
    state.currentY = clampedTarget;
    container.scrollTop = clampedTarget;
    return;
  }

  state.targetY = clampedTarget;
  if (!state.raf) {
    state.currentY = container.scrollTop;
    state.lastTs = performance.now();
    const tick = (now) => {
      if (now < state.userPausedUntil) {
        state.raf = 0;
        return;
      }
      const dt = Math.min(0.05, Math.max(0.001, (now - state.lastTs) / 1000));
      state.lastTs = now;
      const diff = state.targetY - state.currentY;
      if (Math.abs(diff) < 0.4) {
        state.currentY = state.targetY;
        container.scrollTop = state.targetY;
        state.raf = 0;
        return;
      }
      const factor = 1 - Math.exp(-8.5 * dt);
      state.currentY += diff * factor;
      container.scrollTop = state.currentY;
      state.raf = requestAnimationFrame(tick);
    };
    state.raf = requestAnimationFrame(tick);
  }
}

function resetLyricsScroll(container) {
  if (!container) return;
  const state = getScrollState(container);
  if (state.raf) {
    cancelAnimationFrame(state.raf);
    state.raf = 0;
  }
  state.targetY = 0;
  state.currentY = 0;
  state.userPausedUntil = 0;
  container.scrollTop = 0;
}

export function updateActiveLyricHighlight(container, activeIdx, instant = false) {
  if (!container) return;
  const lines = container.querySelectorAll('.lyric-line');

  // Resolve the active timestamp so consecutive lines with identical timestamps
  // (e.g. bilingual original + translation) stay active and scroll as one unit.
  let activeTime = null;
  if (activeIdx >= 0) {
    const anchor = container.querySelector(`.lyric-line[data-l-idx="${activeIdx}"]`);
    if (anchor && anchor.dataset.time !== undefined && anchor.dataset.time !== '') {
      const parsed = Number(anchor.dataset.time);
      if (Number.isFinite(parsed)) activeTime = parsed;
    }
  }

  let target = null;
  lines.forEach((el) => {
    const idx = Number(el.dataset.lIdx);
    const rawTime = el.dataset.time;
    const lineTime = rawTime !== undefined && rawTime !== '' ? Number(rawTime) : null;

    const isActive = activeIdx >= 0 && (
      activeTime !== null && Number.isFinite(lineTime)
        ? Math.abs(lineTime - activeTime) < 0.02
        : idx === activeIdx
    );
    const isPast = !isActive && activeIdx >= 0 && (
      activeTime !== null && Number.isFinite(lineTime)
        ? lineTime < activeTime - 0.02
        : idx < activeIdx
    );

    el.classList.toggle('past', isPast);
    el.classList.toggle('active', isActive);
    if (isActive && !target) target = el;
  });

  if (store.get('settings').autoScrollLyrics && activeIdx >= 0 && target) {
    const state = getScrollState(container);
    if (!instant && performance.now() < state.userPausedUntil) return;
    const desiredY = target.offsetTop - container.clientHeight / 2 + target.offsetHeight / 2;
    smoothScrollTo(container, desiredY, instant);
  }
}

export function renderQueue() {
  const hosts = [
    document.getElementById('queue-list'),
    document.getElementById('np-queue-list')
  ].filter(Boolean);
  const foots = [
    document.getElementById('queue-foot-info'),
    document.getElementById('np-queue-foot-info')
  ].filter(Boolean);
  if (!hosts.length) return;

  const queue = store.get('queue');
  const tracks = store.get('tracks');
  const currentId = store.get('currentTrackId');
  const useFa = store.get('settings').lang === 'fa' && store.get('settings').persianDigits;

  // O(1) lookup map instead of O(N^2) queue.map(id => tracks.find(...))
  const trackMap = new Map();
  for (let i = 0; i < tracks.length; i++) {
    trackMap.set(tracks[i].id, tracks[i]);
  }
  const items = [];
  for (let i = 0; i < queue.length; i++) {
    const tr = trackMap.get(queue[i]);
    if (tr) items.push(tr);
  }
  if (!items.length) {
    const emptyHtml = `<div class="lyric-empty"><p>${escapeHtml(t('panel.queueEmpty'))}</p></div>`;
    hosts.forEach((h) => { h.innerHTML = emptyHtml; });
    foots.forEach((f) => { f.textContent = num(0); });
    return;
  }

  let totalSec = 0;
  for (let i = 0; i < items.length; i++) totalSec += items[i].duration || 0;

  // Smart windowed render for smooth 60fps panel opening on large libraries
  const MAX_VISIBLE = 60;
  const curIdx = items.findIndex((tr) => tr.id === currentId);
  const startIdx = curIdx > 15 ? Math.min(curIdx - 10, Math.max(0, items.length - MAX_VISIBLE)) : 0;
  const sliceEnd = Math.min(items.length, startIdx + MAX_VISIBLE);
  const visible = items.slice(startIdx, sliceEnd);

  const html = visible.map((tr, relIdx) => {
    const idx = startIdx + relIdx;
    const isCur = tr.id === currentId;
    return `
      <div class="q-row ${isCur ? 'q-current' : ''}" role="listitem" draggable="true" data-q-idx="${idx}" data-track-id="${escapeHtml(tr.id)}">
        ${renderArt(tr, 'q-art')}
        <div class="q-meta">
          <p class="q-line">
            ${isCur ? icon('i-eq', 'i-14 q-eq') : ''}
            <span class="q-title ell">${escapeHtml(tr.title)}</span>
          </p>
          <p class="q-artist ell">${escapeHtml(tr.artist)}</p>
        </div>
        <button class="icon-btn q-grip" type="button" aria-label="Reorder">
          ${icon('i-grip', 'i-16')}
        </button>
      </div>
    `;
  }).join('') + (items.length > MAX_VISIBLE ? `<div class="q-more-note">${escapeHtml(t('views.trackCount', { count: items.length }))} · ${sliceEnd - startIdx} shown</div>` : '');

  hosts.forEach((h) => { h.innerHTML = html; });
  const footText = `${t('views.trackCount', { count: items.length })} · ${formatTime(totalSec, useFa)}`;
  foots.forEach((f) => { f.textContent = footText; });
  multiSelect.refreshDomSelection();
}

export function patchQueueCurrent(currentId) {
  const hosts = [
    document.getElementById('queue-list'),
    document.getElementById('np-queue-list')
  ].filter(Boolean);
  if (!hosts.length) return;
  hosts.forEach((host) => {
    const prev = host.querySelector('.q-row.q-current');
    if (prev && prev.dataset.trackId !== currentId) {
      prev.classList.remove('q-current');
      prev.querySelector('.q-eq')?.remove();
    }
    if (!currentId) return;
    const next = host.querySelector(`.q-row[data-track-id="${CSS.escape(currentId)}"]`);
    if (next && !next.classList.contains('q-current')) {
      next.classList.add('q-current');
      const line = next.querySelector('.q-line');
      if (line && !line.querySelector('.q-eq')) {
        line.insertAdjacentHTML('afterbegin', icon('i-eq', 'i-14 q-eq'));
      }
    }
  });
}

export function initRightPanel(handlers) {
  const ws = document.querySelector('.workspace');
  const panelBtns = document.querySelectorAll('[data-action="toggle-panel"]');
  const lyricsScroll = document.getElementById('panel-lyrics-scroll');
  const npLyrics = document.getElementById('np-lyrics');
  const panelSrc = document.getElementById('panel-lyrics-src');
  const npSrc = document.getElementById('np-lyrics-src');

  const syncPanelButtons = () => {
    const open = ws.classList.contains('panel-open');
    panelBtns.forEach((b) => {
      const panel = document.querySelector(`.panel-content[data-panel="${b.dataset.panel}"]`);
      const on = open && panel && panel.classList.contains('active');
      b.setAttribute('aria-pressed', String(on));
      b.classList.toggle('on', on);
    });
  };

  const togglePanel = (name) => {
    // On mobile, lyrics & queue live directly inside Now Playing (no sidebar drawers)
    if (window.matchMedia('(max-width: 820px)').matches) {
      ws.classList.remove('panel-open');
      store.set('panel', null);
      syncPanelButtons();
      bus.emit('nowplaying:open-tab', name === 'queue' ? 'queue' : 'lyrics');
      return;
    }
    const target = document.querySelector(`.panel-content[data-panel="${name}"]`);
    const opening = !(ws.classList.contains('panel-open') && target.classList.contains('active'));
    ws.classList.toggle('panel-open', opening);
    // Only swap active content when opening so closing animates smoothly with content visible
    if (opening) {
      document.querySelectorAll('.panel-content').forEach((p) => {
        p.classList.toggle('active', p.dataset.panel === name);
      });
    }
    store.set('panel', opening ? name : null);
    syncPanelButtons();
    if (opening && name === 'lyrics') updateActiveLyricHighlight(lyricsScroll, store.get('activeLyricIndex'));
  };

  panelBtns.forEach((btn) => {
    btn.addEventListener('click', () => togglePanel(btn.dataset.panel));
  });

  document.querySelectorAll('[data-action="close-panel"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      ws.classList.remove('panel-open');
      store.set('panel', null);
      syncPanelButtons();
    });
  });

  // Click lyric line to seek / empty state actions
  [lyricsScroll, npLyrics].forEach((container) => {
    if (!container) return;
    container.addEventListener('click', (e) => {
      const lrclibBtn = e.target.closest('[data-action="fetch-lrclib"]');
      if (lrclibBtn) { handlers.fetchFromLrclib(store.get('currentTrackId')); return; }

      const studioBtn = e.target.closest('[data-action="open-lyrics-studio"]');
      if (studioBtn) { handlers.openLyricsStudio(store.get('currentTrackId')); return; }

      const lrcBtn = e.target.closest('[data-action="import-lrc"]');
      if (lrcBtn) { handlers.openLrcPicker(); return; }

      const relatedBtn = e.target.closest('[data-action="find-related"]');
      if (relatedBtn) {
        const curTrack = store.getCurrentTrack();
        const wrap = relatedBtn.closest('.lyr-related-wrap');
        const listEl = wrap?.querySelector('[data-related-list]');
        if (!curTrack || !listEl || relatedBtn.disabled) return;
        relatedBtn.disabled = true;
        const origLabel = relatedBtn.textContent;
        relatedBtn.textContent = t('panel.loadingRelated');
        fetchRelatedPublicTracks({ title: curTrack.title, artist: curTrack.artist, limit: 6 })
          .then((items) => {
            if (!items.length) {
              listEl.innerHTML = `<p class="lyr-related-empty">${escapeHtml(t('panel.relatedEmpty'))}</p>`;
              return;
            }
            listEl.innerHTML = items.map((item) => `
              <a class="lyr-related-row" href="${escapeHtml(item.url)}" target="_blank" rel="noopener noreferrer">
                ${item.artwork ? `<img class="lyr-related-art" src="${escapeHtml(item.artwork)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.onerror=null;this.style.visibility='hidden';" />` : `<span class="lyr-related-art"></span>`}
                <span class="lyr-related-meta">
                  <span class="lyr-related-title">${escapeHtml(item.title)}</span>
                  <span class="lyr-related-sub">${escapeHtml(item.artist || item.album || '')}</span>
                </span>
                <span class="lyr-related-badge">${escapeHtml(item.source)}</span>
              </a>
            `).join('');
          })
          .catch(() => {
            listEl.innerHTML = `<p class="lyr-related-empty">${escapeHtml(t('panel.relatedEmpty'))}</p>`;
          })
          .finally(() => {
            relatedBtn.disabled = false;
            relatedBtn.textContent = origLabel;
          });
        return;
      }

      const line = e.target.closest('.lyric-line[data-time]');
      if (line) {
        audioEngine.seek(Number(line.dataset.time));
        return;
      }
      // Allow clicking any plain/recitation ayah line to highlight & smoothly center it
      const plainLine = e.target.closest('.lyric-line');
      if (plainLine && container.dataset.stepScroll === '1') {
        const lines = [...container.querySelectorAll('.lyric-line')];
        const nextPos = lines.indexOf(plainLine);
        if (nextPos >= 0) {
          const st = getScrollState(container);
          st.userPausedUntil = 0;
          lines.forEach((el, idx) => {
            el.classList.toggle('active', idx === nextPos);
            el.classList.toggle('past', idx < nextPos);
          });
          const desiredY = plainLine.offsetTop - container.clientHeight / 2 + plainLine.offsetHeight / 2;
          smoothScrollTo(container, desiredY, false);
        }
      }
    });

    const getDockHost = () => (container.id === 'np-lyrics' ? document.getElementById('np-ayah-dock-slot') : container);

    // Persian/Arabic-aware in-recitation ayah search + jump
    const ayahMatchesMap = new WeakMap();
    const jumpToAyahMatch = (targetIdx) => {
      const stateObj = ayahMatchesMap.get(container);
      if (!stateObj || !stateObj.matches.length) return;
      const wrapped = ((targetIdx % stateObj.matches.length) + stateObj.matches.length) % stateObj.matches.length;
      stateObj.cursor = wrapped;
      const targetEl = stateObj.matches[wrapped];
      const allLines = [...container.querySelectorAll('.lyric-line')];
      const linePos = allLines.indexOf(targetEl);
      if (linePos >= 0) {
        const st = getScrollState(container);
        st.userPausedUntil = 0;
        allLines.forEach((el, idx) => {
          el.classList.toggle('active', idx === linePos);
          el.classList.toggle('past', idx < linePos);
        });
        const desiredY = targetEl.offsetTop - container.clientHeight / 2 + targetEl.offsetHeight / 2;
        smoothScrollTo(container, desiredY, false);
      }
      const dockHost = getDockHost();
      const countEl = dockHost?.querySelector('[data-ayah-count]');
      if (countEl) countEl.textContent = `${wrapped + 1}/${stateObj.matches.length}`;
    };

    const runAyahSearch = (rawQuery) => {
      const q = normArabic(rawQuery || '');
      const allLines = [...container.querySelectorAll('.lyric-line')];
      const dockHost = getDockHost();
      const countEl = dockHost?.querySelector('[data-ayah-count]');
      const prevBtn = dockHost?.querySelector('[data-ayah-prev]');
      const nextBtn = dockHost?.querySelector('[data-ayah-next]');
      const clearBtn = dockHost?.querySelector('[data-ayah-clear]');
      if (clearBtn) clearBtn.hidden = !String(rawQuery || '').length;
      allLines.forEach((el) => el.classList.remove('ayah-match'));

      if (!q) {
        ayahMatchesMap.set(container, { matches: [], cursor: -1 });
        if (countEl) countEl.textContent = '';
        if (prevBtn) prevBtn.disabled = true;
        if (nextBtn) nextBtn.disabled = true;
        return;
      }

      const matches = allLines.filter((el) => normArabic(el.textContent || '').includes(q));
      matches.forEach((el) => el.classList.add('ayah-match'));
      ayahMatchesMap.set(container, { matches, cursor: 0 });
      if (prevBtn) prevBtn.disabled = matches.length <= 1;
      if (nextBtn) nextBtn.disabled = matches.length <= 1;
      if (!matches.length) {
        if (countEl) countEl.textContent = t('panel.ayahNoMatch');
        return;
      }
      jumpToAyahMatch(0);
    };

    const bindDockEvents = (host) => {
      if (!host) return;
      host.addEventListener('input', (e) => {
        const input = e.target.closest('[data-ayah-search]');
        if (input) runAyahSearch(input.value);
      });
      host.addEventListener('keydown', (e) => {
        const input = e.target.closest('[data-ayah-search]');
        if (!input) return;
        if (e.key === 'Enter') {
          e.preventDefault();
          const st = ayahMatchesMap.get(container);
          if (st && st.matches.length) jumpToAyahMatch(st.cursor + (e.shiftKey ? -1 : 1));
        }
      });
      host.addEventListener('click', (e) => {
        if (e.target.closest('[data-ayah-clear]')) {
          const input = host.querySelector('[data-ayah-search]');
          if (input) {
            input.value = '';
            runAyahSearch('');
            input.focus();
          }
          return;
        }
        const jumpChip = e.target.closest('[data-jump-line]');
        if (jumpChip) {
          const lineIdx = Number(jumpChip.dataset.jumpLine);
          const targetEl = container.querySelector(`.lyric-line[data-l-idx="${lineIdx}"]`);
          if (targetEl) {
            const allLines = [...container.querySelectorAll('.lyric-line')];
            const pos = allLines.indexOf(targetEl);
            const st = getScrollState(container);
            st.userPausedUntil = 0;
            if (pos >= 0) {
              allLines.forEach((el, idx) => {
                el.classList.toggle('active', idx === pos);
                el.classList.toggle('past', idx < pos);
              });
            }
            const desiredY = targetEl.offsetTop - Math.min(80, container.clientHeight * 0.22);
            smoothScrollTo(container, desiredY, false);
          }
          return;
        }
        if (e.target.closest('[data-ayah-prev]')) {
          const st = ayahMatchesMap.get(container);
          if (st && st.matches.length) jumpToAyahMatch(st.cursor - 1);
        } else if (e.target.closest('[data-ayah-next]')) {
          const st = ayahMatchesMap.get(container);
          if (st && st.matches.length) jumpToAyahMatch(st.cursor + 1);
        }
      });
    };

    bindDockEvents(container);
    if (container.id === 'np-lyrics') {
      bindDockEvents(document.getElementById('np-ayah-dock-slot'));
    }
  });

  // Queue interactions (click to play + smooth FLIP animated drag reorder) — shared by desktop sidebar & mobile Now Playing
  const bindQueueHost = (queueHost) => {
    if (!queueHost) return;
    let dragIdx = -1;
    let dropBefore = true;
    let lastOverRow = null;

    const clearIndicators = () => {
      queueHost.querySelectorAll('.q-drop-before, .q-drop-after').forEach((el) => {
        el.classList.remove('q-drop-before', 'q-drop-after');
      });
      lastOverRow = null;
    };

    queueHost.addEventListener('click', (e) => {
      const row = e.target.closest('.q-row[data-track-id]');
      if (row && !e.target.closest('.q-grip')) {
        handlers.playTrack(row.dataset.trackId);
      }
    });
    queueHost.addEventListener('dragstart', (e) => {
      const row = e.target.closest('.q-row');
      if (!row) return;
      dragIdx = Number(row.dataset.qIdx);
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', String(dragIdx));
      }
      requestAnimationFrame(() => row.classList.add('dragging'));
    });
    queueHost.addEventListener('dragend', () => {
      queueHost.querySelectorAll('.q-row.dragging').forEach((el) => el.classList.remove('dragging'));
      clearIndicators();
      dragIdx = -1;
    });
    queueHost.addEventListener('dragover', (e) => {
      e.preventDefault();
      if (dragIdx === -1) return;
      const row = e.target.closest('.q-row');
      if (!row) return;
      const rect = row.getBoundingClientRect();
      const before = e.clientY < rect.top + rect.height * 0.5;
      if (lastOverRow === row && dropBefore === before) return;
      clearIndicators();
      lastOverRow = row;
      dropBefore = before;
      if (Number(row.dataset.qIdx) !== dragIdx) {
        row.classList.add(before ? 'q-drop-before' : 'q-drop-after');
      }
    });
    queueHost.addEventListener('dragleave', (e) => {
      if (!queueHost.contains(e.relatedTarget)) clearIndicators();
    });
    queueHost.addEventListener('drop', (e) => {
      e.preventDefault();
      const row = e.target.closest('.q-row');
      clearIndicators();
      if (!row || dragIdx === -1) return;
      let targetIdx = Number(row.dataset.qIdx);
      if (!dropBefore) targetIdx += 1;
      if (dragIdx < targetIdx) targetIdx -= 1;
      if (dragIdx === targetIdx) return;

      // Capture FLIP starting positions
      const firstRects = new Map();
      queueHost.querySelectorAll('.q-row[data-track-id]').forEach((el) => {
        firstRects.set(el.dataset.trackId, el.getBoundingClientRect().top);
      });

      const q = [...store.get('queue')];
      if (dragIdx < 0 || dragIdx >= q.length) return;
      const clampedTarget = Math.max(0, Math.min(q.length - 1, targetIdx));
      const [moved] = q.splice(dragIdx, 1);
      q.splice(clampedTarget, 0, moved);
      store.set('queue', q);

      // Animate rows smoothly into their new positions
      if (document.documentElement.dataset.motion !== 'reduced') {
        requestAnimationFrame(() => {
          queueHost.querySelectorAll('.q-row[data-track-id]').forEach((el) => {
            const oldTop = firstRects.get(el.dataset.trackId);
            if (oldTop === undefined) return;
            const dy = oldTop - el.getBoundingClientRect().top;
            if (Math.abs(dy) < 0.5) return;
            el.style.transition = 'none';
            el.style.transform = `translate3d(0, ${dy}px, 0)`;
            requestAnimationFrame(() => {
              el.style.transition = 'transform 240ms cubic-bezier(0.22, 1, 0.36, 1)';
              el.style.transform = 'translate3d(0, 0, 0)';
              setTimeout(() => {
                el.style.transition = '';
                el.style.transform = '';
              }, 260);
            });
          });
        });
      }
      dragIdx = -1;
    });
  };
  bindQueueHost(document.getElementById('queue-list'));
  bindQueueHost(document.getElementById('np-queue-list'));

  [document.getElementById('btn-clear-queue'), document.getElementById('np-btn-clear-queue')].forEach((clearBtn) => {
    if (!clearBtn) return;
    clearBtn.addEventListener('click', () => {
      const cur = store.get('currentTrackId');
      store.set('queue', cur ? [cur] : []);
    });
  });

  const refreshLyrics = () => {
    const lyr = store.get('lyrics');
    const activeIdx = store.get('activeLyricIndex');
    const srcText = getSourceLabel(lyr?.source);
    if (panelSrc) panelSrc.textContent = srcText;
    if (npSrc) npSrc.textContent = `${t('panel.sourceLabel')}: ${srcText}`;
    renderLyricsInto(lyricsScroll);
    renderLyricsInto(npLyrics);
    if (activeIdx < 0) {
      resetLyricsScroll(lyricsScroll);
      resetLyricsScroll(npLyrics);
    } else {
      updateActiveLyricHighlight(lyricsScroll, activeIdx);
      updateActiveLyricHighlight(npLyrics, activeIdx);
    }
  };

  // Floating Related Tracks popover (accessible from .np-dock even when lyrics are present)
  const relBtn = document.getElementById('np-related-btn');
  const relPop = document.getElementById('np-related-popover');
  let relLoadedForTrackId = null;

  const closeRelatedPopover = () => {
    if (!relPop || !relBtn) return;
    relPop.hidden = true;
    relBtn.classList.remove('active');
    relBtn.setAttribute('aria-expanded', 'false');
  };

  const renderRelatedPopover = (curTrack) => {
    if (!relPop) return;
    if (!curTrack) {
      relPop.innerHTML = `<div class="np-rel-head"><span class="np-rel-title">${escapeHtml(t('panel.relatedShort'))}</span><button class="np-rel-close" type="button" data-rel-close aria-label="Close"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg></button></div><p class="lyr-related-empty">${escapeHtml(t('panel.relatedEmpty'))}</p>`;
      return;
    }
    const links = buildPublicSearchLinks(curTrack);
    relPop.innerHTML = `
      <div class="np-rel-head">
        <span class="np-rel-title">${escapeHtml(t('panel.findRelated'))}</span>
        <button class="np-rel-close" type="button" data-rel-close aria-label="Close">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
        </button>
      </div>
      ${links.length ? `
        <div class="lyr-related-chips">
          ${links.map((lnk) => `<a class="lyr-related-chip" href="${escapeHtml(lnk.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(lnk.label)} ↗</a>`).join('')}
        </div>
      ` : ''}
      <div class="lyr-related-list" data-pop-related-list>
        <p class="lyr-related-empty">${escapeHtml(t('panel.loadingRelated'))}</p>
      </div>
    `;
    const listEl = relPop.querySelector('[data-pop-related-list]');
    const tid = curTrack.id;
    fetchRelatedPublicTracks({ title: curTrack.title, artist: curTrack.artist, limit: 8 })
      .then((items) => {
        if (!listEl || relLoadedForTrackId !== tid) return;
        if (!items.length) {
          listEl.innerHTML = `<p class="lyr-related-empty">${escapeHtml(t('panel.relatedEmpty'))}</p>`;
          return;
        }
        listEl.innerHTML = items.map((item) => `
          <a class="lyr-related-row" href="${escapeHtml(item.url)}" target="_blank" rel="noopener noreferrer">
            ${item.artwork ? `<img class="lyr-related-art" src="${escapeHtml(item.artwork)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.onerror=null;this.style.visibility='hidden';" />` : `<span class="lyr-related-art"></span>`}
            <span class="lyr-related-meta">
              <span class="lyr-related-title">${escapeHtml(item.title)}</span>
              <span class="lyr-related-sub">${escapeHtml(item.artist || item.album || '')}</span>
            </span>
            <span class="lyr-related-badge">${escapeHtml(item.source)}</span>
          </a>
        `).join('');
      })
      .catch(() => {
        if (listEl && relLoadedForTrackId === tid) {
          listEl.innerHTML = `<p class="lyr-related-empty">${escapeHtml(t('panel.relatedEmpty'))}</p>`;
        }
      });
  };

  relBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!relPop) return;
    const willOpen = relPop.hidden;
    if (!willOpen) {
      closeRelatedPopover();
      return;
    }
    const curTrack = store.getCurrentTrack();
    const tid = curTrack?.id || null;
    if (relLoadedForTrackId !== tid) {
      relLoadedForTrackId = tid;
      renderRelatedPopover(curTrack);
    }
    relPop.hidden = false;
    relBtn.classList.add('active');
    relBtn.setAttribute('aria-expanded', 'true');
  });

  relPop?.addEventListener('click', (e) => {
    if (e.target.closest('[data-rel-close]')) closeRelatedPopover();
  });
  document.addEventListener('click', (e) => {
    if (relPop && !relPop.hidden && !relPop.contains(e.target) && !relBtn?.contains(e.target)) {
      closeRelatedPopover();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && relPop && !relPop.hidden) closeRelatedPopover();
  });
  bus.on('state:currentTrackId', () => {
    relLoadedForTrackId = null;
    if (relPop && !relPop.hidden) closeRelatedPopover();
  });

  bus.on('state:lyrics', refreshLyrics);
  bus.on('state:lyricsTranslation', refreshLyrics);
  bus.on('state:showTranslation', (on) => {
    document.querySelectorAll('[data-action="translate-lyrics"]').forEach((btn) => {
      btn.classList.toggle('on', Boolean(on));
      btn.classList.toggle('active', Boolean(on));
      btn.setAttribute('aria-pressed', String(Boolean(on)));
    });
    refreshLyrics();
  });
  bus.on('lyrics:linechange', ({ index }) => {
    updateActiveLyricHighlight(lyricsScroll, index);
    updateActiveLyricHighlight(npLyrics, index);
  });
  bus.on('lyrics:wordchange', ({ lineIndex, wordIndex }) => {
    [lyricsScroll, npLyrics].forEach((container) => {
      if (!container) return;
      const line = container.querySelector(`.lyric-line[data-l-idx="${lineIndex}"]`);
      if (!line) return;
      line.querySelectorAll('.l-word').forEach((w, i) => {
        w.classList.toggle('past', i < wordIndex);
        w.classList.toggle('current', i === wordIndex);
      });
    });
  });
  bus.on('lyrics:interlude', ({ active, gapId, anchorIndex }) => {
    [lyricsScroll, npLyrics].forEach((container) => {
      if (!container) return;
      const all = container.querySelectorAll('.lyric-interlude');
      let targetEl = null;
      all.forEach((el) => {
        const match = active && (gapId ? el.dataset.gapId === gapId : Number(el.dataset.afterIdx) === anchorIndex);
        el.classList.toggle('visible', match);
        if (match) targetEl = el;
      });
      // Softly dim the previous vocal line while the musical gap indicator is active
      if (active && anchorIndex >= 0) {
        const prevLine = container.querySelector(`.lyric-line[data-l-idx="${anchorIndex}"]`);
        if (prevLine) {
          prevLine.classList.remove('active');
          prevLine.classList.add('past');
        }
      }
      if (targetEl && store.get('settings').autoScrollLyrics) {
        const state = getScrollState(container);
        if (performance.now() >= state.userPausedUntil) {
          const desiredY = targetEl.offsetTop - container.clientHeight / 2 + 18;
          smoothScrollTo(container, desiredY, false);
        }
      }
    });
  });

  bus.on('state:queue', renderQueue);
  bus.on('state:currentTrackId', (id) => {
    patchQueueCurrent(id);
    resetLyricsScroll(lyricsScroll);
    resetLyricsScroll(npLyrics);
    updateActiveLyricHighlight(lyricsScroll, -1, true);
    updateActiveLyricHighlight(npLyrics, -1, true);
  });
  bus.on('state:tracks', renderQueue);
  bus.on('i18n:changed', () => {
    refreshLyrics();
    renderQueue();
  });

  refreshLyrics();
  renderQueue();
}
