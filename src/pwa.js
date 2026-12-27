/**
 * ODINE — PWA install helper (Android WebAPK / desktop install prompt).
 * Chrome fires `beforeinstallprompt` when the app meets installability
 * criteria. We keep it and trigger it from the in-app Install button,
 * and detect already-installed state across standalone, localStorage,
 * and `navigator.getInstalledRelatedApps()`.
 */

const INSTALL_FLAG_KEY = 'odine_pwa_installed';

let deferredPrompt = null;
let installed = readPersistedInstalled();
const listeners = new Set();

function readPersistedInstalled() {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(INSTALL_FLAG_KEY) === '1';
  } catch {
    return false;
  }
}

function setPersistedInstalled(val) {
  installed = Boolean(val);
  try {
    if (typeof localStorage === 'undefined') return;
    if (installed) localStorage.setItem(INSTALL_FLAG_KEY, '1');
    else localStorage.removeItem(INSTALL_FLAG_KEY);
  } catch {
    /* ignore */
  }
}

export function isNativeCapacitor() {
  return Boolean(
    typeof window !== 'undefined' &&
    window.Capacitor &&
    typeof window.Capacitor.isNativePlatform === 'function' &&
    window.Capacitor.isNativePlatform()
  );
}

export function isStandaloneMode() {
  if (isNativeCapacitor()) return true;
  if (window.navigator.standalone === true) return true;
  if (!window.matchMedia) return false;
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    window.matchMedia('(display-mode: minimal-ui)').matches ||
    window.matchMedia('(display-mode: window-controls-overlay)').matches
  );
}

export function isIOSDevice() {
  const ua = navigator.userAgent || '';
  return /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

export function isAndroidDevice() {
  return /Android/i.test(navigator.userAgent || '');
}

export function canPromptInstall() {
  if (isNativeCapacitor()) return false;
  return Boolean(deferredPrompt || window.__odineInstallPrompt);
}

export function isAppInstalled() {
  return isNativeCapacitor() || installed || isStandaloneMode();
}

function emit() {
  listeners.forEach((fn) => {
    try {
      fn({ installed: isAppInstalled(), canPrompt: canPromptInstall() });
    } catch {
      /* ignore */
    }
  });
}

export function onInstallChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function getInstallState() {
  return { installed: isAppInstalled(), canPrompt: canPromptInstall() };
}

export async function promptInstall() {
  if (isAppInstalled()) return { ok: false, outcome: 'installed' };
  const evt = deferredPrompt || window.__odineInstallPrompt;
  if (!evt) return { ok: false, outcome: 'unavailable' };
  deferredPrompt = null;
  window.__odineInstallPrompt = null;
  try {
    evt.prompt();
    const choice = await evt.userChoice;
    if (choice && choice.outcome === 'accepted') {
      setPersistedInstalled(true);
      emit();
      return { ok: true, outcome: 'accepted' };
    }
    emit();
    return { ok: false, outcome: (choice && choice.outcome) || 'dismissed' };
  } catch {
    emit();
    return { ok: false, outcome: 'error' };
  }
}

async function checkRelatedInstalledApps() {
  if (typeof navigator === 'undefined' || typeof navigator.getInstalledRelatedApps !== 'function') return;
  try {
    const apps = await navigator.getInstalledRelatedApps();
    if (Array.isArray(apps) && apps.length > 0) {
      if (!installed) {
        setPersistedInstalled(true);
        emit();
      }
    }
  } catch {
    /* ignore */
  }
}

export function initPwaInstall() {
  if (isNativeCapacitor()) return;

  if (isStandaloneMode()) {
    setPersistedInstalled(true);
  }

  if (window.__odineInstallPrompt) {
    deferredPrompt = window.__odineInstallPrompt;
    // Browser offered install prompt => app is not currently installed
    if (!isStandaloneMode()) setPersistedInstalled(false);
  }

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
    window.__odineInstallPrompt = e;
    if (!isStandaloneMode()) setPersistedInstalled(false);
    emit();
  });

  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    window.__odineInstallPrompt = null;
    setPersistedInstalled(true);
    emit();
  });

  const mq = window.matchMedia && window.matchMedia('(display-mode: standalone)');
  if (mq && mq.addEventListener) {
    mq.addEventListener('change', () => {
      if (isStandaloneMode()) setPersistedInstalled(true);
      emit();
    });
  }

  checkRelatedInstalledApps();
}
