/**
 * ODINE — SVG Sprite Icon Helper
 */
export function icon(id, cls = '') {
  return `<svg class="icon ${cls}" aria-hidden="true" focusable="false"><use href="#${id}"/></svg>`;
}

export function renderArt(track, cls = '') {
  const ph = `ph-${track?.ph || 1}`;
  if (track?.cover) {
    return `<span class="art ${cls}" aria-hidden="true"><img src="${track.cover}" alt="" loading="lazy" decoding="async"></span>`;
  }
  return `<span class="art ${ph} is-empty ${cls}" aria-hidden="true"></span>`;
}
