import { store } from '../core/store.js';
import { setLocale, setPersianDigits, t } from '../i18n/index.js';
import { audioEngine } from '../audio/engine.js';
import { db } from '../storage/db.js';
import { showToast } from './toast.js';
import { inspectLibraryHandles, requestLibraryWritePermission } from '../core/importer.js';
import { WALLPAPERS, applyWallpaper, saveCustomWallpaper } from './wallpapers.js';

/**
 * ODINE — Horizontal Tabbed Settings Modal
 * Categories: Appearance | Playback | Lyrics | Library & PWA
 */
export function initSettingsModal() {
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
    if (tabName === 'library') refreshPermStatus();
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
    if (typeof renderWallGrid === 'function') renderWallGrid();
  };

  const open = (trigger) => {
    returnFocus = trigger || null;
    modal.classList.add('open');
    refreshPermStatus();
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

  emptyCoverSel?.addEventListener('change', (e) => {
    store.updateSettings({ emptyCoverStyle: e.target.value });
    root.dataset.emptyCover = e.target.value;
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

  // ── Lector-Engine Wallpaper Picker ──
  const wallGrid = document.getElementById('set-wall-grid');
  const wallUpload = document.getElementById('set-wall-upload');
  const wallCurrent = document.getElementById('set-wall-current');
  const renderWallGrid = () => {
    if (!wallGrid) return;
    const active = store.get('settings').wallpaper || 'none';
    const isFa = store.get('settings').lang === 'fa';
    const activeItem = WALLPAPERS.find((w) => w.id === active);
    if (wallCurrent) wallCurrent.textContent = activeItem ? (isFa ? activeItem.labelFa : activeItem.labelEn) : '';
    wallGrid.innerHTML = WALLPAPERS.map((w) => {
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

  applyAll();
  renderWallGrid();
  applyWallpaper(store.get('settings').wallpaper || 'none');
  return { open, close, isOpen: () => modal.classList.contains('open') };
}
