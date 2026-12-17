import { store } from './core/store.js';
import { bus } from './core/eventBus.js';
import { debounce, generateId, hashToPlaceholder, stripExtension } from './core/utils.js';
import { t } from './i18n/index.js';
import { db } from './storage/db.js';
import { audioEngine } from './audio/engine.js';
import { parseAudioFileTags } from './audio/tags.js';
import { createDemoTrackBlob, DEMO_LRC } from './audio/demoSynth.js';
import { parseLyrics } from './lyrics/parser.js';
import { LyricsController } from './lyrics/controller.js';
import { fetchBestLyricsFromLrclib } from './lyrics/lrclib.js';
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
 */

const AUDIO_EXT_RE = /\.(mp3|flac|ogg|opus|wav|m4a|aac|webm)$/i;
const LRC_EXT_RE = /\.lrc$/i;

// Keep session-only blobs in memory when autoSaveBlobs is disabled
const memoryBlobs = new Map();

async function getTrackDuration(blob) {
  return new Promise((resolve) => {
    const temp = new Audio();
    const url = URL.createObjectURL(blob);
    const cleanup = (dur) => {
      URL.revokeObjectURL(url);
      resolve(Number.isFinite(dur) ? dur : 0);
    };
    temp.addEventListener('loadedmetadata', () => cleanup(temp.duration));
    temp.addEventListener('error', () => cleanup(0));
    temp.src = url;
  });
}

async function importFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;

  const audioFiles = files.filter((f) => f.type.startsWith('audio/') || AUDIO_EXT_RE.test(f.name));
  const lrcFiles = files.filter((f) => LRC_EXT_RE.test(f.name));

  const lrcByBase = new Map();
  for (const lrcFile of lrcFiles) {
    const base = stripExtension(lrcFile.name).toLowerCase();
    lrcByBase.set(base, await lrcFile.text());
  }

  // If user dropped ONLY an .lrc file and a track is playing, attach it directly
  if (!audioFiles.length && lrcFiles.length) {
    const curTrack = store.getCurrentTrack();
    if (curTrack) {
      const text = await lrcFiles[0].text();
      await attachLyricsToTrack(curTrack.id, text, 'sidecar-lrc');
      showToast(t('toasts.lrcAttached', { title: curTrack.title }));
    }
    return;
  }

  const autoSave = store.get('settings').autoSaveBlobs;
  const newTracks = [];

  for (const file of audioFiles) {
    const tags = await parseAudioFileTags(file).catch(() => ({}));
    const duration = await getTrackDuration(file);
    const baseName = stripExtension(file.name);
    const id = generateId('trk');

    // Priority: sidecar .lrc > embedded SYLT > FLAC SYNCEDLYRICS > embedded USLT
    let rawLyrics = null;
    let lyricSource = null;
    let parsedLyrics = null;

    if (lrcByBase.has(baseName.toLowerCase())) {
      rawLyrics = lrcByBase.get(baseName.toLowerCase());
      lyricSource = 'sidecar-lrc';
      parsedLyrics = parseLyrics(rawLyrics, lyricSource);
    } else if (tags.sylt && tags.sylt.length) {
      lyricSource = 'embedded-sylt';
      parsedLyrics = parseLyrics(tags.sylt, lyricSource);
      rawLyrics = JSON.stringify(tags.sylt);
    } else if (tags.syncedLyrics) {
      rawLyrics = tags.syncedLyrics;
      lyricSource = 'embedded-flac';
      parsedLyrics = parseLyrics(rawLyrics, lyricSource);
    } else if (tags.uslt) {
      rawLyrics = tags.uslt;
      lyricSource = tags.format === 'FLAC' ? 'embedded-flac' : 'embedded-uslt';
      parsedLyrics = parseLyrics(rawLyrics, lyricSource);
    }

    const track = {
      id,
      title: tags.title || baseName,
      artist: tags.artist || 'Unknown Artist',
      album: tags.album || '',
      year: tags.year || '',
      duration,
      format: tags.format || file.name.split('.').pop().toUpperCase(),
      sampleRate: tags.sampleRate || 0,
      cover: tags.cover || null,
      ph: hashToPlaceholder(tags.title || baseName),
      lyricFormat: parsedLyrics?.format || null,
      addedAt: Date.now()
    };

    await db.saveTrack(track);
    if (autoSave) {
      await db.saveBlob(id, file);
    } else {
      memoryBlobs.set(id, file);
    }
    if (parsedLyrics && rawLyrics) {
      await db.saveLyrics(id, rawLyrics, lyricSource, parsedLyrics.format);
    }
    newTracks.push(track);
  }

  if (newTracks.length) {
    const allTracks = [...store.get('tracks'), ...newTracks];
    store.set('tracks', allTracks);
    const q = [...store.get('queue')];
    for (const tr of newTracks) {
      if (!q.includes(tr.id)) q.push(tr.id);
    }
    store.set('queue', q);
    showToast(t('toasts.imported', { count: newTracks.length }));

    if (!store.get('currentTrackId')) {
      await playTrack(newTracks[0].id);
    }
  }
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
    if (!silent) showToast(t('toasts.lrclibNotFound'));
    return false;
  }

  await attachLyricsToTrack(trackId, result.raw, 'lrclib');
  showToast(t('toasts.lrclibFound', { format: result.format === 'synced' ? t('table.synced') : t('table.plain') }));
  return true;
}

async function loadLyricsForTrack(trackId) {
  const rec = await db.getLyrics(trackId);
  if (!rec) {
    store.set('lyrics', null);
    if (store.get('settings').autoFetchLrclib !== false && navigator.onLine) {
      fetchFromLrclib(trackId, { silent: true }).catch(() => {});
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

async function playTrack(trackId, autoplay = true) {
  const track = store.get('tracks').find((tr) => tr.id === trackId);
  if (!track) return;

  let blob = memoryBlobs.get(trackId) || await db.getBlob(trackId);
  if (!blob && track.isDemo) {
    blob = createDemoTrackBlob();
    memoryBlobs.set(trackId, blob);
  }
  if (!blob) return;

  store.set('currentTrackId', trackId);
  store.set('currentTime', 0);
  store.set('duration', track.duration || 0);

  // Add to queue if absent
  const q = store.get('queue');
  if (!q.includes(trackId)) {
    store.set('queue', [...q, trackId]);
  }

  // Update recent history
  const recents = [trackId, ...store.get('recentIds').filter((id) => id !== trackId)].slice(0, 12);
  store.set('recentIds', recents);
  db.setMeta('recentIds', recents);

  // Run lyrics lookup in parallel with the classy audio fade-out/swap/fade-in
  const lyricsPromise = loadLyricsForTrack(trackId);
  await audioEngine.transitionToBlob(blob, {
    autoplay,
    fadeOutMs: 260,
    fadeInMs: 380
  });
  await lyricsPromise;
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
      ph: 1,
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

  // 4. Shared handlers
  const handlers = {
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
    openFolderPicker: () => folderInput?.click(),
    openLrcPicker: () => lrcInput?.click(),
    openLyricsStudio: (id) => lyricsStudio.open(id),
    fetchFromLrclib: (id) => fetchFromLrclib(id, { silent: false })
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
      // On mobile, close slide-up lyrics/queue sheet when navigating to a view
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
    el.addEventListener('click', () => folderInput?.click());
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

  // Sort select
  const sortSelect = document.getElementById('songs-sort-select');
  sortSelect?.addEventListener('change', (e) => {
    store.set('sortBy', e.target.value);
  });

  // Search input
  const searchInput = document.getElementById('search-input');
  searchInput?.addEventListener('input', debounce((e) => {
    store.set('searchQuery', e.target.value);
    if (store.get('view') === 'home' && e.target.value.trim()) {
      setView('songs');
    }
  }, 140));

  // Drag & Drop anywhere on window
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
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    dragCounter = 0;
    dropOverlay?.classList.remove('active');
    if (e.dataTransfer?.files?.length) {
      importFiles(e.dataTransfer.files);
    }
  });

  // Audio playback events -> store
  bus.on('audio:play', () => store.set('isPlaying', true));
  bus.on('audio:pause', () => store.set('isPlaying', false));
  bus.on('audio:ended', () => nextTrack(true));

  // Custom native context menu & disable default browser right-click menu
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

  // 7. Hydrate library from IndexedDB
  const [tracks, playlists, favArr, recentArr] = await Promise.all([
    db.getAllTracks(),
    db.getAllPlaylists(),
    db.getMeta('favorites', []),
    db.getMeta('recentIds', [])
  ]);

  store.set('favorites', new Set(favArr || []));
  store.set('recentIds', recentArr || []);
  store.set('playlists', playlists || []);
  store.set('tracks', tracks || []);
  store.set('queue', (tracks || []).map((tr) => tr.id));

  if (tracks && tracks.length) {
    await playTrack(tracks[0].id, false);
  }

  renderViews();

  // 8. Register Service Worker for offline PWA
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

document.addEventListener('DOMContentLoaded', boot);
