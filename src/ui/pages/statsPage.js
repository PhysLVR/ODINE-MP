/**
 * ODINE — Stats Page (blueprint: "Listening Stats" redesign)
 * ------------------------------------------------------------
 * [1] Time-range segmented control (7D / 30D / 16W / ALL)
 * [2] Flat telemetry strip (hairline-separated, human-readable units)
 * [3] 16-week activity matrix, weekday-aligned, month labels, hover tooltip
 * [4] 24h peak-hours histogram + peak window badge
 * [5] Listening habits: discovery vs replay, skip rate, on-repeat rotation
 * [6] Library & audio health: lyrics coverage, formats, metadata gaps
 * Top artists / tracks / genres with links to real pages.
 */

import { store } from '../../core/store.js';
import { bus } from '../../core/eventBus.js';
import { t, num } from '../../i18n/index.js';
import { escapeHtml, formatTime, getInitials, splitArtistsList } from '../../core/utils.js';
import { icon, renderArt } from '../icons.js';
import { stats } from '../../core/stats.js';
import { router } from '../../core/router.js';
import { getCachedArtistPhoto, fetchAndCacheArtistPhoto } from '../../core/artistPhotos.js';

const RANGE_KEYS = [
  { id: '7d', label: () => t('stats.range7d') },
  { id: '30d', label: () => t('stats.range30d') },
  { id: '16w', label: () => t('stats.range16w') },
  { id: 'all', label: () => t('stats.rangeAll') }
];

const LOSSLESS = /FLAC|WAV|AIFF|ALAC/i;

function useFa() {
  return store.get('settings').lang === 'fa' && store.get('settings').persianDigits;
}

export function humanDuration(sec) {
  const h = Math.floor(sec / 3600);
  const m = Math.round((sec % 3600) / 60);
  if (h > 0) return t('stats.fmtHM', { h: num(h), m: num(m) });
  if (m > 0) return t('stats.fmtM', { m: num(m) });
  return t('stats.fmtS', { s: num(Math.round(sec)) });
}

function pct(x) {
  const fa = store.get('settings').lang === 'fa';
  // Persian percent sign keeps RTL bidi safe: "۱۰۰٪", never "%۱۰۰"
  return `${num(Math.round(x))}${fa ? '٪' : '%'}`;
}

export { pct };

function trendArrow(deltaPct) {
  if (!Number.isFinite(deltaPct) || Math.abs(deltaPct) < 0.5) return '';
  const up = deltaPct > 0;
  return `<span class="st-trend ${up ? 'up' : 'down'}">${up ? '▲' : '▼'} ${pct(Math.abs(deltaPct))}</span>`;
}

/* ── [3] heatmap geometry ─────────────────────────────────── */
function buildHeatmap(cells) {
  const lang = store.get('settings').lang;
  const weekStart = lang === 'fa' ? 6 : 0;   // fa weeks start Saturday
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const todayDow = (today.getDay() - weekStart + 7) % 7;

  // 16 columns × 7 rows, the final column stops at today.
  const dayMs = 86400000;
  const out = [];
  const lastCol = 15;
  for (let col = 0; col <= lastCol; col++) {
    for (let row = 0; row < 7; row++) {
      if (col === lastCol && row > todayDow) { out.push({ empty: true }); continue; }
      const daysFromEnd = (lastCol - col) * 7 + (6 - row);
      const d = new Date(today.getTime() - daysFromEnd * dayMs);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      const cell = cells.find((c) => c.key === key) || { plays: 0, sec: 0, sessions: 0, skips: 0 };
      out.push({ empty: false, date: d, key, ...cell });
    }
  }
  return { out, weekStart };
}

function heatLevel(cell) {
  const s = cell.sessions;   // intensity = real listening events
  return s === 0 ? 0 : s === 1 ? 1 : s <= 3 ? 2 : s <= 6 ? 3 : 4;
}

function monthLabelOf(d) {
  try {
    return new Intl.DateTimeFormat(store.get('settings').lang === 'fa' ? 'fa-IR' : 'en', { month: 'short' }).format(d);
  } catch { return ''; }
}

function weekdayLabels(weekStart) {
  const lang = store.get('settings').lang === 'fa' ? 'fa-IR' : 'en';
  const out = [];
  try {
    for (let i = 0; i < 7; i++) {
      const d = new Date(2024, 0, 7 + ((weekStart + i) % 7));
      out.push(new Intl.DateTimeFormat(lang, { weekday: 'short' }).format(d));
    }
  } catch { return ['', '', '', '', '', '', '']; }
  return out;
}

/* ── page render ──────────────────────────────────────────── */

export function renderStatsPage(tracks) {
  const host = document.getElementById('view-stats-body');
  if (!host) return;
  const countEl = document.getElementById('stats-count');
  if (countEl) countEl.textContent = t('stats.tracksIndexed', { count: num(tracks.length) });
  if (!tracks.length) {
    host.innerHTML = renderEmptyLibrary();
    return;
  }

  const range = store.get('settings').statsRange || '30d';
  const S = stats.computeStats(range, tracks);
  const useFaD = useFa();

  if (!S.hasData && stats.getSessions().length === 0) {
    host.innerHTML = `
      <div class="st-shell">
        ${renderRangeControl(range)}
        <div class="st-empty">
          <div class="st-empty-visual">${icon('i-chart', 'i-28')}</div>
          <h3>${escapeHtml(t('stats.emptyTitle'))}</h3>
          <p>${escapeHtml(t('stats.emptyDesc'))}</p>
        </div>
      </div>
    `;
    return;
  }

  /* [2] flat telemetry strip */
  const rangeDays = spanDays(range);
  const sessionsPerDay = rangeDays ? S.sessions / rangeDays : 0;

  /* [3] heatmap */
  const hm = buildHeatmap(S.cells);
  const wd = weekdayLabels(hm.weekStart);
  const monthLabels = hm.out
    .filter((_, i) => i % 7 === 6)                      // last day of each column
    .map((cell) => (cell.empty || !cell.date ? '' : monthLabelOf(cell.date)));
  const monthRow = monthLabels.map((m, i) => (i > 0 && m === monthLabels[i - 1] ? '' : m));
  if (monthRow[0]) monthRow[0] = '';

  /* [4] peak hours */
  const maxHour = Math.max(1, ...S.hourBuckets);
  const hh = (h) => num(String(h).padStart(2, '0'));
  const peakEnd = S.peakStart + 3;
  const peakName = t(S.peakIsNight ? 'stats.peakNight' : 'stats.peakDay');

  /* [5] habits */
  const comfortPct = Math.max(0, 100 - S.discoveryPct);

  /* [6] library health */
  let synced = 0, plain = 0, inst = 0, missing = 0;
  for (const tr of tracks) {
    if (tr.lyricFormat === 'synced' || tr.lyricFormat === 'enhanced') synced++;
    else if (tr.lyricFormat === 'plain') plain++;
    else if (tr.isInstrumental) inst++;
    else missing++;
  }
  const covTotal = Math.max(1, tracks.length);
  const covPct = ((synced + plain + inst) / covTotal) * 100;

  let lossless = 0;
  const fmtMap = new Map();
  for (const tr of tracks) {
    if (LOSSLESS.test(tr.format || '')) lossless++;
    const f = (tr.format || 'Unknown').toUpperCase();
    fmtMap.set(f, (fmtMap.get(f) || 0) + 1);
  }
  const losslessPct = (lossless / covTotal) * 100;
  const topFormats = [...fmtMap.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4);

  const noCover = tracks.filter((tr) => !tr.cover).length;
  const noAlbum = tracks.filter((tr) => !tr.album).length;
  const noGenre = tracks.filter((tr) => !tr.genre).length;
  const dupes = countDuplicates(tracks);

  /* top lists scoped to range */
  const cur = rangeSessions(range);
  const artistRows = topArtists(cur, tracks);
  const trackRows = topTracks(cur, tracks, 8);
  const maxArtist = artistRows[0]?.plays || 1;
  const maxTrack = trackRows[0]?.plays || 1;

  /* genres */
  const genreMap = new Map();
  for (const tr of tracks) {
    const g = (tr.genre || '').trim() || t('stats.unknownGenre');
    genreMap.set(g, (genreMap.get(g) || 0) + 1);
  }
  const topGenres = [...genreMap.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6);
  const maxGenre = topGenres[0]?.[1] || 1;

  host.innerHTML = `
    <div class="st-shell">

      <div class="st-head">
        ${renderRangeControl(range)}
        <p class="st-sub">${escapeHtml(t('stats.subline', { tracks: num(tracks.length) }))}</p>
      </div>

      <!-- [2] flat telemetry strip -->
      <section class="st-strip" data-enter aria-label="${escapeHtml(t('stats.telemetry'))}">
        <div class="st-metric">
          <span class="st-metric-lbl">${escapeHtml(t('stats.listeningTime'))}</span>
          <span class="st-metric-val t-num">${escapeHtml(humanDuration(S.listeningSec))}</span>
          ${trendArrow(S.trendSecPct) || `<span class="st-metric-note">${escapeHtml(t('stats.vsPrev'))}</span>`}
        </div>
        <div class="st-metric">
          <span class="st-metric-lbl">${escapeHtml(t('stats.playsScrobbles'))}</span>
          <span class="st-metric-val t-num">${num(S.plays)}</span>
          <span class="st-metric-note">${escapeHtml(t('stats.uniqueTracks', { count: num(S.uniqueTracks) }))}</span>
        </div>
        <div class="st-metric">
          <span class="st-metric-lbl">${escapeHtml(t('stats.completionRate'))}</span>
          <span class="st-metric-val t-num">${pct(S.completionRate * 100)}</span>
          <span class="st-metric-note">${escapeHtml(t('stats.avgActuallyHeard'))}</span>
        </div>
        <div class="st-metric">
          <span class="st-metric-lbl">${escapeHtml(t('stats.avgSession'))}</span>
          <span class="st-metric-val t-num">${escapeHtml(formatTime(Math.round(S.avgSessionSec), useFaD))}</span>
          <span class="st-metric-note">${sessionsPerDay ? escapeHtml(t('stats.sessionsPerDay', { n: num((Math.round(sessionsPerDay * 10) / 10).toString()) })) : ''}</span>
        </div>
        <div class="st-metric">
          <span class="st-metric-lbl">${escapeHtml(t('stats.dailyStreak'))}</span>
          <span class="st-metric-val t-num">${num(S.streakDays)}<i class="st-unit">${escapeHtml(t('stats.dayUnit'))}</i></span>
          <span class="st-metric-note">${escapeHtml(t('stats.bestStreak', { n: num(S.bestStreak) }))}</span>
        </div>
      </section>

      <div class="st-grid st-grid-main">
        <!-- [3] activity matrix -->
        <section class="st-card st-activity" data-enter>
          <header class="st-card-h">
            <h2>${escapeHtml(t('stats.heatmap'))}</h2>
            <span class="st-hint">${escapeHtml(t('stats.heatmapHint'))}</span>
          </header>
          <div class="hm-wrap" dir="ltr" style="--hm-cols:${Math.max(1, monthRow.length)}">
            <div class="hm-months">${monthRow.map((m) => `<span class="hm-month">${escapeHtml(m)}</span>`).join('')}</div>
            <div class="hm-body">
              <div class="hm-rows">${[0, 1, 2, 3, 4, 5, 6].map((r) => `<span class="hm-row-lbl">${(r === 1 || r === 3 || r === 5) ? escapeHtml(wd[r] || '') : ''}</span>`).join('')}</div>
              <div class="hm-grid" role="img" aria-label="${escapeHtml(t('stats.heatmap'))}">
                ${hm.out.map((cell, i) => {
    if (cell.empty) return '<span class="hm-cell empty"></span>';
    const lvl = heatLevel(cell);
    const tip = `${cell.key} · ${t('stats.tipPlays', { n: num(cell.plays) })} · ${humanDuration(cell.sec)}${cell.skips ? ` · ${t('stats.tipSkips', { n: num(cell.skips) })}` : ''}`;
    return `<span class="hm-cell hm-lvl-${lvl}" data-tip="${escapeHtml(tip)}" style="--hm-i:${i}"></span>`;
  }).join('')}
              </div>
            </div>
          </div>
          <div class="hm-legend">
            <span class="hm-legend-lbl">${escapeHtml(t('stats.less'))}</span>
            <span class="hm-cell hm-lvl-0"></span><span class="hm-cell hm-lvl-1"></span><span class="hm-cell hm-lvl-2"></span><span class="hm-cell hm-lvl-3"></span><span class="hm-cell hm-lvl-4"></span>
            <span class="hm-legend-lbl">${escapeHtml(t('stats.more'))}</span>
          </div>
        </section>

        <!-- [4] peak hours -->
        <section class="st-card st-hours" data-enter>
          <header class="st-card-h">
            <h2>${escapeHtml(t('stats.peakHours'))}</h2>
            <span class="st-badge">${icon('i-moon', 'i-14')}<span>${escapeHtml(t('stats.peakWindow', { from: hh(S.peakStart), to: hh(peakEnd), name: peakName }))}</span></span>
          </header>
          <div class="ph-chart" dir="ltr" role="img" aria-label="${escapeHtml(t('stats.peakHours'))}">
            ${S.hourBuckets.map((val, hr) => {
    const h = Math.max(3, Math.round((val / maxHour) * 100));
    const cls = hr >= S.peakStart && hr < peakEnd ? 'peak' : '';
    return `<div class="ph-col" data-tip="${escapeHtml(`${hh(hr)}:00 · ${num(val)}`)}"><span class="ph-bar ${cls}" style="--ph-h:${h}%"></span></div>`;
  }).join('')}
          </div>
          <div class="ph-axis" dir="ltr">
            <span>00</span><span>06</span><span>12</span><span>18</span><span>23</span>
          </div>
        </section>
      </div>

      <div class="st-grid st-grid-main">
        <!-- [5] listening habits -->
        <section class="st-card st-habits" data-enter>
          <header class="st-card-h"><h2>${escapeHtml(t('stats.habits'))}</h2></header>

          <div class="st-block">
            <span class="st-lbl">${escapeHtml(t('stats.discoveryVsComfort'))}</span>
            <div class="dc-bar" role="img" aria-label="${escapeHtml(t('stats.discoveryVsComfort'))}">
              <span class="dc-seg disc" style="--seg:${Math.max(4, S.discoveryPct).toFixed(1)}%"></span>
              <span class="dc-seg comf" style="--seg:${Math.max(0, comfortPct).toFixed(1)}%"></span>
            </div>
            <div class="dc-legend">
              <span><i class="dc-dot disc"></i>${escapeHtml(t('stats.discovery'))} <b class="t-num">${pct(S.discoveryPct)}</b></span>
              <span><i class="dc-dot comf"></i>${escapeHtml(t('stats.comfort'))} <b class="t-num">${pct(comfortPct)}</b></span>
            </div>
          </div>

          <div class="st-split">
            <div class="st-block st-skip-block">
              <div class="st-skip-head">
                <span class="st-lbl">${escapeHtml(t('stats.skipRate'))}</span>
                <span class="st-big t-num">${pct(S.skipRate)}</span>
              </div>
              <span class="st-note">${escapeHtml(t('stats.skipRateNote'))}</span>
              ${S.topSkipped.length ? `<div class="st-skip-chips">${S.topSkipped.slice(0, 6).map(({ track, n }) => `<span class="st-chip" data-tip="${escapeHtml(t('stats.skipCount', { n: num(n) }))}">${escapeHtml(track.title)}</span>`).join('')}</div>` : ''}
            </div>
            <div class="st-block st-block-grow">
              <span class="st-lbl">${escapeHtml(t('stats.onRepeat'))}</span>
              <div class="rot-list">
                ${S.topRotation.slice(0, 5).map(({ track, n }, i) => {
    const share = Math.max(6, Math.round((n / (S.topRotation[0]?.n || 1)) * 100));
    return `
                  <button class="rot-row" type="button" data-track-id="${escapeHtml(track.id)}">
                    <span class="rot-idx t-num">${num(i + 1)}</span>
                    <span class="rot-name ell">${escapeHtml(track.title)}</span>
                    <span class="rot-bar"><span class="rot-fill" style="--rot-w:${share}%"></span></span>
                    <span class="rot-n t-num">${num(n)}</span>
                  </button>`;
  }).join('') || `<span class="st-note">${escapeHtml(t('stats.noRepeat'))}</span>`}
              </div>
            </div>
          </div>
        </section>

        <!-- [6] library & audio health — concise, polished overview -->
        <section class="st-card st-health" data-enter>
          <header class="st-card-h"><h2>${escapeHtml(t('stats.libraryHealth'))}</h2></header>

          <div class="st-block">
            <div class="st-block-h"><span class="st-lbl">${escapeHtml(t('stats.lyricsCoverage'))}</span><b class="t-num">${pct(covPct)}</b></div>
            <div class="cov-bar" role="img" aria-label="${escapeHtml(t('stats.lyricsCoverage'))}">
              <span class="cov-seg synced" style="--seg:${((synced / covTotal) * 100).toFixed(1)}%"></span>
              <span class="cov-seg plain" style="--seg:${((plain / covTotal) * 100).toFixed(1)}%"></span>
              <span class="cov-seg inst" style="--seg:${((inst / covTotal) * 100).toFixed(1)}%"></span>
              <span class="cov-seg none" style="--seg:${((missing / covTotal) * 100).toFixed(1)}%"></span>
            </div>
            <div class="cov-legend">
              <span><i class="cov-dot synced"></i>${escapeHtml(t('stats.covSynced'))} <b class="t-num">${pct((synced / covTotal) * 100)}</b></span>
              <span><i class="cov-dot plain"></i>${escapeHtml(t('stats.covPlain'))} <b class="t-num">${pct((plain / covTotal) * 100)}</b></span>
              <span><i class="cov-dot inst"></i>${escapeHtml(t('stats.covInst'))} <b class="t-num">${pct((inst / covTotal) * 100)}</b></span>
              <span><i class="cov-dot none"></i>${escapeHtml(t('stats.covMissing'))} <b class="t-num">${pct((missing / covTotal) * 100)}</b></span>
            </div>
          </div>

          <div class="st-health-div">
            <div class="st-block">
              <div class="st-block-h"><span class="st-lbl">${escapeHtml(t('stats.audioFormats'))}</span><b class="t-num">${escapeHtml(pct(losslessPct))}</b></div>
              <div class="fmt-bar">
                <span class="fmt-seg lossless" style="--seg:${Math.max(4, losslessPct).toFixed(1)}%"></span>
                <span class="fmt-seg lossy" style="--seg:${Math.max(0, 100 - losslessPct).toFixed(1)}%"></span>
              </div>
              <span class="st-note t-num">${escapeHtml(t('stats.losslessShare', { p: pct(losslessPct) }))}${topFormats[0] ? ` · ${escapeHtml(topFormats[0][0])}` : ''}</span>
            </div>
          </div>
        </section>
      </div>

      <div class="st-grid st-grid-3">
        <section class="st-card st-top-artists-card" data-enter>
          <header class="st-card-h"><h2>${escapeHtml(t('stats.topArtists'))}</h2></header>
          <div class="st-artist-list">
            ${artistRows.slice(0, 6).map(({ name, plays, ph }, i) => {
    const share = Math.max(8, Math.round((plays / maxArtist) * 100));
    const photo = getCachedArtistPhoto(name);
    return `
      <a class="st-artist-row" href="${router.artistHref(name)}">
        <span class="st-art-rank t-num">${num(i + 1)}</span>
        <span class="st-av av-${ph}${photo ? ' has-photo' : ''}" data-artist-photo="${escapeHtml(name)}">${photo ? `<img src="${photo}" alt="" loading="lazy">` : escapeHtml(getInitials(name))}</span>
        <span class="st-art-body">
          <span class="st-art-name ell">${escapeHtml(name)}</span>
          <span class="st-art-bar"><span class="st-bar-fill" style="--bar-w:${share}%"></span></span>
        </span>
        <span class="st-art-plays t-num">${num(plays)}</span>
      </a>`;
  }).join('') || `<span class="st-note">${escapeHtml(t('stats.noDataRange'))}</span>`}
          </div>
        </section>

        <section class="st-card" data-enter>
          <header class="st-card-h"><h2>${escapeHtml(t('stats.topTracks'))}</h2></header>
          <div class="st-bar-list">
            ${trackRows.map(({ track, plays }, i) => {
    const share = Math.max(8, Math.round((plays / maxTrack) * 100));
    return `
      <button class="st-bar-row as-btn" type="button" data-track-id="${escapeHtml(track.id)}" title="${escapeHtml(track.title)}">
        <span class="st-idx t-num">${num(String(i + 1).padStart(2, '0'))}</span>
        <span class="st-bar-name ell">${escapeHtml(track.title)}</span>
        <span class="st-bar-track"><span class="st-bar-fill" style="--bar-w:${share}%"></span></span>
        <span class="st-bar-num t-num">${num(plays)}</span>
      </button>`;
  }).join('') || `<span class="st-note">${escapeHtml(t('stats.noDataRange'))}</span>`}
          </div>
        </section>

        <section class="st-card" data-enter>
          <header class="st-card-h"><h2>${escapeHtml(t('stats.genres'))}</h2></header>
          <div class="st-bar-list">
            ${topGenres.map(([g, n]) => `
              <div class="st-bar-row plain">
                <span class="st-bar-name ell">${escapeHtml(g)}</span>
                <span class="st-bar-track"><span class="st-bar-fill" style="--bar-w:${Math.max(8, Math.round((n / maxGenre) * 100))}%"></span></span>
                <span class="st-bar-num t-num">${num(n)}</span>
              </div>`).join('')}
          </div>
        </section>
      </div>

      <p class="st-foot">${escapeHtml(t('stats.countingNote'))}</p>
    </div>
  `;

  scheduleArtistPhotos(artistRows.slice(0, 6).map((a) => a.name));
}

/* ── helpers ──────────────────────────────────────────────── */

function spanDays(range) {
  return { '7d': 7, '30d': 30, '16w': 112, all: 0 }[range] || 0;
}

function rangeSessions(range) {
  const spans = { '7d': 7, '30d': 30, '16w': 112 };
  const d = spans[range];
  if (!d) return stats.getSessions();
  const from = Date.now() - d * 86400000;
  return stats.getSessions().filter((s) => s.t1 >= from);
}

function topArtists(sessions, tracks) {
  const splitEnabled = store.get('settings')?.splitArtists !== false;
  const byId = new Map(tracks.map((tr) => [tr.id, tr]));
  const phByName = new Map();
  for (const tr of tracks) {
    for (const name of splitArtistsList(tr.artist || 'Unknown', splitEnabled)) {
      if (!phByName.has(name)) phByName.set(name, tr.ph || 1);
    }
  }
  const playsByArtist = new Map();
  for (const s of sessions) {
    if (!s.counted) continue;
    const tr = byId.get(s.trackId);
    if (!tr) continue;
    for (const name of splitArtistsList(tr.artist || 'Unknown', splitEnabled)) {
      playsByArtist.set(name, (playsByArtist.get(name) || 0) + 1);
    }
  }
  if (!playsByArtist.size) return [];
  return [...playsByArtist.entries()]
    .map(([name, plays]) => ({ name, plays, ph: phByName.get(name) || 1 }))
    .sort((a, b) => b.plays - a.plays);
}

function topTracks(sessions, tracks, limit) {
  const byId = new Map(tracks.map((tr) => [tr.id, tr]));
  const m = new Map();
  for (const s of sessions) {
    if (!s.counted) continue;
    m.set(s.trackId, (m.get(s.trackId) || 0) + 1);
  }
  return [...m.entries()]
    .filter(([id]) => byId.has(id))
    .map(([id, plays]) => ({ track: byId.get(id), plays }))
    .sort((a, b) => b.plays - a.plays)
    .slice(0, limit);
}

function countDuplicates(tracks) {
  const seen = new Map();
  let dupes = 0;
  for (const tr of tracks) {
    const key = `${(tr.title || '').toLowerCase()}|${(tr.artist || '').toLowerCase()}|${Math.round((tr.duration || 0) / 3)}`;
    if (seen.has(key)) dupes++;
    else seen.set(key, true);
  }
  return dupes;
}

function renderRangeControl(range) {
  return `
    <div class="st-range" role="tablist" aria-label="${escapeHtml(t('stats.rangeLabel'))}">
      ${RANGE_KEYS.map((r) => `
        <button class="st-range-btn ${r.id === range ? 'active' : ''}" type="button" role="tab" aria-selected="${r.id === range}" data-stats-range="${r.id}">${escapeHtml(r.label())}</button>
      `).join('')}
    </div>`;
}

function renderEmptyLibrary() {
  return `
    <div class="st-empty">
      <div class="st-empty-visual">${icon('i-chart', 'i-28')}</div>
      <h3>${escapeHtml(t('stats.needLibrary'))}</h3>
      <p>${escapeHtml(t('stats.needLibraryDesc'))}</p>
    </div>`;
}

let photoQueue = [];
let photoTimer = null;
function scheduleArtistPhotos(names) {
  if (!store.get('settings')?.fetchArtistPhotos) return;
  photoQueue.push(...names);
  if (photoTimer) return;
  photoTimer = setInterval(() => {
    const name = photoQueue.shift();
    if (!name) {
      clearInterval(photoTimer);
      photoTimer = null;
      return;
    }
    fetchAndCacheArtistPhoto(name).then((url) => {
      if (!url) return;
      document.querySelectorAll(`[data-artist-photo="${CSS.escape(name)}"]:not(.has-photo)`).forEach((el) => {
        el.classList.add('has-photo');
        el.innerHTML = `<img src="${url}" alt="" loading="lazy">`;
      });
    }).catch(() => {});
  }, 260);
}

/* ── interactions (delegated, bound once) ─────────────────── */

export function bindStatsPageEvents(handlers) {
  const wrap = document.querySelector('.view-wrap');
  if (!wrap) return;

  wrap.addEventListener('click', (e) => {
    const rangeBtn = e.target.closest('[data-stats-range]');
    if (rangeBtn) {
      e.stopPropagation();
      const cur = store.get('settings').statsRange;
      if (cur !== rangeBtn.dataset.statsRange) {
        store.updateSettings({ statsRange: rangeBtn.dataset.statsRange });
        // Scoped morph: animate only inner stats content, never the header/tab switcher
        requestAnimationFrame(() => {
          document.querySelectorAll('.st-strip, .st-grid').forEach((el) => {
            el.classList.remove('is-tab-morphing');
            void el.offsetWidth;
            el.classList.add('is-tab-morphing');
          });
        });
      }
      return;
    }

    const rotRow = e.target.closest('.rot-row[data-track-id]');
    if (rotRow) {
      e.stopPropagation();
      handlers.playTrack(rotRow.dataset.trackId, true);
    }
  });
}

export function initStatsPage() {
  bus.on('state:playHistory', () => {
    if (store.get('view') === 'stats') {
      renderStatsPage(store.get('tracks'));
    }
  });
}
