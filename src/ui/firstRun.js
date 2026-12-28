import { store } from '../core/store.js';
import { bus } from '../core/eventBus.js';
import { db } from '../storage/db.js';
import { setLocale, setPersianDigits, t, num } from '../i18n/index.js';
import {
  inspectFolderSources,
  supportsNativeDirectoryPicker,
  isAndroid,
  isIOS,
} from '../core/importer.js';
import { isNativeCapacitor } from '../pwa.js';

/**
 * ODINE — First-Run Setup Dialog (inspired by Lector-Engine FirstRun.svelte)
 * Steps:
 *   1. welcome  — Instant Language switch (FA/EN) + Welcome & miniature preview
 *   2. folder   — Connect music folder(s) once (auto/manual re-sync, no per-song prompts)
 *   3. sync     — Auto-sync on startup, offline cache (helpful on mobile), quick theme
 */

const STEPS = ['welcome', 'folder', 'sync'];
const QUESTION_COUNT = 2;

let activeDialog = null;

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getPlatformFolderHint() {
  if (isIOS()) return t('firstRun.folderHintIos');
  if (isAndroid() || isNativeCapacitor()) return t('firstRun.folderHintAndroid');
  return t('firstRun.folderHintDesktop');
}

function canUseFolderPicker() {
  return supportsNativeDirectoryPicker() && !isNativeCapacitor() && !isIOS();
}

function applyThemeQuick(theme) {
  const root = document.documentElement;
  if (theme === 'system') {
    root.dataset.theme = window.matchMedia('(prefers-color-scheme: dark)').matches
      ? 'dark'
      : 'light';
  } else {
    root.dataset.theme = theme;
  }
}

export async function openFirstRun({ mode = 'first', handlers = {} } = {}) {
  if (activeDialog) {
    try {
      activeDialog.close();
      activeDialog.remove();
    } catch {
      /* ignore */
    }
    activeDialog = null;
  }

  const canClose = mode === 'replay';
  let stepIdx = 0;
  let folderList = await inspectFolderSources(store.get('tracks')).catch(() => []);

  const dlg = document.createElement('dialog');
  dlg.className = 'fr is-welcome';
  dlg.setAttribute('aria-labelledby', 'fr-title');
  document.body.appendChild(dlg);
  activeDialog = dlg;

  const finish = async () => {
    await db.setMeta('firstRunDone', true).catch(() => {});
    try {
      dlg.close();
    } catch {
      /* ignore */
    }
    dlg.remove();
    if (activeDialog === dlg) activeDialog = null;
    if (typeof handlers.onFinish === 'function') {
      handlers.onFinish();
    }
  };

  const cancel = () => {
    try {
      dlg.close();
    } catch {
      /* ignore */
    }
    dlg.remove();
    if (activeDialog === dlg) activeDialog = null;
  };

  const refreshFolders = async () => {
    folderList = await inspectFolderSources(store.get('tracks')).catch(() => []);
    if (STEPS[stepIdx] === 'folder') render();
  };

  const onFoldersChanged = () => {
    if (activeDialog === dlg) refreshFolders();
  };
  const onTracksChanged = () => {
    if (activeDialog === dlg && STEPS[stepIdx] === 'folder') refreshFolders();
  };

  bus.on('folders:changed', onFoldersChanged);
  bus.on('state:tracks', onTracksChanged);

  dlg.addEventListener('close', () => {
    bus.off('folders:changed', onFoldersChanged);
    bus.off('state:tracks', onTracksChanged);
  });

  dlg.addEventListener('cancel', (e) => {
    e.preventDefault();
    if (canClose) cancel();
  });

  const renderTop = (step) => {
    const qIdx = step === 'welcome' ? -1 : stepIdx - 1;
    const progHtml =
      qIdx >= 0
        ? `
          <div class="fr-prog-wrap" aria-label="${esc(t('firstRun.stepLabel', { n: qIdx + 1, total: QUESTION_COUNT }))}">
            <span class="fr-prog-label">${esc(t('firstRun.stepLabel', { n: qIdx + 1, total: QUESTION_COUNT }))}</span>
            <div class="fr-prog" aria-hidden="true">
              <span class="${qIdx >= 0 ? 'on' : ''}"></span>
              <span class="${qIdx >= 1 ? 'on' : ''}"></span>
            </div>
          </div>`
        : '';

    const closeBtn = canClose
      ? `
        <button type="button" class="fr-close" data-fr-close aria-label="${esc(t('firstRun.close'))}" title="${esc(t('firstRun.close'))}">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M18 6 6 18" />
            <path d="m6 6 12 12" />
          </svg>
        </button>`
      : '';

    return `
      <header class="fr-top">
        <div class="fr-brand-wrap">
          <span class="fr-logo" aria-hidden="true">
            <img src="./assets/logo-mark.svg" alt="" />
          </span>
          <span class="fr-brand">ODINE</span>
        </div>
        <div class="fr-top-end">
          ${progHtml}
          ${closeBtn}
        </div>
      </header>`;
  };

  const renderWelcome = () => {
    const lang = store.get('settings').lang === 'en' ? 'en' : 'fa';
    return `
      <div class="fr-body">
        <div class="fr-welcome-grid">
          <div class="fr-welcome-copy">
            <span class="fr-eyebrow">${esc(t('firstRun.eyebrow'))}</span>
            <h2 id="fr-title" tabindex="-1">${esc(t('firstRun.welcomeTitle'))}</h2>
            <p class="fr-lead">${esc(t('firstRun.welcomeLead'))}</p>

            <ul class="fr-points">
              <li>
                <span class="fr-pt-ic" aria-hidden="true">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M9 18V5l12-2v13" />
                    <circle cx="6" cy="18" r="3" />
                    <circle cx="18" cy="16" r="3" />
                  </svg>
                </span>
                <span>${esc(t('firstRun.pt1'))}</span>
              </li>
              <li>
                <span class="fr-pt-ic" aria-hidden="true">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
                  </svg>
                </span>
                <span>${esc(t('firstRun.pt2'))}</span>
              </li>
              <li>
                <span class="fr-pt-ic" aria-hidden="true">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" />
                    <path d="m9 12 2 2 4-4" />
                  </svg>
                </span>
                <span>${esc(t('firstRun.pt3'))}</span>
              </li>
            </ul>

            <div class="fr-lang-block">
              <span class="fr-lang-label">${esc(t('firstRun.langLabel'))}</span>
              <div class="fr-lang-row" role="group" aria-label="${esc(t('firstRun.langLabel'))}">
                <button type="button" class="fr-lang-card" data-fr-lang="fa" aria-pressed="${lang === 'fa'}">
                  <span>فارسی</span>
                  <span class="fr-lang-sub">RTL</span>
                </button>
                <button type="button" class="fr-lang-card" data-fr-lang="en" aria-pressed="${lang === 'en'}">
                  <span>English</span>
                  <span class="fr-lang-sub">LTR</span>
                </button>
              </div>
            </div>
          </div>

          <div class="fr-preview" aria-hidden="true">
            <div class="fr-pv-window">
              <div class="fr-pv-bar">
                <span class="fr-pv-dot"></span>
                <span class="fr-pv-dot"></span>
                <span class="fr-pv-dot"></span>
                <span class="fr-pv-pill">${esc(t('firstRun.pvPill'))}</span>
              </div>
              <div class="fr-pv-card fr-pv-hero">
                <div class="fr-pv-line is-title"></div>
                <div class="fr-pv-line is-sub"></div>
                <div class="fr-pv-meter"><span></span></div>
              </div>
              <div class="fr-pv-row">
                <div class="fr-pv-card">
                  <span class="fr-pv-chip">${esc(t('firstRun.pvChip1'))}</span>
                  <div class="fr-pv-line is-sm"></div>
                </div>
                <div class="fr-pv-card">
                  <span class="fr-pv-chip is-alt">${esc(t('firstRun.pvChip2'))}</span>
                  <div class="fr-pv-line is-sm"></div>
                </div>
              </div>
              <div class="fr-pv-card fr-pv-list">
                <span></span>
                <span></span>
                <span></span>
              </div>
            </div>
          </div>
        </div>
      </div>`;
  };

  const renderFolderStep = () => {
    const hasNative = canUseFolderPicker();
    const listHtml = folderList.length
      ? `
        <div class="fr-folder-list">
          <span class="fr-folder-list-title">${esc(t('firstRun.connectedTitle'))} (${num(folderList.length)})</span>
          ${folderList
            .map((f) => {
              const statusTxt =
                f.permission === 'granted'
                  ? t('firstRun.folderStatusGranted')
                  : t('firstRun.folderStatusPrompt');
              const cls = f.permission === 'granted' ? 'is-ok' : 'is-warn';
              return `
                <div class="fr-folder-chip">
                  <div class="fr-folder-chip-main">
                    <span class="folder-card-ic" aria-hidden="true">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
                        <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
                      </svg>
                    </span>
                    <div>
                      <div class="fr-folder-chip-name">${esc(f.name)}</div>
                      <div class="fr-folder-chip-meta">${esc(t('firstRun.folderCount', { count: f.trackCount }))}</div>
                    </div>
                  </div>
                  <span class="folder-pill ${cls}">${esc(statusTxt)}</span>
                </div>`;
            })
            .join('')}
        </div>`
      : '';

    const primaryLabel = folderList.length
      ? t('firstRun.addAnotherBtn')
      : hasNative
        ? t('firstRun.pickFolderBtn')
        : t('firstRun.pickFilesBtn');

    return `
      <div class="fr-body">
        <div class="fr-step-head">
          <h2 id="fr-title" tabindex="-1">${esc(t('firstRun.folderTitle'))}</h2>
          <p class="fr-lead">${esc(t('firstRun.folderLead'))}</p>
        </div>

        <div class="fr-folder-box">
          <div class="fr-folder-actions">
            <button type="button" class="fr-btn primary" data-fr-pick-folder>
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
                <path d="M12 10v6" />
                <path d="m9 13 3-3 3 3" />
              </svg>
              <span>${esc(primaryLabel)}</span>
            </button>
            ${
              hasNative
                ? `<button type="button" class="fr-btn secondary" data-fr-pick-files>${esc(t('firstRun.pickFilesBtn'))}</button>`
                : ''
            }
          </div>
        </div>

        ${listHtml}

        <p class="fr-note">${esc(getPlatformFolderHint())}</p>
      </div>`;
  };

  const renderSyncStep = () => {
    const s = store.get('settings');
    const autoSync = s.autoSyncFolders !== false;
    const autoSave = Boolean(s.autoSaveBlobs);
    const curTheme = s.theme || 'dark';
    return `
      <div class="fr-body">
        <div class="fr-step-head">
          <h2 id="fr-title" tabindex="-1">${esc(t('firstRun.syncTitle'))}</h2>
          <p class="fr-lead">${esc(t('firstRun.syncLead'))}</p>
        </div>

        <div class="fr-cards" role="group">
          <button type="button" class="fr-card" data-fr-toggle="autoSyncFolders" aria-pressed="${autoSync}">
            <span class="fr-card-ic" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
                <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                <path d="M3 3v5h5" />
                <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
                <path d="M16 16h5v5" />
              </svg>
            </span>
            <span class="fr-card-body">
              <span class="fr-card-t">${esc(t('firstRun.autoSyncName'))}</span>
              <span class="fr-card-h">${esc(t('firstRun.autoSyncDesc'))}</span>
            </span>
            <span class="fr-radio" aria-hidden="true"></span>
          </button>

          <button type="button" class="fr-card" data-fr-toggle="autoSaveBlobs" aria-pressed="${autoSave}">
            <span class="fr-card-ic" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
                <ellipse cx="12" cy="5" rx="9" ry="3" />
                <path d="M3 5v14a9 3 0 0 0 18 0V5" />
                <path d="M3 12a9 3 0 0 0 18 0" />
              </svg>
            </span>
            <span class="fr-card-body">
              <span class="fr-card-t">${esc(t('firstRun.cacheName'))}</span>
              <span class="fr-card-h">${esc(t('firstRun.cacheDesc'))}</span>
            </span>
            <span class="fr-radio" aria-hidden="true"></span>
          </button>
        </div>

        <div class="fr-theme-block">
          <span class="fr-theme-label">${esc(t('firstRun.themePickLabel'))}</span>
          <div class="fr-theme-grid" role="group" aria-label="${esc(t('firstRun.themePickLabel'))}">
            <button type="button" class="fr-theme-btn" data-fr-theme="dark" aria-pressed="${curTheme === 'dark'}">${esc(t('firstRun.themeDark'))}</button>
            <button type="button" class="fr-theme-btn" data-fr-theme="cosmic" aria-pressed="${curTheme === 'cosmic'}">${esc(t('firstRun.themeCosmic'))}</button>
            <button type="button" class="fr-theme-btn" data-fr-theme="light" aria-pressed="${curTheme === 'light'}">${esc(t('firstRun.themeLight'))}</button>
          </div>
        </div>

        <p class="fr-note">${esc(t('firstRun.effectNote'))}</p>
      </div>`;
  };

  const renderFoot = (step) => {
    if (step === 'welcome') {
      return `
        <footer class="fr-foot">
          <div class="fr-foot-row is-welcome">
            <button type="button" class="fr-btn primary" data-fr-next data-primary>${esc(t('firstRun.startBtn'))}</button>
            <button type="button" class="fr-btn ghost" data-fr-dismiss>${esc(canClose ? t('firstRun.close') : t('firstRun.skipWelcome'))}</button>
          </div>
        </footer>`;
    }
    const isLast = stepIdx === STEPS.length - 1;
    return `
      <footer class="fr-foot">
        <div class="fr-foot-row">
          <button type="button" class="fr-btn ghost" data-fr-back>${esc(t('firstRun.back'))}</button>
          <div class="fr-foot-actions">
            <button type="button" class="fr-skip" data-fr-skip>${esc(t('firstRun.skip'))}</button>
            <button type="button" class="fr-btn primary" data-fr-next data-primary>${esc(isLast ? t('firstRun.finish') : t('firstRun.continue'))}</button>
          </div>
        </div>
      </footer>`;
  };

  const render = () => {
    const step = STEPS[stepIdx];
    dlg.classList.toggle('is-welcome', step === 'welcome');
    dlg.dataset.step = step;
    const bodyHtml =
      step === 'welcome'
        ? renderWelcome()
        : step === 'folder'
          ? renderFolderStep()
          : renderSyncStep();

    dlg.innerHTML = `<div class="fr-shell">${renderTop(step)}${bodyHtml}${renderFoot(step)}</div>`;

    // Bind events
    dlg.querySelector('[data-fr-close]')?.addEventListener('click', cancel);
    dlg.querySelector('[data-fr-dismiss]')?.addEventListener('click', () => {
      if (canClose) cancel();
      else finish();
    });
    dlg.querySelector('[data-fr-back]')?.addEventListener('click', () => {
      if (stepIdx > 0) {
        stepIdx -= 1;
        render();
      }
    });
    dlg.querySelector('[data-fr-skip]')?.addEventListener('click', () => {
      if (stepIdx < STEPS.length - 1) {
        stepIdx += 1;
        render();
      } else {
        finish();
      }
    });
    dlg.querySelector('[data-fr-next]')?.addEventListener('click', () => {
      if (stepIdx < STEPS.length - 1) {
        stepIdx += 1;
        render();
      } else {
        finish();
      }
    });

    dlg.querySelectorAll('[data-fr-lang]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextLang = btn.dataset.frLang === 'en' ? 'en' : 'fa';
        const persianDigits = nextLang === 'fa';
        store.updateSettings({ lang: nextLang, persianDigits });
        setPersianDigits(persianDigits);
        setLocale(nextLang, persianDigits);
        render();
      });
    });

    dlg.querySelector('[data-fr-pick-folder]')?.addEventListener('click', async () => {
      if (typeof handlers.onPickFolder === 'function') {
        await handlers.onPickFolder();
        await refreshFolders();
      }
    });
    dlg.querySelector('[data-fr-pick-files]')?.addEventListener('click', () => {
      if (typeof handlers.onPickFiles === 'function') {
        handlers.onPickFiles();
      }
    });

    dlg.querySelectorAll('[data-fr-toggle]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.frToggle;
        const cur = key === 'autoSyncFolders'
          ? store.get('settings').autoSyncFolders !== false
          : Boolean(store.get('settings')[key]);
        store.updateSettings({ [key]: !cur });
        btn.setAttribute('aria-pressed', String(!cur));
      });
    });

    dlg.querySelectorAll('[data-fr-theme]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const theme = btn.dataset.frTheme;
        store.updateSettings({ theme });
        applyThemeQuick(theme);
        dlg.querySelectorAll('[data-fr-theme]').forEach((el) => {
          el.setAttribute('aria-pressed', String(el.dataset.frTheme === theme));
        });
      });
    });

    const heading = dlg.querySelector('#fr-title');
    if (heading) {
      requestAnimationFrame(() => heading.focus({ preventScroll: true }));
    }
  };

  render();
  dlg.showModal();
  dlg.querySelector('[data-primary]')?.focus();
}

export async function maybeShowFirstRun(handlers = {}) {
  const done = await db.getMeta('firstRunDone', false).catch(() => false);
  if (done) return false;
  const tracks = store.get('tracks') || [];
  if (tracks.length > 0) {
    // Existing user upgrading to this version — mark done silently so we don't interrupt
    await db.setMeta('firstRunDone', true).catch(() => {});
    return false;
  }
  await openFirstRun({ mode: 'first', handlers });
  return true;
}
