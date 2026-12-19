import { store } from '../core/store.js';
import { bus } from '../core/eventBus.js';
import { t, num } from '../i18n/index.js';
import { escapeHtml, formatTime } from '../core/utils.js';
import { icon, renderArt } from './icons.js';
import { audioEngine } from '../audio/engine.js';
import { computeMusicalGaps, isBlankLyricLine } from '../lyrics/controller.js';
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
    const curTrack = store.getCurrentTrack();
    const isInst = Boolean(curTrack?.isInstrumental);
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
        </div>
      `;
    } else {
      container.innerHTML = `
        <div class="lyr-state-card">
          <div class="lyr-state-icon">${icon('i-lyrics')}</div>
          <p class="lyr-state-title">${escapeHtml(t('panel.noLyricsTitle'))}</p>
          <p class="lyr-state-desc">${escapeHtml(t('panel.noLyricsDesc'))}</p>
          <div class="lyr-state-actions">
            <button class="btn btn-primary" type="button" data-action="fetch-lrclib">${escapeHtml(t('panel.fetchLrclib'))}</button>
            <button class="btn" type="button" data-action="open-lyrics-studio">${escapeHtml(t('panel.openStudio'))}</button>
            <button class="btn" type="button" data-action="import-lrc">${escapeHtml(t('panel.importLrc'))}</button>
          </div>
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
    const cls = isActive ? 'active' : isPast ? 'past' : '';
    const timeAttr = line.time !== null ? `data-time="${line.time}"` : '';
    const content = line.words
      ? line.words.map((w, wi) => `<span class="l-word" data-w-idx="${wi}">${escapeHtml(w.text)}</span>`).join('')
      : escapeHtml(line.text);
    const transText = transLines && transLines[i] ? `<div class="lyric-trans">${escapeHtml(transLines[i])}</div>` : '';
    chunks.push(`<div class="lyric-line ${cls}" data-l-idx="${i}" ${timeAttr}>${content}${transText}</div>`);

    if (gapByAnchor.has(i)) {
      chunks.push(interludeMarkup(gapByAnchor.get(i)));
    }
  });

  container.innerHTML = chunks.join('');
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
    container.addEventListener('wheel', pauseAuto, { passive: true });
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

      const line = e.target.closest('.lyric-line[data-time]');
      if (line) {
        audioEngine.seek(Number(line.dataset.time));
      }
    });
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
