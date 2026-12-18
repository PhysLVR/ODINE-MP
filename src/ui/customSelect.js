/**
 * ODINE — Custom Accessible Floating Dropdowns
 * Upgrades every `.select-wrap > select.select` into a styled Odine popover menu
 * while keeping the underlying native <select> in sync for all existing listeners.
 */

let activeCloseFn = null;

export function closeActiveCustomSelect() {
  if (activeCloseFn) {
    activeCloseFn();
    activeCloseFn = null;
  }
}

function positionMenu(trigger, menu) {
  const rect = trigger.getBoundingClientRect();
  const isRtl = document.documentElement.dir === 'rtl';
  menu.style.minWidth = `${Math.max(rect.width, 160)}px`;
  menu.classList.add('open');
  const mRect = menu.getBoundingClientRect();

  let left = isRtl ? rect.right - mRect.width : rect.left;
  left = Math.max(10, Math.min(window.innerWidth - mRect.width - 10, left));

  let top = rect.bottom + 6;
  if (top + mRect.height > window.innerHeight - 10 && rect.top - mRect.height - 6 >= 10) {
    top = rect.top - mRect.height - 6;
  }
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

function enhanceSelect(selectEl) {
  if (!selectEl || selectEl.dataset.csEnhanced === '1') return;
  const wrap = selectEl.closest('.select-wrap');
  if (!wrap) return;

  selectEl.dataset.csEnhanced = '1';
  selectEl.classList.add('cs-native-hidden');
  wrap.classList.add('cs-wrap');

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'cs-trigger';
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');

  const labelEl = document.createElement('span');
  labelEl.className = 'cs-label ell';
  trigger.appendChild(labelEl);

  const chev = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  chev.setAttribute('class', 'icon cs-chev');
  chev.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', '#i-chev-down');
  chev.appendChild(use);
  trigger.appendChild(chev);

  wrap.insertBefore(trigger, selectEl);

  const menu = document.createElement('div');
  menu.className = 'cs-menu';
  menu.setAttribute('role', 'listbox');
  document.body.appendChild(menu);

  let isOpen = false;

  const syncLabel = () => {
    const opt = selectEl.options[selectEl.selectedIndex];
    labelEl.textContent = opt ? opt.textContent : '';
  };

  const buildOptions = () => {
    menu.innerHTML = '';
    Array.from(selectEl.options).forEach((opt, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cs-option' + (idx === selectEl.selectedIndex ? ' selected' : '');
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', String(idx === selectEl.selectedIndex));
      btn.dataset.value = opt.value;
      btn.innerHTML = `<span class="ell">${opt.textContent}</span><span class="cs-dot" aria-hidden="true"></span>`;
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (selectEl.value !== opt.value) {
          selectEl.value = opt.value;
          selectEl.dispatchEvent(new Event('change', { bubbles: true }));
        }
        syncLabel();
        closeMenu();
        trigger.focus();
      });
      menu.appendChild(btn);
    });
  };

  const closeMenu = () => {
    if (!isOpen) return;
    isOpen = false;
    menu.classList.remove('open');
    trigger.setAttribute('aria-expanded', 'false');
    wrap.classList.remove('open');
    if (activeCloseFn === closeMenu) activeCloseFn = null;
  };

  const openMenu = () => {
    if (isOpen) {
      closeMenu();
      return;
    }
    closeActiveCustomSelect();
    buildOptions();
    isOpen = true;
    wrap.classList.add('open');
    trigger.setAttribute('aria-expanded', 'true');
    positionMenu(trigger, menu);
    activeCloseFn = closeMenu;
  };

  trigger.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    openMenu();
  });

  trigger.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!isOpen) {
        openMenu();
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const next = e.key === 'ArrowDown' ? 1 : -1;
        const len = selectEl.options.length;
        const targetIdx = (selectEl.selectedIndex + next + len) % len;
        selectEl.selectedIndex = targetIdx;
        selectEl.dispatchEvent(new Event('change', { bubbles: true }));
        syncLabel();
        buildOptions();
      }
    } else if (e.key === 'Escape') {
      closeMenu();
    }
  });

  selectEl.addEventListener('change', syncLabel);

  // Watch for dynamic option text changes (e.g. i18n language switches)
  const obs = new MutationObserver(syncLabel);
  obs.observe(selectEl, { childList: true, subtree: true, characterData: true });

  syncLabel();
}

export function initCustomSelects() {
  document.querySelectorAll('.select-wrap > select.select').forEach(enhanceSelect);

  document.addEventListener('pointerdown', (e) => {
    if (!activeCloseFn) return;
    if (e.target.closest('.cs-menu') || e.target.closest('.cs-trigger')) return;
    closeActiveCustomSelect();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeActiveCustomSelect();
  });
  window.addEventListener('resize', closeActiveCustomSelect, { passive: true });
}

export function refreshCustomSelectLabels() {
  document.querySelectorAll('.select-wrap > select.select[data-cs-enhanced="1"]').forEach((sel) => {
    const label = sel.closest('.select-wrap')?.querySelector('.cs-label');
    const opt = sel.options[sel.selectedIndex];
    if (label && opt) label.textContent = opt.textContent;
  });
}
