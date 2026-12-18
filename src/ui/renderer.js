import { store } from '../core/store.js';
import { bus } from '../core/eventBus.js';
import { t, num } from '../i18n/index.js';
import { escapeHtml, formatTime, getInitials, normalizeText, splitArtistsList } from '../core/utils.js';
import { icon, renderArt } from './icons.js';
import { getCachedArtistPhoto, fetchAndCacheArtistPhoto } from '../core/artistPhotos.js';
import { songsToWeights, prepareItems, squarify, formatPlays } from '../core/treemapLayout.js';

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
const ALL_VIEWS = ['home', 'songs', 'albums', 'artists', 'playlists', 'favorites', 'stats'];
const dirtyViews = new Set(ALL_VIEWS);

// Progressive chunk state for Songs & Favorites tables
const tableChunks = {
  songs: { tracks: [], rendered: 0, label: '' },
  favorites: { tracks: [], rendered: 0, label: '' }
};

// Cached derived arrays invalidated only when tracks/query/sort/split change
let lastTracksRef = null;
let lastQuery = '';
let lastSort = '';
let lastSplit = true;
let cachedFiltered = [];
let cachedAlbums = [];
let cachedArtists = [];

function ensureDerived() {
  const tracks = store.get('tracks');
  const query = normalizeText(store.get('searchQuery'));
  const settings = store.get('settings') || {};
  const sortBy = settings.sortBy || store.get('sortBy') || 'title';
  const splitEnabled = settings.splitArtists !== false;

  if (tracks === lastTracksRef && query === lastQuery && sortBy === lastSort && splitEnabled === lastSplit) {
    return { tracks, filtered: cachedFiltered, albums: cachedAlbums, artists: cachedArtists };
  }

  lastTracksRef = tracks;
  lastQuery = query;
  lastSort = sortBy;
  lastSplit = splitEnabled;

  let list = tracks;
  if (query) {
    list = tracks.filter((tr) =>
      normalizeText(tr.title).includes(query) ||
      normalizeText(tr.artist).includes(query) ||
      normalizeText(tr.album).includes(query)
    );
  }

  cachedFiltered = [...list].sort((a, b) => {
    if (sortBy === 'artist') return (a.artist || '').localeCompare(b.artist || '');
    if (sortBy === 'album') return (a.album || '').localeCompare(b.album || '');
    if (sortBy === 'duration') return (b.duration || 0) - (a.duration || 0);
    if (sortBy === 'added') return (b.addedAt || 0) - (a.addedAt || 0);
    return (a.title || '').localeCompare(b.title || '');
  });

  const albMap = new Map();
  const artMap = new Map();
  for (let i = 0; i < cachedFiltered.length; i++) {
    const tr = cachedFiltered[i];
    const aKey = `${tr.album || 'Single'}::${tr.artist || 'Unknown'}`;
    if (!albMap.has(aKey)) {
      albMap.set(aKey, {
        name: tr.album || 'Single',
        artist: tr.artist || 'Unknown',
        year: tr.year || '',
        ph: tr.ph || 1,
        cover: tr.cover || null,
        tracks: []
      });
    }
    albMap.get(aKey).tracks.push(tr);

    const rNames = splitArtistsList(tr.artist || 'Unknown', splitEnabled);
    for (const rName of rNames) {
      if (!artMap.has(rName)) {
        artMap.set(rName, { name: rName, ph: tr.ph || 1, tracks: [] });
      }
      artMap.get(rName).tracks.push(tr);
    }
  }

  cachedAlbums = Array.from(albMap.values());
  cachedArtists = Array.from(artMap.values());

  return { tracks, filtered: cachedFiltered, albums: cachedAlbums, artists: cachedArtists };
}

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

function updateCarouselOffsets() {
  const stage = document.getElementById('hc-stage');
  if (!stage) return;
  const cards = stage.querySelectorAll('.hc-card');
  const total = cards.length;
  if (!total) return;
  carouselIndex = ((carouselIndex % total) + total) % total;
  cards.forEach((card, i) => {
    card.dataset.offset = getCarouselOffset(i, carouselIndex, total);
  });
}

function renderArtistLinks(rawArtist = '') {
  const splitEnabled = store.get('settings')?.splitArtists !== false;
  const parts = splitArtistsList(rawArtist || 'Unknown', splitEnabled);
  if (parts.length <= 1) {
    const label = parts[0] || rawArtist || 'Unknown';
    return `<span class="artist-link" data-filter-artist="${escapeHtml(label)}">${escapeHtml(label)}</span>`;
  }
  return parts
    .map((name) => `<span class="artist-link" data-filter-artist="${escapeHtml(name)}">${escapeHtml(name)}</span>`)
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

function renderStatsView(tracks, artists) {
  const host = document.getElementById('view-stats-body');
  const countEl = document.getElementById('stats-count');
  if (countEl) countEl.textContent = t('views.trackCount', { count: tracks.length });
  if (!host) return;
  if (!tracks.length) {
    host.innerHTML = renderEmptyState();
    return;
  }

  const history = Array.isArray(store.get('playHistory')) ? store.get('playHistory') : [];
  const counts = store.get('playCounts') || {};
  const totalPlays = history.length || Object.values(counts).reduce((a, b) => a + (Number(b) || 0), 0);
  const totalSec = history.reduce((acc, h) => acc + (Number(h.duration) || 0), 0);
  const totalMins = Math.round(totalSec / 60);

  // Breakdown of lyrics coverage: Synced / Plain / Instrumental / Missing
  let syncedCnt = 0; let plainCnt = 0; let instCnt = 0; let missingCnt = 0;
  for (const tr of tracks) {
    if (tr.lyricFormat === 'synced' || tr.lyricFormat === 'enhanced') syncedCnt++;
    else if (tr.lyricFormat === 'plain') plainCnt++;
    else if (tr.isInstrumental) instCnt++;
    else missingCnt++;
  }
  const covTotal = Math.max(1, tracks.length);
  const covPct = Math.round(((syncedCnt + plainCnt + instCnt) / covTotal) * 100);
  const syncedPct = (syncedCnt / covTotal) * 100;
  const plainPct = (plainCnt / covTotal) * 100;
  const instPct = (instCnt / covTotal) * 100;
  const missingPct = Math.max(0, 100 - syncedPct - plainPct - instPct);

  // 16-week (112 days) activity heatmap + streak + avg daily plays
  const dayCounts = new Map();
  const hourBuckets = new Array(24).fill(0);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  for (const h of history) {
    const dt = new Date(h.ts || 0);
    hourBuckets[dt.getHours()]++;
    dt.setHours(0, 0, 0, 0);
    const key = dt.toISOString().slice(0, 10);
    dayCounts.set(key, (dayCounts.get(key) || 0) + 1);
  }
  const days = [];
  for (let i = 111; i >= 0; i--) {
    const d = new Date(today.getTime() - i * 86400000);
    const key = d.toISOString().slice(0, 10);
    const c = dayCounts.get(key) || 0;
    const lvl = c === 0 ? 0 : c === 1 ? 1 : c <= 3 ? 2 : c <= 6 ? 3 : 4;
    days.push({ key, c, lvl });
  }

  let streak = 0;
  for (let i = days.length - 1; i >= 0; i--) {
    if (days[i].c > 0) streak++;
    else if (i < days.length - 1) break;
  }
  const activeDays = Math.max(1, dayCounts.size);
  const avgDaily = (totalPlays / activeDays).toFixed(1);
  const maxHour = Math.max(1, ...hourBuckets);

  // Top Artists by play counts (or track count fallback)
  const splitEnabled = store.get('settings')?.splitArtists !== false;
  const artistScores = new Map();
  for (const tr of tracks) {
    const sc = counts[tr.id] || 0;
    for (const name of splitArtistsList(tr.artist || 'Unknown', splitEnabled)) {
      artistScores.set(name, (artistScores.get(name) || 0) + (sc || 0.2));
    }
  }
  const topArtists = Array.from(artistScores.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6);
  const maxArtist = topArtists[0]?.[1] || 1;

  // Top Tracks
  const topTracks = [...tracks]
    .map((tr) => ({ tr, c: counts[tr.id] || 0 }))
    .sort((a, b) => b.c - a.c)
    .slice(0, 6);
  const maxTrack = Math.max(1, topTracks[0]?.c || 1);

  // Genres
  const genreMap = new Map();
  for (const tr of tracks) {
    const g = (tr.genre || 'Unknown').trim() || 'Unknown';
    genreMap.set(g, (genreMap.get(g) || 0) + 1);
  }
  const topGenres = Array.from(genreMap.entries()).sort((a, b) => b[1] - a[1]).slice(0, 6);
  const maxGenre = topGenres[0]?.[1] || 1;

  host.innerHTML = `
    <div class="stats-shell">
      <div class="stats-kpis">
        <div class="stats-kpi">
          <span class="stats-kpi-val t-num">${num(totalPlays)}</span>
          <span class="stats-kpi-lbl">${escapeHtml(t('views.statsTotalPlays'))}</span>
        </div>
        <div class="stats-kpi">
          <span class="stats-kpi-val t-num">${num(totalMins)}m</span>
          <span class="stats-kpi-lbl">${escapeHtml(t('views.statsTotalTime'))}</span>
        </div>
        <div class="stats-kpi">
          <span class="stats-kpi-val t-num">${num(streak)}</span>
          <span class="stats-kpi-lbl">${escapeHtml(t('views.statsStreak'))}</span>
        </div>
        <div class="stats-kpi">
          <span class="stats-kpi-val t-num">${num(avgDaily)}</span>
          <span class="stats-kpi-lbl">${escapeHtml(t('views.statsAvgDaily'))}</span>
        </div>
        <div class="stats-kpi">
          <span class="stats-kpi-val t-num">${num(covPct)}%</span>
          <span class="stats-kpi-lbl">${escapeHtml(t('views.statsLyricsCov'))}</span>
        </div>
        <div class="stats-kpi">
          <span class="stats-kpi-val t-num">${num(tracks.length)}</span>
          <span class="stats-kpi-lbl">${escapeHtml(t('views.statsTracks'))}</span>
        </div>
      </div>

      <section class="stats-card">
        <h2 class="stats-card-title">${escapeHtml(t('views.statsLyricsCov'))}</h2>
        <div class="stats-cov-bar" role="img" aria-label="${escapeHtml(t('views.statsLyricsCov'))}">
          <span class="stats-cov-seg synced" style="width:${syncedPct.toFixed(1)}%" title="${escapeHtml(t('views.statsCovSynced'))}: ${syncedCnt}"></span>
          <span class="stats-cov-seg plain" style="width:${plainPct.toFixed(1)}%" title="${escapeHtml(t('views.statsCovPlain'))}: ${plainCnt}"></span>
          <span class="stats-cov-seg inst" style="width:${instPct.toFixed(1)}%" title="${escapeHtml(t('views.statsCovInst'))}: ${instCnt}"></span>
          <span class="stats-cov-seg none" style="width:${missingPct.toFixed(1)}%" title="${escapeHtml(t('views.statsCovMissing'))}: ${missingCnt}"></span>
        </div>
        <div class="stats-cov-legend">
          <span><i class="stats-cov-dot synced"></i>${escapeHtml(t('views.statsCovSynced'))} <b class="t-num">${num(syncedCnt)}</b></span>
          <span><i class="stats-cov-dot plain"></i>${escapeHtml(t('views.statsCovPlain'))} <b class="t-num">${num(plainCnt)}</b></span>
          <span><i class="stats-cov-dot inst"></i>${escapeHtml(t('views.statsCovInst'))} <b class="t-num">${num(instCnt)}</b></span>
          <span><i class="stats-cov-dot none"></i>${escapeHtml(t('views.statsCovMissing'))} <b class="t-num">${num(missingCnt)}</b></span>
        </div>
      </section>

      <div class="stats-cols">
        <section class="stats-card">
          <h2 class="stats-card-title">${escapeHtml(t('views.statsHeatmap'))}</h2>
          <div class="heatmap-grid" role="img" aria-label="${escapeHtml(t('views.statsHeatmap'))}">
            ${days.map((d) => `<span class="hm-cell hm-lvl-${d.lvl}" title="${d.key}: ${d.c}"></span>`).join('')}
          </div>
        </section>

        <section class="stats-card">
          <h2 class="stats-card-title">${escapeHtml(t('views.statsPeakHours'))}</h2>
          <div class="stats-hours-grid" role="img" aria-label="${escapeHtml(t('views.statsPeakHours'))}">
            ${hourBuckets.map((val, hr) => {
              const hPct = val === 0 ? 4 : Math.max(10, Math.round((val / maxHour) * 100));
              return `<div class="stats-hour-col" title="${String(hr).padStart(2, '0')}:00 — ${val}"><span class="stats-hour-bar" style="height:${hPct}%"></span></div>`;
            }).join('')}
          </div>
        </section>
      </div>

      <div class="stats-cols">
        <section class="stats-card">
          <h2 class="stats-card-title">${escapeHtml(t('views.statsTopArtists'))}</h2>
          <div class="stats-bar-list">
            ${topArtists.map(([name, val]) => {
              const photo = getCachedArtistPhoto(name);
              const avHtml = photo
                ? `<span class="stats-artist-av has-photo" data-artist-photo="${escapeHtml(name)}"><img src="${photo}" alt="" loading="lazy"></span>`
                : `<span class="stats-artist-av" data-artist-photo="${escapeHtml(name)}">${escapeHtml(getInitials(name))}</span>`;
              return `
                <div class="stats-bar-row">
                  ${avHtml}
                  <span class="stats-bar-name ell artist-link" data-filter-artist="${escapeHtml(name)}">${escapeHtml(name)}</span>
                  <div class="stats-bar-track"><div class="stats-bar-fill" style="width:${Math.max(8, Math.round((val / maxArtist) * 100))}%"></div></div>
                </div>
              `;
            }).join('')}
          </div>
        </section>

        <section class="stats-card">
          <h2 class="stats-card-title">${escapeHtml(t('views.statsTopTracks'))}</h2>
          <div class="stats-bar-list">
            ${topTracks.map(({ tr, c }) => `
              <div class="stats-bar-row" data-track-id="${escapeHtml(tr.id)}" style="cursor:pointer;">
                <span class="stats-bar-name ell">${escapeHtml(tr.title)}</span>
                <div class="stats-bar-track"><div class="stats-bar-fill" style="width:${Math.max(6, Math.round((c / maxTrack) * 100))}%"></div></div>
                <span class="stats-bar-num t-num">${num(c)}</span>
              </div>
            `).join('')}
          </div>
        </section>

        <section class="stats-card">
          <h2 class="stats-card-title">${escapeHtml(t('views.statsGenres'))}</h2>
          <div class="stats-bar-list">
            ${topGenres.map(([name, c]) => `
              <div class="stats-bar-row">
                <span class="stats-bar-name ell">${escapeHtml(name)}</span>
                <div class="stats-bar-track"><div class="stats-bar-fill" style="width:${Math.max(8, Math.round((c / maxGenre) * 100))}%"></div></div>
                <span class="stats-bar-num t-num">${num(c)}</span>
              </div>
            `).join('')}
          </div>
        </section>
      </div>
    </div>
  `;

  scheduleArtistPhotoFetch(topArtists.map(([n]) => n));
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
        <button class="btn empty-hero-btn ghost" type="button" data-action="play-demo">
          ${icon('i-play')}${escapeHtml(t('views.playDemo'))}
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
      <span class="t-album ell" role="cell">${escapeHtml(track.album || '—')}</span>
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
        const totalW = capped.reduce((s, it) => s + it.weight, 0);
        const targetUnit = 92;
        const H = Math.max(Math.round(window.innerHeight - 190), Math.round((totalW * targetUnit * targetUnit) / W));

        if (!capped.length) {
          host.innerHTML = `<div class="tm-empty">${escapeHtml(t('views.emptyTitle') || 'آهنگی با پخش معتبر نیست')}</div>`;
        } else {
          const { rects } = squarify(capped, W, H, 1);
          const gap = 8;
          host.innerHTML = `<div class="songs-treemap" style="height:${H}px">${rects.map((r) => {
            const it = r.item;
            const inset = Math.max(0, Math.min(gap / 2, (r.w - 1) / 2, (r.h - 1) / 2));
            const cw = Math.max(1, r.w - inset * 2);
            const ch = Math.max(1, r.h - inset * 2);
            const px = r.x + inset;
            const py = r.y + inset;
            const isCur = it.id === curId;
            const pctL = (px / W) * 100;
            const pctT = (py / H) * 100;
            const pctW = (cw / W) * 100;
            const pctH = (ch / H) * 100;
            const showTitle = cw > 74 && ch > 56;
            const tip = `${it.title || ''} — ${it.artist || ''}`;

            return `
              <article class="tm-tile ${isCur ? 'current' : ''}" data-track-id="${escapeHtml(it.id)}" style="left:${pctL.toFixed(3)}%;top:${pctT.toFixed(3)}%;width:${pctW.toFixed(3)}%;height:${pctH.toFixed(3)}%;" title="${escapeHtml(tip)}">
                ${renderArt({ ph: it.ph, cover: it.cover })}
                <div class="tm-scrim" aria-hidden="true"></div>
                ${showTitle ? `<div class="tm-meta"><p class="tm-title ell">${escapeHtml(it.title || '')}</p></div>` : ''}
              </article>
            `;
          }).join('')}</div>`;
        }
      }
    } else {
      renderChunkedTable(host, 'songs', filtered, t('views.songs'));
    }
  } else if (viewName === 'albums') {
    const albumsCount = document.getElementById('albums-count');
    const albumsBody = document.getElementById('view-albums-body');
    const activeAlbumName = store.get('activeAlbumName');
    const activeAlbum = activeAlbumName
      ? albums.find((a) => a.name.toLowerCase() === activeAlbumName.toLowerCase())
      : null;

    if (activeAlbum && albumsBody) {
      if (albumsCount) albumsCount.textContent = activeAlbum.name;
      albumsBody.innerHTML = `
        <div style="display:flex; align-items:center; gap:20px; margin-bottom:24px; flex-wrap:wrap;">
          <div style="width:132px; height:132px; flex:none; border-radius:var(--r-lg); overflow:hidden;">
            ${renderArt({ ph: activeAlbum.ph, cover: activeAlbum.cover })}
          </div>
          <div style="flex:1; min-width:200px;">
            <h2 class="hs-title" style="margin:0 0 6px;">${escapeHtml(activeAlbum.name)}</h2>
            <p class="card-sub" style="margin:0 0 14px;">${escapeHtml(activeAlbum.artist)}${activeAlbum.year ? ` · ${num(activeAlbum.year)}` : ''} · ${escapeHtml(t('views.trackCount', { count: activeAlbum.tracks.length }))}</p>
            <div style="display:flex; gap:8px; flex-wrap:wrap;">
              <button class="btn primary" type="button" data-play-album="${escapeHtml(activeAlbum.name)}">${icon('i-play')} ${escapeHtml(t('player.play'))}</button>
              <button class="btn" type="button" data-shuffle-album="${escapeHtml(activeAlbum.name)}">${icon('i-shuffle')} پخش تصادفی</button>
              <button class="btn" type="button" data-action="back-albums">${escapeHtml(t('player.back'))}</button>
            </div>
          </div>
        </div>
        <div id="album-table-host"></div>
      `;
      renderChunkedTable(document.getElementById('album-table-host'), 'songs', activeAlbum.tracks, activeAlbum.name);
    } else if (albumsBody) {
      if (albumsCount) albumsCount.textContent = t('views.albumCount', { count: albums.length });
      const slice = albums.slice(0, 120);
      albumsBody.innerHTML = slice.length
        ? `<div class="card-grid">${slice.map((al) => `
            <article class="card" data-open-album="${escapeHtml(al.name)}" tabindex="0">
              <div class="card-art">
                ${renderArt({ ph: al.ph, cover: al.cover })}
                <button class="play-fab" type="button" data-play-first="${escapeHtml(al.tracks[0].id)}" aria-label="${escapeHtml(t('player.play'))}">${icon('i-play')}</button>
              </div>
              <p class="card-title ell">${escapeHtml(al.name)}</p>
              <p class="card-sub ell">${escapeHtml(al.artist)}${al.year ? ` · ${num(al.year)}` : ''}</p>
            </article>
          `).join('')}</div>`
        : renderEmptyState();
    }
  } else if (viewName === 'artists') {
    const artistsCount = document.getElementById('artists-count');
    const artistsBody = document.getElementById('view-artists-body');
    const activeArtistName = store.get('activeArtistName');
    const activeArtist = activeArtistName
      ? artists.find((a) => a.name.toLowerCase() === activeArtistName.toLowerCase())
      : null;
    const usePhotos = Boolean(store.get('settings')?.fetchArtistPhotos);

    if (activeArtist && artistsBody) {
      const useFa = store.get('settings').lang === 'fa' && store.get('settings').persianDigits;
      const counts = store.get('playCounts') || {};
      const totalPlays = activeArtist.tracks.reduce((acc, tr) => acc + (Number(counts[tr.id]) || 0), 0);
      const totalDur = activeArtist.tracks.reduce((acc, tr) => acc + (Number(tr.duration) || 0), 0);
      const photo = usePhotos ? getCachedArtistPhoto(activeArtist.name) : null;
      if (artistsCount) artistsCount.textContent = activeArtist.name;
      artistsBody.innerHTML = `
        <div class="artist-page-hero">
          <div class="artist-page-avatar av-${activeArtist.ph}${photo ? ' has-photo' : ''}" data-artist-photo="${escapeHtml(activeArtist.name)}">${photo ? `<img src="${photo}" alt="" loading="lazy">` : escapeHtml(getInitials(activeArtist.name))}</div>
          <div class="artist-page-info">
            <h2 class="artist-page-title">${escapeHtml(activeArtist.name)}</h2>
            <p class="artist-page-meta t-num">${escapeHtml(t('views.trackCount', { count: activeArtist.tracks.length }))}${totalDur > 0 ? ` · ${escapeHtml(formatTime(totalDur, useFa))}` : ''}${totalPlays > 0 ? ` · ${num(totalPlays)}` : ''}</p>
          </div>
          <div class="artist-page-actions">
            <button class="btn artist-back-btn" type="button" data-action="back-artists">${icon('i-chev-left')}<span>${escapeHtml(t('player.back'))}</span></button>
            <button class="btn btn-primary" type="button" data-play-artist="${escapeHtml(activeArtist.name)}">${icon('i-play')}${escapeHtml(t('player.play'))}</button>
            <button class="btn" type="button" data-shuffle-artist="${escapeHtml(activeArtist.name)}">${icon('i-shuffle')}${escapeHtml(t('views.shuffleAll'))}</button>
          </div>
        </div>
        <div id="artist-table-host"></div>
      `;
      renderChunkedTable(document.getElementById('artist-table-host'), 'songs', activeArtist.tracks, activeArtist.name);
      if (usePhotos) scheduleArtistPhotoFetch([activeArtist.name]);
    } else {
      if (artistsCount) artistsCount.textContent = t('views.artistCount', { count: artists.length });
      if (artistsBody) {
        const slice = artists.slice(0, 120);
        artistsBody.innerHTML = slice.length
          ? `<div class="card-grid">${slice.map((ar) => {
              const photo = usePhotos ? getCachedArtistPhoto(ar.name) : null;
              return `
                <article class="card card-round" data-open-artist="${escapeHtml(ar.name)}">
                  <div class="card-art avatar av-${ar.ph}${photo ? ' has-photo' : ''}" data-artist-photo="${escapeHtml(ar.name)}">${photo ? `<img src="${photo}" alt="" loading="lazy">` : escapeHtml(getInitials(ar.name))}
                    <button class="play-fab" type="button" data-play-first="${escapeHtml(ar.tracks[0].id)}" aria-label="${escapeHtml(t('player.play'))}">${icon('i-play')}</button>
                  </div>
                  <p class="card-title ell">${escapeHtml(ar.name)}</p>
                  <p class="card-sub ell t-num">${escapeHtml(t('views.trackCount', { count: ar.tracks.length }))}</p>
                </article>`;
            }).join('')}</div>`
          : renderEmptyState();
        if (usePhotos && slice.length) {
          scheduleArtistPhotoFetch(slice.map((ar) => ar.name));
        }
      }
    }
  } else if (viewName === 'playlists') {
    const plCount = document.getElementById('playlists-count');
    const plBody = document.getElementById('view-playlists-body');
    if (plCount) plCount.textContent = t('views.playlistCount', { count: playlists.length });
    if (plBody) {
      const activePlId = store.get('activePlaylistId');
      const activePl = playlists.find((p) => p.id === activePlId);
      if (activePl) {
        const plTracks = activePl.trackIds.map((id) => tracks.find((tr) => tr.id === id)).filter(Boolean);
        plBody.innerHTML = `
          <div style="margin-bottom:16px; display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap;">
            <h2 class="hs-title" style="margin:0">${escapeHtml(activePl.name)}</h2>
            <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
              <button class="btn" type="button" data-action="rename-playlist" data-pl-id="${escapeHtml(activePl.id)}">تغییر نام</button>
              <button class="btn" type="button" data-action="delete-playlist" data-pl-id="${escapeHtml(activePl.id)}">حذف پلی‌لیست</button>
              <button class="btn" type="button" data-action="back-playlists">${escapeHtml(t('player.back'))}</button>
            </div>
          </div>
          <div id="playlist-table-host"></div>
        `;
        renderChunkedTable(document.getElementById('playlist-table-host'), 'songs', plTracks, activePl.name);
      } else if (playlists.length) {
        plBody.innerHTML = `<div class="card-grid">${playlists.map((pl) => `
          <article class="card" data-open-playlist="${escapeHtml(pl.id)}">
            <div class="card-art art ph-${pl.ph || 2}">
              <button class="play-fab" type="button" aria-label="${escapeHtml(t('player.play'))}">${icon('i-play')}</button>
            </div>
            <p class="card-title ell">${escapeHtml(pl.name)}</p>
            <p class="card-sub ell t-num">${escapeHtml(t('views.trackCount', { count: pl.trackIds.length }))}</p>
          </article>
        `).join('')}</div>`;
      } else {
        plBody.innerHTML = renderEmptyState();
      }
    }
  } else if (viewName === 'favorites') {
    const favTracks = filtered.filter((tr) => favorites.has(tr.id));
    const favCount = document.getElementById('favorites-count');
    if (favCount) favCount.textContent = t('views.trackCount', { count: favTracks.length });
    renderChunkedTable(document.getElementById('view-favorites-body'), 'favorites', favTracks, t('views.favorites'));
  } else if (viewName === 'stats') {
    renderStatsView(tracks, artists);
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
  document.querySelectorAll('.t-row.current, .pop-card.current, .tm-tile.current').forEach((el) => {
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
    if (el.classList.contains('t-row') || el.classList.contains('pop-card') || el.classList.contains('tm-tile')) {
      el.classList.add('current');
      if (el.classList.contains('t-row')) {
        const col = el.querySelector('.t-idx');
        if (col) {
          col.className = 't-eq t-idx';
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
    const hcDir = e.target.closest('[data-hc-dir]');
    if (hcDir) {
      e.stopPropagation();
      carouselIndex += Number(hcDir.dataset.hcDir);
      updateCarouselOffsets();
      return;
    }

    const hcPlay = e.target.closest('[data-hc-play]');
    if (hcPlay) {
      e.stopPropagation();
      handlers.playTrack(hcPlay.dataset.hcPlay);
      return;
    }

    const hcCard = e.target.closest('.hc-card[data-hc-idx]');
    if (hcCard) {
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

    const artistBtn = e.target.closest('[data-filter-artist], [data-open-artist]');
    if (artistBtn && !e.target.closest('[data-play-first]')) {
      e.stopPropagation();
      const name = artistBtn.dataset.filterArtist || artistBtn.dataset.openArtist || '';
      if (name) {
        store.set('activeArtistName', name);
        handlers.setView('artists');
        renderActiveViewOnly('artists');
      }
      return;
    }

    const backArtists = e.target.closest('[data-action="back-artists"]');
    if (backArtists) {
      store.set('activeArtistName', null);
      renderActiveViewOnly('artists');
      return;
    }

    const playArtistBtn = e.target.closest('[data-play-artist]');
    if (playArtistBtn) {
      const name = playArtistBtn.dataset.playArtist;
      const { artists: allArtists } = ensureDerived();
      const ar = allArtists.find((a) => a.name.toLowerCase() === String(name).toLowerCase());
      if (ar?.tracks.length) {
        store.set('queue', ar.tracks.map((tr) => tr.id));
        handlers.playTrack(ar.tracks[0].id, true);
      }
      return;
    }

    const openAlbumBtn = e.target.closest('[data-open-album]');
    if (openAlbumBtn && !e.target.closest('[data-play-first]')) {
      store.set('activeAlbumName', openAlbumBtn.dataset.openAlbum);
      dirtyViews.add('albums');
      handlers.setView('albums');
      renderActiveViewOnly('albums');
      return;
    }

    const backAlbums = e.target.closest('[data-action="back-albums"]');
    if (backAlbums) {
      store.set('activeAlbumName', null);
      renderActiveViewOnly('albums');
      return;
    }

    const playAlbumBtn = e.target.closest('[data-play-album]');
    if (playAlbumBtn) {
      const name = playAlbumBtn.dataset.playAlbum;
      const { albums: allAlbums } = ensureDerived();
      const al = allAlbums.find((a) => a.name.toLowerCase() === String(name).toLowerCase());
      if (al?.tracks.length) {
        store.set('queue', al.tracks.map((tr) => tr.id));
        handlers.playTrack(al.tracks[0].id, true);
      }
      return;
    }

    const shufAlbumBtn = e.target.closest('[data-shuffle-album]');
    if (shufAlbumBtn) {
      const name = shufAlbumBtn.dataset.shuffleAlbum;
      const { albums: allAlbums } = ensureDerived();
      const al = allAlbums.find((a) => a.name.toLowerCase() === String(name).toLowerCase());
      if (al?.tracks.length) {
        const shuffled = [...al.tracks].sort(() => Math.random() - 0.5).map((tr) => tr.id);
        store.set('queue', shuffled);
        store.set('shuffle', true);
        handlers.playTrack(shuffled[0], true);
      }
      return;
    }

    const shufArtistBtn = e.target.closest('[data-shuffle-artist]');
    if (shufArtistBtn) {
      const name = shufArtistBtn.dataset.shuffleArtist;
      const { artists: allArtists } = ensureDerived();
      const ar = allArtists.find((a) => a.name.toLowerCase() === String(name).toLowerCase());
      if (ar?.tracks.length) {
        const shuffled = [...ar.tracks].sort(() => Math.random() - 0.5).map((tr) => tr.id);
        store.set('queue', shuffled);
        store.set('shuffle', true);
        handlers.playTrack(shuffled[0], true);
      }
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

    const demoBtn = e.target.closest('[data-action="play-demo"]');
    if (demoBtn) { handlers.loadAndPlayDemo(); return; }

    const backPlBtn = e.target.closest('[data-action="back-playlists"]');
    if (backPlBtn) { store.set('activePlaylistId', null); renderActiveViewOnly('playlists'); return; }

    const openPl = e.target.closest('[data-open-playlist]');
    if (openPl) {
      store.set('activePlaylistId', openPl.dataset.openPlaylist);
      dirtyViews.add('playlists');
      handlers.setView('playlists');
      return;
    }

    const playFirst = e.target.closest('[data-play-first]');
    if (playFirst) {
      handlers.playTrack(playFirst.dataset.playFirst);
      return;
    }

    const trackEl = e.target.closest('[data-track-id]');
    if (trackEl) {
      handlers.playTrack(trackEl.dataset.trackId);
    }
  });

  // Global delegation for sidebar playlists (outside .view-wrap)
  document.getElementById('sb-playlist-items')?.addEventListener('click', (e) => {
    const openPl = e.target.closest('[data-open-playlist]');
    if (!openPl) return;
    store.set('activePlaylistId', openPl.dataset.openPlaylist);
    dirtyViews.add('playlists');
    handlers.setView('playlists');
    renderActiveViewOnly('playlists');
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
