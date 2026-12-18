/**
 * ODINE — Non-Intrusive Toast Notification System
 */
let container = null;

function ensureContainer() {
  if (!container) {
    container = document.createElement('div');
    container.className = 'toast-container';
    container.setAttribute('aria-live', 'polite');
    document.body.appendChild(container);
  }
  return container;
}

const MAX_TOASTS = 2;

export function showToast(message, durationMs = 2400) {
  const host = ensureContainer();

  // Deduplicate: if the same message is already visible, refresh it instead of stacking
  const existing = Array.from(host.querySelectorAll('.toast'));
  const dup = existing.find((node) => node.textContent === message);
  if (dup) {
    dup.remove();
  }

  // Cap total visible toasts so rapid actions never flood the screen
  while (host.children.length >= MAX_TOASTS) {
    host.firstElementChild?.remove();
  }

  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = message;
  host.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.2s ease';
    setTimeout(() => el.remove(), 220);
  }, durationMs);
}
