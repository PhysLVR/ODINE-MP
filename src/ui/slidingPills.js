/**
 * ODINE — Shared Horizontal Sliding Pill Indicator
 *
 * Automatically attaches and animates a single calm, neutral sliding thumb
 * inside every segmented pill switch across the app (artist discography tabs,
 * album sort switch, stats range switch, settings play-count mode, songs view
 * mode switch, artwork resolution toggle).
 *
 * Separate selectable chips (e.g. `.cat-pill`, `.eq-chip`) are intentionally
 * excluded. Works seamlessly in both LTR and RTL and across full re-renders.
 */

import { bus } from '../core/eventBus.js';

const SWITCH_GROUPS = [
  { container: '.art-disco-tabs', item: '.art-tab', key: 'art-disco-tabs' },
  { container: '.alb-sort', item: '.alb-sort-btn', key: 'alb-sort' },
  { container: '.st-range', item: '.st-range-btn', key: 'st-range' },
  { container: '.pcm-seg', item: 'button', key: 'pcm-seg' },
  { container: '.view-mode-switch', item: '.view-mode-btn', key: 'view-mode-switch' },
  { container: '.art-res-toggle', item: '.art-res-btn', key: 'art-res-toggle' }
];

const CONTAINER_SELECTOR = SWITCH_GROUPS.map((g) => g.container).join(', ');
const lastRectByKey = new Map();
const observedContainers = new WeakSet();
const thumbByContainer = new WeakMap();

let resizeObserver = null;
let initialized = false;
let isSyncing = false;

function getGroupFor(el) {
  for (const group of SWITCH_GROUPS) {
    if (el.matches(group.container)) return group;
  }
  return null;
}

function getActiveItem(container, group) {
  return (
    container.querySelector(`${group.item}.active`) ||
    container.querySelector(`${group.item}[aria-selected="true"]`) ||
    container.querySelector(`${group.item}[aria-pressed="true"]`)
  );
}

function measureItem(container, item) {
  if (!item || item.offsetWidth === 0 || item.offsetHeight === 0) return null;
  const cRect = container.getBoundingClientRect();
  const iRect = item.getBoundingClientRect();
  if (cRect.width === 0 || iRect.width === 0) return null;
  return {
    left: iRect.left - cRect.left - container.clientLeft,
    top: iRect.top - cRect.top - container.clientTop,
    width: iRect.width,
    height: iRect.height
  };
}

function applyGeometry(thumb, rect) {
  thumb.style.width = `${rect.width}px`;
  thumb.style.height = `${rect.height}px`;
  thumb.style.transform = `translate3d(${rect.left}px, ${rect.top}px, 0)`;
}

function getOrCreateThumb(container) {
  let thumb = thumbByContainer.get(container);
  if (thumb && thumb.parentElement === container) return thumb;

  thumb = container.querySelector(':scope > .seg-pill-thumb');
  if (!thumb) {
    thumb = document.createElement('span');
    thumb.className = 'seg-pill-thumb';
    thumb.setAttribute('aria-hidden', 'true');
    container.prepend(thumb);
  }
  if (!container.classList.contains('has-seg-thumb')) {
    container.classList.add('has-seg-thumb');
  }
  thumbByContainer.set(container, thumb);

  if (resizeObserver && !observedContainers.has(container)) {
    observedContainers.add(container);
    resizeObserver.observe(container);
  }

  return thumb;
}

function rectDiffers(a, b) {
  if (!a || !b) return true;
  return (
    Math.abs(a.left - b.left) > 0.5 ||
    Math.abs(a.top - b.top) > 0.5 ||
    Math.abs(a.width - b.width) > 0.5 ||
    Math.abs(a.height - b.height) > 0.5
  );
}

function getStableKey(container, group) {
  if (container.id) return `${group.key}#${container.id}`;
  return group.key;
}

export function syncSlidingPill(container, { immediate = false } = {}) {
  if (isSyncing || !(container instanceof Element)) return;
  const group = getGroupFor(container);
  if (!group) return;

  isSyncing = true;
  try {
    const active = getActiveItem(container, group);
    const thumb = getOrCreateThumb(container);
    const next = measureItem(container, active);

    if (!next) {
      if (thumb.classList.contains('is-ready')) thumb.classList.remove('is-ready');
      return;
    }

    const stableKey = getStableKey(container, group);
    const prev = lastRectByKey.get(stableKey);
    const isFirstMount = !thumb.classList.contains('is-ready');

    if (immediate || (isFirstMount && !prev)) {
      if (!isFirstMount && !rectDiffers(prev, next)) return;
      thumb.classList.add('no-anim');
      applyGeometry(thumb, next);
      if (isFirstMount) thumb.classList.add('is-ready');
      void thumb.offsetWidth;
      thumb.classList.remove('no-anim');
    } else if (isFirstMount && prev && rectDiffers(prev, next)) {
      // Animate smoothly from prior geometry after a full DOM re-render
      thumb.classList.add('no-anim');
      applyGeometry(thumb, prev);
      thumb.classList.add('is-ready');
      void thumb.offsetWidth;
      thumb.classList.remove('no-anim');
      requestAnimationFrame(() => {
        applyGeometry(thumb, next);
      });
    } else if (isFirstMount || rectDiffers(prev, next)) {
      applyGeometry(thumb, next);
      if (isFirstMount) thumb.classList.add('is-ready');
    }

    lastRectByKey.set(stableKey, next);
  } finally {
    isSyncing = false;
  }
}

export function syncAllSlidingPills({ immediate = false } = {}) {
  document.querySelectorAll(CONTAINER_SELECTOR).forEach((el) => {
    syncSlidingPill(el, { immediate });
  });
}

export function initSlidingPills() {
  if (initialized) {
    syncAllSlidingPills();
    return;
  }
  initialized = true;

  if (typeof ResizeObserver === 'function') {
    resizeObserver = new ResizeObserver((entries) => {
      const targets = entries.map((e) => e.target);
      requestAnimationFrame(() => {
        for (const el of targets) {
          syncSlidingPill(el, { immediate: true });
        }
      });
    });
  }

  // Initial pass
  syncAllSlidingPills({ immediate: true });

  // Observe DOM additions & active class / aria-selected flips
  const mo = new MutationObserver((mutations) => {
    if (isSyncing) return;
    const dirty = new Set();
    let rescan = false;

    for (const m of mutations) {
      if (m.type === 'attributes') {
        const target = m.target;
        if (!(target instanceof Element)) continue;
        // Ignore our own thumb and container class mutations to prevent feedback loops
        if (target.classList.contains('seg-pill-thumb')) continue;
        if (target.matches(CONTAINER_SELECTOR)) continue;
        const container = target.closest(CONTAINER_SELECTOR);
        if (container) dirty.add(container);
      } else if (m.type === 'childList') {
        for (const node of m.addedNodes) {
          if (!(node instanceof Element)) continue;
          if (node.classList.contains('seg-pill-thumb')) continue;
          if (node.matches(CONTAINER_SELECTOR)) {
            dirty.add(node);
          } else if (node.querySelector?.(CONTAINER_SELECTOR)) {
            rescan = true;
          }
          const parentContainer = node.closest?.(CONTAINER_SELECTOR);
          if (parentContainer) dirty.add(parentContainer);
        }
      }
    }

    if (rescan) {
      syncAllSlidingPills();
    } else if (dirty.size) {
      dirty.forEach((el) => syncSlidingPill(el));
    }
  });

  mo.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['class', 'aria-selected', 'aria-pressed']
  });

  window.addEventListener('resize', () => {
    syncAllSlidingPills({ immediate: true });
  }, { passive: true });

  bus.on('i18n:changed', () => {
    requestAnimationFrame(() => syncAllSlidingPills({ immediate: true }));
  });

  if (document.fonts?.ready) {
    document.fonts.ready.then(() => syncAllSlidingPills({ immediate: true })).catch(() => {});
  }
}
