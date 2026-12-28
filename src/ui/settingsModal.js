import { store } from '../core/store.js';
import { bus } from '../core/eventBus.js';
import { setLocale, setPersianDigits, t } from '../i18n/index.js';
import { getEmptyCoverMarkup } from './icons.js';
import { audioEngine } from '../audio/engine.js';
import { db } from '../storage/db.js';
import { showToast } from './toast.js';
import {
  inspectLibraryHandles,
  requestLibraryWritePermission,
  inspectFolderSources,
  toggleFolderAutoSync,
} from '../core/importer.js';
import { WALLPAPERS, applyWallpaper, saveCustomWallpaper, hasCustomWallpaper } from './wallpapers.js';
import { EQ_FREQUENCIES, EQ_PRESETS } from '../audio/dsp/eqNode.js';
import { setArtistPhotosBulk } from '../core/artistPhotos.js';
import { getInstallState, promptInstall, onInstallChange, isIOSDevice, isAndroidDevice } from '../pwa.js';

/**
 * ODINE — Horizontal Tabbed Settings Modal
 * Categories: Appearance | Playback | Lyrics | Library & PWA
 */
export function initSettingsModal(handlers = {}) {
  const modal = document.getElementById('settings-modal');
  const root = document.documentElement;
  const mqDark = window.matchMedia('(prefers-color-scheme: dark)');
  const mqReduce = window.matchMedia('(prefers-reduced-motion: reduce)');
  let returnFocus = null;

  const langSel = document.getElementById('set-lang');
  const faDigitsRow = document.getElementById('set-row-fa-digits');
  const faDigitsSw = document.getElementById('set-fa-digits');
  const themeSel = document.getElementById('set-theme');
  const accentSel = document.getElementById('set-accent');
  const emptyCoverSel = document.getElementById('set-empty-cover');
  const motionSw = document.getElementById('set-motion');
  const normSw = document.getElementById('set-normalize');
  const autoLrclibSw = document.getElementById('set-auto-lrclib');
  const autoScrollSw = document.getElementById('set-autoscroll');
  const lyrSizeSel = document.getElementById('set-lyr-size');
  const translateLangSel = document.getElementById('set-translate-lang');
  const offsetInput = document.getElementById('set-offset');
  const saveBlobsSw = document.getElementById('set-save-blobs');
  const clearBtn = document.getElementById('btn-clear-library');
  const permBtn = document.getElementById('btn-request-write-perm');
  const permStatus = document.getElementById('set-write-perm-status');

  const renderPermStatus = (summary) => {
    if (!permStatus) return;
    permStatus.classList.remove('is-ok', 'is-warn');
    if (!summary || !summary.supported) {
      permStatus.textContent = t('settings.writePermUnsupported');
      if (permBtn) permBtn.disabled = true;
      return;
    }
    if (summary.totalHandles === 0) {
      permStatus.textContent = t('settings.writePermNone');
      if (permBtn) permBtn.disabled = true;
      return;
    }
    if (summary.pendingCount === 0) {
      permStatus.textContent = t('settings.writePermGrantedAll', { count: summary.writableCount });
      permStatus.classList.add('is-ok');
      if (permBtn) permBtn.disabled = true;
    } else {
      permStatus.textContent = t('settings.writePermPartial', {
        writable: summary.writableCount,
        total: summary.totalHandles,
        pending: summary.pendingCount
      });
      permStatus.classList.add('is-warn');
      if (permBtn) permBtn.disabled = false;
    }
  };

  const refreshPermStatus = async () => {
    if (!permStatus) return;
    permStatus.classList.remove('is-ok', 'is-warn');
    permStatus.textContent = t('settings.writePermChecking');
    const summary = await inspectLibraryHandles().catch(() => null);
    renderPermStatus(summary);
  };

  const tabs = modal?.querySelectorAll('.set-tab') || [];
  const panes = modal?.querySelectorAll('.set-pane') || [];

  const switchTab = (tabName, activeTopTab = null) => {
    const highlightTab = activeTopTab || tabName.split('-')[0];
    tabs.forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.setTab === highlightTab);
    });
    panes.forEach((pane) => {
      pane.classList.toggle('active', pane.dataset.setPane === tabName);
    });
    if (tabName === 'library' || tabName === 'library-permissions') refreshPermStatus();
    if (tabName === 'library' || tabName === 'library-folders') {
      if (typeof renderFoldersManager === 'function') renderFoldersManager();
    }
  };

  tabs.forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.setTab));
  });
  modal?.querySelectorAll('[data-set-goto]').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.setGoto));
  });
  modal?.querySelectorAll('[data-set-back]').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.setBack));
  });

  const applyTheme = (mode) => {
    root.dataset.theme = mode === 'system' ? (mqDark.matches ? 'dark' : 'light') : mode;
  };
  const applyMotion = (mode) => {
    const reduced = mode === 'reduced' || (mode === 'auto' && mqReduce.matches);
    root.dataset.motion = reduced ? 'reduced' : 'full';
  };

  const applyAll = () => {
    const s = store.get('settings');
    applyTheme(s.theme);
    root.dataset.accent = s.accent;
    root.dataset.emptyCover = s.emptyCoverStyle || 'aurora';
    root.dataset.lyricSize = s.lyricSize;
    applyMotion(s.motion);
    setPersianDigits(s.persianDigits);
    setLocale(s.lang, s.persianDigits);

    if (faDigitsRow) {
      faDigitsRow.classList.toggle('is-hidden', s.lang !== 'fa');
    }

    if (langSel) langSel.value = s.lang;
    if (faDigitsSw) faDigitsSw.setAttribute('aria-checked', String(s.persianDigits));
    if (themeSel) themeSel.value = s.theme;
    if (accentSel) accentSel.value = s.accent;
    if (emptyCoverSel) emptyCoverSel.value = s.emptyCoverStyle || 'aurora';
    if (motionSw) motionSw.setAttribute('aria-checked', String(s.motion === 'reduced'));
    if (normSw) normSw.setAttribute('aria-checked', String(s.normalize));
    if (autoLrclibSw) autoLrclibSw.setAttribute('aria-checked', String(s.autoFetchLrclib !== false));
    if (autoScrollSw) autoScrollSw.setAttribute('aria-checked', String(s.autoScrollLyrics));
    if (lyrSizeSel) lyrSizeSel.value = s.lyricSize;
    if (translateLangSel) translateLangSel.value = s.lyricTranslateLang || 'fa';
    if (offsetInput) offsetInput.value = String(s.lyricOffsetMs || 0);
    if (saveBlobsSw) saveBlobsSw.setAttribute('aria-checked', String(s.autoSaveBlobs));

    document.querySelectorAll('.lang-toggle').forEach((btn) => {
      btn.textContent = s.lang === 'fa' ? 'EN' : 'فا';
    });
    if (typeof syncMiniPlayerSwitches === 'function') syncMiniPlayerSwitches();
    if (typeof renderSettingsEq === 'function') renderSettingsEq();
    if (typeof renderWallGrid === 'function') renderWallGrid();
  };

  // Mini Player optional button switches & auto-open toggle
  const mpSwitches = modal?.querySelectorAll('[data-mp-opt]') || [];
  const mpAutoOpenSw = document.getElementById('set-mp-auto-open');
  const mpCountLabel = document.getElementById('set-mp-count-label');
  const getMpButtons = () => ({
    collapse: true,
    lyrics: true,
    volume: true,
    shuffle: true,
    repeat: true,
    ...(store.get('settings').miniPlayerButtons || {})
  });
  const syncMiniPlayerSwitches = () => {
    const opts = getMpButtons();
    let enabled = 0;
    mpSwitches.forEach((sw) => {
      const key = sw.dataset.mpOpt;
      const isOn = opts[key] !== false;
      if (isOn) enabled++;
      sw.setAttribute('aria-checked', String(isOn));
    });
    if (mpAutoOpenSw) {
      mpAutoOpenSw.setAttribute('aria-checked', String(store.get('settings').miniPlayerAutoOpen !== false));
    }
    if (mpCountLabel) {
      mpCountLabel.textContent = t('miniPlayer.buttonCount', { count: enabled });
    }
  };
  mpAutoOpenSw?.addEventListener('click', () => {
    const next = !(store.get('settings').miniPlayerAutoOpen !== false);
    store.updateSettings({ miniPlayerAutoOpen: next });
    mpAutoOpenSw.setAttribute('aria-checked', String(next));
  });
  mpSwitches.forEach((sw) => {
    sw.addEventListener('click', () => {
      const key = sw.dataset.mpOpt;
      const current = getMpButtons();
      const next = { ...current, [key]: !(current[key] !== false) };
      store.updateSettings({ miniPlayerButtons: next });
      syncMiniPlayerSwitches();
    });
  });

  // ── PWA Install ──
  const installBtn = document.getElementById('btn-install-app');
  const installStatus = document.getElementById('set-install-status');
  const renderInstallState = () => {
    if (!installStatus || !installBtn) return;
    const { installed, canPrompt } = getInstallState();
    installStatus.classList.remove('is-ok', 'is-warn');
    if (installed) {
      installStatus.textContent = t('settings.installInstalled');
      installStatus.classList.add('is-ok');
      installBtn.disabled = true;
    } else if (isIOSDevice()) {
      installStatus.textContent = t('settings.installIos');
      installBtn.disabled = true;
    } else if (canPrompt) {
      installStatus.textContent = t('settings.installReady');
      installStatus.classList.add('is-ok');
      installBtn.disabled = false;
    } else {
      installStatus.textContent = isAndroidDevice()
        ? `${t('settings.installUnavailable')} ${t('settings.installGuide')}`
        : t('settings.installUnavailable');
      installStatus.classList.add('is-warn');
      installBtn.disabled = false;
    }
  };
  installBtn?.addEventListener('click', async () => {
    const res = await promptInstall();
    if (res.outcome === 'accepted') {
      showToast(t('settings.installInstalled'));
    } else if (res.outcome === 'dismissed') {
      showToast(t('settings.installDismissed'));
    } else if (res.outcome === 'unavailable') {
      showToast(t('settings.installUnavailable'));
    } else if (res.outcome === 'error') {
      showToast(t('settings.installFailed'));
    }
    renderInstallState();
  });
  onInstallChange(renderInstallState);
  renderInstallState();

  const open = (trigger) => {
    returnFocus = trigger || null;
    modal.classList.add('open');
    refreshPermStatus();
    if (typeof renderFoldersManager === 'function') renderFoldersManager();
    renderInstallState();
    const closeBtn = modal.querySelector('[data-action="close-settings"]');
    if (closeBtn) closeBtn.focus();
  };
  const close = () => {
    modal.classList.remove('open');
    if (returnFocus) returnFocus.focus();
    returnFocus = null;
  };

  document.querySelectorAll('[data-action="open-settings"]').forEach((btn) => {
    btn.addEventListener('click', () => open(btn));
  });
  document.querySelectorAll('[data-action="close-settings"]').forEach((btn) => {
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

  // Topbar quick language toggle
  document.querySelectorAll('.lang-toggle').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = store.get('settings').lang === 'fa' ? 'en' : 'fa';
      store.updateSettings({ lang: next });
      applyAll();
    });
  });

  langSel?.addEventListener('change', (e) => {
    store.updateSettings({ lang: e.target.value });
    applyAll();
  });

  faDigitsSw?.addEventListener('click', () => {
    const next = !store.get('settings').persianDigits;
    store.updateSettings({ persianDigits: next });
    applyAll();
  });

  themeSel?.addEventListener('change', (e) => {
    store.updateSettings({ theme: e.target.value });
    applyTheme(e.target.value);
  });
  mqDark.addEventListener('change', () => {
    if (store.get('settings').theme === 'system') applyTheme('system');
  });

  accentSel?.addEventListener('change', (e) => {
    store.updateSettings({ accent: e.target.value });
    root.dataset.accent = e.target.value;
  });

  const refreshAllEmptyCovers = () => {
    const curId = store.get('currentTrackId');
    const curTrack = curId ? (store.get('tracks') || []).find((tr) => tr.id === curId) : null;
    const npMarkup = getEmptyCoverMarkup(curTrack);
    const compactMarkup = getEmptyCoverMarkup(curTrack, { compact: true });
    document.querySelectorAll('.art.is-empty').forEach((el) => {
      if (el.classList.contains('np-cover-ghost')) return;
      el.innerHTML = el.classList.contains('np-cover') ? npMarkup : compactMarkup;
    });
  };
  emptyCoverSel?.addEventListener('change', (e) => {
    store.updateSettings({ emptyCoverStyle: e.target.value });
    root.dataset.emptyCover = e.target.value;
    refreshAllEmptyCovers();
  });

  motionSw?.addEventListener('click', () => {
    const next = store.get('settings').motion === 'reduced' ? 'full' : 'reduced';
    store.updateSettings({ motion: next });
    applyMotion(next);
    motionSw.setAttribute('aria-checked', String(next === 'reduced'));
  });

  normSw?.addEventListener('click', () => {
    const next = !store.get('settings').normalize;
    store.updateSettings({ normalize: next });
    audioEngine.setNormalize(next);
    normSw.setAttribute('aria-checked', String(next));
  });

  // Play-counting mode (session-based scrobble threshold)
  const pcmSeg = document.getElementById('set-pcm');
  const syncPcmSeg = () => {
    if (!pcmSeg) return;
    const cur = store.get('settings').playCountMode || 'standard';
    pcmSeg.querySelectorAll('[data-pcm]').forEach((b) => {
      const active = b.dataset.pcm === cur;
      b.classList.toggle('active', active);
      b.setAttribute('aria-pressed', String(active));
    });
  };
  syncPcmSeg();
  pcmSeg?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-pcm]');
    if (!btn || btn.classList.contains('active')) return;
    store.updateSettings({ playCountMode: btn.dataset.pcm });
    syncPcmSeg();
  });

  autoLrclibSw?.addEventListener('click', () => {
    const next = !(store.get('settings').autoFetchLrclib !== false);
    store.updateSettings({ autoFetchLrclib: next });
    autoLrclibSw.setAttribute('aria-checked', String(next));
  });

  autoScrollSw?.addEventListener('click', () => {
    const next = !store.get('settings').autoScrollLyrics;
    store.updateSettings({ autoScrollLyrics: next });
    autoScrollSw.setAttribute('aria-checked', String(next));
  });

  lyrSizeSel?.addEventListener('change', (e) => {
    store.updateSettings({ lyricSize: e.target.value });
    root.dataset.lyricSize = e.target.value;
  });

  translateLangSel?.addEventListener('change', (e) => {
    store.updateSettings({ lyricTranslateLang: e.target.value });
    store.set('lyricsTranslation', null);
    store.set('showTranslation', false);
  });

  offsetInput?.addEventListener('change', (e) => {
    const val = Math.max(-5000, Math.min(5000, Number(e.target.value) || 0));
    e.target.value = String(val);
    store.updateSettings({ lyricOffsetMs: val });
  });

  saveBlobsSw?.addEventListener('click', () => {
    const next = !store.get('settings').autoSaveBlobs;
    store.updateSettings({ autoSaveBlobs: next });
    saveBlobsSw.setAttribute('aria-checked', String(next));
  });

  permBtn?.addEventListener('click', async () => {
    if (permBtn) permBtn.disabled = true;
    try {
      const res = await requestLibraryWritePermission();
      renderPermStatus(res);
      if (res.newlyGranted > 0) {
        showToast(t('settings.writePermUpdated', { count: res.newlyGranted }));
      }
    } finally {
      refreshPermStatus();
    }
  });

  clearBtn?.addEventListener('click', async () => {
    if (!confirm(t('prompts.confirmClear'))) return;
    audioEngine.pause();
    await db.clearAll();
    store.set('tracks', []);
    store.set('playlists', []);
    store.set('favorites', new Set());
    store.set('queue', []);
    store.set('recentIds', []);
    store.set('currentTrackId', null);
    store.set('lyrics', null);
    showToast(t('toasts.libraryCleared'));
    close();
  });

  // ── Visualizer & Empty Cover Preview Cards ──
  const coverGrid = document.getElementById('set-empty-cover-grid');
  const vizGrid = document.getElementById('set-viz-grid');
  const vizIntSlider = document.getElementById('set-viz-intensity');
  const vizIntVal = document.getElementById('set-viz-intensity-val');
  const vizCoverColorSw = document.getElementById('set-viz-cover-color');
  const splitArtistsSw = document.getElementById('set-split-artists');
  const crossfadeSlider = document.getElementById('set-crossfade');
  const crossfadeVal = document.getElementById('set-crossfade-val');
  const progAnalyzeSw = document.getElementById('set-prog-analyze');
  const analyzerStatus = document.getElementById('set-analyzer-status');

  const updateAnalyzerStatus = () => {
    if (!analyzerStatus) return;
    const total = (store.get('tracks') || []).length;
    const st = audioEngine.getAnalyzerStats ? audioEngine.getAnalyzerStats() : { analyzed: 0, queued: 0, running: false };
    const statusTxt = st.running
      ? t('settings.analyzerRunning', { done: st.analyzed, total })
      : t('settings.analyzerDone', { done: st.analyzed, total });
    analyzerStatus.textContent = st.queued > 0 ? statusTxt + t('settings.analyzerQueued', { queued: st.queued }) : statusTxt;
  };

  const syncPreviewCards = () => {
    const s = store.get('settings');
    const coverStyle = (s.emptyCoverStyle === 'monogram' ? 'od' : (s.emptyCoverStyle || 'aurora'));
    coverGrid?.querySelectorAll('[data-cover-style]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.coverStyle === coverStyle);
    });
    vizGrid?.querySelectorAll('[data-viz-style]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.vizStyle === (s.visualizerStyle || 'halo'));
    });
    const pct = Math.round((Number.isFinite(s.visualizerIntensity) ? s.visualizerIntensity : 1) * 100);
    if (vizIntSlider) vizIntSlider.value = String(pct);
    if (vizIntVal) vizIntVal.textContent = `${pct}%`;
    if (vizCoverColorSw) vizCoverColorSw.setAttribute('aria-checked', String(s.visualizerCoverColor !== false));
    if (splitArtistsSw) splitArtistsSw.setAttribute('aria-checked', String(s.splitArtists !== false));
    const cf = Math.max(0, Math.min(12, Number(s.crossfade) || 0));
    if (crossfadeSlider) crossfadeSlider.value = String(cf);
    if (crossfadeVal) crossfadeVal.textContent = cf === 0 ? t('settings.off') : `${cf}s`;
    if (progAnalyzeSw) progAnalyzeSw.setAttribute('aria-checked', String(s.progressiveAnalyze !== false));
    updateAnalyzerStatus();
  };
  bus.on('analyzer:updated', updateAnalyzerStatus);
  crossfadeSlider?.addEventListener('input', () => {
    const cf = Math.max(0, Math.min(12, Number(crossfadeSlider.value) || 0));
    if (crossfadeVal) crossfadeVal.textContent = cf === 0 ? t('settings.off') : `${cf}s`;
    store.updateSettings({ crossfade: cf }, { silent: true });
  });
  progAnalyzeSw?.addEventListener('click', () => {
    const next = !(store.get('settings').progressiveAnalyze !== false);
    store.updateSettings({ progressiveAnalyze: next }, { silent: true });
    audioEngine.setAnalyzerEnabled?.(next);
    progAnalyzeSw.setAttribute('aria-checked', String(next));
    updateAnalyzerStatus();
  });
  coverGrid?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-cover-style]');
    if (!btn) return;
    store.updateSettings({ emptyCoverStyle: btn.dataset.coverStyle });
    root.dataset.emptyCover = btn.dataset.coverStyle;
    syncPreviewCards();
    refreshAllEmptyCovers();
  });
  vizGrid?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-viz-style]');
    if (!btn) return;
    store.updateSettings({ visualizerStyle: btn.dataset.vizStyle });
    syncPreviewCards();
  });
  vizIntSlider?.addEventListener('input', () => {
    const pct = Math.max(50, Math.min(200, Number(vizIntSlider.value) || 100));
    if (vizIntVal) vizIntVal.textContent = `${pct}%`;
    store.updateSettings({ visualizerIntensity: pct / 100 }, { silent: true });
  });
  vizCoverColorSw?.addEventListener('click', () => {
    const next = !(store.get('settings').visualizerCoverColor !== false);
    store.updateSettings({ visualizerCoverColor: next }, { silent: true });
    vizCoverColorSw.setAttribute('aria-checked', String(next));
  });
  splitArtistsSw?.addEventListener('click', () => {
    const next = !(store.get('settings').splitArtists !== false);
    store.updateSettings({ splitArtists: next });
    splitArtistsSw.setAttribute('aria-checked', String(next));
  });

  // ── Quick Topbar Dark/Light Theme Toggle (supports Minimal Dark <-> Minimal Light, hidden in Cosmic) ──
  document.querySelectorAll('[data-action="toggle-theme"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const cur = root.dataset.theme;
      if (cur === 'cosmic') return;
      let next = 'light';
      if (cur === 'minimal-light' || cur === 'minimal') next = 'minimal-dark';
      else if (cur === 'minimal-dark') next = 'minimal-light';
      else if (cur === 'light') next = 'dark';
      else next = 'light';
      store.updateSettings({ theme: next });
      applyTheme(next);
      if (themeSel) themeSel.value = next;
    });
  });

  // ── Artist Photos (WebP), Low-Bandwidth Mode & Backup/Restore ──
  const artistPhotosSw = document.getElementById('set-fetch-artist-photos');
  const lowDataSw = document.getElementById('set-low-data');
  const syncNetworkToggles = () => {
    const s = store.get('settings');
    if (artistPhotosSw) artistPhotosSw.setAttribute('aria-checked', String(Boolean(s.fetchArtistPhotos)));
    if (lowDataSw) lowDataSw.setAttribute('aria-checked', String(s.lowDataMode !== false));
  };
  artistPhotosSw?.addEventListener('click', () => {
    const next = !store.get('settings').fetchArtistPhotos;
    store.updateSettings({ fetchArtistPhotos: next });
    artistPhotosSw.setAttribute('aria-checked', String(next));
  });
  lowDataSw?.addEventListener('click', () => {
    const next = !(store.get('settings').lowDataMode !== false);
    store.updateSettings({ lowDataMode: next });
    lowDataSw.setAttribute('aria-checked', String(next));
  });
  syncNetworkToggles();

  const exportBtn = document.getElementById('btn-export-backup');
  const importBtn = document.getElementById('btn-import-backup');
  const backupInput = document.getElementById('backup-file-input');

  exportBtn?.addEventListener('click', async () => {
    const tracks = store.get('tracks') || [];
    const manifest = tracks.map((tr) => ({
      id: tr.id,
      fileKey: tr.fileKey || '',
      title: tr.title || '',
      artist: tr.artist || '',
      album: tr.album || ''
    }));
    const lyricsMap = {};
    for (const tr of tracks) {
      try {
        const rec = await db.getLyrics(tr.id);
        if (rec?.raw) {
          lyricsMap[tr.id] = {
            raw: rec.raw,
            source: rec.source || 'sidecar-lrc',
            format: rec.format || 'plain',
            fileKey: tr.fileKey || ''
          };
        }
      } catch { /* ignore */ }
    }
    const payload = {
      app: 'odine-music-player',
      version: 2,
      exportedAt: new Date().toISOString(),
      settings: store.get('settings'),
      favorites: Array.from(store.get('favorites') || []),
      playlists: store.get('playlists') || [],
      recentIds: store.get('recentIds') || [],
      playCounts: store.get('playCounts') || {},
      playHistory: store.get('playHistory') || [],
      artistPhotos: store.get('artistPhotos') || {},
      manifest,
      lyrics: lyricsMap
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `odine-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast(store.get('settings').lang === 'fa' ? 'فایل بکاپ دانلود شد' : 'Backup exported');
  });

  importBtn?.addEventListener('click', () => backupInput?.click());
  backupInput?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      if (!data || data.app !== 'odine-music-player') {
        showToast(store.get('settings').lang === 'fa' ? 'فایل بکاپ نامعتبر است' : 'Invalid backup file');
        return;
      }
      if (data.settings && typeof data.settings === 'object') {
        store.updateSettings(data.settings);
      }
      if (Array.isArray(data.favorites)) {
        const favs = new Set(data.favorites);
        store.set('favorites', favs);
        await db.setMeta('favorites', Array.from(favs));
      }
      if (Array.isArray(data.playlists)) {
        store.set('playlists', data.playlists);
        for (const pl of data.playlists) await db.savePlaylist(pl);
      }
      if (Array.isArray(data.recentIds)) {
        store.set('recentIds', data.recentIds);
        await db.setMeta('recentIds', data.recentIds);
      }
      if (data.playCounts && typeof data.playCounts === 'object') {
        store.set('playCounts', data.playCounts);
        await db.setMeta('playCounts', data.playCounts);
      }
      if (Array.isArray(data.playHistory)) {
        store.set('playHistory', data.playHistory);
        await db.setMeta('playHistory', data.playHistory);
      }
      if (data.artistPhotos && typeof data.artistPhotos === 'object') {
        await setArtistPhotosBulk(data.artistPhotos);
      }
      if (data.lyrics && typeof data.lyrics === 'object') {
        const byFileKey = new Map((store.get('tracks') || []).filter((t) => t.fileKey).map((t) => [t.fileKey.toLowerCase(), t.id]));
        const validTrackIds = new Set((store.get('tracks') || []).map((t) => t.id));
        for (const [id, rec] of Object.entries(data.lyrics)) {
          if (!rec?.raw) continue;
          const targetId = validTrackIds.has(id)
            ? id
            : (rec.fileKey ? byFileKey.get(rec.fileKey.toLowerCase()) : null);
          if (targetId) {
            await db.saveLyrics(targetId, rec.raw, rec.source || 'backup', rec.format || 'plain');
          }
        }
      }
      applyAll();
      syncPreviewCards();
      syncNetworkToggles();
      showToast(store.get('settings').lang === 'fa' ? 'داده‌ها با موفقیت بازیابی شد' : 'Backup restored');
    } catch {
      showToast(store.get('settings').lang === 'fa' ? 'خطا در خواندن فایل بکاپ' : 'Failed to read backup file');
    }
  });

  // ── Embedded Level-2 Equalizer in Settings → Playback ──
  const eqEnableSw = document.getElementById('set-eq-enable');
  const eqPresetsEl = document.getElementById('set-eq-presets');
  const eqSlidersEl = document.getElementById('set-eq-sliders');
  const eqResetBtn = document.getElementById('set-eq-reset');
  const eqPresetLbl = document.getElementById('set-eq-preset-label');
  const renderSettingsEq = () => {
    const s = store.get('settings');
    const gains = Array.isArray(s.eqGains) && s.eqGains.length === EQ_FREQUENCIES.length ? s.eqGains : EQ_FREQUENCIES.map(() => 0);
    if (eqEnableSw) eqEnableSw.setAttribute('aria-checked', String(s.eqEnabled !== false));
    if (eqPresetLbl) {
      const pKey = s.eqPreset || 'custom';
      const localized = t(`audioLab.presets.${pKey}`);
      eqPresetLbl.textContent = localized !== `audioLab.presets.${pKey}` ? localized : (pKey.charAt(0).toUpperCase() + pKey.slice(1));
    }
    if (eqPresetsEl) {
      eqPresetsEl.innerHTML = Object.keys(EQ_PRESETS).map((key) => {
        const lbl = t(`audioLab.presets.${key}`);
        const text = lbl !== `audioLab.presets.${key}` ? lbl : (key.charAt(0).toUpperCase() + key.slice(1));
        return `<button class="eq-chip ${s.eqPreset === key ? 'active' : ''}" type="button" data-eq-preset="${key}">${text}</button>`;
      }).join('');
    }
    if (eqSlidersEl) {
      eqSlidersEl.innerHTML = EQ_FREQUENCIES.map((freq, idx) => {
        const g = Number(gains[idx] || 0);
        const fLbl = freq >= 1000 ? `${freq / 1000}k` : `${freq}`;
        return `
          <div class="set-eq-band">
            <span class="set-eq-val">${g > 0 ? `+${g}` : g}</span>
            <input type="range" min="-12" max="12" step="1" value="${g}" data-eq-band="${idx}" aria-label="${fLbl} Hz">
            <span class="set-eq-freq">${fLbl}</span>
          </div>
        `;
      }).join('');
    }
  };
  eqEnableSw?.addEventListener('click', () => {
    const next = !(store.get('settings').eqEnabled !== false);
    store.updateSettings({ eqEnabled: next });
    audioEngine.setEqEnabled?.(next);
    renderSettingsEq();
  });
  eqPresetsEl?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-eq-preset]');
    if (!btn) return;
    const key = btn.dataset.eqPreset;
    const gains = [...(EQ_PRESETS[key] || EQ_FREQUENCIES.map(() => 0))];
    store.updateSettings({ eqPreset: key, eqGains: gains });
    gains.forEach((g, i) => audioEngine.setEqBand?.(i, g));
    renderSettingsEq();
  });
  eqSlidersEl?.addEventListener('input', (e) => {
    const inp = e.target.closest('[data-eq-band]');
    if (!inp) return;
    const idx = Number(inp.dataset.eqBand);
    const val = Number(inp.value) || 0;
    const gains = [...(store.get('settings').eqGains || EQ_FREQUENCIES.map(() => 0))];
    gains[idx] = val;
    store.updateSettings({ eqPreset: 'custom', eqGains: gains });
    audioEngine.setEqBand?.(idx, val);
    const lbl = inp.parentElement?.querySelector('.set-eq-val');
    if (lbl) lbl.textContent = val > 0 ? `+${val}` : String(val);
    if (eqPresetLbl) {
      const customLbl = t('audioLab.presets.custom');
      eqPresetLbl.textContent = customLbl !== 'audioLab.presets.custom' ? customLbl : 'Custom';
    }
  });
  eqResetBtn?.addEventListener('click', () => {
    const gains = EQ_FREQUENCIES.map(() => 0);
    store.updateSettings({ eqPreset: 'flat', eqGains: gains });
    gains.forEach((g, i) => audioEngine.setEqBand?.(i, g));
    renderSettingsEq();
  });
  renderSettingsEq();
  syncPreviewCards();
  bus.on('i18n:changed', () => {
    updateAnalyzerStatus();
    syncPreviewCards();
  });

  // ── Wallpaper Picker (Custom card hidden until user uploads an image) ──
  const wallGrid = document.getElementById('set-wall-grid');
  const wallUpload = document.getElementById('set-wall-upload');
  const wallCurrent = document.getElementById('set-wall-current');
  const renderWallGrid = async () => {
    if (!wallGrid) return;
    const active = store.get('settings').wallpaper || 'none';
    const isFa = store.get('settings').lang === 'fa';
    const hasCustom = await hasCustomWallpaper();
    const list = WALLPAPERS.filter((w) => w.id !== 'custom' || hasCustom);
    const activeItem = list.find((w) => w.id === active) || WALLPAPERS[0];
    if (wallCurrent) wallCurrent.textContent = activeItem ? (isFa ? activeItem.labelFa : activeItem.labelEn) : '';
    wallGrid.innerHTML = list.map((w) => {
      const sel = active === w.id;
      const lbl = isFa ? w.labelFa : w.labelEn;
      return `
        <button class="wall-card ${sel ? 'active' : ''}" type="button" role="radio" aria-checked="${sel}" data-wall-id="${w.id}">
          <span class="wall-swatch sw-${w.id}" aria-hidden="true"></span>
          <span class="wall-lbl">${lbl}</span>
        </button>
      `;
    }).join('');
  };
  wallGrid?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-wall-id]');
    if (!btn) return;
    const id = btn.dataset.wallId;
    if (id === 'custom') {
      wallUpload?.click();
      return;
    }
    store.updateSettings({ wallpaper: id });
    applyWallpaper(id);
    renderWallGrid();
  });
  wallUpload?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const url = await saveCustomWallpaper(file).catch(() => null);
    if (url) {
      store.updateSettings({ wallpaper: 'custom' });
      applyWallpaper('custom');
      renderWallGrid();
    }
  });

  // ── Library Folders Manager & First-Run Wizard Replay ──
  const foldersBadge = document.getElementById('set-folders-badge');
  const foldersListEl = document.getElementById('set-folders-list');
  const autoSyncGlobalSw = document.getElementById('set-auto-sync-folders');
  const addFolderBtn = document.getElementById('btn-folder-add');
  const syncAllBtn = document.getElementById('btn-folder-sync-all');
  const replayFirstRunBtn = document.getElementById('btn-replay-firstrun');

  const formatSyncTime = (ts) => {
    if (!ts) return t('folders.neverSynced');
    try {
      const locale = store.get('settings').lang === 'fa' ? 'fa-IR' : 'en-US';
      const formatted = new Intl.DateTimeFormat(locale, {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }).format(new Date(ts));
      return t('folders.lastSynced', { time: formatted });
    } catch {
      return t('folders.neverSynced');
    }
  };

  const escapeHtml = (str) =>
    String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  const renderFoldersManager = async () => {
    if (autoSyncGlobalSw) {
      autoSyncGlobalSw.setAttribute(
        'aria-checked',
        String(store.get('settings').autoSyncFolders !== false),
      );
    }
    const sources = await inspectFolderSources(store.get('tracks')).catch(() => []);
    if (foldersBadge) {
      if (sources.length > 0) {
        foldersBadge.textContent = t('folders.navBadge', { count: sources.length });
        foldersBadge.classList.remove('is-muted');
        const hasPrompt = sources.some((s) => s.permission === 'prompt');
        foldersBadge.classList.toggle('is-warn', hasPrompt);
        foldersBadge.classList.toggle('is-ok', !hasPrompt);
      } else {
        foldersBadge.textContent = '';
        foldersBadge.classList.add('is-muted');
        foldersBadge.classList.remove('is-warn', 'is-ok');
      }
    }
    if (!foldersListEl) return;
    if (!sources.length) {
      foldersListEl.innerHTML = `<div class="folders-empty">${escapeHtml(t('folders.empty'))}</div>`;
      if (syncAllBtn) syncAllBtn.disabled = true;
      return;
    }
    if (syncAllBtn) syncAllBtn.disabled = false;
    foldersListEl.innerHTML = sources
      .map((s) => {
        const permLabel =
          s.permission === 'granted'
            ? t('folders.statusGranted')
            : s.permission === 'prompt'
              ? t('folders.statusPrompt')
              : t('folders.statusUnsupported');
        const permCls =
          s.permission === 'granted'
            ? 'is-ok'
            : s.permission === 'prompt'
              ? 'is-warn'
              : 'is-muted';
        return `
          <div class="folder-card" data-folder-id="${escapeHtml(s.id)}">
            <div class="folder-card-top">
              <div class="folder-card-info">
                <span class="folder-card-ic" aria-hidden="true">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
                  </svg>
                </span>
                <div class="folder-card-text">
                  <span class="folder-card-name">${escapeHtml(s.name)}</span>
                  <span class="folder-card-meta">${escapeHtml(t('folders.tracksCount', { count: s.trackCount }))} · ${escapeHtml(formatSyncTime(s.lastSyncedAt))}</span>
                </div>
              </div>
              <span class="folder-pill ${permCls}">${escapeHtml(permLabel)}</span>
            </div>
            <div class="folder-card-actions">
              <div class="folder-btns">
                ${
                  s.permission === 'prompt'
                    ? `<button class="btn btn-primary" type="button" data-folder-grant="${escapeHtml(s.id)}">${escapeHtml(t('folders.grantAccess'))}</button>`
                    : ''
                }
                <button class="btn" type="button" data-folder-sync="${escapeHtml(s.id)}">${escapeHtml(t('folders.syncOne'))}</button>
                <button class="btn btn-danger" type="button" data-folder-remove="${escapeHtml(s.id)}" data-folder-name="${escapeHtml(s.name)}">${escapeHtml(t('folders.remove'))}</button>
              </div>
              <label class="folder-autosync-label">
                <button
                  class="switch"
                  type="button"
                  role="switch"
                  aria-checked="${s.autoSync ? 'true' : 'false'}"
                  data-folder-autosync="${escapeHtml(s.id)}"
                ></button>
                <span>${escapeHtml(t('folders.autoSyncTag'))}</span>
              </label>
            </div>
          </div>`;
      })
      .join('');
  };

  autoSyncGlobalSw?.addEventListener('click', () => {
    const next = !(store.get('settings').autoSyncFolders !== false);
    store.updateSettings({ autoSyncFolders: next });
    autoSyncGlobalSw.setAttribute('aria-checked', String(next));
  });

  addFolderBtn?.addEventListener('click', async () => {
    if (typeof handlers.onAddFolder === 'function') {
      await handlers.onAddFolder();
      renderFoldersManager();
    }
  });

  syncAllBtn?.addEventListener('click', async () => {
    if (typeof handlers.onSyncAllFolders === 'function') {
      syncAllBtn.disabled = true;
      try {
        await handlers.onSyncAllFolders({ requestPermission: true });
      } finally {
        syncAllBtn.disabled = false;
        renderFoldersManager();
      }
    }
  });

  foldersListEl?.addEventListener('click', async (e) => {
    const grantBtn = e.target.closest('[data-folder-grant]');
    if (grantBtn && typeof handlers.onGrantFolder === 'function') {
      await handlers.onGrantFolder(grantBtn.dataset.folderGrant);
      renderFoldersManager();
      return;
    }
    const syncBtn = e.target.closest('[data-folder-sync]');
    if (syncBtn && typeof handlers.onSyncFolder === 'function') {
      syncBtn.disabled = true;
      try {
        await handlers.onSyncFolder(syncBtn.dataset.folderSync);
      } finally {
        syncBtn.disabled = false;
        renderFoldersManager();
      }
      return;
    }
    const removeBtn = e.target.closest('[data-folder-remove]');
    if (removeBtn && typeof handlers.onRemoveFolder === 'function') {
      await handlers.onRemoveFolder(
        removeBtn.dataset.folderRemove,
        removeBtn.dataset.folderName || '',
      );
      renderFoldersManager();
      return;
    }
    const autoBtn = e.target.closest('[data-folder-autosync]');
    if (autoBtn) {
      const next = autoBtn.getAttribute('aria-checked') !== 'true';
      await toggleFolderAutoSync(autoBtn.dataset.folderAutosync, next);
      autoBtn.setAttribute('aria-checked', String(next));
      bus.emit('folders:changed');
    }
  });

  replayFirstRunBtn?.addEventListener('click', () => {
    close();
    if (typeof handlers.onReplayFirstRun === 'function') {
      handlers.onReplayFirstRun();
    }
  });

  bus.on('folders:changed', renderFoldersManager);
  bus.on('i18n:changed', renderFoldersManager);

  applyAll();
  renderWallGrid();
  renderFoldersManager();
  applyWallpaper(store.get('settings').wallpaper || 'none');
  return { open, close, isOpen: () => modal.classList.contains('open') };
}
