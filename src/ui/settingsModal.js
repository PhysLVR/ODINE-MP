import { store } from '../core/store.js';
import { setLocale, setPersianDigits, t } from '../i18n/index.js';
import { audioEngine } from '../audio/engine.js';
import { db } from '../storage/db.js';
import { showToast } from './toast.js';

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
  const motionSw = document.getElementById('set-motion');
  const normSw = document.getElementById('set-normalize');
  const autoLrclibSw = document.getElementById('set-auto-lrclib');
  const autoScrollSw = document.getElementById('set-autoscroll');
  const lyrSizeSel = document.getElementById('set-lyr-size');
  const offsetInput = document.getElementById('set-offset');
  const saveBlobsSw = document.getElementById('set-save-blobs');
  const clearBtn = document.getElementById('btn-clear-library');

  const tabs = modal?.querySelectorAll('.set-tab') || [];
  const panes = modal?.querySelectorAll('.set-pane') || [];

  const switchTab = (tabName) => {
    tabs.forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.setTab === tabName);
    });
    panes.forEach((pane) => {
      pane.classList.toggle('active', pane.dataset.setPane === tabName);
    });
  };

  tabs.forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.setTab));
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
    if (motionSw) motionSw.setAttribute('aria-checked', String(s.motion === 'reduced'));
    if (normSw) normSw.setAttribute('aria-checked', String(s.normalize));
    if (autoLrclibSw) autoLrclibSw.setAttribute('aria-checked', String(s.autoFetchLrclib !== false));
    if (autoScrollSw) autoScrollSw.setAttribute('aria-checked', String(s.autoScrollLyrics));
    if (lyrSizeSel) lyrSizeSel.value = s.lyricSize;
    if (offsetInput) offsetInput.value = String(s.lyricOffsetMs || 0);
    if (saveBlobsSw) saveBlobsSw.setAttribute('aria-checked', String(s.autoSaveBlobs));

    document.querySelectorAll('.lang-toggle').forEach((btn) => {
      btn.textContent = s.lang === 'fa' ? 'EN' : 'فا';
    });
  };

  const open = (trigger) => {
    returnFocus = trigger || null;
    modal.classList.add('open');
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
  modal?.addEventListener('click', (e) => {
    if (e.target === modal) close();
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

  applyAll();
  return { open, close, isOpen: () => modal.classList.contains('open') };
}
