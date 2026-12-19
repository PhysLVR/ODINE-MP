/**
 * ODINE — Accessibility & Custom Modal Utilities
 * · Focus Trap + Inert background management for modals
 * · Custom accessible Prompt & Confirm modals (replaces native prompt()/confirm())
 */

const FOCUSABLE_SEL = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function createFocusTrap(modalEl) {
  let prevFocused = null;
  let active = false;

  const getFocusable = () => {
    if (!modalEl) return [];
    return Array.from(modalEl.querySelectorAll(FOCUSABLE_SEL)).filter(
      (el) => !el.hidden && el.offsetParent !== null
    );
  };

  const onKeyDown = (e) => {
    if (!active || e.key !== 'Tab') return;
    const focusable = getFocusable();
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (e.shiftKey) {
      if (document.activeElement === first || !modalEl.contains(document.activeElement)) {
        e.preventDefault();
        last.focus();
      }
    } else if (document.activeElement === last || !modalEl.contains(document.activeElement)) {
      e.preventDefault();
      first.focus();
    }
  };

  return {
    activate() {
      if (active || !modalEl) return;
      active = true;
      prevFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const appEl = document.querySelector('.app');
      if (appEl && !appEl.contains(modalEl)) appEl.setAttribute('inert', '');
      document.addEventListener('keydown', onKeyDown, true);
      requestAnimationFrame(() => {
        const focusable = getFocusable();
        focusable[0]?.focus?.();
      });
    },
    deactivate() {
      if (!active) return;
      active = false;
      document.removeEventListener('keydown', onKeyDown, true);
      const appEl = document.querySelector('.app');
      if (appEl && !document.querySelector('.modal.open, .studio-overlay.open, .odine-dialog-backdrop.open')) {
        appEl.removeAttribute('inert');
      }
      prevFocused?.focus?.();
      prevFocused = null;
    }
  };
}

let dialogBackdrop = null;

function ensureDialogHost() {
  if (dialogBackdrop) return dialogBackdrop;
  dialogBackdrop = document.createElement('div');
  dialogBackdrop.className = 'odine-dialog-backdrop';
  dialogBackdrop.setAttribute('aria-hidden', 'true');
  dialogBackdrop.innerHTML = `
    <div class="odine-dialog-card" role="dialog" aria-modal="true" aria-labelledby="odine-dialog-title">
      <h3 class="odine-dialog-title" id="odine-dialog-title"></h3>
      <p class="odine-dialog-message" id="odine-dialog-msg" hidden></p>
      <input class="odine-dialog-input" id="odine-dialog-input" type="text" hidden>
      <div class="odine-dialog-actions">
        <button class="btn ghost" type="button" id="odine-dialog-cancel">Cancel</button>
        <button class="btn primary" type="button" id="odine-dialog-ok">OK</button>
      </div>
    </div>
  `;
  document.body.appendChild(dialogBackdrop);
  return dialogBackdrop;
}

export function showPromptModal({ title = '', defaultValue = '', placeholder = '', okText = 'تأیید', cancelText = 'انصراف' } = {}) {
  return new Promise((resolve) => {
    const host = ensureDialogHost();
    const titleEl = host.querySelector('#odine-dialog-title');
    const msgEl = host.querySelector('#odine-dialog-msg');
    const inputEl = host.querySelector('#odine-dialog-input');
    const okBtn = host.querySelector('#odine-dialog-ok');
    const cancelBtn = host.querySelector('#odine-dialog-cancel');
    const trap = createFocusTrap(host);

    titleEl.textContent = title;
    msgEl.hidden = true;
    inputEl.hidden = false;
    inputEl.value = defaultValue;
    inputEl.placeholder = placeholder;
    okBtn.textContent = okText;
    cancelBtn.textContent = cancelText;
    okBtn.classList.remove('danger');

    host.classList.add('open');
    host.setAttribute('aria-hidden', 'false');
    trap.activate();
    requestAnimationFrame(() => {
      inputEl.focus();
      inputEl.select();
    });

    const cleanup = (val) => {
      host.classList.remove('open');
      host.setAttribute('aria-hidden', 'true');
      trap.deactivate();
      okBtn.removeEventListener('click', onOk);
      cancelBtn.removeEventListener('click', onCancel);
      host.removeEventListener('click', onBackdrop);
      inputEl.removeEventListener('keydown', onKey);
      resolve(val);
    };

    const onOk = () => cleanup(inputEl.value);
    const onCancel = () => cleanup(null);
    const onBackdrop = (e) => { if (e.target === host) cleanup(null); };
    const onKey = (e) => {
      if (e.key === 'Enter') { e.preventDefault(); cleanup(inputEl.value); }
      else if (e.key === 'Escape') { e.preventDefault(); cleanup(null); }
    };

    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
    host.addEventListener('click', onBackdrop);
    inputEl.addEventListener('keydown', onKey);
  });
}

export function showConfirmModal({ title = '', message = '', okText = 'تأیید', cancelText = 'انصراف', danger = false } = {}) {
  return new Promise((resolve) => {
    const host = ensureDialogHost();
    const titleEl = host.querySelector('#odine-dialog-title');
    const msgEl = host.querySelector('#odine-dialog-msg');
    const inputEl = host.querySelector('#odine-dialog-input');
    const okBtn = host.querySelector('#odine-dialog-ok');
    const cancelBtn = host.querySelector('#odine-dialog-cancel');
    const trap = createFocusTrap(host);

    titleEl.textContent = title;
    msgEl.textContent = message;
    msgEl.hidden = !message;
    inputEl.hidden = true;
    okBtn.textContent = okText;
    cancelBtn.textContent = cancelText;
    okBtn.classList.toggle('danger', Boolean(danger));

    host.classList.add('open');
    host.setAttribute('aria-hidden', 'false');
    trap.activate();

    const cleanup = (val) => {
      host.classList.remove('open');
      host.setAttribute('aria-hidden', 'true');
      trap.deactivate();
      okBtn.removeEventListener('click', onOk);
      cancelBtn.removeEventListener('click', onCancel);
      host.removeEventListener('click', onBackdrop);
      document.removeEventListener('keydown', onKey);
      resolve(val);
    };

    const onOk = () => cleanup(true);
    const onCancel = () => cleanup(false);
    const onBackdrop = (e) => { if (e.target === host) cleanup(false); };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); cleanup(false); }
    };

    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
    host.addEventListener('click', onBackdrop);
    document.addEventListener('keydown', onKey);
  });
}

export function showShortcutsSheet() {
  return showConfirmModal({
    title: 'میانبرهای کیبورد (Keyboard Shortcuts)',
    message:
      'Space / K: پخش و توقف\n' +
      '← / →: ۵ ثانیه عقب/جلو  ·  J / L: ۱۰ ثانیه عقب/جلو\n' +
      'N / P یا Shift+←/→: آهنگ بعدی / قبلی\n' +
      '↑ / ↓: تنظیم صدا ±۵٪  ·  M: قطع/وصل صدا\n' +
      '0 تا 9: پرش به ۰٪ تا ۹۰٪ آهنگ\n' +
      'S: تصادفی  ·  R: تکرار  ·  F / H: علاقه‌مندی\n' +
      'Q: صف پخش  ·  Y: متن آهنگ  ·  O: صفحه در حال پخش  ·  B: سایدبار\n' +
      '?: نمایش این راهنما  ·  Esc: بستن مودال‌ها و پنل‌ها',
    okText: 'بستن',
    cancelText: 'بستن'
  });
}
