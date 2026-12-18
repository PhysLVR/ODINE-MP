/**
 * ODINE — Zero-Dependency LRCLIB Client
 * Fetches synced (LRC) and plain lyrics from https://lrclib.net (open, CORS-enabled, no API key).
 *
 * Strategy:
 *  1. Try exact match via /api/get (when title + artist are available)
 *  2. Fall back to /api/search with cleaned title + artist
 *  3. Fall back to /api/search with combined keyword query ?q=
 *  4. Rank candidates: syncedLyrics > plainLyrics, closest duration match wins
 */

import { fetchBestLyricsFromNetease } from './netease.js';
import { foldDiacritics, expandSearchVariants } from '../core/utils.js';

const LRCLIB_BASE = 'https://lrclib.net/api';
const REQUEST_TIMEOUT_MS = 8000;

function cleanQueryPart(str = '') {
  return String(str)
    .replace(/\([^)]*(?:official|video|audio|lyric|remix|remaster|hd|hq|320|128|live)[^)]*\)/gi, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\b(ft\.?|feat\.?|featuring)\b.*/gi, '')
    .replace(/[_]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

async function fetchJson(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'GET',
      signal: controller.signal,
      headers: { Accept: 'application/json' }
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function normText(str = '') {
  return foldDiacritics(str)
    .toLowerCase()
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function getPrimaryArtist(str = '') {
  return String(str)
    .split(/\s*(?:&|,|\/|\band\b|\bft\.?\b|\bfeat\.?\b|و)\s*/i)[0]
    ?.trim() || '';
}

function scoreCandidate(item, targetDuration, targetTitle = '', targetArtist = '') {
  if (!item || item.instrumental) return -1;
  let score = 0;

  if (item.syncedLyrics && item.syncedLyrics.trim()) score += 60;
  else if (item.plainLyrics && item.plainLyrics.trim()) score += 20;
  else return -1;

  // 1. Strict title match (hard-reject completely unrelated songs)
  const tTitle = normText(targetTitle);
  const cTitle = normText(item.trackName || item.name || '');
  if (tTitle && cTitle) {
    if (cTitle === tTitle) {
      score += 80;
    } else if (cTitle.includes(tTitle) || tTitle.includes(cTitle)) {
      score += 45;
    } else {
      const tWords = tTitle.split(' ').filter((w) => w.length >= 2);
      const cSet = new Set(cTitle.split(' ').filter((w) => w.length >= 2));
      const hits = tWords.filter((w) => cSet.has(w)).length;
      if (hits === 0) return -1; // unrelated title -> reject immediately
      const overlap = hits / Math.max(1, tWords.length);
      if (overlap >= 0.7) score += 45;
      else if (overlap >= 0.4) score += 22;
      else return -1;
    }
  }

  // 2. Artist match (supports multi-artist strings like "A & B")
  const tArtist = normText(targetArtist);
  const cArtist = normText(item.artistName || '');
  if (tArtist && cArtist) {
    const primaryTarget = normText(getPrimaryArtist(targetArtist));
    if (cArtist === tArtist || (primaryTarget && cArtist.includes(primaryTarget))) {
      score += 45;
    } else {
      const aTokens = tArtist.split(' ').filter((w) => w.length >= 2);
      const cTokens = new Set(cArtist.split(' ').filter((w) => w.length >= 2));
      const aHits = aTokens.filter((w) => cTokens.has(w)).length;
      if (aHits > 0) score += 25;
      else score -= 45; // different artist penalty
    }
  }

  // 3. Duration match
  if (Number.isFinite(targetDuration) && targetDuration > 0 && Number.isFinite(item.duration)) {
    const diff = Math.abs(item.duration - targetDuration);
    if (diff <= 2) score += 40;
    else if (diff <= 5) score += 25;
    else if (diff <= 12) score += 10;
    else if (diff > 25) score -= Math.min(45, diff / 2.5);
  }
  return score;
}

const MIN_ACCEPT_SCORE = 80;

function normalizeRecord(rec) {
  if (!rec) return null;
  const synced = rec.syncedLyrics?.trim() || null;
  const plain = rec.plainLyrics?.trim() || null;
  if (!synced && !plain) return null;
  return {
    id: rec.id,
    title: rec.trackName || rec.name || '',
    artist: rec.artistName || '',
    album: rec.albumName || '',
    duration: rec.duration || 0,
    raw: synced || plain,
    format: synced ? 'synced' : 'plain',
    source: 'lrclib'
  };
}

/**
 * Search LRCLIB with free-text query or structured fields.
 */
export async function searchLrclib({ query = '', title = '', artist = '' } = {}) {
  const params = new URLSearchParams();
  if (query.trim()) {
    params.set('q', cleanQueryPart(query));
  } else if (title.trim()) {
    params.set('track_name', cleanQueryPart(title));
    if (artist.trim() && artist !== 'Unknown Artist') {
      params.set('artist_name', cleanQueryPart(artist));
    }
  } else {
    return [];
  }

  const data = await fetchJson(`${LRCLIB_BASE}/search?${params.toString()}`);
  return Array.isArray(data) ? data : [];
}

/**
 * Automatically finds the best synced (or plain) lyrics match for a track.
 * @returns {Promise<{raw: string, format: 'synced'|'plain', source: 'lrclib', title: string, artist: string} | null>}
 */
export async function fetchBestLyricsFromLrclib({ title = '', artist = '', album = '', duration = 0 } = {}) {
  const cleanTitle = cleanQueryPart(title);
  const cleanArtist = artist && artist !== 'Unknown Artist' ? cleanQueryPart(artist) : '';
  const cleanAlbum = cleanQueryPart(album);

  if (!cleanTitle) return null;

  const primaryArtist = getPrimaryArtist(cleanArtist);

  // 1. Exact match endpoint (/api/get)
  if (cleanArtist) {
    const params = new URLSearchParams({
      track_name: cleanTitle,
      artist_name: cleanArtist
    });
    if (cleanAlbum) params.set('album_name', cleanAlbum);
    if (duration > 0) params.set('duration', String(Math.round(duration)));

    const exact = await fetchJson(`${LRCLIB_BASE}/get?${params.toString()}`);
    if (exact?.instrumental) {
      return { instrumental: true, source: 'lrclib', title: exact.trackName || cleanTitle, artist: exact.artistName || cleanArtist };
    }
    if (exact?.syncedLyrics?.trim() && scoreCandidate(exact, duration, cleanTitle, cleanArtist) >= MIN_ACCEPT_SCORE) {
      return normalizeRecord(exact);
    }
    const exactFallback = exact && scoreCandidate(exact, duration, cleanTitle, cleanArtist) >= MIN_ACCEPT_SCORE
      ? normalizeRecord(exact)
      : null;

    // 2. Structured search for best synced match (tries primary artist if multi-artist)
    const results = await searchLrclib({ title: cleanTitle, artist: primaryArtist || cleanArtist });
    let best = null;
    let bestScore = MIN_ACCEPT_SCORE - 1;
    for (const item of results) {
      const s = scoreCandidate(item, duration, cleanTitle, cleanArtist);
      if (s > bestScore) {
        bestScore = s;
        best = item;
      }
    }
    const normalizedBest = normalizeRecord(best);
    if (normalizedBest?.format === 'synced') return normalizedBest;

    // 3. Broad keyword search (?q=) with original + diacritic-folded variants
    const broadQuery = primaryArtist ? `${primaryArtist} ${cleanTitle}` : cleanTitle;
    const broadVariants = expandSearchVariants(broadQuery, 4);
    const broadBatches = await Promise.all(broadVariants.map((q) => searchLrclib({ query: q })));
    const seenIds = new Set();
    const broadResults = [];
    for (const batch of broadBatches) {
      for (const item of batch) {
        const key = item?.id ?? `${item?.trackName}|${item?.artistName}|${item?.duration}`;
        if (!seenIds.has(key)) {
          seenIds.add(key);
          broadResults.push(item);
        }
      }
    }
    let broadBest = null;
    let broadScore = MIN_ACCEPT_SCORE - 1;
    for (const item of broadResults) {
      const s = scoreCandidate(item, duration, cleanTitle, cleanArtist);
      if (s > broadScore) {
        broadScore = s;
        broadBest = item;
      }
    }
    const normalizedBroad = normalizeRecord(broadBest);
    if (normalizedBroad?.format === 'synced') return normalizedBroad;

    const lrcPlainFallback = exactFallback || normalizedBest || normalizedBroad || null;

    // 4. Fallback to NetEase when LRCLIB has no synced match (great for Persian tracks)
    const netease = await fetchBestLyricsFromNetease({ title: cleanTitle, artist: primaryArtist || cleanArtist, duration });
    if (netease?.format === 'synced') return netease;
    return lrcPlainFallback || netease || null;
  }

  // 3. Broad keyword search (?q=) with original + diacritic-folded variants when artist is unknown
  const unknownBatches = await Promise.all(expandSearchVariants(cleanTitle, 4).map((q) => searchLrclib({ query: q })));
  const seenUnknown = new Set();
  const broadResults = [];
  for (const batch of unknownBatches) {
    for (const item of batch) {
      const key = item?.id ?? `${item?.trackName}|${item?.artistName}|${item?.duration}`;
      if (!seenUnknown.has(key)) {
        seenUnknown.add(key);
        broadResults.push(item);
      }
    }
  }
  let best = null;
  let bestScore = MIN_ACCEPT_SCORE - 1;
  for (const item of broadResults) {
    const s = scoreCandidate(item, duration, cleanTitle, '');
    if (s > bestScore) {
      bestScore = s;
      best = item;
    }
  }
  const normalizedBest = normalizeRecord(best);
  if (normalizedBest?.format === 'synced') return normalizedBest;

  // 4. Fallback to NetEase when LRCLIB has no synced match
  const netease = await fetchBestLyricsFromNetease({ title: cleanTitle, artist: '', duration });
  if (netease?.format === 'synced') return netease;
  return normalizedBest || netease || null;
}
