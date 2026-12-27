import { store } from '../core/store.js';
import { bus } from '../core/eventBus.js';
import { t } from '../i18n/index.js';
import { escapeHtml, formatLrcTimestamp, formatTime, expandSearchVariants, foldDiacritics } from '../core/utils.js';
import { parseLyrics, serializeToLrc } from '../lyrics/parser.js';
import { db } from '../storage/db.js';
import { audioEngine } from '../audio/engine.js';
import { embedLyricsIntoTrackFile, embedTagsAndLyricsIntoTrackFile, resolveTrackBlob } from '../core/importer.js';
import { fetchBestLyricsFromLrclib } from '../lyrics/lrclib.js';
import { interleaveLyricsWithTranslation } from '../lyrics/translator.js';
import { showToast } from './toast.js';

const LRC_META_RE = /^\[(ti|ar|al|au|lr|length|by|offset|re|ve|id):.*\]$/i;
const CREDIT_LINE_RE = /^(?:(?:作词|作曲|编曲|制作人?|混音|母带|和声|吉他|贝斯|鼓|录音|监制|演唱|词|曲)\s*[:：]|(?:lyrics|music|written|composed|produced|arranged|mixed|mastered|vocal|vocals|guitar|bass|drums|recorded|by|composer|lyricist|producer|arranger)\s*(?:by)?\s*[:：\-]|synced\s+by|generated\s+using|edited\s+by)/i;

/**
 * ODINE — Redesigned Synced Lyrics Studio & Comprehensive Tag / Album Art Editor
 * · Clean 3-band layout with single-row playback transport
 * · Metadata tag filtering in preview, global timestamp shift, strip credits, clean tags, find & replace, revert
 * · Per-line hover nudge (-0.1s / +0.1s) & direct stamp
 * · Drag-and-drop cover art, resolution readout, read-only track info strip
 * · 100% localized via i18n (zero hardcoded Persian strings)
 */
export function initLyricsStudio(handlers) {
  const modal = document.getElementById('lyrics-studio-modal');
  const textarea = document.getElementById('studio-textarea');
  const preview = document.getElementById('studio-preview');
  const trackLabel = document.getElementById('studio-track-label');
  const statsBadge = document.getElementById('studio-stats-badge');
  const rawCountBadge = document.getElementById('studio-raw-count');
  const metaBadge = document.getElementById('studio-meta-badge');

  const lrclibBtn = document.getElementById('studio-btn-lrclib');
  const tapBtn = document.getElementById('studio-btn-tap');
  const stampBtn = document.getElementById('studio-btn-stamp');
  const undoBtn = document.getElementById('studio-btn-undo');
  const cleanMetaBtn = document.getElementById('studio-btn-clean-meta');
  const stripCreditsBtn = document.getElementById('studio-btn-strip-credits');
  const findToggleBtn = document.getElementById('studio-btn-find-toggle');
  const revertBtn = document.getElementById('studio-btn-revert');
  const findBar = document.getElementById('studio-find-bar');
  const findInput = document.getElementById('studio-find-input');
  const replaceInput = document.getElementById('studio-replace-input');
  const replaceAllBtn = document.getElementById('studio-btn-replace-all');

  const saveBtn = document.getElementById('studio-btn-save');
  const exportBtn = document.getElementById('studio-btn-export');
  const embedBtn = document.getElementById('studio-btn-embed');

  // Transport controls
  const stPlayBtn = document.getElementById('studio-play-btn');
  const stSeek = document.getElementById('studio-seek');
  const stCur = document.getElementById('studio-cur-time');
  const stDur = document.getElementById('studio-dur-time');
  const stSpeedBtn = document.getElementById('studio-speed-btn');

  // Tabs
  const tabsWrap = modal?.querySelector('.studio-tabs');
  const tabIndicator = document.getElementById('studio-tab-indicator');
  const tabs = modal?.querySelectorAll('[data-studio-tab]') || [];
  const panes = modal?.querySelectorAll('[data-studio-pane]') || [];

  // Tag editor fields
  const artPreview = document.getElementById('tag-art-preview');
  const artMeta = document.getElementById('tag-art-meta');
  const artInput = document.getElementById('tag-art-input');
  const artUploadBtn = document.getElementById('tag-art-upload');
  const artFetchBtn = document.getElementById('tag-art-fetch');
  const artResults = document.getElementById('tag-art-results');
  const artResBtns = modal?.querySelectorAll('[data-art-res]') || [];
  const artDownloadBtn = document.getElementById('tag-art-download');
  const artClearBtn = document.getElementById('tag-art-clear');
  const inpTitle = document.getElementById('tag-input-title');
  const inpArtist = document.getElementById('tag-input-artist');
  const inpAlbum = document.getElementById('tag-input-album');
  const inpYear = document.getElementById('tag-input-year');
  const inpTrack = document.getElementById('tag-input-track');
  const inpGenre = document.getElementById('tag-input-genre');
  const infoFormat = document.getElementById('tag-info-format');
  const infoDuration = document.getElementById('tag-info-duration');
  const infoLyrics = document.getElementById('tag-info-lyrics');
  const tagSaveLibBtn = document.getElementById('tag-btn-save-lib');
  const tagWriteFileBtn = document.getElementById('tag-btn-write-file');
  const lookupInput = document.getElementById('tag-lookup-input');
  const lookupBtn = document.getElementById('tag-lookup-btn');
  const lookupResults = document.getElementById('tag-lookup-results');
  const lookupCard = document.getElementById('tag-lookup-card');
  const metaCard = document.getElementById('tag-meta-card');
  const lookupToggle = document.getElementById('tag-lookup-toggle');
  const lookupAcc = document.getElementById('tag-lookup-acc');
  const metaToggle = document.getElementById('tag-meta-toggle');
  const metaAcc = document.getElementById('tag-meta-acc');
  const artCard = document.getElementById('tag-art-card');
  const artToggle = document.getElementById('tag-art-toggle');
  const artAcc = document.getElementById('tag-art-acc');

  const setTagAccordion = (which) => {
    const showLookup = which === 'lookup';
    const showMeta = which === 'meta';
    const showCovers = which === 'covers' && artCard && !artCard.hidden;
    if (lookupCard) lookupCard.classList.toggle('is-open', showLookup);
    if (metaCard) metaCard.classList.toggle('is-open', showMeta);
    if (artCard) artCard.classList.toggle('is-open', Boolean(showCovers));
    if (lookupAcc) lookupAcc.setAttribute('data-open', String(showLookup));
    if (lookupToggle) lookupToggle.setAttribute('aria-expanded', String(showLookup));
    if (metaAcc) metaAcc.setAttribute('data-open', String(showMeta));
    if (metaToggle) metaToggle.setAttribute('aria-expanded', String(showMeta));
    if (artAcc) artAcc.setAttribute('data-open', String(Boolean(showCovers)));
    if (artToggle) artToggle.setAttribute('aria-expanded', String(Boolean(showCovers)));
  };
  lookupToggle?.addEventListener('click', () => {
    const isOpen = lookupAcc?.getAttribute('data-open') === 'true';
    setTagAccordion(isOpen ? 'meta' : 'lookup');
  });
  metaToggle?.addEventListener('click', () => {
    const isOpen = metaAcc?.getAttribute('data-open') === 'true';
    setTagAccordion(isOpen ? (artCard && !artCard.hidden ? 'covers' : 'lookup') : 'meta');
  });
  artToggle?.addEventListener('click', () => {
    const isOpen = artAcc?.getAttribute('data-open') === 'true';
    setTagAccordion(isOpen ? 'meta' : 'covers');
  });

  let targetTrackId = null;
  let tapMode = false;
  let studioLines = []; // { time: number|null, text: string, isMeta?: boolean }
  let originalRawText = '';
  let tapCursor = 0;
  let pendingCover = undefined; // undefined = keep existing, null = clear, string = dataURL
  let currentCoverShown = null;
  let selectedArtRes = 600;
  const SPEEDS = [0.75, 1, 1.25, 1.5];
  let speedIdx = 1;

  const updateTabIndicator = () => {
    if (!tabIndicator || !tabsWrap) return;
    const activeTab = tabsWrap.querySelector('.studio-tab.active');
    if (!activeTab) return;
    const wRect = tabsWrap.getBoundingClientRect();
    const tRect = activeTab.getBoundingClientRect();
    if (wRect.width === 0 || tRect.width === 0) return;
    tabIndicator.style.width = `${tRect.width}px`;
    tabIndicator.style.left = '0px';
    tabIndicator.style.transform = `translate3d(${tRect.left - wRect.left}px, 0, 0)`;
  };

  const switchTab = (name) => {
    tabs.forEach((b) => b.classList.toggle('active', b.dataset.studioTab === name));
    panes.forEach((p) => p.classList.toggle('active', p.dataset.studioPane === name));
    modal?.classList.toggle('is-tags-tab', name === 'tags');
    requestAnimationFrame(updateTabIndicator);
  };
  tabs.forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.studioTab)));
  window.addEventListener('resize', () => {
    if (modal?.classList.contains('open')) updateTabIndicator();
  });

  const updateArtMeta = (src) => {
    if (!artMeta) return;
    if (!src) {
      artMeta.textContent = t('studio.artEmpty');
      return;
    }
    const img = new Image();
    img.onload = () => {
      if (currentCoverShown === src && artMeta) {
        const kb = src.startsWith('data:') ? Math.round((src.length * 0.75) / 1024) : 0;
        artMeta.textContent = kb > 0 ? `${img.naturalWidth}×${img.naturalHeight} · ${kb} KB` : `${img.naturalWidth}×${img.naturalHeight}`;
      }
    };
    img.src = src;
  };

  const renderArtPreview = (src) => {
    currentCoverShown = src || null;
    if (!artPreview) return;
    if (src) {
      artPreview.innerHTML = `<img src="${src}" alt="Album Art">`;
    } else {
      artPreview.innerHTML = `<div class="art ph-2 is-empty" style="width:100%;height:100%;"></div>`;
    }
    if (artDownloadBtn) artDownloadBtn.disabled = !src;
    if (artClearBtn) artClearBtn.disabled = !src;
    updateArtMeta(src);
  };

  const updateTrackInfoStrip = (track) => {
    if (!track) return;
    if (infoFormat) infoFormat.textContent = (track.format || 'AUDIO').toUpperCase();
    if (infoDuration) infoDuration.textContent = track.duration > 0 ? formatTime(track.duration, false) : '—';
    if (infoLyrics) {
      if (track.lyricFormat === 'synced') infoLyrics.textContent = t('studio.infoSynced');
      else if (track.lyricFormat === 'plain') infoLyrics.textContent = t('studio.infoPlain');
      else infoLyrics.textContent = t('studio.infoNone');
    }
  };

  const makeWriteHooks = (trackId) => {
    let audioSnap = null;
    const isPlayingTarget = trackId === store.get('currentTrackId');
    return {
      onBeforeWrite: () => {
        if (isPlayingTarget) audioSnap = audioEngine.captureAndReleaseSrc();
      },
      onAfterWrite: async (newBlob) => {
        if (isPlayingTarget && audioSnap) {
          const restoreBlob = newBlob || await resolveTrackBlob(trackId, handlers?.memoryBlobs);
          await audioEngine.restoreAfterRelease(restoreBlob, audioSnap);
        }
      }
    };
  };

  const parseEditorToLines = () => {
    const raw = (textarea?.value || '').replace(/\r\n?/g, '\n');
    const rows = raw.split('\n').map((s) => s.trim()).filter(Boolean);
    const parsed = [];
    for (const row of rows) {
      if (LRC_META_RE.test(row)) {
        parsed.push({ time: null, text: row, isMeta: true });
        continue;
      }
      const m = row.match(/^\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\](.*)$/);
      if (m) {
        const mins = Number(m[1]) || 0;
        const secs = Number(m[2]) || 0;
        const frac = (m[3] || '0').padEnd(3, '0').slice(0, 3);
        parsed.push({
          time: mins * 60 + secs + Number(frac) / 1000,
          text: m[4].trim(),
          isMeta: false
        });
      } else {
        parsed.push({ time: null, text: row, isMeta: false });
      }
    }
    return parsed;
  };

  const getLyricIndices = () => studioLines.reduce((acc, l, i) => {
    if (!l.isMeta) acc.push(i);
    return acc;
  }, []);

  const updateStats = () => {
    const lyricLines = studioLines.filter((l) => !l.isMeta);
    const syncedCount = lyricLines.filter((l) => l.time !== null).length;
    const words = lyricLines.reduce((sum, l) => sum + (l.text ? l.text.split(/\s+/).filter(Boolean).length : 0), 0);
    const metaCount = studioLines.length - lyricLines.length;

    if (statsBadge) {
      statsBadge.textContent = t('studio.statsSynced', { synced: syncedCount, total: lyricLines.length, words });
    }
    if (rawCountBadge) {
      rawCountBadge.textContent = `${studioLines.length} lines`;
    }
    if (metaBadge) {
      if (metaCount > 0) {
        metaBadge.hidden = false;
        metaBadge.textContent = t('studio.metaHidden', { count: metaCount });
      } else {
        metaBadge.hidden = true;
      }
    }
  };

  const renderPreview = () => {
    updateStats();
    if (!preview) return;
    const visible = studioLines
      .map((line, idx) => ({ line, idx }))
      .filter((x) => !x.line.isMeta);

    if (!visible.length) {
      preview.innerHTML = `<div class="lyric-empty" style="padding:24px"><p>${escapeHtml(t('studio.placeholder'))}</p></div>`;
      return;
    }

    const stampTitle = escapeHtml(t('studio.stampThisTitle'));
    const minusTitle = escapeHtml(t('studio.nudgeMinusTitle'));
    const plusTitle = escapeHtml(t('studio.nudgePlusTitle'));

    preview.innerHTML = visible.map(({ line, idx }) => `
      <div class="studio-line ${tapMode && idx === tapCursor ? 'current' : ''}" data-s-idx="${idx}">
        <span class="studio-time">${line.time !== null ? formatLrcTimestamp(line.time) : '--:--.--'}</span>
        <span class="studio-line-text ell">${escapeHtml(line.text || '♪')}</span>
        <span class="studio-line-tools">
          <button class="st-line-act" type="button" data-line-act="minus" data-s-idx="${idx}" title="${minusTitle}">-0.1</button>
          <button class="st-line-act" type="button" data-line-act="plus" data-s-idx="${idx}" title="${plusTitle}">+0.1</button>
          <button class="st-line-act" type="button" data-line-act="stamp" data-s-idx="${idx}" title="${stampTitle}">●</button>
        </span>
      </div>
    `).join('');

    const cur = preview.querySelector('.studio-line.current');
    if (cur) cur.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  };

  const syncTextareaFromLines = () => {
    if (!textarea) return;
    textarea.value = studioLines.map((l) => {
      if (l.isMeta) return l.text;
      return l.time !== null ? `${formatLrcTimestamp(l.time)}${l.text}` : l.text;
    }).join('\n');
  };

  const INLINE_WORD_TIME_RE = /<(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?>/g;
  const shiftInlineWordTimestamps = (text, deltaSec) => {
    if (!text || typeof text !== 'string' || !Number.isFinite(deltaSec) || deltaSec === 0) return text;
    return text.replace(INLINE_WORD_TIME_RE, (_m, minStr, secStr, fracStr = '') => {
      const precision = fracStr.length >= 3 ? 3 : 2;
      const scale = precision === 3 ? 1000 : 100;
      const fracMs = Number(fracStr.padEnd(3, '0').slice(0, 3)) || 0;
      const oldSec = (Number(minStr) || 0) * 60 + (Number(secStr) || 0) + fracMs / 1000;
      const safe = Math.max(0, oldSec + deltaSec);
      const totalUnits = Math.round(safe * scale);
      const totalWholeSec = Math.floor(totalUnits / scale);
      const sub = totalUnits % scale;
      const mm = String(Math.floor(totalWholeSec / 60)).padStart(2, '0');
      const ss = String(totalWholeSec % 60).padStart(2, '0');
      const ff = String(sub).padStart(precision, '0');
      return `<${mm}:${ss}.${ff}>`;
    });
  };

  const shiftLineWithWords = (line, deltaSec) => {
    if (!line || line.isMeta || !Number.isFinite(deltaSec) || deltaSec === 0) return false;
    let touched = false;
    if (line.time !== null && line.time !== undefined) {
      line.time = Math.max(0, line.time + deltaSec);
      touched = true;
    }
    if (typeof line.text === 'string' && /<\d{1,3}:\d{2}(?:[.:]\d{1,3})?>/.test(line.text)) {
      line.text = shiftInlineWordTimestamps(line.text, deltaSec);
      touched = true;
    }
    return touched;
  };

  // Click preview line to seek, or click inline tool buttons to nudge/stamp
  preview?.addEventListener('click', (e) => {
    const actBtn = e.target.closest('[data-line-act]');
    if (actBtn) {
      e.stopPropagation();
      const idx = Number(actBtn.dataset.sIdx);
      const act = actBtn.dataset.lineAct;
      const line = studioLines[idx];
      if (!line) return;
      if (act === 'stamp') {
        const nextTime = Math.max(0, store.get('currentTime') || 0);
        if (line.time !== null && line.time !== undefined) {
          const delta = nextTime - line.time;
          line.time = nextTime;
          if (delta !== 0 && typeof line.text === 'string' && /<\d{1,3}:\d{2}(?:[.:]\d{1,3})?>/.test(line.text)) {
            line.text = shiftInlineWordTimestamps(line.text, delta);
          }
        } else {
          line.time = nextTime;
        }
      } else if (act === 'minus') {
        if (line.time === null || line.time === undefined) line.time = 0;
        else shiftLineWithWords(line, -0.1);
      } else if (act === 'plus') {
        if (line.time === null || line.time === undefined) line.time = 0.1;
        else shiftLineWithWords(line, 0.1);
      }
      syncTextareaFromLines();
      renderPreview();
      return;
    }

    const row = e.target.closest('.studio-line');
    if (!row) return;
    const idx = Number(row.dataset.sIdx);
    if (!Number.isFinite(idx) || !studioLines[idx]) return;
    tapCursor = idx;
    const lineTime = studioLines[idx].time;
    if (lineTime !== null && Number.isFinite(lineTime)) {
      audioEngine.seek(Math.max(0, lineTime));
    }
    renderPreview();
  });

  const advanceCursor = (fromIdx) => {
    for (let i = fromIdx + 1; i < studioLines.length; i++) {
      if (!studioLines[i].isMeta) return i;
    }
    return studioLines.length;
  };

  const retreatCursor = (fromIdx) => {
    for (let i = Math.min(fromIdx - 1, studioLines.length - 1); i >= 0; i--) {
      if (!studioLines[i].isMeta) return i;
    }
    return -1;
  };

  const stampCurrentLine = () => {
    const lyricIdx = getLyricIndices();
    if (!lyricIdx.length || tapCursor >= studioLines.length) return;
    if (studioLines[tapCursor]?.isMeta) tapCursor = advanceCursor(tapCursor);
    if (tapCursor >= studioLines.length) return;
    studioLines[tapCursor].time = Math.max(0, store.get('currentTime') || 0);
    tapCursor = advanceCursor(tapCursor);
    syncTextareaFromLines();
    renderPreview();
    if (tapCursor >= studioLines.length) {
      setTapMode(false);
    }
  };

  const setTapMode = (on) => {
    tapMode = on;
    if (tapBtn) {
      tapBtn.textContent = on ? t('studio.stopTap') : t('studio.startTap');
      tapBtn.classList.toggle('btn-primary', on);
    }
    if (stampBtn) stampBtn.disabled = !on;
    if (undoBtn) undoBtn.disabled = !on;
    renderPreview();
  };

  const isEditingCurrentTrack = () => Boolean(targetTrackId) && targetTrackId === store.get('currentTrackId');

  const transportBar = modal?.querySelector('.studio-transport');
  let otherBadge = transportBar?.querySelector('.st-other-badge');
  if (transportBar && !otherBadge) {
    otherBadge = document.createElement('span');
    otherBadge.className = 'st-other-badge';
    otherBadge.textContent = t('studio.otherTrackBadge');
    const playEl = transportBar.querySelector('.st-play');
    if (playEl?.nextSibling) transportBar.insertBefore(otherBadge, playEl.nextSibling);
    else transportBar.appendChild(otherBadge);
  }

  const updateTransportUI = () => {
    if (!modal?.classList.contains('open')) return;
    const isCurrent = isEditingCurrentTrack();
    modal.classList.toggle('is-other-track', !isCurrent);
    if (otherBadge) otherBadge.textContent = t('studio.otherTrackBadge');
    const targetTrack = store.get('tracks').find((tr) => tr.id === targetTrackId);
    const playing = isCurrent && store.get('isPlaying');
    const cur = isCurrent ? (store.get('currentTime') || 0) : 0;
    const dur = isCurrent ? (store.get('duration') || targetTrack?.duration || 0) : (targetTrack?.duration || 0);
    if (stPlayBtn) {
      stPlayBtn.innerHTML = `<svg class="icon i-16" aria-hidden="true"><use href="#${playing ? 'i-pause' : 'i-play'}"/></svg>`;
      stPlayBtn.title = isCurrent ? '' : t('studio.otherTrackBadge');
    }
    if (stSeek) {
      stSeek.disabled = !isCurrent;
      stSeek.max = String(dur > 0 ? dur : 100);
      if (document.activeElement !== stSeek) stSeek.value = String(cur);
    }
    if (stCur) stCur.textContent = formatTime(cur, false);
    if (stDur) stDur.textContent = formatTime(dur, false);
    if (tapBtn) {
      tapBtn.disabled = !isCurrent;
      if (!isCurrent && tapMode) setTapMode(false);
    }
  };

  bus.on('audio:timeupdate', updateTransportUI);
  bus.on('state:isPlaying', updateTransportUI);
  bus.on('state:currentTrackId', updateTransportUI);
  bus.on('i18n:changed', () => {
    if (tapBtn) tapBtn.textContent = tapMode ? t('studio.stopTap') : t('studio.startTap');
    if (otherBadge) otherBadge.textContent = t('studio.otherTrackBadge');
    updateStats();
    updateArtMeta(currentCoverShown);
    const tr = store.get('tracks').find((x) => x.id === targetTrackId);
    if (tr) updateTrackInfoStrip(tr);
  });

  stPlayBtn?.addEventListener('click', () => {
    if (!isEditingCurrentTrack()) {
      if (targetTrackId) handlers?.playTrack?.(targetTrackId, true);
      return;
    }
    handlers?.togglePlay?.();
  });
  stSeek?.addEventListener('input', (e) => {
    if (!isEditingCurrentTrack()) return;
    const val = Number(e.target.value) || 0;
    audioEngine.seek(val);
    if (stCur) stCur.textContent = formatTime(val, false);
  });
  const bindJump = (id, delta) => {
    document.getElementById(id)?.addEventListener('click', () => {
      if (!isEditingCurrentTrack()) return;
      const dur = store.get('duration') || 0;
      const next = Math.max(0, Math.min(dur > 0 ? dur : Infinity, (store.get('currentTime') || 0) + delta));
      audioEngine.seek(next);
    });
  };
  bindJump('studio-jump-m5', -5);
  bindJump('studio-jump-m2', -2);
  bindJump('studio-jump-p2', 2);
  bindJump('studio-jump-p5', 5);
  stSpeedBtn?.addEventListener('click', () => {
    if (!isEditingCurrentTrack()) return;
    speedIdx = (speedIdx + 1) % SPEEDS.length;
    const rate = SPEEDS[speedIdx];
    audioEngine.setPlaybackRate(rate);
    stSpeedBtn.textContent = `${rate}×`;
  });

  // Global timestamp shift buttons (shifts both line [mm:ss.xx] and inline word <mm:ss.xx> tags)
  modal?.querySelectorAll('[data-shift]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const delta = Number(btn.dataset.shift) || 0;
      let changed = 0;
      studioLines.forEach((l) => {
        if (shiftLineWithWords(l, delta)) changed++;
      });
      if (!changed) return;
      syncTextareaFromLines();
      renderPreview();
      showToast(t('studio.offsetApplied', { delta: `${delta > 0 ? '+' : ''}${delta}s` }));
    });
  });

  // Clean LRC metadata tags
  cleanMetaBtn?.addEventListener('click', () => {
    const before = studioLines.length;
    studioLines = studioLines.filter((l) => !l.isMeta);
    const removed = before - studioLines.length;
    if (!removed) {
      showToast(t('studio.noMetaToClean'));
      return;
    }
    syncTextareaFromLines();
    renderPreview();
    showToast(t('studio.cleanedMeta', { count: removed }));
  });

  // Strip leading credit lines
  stripCreditsBtn?.addEventListener('click', () => {
    let removed = 0;
    const next = [];
    let checking = true;
    for (const l of studioLines) {
      if (l.isMeta) {
        next.push(l);
        continue;
      }
      if (checking && CREDIT_LINE_RE.test(l.text || '')) {
        removed++;
        continue;
      }
      checking = false;
      next.push(l);
    }
    if (!removed) {
      showToast(t('studio.noCreditsFound'));
      return;
    }
    studioLines = next;
    syncTextareaFromLines();
    renderPreview();
    showToast(t('studio.creditsStripped', { count: removed }));
  });

  // Find & Replace toggle + action
  findToggleBtn?.addEventListener('click', () => {
    if (!findBar) return;
    const opening = findBar.hidden;
    findBar.hidden = !opening;
    findToggleBtn.setAttribute('aria-expanded', String(opening));
    if (opening) findInput?.focus();
  });

  replaceAllBtn?.addEventListener('click', () => {
    const query = findInput?.value || '';
    const repl = replaceInput?.value || '';
    if (!query || !textarea) return;
    const parts = textarea.value.split(query);
    const count = parts.length - 1;
    if (!count) return;
    textarea.value = parts.join(repl);
    studioLines = parseEditorToLines();
    renderPreview();
    showToast(t('studio.replacedCount', { count }));
  });

  // Revert to original loaded lyrics
  revertBtn?.addEventListener('click', () => {
    if (!textarea) return;
    textarea.value = originalRawText;
    studioLines = parseEditorToLines();
    tapCursor = 0;
    renderPreview();
    showToast(t('studio.revertedOk'));
  });

  // Tag Editor: Album Art Upload (click + drag & drop) / Download / Clear
  const loadImageFile = (file) => {
    if (!file || !file.type.startsWith('image/')) return;
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      if (dataUrl.startsWith('data:image/')) {
        pendingCover = dataUrl;
        renderArtPreview(dataUrl);
      }
    };
    reader.readAsDataURL(file);
  };

  artUploadBtn?.addEventListener('click', () => artInput?.click());
  artInput?.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    loadImageFile(file);
  });
  artPreview?.addEventListener('dragover', (e) => {
    e.preventDefault();
    artPreview.classList.add('is-dragover');
  });
  artPreview?.addEventListener('dragleave', () => artPreview.classList.remove('is-dragover'));
  artPreview?.addEventListener('drop', (e) => {
    e.preventDefault();
    artPreview.classList.remove('is-dragover');
    loadImageFile(e.dataTransfer?.files?.[0]);
  });

  artDownloadBtn?.addEventListener('click', () => {
    if (!currentCoverShown) return;
    const tr = store.get('tracks').find((x) => x.id === targetTrackId);
    const a = document.createElement('a');
    a.href = currentCoverShown;
    const ext = currentCoverShown.includes('image/png') ? 'png' : 'jpg';
    a.download = `${(tr?.title || 'cover').replace(/[\\/:*?"<>|]/g, '_')}.${ext}`;
    a.click();
  });
  artClearBtn?.addEventListener('click', () => {
    pendingCover = null;
    renderArtPreview(null);
  });

  let lastSelectedThumb = null;

  const urlToDataUrl = async (url) => {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const rawBlob = await res.blob();
      const typedBlob = rawBlob.type && rawBlob.type.startsWith('image/')
        ? rawBlob
        : new Blob([rawBlob], { type: 'image/jpeg' });
      return await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const out = String(reader.result || '');
          if (out.startsWith('data:image/')) resolve(out);
          else reject(new Error('Invalid image data'));
        };
        reader.onerror = reject;
        reader.readAsDataURL(typedBlob);
      });
    } catch {
      // Fallback: CORS-enabled Image + canvas conversion
      return await new Promise((resolve, reject) => {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = () => {
          try {
            const c = document.createElement('canvas');
            c.width = img.naturalWidth || selectedArtRes;
            c.height = img.naturalHeight || selectedArtRes;
            c.getContext('2d').drawImage(img, 0, 0);
            resolve(c.toDataURL('image/jpeg', 0.92));
          } catch (err) {
            reject(err);
          }
        };
        img.onerror = reject;
        img.src = url;
      });
    }
  };

  const applyFetchedThumb = async (thumbBtn) => {
    if (!thumbBtn) return;
    const url600 = thumbBtn.getAttribute('data-url-600') || '';
    const url1200 = thumbBtn.getAttribute('data-url-1200') || '';
    const chosenUrl = selectedArtRes === 1200 ? (url1200 || url600) : url600;
    const fallbackUrl = url600;
    if (!chosenUrl) return;
    lastSelectedThumb = thumbBtn;
    artResults?.querySelectorAll('.tag-art-thumb').forEach((b) => b.classList.toggle('selected', b === thumbBtn));

    // Show immediately in the preview box for zero-latency feedback
    pendingCover = chosenUrl;
    renderArtPreview(chosenUrl);
    thumbBtn.style.opacity = '0.6';

    try {
      const dataUrl = await urlToDataUrl(chosenUrl);
      if (lastSelectedThumb === thumbBtn && dataUrl.startsWith('data:image/')) {
        pendingCover = dataUrl;
        renderArtPreview(dataUrl);
        showToast(t('studio.artApplied', { res: `${selectedArtRes}×${selectedArtRes}` }));
      }
    } catch {
      if (chosenUrl !== fallbackUrl && fallbackUrl) {
        try {
          const dataUrl = await urlToDataUrl(fallbackUrl);
          if (lastSelectedThumb === thumbBtn && dataUrl.startsWith('data:image/')) {
            pendingCover = dataUrl;
            renderArtPreview(dataUrl);
            showToast(t('studio.artApplied', { res: '600×600' }));
            return;
          }
        } catch { /* keep direct URL preview */ }
      }
      if (lastSelectedThumb === thumbBtn) {
        showToast(t('studio.artApplied', { res: `${selectedArtRes}×${selectedArtRes}` }));
      }
    } finally {
      thumbBtn.style.opacity = '';
    }
  };

  // Dual-resolution toggle (600px / 1200px) — auto-reloads active fetched cover
  artResBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      selectedArtRes = Number(btn.dataset.artRes) === 1200 ? 1200 : 600;
      artResBtns.forEach((b) => b.classList.toggle('active', b === btn));
      if (lastSelectedThumb && !artResults?.hidden && document.body.contains(lastSelectedThumb)) {
        applyFetchedThumb(lastSelectedThumb);
      }
    });
  });

  // Multi-source metadata & artwork search:
  //   1. iTunes Search API (US default + TR + EG/SA for Arabic/Persian queries, limit=20)
  //   2. Deezer Search API via JSONP (no key, strong Arabic/Persian catalog)
  //   3. MusicBrainz Recording API + Cover Art Archive (fallback/supplement, limit=10)
  // Ranked locally with diacritic-folding + exact-title preference.
  const STOP_TOKENS = new Set(['و', 'ال', 'في', 'فی', 'من', 'عن', 'على', 'علی', 'از', 'در', 'با', 'به', 'یا', 'the', 'of', 'and', 'feat', 'ft']);

  const toArabicScript = (str = '') => String(str || '')
    .replace(/ی/g, 'ي')
    .replace(/ک/g, 'ك')
    .replace(/ۀ|ة/g, 'ه')
    .replace(/أ|إ|آ|ٱ/g, 'ا')
    .replace(/\s+/g, ' ')
    .trim();

  const tokenizeQuery = (q = '') => {
    const clean = foldDiacritics(q)
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const rawTokens = clean.split(' ').filter((w) => w.length >= 2 && !STOP_TOKENS.has(w));
    return { cleanQ: clean, qTokens: [...new Set(rawTokens)] };
  };

  const scoreItunesItem = (item, foldedQ, qTokens, titleHint = '', artistTokens = new Set(), targetDurationSec = 0) => {
    const cTitle = foldDiacritics(item?.trackName || '').toLowerCase().trim();
    const cArtist = foldDiacritics(item?.artistName || '').toLowerCase().trim();
    const cAlbum = foldDiacritics(item?.collectionName || '').toLowerCase().trim();
    const foldedTitleHint = foldDiacritics(titleHint || '').toLowerCase().trim();
    const hay = `${cArtist} ${cTitle} ${cAlbum}`;
    let score = 0;
    let matchedTokens = 0;
    if (foldedQ && hay.includes(foldedQ)) score += 100;
    if (foldedTitleHint && cTitle === foldedTitleHint) score += 80;
    for (const tok of qTokens) {
      const isArtistTok = artistTokens.has(tok);
      if (cTitle === tok) { score += isArtistTok ? 18 : 55; matchedTokens++; }
      else if (cTitle.includes(tok)) { score += isArtistTok ? 12 : 42; matchedTokens++; }
      else if (cArtist.includes(tok)) { score += 24; matchedTokens++; }
      else if (cAlbum.includes(tok)) { score += isArtistTok ? 6 : 14; matchedTokens++; }
    }
    // Duration proximity scoring (strong signal for partial vs full recitations)
    const itemDur = Number(item?.durationSec || 0);
    if (targetDurationSec > 0 && itemDur > 0 && matchedTokens > 0) {
      const diff = Math.abs(itemDur - targetDurationSec);
      const ratio = Math.max(itemDur, targetDurationSec) / Math.min(itemDur, targetDurationSec);
      if (diff <= 5) score += 38;
      else if (diff <= 20) score += 26;
      else if (diff <= 60) score += 12;
      else if (ratio >= 2.6 || diff >= 300) score -= 20;
    }
    // Slight tie-breaker only when there is already a real match
    if (matchedTokens > 0 && (item?.source === 'iTunes' || item?.source === 'Deezer')) score += 4;
    return { score, matchedTokens };
  };

  const mapItunesItem = (raw) => {
    const art100 = raw?.artworkUrl100 || '';
    const durSec = Number.isFinite(raw?.trackTimeMillis) && raw.trackTimeMillis > 0
      ? Math.round(raw.trackTimeMillis / 1000)
      : 0;
    return {
      ...raw,
      source: 'iTunes',
      durationSec: durSec,
      artworkThumb: art100 ? art100.replace('100x100bb', '200x200bb') : '',
      artwork600: art100 ? art100.replace('100x100bb', '600x600bb') : '',
      artwork1200: art100 ? art100.replace('100x100bb', '1200x1200bb') : '',
    };
  };

  const fixDzUrl = (u = '') => String(u || '')
    .replace(/^http:\/\//i, 'https://')
    .replace('e-cdns-images.dzcdn.net', 'cdn-images.dzcdn.net');

  const mapDeezerItem = (r) => {
    const md5 = r?.album?.md5_image || r?.md5_image || '';
    const covSmall = fixDzUrl(r?.album?.cover_small || (md5 ? `https://cdn-images.dzcdn.net/images/cover/${md5}/56x56-000000-80-0-0.jpg` : ''));
    const covMed = fixDzUrl(r?.album?.cover_medium || (md5 ? `https://cdn-images.dzcdn.net/images/cover/${md5}/250x250-000000-80-0-0.jpg` : covSmall));
    const covBig = fixDzUrl(r?.album?.cover_big || (md5 ? `https://cdn-images.dzcdn.net/images/cover/${md5}/500x500-000000-80-0-0.jpg` : covMed));
    const covXl = fixDzUrl(r?.album?.cover_xl || (md5 ? `https://cdn-images.dzcdn.net/images/cover/${md5}/1000x1000-000000-80-0-0.jpg` : covBig));
    return {
      trackId: `dz:${r.id}`,
      trackName: String(r.title || '').trim(),
      artistName: String(r.artist?.name || '').trim(),
      collectionName: String(r.album?.title || '').trim(),
      releaseDate: '',
      trackNumber: '',
      primaryGenreName: '',
      source: 'Deezer',
      durationSec: Number(r.duration) > 0 ? Math.round(Number(r.duration)) : 0,
      artworkUrl100: covSmall,
      artworkThumb: covMed,
      artwork600: covBig,
      artwork1200: covXl,
    };
  };

  const runDeezerJsonp = (q, limit = 15) => new Promise((resolve) => {
    if (typeof document === 'undefined' || !q) {
      resolve([]);
      return;
    }
    const cbName = `__odineStudioDz_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const script = document.createElement('script');
    let settled = false;
    const cleanup = () => {
      try { delete window[cbName]; } catch { window[cbName] = undefined; }
      script.remove();
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve([]);
    }, 6500);
    window[cbName] = (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      const rows = Array.isArray(payload?.data) ? payload.data : [];
      resolve(rows.filter((r) => r && r.title).map(mapDeezerItem));
    };
    script.onerror = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      resolve([]);
    };
    script.async = true;
    script.src = `https://api.deezer.com/search?q=${encodeURIComponent(q)}&limit=${limit}&output=jsonp&callback=${cbName}`;
    document.head.appendChild(script);
  });

  const mapMusicBrainzRecording = (rec) => {
    const artist = (rec?.['artist-credit'] || []).map((c) => c.name || c.artist?.name || '').filter(Boolean).join(', ');
    const releases = Array.isArray(rec?.releases) ? rec.releases : [];
    const primaryRel = releases.find((r) => r.status === 'Official') || releases[0] || null;
    const relId = primaryRel?.id || '';
    const relDate = primaryRel?.date || rec?.['first-release-date'] || '';
    const tag = Array.isArray(rec?.tags) && rec.tags.length ? rec.tags[0].name : '';
    const durSec = Number.isFinite(rec?.length) && rec.length > 0 ? Math.round(rec.length / 1000) : 0;
    return {
      trackId: `mb:${rec.id}`,
      trackName: rec.title || '',
      artistName: artist,
      collectionName: primaryRel?.title || '',
      releaseDate: relDate,
      trackNumber: '',
      primaryGenreName: tag ? tag.charAt(0).toUpperCase() + tag.slice(1) : '',
      source: 'MusicBrainz',
      durationSec: durSec,
      artworkUrl100: relId ? `https://coverartarchive.org/release/${relId}/front-250` : '',
      artworkThumb: relId ? `https://coverartarchive.org/release/${relId}/front-250` : '',
      artwork600: relId ? `https://coverartarchive.org/release/${relId}/front-500` : '',
      artwork1200: relId ? `https://coverartarchive.org/release/${relId}/front-1200` : '',
    };
  };

  const searchItunesSmart = async (query, artistHint = '', titleHint = '', maxResults = 12, targetDurationSec = 0) => {
    const { cleanQ, qTokens } = tokenizeQuery(query);
    const { qTokens: artistTokArr } = tokenizeQuery(artistHint);
    const artistTokens = new Set(artistTokArr);
    const subjectTokens = qTokens.filter((t) => !artistTokens.has(t) && !['سوره', 'سورة', 'تلاوه', 'تلاوة', 'قران', 'قرآن', 'القران', 'الشيخ', 'شیخ', 'استاد', 'قاری'].includes(t));
    const hasRtlScript = /[\u0600-\u06FF]/.test(query);
    const storefronts = hasRtlScript ? ['', 'EG', 'SA', 'TR'] : ['', 'TR'];

    const dedupeAndSort = (allItems, filterKey) => {
      const seen = new Set();
      const scored = allItems
        .filter((item) => {
          if (!item?.[filterKey]) return false;
          const yr = item.releaseDate ? String(item.releaseDate).slice(0, 4) : '';
          const normKey = `${foldDiacritics(item.artistName || '').toLowerCase().trim()}|${foldDiacritics(item.trackName || '').toLowerCase().trim()}|${yr}`;
          const key = filterKey === 'artwork600'
            ? (item.artwork600 || normKey)
            : normKey;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        })
        .map((item) => {
          const { score, matchedTokens } = scoreItunesItem(item, cleanQ, qTokens, titleHint, artistTokens, targetDurationSec);
          return { item, score, matchedTokens };
        })
        .sort((a, b) => b.score - a.score);

      const topScore = scored[0]?.score || 0;
      const minScore = topScore >= 38 ? Math.max(20, Math.round(topScore * 0.3)) : 1;
      const filtered = topScore > 0
        ? scored.filter((x) => x.matchedTokens > 0 && x.score >= minScore)
        : scored;
      return filtered.slice(0, maxResults).map((x) => x.item);
    };

    const runItunesBatch = async (queries, limit, ccList = storefronts) => {
      const tasks = [];
      for (const q of queries) {
        for (const cc of ccList) {
          const ccParam = cc ? `&country=${cc}` : '';
          tasks.push(
            fetch(`https://itunes.apple.com/search?term=${encodeURIComponent(q)}&entity=song&limit=${limit}${ccParam}`)
              .then((r) => (r.ok ? r.json() : null))
              .then((d) => (d?.results || []).map(mapItunesItem))
              .catch(() => [])
          );
        }
      }
      const chunks = await Promise.all(tasks);
      return chunks.flat();
    };

    const runMusicBrainz = async (q, limit = 10) => {
      try {
        const res = await fetch(`https://musicbrainz.org/ws/2/recording/?query=${encodeURIComponent(q)}&fmt=json&limit=${limit}`, {
          headers: { Accept: 'application/json' },
        });
        if (!res.ok) return [];
        const data = await res.json();
        return (data?.recordings || []).map(mapMusicBrainzRecording);
      } catch {
        return [];
      }
    };

    // Reciter transliteration hints (Arabic/Persian -> English) for cross-script iTunes/Deezer matching
    const RECITER_EN = [
      [['منشاوی', 'منشاوي', 'المنشاوی', 'المنشاوي', 'minshawi', 'menshavi', 'menshawi'], 'Minshawi'],
      [['شبیب', 'شبيب', 'shabeeb', 'shabib'], 'Shabeeb'],
      [['عبدالباسط', 'عبد الباسط', 'abdulbasit', 'abdul basit'], 'Abdul Basit'],
      [['حصری', 'حصري', 'الحصری', 'الحصري', 'husary', 'hosary'], 'Husary'],
      [['رفعت', 'Rifaat', 'rifaat'], 'Rifaat'],
      [['طبلاوی', 'طبلاوي', 'tablawi'], 'Tablawi'],
      [['مصطفی اسماعیل', 'مصطفى اسماعيل', 'mustafa ismail'], 'Mustafa Ismail'],
      [['عفاسی', 'عفاسي', 'alafasy', 'afasy'], 'Alafasy'],
      [['بنا', 'البنا', 'banna'], 'Mahmoud Ali Al Banna'],
      [['شحات', 'شحات محمد انور', 'shahat'], 'Shahat'],
      [['غلوش', 'ghalwash'], 'Ghalwash'],
      [['شعیشع', 'شعيشع', 'shuaishaa'], 'Shuaishaa'],
      [['سدیس', 'سديس', 'sudais'], 'Sudais'],
      [['شاطری', 'شاطري', 'shatri'], 'Shatri'],
      [['شریم', 'شريم', 'shuraim'], 'Shuraim'],
    ];

    const normHay = foldDiacritics(`${artistHint} ${query}`).toLowerCase();
    const inferredReciterEn = (RECITER_EN.find(([keys]) => keys.some((k) => normHay.includes(foldDiacritics(k).toLowerCase()))) || [])[1] || '';

    // Build smart query variants (including Arabic-script form and optional surah-stripped query)
    const variantSet = new Set(expandSearchVariants(query, 4));
    if (hasRtlScript) {
      const arQ = toArabicScript(query);
      if (arQ && arQ !== query) variantSet.add(arQ);
      // Compound recitation titles like "سوره آل عمران و طارق" -> try shorter first part too
      const compoundMatch = arQ.match(/^(.+?)\s+و\s+(.+)$/);
      if (compoundMatch && compoundMatch[1].trim().split(' ').length >= 2) {
        variantSet.add(compoundMatch[1].trim());
      }
    }
    const variants = [...variantSet].filter(Boolean).slice(0, 5);

    // Pass 1: parallel multi-source (iTunes + Deezer JSONP + MusicBrainz)
    const [itunesPool, dzPool, mbPool] = await Promise.all([
      runItunesBatch(variants, 20, storefronts),
      runDeezerJsonp(hasRtlScript ? toArabicScript(query) : query, 15),
      runMusicBrainz(query, 10),
    ]);
    let pool = itunesPool.concat(dzPool, mbPool);
    let ranked = dedupeAndSort(pool, 'trackName');

    // Pass 2: if no strong exact match, broaden to focused artist+subject, transliterated reciter & Artist-only
    const topScore = ranked.length ? scoreItunesItem(ranked[0], cleanQ, qTokens, titleHint, artistTokens).score : 0;
    const foldedTitleHint = foldDiacritics(titleHint || '').toLowerCase().trim();
    const hasExactTitle = foldedTitleHint && ranked.some((r) => foldDiacritics(r.trackName || '').toLowerCase().trim() === foldedTitleHint);
    if (!ranked.length || topScore < 60 || (foldedTitleHint && !hasExactTitle)) {
      const fallbacks = [];
      const dzFallbacks = [];
      const cleanA = String(artistHint || '').replace(/unknown artist/gi, '').trim();
      // When artist is missing/Unknown Artist (e.g. "منشاوی. حشر علق حمد"), infer the first query token as reciter
      const primaryReciterTok = artistTokArr.length
        ? toArabicScript(artistTokArr[artistTokArr.length - 1])
        : (qTokens.length >= 2 ? toArabicScript(qTokens[0]) : '');
      const subjects = subjectTokens.length
        ? subjectTokens
        : (qTokens.length >= 2 ? qTokens.slice(1) : []);

      if (primaryReciterTok && subjects.length) {
        for (const st of subjects.slice(0, 2)) {
          const pair = `${primaryReciterTok} ${toArabicScript(st)}`.trim();
          dzFallbacks.push(pair);
          fallbacks.push(pair);
        }
      }
      if (cleanA) {
        const arA = hasRtlScript ? toArabicScript(cleanA) : cleanA;
        fallbacks.push(arA || cleanA);
        dzFallbacks.push(arA || cleanA);
      } else if (primaryReciterTok) {
        fallbacks.push(primaryReciterTok);
        dzFallbacks.push(primaryReciterTok);
      }
      if (inferredReciterEn) {
        fallbacks.push(inferredReciterEn);
        dzFallbacks.push(inferredReciterEn);
      }
      if (titleHint && fallbacks.length < 4) {
        const cleanedT = String(titleHint).replace(/[_.,،/\\|()\[\]]+/g, ' ').replace(/\s+/g, ' ').trim();
        fallbacks.push(...expandSearchVariants(cleanedT, 1));
      }
      if (!fallbacks.length && qTokens.length > 1) {
        fallbacks.push(qTokens.slice(0, 2).join(' '));
      }
      const uniqueFallbacks = [...new Set(fallbacks.filter(Boolean))].slice(0, 5);
      const uniqueDzFallbacks = [...new Set(dzFallbacks.filter(Boolean))].slice(0, 4);
      if (uniqueFallbacks.length || uniqueDzFallbacks.length) {
        const [broadItunes, ...broadDzChunks] = await Promise.all([
          uniqueFallbacks.length ? runItunesBatch(uniqueFallbacks, 40, storefronts) : Promise.resolve([]),
          ...uniqueDzFallbacks.map((dq) => runDeezerJsonp(dq, 15)),
        ]);
        pool = pool.concat(broadItunes, ...broadDzChunks);
      }
    }
    return { pool, dedupeAndSort };
  };

  artFetchBtn?.addEventListener('click', async () => {
    if (!navigator.onLine) {
      showToast(t('studio.artFetchOffline'));
      return;
    }
    const qTitle = (inpTitle?.value || '').trim();
    const qArtist = (inpArtist?.value || '').trim();
    const query = [qArtist, qTitle].filter(Boolean).join(' ').trim();
    if (!query) return;

    artFetchBtn.disabled = true;
    const origTxt = artFetchBtn.textContent;
    artFetchBtn.textContent = t('studio.artFetching');
    if (artResults && artCard) {
      artCard.hidden = false;
      artResults.innerHTML = Array.from({ length: 8 }, () => '<div class="tag-art-skel-card tag-skel" aria-hidden="true"></div>').join('');
      setTagAccordion('covers');
    }
    try {
      const targetDur = Number(store.getCurrentTrack()?.duration || store.get('duration') || 0);
      const { pool, dedupeAndSort } = await searchItunesSmart(query, qArtist, qTitle, 10, targetDur);
      const items = dedupeAndSort(pool, 'artwork600');

      if (!items.length) {
        if (artResults) artResults.innerHTML = '';
        if (artCard) artCard.hidden = true;
        lastSelectedThumb = null;
        setTagAccordion('meta');
        showToast(t('studio.artFetchNone'));
        return;
      }

      if (artResults) {
        artResults.innerHTML = items.map((item) => {
          const thumb = item.artworkThumb || item.artwork600;
          const hi600 = item.artwork600;
          const hi1200 = item.artwork1200 || hi600;
          const alt = escapeHtml(`${item.artistName || ''} — ${item.trackName || ''}`);
          return `<button class="tag-art-thumb" type="button" data-url-600="${escapeHtml(hi600)}" data-url-1200="${escapeHtml(hi1200)}" title="${alt}"><img src="${escapeHtml(thumb)}" alt="${alt}" loading="lazy"></button>`;
        }).join('');
        if (artCard) artCard.hidden = false;
        // Mutually exclusive: opening Covers automatically collapses Lookup & Track metadata
        setTagAccordion('covers');
        // Automatically load the first match into the preview for instant feedback
        const firstThumb = artResults.querySelector('.tag-art-thumb');
        if (firstThumb) await applyFetchedThumb(firstThumb);
      }
    } catch {
      if (artResults) artResults.innerHTML = '';
      if (artCard) artCard.hidden = true;
      setTagAccordion('meta');
      showToast(t('studio.artFetchError'));
    } finally {
      artFetchBtn.disabled = false;
      artFetchBtn.textContent = origTxt;
    }
  });

  artResults?.addEventListener('click', (e) => {
    const thumbBtn = e.target.closest('.tag-art-thumb');
    if (thumbBtn) applyFetchedThumb(thumbBtn);
  });

  // ── Online Metadata Lookup (iTunes + Deezer JSONP + MusicBrainz) ──
  const cleanSearchQuery = (artist, title) => {
    const a = String(artist || '').replace(/unknown artist/gi, '').replace(/[_.،,;/\\|()\[\]]+/g, ' ').replace(/\s+/g, ' ').trim();
    const tt = String(title || '')
      .replace(/\.(mp3|flac|m4a|ogg|wav)$/i, '')
      .replace(/[_.،,;/\\|()\[\]]+/g, ' ')
      .replace(/\s+[-–—]+\s+/g, ' ')
      .replace(/\s*\(?(320|128|official|audio|video|lyrics?|hd|hq|flac)\)?/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!a) return tt;
    if (!tt) return a;
    const normA = foldDiacritics(a).toLowerCase();
    const normT = foldDiacritics(tt).toLowerCase();
    // Avoid duplicating artist when filename/title already includes it (e.g. "Artist_Title")
    if (normT.includes(normA)) return tt;
    return `${a} ${tt}`.trim();
  };

  let lastLookupItems = [];

  const renderLookupSkeleton = () => {
    if (!lookupResults) return;
    lookupResults.innerHTML = Array.from({ length: 4 }, () => `
      <div class="tag-lookup-skel-row" aria-hidden="true">
        <div class="tag-lookup-skel-thumb tag-skel"></div>
        <div class="tag-lookup-skel-meta">
          <div class="tag-lookup-skel-line w-lg tag-skel"></div>
          <div class="tag-lookup-skel-line w-sm tag-skel"></div>
        </div>
        <div class="tag-lookup-skel-btn tag-skel"></div>
      </div>
    `).join('');
  };

  const runMetadataLookup = async () => {
    if (!navigator.onLine) {
      showToast(t('studio.artFetchOffline'));
      return;
    }
    const qArtist = (inpArtist?.value || '').trim();
    const qTitle = (inpTitle?.value || '').trim();
    const query = (lookupInput?.value || '').trim() || cleanSearchQuery(qArtist, qTitle);
    if (!query) return;
    if (lookupInput && !lookupInput.value.trim()) lookupInput.value = query;

    if (lookupBtn) {
      lookupBtn.disabled = true;
      lookupBtn.textContent = t('studio.lookupSearching');
    }
    renderLookupSkeleton();
    setTagAccordion('lookup');
    try {
      const targetDur = Number(store.getCurrentTrack()?.duration || store.get('duration') || 0);
      const { pool, dedupeAndSort } = await searchItunesSmart(query, qArtist, qTitle, 12, targetDur);
      lastLookupItems = dedupeAndSort(pool, 'trackName');

      if (!lastLookupItems.length) {
        if (lookupResults) {
          lookupResults.innerHTML = '';
        }
        setTagAccordion('meta');
        showToast(t('studio.lookupNone'));
        return;
      }

      if (lookupResults) {
        lookupResults.innerHTML = lastLookupItems.map((item, idx) => {
          const thumb = item.artworkThumb || '';
          const year = item.releaseDate ? String(item.releaseDate).slice(0, 4) : '';
          const durStr = item.durationSec > 0 ? formatTime(item.durationSec, false) : '';
          const metaLine = [item.artistName, item.collectionName, year, durStr].filter(Boolean).join(' · ');
          const srcLabel = item.source || 'iTunes';
          return `
            <div class="tag-lookup-item">
              ${thumb ? `<img class="tag-lookup-thumb" src="${escapeHtml(thumb)}" alt="" loading="lazy" onerror="this.style.visibility='hidden'">` : `<div class="tag-lookup-thumb"></div>`}
              <div class="tag-lookup-meta">
                <div class="tag-lookup-title-row">
                  <span class="tag-lookup-title ell">${escapeHtml(item.trackName || '')}</span>
                  <span class="tag-lookup-src">${escapeHtml(srcLabel)}</span>
                </div>
                <span class="tag-lookup-sub ell">${escapeHtml(metaLine)}</span>
              </div>
              <button class="tag-lookup-apply" type="button" data-lookup-idx="${idx}">${escapeHtml(t('studio.lookupApply'))}</button>
            </div>
          `;
        }).join('');
        setTagAccordion('lookup');
      }
    } catch {
      showToast(t('studio.lookupError'));
    } finally {
      if (lookupBtn) {
        lookupBtn.disabled = false;
        lookupBtn.textContent = t('studio.lookupBtn');
      }
    }
  };

  lookupBtn?.addEventListener('click', runMetadataLookup);
  lookupInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      runMetadataLookup();
    }
  });

  lookupResults?.addEventListener('click', async (e) => {
    const applyBtn = e.target.closest('[data-lookup-idx]');
    if (!applyBtn) return;
    const item = lastLookupItems[Number(applyBtn.dataset.lookupIdx)];
    if (!item) return;

    const newTitle = item.trackName || '';
    const newArtist = item.artistName || '';
    const newAlbum = item.collectionName || '';
    const newYear = item.releaseDate ? String(item.releaseDate).slice(0, 4) : '';
    const newTrack = item.trackNumber ? String(item.trackNumber) : '';
    const newGenre = item.primaryGenreName || '';

    if (inpTitle) inpTitle.value = newTitle;
    if (inpArtist) inpArtist.value = newArtist;
    if (inpAlbum) inpAlbum.value = newAlbum;
    if (inpYear) inpYear.value = newYear;
    if (inpTrack) inpTrack.value = newTrack;
    if (inpGenre) inpGenre.value = newGenre;
    if (trackLabel) trackLabel.textContent = `${newTitle} — ${newArtist}`;

    setTagAccordion('meta');
    showToast(t('studio.lookupApplied', { title: newTitle }));

    if (item.artwork600 || item.artwork1200) {
      const targetUrl = selectedArtRes === 1200
        ? (item.artwork1200 || item.artwork600)
        : (item.artwork600 || item.artwork1200);
      const fallbackUrl = item.artwork600 || item.artworkThumb;
      pendingCover = targetUrl;
      renderArtPreview(targetUrl);
      try {
        const dataUrl = await urlToDataUrl(targetUrl);
        if (dataUrl.startsWith('data:image/')) {
          pendingCover = dataUrl;
          renderArtPreview(dataUrl);
        }
      } catch {
        try {
          const dataUrl = await urlToDataUrl(fallbackUrl);
          if (dataUrl.startsWith('data:image/')) {
            pendingCover = dataUrl;
            renderArtPreview(dataUrl);
          }
        } catch { /* keep URL preview */ }
      }
    }
  });

  const collectTagPatch = () => ({
    title: (inpTitle?.value || '').trim(),
    artist: (inpArtist?.value || '').trim() || 'Unknown Artist',
    album: (inpAlbum?.value || '').trim(),
    year: (inpYear?.value || '').trim().slice(0, 4),
    track: (inpTrack?.value || '').trim(),
    genre: (inpGenre?.value || '').trim(),
    ...(pendingCover !== undefined ? { cover: pendingCover } : {})
  });

  const saveTagsToLibrary = async () => {
    if (!targetTrackId) return null;
    const patch = collectTagPatch();
    const tracks = store.get('tracks').map((tr) =>
      tr.id === targetTrackId ? { ...tr, ...patch } : tr
    );
    store.set('tracks', tracks);
    const updated = tracks.find((tr) => tr.id === targetTrackId);
    if (updated) await db.saveTrack(updated);
    if (trackLabel && updated) trackLabel.textContent = `${updated.title} — ${updated.artist}`;
    if (updated) updateTrackInfoStrip(updated);
    bus.emit('state:currentTrackId', store.get('currentTrackId'));
    return updated;
  };

  tagSaveLibBtn?.addEventListener('click', async () => {
    const updated = await saveTagsToLibrary();
    if (updated) showToast(t('studio.tagsSavedLib'));
  });

  tagWriteFileBtn?.addEventListener('click', async () => {
    if (!targetTrackId) return;
    const updated = await saveTagsToLibrary();
    if (!updated) return;
    if ((updated.format || '').toUpperCase() !== 'MP3') {
      showToast(t('studio.embedNotMp3'));
      return;
    }
    const rawLyrics = (textarea?.value || '').trim();
    const lines = rawLyrics ? parseEditorToLines().filter((l) => !l.isMeta) : [];
    const lrcText = rawLyrics
      ? serializeToLrc(lines, { title: updated.title, artist: updated.artist, album: updated.album })
      : undefined;
    let coverForWrite = pendingCover;
    if (typeof coverForWrite === 'string' && /^https?:\/\//i.test(coverForWrite)) {
      try {
        coverForWrite = await urlToDataUrl(coverForWrite);
        pendingCover = coverForWrite;
      } catch {
        coverForWrite = undefined;
      }
    }
    try {
      const res = await embedTagsAndLyricsIntoTrackFile(
        updated,
        {
          title: updated.title,
          artist: updated.artist,
          album: updated.album,
          year: updated.year,
          track: updated.track,
          genre: updated.genre,
          coverDataUrl: coverForWrite,
          lrcText,
          parsedLines: lines,
          lang: store.get('settings').lang === 'fa' ? 'fas' : 'eng'
        },
        handlers?.memoryBlobs,
        makeWriteHooks(updated.id)
      );
      if (res.mode === 'disk') {
        showToast(t('studio.tagsWrittenDisk'));
      } else {
        showToast(res.reason ? `${t('studio.tagsDownloaded')} (${res.reason})` : t('studio.tagsDownloaded'));
      }
      pendingCover = undefined;
    } catch {
      showToast(t('studio.embedNotMp3'));
    }
  });

  const open = async (trackId = null, initialTab = 'lyrics') => {
    targetTrackId = trackId || store.get('currentTrackId');
    const track = store.get('tracks').find((tr) => tr.id === targetTrackId);
    if (!track) {
      showToast(t('studio.noTrack'));
      return;
    }

    pendingCover = undefined;
    if (trackLabel) trackLabel.textContent = `${track.title} — ${track.artist}`;
    if (inpTitle) inpTitle.value = track.title || '';
    if (inpArtist) inpArtist.value = track.artist || '';
    if (inpAlbum) inpAlbum.value = track.album || '';
    if (inpYear) inpYear.value = track.year || '';
    if (inpTrack) inpTrack.value = track.track || '';
    if (inpGenre) inpGenre.value = track.genre || '';
    if (lookupInput) lookupInput.value = cleanSearchQuery(track.artist, track.title);
    if (lookupResults) lookupResults.innerHTML = '';
    setTagAccordion('meta');
    renderArtPreview(track.cover || null);
    updateTrackInfoStrip(track);

    const existing = await db.getLyrics(track.id);
    if (existing?.raw) {
      textarea.value = existing.raw;
    } else if (track.id === store.get('currentTrackId') && store.get('lyrics')) {
      textarea.value = serializeToLrc(store.get('lyrics').lines);
    } else {
      textarea.value = '';
    }
    originalRawText = textarea.value;
    if (findBar) {
      findBar.hidden = true;
      findToggleBtn?.setAttribute('aria-expanded', 'false');
    }
    if (artResults) artResults.innerHTML = '';
    if (artCard) artCard.hidden = true;

    studioLines = parseEditorToLines();
    tapCursor = 0;
    setTapMode(false);
    switchTab(initialTab);
    modal.classList.add('open');
    requestAnimationFrame(updateTabIndicator);
    updateTransportUI();
  };

  const close = () => {
    setTapMode(false);
    modal.classList.remove('open');
  };

  textarea?.addEventListener('input', () => {
    studioLines = parseEditorToLines();
    renderPreview();
  });

  lrclibBtn?.addEventListener('click', async () => {
    if (!targetTrackId) return;
    const track = store.get('tracks').find((tr) => tr.id === targetTrackId);
    if (!track) return;
    if (!navigator.onLine) {
      showToast(t('toasts.lrclibOffline'));
      return;
    }
    lrclibBtn.disabled = true;
    const origText = lrclibBtn.textContent;
    lrclibBtn.textContent = t('studio.fetchingShort');
    try {
      const result = await fetchBestLyricsFromLrclib({
        title: (inpTitle?.value || '').trim() || track.title,
        artist: (inpArtist?.value || '').trim() || track.artist,
        album: (inpAlbum?.value || '').trim() || track.album,
        duration: track.duration
      });
      if (!result) {
        showToast(t('toasts.lrclibNotFound'));
      } else {
        textarea.value = result.raw;
        studioLines = parseEditorToLines();
        renderPreview();
        showToast(t('toasts.lrclibFound', { format: result.format === 'synced' ? t('table.synced') : t('table.plain') }));
      }
    } finally {
      lrclibBtn.disabled = false;
      lrclibBtn.textContent = origText;
    }
  });

  tapBtn?.addEventListener('click', () => {
    studioLines = parseEditorToLines();
    if (!tapMode) {
      const firstUntimed = studioLines.findIndex((l) => !l.isMeta && l.time === null);
      const firstLyric = studioLines.findIndex((l) => !l.isMeta);
      tapCursor = firstUntimed >= 0 ? firstUntimed : (firstLyric >= 0 ? firstLyric : 0);
      setTapMode(true);
    } else {
      setTapMode(false);
    }
  });

  stampBtn?.addEventListener('click', stampCurrentLine);
  undoBtn?.addEventListener('click', () => {
    const prev = retreatCursor(tapCursor);
    if (prev >= 0) {
      tapCursor = prev;
      studioLines[tapCursor].time = null;
      syncTextareaFromLines();
      renderPreview();
    }
  });

  saveBtn?.addEventListener('click', async () => {
    if (!targetTrackId) return;
    const raw = textarea.value.trim();
    const parsed = parseLyrics(raw, 'custom');
    await db.saveLyrics(targetTrackId, raw, 'custom', parsed?.format || 'plain');

    const tracks = store.get('tracks').map((tr) =>
      tr.id === targetTrackId ? { ...tr, lyricFormat: parsed?.format || null } : tr
    );
    store.set('tracks', tracks);
    const updated = tracks.find((tr) => tr.id === targetTrackId);
    if (updated) await db.saveTrack(updated);
    if (updated) updateTrackInfoStrip(updated);

    if (targetTrackId === store.get('currentTrackId')) {
      store.set('lyrics', parsed);
    }
    originalRawText = raw;
    showToast(t('studio.savedOk'));
  });

  exportBtn?.addEventListener('click', () => {
    const track = store.get('tracks').find((tr) => tr.id === targetTrackId);
    const lrc = serializeToLrc(parseEditorToLines().filter((l) => !l.isMeta), {
      title: track?.title,
      artist: track?.artist,
      album: track?.album
    });
    const blob = new Blob([lrc], { type: 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${(track?.title || 'lyrics').replace(/[\\/:*?"<>|]/g, '_')}.lrc`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    showToast(t('studio.exportedLrc'));
  });

  embedBtn?.addEventListener('click', async () => {
    if (!targetTrackId) return;
    const track = store.get('tracks').find((tr) => tr.id === targetTrackId);
    if (!track || (track.format || '').toUpperCase() !== 'MP3') {
      showToast(t('studio.embedNotMp3'));
      return;
    }
    const lines = parseEditorToLines().filter((l) => !l.isMeta);
    const translation = targetTrackId === store.get('currentTrackId') ? store.get('lyricsTranslation') : null;
    const { lines: exportLines, bilingual } = interleaveLyricsWithTranslation(lines, translation);
    const lrc = serializeToLrc(exportLines, {
      title: track.title,
      artist: track.artist,
      album: track.album
    });
    const targetLang = store.get('settings').lyricTranslateLang || 'fa';
    const langCode = bilingual
      ? (targetLang === 'fa' ? 'fas' : 'eng')
      : (store.get('settings').lang === 'fa' ? 'fas' : 'eng');
    try {
      const res = await embedLyricsIntoTrackFile(track, lrc, exportLines, langCode, handlers?.memoryBlobs, makeWriteHooks(track.id));
      const parsed = parseLyrics(lrc, 'embedded-uslt');
      await db.saveLyrics(track.id, lrc, 'embedded-uslt', parsed?.format || 'plain');
      const updatedTracks = store.get('tracks').map((tr) =>
        tr.id === track.id ? { ...tr, lyricFormat: parsed?.format || tr.lyricFormat } : tr
      );
      store.set('tracks', updatedTracks);
      const savedTrack = updatedTracks.find((tr) => tr.id === track.id);
      if (savedTrack) await db.saveTrack(savedTrack);
      if (savedTrack) updateTrackInfoStrip(savedTrack);
      if (track.id === store.get('currentTrackId') && !bilingual) {
        store.set('lyrics', parsed);
      }
      if (res.mode === 'disk') {
        showToast(t('studio.embedDiskSuccess'));
      } else {
        showToast(res.reason ? `${t('studio.embedSuccess')} (${res.reason})` : t('studio.embedSuccess'));
      }
    } catch {
      showToast(t('studio.embedNotMp3'));
    }
  });

  document.querySelectorAll('[data-action="open-lyrics-studio"]').forEach((btn) => {
    btn.addEventListener('click', () => open(store.get('currentTrackId'), 'lyrics'));
  });
  document.querySelectorAll('[data-action="close-studio"]').forEach((btn) => {
    btn.addEventListener('click', close);
  });
  let pointerDownOnBackdrop = false;
  modal?.addEventListener('pointerdown', (e) => {
    pointerDownOnBackdrop = e.target === modal;
  });
  modal?.addEventListener('click', (e) => {
    if (pointerDownOnBackdrop && e.target === modal) close();
    pointerDownOnBackdrop = false;
  });

  document.addEventListener('keydown', (e) => {
    if (!modal?.classList.contains('open')) return;
    const tag = (document.activeElement?.tagName || '').toLowerCase();
    if (tag === 'textarea' || tag === 'input' || tag === 'select') return;
    if (e.key === 'ArrowLeft') {
      if (!isEditingCurrentTrack()) return;
      e.preventDefault();
      audioEngine.seek(Math.max(0, (store.get('currentTime') || 0) - 2));
      return;
    }
    if (e.key === 'ArrowRight') {
      if (!isEditingCurrentTrack()) return;
      e.preventDefault();
      const dur = store.get('duration') || 0;
      audioEngine.seek(Math.min(dur > 0 ? dur : Infinity, (store.get('currentTime') || 0) + 2));
      return;
    }
    if (!tapMode) return;
    if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault();
      stampCurrentLine();
    } else if (e.key === 'Backspace') {
      e.preventDefault();
      undoBtn?.click();
    }
  });

  return { open, close, isOpen: () => modal.classList.contains('open') };
}
