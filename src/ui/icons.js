import { escapeHtml } from '../core/utils.js';

/**
 * ODINE — SVG Sprite Icon Helper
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

export function renderArt(track, cls = '') {
  const ph = `ph-${Number(track?.ph) || 1}`;
  const safeCover = sanitizeImageUrl(track?.cover);
  if (safeCover) {
    return `<span class="art ${escapeHtml(cls)}" aria-hidden="true"><img src="${escapeHtml(safeCover)}" alt="" loading="lazy" decoding="async"></span>`;
  }
  return `<span class="art ${ph} is-empty ${escapeHtml(cls)}" aria-hidden="true"></span>`;
}
