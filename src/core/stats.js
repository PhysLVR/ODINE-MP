/**
 * ODINE — Listening Stats Engine (v2)
 * ------------------------------------------------------------
 * Replaces the naive "click = full listen" counting with real
 * session-based telemetry:
 *
 * · A session = one continuous playback of a track.
 * · "Listened seconds" are measured from ACTUAL decoded audio time
 *   (audio.currentTime deltas), so pauses, seeks and tab-switches
 *   never inflate listening time.
 * · A play (scrobble) is counted only when the session passes the
 *   configured threshold:
 *       standard → listened ≥ 50% of duration OR ≥ 240s (Last.fm rule)
 *       lenient  → listened ≥ 30s
 *       strict   → listened ≥ 90% of duration
 * · Sessions persist with completion ratio, counted & skip flags;
 *   day-level rollups keep long-term heatmaps lossless forever.
 */

import { store } from './store.js';
import { bus } from './eventBus.js';
import { db } from '../storage/db.js';

const MAX_SESSIONS = 4000;
const MIN_SESSION_SEC = 5;      // sessions shorter than this are pure noise
const SKIP_SEC = 30;            // <30s listened  → skip
const TICK_MAX_DELTA = 1.75;    // audio-time jumps larger than this are seeks, not listening

let sessions = [];
let rollup = {};                // 'YYYY-MM-DD' → { s: sessions, p: plays, k: skips, sec: listened }
let dirty = false;
let saveTimer = null;

// ── active session tracker ───────────────────────────────────
const live = {
  id: null, trackId: null, dur: 0, t0: 0,
  listened: 0, lastCur: 0, counted: false
};

function dayKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function mode() {
  return store.get('settings')?.playCountMode || 'standard';
}

function meetsThreshold(listened, dur) {
  switch (mode()) {
    case 'lenient': return listened >= 30;
    case 'strict': return dur > 0 ? listened >= dur * 0.9 : listened >= 240;
    case 'standard':
    default:
      // Last.fm rule: ≥ 50% of the track OR ≥ 4 minutes on long tracks.
      return dur > 0 ? (listened >= dur * 0.5 || listened >= 240) : listened >= 240;
  }
}

function bumpRollup(dayK, field, val = 1) {
  if (!rollup[dayK]) rollup[dayK] = { s: 0, p: 0, k: 0, sec: 0 };
  rollup[dayK][field] += val;
}

function persist() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    if (!dirty) return;
    dirty = false;
    db.setMeta('playSessions', sessions).catch(() => {});
    db.setMeta('dailyRollup', rollup).catch(() => {});
  }, 900);
}

/** Increment playCounts & notify listeners (instant UI patch). */
function countPlay(trackId) {
  if (!trackId) return;
  const counts = { ...(store.get('playCounts') || {}) };
  counts[trackId] = (counts[trackId] || 0) + 1;
  store.set('playCounts', counts);
  db.setMeta('playCounts', counts).catch(() => {});
}

export const stats = {

  /** Load persisted sessions/rollups; migrate the legacy playHistory once. */
  async init() {
    const [savedSessions, savedRollup, legacyHist] = await Promise.all([
      db.getMeta('playSessions', []),
      db.getMeta('dailyRollup', {}),
      db.getMeta('playHistory', [])
    ]);

    sessions = Array.isArray(savedSessions) ? savedSessions : [];
    rollup = savedRollup || {};

    // One-time migration of the old capped history into session objects.
    if (sessions.length === 0 && Array.isArray(legacyHist) && legacyHist.length) {
      sessions = legacyHist.map((h, i) => {
        const listened = Math.max(0, Number(h.duration) || 0);
        const t1 = Number(h.ts) || Date.now();
        return {
          id: `mig${i}`,
          trackId: h.trackId,
          t0: t1 - listened * 1000,
          t1,
          dur: 0,               // unknown duration in legacy data
          listened,
          counted: true,        // legacy entries were pre-counted
          skip: false,
          legacy: true
        };
      }).filter((s) => s.listened > 0);
      for (const s of sessions) {
        bumpRollup(dayKey(s.t1), 's');
        bumpRollup(dayKey(s.t1), 'p');
        bumpRollup(dayKey(s.t1), 'sec', s.listened);
      }
      dirty = true;
    }

    this.refreshDerived();
    store.set('playHistory', sessions);
    persist();
  },

  /** Recompute the derived maps other consumers (treemap, mixes) rely on. */
  refreshDerived() {
    const completed = {};
    const listens = {};
    for (const s of sessions) {
      if (!s.trackId || s.legacy) continue;
      if (!listens[s.trackId]) listens[s.trackId] = [];
      listens[s.trackId].push(s.dur > 0 ? Math.min(1, s.listened / s.dur) : (s.counted ? 1 : 0));
      if (s.dur > 0 && s.listened >= s.dur * 0.8) completed[s.trackId] = (completed[s.trackId] || 0) + 1;
    }
    store.set('completedCounts', completed);
    store.set('listensByTrack', listens);
  },

  // ── session lifecycle ──────────────────────────────────────

  /** Called when a track starts loading for playback. */
  beginSession(trackId, durSec = 0) {
    if (live.id && live.trackId === trackId) return;   // resume, keep session
    this.finishSession('switch');
    live.id = `s${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;
    live.trackId = trackId;
    live.dur = Number(durSec) || 0;
    live.t0 = Date.now();
    live.listened = 0;
    live.lastCur = 0;
    live.counted = false;
  },

  /** Accumulate real listening time from audio.currentTime progression. */
  tickAudioTime(curSec) {
    if (!live.id) return;
    const cur = Number(curSec) || 0;
    const delta = cur - live.lastCur;
    if (delta > 0 && delta <= TICK_MAX_DELTA) {
      live.listened += delta;
      // Standard/lenient modes count mid-play once the rule passes.
      if (!live.counted && meetsThreshold(live.listened, live.dur)) {
        live.counted = true;
        countPlay(live.trackId);
      }
    }
    live.lastCur = cur;
  },

  /** Track duration is only authoritative once audio metadata is loaded. */
  updateDuration(durSec) {
    if (live.id && Number(durSec) > 0) live.dur = Number(durSec);
  },

  /**
   * Finalize the live session.
   * @param {'ended'|'skip'|'switch'|'unload'} reason
   */
  finishSession(reason = 'switch') {
    if (!live.id) return;
    const s = {
      id: live.id,
      trackId: live.trackId,
      t0: live.t0,
      t1: Date.now(),
      dur: live.dur,
      listened: Math.round(live.listened * 10) / 10,
      counted: live.counted,
      skip: reason !== 'ended' && live.listened < SKIP_SEC && !live.counted
    };

    live.id = null;
    live.trackId = null;

    if (!s.trackId || s.listened < MIN_SESSION_SEC) return;   // noise — drop it

    // Strict / ended-time evaluation: only count if the live tick hasn't already.
    let newlyCounted = false;
    if (!s.counted && reason === 'ended' && meetsThreshold(s.listened, s.dur)) {
      s.counted = true;
      newlyCounted = true;
    }
    if (newlyCounted) countPlay(s.trackId);

    sessions.push(s);
    if (sessions.length > MAX_SESSIONS) sessions = sessions.slice(-MAX_SESSIONS);

    const k = dayKey(s.t1);
    bumpRollup(k, 's');
    bumpRollup(k, 'sec', s.listened);
    if (s.counted) bumpRollup(k, 'p');
    if (s.skip) bumpRollup(k, 'k');

    this.refreshDerived();
    store.set('playHistory', sessions);
    dirty = true;
    persist();
  },

  // ── queries ────────────────────────────────────────────────

  getSessions() {
    return sessions;
  },

  getRollup() {
    return rollup;
  },

  /** Sessions whose END time falls inside [from, to]. */
  sessionsInRange(from, to = Date.now()) {
    return sessions.filter((s) => s.t1 >= from && s.t1 < to);
  },

  /** All listening events for a set of track ids (artist/album pages). */
  sessionsForTracks(trackIds, { from = 0 } = {}) {
    const ids = trackIds instanceof Set ? trackIds : new Set(trackIds);
    return sessions.filter((s) => ids.has(s.trackId) && s.t1 >= from);
  },

  /** Per-track aggregate used by album & artist pages. */
  trackAggregates(trackIds) {
    const ids = trackIds instanceof Set ? trackIds : new Set(trackIds);
    const out = new Map();
    for (const s of sessions) {
      if (!ids.has(s.trackId)) continue;
      let a = out.get(s.trackId);
      if (!a) { a = { plays: 0, sec: 0, sessions: 0, skips: 0, completionSum: 0, completionN: 0, last: 0, first: Infinity }; out.set(s.trackId, a); }
      a.sessions++;
      a.sec += s.listened;
      if (s.counted) a.plays++;
      if (s.skip) a.skips++;
      if (s.dur > 0) { a.completionSum += Math.min(1, s.listened / s.dur); a.completionN++; }
      if (s.t1 > a.last) a.last = s.t1;
      if (s.t1 < a.first) a.first = s.t1;
    }
    return out;
  },

  /**
   * Full statistics snapshot for a time range (stats page).
   * @param {'7d'|'30d'|'16w'|'all'} range
   */
  computeStats(range, tracks) {
    const dayMs = 86400000;
    const now = Date.now();
    const spans = {
      '7d': 7 * dayMs,
      '30d': 30 * dayMs,
      '16w': 112 * dayMs,
      'all': Infinity
    };
    const span = spans[range] ?? Infinity;
    const from = span === Infinity ? 0 : now - span;
    const prevFrom = span === Infinity ? 0 : from - span;
    const prevTo = span === Infinity ? 0 : from;

    const cur = sessions.filter((s) => s.t1 >= from);
    const prev = span === Infinity ? [] : sessions.filter((s) => s.t1 >= prevFrom && s.t1 < prevTo);

    // ── flat telemetry ──
    const listeningSec = cur.reduce((a, s) => a + s.listened, 0);
    const plays = cur.filter((s) => s.counted).length;
    const uniqueTracks = new Set(cur.filter((s) => s.counted).map((s) => s.trackId)).size;
    const skipSessions = cur.filter((s) => s.skip).length;
    const allSessions = cur.filter((s) => s.listened >= MIN_SESSION_SEC).length || 1;

    const completionBase = cur.filter((s) => s.dur > 0 && s.t1 >= from);
    const completionRate = completionBase.length
      ? completionBase.reduce((a, s) => a + Math.min(1, s.listened / s.dur), 0) / completionBase.length
      : 0;
    const avgSession = allSessions ? listeningSec / allSessions : 0;

    // trend vs previous window
    const prevSec = prev.reduce((a, s) => a + s.listened, 0);
    const prevPlays = prev.filter((s) => s.counted).length;
    const delta = (a, b) => (b > 0 ? ((a - b) / b) * 100 : (a > 0 ? 100 : 0));

    // ── daily streak (rollup-backed, never loses history) ──
    // Streak ends "today": an activity-free today doesn't break a streak
    // that was alive yesterday. Best streak scans the whole rollup.
    const today0 = new Date(); today0.setHours(0, 0, 0, 0);
    const todayK = dayKey(today0.getTime());
    let streak = 0;
    {
      let i = (rollup[todayK]?.s || 0) > 0 ? 0 : 1;
      for (; i < 3650; i++) {
        const k = dayKey(today0.getTime() - i * dayMs);
        if ((rollup[k]?.s || 0) > 0) streak++; else break;
      }
    }
    let best = streak;
    {
      const keys = Object.keys(rollup).filter((k) => (rollup[k]?.s || 0) > 0).sort();
      let run = 0; let prevT = null;
      for (const k of keys) {
        const t = new Date(`${k}T00:00:00`).getTime();
        run = (prevT !== null && (t - prevT) === dayMs) ? run + 1 : 1;
        prevT = t;
        best = Math.max(best, run);
      }
    }

    // ── heatmap (16 weeks) — lossless: rollup always, sessions already folded in ──
    const cells = [];
    for (let i = 111; i >= 0; i--) {
      const d = new Date(today0.getTime() - i * dayMs);
      const k = dayKey(d.getTime());
      const r = rollup[k] || {};
      cells.push({
        key: k,
        date: d,
        plays: r.p || 0,
        sec: Math.round(r.sec || 0),
        sessions: r.s || 0,
        skips: r.k || 0
      });
    }

    // ── peak hours (24 buckets) ──
    const hourBuckets = new Array(24).fill(0);
    for (const s of cur) hourBuckets[new Date(s.t1).getHours()]++;
    let peakStart = 0;
    let peakSum = -1;
    for (let h = 0; h <= 21; h++) {
      const sum = hourBuckets[h] + hourBuckets[h + 1] + hourBuckets[h + 2];
      if (sum > peakSum) { peakSum = sum; peakStart = h; }
    }

    // ── habits ──
    const discoveryPct = plays > 0 ? Math.min(100, (uniqueTracks / plays) * 100) : 0;
    const skipRate = allSessions > 1 ? (skipSessions / allSessions) * 100 : 0;

    // top skipped tracks
    const skipMap = new Map();
    for (const s of cur) {
      if (s.skip) skipMap.set(s.trackId, (skipMap.get(s.trackId) || 0) + 1);
    }
    const topSkipped = [...skipMap.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3)
      .map(([id, n]) => ({ track: tracks.find((t) => t.id === id), n }))
      .filter((x) => x.track);

    // on-repeat rotation
    const rotMap = new Map();
    for (const s of cur) {
      if (s.counted) rotMap.set(s.trackId, (rotMap.get(s.trackId) || 0) + 1);
    }
    const topRotation = [...rotMap.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5)
      .map(([id, n]) => ({ track: tracks.find((t) => t.id === id), n }))
      .filter((x) => x.track);

    return {
      range,
      listeningSec,
      plays,
      uniqueTracks,
      sessions: allSessions,
      completionRate,
      avgSessionSec: avgSession,
      streakDays: streak,
      bestStreak: Math.max(best, streak),
      trendSecPct: delta(listeningSec, prevSec),
      trendPlaysPct: delta(plays, prevPlays),
      cells,
      hourBuckets,
      peakStart,
      peakIsNight: peakStart >= 20 || peakStart <= 4,
      discoveryPct,
      skipRate,
      topSkipped,
      topRotation,
      hasData: cur.length > 0
    };
  }
};

bus.on('state:settings', (s) => {
  // playCountMode affects threshold evaluation only; no rebuild needed here.
  void s;
});
