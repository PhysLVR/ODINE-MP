/**
 * ODINE — Album Page (blueprint: archival / tracklist-dominant album view)
 * ------------------------------------------------------------
 * Breadcrumb · hero (cover + title + actions + spec strip) ·
 * tracklist table (# / title / dur / plays / lyrics / quality) ·
 * right rail: your telemetry · archive & audio specs · discography prev/next.
 */

import { store } from '../../core/store.js';
import { t, num } from '../../i18n/index.js';
import { escapeHtml, formatTime, getInitials } from '../../core/utils.js';
import { icon, renderArt } from '../icons.js';
import { stats } from '../../core/stats.js';
import { router } from '../../core/router.js';
import { findAlbumByKey } from '../../core/derived.js';
import { humanDuration, pct } from './statsPage.js';

const SORTS = [
  { id: 'track', label: () => t('album.sortTrack') },
  { id: 'title', label: () => t('album.sortTitle') },
  { id: 'plays', label: () => t('album.sortPlays') },
  { id: 'duration', label: () => t('album.sortDuration') }
];

function useFa() {
  return store.get('settings').lang === 'fa' && store.get('settings').persianDigits;
}

function humanBytes(bytes) {
  const gb = bytes / 1e9;
  const mb = bytes / 1e6;
  if (gb >= 1) return t('album.fmtGB', { v: num((Math.round(gb * 10) / 10).toString()) });
  return t('album.fmtMB', { v: num(Math.round(mb)) });
}

function relTime(ts) {
  if (!ts) return '';
  const diff = Date.now() - ts;
  const m = Math.floor(diff / 60000);
  if (m < 1) return t('album.justNow');
  if (m < 60) return t('album.minutesAgo', { n: num(m) });
  const h = Math.floor(m / 60);
  if (h < 24) return t('album.hoursAgo', { n: num(h) });
  const d = Math.floor(h / 24);
  if (d < 30) return t('album.daysAgo', { n: num(d) });
  try {
    return new Intl.DateTimeFormat(store.get('settings').lang === 'fa' ? 'fa-IR' : 'en', { year: 'numeric', month: 'short' }).format(new Date(ts));
  } catch { return ''; }
}

function lyricBadge(tr) {
  if (tr.lyricFormat === 'synced' || tr.lyricFormat === 'enhanced') return `<span class="alb-badge synced">${escapeHtml(t('table.synced'))}</span>`;
  if (tr.lyricFormat === 'plain') return `<span class="alb-badge plain">${escapeHtml(t('table.plain'))}</span>`;
  if (tr.isInstrumental) return `<span class="alb-badge inst">${escapeHtml(t('stats.covInst'))}</span>`;
  return `<span class="alb-badge none">—</span>`;
}

function albumKind(tracks) {
  if (tracks.length === 1) return t('album.kindSingle');
  const total = tracks.reduce((a, tr) => a + (tr.duration || 0), 0);
  if (tracks.length <= 6 && total > 0 && total < 1800) return t('album.kindEP');
  return t('album.kindAlbum');
}

function buildTrackRowsHtml(album, sortBy, counts, currentId, useFaD) {
  const sorted = [...album.tracks].sort((a, b) => {
    if (sortBy === 'title') return (a.title || '').localeCompare(b.title || '');
    if (sortBy === 'plays') return (counts[b.id] || 0) - (counts[a.id] || 0);
    if (sortBy === 'duration') return (b.duration || 0) - (a.duration || 0);
    return (a.track || 0) - (b.track || 0);
  });
  return sorted.map((tr, i) => {
    const isCur = tr.id === currentId;
    const p = counts[tr.id] || 0;
    return `
              <div class="alb-row ${isCur ? 'current' : ''}" role="row" data-track-id="${escapeHtml(tr.id)}" title="${escapeHtml(tr.title)}">
                <span class="alb-c-num ${isCur ? 't-eq' : 't-num'}" role="cell">${isCur ? icon('i-eq', 'i-14') : num(tr.track || i + 1)}</span>
                <span class="alb-c-title" role="cell">
                  <span class="alb-t ell ${isCur ? 'now' : ''}">${escapeHtml(tr.title)}</span>
                </span>
                <span class="alb-c-dur t-num" role="cell">${formatTime(tr.duration, useFaD)}</span>
                <span class="alb-c-plays t-num" role="cell">${p ? num(p) : '—'}</span>
                <span class="alb-c-lyr" role="cell">${lyricBadge(tr)}</span>
                <span class="alb-c-fmt" role="cell"><span class="fmt-chip">${escapeHtml((tr.format || '—').toUpperCase())}</span></span>
              </div>`;
  }).join('');
}

function triggerSectionMorph(el) {
  if (!el) return;
  el.classList.remove('is-tab-morphing');
  void el.offsetWidth;
  el.classList.add('is-tab-morphing');
}

export function renderAlbumPage(album, albumsList) {
  const host = document.getElementById('view-album-body');
  if (!host) return;
  if (!album) {
    host.innerHTML = `
      <div class="st-empty">
        <div class="st-empty-visual">${icon('i-disc', 'i-28')}</div>
        <h3>${escapeHtml(t('album.notFound'))}</h3>
        <a class="btn" href="#/albums">${icon('i-chev-left')}<span>${escapeHtml(t('player.back'))}</span></a>
      </div>`;
    return;
  }

  const countEl = document.getElementById('album-count');
  if (countEl) countEl.textContent = album.name;

  const useFaD = useFa();
  const counts = store.get('playCounts') || {};
  const currentId = store.get('currentTrackId');
  const favorites = store.get('favorites');

  /* ── telemetry from real listening sessions ── */
  const agg = stats.trackAggregates(album.tracks.map((tr) => tr.id));
  let plays = 0, sec = 0, completionSum = 0, completionN = 0, skips = 0, sessions = 0, last = 0, first = Infinity;
  for (const [, a] of agg) {
    plays += a.plays; sec += a.sec; skips += a.skips; sessions += a.sessions;
    completionSum += a.completionSum; completionN += a.completionN;
    last = Math.max(last, a.last); first = Math.min(first, a.first);
  }
  const completion = completionN ? completionSum / completionN : 0;
  const skipRate = sessions ? (skips / sessions) * 100 : 0;

  let topTrack = null; let topPlays = 0;
  for (const [id, a] of agg) {
    if (a.plays > topPlays) { topPlays = a.plays; topTrack = album.tracks.find((tr) => tr.id === id); }
  }

  /* ── tracklist sort ── */
  const sortBy = store.get('settings').albumTrackSort || 'track';

  const totalDur = album.tracks.reduce((a, tr) => a + (tr.duration || 0), 0);
  const totalSize = album.tracks.reduce((a, tr) => a + (Number(tr.fileSize) || 0), 0);

  /* ── archive specs ── */
  const fmtSet = new Map();
  const srSet = new Set();
  let syncedN = 0;
  for (const tr of album.tracks) {
    fmtSet.set((tr.format || '—').toUpperCase(), (fmtSet.get((tr.format || '—').toUpperCase()) || 0) + 1);
    if (tr.sampleRate) srSet.add(tr.sampleRate);
    if (tr.lyricFormat === 'synced' || tr.lyricFormat === 'enhanced') syncedN++;
  }
  const formats = [...fmtSet.entries()].map(([f, n]) => (n === album.tracks.length ? f : `${f} ${pct((n / album.tracks.length) * 100)}`)).join(' · ');
  const srLabel = srSet.size === 1
    ? t('album.sampleRate', { v: num((Array.from(srSet)[0] / 1000).toFixed(1)) })
    : '';

  /* ── discography prev / next ── */
  const artistAlbums = albumsList
    .filter((a) => a.artist && album.artist && a.artist.toLowerCase() === album.artist.toLowerCase())
    .sort((a, b) => (Number(a.year) || 9999) - (Number(b.year) || 9999));
  const myIdx = artistAlbums.findIndex((a) => a.key === album.key);
  const prevAl = myIdx > 0 ? artistAlbums[myIdx - 1] : null;
  const nextAl = myIdx >= 0 && myIdx < artistAlbums.length - 1 ? artistAlbums[myIdx + 1] : null;

  const genre = album.tracks.find((tr) => tr.genre)?.genre || '';

  host.innerHTML = `
    <div class="alb-shell" data-enter data-album-key="${escapeHtml(album.key)}">

      <nav class="crumbs" aria-label="${escapeHtml(t('album.breadcrumb'))}">
        <a href="#/albums">${escapeHtml(t('views.albums'))}</a>
        <span class="crumb-sep">/</span>
        <a href="${router.artistHref(album.artist)}">${escapeHtml(album.artist)}</a>
        <span class="crumb-sep">/</span>
        <span class="crumb-cur ell">${escapeHtml(album.name)}</span>
      </nav>

      <header class="alb-hero">
        ${album.cover ? `<div class="alb-hero-bg" style="background-image:url('${escapeHtml(album.cover)}')" aria-hidden="true"></div>` : `<div class="alb-hero-bg alb-hero-bg-ph" aria-hidden="true"></div>`}
        <div class="alb-cover">${renderArt({ ph: album.ph, cover: album.cover })}</div>
        <div class="alb-info">
          <div class="alb-eyebrow">
            <span class="alb-kind t-num">${escapeHtml(albumKind(album.tracks))}</span>
            ${album.year ? `<span class="alb-year-pill t-num">${num(album.year)}</span>` : ''}
            ${genre ? `<span class="alb-genre-pill">${escapeHtml(genre)}</span>` : ''}
          </div>
          <h1 class="alb-title">${escapeHtml(album.name)}</h1>
          <p class="alb-sub">
            <a class="alb-artist-link" href="${router.artistHref(album.artist)}">${escapeHtml(album.artist)}</a>
            <span class="dot">·</span>
            <span class="t-num">${escapeHtml(t('album.spec', {
    n: num(album.tracks.length),
    dur: formatTime(totalDur, useFaD),
    fmt: formats,
    plays: num(plays)
  }))}${srLabel ? ` · ${escapeHtml(srLabel)}` : ''}</span>
          </p>
          <div class="alb-actions">
            <button class="btn btn-primary" type="button" data-alb-play="${escapeHtml(album.key)}">${icon('i-play')}<span>${escapeHtml(t('album.playAlbum'))}</span></button>
            <button class="btn" type="button" data-alb-shuffle="${escapeHtml(album.key)}">${icon('i-shuffle')}<span>${escapeHtml(t('views.shuffleAll'))}</span></button>
            <button class="btn" type="button" data-alb-queue="${escapeHtml(album.key)}">${icon('i-plus')}<span>${escapeHtml(t('album.queueAll'))}</span></button>
          </div>
        </div>
      </header>

      <div class="alb-main">
        <section class="alb-tracks" data-enter>
          <header class="alb-sec-h">
            <h2>${escapeHtml(t('album.tracklist', { n: num(album.tracks.length) }))}</h2>
            ${album.tracks.length > 1 ? `<div class="alb-sort" role="tablist" aria-label="${escapeHtml(t('album.sortLabel'))}">
              ${SORTS.map((s) => `<button class="alb-sort-btn ${s.id === sortBy ? 'active' : ''}" type="button" role="tab" aria-selected="${s.id === sortBy}" data-alb-sort="${s.id}">${escapeHtml(s.label())}</button>`).join('')}
            </div>` : ''}
          </header>
          <div class="alb-table" role="table" aria-label="${escapeHtml(album.name)}">
            <div class="alb-row head" role="row">
              <span class="alb-c-num" role="columnheader">#</span>
              <span class="alb-c-title" role="columnheader">${escapeHtml(t('table.title'))}</span>
              <span class="alb-c-dur" role="columnheader">${escapeHtml(t('table.duration'))}</span>
              <span class="alb-c-plays" role="columnheader">${escapeHtml(t('album.playsCol'))}</span>
              <span class="alb-c-lyr" role="columnheader">${escapeHtml(t('table.lyrics'))}</span>
              <span class="alb-c-fmt" role="columnheader">${escapeHtml(t('album.quality'))}</span>
            </div>
            <div class="alb-table-body" role="rowgroup">
              ${buildTrackRowsHtml(album, sortBy, counts, currentId, useFaD)}
            </div>
          </div>
        </section>

        <aside class="alb-rail">
          <section class="st-card alb-ledger" data-enter>
            <div class="alb-ledger-sec">
              <header class="st-card-h"><h2>${escapeHtml(t('album.yourTelemetry'))}</h2></header>
              <div class="alb-tele-grid">
                <div class="alb-kpi">
                  <span class="st-lbl">${escapeHtml(t('stats.completionRate'))}</span>
                  <span class="st-big t-num">${pct(completion * 100)}</span>
                </div>
                <div class="alb-kpi">
                  <span class="st-lbl">${escapeHtml(t('stats.skipRate'))}</span>
                  <span class="st-big t-num">${pct(skipRate)}</span>
                </div>
                <div class="alb-kpi">
                  <span class="st-lbl">${escapeHtml(t('album.listenedFor'))}</span>
                  <span class="st-big t-num">${escapeHtml(humanDuration(sec))}</span>
                </div>
                <div class="alb-kpi">
                  <span class="st-lbl">${escapeHtml(t('album.topTrack'))}</span>
                  <span class="alb-top-ell ell">${topTrack ? escapeHtml(topTrack.title) : '—'}</span>
                  ${topTrack && topPlays ? `<span class="st-note t-num">${escapeHtml(t('album.playsOf', { n: num(topPlays) }))}</span>` : ''}
                </div>
              </div>
              ${(last || (Number.isFinite(first) && first < Infinity && first > 0)) ? `<p class="alb-meta t-num">
                ${last ? `${escapeHtml(t('album.lastPlayed', { v: relTime(last) }))}` : ''}
                ${(last && Number.isFinite(first) && first < Infinity && first > 0) ? ' · ' : ''}
                ${Number.isFinite(first) && first < Infinity && first > 0 ? `${escapeHtml(t('album.firstPlayed', { v: relTime(first) }))}` : ''}
              </p>` : ''}
            </div>

            <div class="alb-ledger-sec alb-ledger-div">
              <header class="st-card-h"><h2>${escapeHtml(t('album.archiveSpecs'))}</h2></header>
              <dl class="spec-list t-num">
                <div><dt>${escapeHtml(t('album.specFormat'))}</dt><dd>${escapeHtml(formats)}</dd></div>
                ${srLabel ? `<div><dt>${escapeHtml(t('album.specRate'))}</dt><dd>${escapeHtml(srLabel)}</dd></div>` : ''}
                ${totalSize ? `<div><dt>${escapeHtml(t('album.specSize'))}</dt><dd>${escapeHtml(humanBytes(totalSize))}</dd></div>` : ''}
                <div><dt>${escapeHtml(t('album.specDuration'))}</dt><dd>${escapeHtml(formatTime(totalDur, useFaD))}</dd></div>
                <div><dt>${escapeHtml(t('album.specLyrics'))}</dt><dd>${escapeHtml(t('album.specLyricsV', { synced: num(syncedN), total: num(album.tracks.length) }))}</dd></div>
                <div><dt>${escapeHtml(t('album.specFav'))}</dt><dd>${escapeHtml(t('album.specFavV', { n: num(album.tracks.filter((tr) => favorites.has(tr.id)).length) }))}</dd></div>
              </dl>
            </div>
          </section>

          <section class="st-card" data-enter>
            <header class="st-card-h"><h2>${escapeHtml(t('album.discography'))}</h2></header>
            <div class="alb-disco">
              ${prevAl ? `
                <a class="alb-disco-row" href="${router.albumHref(prevAl.key)}">
                  <span class="alb-disco-art">${renderArt({ ph: prevAl.ph, cover: prevAl.cover })}</span>
                  <span class="alb-disco-txt">
                    <span class="alb-disco-dir">${icon('i-prev')} ${escapeHtml(t('album.prevAlbum'))}${prevAl.year ? ` · ${num(prevAl.year)}` : ''}</span>
                    <span class="alb-disco-name ell">${escapeHtml(prevAl.name)}</span>
                  </span>
                </a>` : `<p class="alb-disco-empty">${escapeHtml(t('album.noPrev'))}</p>`}
              ${nextAl ? `
                <a class="alb-disco-row" href="${router.albumHref(nextAl.key)}">
                  <span class="alb-disco-art">${renderArt({ ph: nextAl.ph, cover: nextAl.cover })}</span>
                  <span class="alb-disco-txt">
                    <span class="alb-disco-dir">${escapeHtml(t('album.nextAlbum'))}${nextAl.year ? ` · ${num(nextAl.year)}` : ''} ${icon('i-next')}</span>
                    <span class="alb-disco-name ell">${escapeHtml(nextAl.name)}</span>
                  </span>
                </a>` : `<p class="alb-disco-empty">${escapeHtml(t('album.noNext'))}</p>`}
            </div>
          </section>
        </aside>
      </div>
    </div>
  `;
}


/* ── interactions ─────────────────────────────────────────── */

export function bindAlbumPageEvents(handlers) {
  const wrap = document.querySelector('.view-wrap');
  if (!wrap) return;

  wrap.addEventListener('click', (e) => {
    const sortBtn = e.target.closest('[data-alb-sort]');
    if (sortBtn) {
      e.stopPropagation();
      const nextSort = sortBtn.dataset.albSort;
      const cur = store.get('settings').albumTrackSort || 'track';
      if (cur !== nextSort) {
        store.updateSettings({ albumTrackSort: nextSort }, { silent: true });
        const tablist = sortBtn.closest('.alb-sort');
        if (tablist) {
          tablist.querySelectorAll('.alb-sort-btn').forEach((btn) => {
            const active = btn.dataset.albSort === nextSort;
            btn.classList.toggle('active', active);
            btn.setAttribute('aria-selected', String(active));
          });
        }
        const shell = sortBtn.closest('.alb-shell');
        const body = shell?.querySelector('.alb-table-body');
        const albumKey = shell?.dataset.albumKey;
        const album = albumKey ? findAlbumByKey(albumKey) : null;
        if (body && album) {
          body.innerHTML = buildTrackRowsHtml(
            album,
            nextSort,
            store.get('playCounts') || {},
            store.get('currentTrackId'),
            useFa()
          );
          triggerSectionMorph(body);
        }
      }
      return;
    }

    const playBtn = e.target.closest('[data-alb-play]');
    if (playBtn) {
      e.stopPropagation();
      const album = findAlbumByKey(playBtn.dataset.albPlay);
      if (album?.tracks.length) {
        store.set('queue', album.tracks.map((tr) => tr.id));
        handlers.playTrack(album.tracks[0].id, true);
      }
      return;
    }

    const shuffleBtn = e.target.closest('[data-alb-shuffle]');
    if (shuffleBtn) {
      e.stopPropagation();
      const album = findAlbumByKey(shuffleBtn.dataset.albShuffle);
      if (album?.tracks.length) {
        const shuffled = [...album.tracks].sort(() => Math.random() - 0.5).map((tr) => tr.id);
        store.set('queue', shuffled);
        store.set('shuffle', true);
        handlers.playTrack(shuffled[0], true);
      }
      return;
    }

    const queueBtn = e.target.closest('[data-alb-queue]');
    if (queueBtn) {
      e.stopPropagation();
      const album = findAlbumByKey(queueBtn.dataset.albQueue);
      if (album?.tracks.length) {
        const q = [...store.get('queue')];
        for (const tr of album.tracks) if (!q.includes(tr.id)) q.push(tr.id);
        store.set('queue', q);
      }
      return;
    }
  });
}

