import { store } from '../core/store.js';
import { bus } from '../core/eventBus.js';
import { t, num } from '../i18n/index.js';
import { escapeHtml, formatTime, getInitials, normalizeText } from '../core/utils.js';
import { icon, renderArt } from './icons.js';

/**
 * ODINE — View Renderer
 * Renders Home, Songs, Albums, Artists, Playlists, Favorites, and Sidebar counts.
 */

function filterAndSortTracks(tracks) {
  const query = normalizeText(store.get('searchQuery'));
  const sortBy = store.get('settings').sortBy || store.get('sortBy') || 'title';

  let list = tracks;
  if (query) {
    list = tracks.filter((tr) =>
      normalizeText(tr.title).includes(query) ||
      normalizeText(tr.artist).includes(query) ||
      normalizeText(tr.album).includes(query)
    );
  }

  return [...list].sort((a, b) => {
    if (sortBy === 'artist') return (a.artist || '').localeCompare(b.artist || '');
    if (sortBy === 'album') return (a.album || '').localeCompare(b.album || '');
    if (sortBy === 'duration') return (b.duration || 0) - (a.duration || 0);
    if (sortBy === 'added') return (b.addedAt || 0) - (a.addedAt || 0);
    return (a.title || '').localeCompare(b.title || '');
  });
}

function getAlbums(tracks) {
  const map = new Map();
  for (const tr of tracks) {
    const key = `${tr.album || 'Single'}::${tr.artist || 'Unknown'}`;
    if (!map.has(key)) {
      map.set(key, {
        name: tr.album || 'Single',
        artist: tr.artist || 'Unknown',
        year: tr.year || '',
        ph: tr.ph || 1,
        cover: tr.cover || null,
        tracks: []
      });
    }
    map.get(key).tracks.push(tr);
  }
  return Array.from(map.values());
}

function getArtists(tracks) {
  const map = new Map();
  for (const tr of tracks) {
    const name = tr.artist || 'Unknown';
    if (!map.has(name)) {
      map.set(name, { name, ph: tr.ph || 1, tracks: [] });
    }
    map.get(name).tracks.push(tr);
  }
  return Array.from(map.values());
}

function renderEmptyState() {
  return `
    <div class="empty-state">
      ${icon('i-music')}
      <h3>${escapeHtml(t('views.emptyTitle'))}</h3>
      <p>${escapeHtml(t('views.emptyDesc'))}</p>
      <div class="view-actions" style="justify-content:center; margin-top:8px;">
        <button class="btn btn-primary" type="button" data-action="import-files">
          ${icon('i-plus')}${escapeHtml(t('nav.importFiles'))}
        </button>
        <button class="btn" type="button" data-action="play-demo">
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
      <span class="${isCurrent ? 't-eq' : 't-num'}" role="cell">
        ${isCurrent ? icon('i-eq', 'i-14') : num(idx + 1)}
      </span>
      <span role="cell">${renderArt(track, 't-art')}</span>
      <span class="t-main" role="cell">
        <span class="t-title ell">${escapeHtml(track.title)}</span>
        <span class="t-artist ell">${escapeHtml(track.artist)}</span>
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

function renderTrackTable(tracks, label) {
  const currentId = store.get('currentTrackId');
  const favorites = store.get('favorites');
  const useFa = store.get('settings').lang === 'fa' && store.get('settings').persianDigits;

  if (!tracks.length) return renderEmptyState();

  return `
    <div class="track-table" data-region="track-table" role="table" aria-label="${escapeHtml(label)}">
      <div class="t-head" role="row">
        <span role="columnheader" style="text-align:center">${escapeHtml(t('table.num'))}</span>
        <span role="columnheader"><span class="sr-only">Cover</span></span>
        <span role="columnheader">${escapeHtml(t('table.title'))}</span>
        <span role="columnheader" class="t-col-album">${escapeHtml(t('table.album'))}</span>
        <span role="columnheader" class="t-col-badge" style="text-align:center">${escapeHtml(t('table.lyrics'))}</span>
        <span role="columnheader" class="t-col-dur">${escapeHtml(t('table.duration'))}</span>
        <span role="columnheader"><span class="sr-only">Actions</span></span>
      </div>
      ${tracks.map((tr, i) => renderTrackRow(tr, i, currentId, favorites, useFa)).join('')}
    </div>
  `;
}

export function renderSidebar() {
  const tracks = store.get('tracks');
  const albums = getAlbums(tracks);
  const artists = getArtists(tracks);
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

export function renderViews() {
  const tracks = store.get('tracks');
  const filtered = filterAndSortTracks(tracks);
  const albums = getAlbums(filtered);
  const artists = getArtists(filtered);
  const playlists = store.get('playlists');
  const favorites = store.get('favorites');
  const recentIds = store.get('recentIds');
  const useFa = store.get('settings').lang === 'fa' && store.get('settings').persianDigits;

  // ── HOME ──
  const homeBody = document.getElementById('view-home-body');
  const homeCount = document.getElementById('home-count');
  if (homeCount) homeCount.textContent = t('views.counts', { tracks: tracks.length, albums: albums.length });
  if (homeBody) {
    if (!tracks.length) {
      homeBody.innerHTML = renderEmptyState();
    } else {
      const continueTracks = recentIds.length
        ? recentIds.map((id) => tracks.find((tr) => tr.id === id)).filter(Boolean).slice(0, 6)
        : tracks.slice(0, 6);
      const recentAdded = [...tracks].sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0)).slice(0, 8);

      homeBody.innerHTML = `
        <section class="hs">
          <h2 class="hs-title">${escapeHtml(t('views.continueListening'))}</h2>
          <div class="hero-row">
            ${continueTracks.map((tr) => `
              <article class="hero-card" data-track-id="${escapeHtml(tr.id)}">
                ${renderArt(tr, 'hero-art')}
                <div class="hero-info">
                  <p class="hero-title ell">${escapeHtml(tr.title)}</p>
                  <p class="hero-artist ell">${escapeHtml(tr.artist)}</p>
                  <div class="hp">
                    <div class="hp-bar"><div class="hp-fill" style="width:${tr.id === store.get('currentTrackId') && store.get('duration') ? Math.round((store.get('currentTime') / store.get('duration')) * 100) : 0}%"></div></div>
                    <div class="hp-times t-num"><span>${formatTime(tr.id === store.get('currentTrackId') ? store.get('currentTime') : 0, useFa)}</span><span>${formatTime(tr.duration, useFa)}</span></div>
                  </div>
                </div>
                <button class="play-fab" type="button" aria-label="${escapeHtml(t('player.play'))}">
                  ${icon('i-play')}
                </button>
              </article>
            `).join('')}
          </div>
        </section>

        <section class="hs">
          <h2 class="hs-title">${escapeHtml(t('views.recentlyAdded'))}</h2>
          <div class="card-grid">
            ${recentAdded.map((tr) => `
              <article class="card" data-track-id="${escapeHtml(tr.id)}">
                <div class="card-art">
                  ${renderArt(tr)}
                  <button class="play-fab" type="button" aria-label="${escapeHtml(t('player.play'))}">${icon('i-play')}</button>
                </div>
                <p class="card-title ell">${escapeHtml(tr.title)}</p>
                <p class="card-sub ell">${escapeHtml(tr.artist)}</p>
              </article>
            `).join('')}
          </div>
        </section>

        ${playlists.length ? `
          <section class="hs">
            <h2 class="hs-title">${escapeHtml(t('views.yourPlaylists'))}</h2>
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
      `;
    }
  }

  // ── SONGS ──
  const songsCount = document.getElementById('songs-count');
  const songsBody = document.getElementById('view-songs-body');
  if (songsCount) songsCount.textContent = t('views.trackCount', { count: filtered.length });
  if (songsBody) songsBody.innerHTML = renderTrackTable(filtered, t('views.songs'));

  // ── ALBUMS ──
  const albumsCount = document.getElementById('albums-count');
  const albumsBody = document.getElementById('view-albums-body');
  if (albumsCount) albumsCount.textContent = t('views.albumCount', { count: albums.length });
  if (albumsBody) {
    albumsBody.innerHTML = albums.length
      ? `<div class="card-grid">${albums.map((al) => `
          <article class="card" data-play-first="${escapeHtml(al.tracks[0].id)}">
            <div class="card-art">
              ${renderArt({ ph: al.ph, cover: al.cover })}
              <button class="play-fab" type="button" aria-label="${escapeHtml(t('player.play'))}">${icon('i-play')}</button>
            </div>
            <p class="card-title ell">${escapeHtml(al.name)}</p>
            <p class="card-sub ell">${escapeHtml(al.artist)}${al.year ? ` · ${num(al.year)}` : ''}</p>
          </article>
        `).join('')}</div>`
      : renderEmptyState();
  }

  // ── ARTISTS ──
  const artistsCount = document.getElementById('artists-count');
  const artistsBody = document.getElementById('view-artists-body');
  if (artistsCount) artistsCount.textContent = t('views.artistCount', { count: artists.length });
  if (artistsBody) {
    artistsBody.innerHTML = artists.length
      ? `<div class="card-grid">${artists.map((ar) => `
          <article class="card card-round" data-play-first="${escapeHtml(ar.tracks[0].id)}">
            <div class="card-art avatar av-${ar.ph}">${escapeHtml(getInitials(ar.name))}
              <button class="play-fab" type="button" aria-label="${escapeHtml(t('player.play'))}">${icon('i-play')}</button>
            </div>
            <p class="card-title ell">${escapeHtml(ar.name)}</p>
            <p class="card-sub ell t-num">${escapeHtml(t('views.trackCount', { count: ar.tracks.length }))}</p>
          </article>
        `).join('')}</div>`
      : renderEmptyState();
  }

  // ── PLAYLISTS ──
  const plCount = document.getElementById('playlists-count');
  const plBody = document.getElementById('view-playlists-body');
  if (plCount) plCount.textContent = t('views.playlistCount', { count: playlists.length });
  if (plBody) {
    const activePlId = store.get('activePlaylistId');
    const activePl = playlists.find((p) => p.id === activePlId);
    if (activePl) {
      const plTracks = activePl.trackIds.map((id) => tracks.find((tr) => tr.id === id)).filter(Boolean);
      plBody.innerHTML = `
        <div style="margin-bottom:16px; display:flex; align-items:center; justify-content:space-between; gap:12px;">
          <h2 class="hs-title" style="margin:0">${escapeHtml(activePl.name)}</h2>
          <button class="btn" type="button" data-action="back-playlists">${escapeHtml(t('player.back'))}</button>
        </div>
        ${renderTrackTable(plTracks, activePl.name)}
      `;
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

  // ── FAVORITES ──
  const favTracks = filtered.filter((tr) => favorites.has(tr.id));
  const favCount = document.getElementById('favorites-count');
  const favBody = document.getElementById('view-favorites-body');
  if (favCount) favCount.textContent = t('views.trackCount', { count: favTracks.length });
  if (favBody) favBody.innerHTML = favTracks.length ? renderTrackTable(favTracks, t('views.favorites')) : renderEmptyState();

  renderSidebar();
}

export function bindViewEvents(handlers) {
  const viewWrap = document.querySelector('.view-wrap');
  if (!viewWrap) return;

  viewWrap.addEventListener('click', (e) => {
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

    const importBtn = e.target.closest('[data-action="import-files"]');
    if (importBtn) { handlers.openFilePicker(); return; }

    const demoBtn = e.target.closest('[data-action="play-demo"]');
    if (demoBtn) { handlers.loadAndPlayDemo(); return; }

    const backPlBtn = e.target.closest('[data-action="back-playlists"]');
    if (backPlBtn) { store.set('activePlaylistId', null); renderViews(); return; }

    const openPl = e.target.closest('[data-open-playlist]');
    if (openPl) {
      store.set('activePlaylistId', openPl.dataset.openPlaylist);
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

  // Auto-rerender on key state changes
  ['state:tracks', 'state:favorites', 'state:playlists', 'state:currentTrackId', 'state:searchQuery', 'state:sortBy']
    .forEach((ev) => bus.on(ev, () => renderViews()));
  bus.on('i18n:changed', () => renderViews());
}
