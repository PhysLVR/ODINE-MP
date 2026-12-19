import { escapeHtml } from '../core/utils.js';
import { store } from '../core/store.js';

/**
 * ODINE — SVG Sprite Icon Helper & Shared Artwork Renderer
 */
export function icon(id, cls = '') {
  return `<svg class="icon ${cls}" aria-hidden="true" focusable="false"><use href="#${escapeHtml(id)}"/></svg>`;
}

export function sanitizeImageUrl(url) {
  if (!url || typeof url !== 'string') return '';
  const trimmed = url.trim();
  if (/^data:image\/(?:jpeg|jpg|png|webp|gif|avif|bmp);base64,[A-Za-z0-9+/=\s]+$/i.test(trimmed)) {
    return trimmed;
  }
  if (/^(?:blob:|https?:\/\/)/i.test(trimmed)) {
    return trimmed;
  }
  return '';
}

export function getEmptyCoverMarkup(track, { compact = false } = {}) {
  const style = store.get('settings')?.emptyCoverStyle || 'aurora';
  if (style === 'vinyl') {
    return `<div class="np-empty-emblem" aria-hidden="true"><div class="np-empty-disc"><div class="np-empty-hub"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/></svg></div></div></div>`;
  }
  if (style === 'wave') {
    return `<div class="np-empty-emblem" aria-hidden="true"><div class="np-empty-wave"><span></span><span></span><span></span><span></span><span></span><span></span><span></span><span></span></div></div>`;
  }
  if (style === 'od' || style === 'monogram') {
    const fmt = escapeHtml((track?.format || 'AUDIO').toUpperCase());
    return `<div class="np-empty-emblem" aria-hidden="true"><div class="np-empty-od">
      <svg viewBox="0 0 180 180" fill="none" aria-hidden="true">
        <circle cx="90" cy="90" r="76" stroke="currentColor" stroke-opacity="0.12" stroke-width="1.2"/>
        <circle cx="90" cy="90" r="64" stroke="currentColor" stroke-opacity="0.16" stroke-width="1.4" stroke-dasharray="3 5"/>
        <circle cx="90" cy="90" r="52" stroke="currentColor" stroke-opacity="0.12" stroke-width="1.2"/>
        <circle cx="70" cy="90" r="26" stroke="currentColor" stroke-opacity="0.86" stroke-width="8.5"/>
        <circle cx="70" cy="90" r="5" fill="currentColor" fill-opacity="0.86"/>
        <path d="M98 64 L98 116 L111 116 C127 116 138 105 138 90 C138 75 127 64 111 64 Z" stroke="currentColor" stroke-opacity="0.86" stroke-width="8.5" stroke-linejoin="round" fill="none"/>
        <rect x="46" y="132" width="3" height="10" rx="1.5" fill="currentColor" fill-opacity="0.38"/>
        <rect x="53" y="128" width="3" height="18" rx="1.5" fill="currentColor" fill-opacity="0.58"/>
        <rect x="60" y="133" width="3" height="8" rx="1.5" fill="currentColor" fill-opacity="0.42"/>
        <rect x="117" y="133" width="3" height="8" rx="1.5" fill="currentColor" fill-opacity="0.42"/>
        <rect x="124" y="128" width="3" height="18" rx="1.5" fill="currentColor" fill-opacity="0.58"/>
        <rect x="131" y="132" width="3" height="10" rx="1.5" fill="currentColor" fill-opacity="0.38"/>
      </svg>
      ${compact ? '' : `<span class="np-empty-tag">${fmt}</span>`}
    </div></div>`;
  }
  // Default: 'aurora'
  return `<div class="np-empty-emblem" aria-hidden="true"><div class="np-empty-aurora"><div class="np-empty-aurora-ring"><div class="np-empty-aurora-core"></div></div></div></div>`;
}

export function renderArt(track, cls = '') {
  const ph = `ph-${Number(track?.ph) || 1}`;
  const safeCover = sanitizeImageUrl(track?.cover);
  if (safeCover) {
    return `<span class="art ${escapeHtml(cls)}" aria-hidden="true"><img src="${escapeHtml(safeCover)}" alt="" loading="lazy" decoding="async"></span>`;
  }
  return `<span class="art ${ph} is-empty ${escapeHtml(cls)}" aria-hidden="true">${getEmptyCoverMarkup(track, { compact: true })}</span>`;
}
