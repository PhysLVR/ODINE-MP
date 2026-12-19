import { store } from '../core/store.js';
import { bus } from '../core/eventBus.js';
import { t, num } from '../i18n/index.js';
import { escapeHtml, formatTime, getInitials, normalizeText, splitArtistsList } from '../core/utils.js';
import { icon, renderArt } from './icons.js';
import { getCachedArtistPhoto, fetchAndCacheArtistPhoto } from '../core/artistPhotos.js';
import { songsToWeights, prepareItems, squarify, formatPlays } from '../core/treemapLayout.js';
import { router, albumKeyOf } from '../core/router.js';
import { ensureDerived, findAlbumByKey, findArtistByName } from '../core/derived.js';
import { stats } from '../core/stats.js';
import { renderStatsPage, bindStatsPageEvents, initStatsPage } from './pages/statsPage.js';
import { renderAlbumPage, bindAlbumPageEvents } from './pages/albumPage.js';
import { renderArtistPage, bindArtistPageEvents } from './pages/artistPage.js';
import { multiSelect } from './multiSelect.js';
import { exportPlaylistJson, exportPlaylistM3u8, parsePlaylistText, matchEntriesToLibrary } from '../core/playlistIO.js';
import { db } from '../storage/db.js';
import { showToast } from './toast.js';

/**
 * ODINE — High-Performance View Renderer
 * · Renders ONLY the active view (hidden views stay dirty until opened)
 * · Instant DOM-patching (< 0.2ms) for track switch & favorite toggles
 * · Progressive chunked rendering for Songs/Favorites (instant paint for 450+ tracks)
 * · Idle-queued dominant tint sampling (zero frame drops on Home)
 */

const PLACEHOLDER_TINTS = {
  1: 'rgba(99, 102, 241, 0.32)',
  2: 'rgba(20, 150, 140, 0.34)',
  3: 'rgba(139, 92, 246, 0.3)',
  4: 'rgba(206, 88, 114, 0.32)',
  5: 'rgba(16, 150, 110, 0.32)',
  6: 'rgba(202, 128, 54, 0.32)'
};

const SONGS_CHUNK_SIZE = 60;
const tintCache = new Map();
const tintQueue = [];
let tintBusy = false;

let carouselIndex = 0;
let activeCategory = 'all';

// Dirty-view tracking so we NEVER rebuild hidden views
const ALL_VIEWS = ['home', 'songs', 'albums', 'album', 'artists', 'artist', 'playlists', 'favorites', 'stats'];
const dirtyViews = new Set(ALL_VIEWS);

// Progressive chunk state for Songs & Favorites tables
const tableChunks = {
  songs: { tracks: [], rendered: 0, label: '' },
  favorites: { tracks: [], rendered: 0, label: '' }
};

// Cached derived arrays invalidated only when tracks/query/sort/split change (see core/derived.js)

function drainTintQueue() {
  if (tintBusy || !tintQueue.length) return;
  tintBusy = true;
  const runNext = () => {
    const track = tintQueue.shift();
    if (!track || !track.cover) {
      tintBusy = false;
      return;
    }
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = 8;
        canvas.height = 8;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (ctx) {
          ctx.drawImage(img, 0, 0, 8, 8);
          const { data } = ctx.getImageData(0, 0, 8, 8);
          let r = 0; let g = 0; let b = 0; let count = 0;
          for (let i = 0; i < data.length; i += 4) {
            const lum = data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114;
            if (lum < 22 || lum > 235) continue;
            r += data[i]; g += data[i + 1]; b += data[i + 2]; count++;
          }
          if (count > 0) {
            const rgba = `rgba(${Math.round(r / count)}, ${Math.round(g / count)}, ${Math.round(b / count)}, 0.38)`;
            tintCache.set(track.cover, rgba);
            document.querySelectorAll(`.pop-card[data-track-id="${CSS.escape(track.id)}"]`).forEach((el) => {
              el.style.setProperty('--card-tint', rgba);
            });
          }
        }
      } catch { /* ignore */ }
      if (tintQueue.length) {
        scheduleIdle(runNext);
      } else {
        tintBusy = false;
      }
    };
    img.onerror = () => {
      if (tintQueue.length) scheduleIdle(runNext);
      else tintBusy = false;
    };
    img.src = track.cover;
  };
  scheduleIdle(runNext);
}

function scheduleIdle(fn) {
  if (typeof requestIdleCallback === 'function') {
    requestIdleCallback(fn, { timeout: 250 });
  } else {
    setTimeout(fn, 32);
  }
}

function getCardTint(track) {
  if (!track?.cover) return PLACEHOLDER_TINTS[track?.ph || 1] || PLACEHOLDER_TINTS[1];
  if (tintCache.has(track.cover)) return tintCache.get(track.cover);
  const fallback = PLACEHOLDER_TINTS[track?.ph || 2] || PLACEHOLDER_TINTS[2];
  tintCache.set(track.cover, fallback);
  tintQueue.push(track);
  drainTintQueue();
  return fallback;
}

function getHomeCategories(tracks, favorites) {
  const cats = [
    { id: 'all', label: t('views.catAll'), show: true },
    { id: 'recent', label: t('views.catRecent'), show: tracks.length > 0 },
    { id: 'synced', label: t('views.catSynced'), show: tracks.some((tr) => tr.lyricFormat === 'synced' || tr.lyricFormat === 'enhanced') },
    { id: 'lyrics', label: t('views.catLyrics'), show: tracks.some((tr) => Boolean(tr.lyricFormat)) },
    { id: 'favorites', label: t('views.catFavorites'), show: favorites.size > 0 },
    { id: 'lossless', label: t('views.catLossless'), show: tracks.some((tr) => /FLAC|WAV|AIFF|ALAC/i.test(tr.format || '')) },
    { id: 'mp3', label: t('views.catMp3'), show: tracks.some((tr) => /MP3/i.test(tr.format || '')) }
  ];
  return cats.filter((c) => c.show);
}

function applyCategoryFilter(tracks, categoryId, favorites) {
  switch (categoryId) {
    case 'recent':
      return [...tracks].sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
    case 'synced':
      return tracks.filter((tr) => tr.lyricFormat === 'synced' || tr.lyricFormat === 'enhanced');
    case 'lyrics':
      return tracks.filter((tr) => Boolean(tr.lyricFormat));
    case 'favorites':
      return tracks.filter((tr) => favorites.has(tr.id));
    case 'lossless':
      return tracks.filter((tr) => /FLAC|WAV|AIFF|ALAC/i.test(tr.format || ''));
    case 'mp3':
      return tracks.filter((tr) => /MP3/i.test(tr.format || ''));
    case 'all':
    default:
      return tracks;
  }
}

function getCarouselOffset(idx, activeIdx, total) {
  if (total <= 1) return '0';
  let diff = idx - activeIdx;
  if (total >= 5) {
    if (diff > total / 2) diff -= total;
    if (diff < -total / 2) diff += total;
  }
  if (diff === 0) return '0';
  if (diff === -1) return '-1';
  if (diff === 1) return '1';
  if (diff === -2) return '-2';
  if (diff === 2) return '2';
  return 'hidden';
}

let suppressHcClickUntil = 0;

function updateCarouselOffsets() {
  const stage = document.getElementById('hc-stage');
  if (!stage) return;
  const cards = stage.querySelectorAll('.hc-card');
  const total = cards.length;
  if (!total) return;
  carouselIndex = ((carouselIndex % total) + total) % total;
  cards.forEach((card, i) => {
    card.dataset.offset = getCarouselOffset(i, carouselIndex, total);
    card.style.transform = '';
    card.style.opacity = '';
    card.style.zIndex = '';
  });
}

function getCircularDiff(idx, activeIdx, total) {
  let diff = idx - activeIdx;
  if (total >= 3) {
    if (diff > total / 2) diff -= total;
    if (diff < -total / 2) diff += total;
  }
  return diff;
}

function lerpStop(absPos, stops) {
  if (absPos <= 0) return stops[0];
  if (absPos <= 1) return stops[0] + (stops[1] - stops[0]) * absPos;
  if (absPos <= 2) return stops[1] + (stops[2] - stops[1]) * (absPos - 1);
  if (absPos <= 3) return stops[2] + (stops[3] - stops[2]) * (absPos - 2);
  return stops[3];
}

function applyCarouselDragFrame(stage, dx) {
  const cards = stage.querySelectorAll('.hc-card');
  const total = cards.length;
  if (total <= 1) return;

  const refCard = stage.querySelector('.hc-card[data-offset="0"]') || cards[0];
  const cardW = refCard?.offsetWidth || 260;
  const dragSpan = Math.max(120, cardW * 0.62);
  const maxSteps = Math.min(2, total - 1);
  const rawProgress = dx / dragSpan;
  const progress = Math.max(-maxSteps, Math.min(maxSteps, rawProgress));

  cards.forEach((card, i) => {
    const diff = getCircularDiff(i, carouselIndex, total);
    const pos = diff + progress;
    const absPos = Math.abs(pos);

    if (absPos >= 3.05) {
      card.style.opacity = '0';
      card.style.zIndex = '1';
      card.style.transform = `translate3d(${pos < 0 ? -104 : 104}%, 0, 0) scale(0.62)`;
      return;
    }

    const xPct = (pos < 0 ? -1 : 1) * lerpStop(absPos, [0, 44, 80, 104]);
    const scale = lerpStop(absPos, [1, 0.84, 0.71, 0.62]);
    const opacity = lerpStop(absPos, [1, 0.78, 0.44, 0]);
    const zIndex = Math.max(1, 5 - Math.round(absPos));

    card.style.transform = `translate3d(${xPct}%, 0, 0) scale(${scale})`;
    card.style.opacity = String(opacity);
    card.style.zIndex = String(zIndex);
  });
}

function bindCarouselSwipe(stageRoot) {
  let dragging = false;
  let axis = null; // 'x' | 'y' | null
  let activeStage = null;
  let startX = 0;
  let startY = 0;
  let lastX = 0;
  let lastT = 0;
  let velocityX = 0;
  let rafId = 0;
  let pendingDx = 0;

  const scheduleFrame = (stage, dx) => {
    pendingDx = dx;
    if (rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      if (activeStage) applyCarouselDragFrame(stage, pendingDx);
    });
  };

  const endGesture = () => {
    if (!dragging) return;
    const stage = activeStage;
    const wasHorizontal = axis === 'x';
    const dx = lastX - startX;
    const vx = velocityX;

    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }

    dragging = false;
    axis = null;
    activeStage = null;

    if (stage) {
      stage.classList.remove('is-dragging');
      if (wasHorizontal) {
        const cards = stage.querySelectorAll('.hc-card');
        const total = cards.length;
        const refCard = stage.querySelector('.hc-card[data-offset="0"]') || cards[0];
        const cardW = refCard?.offsetWidth || 260;
        const dragSpan = Math.max(120, cardW * 0.62);
        const distThreshold = dragSpan * 0.26;
        const flickThreshold = 0.32; // px/ms

        let deltaIdx = 0;
        if (total > 1) {
          if (Math.abs(dx) > dragSpan * 1.15) {
            deltaIdx = -Math.round(dx / dragSpan);
          } else if (dx <= -distThreshold || vx <= -flickThreshold) {
            deltaIdx = 1;
          } else if (dx >= distThreshold || vx >= flickThreshold) {
            deltaIdx = -1;
          }
        }

        if (deltaIdx !== 0) {
          carouselIndex += deltaIdx;
        }
        updateCarouselOffsets();
        if (Math.abs(dx) > 8) {
          suppressHcClickUntil = Date.now() + 260;
        }
      }
    }
  };

  stageRoot.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) return;
    const stage = e.target.closest('#hc-stage');
    if (!stage) return;
    const t0 = e.touches[0];
    dragging = true;
    axis = null;
    activeStage = stage;
    startX = lastX = t0.clientX;
    startY = t0.clientY;
    lastT = performance.now();
    velocityX = 0;
  }, { passive: true });

  stageRoot.addEventListener('touchmove', (e) => {
    if (!dragging || !activeStage || e.touches.length !== 1) return;
    const touch = e.touches[0];
    const dx = touch.clientX - startX;
    const dy = touch.clientY - startY;

    if (!axis) {
      if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
      axis = Math.abs(dx) >= Math.abs(dy) ? 'x' : 'y';
      if (axis === 'x') {
        activeStage.classList.add('is-dragging');
      } else {
        dragging = false;
        activeStage = null;
        return;
      }
    }

    if (axis === 'x') {
      e.preventDefault();
      const now = performance.now();
      const dt = now - lastT;
      if (dt > 0) {
        const instV = (touch.clientX - lastX) / dt;
        velocityX = velocityX * 0.4 + instV * 0.6;
      }
      lastX = touch.clientX;
      lastT = now;
      scheduleFrame(activeStage, dx);
    }
  }, { passive: false });

  stageRoot.addEventListener('touchend', endGesture, { passive: true });
  stageRoot.addEventListener('touchcancel', endGesture, { passive: true });
}

function renderArtistLinks(rawArtist = '') {
  const splitEnabled = store.get('settings')?.splitArtists !== false;
  const parts = splitArtistsList(rawArtist || 'Unknown', splitEnabled);
  if (parts.length <= 1) {
    const label = parts[0] || rawArtist || 'Unknown';
    return `<a class="artist-link" href="${router.artistHref(label)}">${escapeHtml(label)}</a>`;
  }
  return parts
    .map((name) => `<a class="artist-link" href="${router.artistHref(name)}">${escapeHtml(name)}</a>`)
    .join('<span class="artist-sep">, </span>');
}

function buildMixTracks(mixId, tracks) {
  const counts = store.get('playCounts') || {};
  const recentIds = store.get('recentIds') || [];
  if (mixId === 'heavy') {
    return [...tracks].sort((a, b) => (counts[b.id] || 0) - (counts[a.id] || 0)).slice(0, 20);
  }
  if (mixId === 'recent') {
    const list = recentIds.map((id) => tracks.find((tr) => tr.id === id)).filter(Boolean);
    return list.length ? list.slice(0, 20) : tracks.slice(0, 20);
  }
  if (mixId === 'forgotten') {
    return [...tracks].sort((a, b) => (counts[a.id] || 0) - (counts[b.id] || 0)).slice(0, 20);
  }
  if (mixId === 'synced') {
    return tracks.filter((tr) => tr.lyricFormat === 'synced' || tr.lyricFormat === 'enhanced').slice(0, 20);
  }
  return tracks.slice(0, 20);
}

function getMixCoverSvg(mixId) {
  switch (mixId) {
    case 'heavy':
      return `<svg viewBox="0 0 160 160" width="100%" height="100%" aria-hidden="true" preserveAspectRatio="xMidYMid slice">
        <defs><linearGradient id="mx-h" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#312e81"/><stop offset="55%" stop-color="#4f46e5"/><stop offset="100%" stop-color="#9333ea"/></linearGradient></defs>
        <rect width="160" height="160" fill="url(#mx-h)"/>
        <circle cx="80" cy="80" r="62" fill="none" stroke="rgba(255,255,255,0.16)" stroke-width="1.5"/>
        <circle cx="80" cy="80" r="44" fill="none" stroke="rgba(255,255,255,0.28)" stroke-width="2"/>
        <circle cx="80" cy="80" r="24" fill="rgba(255,255,255,0.16)"/>
        <path d="M80 18 A62 62 0 0 1 142 80" fill="none" stroke="rgba(255,255,255,0.68)" stroke-width="4" stroke-linecap="round"/>
      </svg>`;
    case 'recent':
      return `<svg viewBox="0 0 160 160" width="100%" height="100%" aria-hidden="true" preserveAspectRatio="xMidYMid slice">
        <defs><linearGradient id="mx-r" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#0f766e"/><stop offset="60%" stop-color="#0284c7"/><stop offset="100%" stop-color="#2563eb"/></linearGradient></defs>
        <rect width="160" height="160" fill="url(#mx-r)"/>
        <path d="M0 112 Q40 72 80 100 T160 76 L160 160 L0 160 Z" fill="rgba(255,255,255,0.12)"/>
        <path d="M0 128 Q45 92 90 116 T160 98" fill="none" stroke="rgba(255,255,255,0.55)" stroke-width="2.5" stroke-linecap="round"/>
        <circle cx="116" cy="48" r="18" fill="rgba(255,255,255,0.18)"/>
      </svg>`;
    case 'forgotten':
      return `<svg viewBox="0 0 160 160" width="100%" height="100%" aria-hidden="true" preserveAspectRatio="xMidYMid slice">
        <defs><linearGradient id="mx-f" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#9a3412"/><stop offset="55%" stop-color="#ea580c"/><stop offset="100%" stop-color="#f59e0b"/></linearGradient></defs>
        <rect width="160" height="160" fill="url(#mx-f)"/>
        <polygon points="80,22 134,80 80,138 26,80" fill="rgba(255,255,255,0.14)" stroke="rgba(255,255,255,0.4)" stroke-width="1.5"/>
        <polygon points="80,46 110,80 80,114 50,80" fill="rgba(255,255,255,0.22)"/>
      </svg>`;
    default:
      return `<svg viewBox="0 0 160 160" width="100%" height="100%" aria-hidden="true" preserveAspectRatio="xMidYMid slice">
        <defs><linearGradient id="mx-s" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#9d174d"/><stop offset="55%" stop-color="#db2777"/><stop offset="100%" stop-color="#7c3aed"/></linearGradient></defs>
        <rect width="160" height="160" fill="url(#mx-s)"/>
        <rect x="24" y="44" width="76" height="8" rx="4" fill="rgba(255,255,255,0.38)"/>
        <rect x="24" y="64" width="112" height="10" rx="5" fill="rgba(255,255,255,0.82)"/>
        <rect x="24" y="86" width="88" height="8" rx="4" fill="rgba(255,255,255,0.34)"/>
        <rect x="24" y="106" width="60" height="8" rx="4" fill="rgba(255,255,255,0.22)"/>
      </svg>`;
  }
}

function renderHomeMixes(tracks) {
  if (tracks.length < 3) return '';
  const hasSynced = tracks.some((tr) => tr.lyricFormat === 'synced' || tr.lyricFormat === 'enhanced');
  const mixes = [
    { id: 'heavy', title: t('views.mixHeavy'), sub: t('views.mixHeavySub'), code: 'HR' },
    { id: 'recent', title: t('views.mixRecent'), sub: t('views.mixRecentSub'), code: 'RR' },
    { id: 'forgotten', title: t('views.mixForgotten'), sub: t('views.mixForgottenSub'), code: 'HG' }
  ];
  if (hasSynced) {
    mixes.push({ id: 'synced', title: t('views.mixSynced'), sub: t('views.mixSyncedSub'), code: 'SL' });
  }
  return `
    <section>
      <div class="home-section-head">
        <h2 class="home-section-title">${escapeHtml(t('views.mixes'))}</h2>
      </div>
      <div class="mix-grid">
        ${mixes.map((m) => `
          <article class="mix-card" data-play-mix="${escapeHtml(m.id)}">
            <div class="mix-cover">
              ${getMixCoverSvg(m.id)}
              <span class="mix-code" aria-hidden="true">${escapeHtml(m.code)}</span>
            </div>
            <div class="mix-meta">
              <p class="mix-title ell">${escapeHtml(m.title)}</p>
              <p class="mix-sub ell">${escapeHtml(m.sub)}</p>
            </div>
          </article>
        `).join('')}
      </div>
    </section>
  `;
}

function scheduleArtistPhotoFetch(artistsToFetch) {
  if (!store.get('settings')?.fetchArtistPhotos || !navigator.onLine) return;
  const list = artistsToFetch.filter((name) => getCachedArtistPhoto(name) === undefined).slice(0, 10);
  if (!list.length) return;
  let idx = 0;
  const next = () => {
    if (idx >= list.length) return;
    const name = list[idx++];
    fetchAndCacheArtistPhoto(name).then((webp) => {
      if (webp) {
        document.querySelectorAll(`[data-artist-photo="${CSS.escape(name)}"]`).forEach((el) => {
          el.innerHTML = `<img src="${webp}" alt="" loading="lazy">`;
          el.classList.add('has-photo');
        });
      }
      if (idx < list.length) setTimeout(next, 240);
    });
  };
  scheduleIdle(next);
}

function renderEmptyState() {
  return `
    <div class="empty-hero">
      <div class="empty-hero-visual" aria-hidden="true">
        <div class="empty-hero-glow"></div>
        <div class="empty-hero-ring"></div>
        <div class="empty-hero-icon">${icon('i-music')}</div>
      </div>
      <h3 class="empty-hero-title">${escapeHtml(t('views.emptyTitle'))}</h3>
      <p class="empty-hero-desc">${escapeHtml(t('views.emptyDesc'))}</p>
      <div class="empty-hero-actions">
        <button class="btn btn-primary" type="button" data-action="import-folder">
          ${icon('i-folder-plus')}${escapeHtml(t('nav.importFolder'))}
        </button>
        <button class="btn empty-hero-btn" type="button" data-action="import-files">
          ${icon('i-plus')}${escapeHtml(t('nav.importFiles'))}
        </button>
      </div>
    </div>
  `;
}

function renderTrackRow(track, idx, currentId, favorites, useFa) {
  const isCurrent = track.id === currentId;
  const isFav = favorites.has(track.id);
  const badge = track.lyricFormat === 'synced' || track.lyricFormat === 'enhanced'
    ? `<span class="t-lyric-badge synced">${escapeHtml(t('table.synced'))}</span>`
    : track.lyricFormat === 'plain'
      ? `<span class="t-lyric-badge">${escapeHtml(t('table.plain'))}</span>`
      : '';

  return `
    <div class="t-row ${isCurrent ? 'current' : ''}" role="row" data-track-id="${escapeHtml(track.id)}">
      <span class="${isCurrent ? 't-eq' : 't-num'} t-idx" data-idx="${idx + 1}" role="cell">
        ${isCurrent ? icon('i-eq', 'i-14') : num(idx + 1)}
      </span>
      <span role="cell">${renderArt(track, 't-art')}</span>
      <span class="t-main" role="cell">
        <span class="t-title ell">${escapeHtml(track.title)}</span>
        <span class="t-artist ell">${renderArtistLinks(track.artist)}</span>
      </span>
      <span class="t-album" role="cell">${track.album ? `<a class="t-album-a ell" href="${router.albumHref(albumKeyOf(track))}" title="${escapeHtml(track.album)}">${escapeHtml(track.album)}</a>` : '<span class="t-album-none">—</span>'}</span>
      <span class="t-badge-col" role="cell">${badge}</span>
      <span class="t-dur t-num" role="cell">${formatTime(track.duration, useFa)}</span>
      <span class="t-actions" role="cell">
        <button class="icon-btn js-fav ${isFav ? 'on' : ''}" type="button" data-fav-id="${escapeHtml(track.id)}" aria-pressed="${isFav}" aria-label="${escapeHtml(t('table.favorite'))}">
          ${icon('i-heart', 'i-16')}
        </button>
        <button class="icon-btn" type="button" data-edit-lyrics="${escapeHtml(track.id)}" aria-label="${escapeHtml(t('table.editLyrics'))}" title="${escapeHtml(t('table.editLyrics'))}">
          ${icon('i-lyrics', 'i-16')}
        </button>
      </span>
    </div>
  `;
}

function renderChunkedTable(bodyEl, key, tracks, label) {
  if (!bodyEl) return;
  if (!tracks.length) {
    tableChunks[key] = { tracks: [], rendered: 0, label };
    bodyEl.innerHTML = renderEmptyState();
    return;
  }

  const currentId = store.get('currentTrackId');
  const favorites = store.get('favorites');
  const useFa = store.get('settings').lang === 'fa' && store.get('settings').persianDigits;

  const initialCount = Math.min(tracks.length, SONGS_CHUNK_SIZE);
  tableChunks[key] = { tracks, rendered: initialCount, label };

  bodyEl.innerHTML = `
    <div class="track-table" data-region="track-table" data-chunk-key="${key}" role="table" aria-label="${escapeHtml(label)}">
      <div class="t-head" role="row">
        <span role="columnheader" style="text-align:center">${escapeHtml(t('table.num'))}</span>
        <span role="columnheader"><span class="sr-only">Cover</span></span>
        <span role="columnheader">${escapeHtml(t('table.title'))}</span>
        <span role="columnheader" class="t-col-album">${escapeHtml(t('table.album'))}</span>
        <span role="columnheader" class="t-col-badge" style="text-align:center">${escapeHtml(t('table.lyrics'))}</span>
        <span role="columnheader" class="t-col-dur">${escapeHtml(t('table.duration'))}</span>
        <span role="columnheader"><span class="sr-only">Actions</span></span>
      </div>
      ${tracks.slice(0, initialCount).map((tr, i) => renderTrackRow(tr, i, currentId, favorites, useFa)).join('')}
    </div>
  `;
}

function appendNextChunk(key) {
  const state = tableChunks[key];
  if (!state || state.rendered >= state.tracks.length) return;
  const tableEl = document.querySelector(`.track-table[data-chunk-key="${key}"]`);
  if (!tableEl) return;

  const currentId = store.get('currentTrackId');
  const favorites = store.get('favorites');
  const useFa = store.get('settings').lang === 'fa' && store.get('settings').persianDigits;

  const nextEnd = Math.min(state.tracks.length, state.rendered + SONGS_CHUNK_SIZE);
  const html = state.tracks
    .slice(state.rendered, nextEnd)
    .map((tr, offset) => renderTrackRow(tr, state.rendered + offset, currentId, favorites, useFa))
    .join('');

  state.rendered = nextEnd;
  tableEl.insertAdjacentHTML('beforeend', html);
}

export function renderSidebar() {
  const { tracks, albums, artists } = ensureDerived();
  const favorites = store.get('favorites');
  const playlists = store.get('playlists');

  const setCount = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.textContent = num(val);
  };
  setCount('sb-count-songs', tracks.length);
  setCount('sb-count-albums', albums.length);
  setCount('sb-count-artists', artists.length);
  setCount('sb-count-favs', favorites.size);

  const plList = document.getElementById('sb-playlist-items');
  if (plList) {
    plList.innerHTML = playlists.map((pl) => `
      <button class="sb-item" type="button" data-open-playlist="${escapeHtml(pl.id)}">
        <span class="sb-art art ph-${pl.ph || 2}" aria-hidden="true"></span>
        <span class="ell">${escapeHtml(pl.name)}</span>
        <span class="sb-count">${num(pl.trackIds.length)}</span>
      </button>
    `).join('');
  }
}

function renderHomeView(tracks, albums, playlists, favorites) {
  const homeBody = document.getElementById('view-home-body');
  const homeCount = document.getElementById('home-count');
  if (homeCount) homeCount.textContent = t('views.counts', { tracks: tracks.length, albums: albums.length });
  if (!homeBody) return;

  if (!tracks.length) {
    homeBody.innerHTML = renderEmptyState();
    return;
  }

  const recentIds = store.get('recentIds');
  const currentId = store.get('currentTrackId');

  const recentList = recentIds.map((id) => tracks.find((tr) => tr.id === id)).filter(Boolean);
  const seenHero = new Set(recentList.map((tr) => tr.id));
  const extraHero = tracks.filter((tr) => !seenHero.has(tr.id));
  const heroTracks = [...recentList, ...extraHero].slice(0, 7);

  if (carouselIndex >= heroTracks.length) carouselIndex = 0;

  const categories = getHomeCategories(tracks, favorites);
  if (!categories.some((c) => c.id === activeCategory)) activeCategory = 'all';
  const playCounts = store.get('playCounts') || {};
  const filteredShelf = applyCategoryFilter(tracks, activeCategory, favorites);
  const shelfTracks = (activeCategory === 'all'
    ? [...filteredShelf].sort((a, b) => (playCounts[b.id] || 0) - (playCounts[a.id] || 0))
    : filteredShelf
  ).slice(0, 20);

  homeBody.innerHTML = `
    <div class="home-shell">
      <section class="home-carousel" tabindex="0" aria-label="${escapeHtml(t('views.continueListening'))}">
        <button class="hc-arrow prev" type="button" data-hc-dir="-1" aria-label="${escapeHtml(t('views.prevSlide'))}">
          ${icon('i-chev-left')}
        </button>
        <div class="hc-stage" id="hc-stage">
          ${heroTracks.map((tr, i) => `
            <article class="hc-card" data-hc-idx="${i}" data-hc-track="${escapeHtml(tr.id)}" data-offset="${getCarouselOffset(i, carouselIndex, heroTracks.length)}">
              ${renderArt(tr)}
              <div class="hc-scrim" aria-hidden="true"></div>
              <div class="hc-overlay">
                <div class="hc-meta">
                  <p class="hc-title ell">${escapeHtml(tr.title)}</p>
                  <p class="hc-artist ell">${escapeHtml(tr.artist)}</p>
                </div>
                <button class="hc-play" type="button" data-hc-play="${escapeHtml(tr.id)}" aria-label="${escapeHtml(t('player.play'))}">
                  ${icon('i-play')}
                </button>
              </div>
            </article>
          `).join('')}
        </div>
        <button class="hc-arrow next" type="button" data-hc-dir="1" aria-label="${escapeHtml(t('views.nextSlide'))}">
          ${icon('i-chev-right')}
        </button>
      </section>

      <section>
        <div class="home-section-head">
          <h2 class="home-section-title">${escapeHtml(t('views.selectCategories'))}</h2>
        </div>
        <div class="cat-track" id="cat-track" role="tablist">
          ${categories.map((cat) => `
            <button class="cat-pill ${cat.id === activeCategory ? 'active' : ''}" type="button" role="tab" aria-selected="${cat.id === activeCategory}" data-cat-id="${escapeHtml(cat.id)}">
              ${escapeHtml(cat.label)}
            </button>
          `).join('')}
        </div>
      </section>

      <section>
        <div class="home-section-head">
          <h2 class="home-section-title">${escapeHtml(t('views.popularSongs'))}</h2>
        </div>
        <div class="pop-track" id="pop-track">
          ${shelfTracks.map((tr) => {
            const tint = getCardTint(tr);
            const isCur = tr.id === currentId;
            return `
              <article class="pop-card ${isCur ? 'current' : ''}" data-track-id="${escapeHtml(tr.id)}" style="--card-tint:${tint}">
                <div class="pop-card-art">
                  ${renderArt(tr)}
                  <button class="play-fab" type="button" aria-label="${escapeHtml(t('player.play'))}">
                    ${icon('i-play')}
                  </button>
                </div>
                <p class="pop-card-title ell">${escapeHtml(tr.title)}</p>
                <p class="pop-card-sub ell">${escapeHtml(tr.artist)}</p>
              </article>
            `;
          }).join('')}
        </div>
      </section>

      ${renderHomeMixes(tracks)}

      ${playlists.length ? `
        <section>
          <div class="home-section-head">
            <h2 class="home-section-title">${escapeHtml(t('views.yourPlaylists'))}</h2>
          </div>
          <div class="card-grid">
            ${playlists.map((pl) => `
              <article class="card" data-open-playlist="${escapeHtml(pl.id)}">
                <div class="card-art art ph-${pl.ph || 2}">
                  <button class="play-fab" type="button" aria-label="${escapeHtml(t('player.play'))}">${icon('i-play')}</button>
                </div>
                <p class="card-title ell">${escapeHtml(pl.name)}</p>
                <p class="card-sub ell t-num">${escapeHtml(t('views.trackCount', { count: pl.trackIds.length }))}</p>
              </article>
            `).join('')}
          </div>
        </section>
      ` : ''}
    </div>
  `;
}

function renderActiveViewOnly(viewName = store.get('view') || 'home') {
  const { tracks, filtered, albums, artists } = ensureDerived();
  const playlists = store.get('playlists');
  const favorites = store.get('favorites');

  if (viewName === 'home') {
    renderHomeView(tracks, albums, playlists, favorites);
  } else if (viewName === 'songs') {
    const songsCount = document.getElementById('songs-count');
    if (songsCount) songsCount.textContent = t('views.trackCount', { count: filtered.length });
    const host = document.getElementById('view-songs-body');
    const mode = store.get('settings').songsViewMode || 'list';
    const vmIdx = mode === 'collage' ? 1 : (mode === 'treemap' ? 2 : 0);
    document.getElementById('songs-vm-toggle')?.style.setProperty('--vm-idx', String(vmIdx));
    document.getElementById('songs-vm-list')?.classList.toggle('active', mode === 'list');
    document.getElementById('songs-vm-collage')?.classList.toggle('active', mode === 'collage');
    document.getElementById('songs-vm-treemap')?.classList.toggle('active', mode === 'treemap');
    const morphPill = document.getElementById('songs-morph-pill');
    const sortWrap = document.getElementById('songs-sort-wrap');
    const zoomWrap = document.getElementById('tm-zoom-wrap');
    const isTm = mode === 'treemap';
    if (sortWrap) sortWrap.setAttribute('aria-hidden', String(isTm));
    if (zoomWrap) zoomWrap.setAttribute('aria-hidden', String(!isTm));
    if (morphPill) {
      const nextMode = isTm ? 'treemap' : 'sort';
      const prevMode = morphPill.dataset.mode;
      const targetChild = isTm ? zoomWrap : sortWrap;
      const measureChildW = (el) => {
        if (!el) return 0;
        const prevPos = el.style.position;
        const prevW = el.style.width;
        el.style.position = 'relative';
        el.style.width = 'max-content';
        const raw = el.getBoundingClientRect().width;
        el.style.position = prevPos;
        el.style.width = prevW;
        return raw > 20 ? Math.ceil(raw) + 2 : 0; // +2 for 1px borders; ignore hidden 0-width reads
      };

      if (prevMode !== nextMode) {
        const startW = morphPill.getBoundingClientRect().width;
        morphPill.dataset.mode = nextMode;
        const endW = measureChildW(targetChild);
        if (startW > 20 && endW > 20 && Math.abs(endW - startW) > 0.5) {
          morphPill.style.width = `${Math.round(startW)}px`;
          void morphPill.offsetWidth;
          requestAnimationFrame(() => {
            morphPill.style.width = `${endW}px`;
          });
        } else if (endW > 20) {
          morphPill.style.width = `${endW}px`;
        } else {
          // Hidden view on initial boot: never pin a collapsed 2px width
          morphPill.style.width = '';
        }
      } else {
        const curW = morphPill.getBoundingClientRect().width;
        if (curW <= 20 || !morphPill.style.width) {
          const w = measureChildW(targetChild);
          morphPill.style.width = w > 20 ? `${w}px` : '';
        }
      }
    }
    if (mode === 'collage' && host) {
      if (!filtered.length) {
        host.innerHTML = renderEmptyState();
      } else {
        const curId = store.get('currentTrackId');
        const useFa = store.get('settings').lang === 'fa' && store.get('settings').persianDigits;
        const slice = filtered.slice(0, 180);
        host.innerHTML = `<div class="songs-collage">${slice.map((tr) => `
          <article class="collage-card ${tr.id === curId ? 'current' : ''}" data-track-id="${escapeHtml(tr.id)}">
            <div class="collage-art">
              ${renderArt(tr)}
              <button class="play-fab" type="button" aria-label="${escapeHtml(t('player.play'))}">${icon('i-play')}</button>
              ${tr.duration > 0 ? `<span class="collage-dur">${escapeHtml(formatTime(tr.duration, useFa))}</span>` : ''}
            </div>
            <p class="collage-title ell">${escapeHtml(tr.title)}</p>
            <p class="collage-sub ell">${renderArtistLinks(tr.artist)}</p>
          </article>
        `).join('')}</div>`;
      }
    } else if (mode === 'treemap' && host) {
      if (!filtered.length) {
        host.innerHTML = renderEmptyState();
      } else {
        const curId = store.get('currentTrackId');
        const counts = store.get('playCounts') || {};
        const completedCounts = store.get('completedCounts') || {};
        const listensMap = store.get('listensByTrack') || {};
        const round2 = (n) => Math.round(n * 100) / 100;

        // Adapter connecting Odine's track & play-count data to the reference songsToWeights pipeline
        const adapted = filtered.map((tr) => ({
          id: tr.id,
          title: tr.title,
          artist: tr.artist,
          cover: tr.cover || null,
          ph: tr.ph,
          plays: Number(counts[tr.id]) || 0,
          completed: completedCounts[tr.id] != null ? Number(completedCounts[tr.id]) : undefined,
          listens: Array.isArray(listensMap[tr.id]) ? listensMap[tr.id] : undefined
        }));

        const raw = songsToWeights(adapted, { transform: 'log', fullThreshold: 0.9, halfCredit: 0.5 });
        const capped = prepareItems(raw, { quantum: 'auto', minWeight: 1 }).slice(0, 120);
        const W = Math.max(240, Math.round(host.clientWidth || 1000));
        const isMobileTm = window.innerWidth <= 820;
        const totalW = capped.reduce((s, it) => s + it.weight, 0);
        const targetUnit = isMobileTm ? 56 : 92;
        const H = Math.max(
          Math.round(window.innerHeight - (isMobileTm ? 220 : 190)),
          Math.round((totalW * targetUnit * targetUnit) / W)
        );

        if (!capped.length) {
          host.innerHTML = `<div class="tm-empty">${escapeHtml(t('views.emptyTitle') || 'آهنگی با پخش معتبر نیست')}</div>`;
        } else {
          // True Fibonacci Golden Rectangle spiral tiling (34, 21, 13, 8, 5, 3, 2, 1, 1).
          // Desktop: 55×34 landscape. Mobile (<= 820px): rotated 90° clockwise to 34×55 portrait.
          // Every tile is strictly a 1:1 square with zero gaps and zero overlap.
          const FIB_SLOTS = [
            { x: 0,  y: 0,  s: 34 },
            { x: 34, y: 0,  s: 21 },
            { x: 42, y: 21, s: 13 },
            { x: 34, y: 26, s: 8 },
            { x: 34, y: 21, s: 5 },
            { x: 39, y: 21, s: 3 },
            { x: 40, y: 24, s: 2 },
            { x: 39, y: 25, s: 1 },
            { x: 39, y: 24, s: 1 }
          ];
          const pctStr = (v) => `${(Math.round(v * 10000) / 100).toFixed(2)}%`;

          const ordered = [...capped].sort((a, b) => (b.weight || 0) - (a.weight || 0));
          const panels = [];
          for (let i = 0; i < ordered.length; i += FIB_SLOTS.length) {
            panels.push(ordered.slice(i, i + FIB_SLOTS.length));
          }

          host.innerHTML = `<div class="songs-treemap tm-spiral-stack" dir="ltr">${panels.map((group, pIdx) => {
            const variant = pIdx % 4;
            const tilesHtml = group.map((it, slotIdx) => {
              const slot = FIB_SLOTS[slotIdx];
              const isCur = it.id === curId;
              const tip = `${it.title || ''} — ${it.artist || ''}`;
              // Base 90°-rotated portrait coordinates inside 34×55
              const px = 34 - slot.y - slot.s;
              const py = slot.x;
              // Alternate slot arrangement per panel (keeps every cover upright)
              const vx = (variant === 2 || variant === 3) ? (34 - px - slot.s) : px;
              const vy = (variant === 1 || variant === 2) ? (55 - py - slot.s) : py;

              const mx = pctStr(vx / 34);
              const my = pctStr(vy / 55);
              const mw = pctStr(slot.s / 34);
              const mh = pctStr(slot.s / 55);
              const showTitle = slotIdx <= 2;
              const sizeCls = slotIdx === 0 ? 'fib-lg' : (slotIdx <= 2 ? 'fib-md' : (slotIdx <= 4 ? 'fib-sm' : 'fib-xs'));

              return `
                <article class="tm-tile fib-tile ${sizeCls} ${isCur ? 'current' : ''}" data-track-id="${escapeHtml(it.id)}" title="${escapeHtml(tip)}" style="--mx:${mx};--my:${my};--mw:${mw};--mh:${mh};">
                  <div class="fib-inner">
                    ${renderArt({ ph: it.ph, cover: it.cover })}
                    <div class="tm-scrim" aria-hidden="true"></div>
                    ${showTitle ? `<div class="tm-meta"><p class="tm-title ell">${escapeHtml(it.title || '')}</p></div>` : ''}
                  </div>
                </article>
              `;
            }).join('');
            return `<div class="fib-spiral">${tilesHtml}</div>`;
          }).join('')}</div>`;
          if (typeof window.applyTmZoom === 'function') window.applyTmZoom(false);
        }
      }
    } else {
      renderChunkedTable(host, 'songs', filtered, t('views.songs'));
    }
  } else if (viewName === 'albums') {
    const albumsCount = document.getElementById('albums-count');
    const albumsBody = document.getElementById('view-albums-body');
    const albSort = store.get('albumsSortBy') || 'title';
    const sortedAlbums = [...albums].sort((a, b) => {
      if (albSort === 'artist') return (a.artist || '').localeCompare(b.artist || '');
      if (albSort === 'tracks') return (b.tracks?.length || 0) - (a.tracks?.length || 0);
      if (albSort === 'year') return (Number(b.year) || 0) - (Number(a.year) || 0);
      return (a.name || '').localeCompare(b.name || '');
    });
    if (albumsCount) albumsCount.textContent = t('views.albumCount', { count: sortedAlbums.length });
    if (albumsBody) {
      const slice = sortedAlbums.slice(0, 120);
      albumsBody.innerHTML = slice.length
        ? `<div class="card-grid">${slice.map((al) => `
            <a class="card" href="${router.albumHref(al.key)}" tabindex="0">
              <div class="card-art">
                ${renderArt({ ph: al.ph, cover: al.cover })}
                <button class="play-fab" type="button" data-play-first="${escapeHtml(al.tracks[0].id)}" aria-label="${escapeHtml(t('player.play'))}">${icon('i-play')}</button>
              </div>
              <p class="card-title ell">${escapeHtml(al.name)}</p>
              <p class="card-sub ell">${escapeHtml(al.artist)}${al.year ? ` · ${num(al.year)}` : ''}</p>
            </a>
          `).join('')}</div>`
        : renderEmptyState();
    }
  } else if (viewName === 'album') {
    renderAlbumPage(findAlbumByKey(store.get('activeAlbumKey')), ensureDerived({ all: true }).albums);
  } else if (viewName === 'artists') {
    const artistsCount = document.getElementById('artists-count');
    const artistsBody = document.getElementById('view-artists-body');
    const usePhotos = Boolean(store.get('settings')?.fetchArtistPhotos);
    const artSort = store.get('artistsSortBy') || 'name';
    const counts = store.get('playCounts') || {};
    const playsOfArtist = (ar) => (ar.tracks || []).reduce((sum, tr) => sum + (Number(counts[tr.id]) || 0), 0);
    const sortedArtists = [...artists].sort((a, b) => {
      if (artSort === 'tracks') return (b.tracks?.length || 0) - (a.tracks?.length || 0);
      if (artSort === 'plays') return playsOfArtist(b) - playsOfArtist(a);
      return (a.name || '').localeCompare(b.name || '');
    });
    if (artistsCount) artistsCount.textContent = t('views.artistCount', { count: sortedArtists.length });
    if (artistsBody) {
      const slice = sortedArtists.slice(0, 120);
      artistsBody.innerHTML = slice.length
        ? `<div class="card-grid">${slice.map((ar) => {
            const photo = usePhotos ? getCachedArtistPhoto(ar.name) : null;
            return `
              <a class="card card-round" href="${router.artistHref(ar.name)}" tabindex="0">
                <div class="card-art avatar av-${ar.ph}${photo ? ' has-photo' : ''}" data-artist-photo="${escapeHtml(ar.name)}">${photo ? `<img src="${photo}" alt="" loading="lazy">` : escapeHtml(getInitials(ar.name))}
                  <button class="play-fab" type="button" data-play-first="${escapeHtml(ar.tracks[0].id)}" aria-label="${escapeHtml(t('player.play'))}">${icon('i-play')}</button>
                </div>
                <p class="card-title ell">${escapeHtml(ar.name)}</p>
                <p class="card-sub ell t-num">${escapeHtml(t('views.trackCount', { count: ar.tracks.length }))}</p>
              </a>`;
          }).join('')}</div>`
        : renderEmptyState();
      if (usePhotos && slice.length) {
        scheduleArtistPhotoFetch(slice.map((ar) => ar.name));
      }
    }
  } else if (viewName === 'artist') {
    renderArtistPage(findArtistByName(store.get('activeArtistName')));
  } else if (viewName === 'playlists') {
    const plCount = document.getElementById('playlists-count');
    const plBody = document.getElementById('view-playlists-body');
    if (plCount) plCount.textContent = t('views.playlistCount', { count: playlists.length });
    if (plBody) {
      const activePlId = store.get('activePlaylistId');
      const activePl = playlists.find((p) => p.id === activePlId);
      if (activePl) {
        const plTracks = activePl.trackIds.map((id) => tracks.find((tr) => tr.id === id)).filter(Boolean);
        const plDur = plTracks.reduce((a, tr) => a + (tr.duration || 0), 0);
        const useFa = store.get('settings').lang === 'fa' && store.get('settings').persianDigits;
        plBody.innerHTML = `
          <nav class="crumbs" aria-label="${escapeHtml(t('album.breadcrumb'))}">
            <a href="#/playlists">${escapeHtml(t('views.playlists'))}</a>
            <span class="crumb-sep">/</span>
            <span class="crumb-cur ell">${escapeHtml(activePl.name)}</span>
          </nav>
          <div class="pld-head">
            <div class="pld-info">
              <h2 class="pld-title ell">${escapeHtml(activePl.name)}</h2>
              <p class="pld-meta t-num">${escapeHtml(t('views.trackCount', { count: plTracks.length }))}${plDur ? ` · ${escapeHtml(formatTime(plDur, useFa))}` : ''}</p>
            </div>
            <div class="pld-actions">
              <button class="btn btn-primary" type="button" data-play-pl="${escapeHtml(activePl.id)}">${icon('i-play')}<span>${escapeHtml(t('player.play'))}</span></button>
              <button class="btn" type="button" data-shuffle-pl="${escapeHtml(activePl.id)}">${icon('i-shuffle')}<span>${escapeHtml(t('views.shuffleAll'))}</span></button>
              <button class="btn" type="button" data-action="export-pl-m3u8" data-pl-id="${escapeHtml(activePl.id)}"><span>M3U8</span></button>
              <button class="btn" type="button" data-action="export-pl-json" data-pl-id="${escapeHtml(activePl.id)}"><span>JSON</span></button>
              <button class="btn" type="button" data-action="rename-playlist" data-pl-id="${escapeHtml(activePl.id)}">${icon('i-sliders')}<span>${escapeHtml(t('playlist.rename'))}</span></button>
              <button class="btn danger ghost" type="button" data-action="delete-playlist" data-pl-id="${escapeHtml(activePl.id)}">${icon('i-trash')}<span>${escapeHtml(t('playlist.delete'))}</span></button>
            </div>
          </div>
          <div id="playlist-table-host"></div>
        `;
        renderChunkedTable(document.getElementById('playlist-table-host'), 'songs', plTracks, activePl.name);
      } else {
        const importBar = `
          <div class="pl-import-bar" style="display:flex;justify-content:flex-end;margin-bottom:14px;">
            <button class="btn" type="button" data-action="import-playlist">${icon('i-plus')}<span>${escapeHtml(t('select.importPlaylist'))} (JSON / M3U / PLS / TXT)</span></button>
          </div>
        `;
        plBody.innerHTML = importBar + (playlists.length
          ? `<div class="card-grid">${playlists.map((pl) => `
            <a class="card" href="${router.playlistHref(pl.id)}">
              <div class="card-art art ph-${pl.ph || 2}">
                <button class="play-fab" type="button" data-play-first="${escapeHtml(pl.trackIds[0] || '')}" aria-label="${escapeHtml(t('player.play'))}">${icon('i-play')}</button>
              </div>
              <p class="card-title ell">${escapeHtml(pl.name)}</p>
              <p class="card-sub ell t-num">${escapeHtml(t('views.trackCount', { count: pl.trackIds.length }))}</p>
            </a>
          `).join('')}</div>`
          : renderEmptyState());
      }
    }
  } else if (viewName === 'favorites') {
    const favTracks = filtered.filter((tr) => favorites.has(tr.id));
    const favCount = document.getElementById('favorites-count');
    if (favCount) favCount.textContent = t('views.trackCount', { count: favTracks.length });
    renderChunkedTable(document.getElementById('view-favorites-body'), 'favorites', favTracks, t('views.favorites'));
  } else if (viewName === 'stats') {
    renderStatsPage(tracks);
  }

  dirtyViews.delete(viewName);
}

/**
 * Public render entry point — renders ONLY the active view & sidebar counts.
 */
export function renderViews(forceAll = false) {
  if (forceAll) ALL_VIEWS.forEach((v) => dirtyViews.add(v));
  const active = store.get('view') || 'home';
  dirtyViews.add(active);
  renderActiveViewOnly(active);
  renderSidebar();
}

/**
 * Instant DOM patch (< 0.2ms) when switching the playing track — ZERO rebuild!
 */
function patchCurrentTrackHighlight(trackId) {
  document.querySelectorAll('.t-row.current, .pop-card.current, .tm-tile.current, .alb-row.current, .art-top-row.current, .rot-row.current').forEach((el) => {
    if (el.dataset.trackId !== trackId) {
      el.classList.remove('current');
      if (el.classList.contains('t-row')) {
        const badge = el.querySelector('.t-idx');
        if (badge) {
          badge.className = 't-num t-idx';
          const origIdx = Number(badge.dataset.idx);
          badge.textContent = origIdx > 0 ? num(origIdx) : '';
        }
      }
    }
  });
  if (!trackId) return;
  document.querySelectorAll(`[data-track-id="${CSS.escape(trackId)}"]`).forEach((el) => {
    if (el.classList.contains('t-row') || el.classList.contains('pop-card') || el.classList.contains('tm-tile') || el.classList.contains('alb-row') || el.classList.contains('art-top-row')) {
      el.classList.add('current');
      if (el.classList.contains('t-row')) {
        const col = el.querySelector('.t-idx');
        if (col) {
          col.className = 't-eq t-idx';
          col.innerHTML = icon('i-eq', 'i-14');
        }
      }
      if (el.classList.contains('alb-row')) {
        const col = el.querySelector('.alb-c-num');
        if (col && !col.classList.contains('t-eq')) {
          col.innerHTML = icon('i-eq', 'i-14');
        }
      }
    }
  });
}

/**
 * Instant DOM patch when toggling favorite — ZERO rebuild!
 */
function patchFavoriteHighlight(favorites) {
  const favCountEl = document.getElementById('sb-count-favs');
  if (favCountEl) favCountEl.textContent = num(favorites.size);
  document.querySelectorAll('[data-fav-id]').forEach((btn) => {
    const isFav = favorites.has(btn.dataset.favId);
    btn.classList.toggle('on', isFav);
    btn.setAttribute('aria-pressed', String(isFav));
  });
  dirtyViews.add('favorites');
  dirtyViews.add('home');
  if (store.get('view') === 'favorites') {
    renderActiveViewOnly('favorites');
  }
}

export function bindViewEvents(handlers) {
  const viewWrap = document.querySelector('.view-wrap');
  if (!viewWrap) return;

  bindCarouselSwipe(viewWrap);

  // Progressive chunk loader on scroll (keeps 450+ song tables buttery smooth)
  viewWrap.addEventListener('scroll', () => {
    const active = store.get('view');
    if (active !== 'songs' && active !== 'favorites') return;
    const remain = viewWrap.scrollHeight - viewWrap.scrollTop - viewWrap.clientHeight;
    if (remain < 520) {
      appendNextChunk(active);
    }
  }, { passive: true });

  viewWrap.addEventListener('click', (e) => {
    // Real anchors (album/artist/playlist links, crumbs…) navigate natively
    // via href — never let them fall through to the row-play handler.
    const playFirst = e.target.closest('[data-play-first]');
    if (playFirst) {
      // play FABs sit inside anchor cards — block the card navigation
      e.preventDefault();
      e.stopPropagation();
      if (playFirst.dataset.playFirst) handlers.playTrack(playFirst.dataset.playFirst);
      return;
    }
    if (e.target.closest('a[href]')) return;

    const hcDir = e.target.closest('[data-hc-dir]');
    if (hcDir) {
      e.stopPropagation();
      carouselIndex += Number(hcDir.dataset.hcDir);
      updateCarouselOffsets();
      return;
    }

    const hcPlay = e.target.closest('[data-hc-play]');
    if (hcPlay) {
      if (Date.now() < suppressHcClickUntil) { e.preventDefault(); e.stopPropagation(); return; }
      e.stopPropagation();
      handlers.playTrack(hcPlay.dataset.hcPlay);
      return;
    }

    const hcCard = e.target.closest('.hc-card[data-hc-idx]');
    if (hcCard) {
      if (Date.now() < suppressHcClickUntil) { e.preventDefault(); e.stopPropagation(); return; }
      const idx = Number(hcCard.dataset.hcIdx);
      if (hcCard.dataset.offset === '0') {
        handlers.playTrack(hcCard.dataset.hcTrack);
      } else {
        carouselIndex = idx;
        updateCarouselOffsets();
      }
      return;
    }

    const scrollBtn = e.target.closest('[data-scroll-target]');
    if (scrollBtn) {
      const el = document.getElementById(scrollBtn.dataset.scrollTarget);
      if (el) {
        const dir = Number(scrollBtn.dataset.scrollDir) || 1;
        el.scrollBy({ left: Math.max(220, el.clientWidth * 0.65) * dir, behavior: 'smooth' });
      }
      return;
    }

    const catPill = e.target.closest('[data-cat-id]');
    if (catPill) {
      activeCategory = catPill.dataset.catId;
      renderActiveViewOnly('home');
      return;
    }

    const mixCard = e.target.closest('[data-play-mix]');
    if (mixCard) {
      const mixId = mixCard.dataset.playMix;
      const tracks = store.get('tracks');
      const mixTracks = buildMixTracks(mixId, tracks);
      if (mixTracks.length) {
        store.set('queue', mixTracks.map((tr) => tr.id));
        handlers.playTrack(mixTracks[0].id, true);
      }
      return;
    }

    const favBtn = e.target.closest('[data-fav-id]');
    if (favBtn) {
      e.stopPropagation();
      handlers.toggleFavorite(favBtn.dataset.favId);
      return;
    }

    const editLyricsBtn = e.target.closest('[data-edit-lyrics]');
    if (editLyricsBtn) {
      e.stopPropagation();
      handlers.openLyricsStudio(editLyricsBtn.dataset.editLyrics);
      return;
    }

    const importFolderBtn = e.target.closest('[data-action="import-folder"]');
    if (importFolderBtn) { handlers.openFolderPicker(); return; }

    const importBtn = e.target.closest('[data-action="import-files"]');
    if (importBtn) { handlers.openFilePicker(); return; }

    const exportJsonBtn = e.target.closest('[data-action="export-pl-json"]');
    if (exportJsonBtn) {
      const pl = store.get('playlists').find((p) => p.id === exportJsonBtn.dataset.plId);
      if (pl) {
        exportPlaylistJson(pl, store.get('tracks') || []);
        showToast(t('select.exportedJson', { name: pl.name }));
      }
      return;
    }

    const exportM3uBtn = e.target.closest('[data-action="export-pl-m3u8"]');
    if (exportM3uBtn) {
      const pl = store.get('playlists').find((p) => p.id === exportM3uBtn.dataset.plId);
      if (pl) {
        exportPlaylistM3u8(pl, store.get('tracks') || []);
        showToast(t('select.exportedM3u8', { name: pl.name }));
      }
      return;
    }

    const importPlBtn = e.target.closest('[data-action="import-playlist"]');
    if (importPlBtn) {
      let inp = document.getElementById('pl-import-input');
      if (!inp) {
        inp = document.createElement('input');
        inp.type = 'file';
        inp.id = 'pl-import-input';
        inp.accept = '.json,.m3u,.m3u8,.pls,.txt,.csv';
        inp.hidden = true;
        document.body.appendChild(inp);
        inp.addEventListener('change', async () => {
          const file = inp.files?.[0];
          inp.value = '';
          if (!file) return;
          const raw = await file.text();
          const fallbackName = file.name.replace(/\.[^.]+$/, '') || 'Imported Playlist';
          const parsed = parsePlaylistText(raw, fallbackName);
          const { trackIds, matchedCount, totalEntries } = matchEntriesToLibrary(parsed.entries, store.get('tracks') || []);
          const newPl = {
            id: `pl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            name: parsed.name || fallbackName,
            trackIds,
            ph: (Math.floor(Math.random() * 6) + 1),
            createdAt: Date.now()
          };
          await db.savePlaylist(newPl);
          store.set('playlists', [...(store.get('playlists') || []), newPl]);
          showToast(t('select.importedPlaylist', { name: newPl.name, matched: matchedCount, total: totalEntries }));
        });
      }
      inp.click();
      return;
    }

    const backPlBtn = e.target.closest('[data-action="back-playlists"]');
    if (backPlBtn) { router.navigate('#/playlists'); return; }

    const playPlBtn = e.target.closest('[data-play-pl]');
    if (playPlBtn) {
      const pl = store.get('playlists').find((p) => p.id === playPlBtn.dataset.playPl);
      if (pl?.trackIds.length) {
        store.set('queue', [...pl.trackIds]);
        handlers.playTrack(pl.trackIds[0], true);
      }
      return;
    }

    const shufPlBtn = e.target.closest('[data-shuffle-pl]');
    if (shufPlBtn) {
      const pl = store.get('playlists').find((p) => p.id === shufPlBtn.dataset.shufflePl);
      if (pl?.trackIds.length) {
        const shuffled = [...pl.trackIds].sort(() => Math.random() - 0.5);
        store.set('queue', shuffled);
        store.set('shuffle', true);
        handlers.playTrack(shuffled[0], true);
      }
      return;
    }

    const trackEl = e.target.closest('[data-track-id]');
    if (trackEl) {
      const clickedId = trackEl.dataset.trackId;
      const curView = store.get('view');
      let listIds = null;

      // Build full queue from the active list so clicking any song queues the whole list
      if (curView === 'songs' && !trackEl.closest('.alb-table-body, .art-top-list, #playlist-table-host')) {
        const allFiltered = ensureDerived().filtered || [];
        if (allFiltered.length) listIds = allFiltered.map((tr) => tr.id);
      } else if (curView === 'favorites') {
        const favs = store.get('favorites');
        const favList = (ensureDerived().filtered || []).filter((tr) => favs.has(tr.id));
        if (favList.length) listIds = favList.map((tr) => tr.id);
      } else if (curView === 'playlists' && store.get('activePlaylistId')) {
        const pl = store.get('playlists').find((p) => p.id === store.get('activePlaylistId'));
        if (pl?.trackIds?.length) listIds = [...pl.trackIds];
      }

      if (!listIds) {
        const listRoot = trackEl.closest('.t-body, .alb-table-body, .art-top-list, .songs-collage, .fib-grid, .track-list') || viewWrap;
        const rows = Array.from(listRoot.querySelectorAll('[data-track-id]')).map((el) => el.dataset.trackId).filter(Boolean);
        const unique = [...new Set(rows)];
        if (unique.length > 1) listIds = unique;
      }

      if (listIds && listIds.length) {
        const curQ = store.get('queue') || [];
        const sameQueue = curQ.length === listIds.length && curQ.every((id, i) => id === listIds[i]);
        if (!sameQueue) store.set('queue', listIds);
      }
      handlers.playTrack(clickedId);
    }
  });

  // Global delegation for sidebar playlists (outside .view-wrap)
  document.getElementById('sb-playlist-items')?.addEventListener('click', (e) => {
    const openPl = e.target.closest('[data-open-playlist]');
    if (!openPl) return;
    router.navigate({ name: 'playlist', params: { id: openPl.dataset.openPlaylist } });
  });

  viewWrap.addEventListener('keydown', (e) => {
    const carousel = e.target.closest('.home-carousel');
    if (carousel) {
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        e.stopPropagation();
        carouselIndex -= 1;
        updateCarouselOffsets();
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        e.stopPropagation();
        carouselIndex += 1;
        updateCarouselOffsets();
      }
      return;
    }

    // Roving tabindex keyboard navigation for track lists
    const row = e.target.closest('.t-row[data-track-id]');
    if (row) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        const rows = Array.from(viewWrap.querySelectorAll('.t-row[data-track-id]')).filter((el) => el.offsetParent !== null);
        const idx = rows.indexOf(row);
        const nextIdx = e.key === 'ArrowDown' ? Math.min(rows.length - 1, idx + 1) : Math.max(0, idx - 1);
        if (nextIdx !== idx && rows[nextIdx]) {
          row.setAttribute('tabindex', '-1');
          rows[nextIdx].setAttribute('tabindex', '0');
          rows[nextIdx].focus();
        }
      } else if (e.key === 'Enter' && e.target === row) {
        e.preventDefault();
        handlers.playTrack(row.dataset.trackId, true);
      }
    }
  });

  // Render dirty view immediately on tab switch (zero wasted work on hidden views!)
  bus.on('state:view', (viewName) => {
    if (dirtyViews.has(viewName)) {
      renderActiveViewOnly(viewName);
    }
  });

  // Detail-page identity changes mark their pages dirty
  bus.on('state:activeAlbumKey', () => dirtyViews.add('album'));
  bus.on('state:activeArtistName', () => dirtyViews.add('artist'));
  bus.on('state:activePlaylistId', () => dirtyViews.add('playlists'));

  // Page modules own their interactions
  bindStatsPageEvents(handlers);
  bindAlbumPageEvents(handlers);
  bindArtistPageEvents(handlers);
  initStatsPage();

  // Shared floating tooltip for [data-tip] (heatmap, charts, chips…)
  initDataTip(viewWrap);

  // Throttled tracks update (bulk import stays 60fps!)
  let renderTimer = null;
  const markAllDirtyAndSchedule = () => {
    ALL_VIEWS.forEach((v) => dirtyViews.add(v));
    if (renderTimer) return;
    renderTimer = setTimeout(() => {
      renderTimer = null;
      renderActiveViewOnly(store.get('view') || 'home');
      renderSidebar();
    }, 300);
  };

  bus.on('state:tracks', markAllDirtyAndSchedule);
  bus.on('state:playlists', markAllDirtyAndSchedule);
  bus.on('state:searchQuery', () => {
    ALL_VIEWS.forEach((v) => dirtyViews.add(v));
    renderActiveViewOnly(store.get('view') || 'home');
  });
  bus.on('state:sortBy', () => {
    dirtyViews.add('songs');
    dirtyViews.add('favorites');
    renderActiveViewOnly(store.get('view') || 'home');
  });
  bus.on('state:settings', () => {
    ALL_VIEWS.forEach((v) => dirtyViews.add(v));
    renderActiveViewOnly(store.get('view') || 'home');
    renderSidebar();
  });
  bus.on('state:playHistory', () => {
    dirtyViews.add('stats');
    if (store.get('view') === 'stats') renderActiveViewOnly('stats');
  });

  // Instant < 0.2ms patches instead of rebuilding 450 rows!
  bus.on('state:currentTrackId', (id) => patchCurrentTrackHighlight(id));
  bus.on('state:favorites', (favs) => patchFavoriteHighlight(favs));

  bus.on('i18n:changed', () => {
    ALL_VIEWS.forEach((v) => dirtyViews.add(v));
    renderActiveViewOnly(store.get('view') || 'home');
    renderSidebar();
  });
}

/* ═══════════════════════════════════════════════════════════
   Shared floating tooltip — any element with [data-tip]
   ═══════════════════════════════════════════════════════════ */
let tipEl = null;

function ensureTipEl() {
  if (tipEl) return tipEl;
  tipEl = document.createElement('div');
  tipEl.id = 'odine-tip';
  tipEl.className = 'odine-tip';
  tipEl.setAttribute('role', 'tooltip', '');
  tipEl.hidden = true;
  document.body.appendChild(tipEl);
  return tipEl;
}

function showTip(target) {
  const text = target?.dataset?.tip;
  if (!text) return;
  const el = ensureTipEl();
  el.textContent = text;
  el.hidden = false;
  positionTip(target);
}

function positionTip(target) {
  if (!tipEl || tipEl.hidden || !target) return;
  const r = target.getBoundingClientRect();
  const tw = tipEl.offsetWidth || 120;
  const th = tipEl.offsetHeight || 28;
  let x = r.left + r.width / 2 - tw / 2;
  let y = r.top - th - 8;
  if (y < 6) y = r.bottom + 8;
  x = Math.max(6, Math.min(window.innerWidth - tw - 6, x));
  tipEl.style.left = `${Math.round(x)}px`;
  tipEl.style.top = `${Math.round(y)}px`;
}

function hideTip() {
  if (tipEl) tipEl.hidden = true;
}

export function initDataTip(scope = document) {
  if (window.matchMedia('(hover: none)').matches) return;   // touch devices: skip
  scope.addEventListener('mouseover', (e) => {
    const t = e.target.closest('[data-tip]');
    if (t) showTip(t); else hideTip();
  });
  scope.addEventListener('mouseout', (e) => {
    if (e.target.closest('[data-tip]')) hideTip();
  });
  scope.addEventListener('scroll', hideTip, { passive: true, capture: true });
  window.addEventListener('blur', hideTip);
}
