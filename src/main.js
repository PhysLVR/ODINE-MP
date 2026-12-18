import { store } from './core/store.js';
import { bus } from './core/eventBus.js';
import { debounce, generateId, hashToPlaceholder } from './core/utils.js';
import {
  supportsNativeDirectoryPicker,
  pickNativeFolder,
  walkDirectoryHandle,
  collectDroppedEntries,
  streamImportEntries,
  resolveTrackBlob,
  embedLyricsIntoTrackFile
} from './core/importer.js';
import { t } from './i18n/index.js';
import { db } from './storage/db.js';
import { audioEngine } from './audio/engine.js';
import { createDemoTrackBlob, DEMO_LRC } from './audio/demoSynth.js';
import { parseLyrics, serializeToLrc } from './lyrics/parser.js';
import { LyricsController } from './lyrics/controller.js';
import { fetchBestLyricsFromLrclib } from './lyrics/lrclib.js';
import { translateLyricsLines, interleaveLyricsWithTranslation } from './lyrics/translator.js';
import { renderViews, bindViewEvents } from './ui/renderer.js';
import { initPlayerBar } from './ui/playerBar.js';
import { initRightPanel } from './ui/rightPanel.js';
import { initNowPlaying } from './ui/nowPlaying.js';
import { initLyricsStudio } from './ui/lyricsStudio.js';
import { initAudioLab } from './ui/audioDrawer.js';
import { initSettingsModal } from './ui/settingsModal.js';
import { showToast } from './ui/toast.js';

/**
 * ODINE — Application Bootstrap & Orchestrator
 * · Streaming, non-blocking batch importer with native File System Access API folders
 * · Auto-translation of synced/plain lyrics with IndexedDB caching
 * · One-click direct MP3 lyric embedding (writes in-place when handle is writable)
 */

// Keep session-only blobs in memory when autoSaveBlobs is disabled or handle-backed
const memoryBlobs = new Map();

let activeImportController = null;
let importHideTimer = null;

function setImportProgressUI({ open, done = 0, total = 0, text = null }) {
  const bar = document.getElementById('import-progress');
  const label = document.getElementById('import-progress-text');
  const fill = document.getElementById('import-progress-fill');
  if (!bar) return;

  if (importHideTimer) {
    clearTimeout(importHideTimer);
    importHideTimer = null;
  }

  if (!open) {
    bar.classList.remove('open');
    bar.setAttribute('aria-hidden', 'true');
    return;
  }

  bar.classList.add('open');
  bar.setAttribute('aria-hidden', 'false');
  const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 8;
  if (fill) fill.style.width = `${pct}%`;
  if (label) label.textContent = text || t('toasts.importing', { done, total });
}

async function runStreamingImport(entries) {
  if (!entries || !entries.length) return;

  // Cancel any prior import gracefully before starting a new one
  if (activeImportController) {
    activeImportController.abort();
  }
  const controller = new AbortController();
  activeImportController = controller;

  let startedPlayback = Boolean(store.get('currentTrackId'));
  const pendingTracks = [];
  let batchFlushTimer = null;
  let flushedOnce = false;

  const flushPendingTracks = () => {
    if (batchFlushTimer) {
      clearTimeout(batchFlushTimer);
      batchFlushTimer = null;
    }
    if (!pendingTracks.length) return;
    const chunk = pendingTracks.splice(0, pendingTracks.length);
    const nextTracks = [...store.get('tracks'), ...chunk];
    store.set('tracks', nextTracks);

    const q = store.get('queue');
    const qSet = new Set(q);
    let qChanged = false;
    const nextQ = [...q];
    for (const tr of chunk) {
      if (!qSet.has(tr.id)) {
        qSet.add(tr.id);
        nextQ.push(tr.id);
        qChanged = true;
      }
    }
    if (qChanged) store.set('queue', nextQ);

    if (!startedPlayback && chunk[0]) {
      startedPlayback = true;
      playTrack(chunk[0].id, false).catch(() => {});
    }
  };

  setImportProgressUI({ open: true, done: 0, total: entries.length });

  try {
    const result = await streamImportEntries(entries, {
      existingTracks: store.get('tracks'),
      autoSaveBlobs: store.get('settings').autoSaveBlobs,
      memoryBlobs,
      signal: controller.signal,
      onProgress: ({ processed, total }) => {
        setImportProgressUI({ open: true, done: processed, total });
      },
      onBatch: (batchTracks) => {
        if (!batchTracks.length) return;
        pendingTracks.push(...batchTracks);
        if (!flushedOnce) {
          flushedOnce = true;
          flushPendingTracks();
        } else if (!batchFlushTimer) {
          batchFlushTimer = setTimeout(flushPendingTracks, 450);
        }
      },
      onLrcOnly: async (rawText) => {
        const curTrack = store.getCurrentTrack();
        if (curTrack) {
          await attachLyricsToTrack(curTrack.id, rawText, 'sidecar-lrc');
          showToast(t('toasts.lrcAttached', { title: curTrack.title }));
        }
      }
    });

    flushPendingTracks();

    if (result.cancelled) {
      showToast(t('toasts.importCancelled', { count: result.imported }));
    } else if (result.imported === 0 && result.skipped > 0) {
      showToast(t('toasts.importAllSkipped', { skipped: result.skipped }));
    } else if (result.imported > 0 && result.skipped > 0) {
      showToast(t('toasts.importSkipped', { count: result.imported, skipped: result.skipped }));
    } else if (result.imported > 0) {
      showToast(t('toasts.importDone', { count: result.imported }));
    }
  } finally {
    flushPendingTracks();
    if (activeImportController === controller) {
      activeImportController = null;
      importHideTimer = setTimeout(() => setImportProgressUI({ open: false }), 1100);
    }
  }
}

async function importFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;
  const entries = files.map((file) => ({
    file,
    handle: null,
    relPath: file.webkitRelativePath || file.name
  }));
  await runStreamingImport(entries);
}

async function openNativeOrFallbackFolder(folderInput) {
  if (supportsNativeDirectoryPicker()) {
    try {
      const dirHandle = await pickNativeFolder();
      if (!dirHandle) return; // user cancelled picker

      // Show immediate scanning state while walking subdirectories lazily
      setImportProgressUI({ open: true, done: 0, total: 0, text: t('toasts.importing', { done: 0, total: '…' }) });
      const entries = [];
      for await (const rec of walkDirectoryHandle(dirHandle, dirHandle.name)) {
        entries.push(rec);
      }
      if (!entries.length) {
        setImportProgressUI({ open: false });
        return;
      }
      await runStreamingImport(entries);
      return;
    } catch {
      // Fall back to classic folder input if API throws unexpectedly
    }
  }
  folderInput?.click();
}

async function attachLyricsToTrack(trackId, rawText, source = 'sidecar-lrc') {
  const parsed = parseLyrics(rawText, source);
  await db.saveLyrics(trackId, rawText, source, parsed?.format || 'plain');
  const updated = store.get('tracks').map((tr) =>
    tr.id === trackId ? { ...tr, lyricFormat: parsed?.format || null } : tr
  );
  store.set('tracks', updated);
  const tr = updated.find((x) => x.id === trackId);
  if (tr) await db.saveTrack(tr);
  if (trackId === store.get('currentTrackId')) {
    store.set('lyricsTranslation', null);
    store.set('lyrics', parsed);
  }
}

async function fetchFromLrclib(trackId, { silent = false } = {}) {
  if (!trackId) return false;
  const track = store.get('tracks').find((tr) => tr.id === trackId);
  if (!track || track.isDemo) return false;

  if (!navigator.onLine) {
    if (!silent) showToast(t('toasts.lrclibOffline'));
    return false;
  }

  if (!silent) showToast(t('panel.fetchingLrclib'));
  const result = await fetchBestLyricsFromLrclib({
    title: track.title,
    artist: track.artist,
    album: track.album,
    duration: track.duration
  });

  if (!result) {
    if (!silent && trackId === store.get('currentTrackId')) showToast(t('toasts.lrclibNotFound'));
    return false;
  }

  // Discard toast/UI update if user already skipped past this track
  await attachLyricsToTrack(trackId, result.raw, result.source || 'lrclib');
  if (!silent && trackId === store.get('currentTrackId')) {
    showToast(t('toasts.lrclibFound', { format: result.format === 'synced' ? t('table.synced') : t('table.plain') }));
  }
  return true;
}

async function toggleTranslateLyrics() {
  const lyrics = store.get('lyrics');
  const trackId = store.get('currentTrackId');
  if (!lyrics || !lyrics.lines?.length || !trackId) {
    showToast(t('panel.noLyricsTitle'));
    return;
  }

  // Toggle off if already visible
  if (store.get('showTranslation')) {
    store.set('showTranslation', false);
    return;
  }

  // If already fetched for this track, just reveal immediately
  if (Array.isArray(store.get('lyricsTranslation')) && store.get('lyricsTranslation').length === lyrics.lines.length) {
    store.set('showTranslation', true);
    return;
  }

  const targetLang = store.get('settings').lyricTranslateLang || 'fa';
  const btns = document.querySelectorAll('[data-action="translate-lyrics"]');
  btns.forEach((b) => b.classList.add('is-loading'));
  showToast(t('panel.translating'));

  try {
    const res = await translateLyricsLines(trackId, lyrics.lines, targetLang);
    // Ensure track didn't change while translating
    if (store.get('currentTrackId') !== trackId) return;
    store.set('lyricsTranslation', res.lines);
    store.set('showTranslation', true);
  } catch (err) {
    if (err?.message === 'offline') {
      showToast(t('toasts.translateOffline'));
    } else {
      showToast(t('toasts.translateError'));
    }
  } finally {
    btns.forEach((b) => b.classList.remove('is-loading'));
  }
}

async function embedCurrentLyrics() {
  const track = store.getCurrentTrack();
  const lyrics = store.get('lyrics');
  if (!track) {
    showToast(t('studio.noTrack'));
    return;
  }
  if (!lyrics || !lyrics.lines?.length) {
    showToast(t('panel.noLyricsTitle'));
    return;
  }
  if ((track.format || '').toUpperCase() !== 'MP3') {
    showToast(t('studio.embedNotMp3'));
    return;
  }

  const translation = store.get('lyricsTranslation');
  const { lines: exportLines, bilingual } = interleaveLyricsWithTranslation(lyrics.lines, translation);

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
    let audioSnap = null;
    const isPlayingTarget = track.id === store.get('currentTrackId');
    const res = await embedLyricsIntoTrackFile(track, lrc, exportLines, langCode, memoryBlobs, {
      onBeforeWrite: () => {
        if (isPlayingTarget) audioSnap = audioEngine.captureAndReleaseSrc();
      },
      onAfterWrite: async (newBlob) => {
        if (isPlayingTarget && audioSnap) {
          const restoreBlob = newBlob || await resolveTrackBlob(track.id, memoryBlobs);
          await audioEngine.restoreAfterRelease(restoreBlob, audioSnap);
        }
      }
    });
    await db.saveLyrics(track.id, lrc, 'embedded-uslt', lyrics.format || 'plain');
    if (res.mode === 'disk') {
      showToast(t('studio.embedDiskSuccess'));
    } else {
      showToast(res.reason ? `${t('studio.embedSuccess')} (${res.reason})` : t('studio.embedSuccess'));
    }
  } catch {
    showToast(t('studio.embedNotMp3'));
  }
}

let lrclibDebounceTimer = null;
let playRequestId = 0;

async function loadLyricsForTrack(trackId, reqId) {
  if (lrclibDebounceTimer) {
    clearTimeout(lrclibDebounceTimer);
    lrclibDebounceTimer = null;
  }
  store.set('lyricsTranslation', null);
  store.set('showTranslation', false);

  const rec = await db.getLyrics(trackId);
  // Stale check: user already skipped to another track
  if (reqId !== playRequestId) return;

  if (!rec) {
    store.set('lyrics', null);
    if (store.get('settings').autoFetchLrclib !== false && navigator.onLine) {
      // Only fetch online lyrics after user settles on this track for 350ms
      lrclibDebounceTimer = setTimeout(() => {
        lrclibDebounceTimer = null;
        if (reqId === playRequestId && store.get('currentTrackId') === trackId) {
          fetchFromLrclib(trackId, { silent: true }).catch(() => {});
        }
      }, 350);
    }
    return;
  }
  if (rec.source === 'embedded-sylt') {
    try {
      store.set('lyrics', parseLyrics(JSON.parse(rec.raw), 'embedded-sylt'));
      return;
    } catch { /* fallback below */ }
  }
  store.set('lyrics', parseLyrics(rec.raw, rec.source));
}

let pendingLoadTimer = null;
let recentSaveTimer = null;
let lastPlayClickMs = 0;

async function commitTrackLoad(track, trackId, autoplay, reqId) {
  if (reqId !== playRequestId) return;

  // Start cached lyrics lookup (online LRCLIB fetch is further debounced 350ms)
  loadLyricsForTrack(trackId, reqId);

  // Resolve audio blob asynchronously — cancel if user already skipped ahead!
  let blob = await resolveTrackBlob(trackId, memoryBlobs);
  if (reqId !== playRequestId) return;

  if (!blob && track.isDemo) {
    blob = createDemoTrackBlob();
    memoryBlobs.set(trackId, blob);
  }
  if (!blob || reqId !== playRequestId) return;

  await audioEngine.transitionToBlob(blob, {
    autoplay,
    fadeOutMs: 100,
    fadeInMs: 200
  });
}

async function playTrack(trackId, autoplay = true) {
  const track = store.get('tracks').find((tr) => tr.id === trackId);
  if (!track) return;

  const nowMs = performance.now();
  const isRapidBurst = (nowMs - lastPlayClickMs) < 180;
  lastPlayClickMs = nowMs;

  const reqId = ++playRequestId;
  if (pendingLoadTimer) {
    clearTimeout(pendingLoadTimer);
    pendingLoadTimer = null;
  }

  // 1. Update UI state SYNCHRONOUSLY (0ms latency — feels like swiping pre-loaded cards!)
  store.set('activeLyricIndex', -1);
  store.set('currentTrackId', trackId);
  store.set('currentTime', 0);
  store.set('duration', track.duration || 0);

  // Add to queue if absent
  const q = store.get('queue');
  if (!q.includes(trackId)) {
    store.set('queue', [...q, trackId]);
  }

  // Update recent history in memory; debounce IndexedDB write
  const recents = [trackId, ...store.get('recentIds').filter((id) => id !== trackId)].slice(0, 12);
  store.set('recentIds', recents);
  if (recentSaveTimer) clearTimeout(recentSaveTimer);
  recentSaveTimer = setTimeout(() => {
    recentSaveTimer = null;
    db.setMeta('recentIds', recents);
  }, 500);

  // 2. Normal single click -> load immediately (0ms). Rapid burst -> coalesce 90ms so audio/IDB never thrashes!
  if (isRapidBurst) {
    pendingLoadTimer = setTimeout(() => {
      pendingLoadTimer = null;
      commitTrackLoad(track, trackId, autoplay, reqId);
    }, 90);
  } else {
    commitTrackLoad(track, trackId, autoplay, reqId);
  }
}

async function togglePlay() {
  if (!store.get('currentTrackId')) {
    const first = store.get('queue')[0] || store.get('tracks')[0]?.id;
    if (first) await playTrack(first, true);
    else await loadAndPlayDemo();
    return;
  }
  if (store.get('isPlaying')) {
    audioEngine.pause();
  } else {
    await audioEngine.play().catch(() => {});
  }
}

function nextTrack(auto = false) {
  const q = store.get('queue');
  if (!q.length) return;
  const repeat = store.get('repeat');
  const shuffle = store.get('shuffle');
  const curId = store.get('currentTrackId');

  if (auto && repeat === 'one' && curId) {
    audioEngine.seek(0);
    audioEngine.play().catch(() => {});
    return;
  }

  let idx = q.indexOf(curId);
  if (shuffle && q.length > 1) {
    let nextIdx = idx;
    while (nextIdx === idx) nextIdx = Math.floor(Math.random() * q.length);
    playTrack(q[nextIdx], true);
    return;
  }

  idx++;
  if (idx >= q.length) {
    if (repeat === 'all' || !auto) idx = 0;
    else return;
  }
  bus.emit('track:switch-dir', { dir: 1 });
  playTrack(q[idx], true);
}

function prevTrack() {
  if ((store.get('currentTime') || 0) > 3) {
    audioEngine.seek(0);
    return;
  }
  const q = store.get('queue');
  if (!q.length) return;
  let idx = q.indexOf(store.get('currentTrackId'));
  idx = idx <= 0 ? q.length - 1 : idx - 1;
  bus.emit('track:switch-dir', { dir: -1 });
  playTrack(q[idx], true);
}

function toggleShuffle() {
  store.set('shuffle', !store.get('shuffle'));
}

function cycleRepeat() {
  const modes = ['off', 'all', 'one'];
  const next = modes[(modes.indexOf(store.get('repeat')) + 1) % modes.length];
  store.set('repeat', next);
}

async function toggleFavorite(trackId) {
  const favs = new Set(store.get('favorites'));
  if (favs.has(trackId)) favs.delete(trackId);
  else favs.add(trackId);
  store.set('favorites', favs);
  await db.setMeta('favorites', Array.from(favs));
}

function setView(viewName) {
  store.set('view', viewName);
  document.querySelectorAll('.view').forEach((v) => {
    v.classList.toggle('active', v.dataset.view === viewName);
  });
  document.querySelectorAll('[data-view]').forEach((el) => {
    if (el.classList.contains('view')) return;
    const active = el.dataset.view === viewName;
    el.classList.toggle('active', active);
    el.setAttribute('aria-pressed', String(active));
  });
  const wrap = document.querySelector('.view-wrap');
  if (wrap) wrap.scrollTop = 0;
}

async function loadAndPlayDemo() {
  const demoId = 'odine_demo_01';
  const exists = store.get('tracks').find((tr) => tr.id === demoId);
  if (!exists) {
    const blob = createDemoTrackBlob();
    const track = {
      id: demoId,
      title: 'پژواک نیمه‌شب (ODINE Demo)',
      artist: 'ODINE Acoustic Engine',
      album: 'First Resonance',
      year: '2026',
      duration: 32,
      format: 'WAV',
      sampleRate: 22050,
      ph: 2,
      isDemo: true,
      lyricFormat: 'synced',
      addedAt: Date.now()
    };
    memoryBlobs.set(demoId, blob);
    await db.saveTrack(track);
    await db.saveBlob(demoId, blob);
    await db.saveLyrics(demoId, DEMO_LRC, 'demo', 'synced');
    store.set('tracks', [track, ...store.get('tracks')]);
    store.set('queue', [demoId, ...store.get('queue').filter((x) => x !== demoId)]);
    showToast(t('toasts.demoLoaded'));
  }
  await playTrack(demoId, true);
}

async function boot() {
  // 1. Load persisted settings & apply audio DSP defaults
  const s = store.loadSettings();
  audioEngine.setVolume(store.get('volume'));
  audioEngine.setEqEnabled(s.eqEnabled);
  audioEngine.setEqGains(s.eqGains);
  audioEngine.setNormalize(s.normalize);

  // 2. Initialize Lyrics sync controller
  new LyricsController();

  // 3. File inputs
  const fileInput = document.getElementById('file-input-audio');
  const folderInput = document.getElementById('file-input-folder');
  const lrcInput = document.getElementById('file-input-lrc');

  fileInput?.addEventListener('change', (e) => {
    importFiles(e.target.files);
    e.target.value = '';
  });
  folderInput?.addEventListener('change', (e) => {
    importFiles(e.target.files);
    e.target.value = '';
  });
  lrcInput?.addEventListener('change', (e) => {
    importFiles(e.target.files);
    e.target.value = '';
  });

  // Cancel button on streaming import dock
  document.getElementById('import-progress-cancel')?.addEventListener('click', () => {
    activeImportController?.abort();
  });

  // 4. Shared handlers
  const handlers = {
    memoryBlobs,
    playTrack,
    togglePlay,
    nextTrack: () => nextTrack(false),
    prevTrack,
    toggleShuffle,
    cycleRepeat,
    toggleFavorite,
    setView,
    loadAndPlayDemo,
    openFilePicker: () => fileInput?.click(),
    openFolderPicker: () => openNativeOrFallbackFolder(folderInput),
    openLrcPicker: () => lrcInput?.click(),
    openLyricsStudio: (id) => lyricsStudio.open(id),
    fetchFromLrclib: (id) => fetchFromLrclib(id, { silent: false }),
    toggleTranslateLyrics,
    embedCurrentLyrics
  };

  // 5. Initialize UI Modules
  const settingsModal = initSettingsModal();
  const nowPlaying = initNowPlaying();
  const lyricsStudio = initLyricsStudio(handlers);
  const audioLab = initAudioLab();
  initPlayerBar(handlers);
  initRightPanel(handlers);
  bindViewEvents(handlers);

  // 6. Wire topnav, sidebar & mobile bottom nav actions
  document.querySelectorAll('[data-view]').forEach((el) => {
    if (el.classList.contains('view')) return;
    el.addEventListener('click', () => {
      if (el.dataset.view === 'playlists') store.set('activePlaylistId', null);
      setView(el.dataset.view);
      if (window.innerWidth <= 820) {
        const ws = document.querySelector('.workspace');
        if (ws?.classList.contains('panel-open')) {
          ws.classList.remove('panel-open');
          store.set('panel', null);
          document.querySelectorAll('[data-action="toggle-panel"]').forEach((b) => {
            b.classList.remove('on');
            b.setAttribute('aria-pressed', 'false');
          });
        }
      }
    });
  });

  document.querySelectorAll('[data-action="import-files"]').forEach((el) => {
    el.addEventListener('click', () => fileInput?.click());
  });
  document.querySelectorAll('[data-action="import-folder"]').forEach((el) => {
    el.addEventListener('click', () => openNativeOrFallbackFolder(folderInput));
  });
  document.querySelectorAll('[data-action="translate-lyrics"]').forEach((el) => {
    el.addEventListener('click', () => toggleTranslateLyrics());
  });
  document.querySelectorAll('[data-action="embed-lyrics"]').forEach((el) => {
    el.addEventListener('click', () => embedCurrentLyrics());
  });
  document.querySelectorAll('[data-action="shuffle-all"]').forEach((el) => {
    el.addEventListener('click', () => {
      const tracks = store.get('tracks');
      if (!tracks.length) return;
      const shuffled = [...tracks].sort(() => Math.random() - 0.5).map((tr) => tr.id);
      store.set('queue', shuffled);
      store.set('shuffle', true);
      playTrack(shuffled[0], true);
    });
  });
  document.querySelectorAll('[data-action="new-playlist"]').forEach((el) => {
    el.addEventListener('click', async () => {
      const name = prompt(t('prompts.newPlaylist'), t('prompts.defaultPlaylist'));
      if (!name || !name.trim()) return;
      const pl = {
        id: generateId('pl'),
        name: name.trim(),
        trackIds: store.get('currentTrackId') ? [store.get('currentTrackId')] : [],
        ph: hashToPlaceholder(name)
      };
      await db.savePlaylist(pl);
      store.set('playlists', [...store.get('playlists'), pl]);
      showToast(t('toasts.playlistCreated', { name: pl.name }));
    });
  });

  // Sort select & List/Collage view mode toggle
  const sortSelect = document.getElementById('songs-sort-select');
  sortSelect?.addEventListener('change', (e) => {
    store.set('sortBy', e.target.value);
  });
  document.querySelectorAll('[data-songs-vm]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.songsVm === 'collage' ? 'collage' : 'list';
      store.updateSettings({ songsViewMode: mode });
      renderViews();
    });
  });

  // Search input
  const searchInput = document.getElementById('search-input');
  searchInput?.addEventListener('input', debounce((e) => {
    store.set('searchQuery', e.target.value);
    if (store.get('view') === 'home' && e.target.value.trim()) {
      setView('songs');
    }
  }, 140));

  // Drag & Drop anywhere on window (with native folder traversal!)
  const dropOverlay = document.getElementById('drop-overlay');
  let dragCounter = 0;
  window.addEventListener('dragenter', (e) => {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
    dragCounter++;
    dropOverlay?.classList.add('active');
  });
  window.addEventListener('dragover', (e) => {
    if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
  });
  window.addEventListener('dragleave', () => {
    dragCounter = Math.max(0, dragCounter - 1);
    if (dragCounter === 0) dropOverlay?.classList.remove('active');
  });
  window.addEventListener('drop', async (e) => {
    e.preventDefault();
    dragCounter = 0;
    dropOverlay?.classList.remove('active');
    if (e.dataTransfer?.items?.length || e.dataTransfer?.files?.length) {
      const entries = await collectDroppedEntries(e.dataTransfer);
      if (entries.length) await runStreamingImport(entries);
    }
  });

  // Audio playback events -> store
  bus.on('audio:play', () => store.set('isPlaying', true));
  bus.on('audio:pause', () => store.set('isPlaying', false));
  bus.on('audio:ended', () => nextTrack(true));
  bus.on('audio:loaded', ({ duration }) => {
    const curId = store.get('currentTrackId');
    if (!curId || !Number.isFinite(duration) || duration <= 0) return;
    const tracks = store.get('tracks');
    const tr = tracks.find((t) => t.id === curId);
    if (tr && (!tr.duration || Math.abs(tr.duration - duration) > 1)) {
      const updated = tracks.map((x) => (x.id === curId ? { ...x, duration } : x));
      store.set('tracks', updated);
      const saved = updated.find((x) => x.id === curId);
      if (saved) db.saveTrack(saved).catch(() => {});
    }
  });

  // Custom native context menu
  const ctxMenu = document.getElementById('ctx-menu');
  const closeCtxMenu = () => {
    if (!ctxMenu) return;
    ctxMenu.classList.remove('open');
    ctxMenu.setAttribute('aria-hidden', 'true');
  };

  const openTrackCtxMenu = (trackId, clientX, clientY) => {
    if (!ctxMenu) return;
    const isFav = store.get('favorites').has(trackId);
    ctxMenu.innerHTML = `
      <button class="ctx-item" type="button" data-ctx="play">
        <svg class="icon" aria-hidden="true"><use href="#i-play"/></svg>
        <span>${t('player.play')}</span>
      </button>
      <button class="ctx-item" type="button" data-ctx="queue">
        <svg class="icon" aria-hidden="true"><use href="#i-queue"/></svg>
        <span>${t('table.addToQueue')}</span>
      </button>
      <button class="ctx-item" type="button" data-ctx="fav">
        <svg class="icon" aria-hidden="true"><use href="#i-heart"/></svg>
        <span>${t('table.favorite')}${isFav ? ' ✓' : ''}</span>
      </button>
      <button class="ctx-item" type="button" data-ctx="lyrics">
        <svg class="icon" aria-hidden="true"><use href="#i-lyrics"/></svg>
        <span>${t('table.editLyrics')}</span>
      </button>
      <div class="ctx-sep"></div>
      <button class="ctx-item danger" type="button" data-ctx="remove">
        <svg class="icon" aria-hidden="true"><use href="#i-trash"/></svg>
        <span>${t('table.removeTrack')}</span>
      </button>
    `;
    ctxMenu.dataset.trackId = trackId;
    ctxMenu.classList.add('open');
    ctxMenu.setAttribute('aria-hidden', 'false');

    const rect = ctxMenu.getBoundingClientRect();
    const x = Math.min(clientX, window.innerWidth - rect.width - 12);
    const y = Math.min(clientY, window.innerHeight - rect.height - 12);
    ctxMenu.style.left = `${Math.max(8, x)}px`;
    ctxMenu.style.top = `${Math.max(8, y)}px`;
  };

  ctxMenu?.addEventListener('click', async (e) => {
    const item = e.target.closest('[data-ctx]');
    if (!item) return;
    const trackId = ctxMenu.dataset.trackId;
    const action = item.dataset.ctx;
    closeCtxMenu();
    if (!trackId) return;

    if (action === 'play') {
      await playTrack(trackId, true);
    } else if (action === 'queue') {
      const q = store.get('queue');
      if (!q.includes(trackId)) {
        store.set('queue', [...q, trackId]);
      }
      showToast(t('toasts.addedQueue'));
    } else if (action === 'fav') {
      await toggleFavorite(trackId);
    } else if (action === 'lyrics') {
      lyricsStudio.open(trackId);
    } else if (action === 'remove') {
      await db.deleteTrack(trackId);
      memoryBlobs.delete(trackId);
      const tracks = store.get('tracks').filter((tr) => tr.id !== trackId);
      store.set('tracks', tracks);
      store.set('queue', store.get('queue').filter((id) => id !== trackId));
      if (store.get('currentTrackId') === trackId) {
        audioEngine.pause();
        store.set('currentTrackId', null);
        store.set('lyrics', null);
        store.set('lyricsTranslation', null);
        store.set('showTranslation', false);
      }
    }
  });

  document.addEventListener('contextmenu', (e) => {
    const tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea') return;
    e.preventDefault();
    const trackEl = e.target.closest('[data-track-id]');
    if (trackEl?.dataset.trackId) {
      openTrackCtxMenu(trackEl.dataset.trackId, e.clientX, e.clientY);
    } else {
      closeCtxMenu();
    }
  });

  document.addEventListener('pointerdown', (e) => {
    if (ctxMenu && !ctxMenu.contains(e.target)) closeCtxMenu();
  });
  window.addEventListener('resize', closeCtxMenu);
  window.addEventListener('blur', closeCtxMenu);

  // Keyboard shortcuts
  document.addEventListener('keydown', (e) => {
    const tag = (e.target.tagName || '').toLowerCase();
    const isTyping = tag === 'input' || tag === 'textarea' || tag === 'select';

    if (e.key === 'Escape') {
      if (ctxMenu?.classList.contains('open')) { closeCtxMenu(); return; }
      if (lyricsStudio.isOpen()) { lyricsStudio.close(); return; }
      if (audioLab.isOpen()) { audioLab.close(); return; }
      if (nowPlaying.isOpen()) { nowPlaying.close(); return; }
      if (settingsModal.isOpen()) { settingsModal.close(); return; }
      const ws = document.querySelector('.workspace');
      if (ws?.classList.contains('panel-open')) {
        ws.classList.remove('panel-open');
        store.set('panel', null);
      }
      return;
    }

    if (isTyping || lyricsStudio.isOpen()) return;

    if (e.code === 'Space') {
      e.preventDefault();
      togglePlay();
    } else if (e.key === 'ArrowRight') {
      audioEngine.seek((store.get('currentTime') || 0) + 5);
    } else if (e.key === 'ArrowLeft') {
      audioEngine.seek((store.get('currentTime') || 0) - 5);
    }
  });

  // 7. Hydrate library & exact playback state from IndexedDB
  const [tracks, playlists, favArr, recentArr, playbackState] = await Promise.all([
    db.getAllTracks(),
    db.getAllPlaylists(),
    db.getMeta('favorites', []),
    db.getMeta('recentIds', []),
    db.getMeta('playbackState', null)
  ]);

  const safeTracks = tracks || [];
  const validIds = new Set(safeTracks.map((tr) => tr.id));
  const safeRecents = (recentArr || []).filter((id) => validIds.has(id));

  store.set('favorites', new Set((favArr || []).filter((id) => validIds.has(id))));
  store.set('recentIds', safeRecents);
  store.set('playlists', playlists || []);
  store.set('tracks', safeTracks);

  // Restore exact queue order (keeping valid tracks & appending any newly added ones)
  let restoredQueue = [];
  if (Array.isArray(playbackState?.queue) && playbackState.queue.length) {
    const seen = new Set();
    for (const id of playbackState.queue) {
      if (validIds.has(id) && !seen.has(id)) {
        seen.add(id);
        restoredQueue.push(id);
      }
    }
    for (const tr of safeTracks) {
      if (!seen.has(tr.id)) restoredQueue.push(tr.id);
    }
  } else {
    restoredQueue = safeTracks.map((tr) => tr.id);
  }
  store.set('queue', restoredQueue);

  // Restore last active track & position WITHOUT overwriting recentIds history!
  const restoreTrackId =
    playbackState?.trackId && validIds.has(playbackState.trackId)
      ? playbackState.trackId
      : (safeRecents[0] && validIds.has(safeRecents[0]) ? safeRecents[0] : (safeTracks[0]?.id || null));

  if (restoreTrackId) {
    const tr = safeTracks.find((x) => x.id === restoreTrackId);
    const savedTime = Number(playbackState?.currentTime) || 0;
    const reqId = ++playRequestId;
    store.set('activeLyricIndex', -1);
    store.set('currentTrackId', restoreTrackId);
    store.set('currentTime', savedTime > 0 ? savedTime : 0);
    store.set('duration', tr?.duration || 0);
    loadLyricsForTrack(restoreTrackId, reqId);
    resolveTrackBlob(restoreTrackId, memoryBlobs).then((blob) => {
      if (!blob && tr?.isDemo) {
        blob = createDemoTrackBlob();
        memoryBlobs.set(restoreTrackId, blob);
      }
      if (!blob || reqId !== playRequestId) return;
      audioEngine.loadBlob(blob);
      if (savedTime > 0 && tr?.duration && savedTime < tr.duration - 1) {
        audioEngine.audio.addEventListener('loadedmetadata', () => {
          try { audioEngine.audio.currentTime = savedTime; } catch { /* ignore */ }
        }, { once: true });
      }
    }).catch(() => {});
  }

  // Smoothly dismiss the instant boot skeleton now that locale, theme & tracks are ready
  requestAnimationFrame(() => {
    delete document.documentElement.dataset.booting;
    const skel = document.getElementById('app-boot-skeleton');
    if (skel) setTimeout(() => skel.remove(), 340);
  });

  // Persist playback state & position smoothly (throttled + on tab close)
  let lastSavedPosMs = 0;
  const persistPlaybackState = () => {
    const trackId = store.get('currentTrackId');
    if (!trackId) return;
    db.setMeta('playbackState', {
      trackId,
      currentTime: store.get('currentTime') || 0,
      queue: store.get('queue') || []
    }).catch(() => {});
  };
  bus.on('audio:timeupdate', () => {
    const now = Date.now();
    if (now - lastSavedPosMs > 2000) {
      lastSavedPosMs = now;
      persistPlaybackState();
    }
  });
  bus.on('state:currentTrackId', persistPlaybackState);
  bus.on('state:queue', persistPlaybackState);
  window.addEventListener('beforeunload', persistPlaybackState);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') persistPlaybackState();
  });

  renderViews();

  // 8. Register Service Worker for offline PWA
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

document.addEventListener('DOMContentLoaded', boot);
