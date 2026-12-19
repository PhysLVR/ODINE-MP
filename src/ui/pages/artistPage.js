/**
 * ODINE — Artist Page (blueprint: relational / editorial discography hub)
 * ------------------------------------------------------------
 * Breadcrumb · editorial banner (photo, tags, actions) ·
 * your listening relationship (rank, plays, hours, share) ·
 * top tracks with share bars · fandom curve (plays by year) ·
 * discography grid (Albums / EPs / Singles tabs) · related artists.
 */

import { store } from '../../core/store.js';
import { bus } from '../../core/eventBus.js';
import { t, num } from '../../i18n/index.js';
import { escapeHtml, formatTime, getInitials, splitArtistsList } from '../../core/utils.js';
import { icon, renderArt } from '../icons.js';
import { stats } from '../../core/stats.js';
import { router, albumKeyOf } from '../../core/router.js';
import { findArtistByName } from '../../core/derived.js';
import { getCachedArtistPhoto, fetchAndCacheArtistPhoto } from '../../core/artistPhotos.js';
import { humanDuration, pct } from './statsPage.js';

const DISCO_TABS = [
  { id: 'all', label: () => t('artist.discoAll') },
  { id: 'album', label: () => t('artist.discoAlbums') },
  { id: 'ep', label: () => t('artist.discoEPs') },
  { id: 'single', label: () => t('artist.discoSingles') }
];

function useFa() {
  return store.get('settings').lang === 'fa' && store.get('settings').persianDigits;
}


/* classify an album group for the discography tabs */
function discoKind(entry) {
  if (entry.name === 'Single' || entry.tracks.length === 1) return 'single';
  const total = entry.tracks.reduce((a, tr) => a + (tr.duration || 0), 0);
  if (entry.tracks.length <= 6 && total > 0 && total < 1800) return 'ep';
  return 'album';
}

function buildDiscoEntries(artist) {
  const albMap = new Map();
  for (const tr of artist.tracks) {
    const key = albumKeyOf(tr);
    if (!albMap.has(key)) {
      albMap.set(key, {
        key,
        name: (tr.album && String(tr.album).trim()) || 'Single',
        artist: tr.artist || 'Unknown',
        year: tr.year || '',
        ph: tr.ph || 1,
        cover: tr.cover || null,
        tracks: []
      });
    }
    albMap.get(key).tracks.push(tr);
  }
  return [...albMap.values()]
    .map((e) => ({ ...e, kind: discoKind(e) }))
    .sort((a, b) => (Number(b.year) || 0) - (Number(a.year) || 0));
}

function buildDiscoCardsHtml(disco, filter) {
  const shown = disco.filter((e) => filter === 'all' || e.kind === filter);
  if (!shown.length) return `<p class="st-note">${escapeHtml(t('artist.noDiscoKind'))}</p>`;
  return shown.slice(0, 24).map((al) => {
    const albumAgg = stats.trackAggregates(al.tracks.map((tr) => tr.id));
    let albumPlays = 0;
    for (const [, a] of albumAgg) albumPlays += a.plays;
    return `
                <a class="art-disco-card" href="${router.albumHref(al.key)}" title="${escapeHtml(al.name)}">
                  <span class="art-disco-art">${renderArt({ ph: al.ph, cover: al.cover })}</span>
                  <span class="art-disco-name ell">${escapeHtml(al.name)}</span>
                  <span class="art-disco-meta t-num">${al.year ? `${num(al.year)}` : ''}${albumPlays ? ` · ${escapeHtml(t('artist.metaPlays', { n: num(albumPlays) }))}` : ''}</span>
                </a>`;
  }).join('');
}

function triggerSectionMorph(el) {
  if (!el) return;
  el.classList.remove('is-tab-morphing');
  void el.offsetWidth;
  el.classList.add('is-tab-morphing');
}

export function renderArtistPage(artist) {
  const host = document.getElementById('view-artist-body');
  if (!host) return;
  if (!artist) {
    host.innerHTML = `
      <div class="st-empty">
        <div class="st-empty-visual">${icon('i-user', 'i-28')}</div>
        <h3>${escapeHtml(t('artist.notFound'))}</h3>
        <a class="btn" href="#/artists">${icon('i-chev-left')}<span>${escapeHtml(t('player.back'))}</span></a>
      </div>`;
    return;
  }

  const countEl = document.getElementById('artist-count');
  if (countEl) countEl.textContent = artist.name;

  const useFaD = useFa();
  const counts = store.get('playCounts') || {};
  const usePhotos = Boolean(store.get('settings')?.fetchArtistPhotos);
  const photo = usePhotos ? getCachedArtistPhoto(artist.name) : null;

  /* ── discography entries ── */
  const disco = buildDiscoEntries(artist);
  const filter = store.get('settings').artistDiscoFilter || 'all';
  const nAlbums = disco.filter((e) => e.kind === 'album').length;
  const nEps = disco.filter((e) => e.kind === 'ep').length;
  const nSingles = disco.filter((e) => e.kind === 'single').length;

  /* ── genres & years ── */
  const genreSet = new Set();
  const years = [];
  for (const tr of artist.tracks) {
    if (tr.genre) genreSet.add(String(tr.genre).trim());
    if (tr.year) years.push(Number(tr.year));
  }
  const genres = [...genreSet].slice(0, 4);
  const yMin = years.length ? Math.min(...years) : 0;
  const yMax = years.length ? Math.max(...years) : 0;

  /* ── listening relationship telemetry ── */
  const agg = stats.trackAggregates(artist.tracks.map((tr) => tr.id));
  let plays = 0, sec = 0, sessions = 0;
  for (const [, a] of agg) { plays += a.plays; sec += a.sec; sessions += a.sessions; }

  const totalLibrarySec = stats.getSessions().reduce((a, s) => a + s.listened, 0);
  const sharePct = totalLibrarySec > 0 ? (sec / totalLibrarySec) * 100 : 0;

  /* rank among all artists by listening time */
  const splitEnabled = store.get('settings')?.splitArtists !== false;
  const trackArtists = new Map();
  for (const tr of store.get('tracks')) {
    trackArtists.set(tr.id, splitArtistsList(tr.artist || 'Unknown', splitEnabled));
  }
  const secByArtist = new Map();
  for (const s of stats.getSessions()) {
    const names = trackArtists.get(s.trackId);
    if (!names) continue;
    for (const n of names) secByArtist.set(n, (secByArtist.get(n) || 0) + s.listened);
  }
  const ranked = [...secByArtist.entries()].sort((a, b) => b[1] - a[1]);
  const rank = ranked.findIndex(([n]) => n.toLowerCase() === artist.name.toLowerCase()) + 1;

  /* ── top tracks (personal plays) ── */
  const topTracks = [...artist.tracks]
    .map((tr) => ({ tr, plays: counts[tr.id] || 0 }))
    .filter((x) => x.plays > 0)
    .sort((a, b) => b.plays - a.plays)
    .slice(0, 8);
  const maxTop = topTracks[0]?.plays || 1;

  /* ── fandom curve: plays by year ── */
  const yearMap = new Map();
  const artistTrackIds = new Set(artist.tracks.map((tr) => tr.id));
  for (const s of stats.getSessions()) {
    if (!artistTrackIds.has(s.trackId) || !s.counted) continue;
    const y = new Date(s.t1).getFullYear();
    if (y >= 2019) yearMap.set(y, (yearMap.get(y) || 0) + 1);
  }
  const yearRows = [...yearMap.entries()].sort((a, b) => a[0] - b[0]).slice(-6);
  const maxYear = Math.max(1, ...yearRows.map(([, n]) => n));

  /* ── related artists (genre co-occurrence + your plays) ── */
  const related = computeRelated(artist, genres, trackArtists);

  host.innerHTML = `
    <div class="art-shell" data-enter data-artist-name="${escapeHtml(artist.name)}">

      <nav class="crumbs" aria-label="${escapeHtml(t('album.breadcrumb'))}">
        <a href="#/artists">${escapeHtml(t('views.artists'))}</a>
        <span class="crumb-sep">/</span>
        <span class="crumb-cur ell">${escapeHtml(artist.name)}</span>
      </nav>

      <header class="art-banner">
        <div class="art-id">
          <div class="art-avatar av-${artist.ph}${photo ? ' has-photo' : ''}" data-artist-photo="${escapeHtml(artist.name)}">${photo ? `<img src="${photo}" alt="" loading="lazy">` : escapeHtml(getInitials(artist.name))}</div>
          <div class="art-id-info">
            <h1 class="art-name">${escapeHtml(artist.name)}</h1>
            <p class="art-tags">
              ${genres.map((g) => `<span class="art-tag">${escapeHtml(g)}</span>`).join('')}
              ${yMin ? `<span class="art-years t-num">${yMin === yMax ? num(yMin) : `${num(yMin)}–${num(yMax)}`}</span>` : ''}
            </p>
            <div class="alb-actions">
              <button class="btn btn-primary" type="button" data-art-play="${escapeHtml(artist.name)}">${icon('i-play')}<span>${escapeHtml(t('artist.playTop'))}</span></button>
              <button class="btn" type="button" data-art-shuffle="${escapeHtml(artist.name)}">${icon('i-shuffle')}<span>${escapeHtml(t('artist.artistMix'))}</span></button>
              <button class="btn" type="button" data-art-queue="${escapeHtml(artist.name)}">${icon('i-plus')}<span>${escapeHtml(t('artist.queueTop'))}</span></button>
            </div>
          </div>
        </div>

        <div class="art-rel">
          <div class="art-rel-grid">
            <div class="art-rel-kpi">
              <span class="st-lbl">${escapeHtml(t('artist.relationship'))}</span>
              <span class="art-rel-val t-num">${rank > 0 ? `#${num(rank)}` : '—'}</span>
            </div>
            <div class="art-rel-kpi">
              <span class="st-lbl">${escapeHtml(t('album.playsCol'))}</span>
              <span class="art-rel-val t-num">${plays ? num(plays) : '0'}</span>
            </div>
            <div class="art-rel-kpi">
              <span class="st-lbl">${escapeHtml(t('album.listenedFor'))}</span>
              <span class="art-rel-val t-num">${sec > 0 ? escapeHtml(humanDuration(sec)) : '0m'}</span>
            </div>
            <div class="art-rel-kpi">
              <span class="st-lbl">${escapeHtml(t('artist.libraryShare', { p: '' }).replace(/[\s:·]+$/, '') || 'Share')}</span>
              <span class="art-rel-val t-num">${sharePct >= 0.5 ? pct(sharePct) : '<0.5%'}</span>
            </div>
          </div>
          <span class="art-rel-lib t-num">${escapeHtml(t('artist.libraryLine', {
    tracks: num(artist.tracks.length),
    albums: num(nAlbums),
    eps: num(nEps),
    singles: num(nSingles)
  }))}</span>
        </div>
      </header>

      <div class="art-main">
        <div class="art-col-left">
          <section class="st-card" data-enter>
            <header class="st-card-h"><h2>${escapeHtml(t('artist.topTracks'))}</h2></header>
            <div class="art-toplist">
              ${topTracks.length ? topTracks.map(({ tr, plays: p }, i) => {
    const share = Math.max(8, Math.round((p / maxTop) * 100));
    const albKey = albumKeyOf(tr);
    return `
                <div class="art-top-row" data-track-id="${escapeHtml(tr.id)}" title="${escapeHtml(tr.title)}">
                  <span class="st-art-rank t-num">${num(i + 1)}</span>
                  <span class="art-top-body">
                    <span class="art-top-title-line">
                      <span class="art-top-name ell">${escapeHtml(tr.title)}</span>
                      <a class="art-top-alb ell" href="${router.albumHref(albKey)}" title="${escapeHtml(tr.album || '')}">${escapeHtml(tr.album || '')}</a>
                    </span>
                    <span class="st-art-bar"><span class="st-bar-fill" style="--bar-w:${share}%"></span></span>
                  </span>
                  <span class="st-art-plays t-num">${num(p)}</span>
                </div>`;
  }).join('') : `<p class="st-note">${escapeHtml(t('artist.noTopTracks'))}</p>`}
            </div>
          </section>

          <section class="st-card art-fandom" data-enter>
            <header class="st-card-h"><h2>${escapeHtml(t('artist.fandomCurve'))}</h2></header>
            ${yearRows.length ? `
              <div class="fan-chart" dir="ltr">
                ${yearRows.map(([y, n]) => {
    const h = Math.max(6, Math.round((n / maxYear) * 100));
    return `<div class="fan-col" data-tip="${escapeHtml(`${num(y)} · ${t('stats.tipPlays', { n: num(n) })}`)}">
      <span class="fan-val t-num">${num(n)}</span>
      <span class="fan-bar" style="--fan-h:${h}%"></span>
      <span class="fan-year t-num">${num(y)}</span>
    </div>`;
  }).join('')}
              </div>` : `<p class="st-note">${escapeHtml(t('artist.noFandom'))}</p>`}
          </section>
        </div>

        <div class="art-col-right">
          <section class="st-card" data-enter>
            <header class="st-card-h">
              <h2>${escapeHtml(t('artist.discography'))}</h2>
              <div class="art-disco-tabs" role="tablist">
                ${DISCO_TABS.map((tab) => {
    const countsFor = { all: disco.length, album: nAlbums, ep: nEps, single: nSingles };
    return `<button class="art-tab ${tab.id === filter ? 'active' : ''}" type="button" role="tab" aria-selected="${tab.id === filter}" data-art-disco="${tab.id}">${escapeHtml(tab.label())} <b class="t-num">${num(countsFor[tab.id] || 0)}</b></button>`;
  }).join('')}
              </div>
            </header>
            <div class="art-disco-grid">
              ${buildDiscoCardsHtml(disco, filter)}
            </div>
          </section>

          <section class="st-card" data-enter>
            <header class="st-card-h"><h2>${escapeHtml(t('artist.related'))}</h2></header>
            <div class="art-related">
              ${related.length ? related.slice(0, 4).map(({ name, affinity, plays: p, ph }) => `
                <a class="art-rel-row" href="${router.artistHref(name)}">
                  <span class="st-av av-${ph}">${escapeHtml(getInitials(name))}</span>
                  <span class="art-rel-txt">
                    <span class="art-rel-name ell">${escapeHtml(name)}</span>
                    <span class="art-rel-sub t-num">${escapeHtml(t('artist.affinity', { p: pct(affinity) }))}${p ? ` · ${escapeHtml(t('artist.metaPlays', { n: num(p) }))}` : ''}</span>
                  </span>
                </a>`).join('') : `<p class="st-note">${escapeHtml(t('artist.noRelated'))}</p>`}
            </div>
          </section>
        </div>
      </div>
    </div>
  `;

  if (usePhotos && !photo) scheduleArtistPhotoFetch(artist.name);
}

/* ── related artists: shared genres, weighted by your plays ── */
function computeRelated(artist, genres, trackArtists) {
  if (!genres.length) return [];
  const genreSet = new Set(genres.map((g) => g.toLowerCase()));
  const splitEnabled = store.get('settings')?.splitArtists !== false;
  const tracks = store.get('tracks');

  const artistGenreMap = new Map();      // artist → set of genres
  const selfNames = new Set(splitArtistsList(artist.name, true).map((n) => n.toLowerCase()));
  for (const tr of tracks) {
    const names = splitArtistsList(tr.artist || 'Unknown', splitEnabled);
    const g = (tr.genre || '').trim().toLowerCase();
    if (!g) continue;
    for (const n of names) {
      if (selfNames.has(n.toLowerCase())) continue;
      if (!artistGenreMap.has(n)) artistGenreMap.set(n, new Set());
      artistGenreMap.get(n).add(g);
    }
  }

  const counts = store.get('playCounts') || {};
  const playsByArtist = new Map();
  for (const tr of tracks) {
    const names = splitArtistsList(tr.artist || 'Unknown', splitEnabled);
    for (const n of names) {
      if (selfNames.has(n.toLowerCase())) continue;
      playsByArtist.set(n, (playsByArtist.get(n) || 0) + (counts[tr.id] || 0));
    }
  }

  const phByArtist = new Map();
  for (const tr of tracks) {
    for (const n of splitArtistsList(tr.artist || 'Unknown', splitEnabled)) {
      if (!phByArtist.has(n)) phByArtist.set(n, tr.ph || 1);
    }
  }

  const scored = [];
  for (const [name, gset] of artistGenreMap) {
    const overlap = [...gset].filter((g) => genreSet.has(g)).length;
    if (!overlap) continue;
    const p = playsByArtist.get(name) || 0;
    scored.push({ name, score: overlap * 3 + p, plays: p, ph: phByArtist.get(name) || 1 });
  }
  scored.sort((a, b) => b.score - a.score);
  const maxScore = scored[0]?.score || 1;
  return scored.slice(0, 4).map((s) => ({
    ...s,
    affinity: Math.max(12, Math.min(99, Math.round((s.score / maxScore) * 100)))
  }));
}

let photoTimer = null;
function scheduleArtistPhotoFetch(name) {
  if (!store.get('settings')?.fetchArtistPhotos) return;
  if (photoTimer) return;
  photoTimer = setTimeout(() => {
    photoTimer = null;
    fetchAndCacheArtistPhoto(name).then((url) => {
      if (!url) return;
      document.querySelectorAll(`[data-artist-photo="${CSS.escape(name)}"]:not(.has-photo)`).forEach((el) => {
        el.classList.add('has-photo');
        el.innerHTML = `<img src="${url}" alt="" loading="lazy">`;
      });
    }).catch(() => {});
  }, 300);
}

/* ── interactions ─────────────────────────────────────────── */

export function bindArtistPageEvents(handlers) {
  const wrap = document.querySelector('.view-wrap');
  if (!wrap) return;

  wrap.addEventListener('click', (e) => {
    const tab = e.target.closest('[data-art-disco]');
    if (tab) {
      e.stopPropagation();
      const nextFilter = tab.dataset.artDisco;
      const cur = store.get('settings').artistDiscoFilter || 'all';
      if (cur !== nextFilter) {
        store.updateSettings({ artistDiscoFilter: nextFilter }, { silent: true });
        const tablist = tab.closest('.art-disco-tabs');
        if (tablist) {
          tablist.querySelectorAll('.art-tab').forEach((btn) => {
            const active = btn.dataset.artDisco === nextFilter;
            btn.classList.toggle('active', active);
            btn.setAttribute('aria-selected', String(active));
          });
        }
        const shell = tab.closest('.art-shell');
        const grid = shell?.querySelector('.art-disco-grid');
        const artistName = shell?.dataset.artistName;
        const artist = artistName ? findArtistByName(artistName) : null;
        if (grid && artist) {
          grid.innerHTML = buildDiscoCardsHtml(buildDiscoEntries(artist), nextFilter);
          triggerSectionMorph(grid);
        }
      }
      return;
    }

    const playBtn = e.target.closest('[data-art-play]');
    if (playBtn) {
      e.stopPropagation();
      const artist = findArtistByName(playBtn.dataset.artPlay);
      if (artist?.tracks.length) {
        const top = [...artist.tracks].sort((a, b) => (store.get('playCounts')[b.id] || 0) - (store.get('playCounts')[a.id] || 0));
        store.set('queue', top.map((tr) => tr.id));
        handlers.playTrack(top[0].id, true);
      }
      return;
    }

    const shuffleBtn = e.target.closest('[data-art-shuffle]');
    if (shuffleBtn) {
      e.stopPropagation();
      const artist = findArtistByName(shuffleBtn.dataset.artShuffle);
      if (artist?.tracks.length) {
        const shuffled = [...artist.tracks].sort(() => Math.random() - 0.5).map((tr) => tr.id);
        store.set('queue', shuffled);
        store.set('shuffle', true);
        handlers.playTrack(shuffled[0], true);
      }
      return;
    }

    const queueBtn = e.target.closest('[data-art-queue]');
    if (queueBtn) {
      e.stopPropagation();
      const artist = findArtistByName(queueBtn.dataset.artQueue);
      if (artist?.tracks.length) {
        const top = [...artist.tracks].sort((a, b) => (store.get('playCounts')[b.id] || 0) - (store.get('playCounts')[a.id] || 0)).slice(0, 20);
        const q = [...store.get('queue')];
        for (const tr of top) if (!q.includes(tr.id)) q.push(tr.id);
        store.set('queue', q);
      }
      return;
    }
  });
}
