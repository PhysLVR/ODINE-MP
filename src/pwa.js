/**
 * ODINE — PWA install helper (Android WebAPK / desktop install prompt).
 * Chrome fires `beforeinstallprompt` when the app meets installability
 * criteria. We keep it and trigger it from the in-app Install button.
 */

let deferredPrompt = null;
let installed = false;
const listeners = new Set();

export function isNativeCapacitor() {
  return Boolean(
    typeof window !== 'undefined' &&
    window.Capacitor &&
    typeof window.Capacitor.isNativePlatform === 'function' &&
    window.Capacitor.isNativePlatform()
  );
}

export function isStandaloneMode() {
  return (
    isNativeCapacitor() ||
    (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) ||
    window.navigator.standalone === true
  );
}

export function isIOSDevice() {
  const ua = navigator.userAgent || '';
  return /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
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

export function initPwaInstall() {
  if (isNativeCapacitor()) return;
  if (window.__odineInstallPrompt) deferredPrompt = window.__odineInstallPrompt;
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
    window.__odineInstallPrompt = e;
    emit();
  });
  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    window.__odineInstallPrompt = null;
    installed = true;
    emit();
  });
  const mq = window.matchMedia && window.matchMedia('(display-mode: standalone)');
  if (mq && mq.addEventListener) mq.addEventListener('change', emit);
}
