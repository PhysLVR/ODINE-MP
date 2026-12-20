/**
 * ODINE — Zero-Dependency LRCLIB & Karalyr Lyrics Client
 * Fetches synced (LRC) and plain lyrics from:
 *  1. https://lrclib.net/api (open, CORS-enabled, no API key)
 *  2. https://karalyr.com/api (open, CORS-enabled, LRCLIB-compatible fallback)
 *  3. Optional NetEase proxy fallback (when configured)
 *
 * Includes Persian/Arabic normalization (ZWNJ نیم‌فاصله, alef/hamza variants,
 * Arabic/Persian ی/ک/ه) and cleanup for common Iranian MP3 tags.
 */

import { fetchBestLyricsFromNetease } from './netease.js';
import { foldDiacritics, expandSearchVariants } from '../core/utils.js';

const LRCLIB_BASE = 'https://lrclib.net/api';
const KARALYR_BASE = 'https://karalyr.com/api';
const REQUEST_TIMEOUT_MS = 8000;

function cleanQueryPart(str = '') {
  return String(str)
    .replace(/\([^)]*(?:official|video|audio|lyric|remix|remaster|hd|hq|320|128|live|mp3|موزیک|آهنگ|لینک|مستقیم)[^)]*\)/gi, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/(?:دانلود\s*آهنگ(?:\s*جدید)?|با\s*لینک\s*مستقیم|موزیک\s*ویدیو|آهنگ\s*جدید)/gi, '')
    .replace(/(?:https?:\/\/)?(?:www\.)?[a-z0-9-]+\.(?:ir|com|net|org|fm|me|io)\b/gi, '')
    .replace(/\b(?:320|128|192|256|flac)\b/gi, '')
    .replace(/\b(ft\.?|feat\.?|featuring)\b.*/gi, '')
    .replace(/[_]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function expandPersianVariants(str = '', maxVariants = 5) {
  const seen = new Set();
  const out = [];
  const add = (val) => {
    const clean = String(val || '').trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (!seen.has(key) && out.length < maxVariants) {
      seen.add(key);
      out.push(clean);
    }
  };
  add(str);
  if (str.includes('\u200C')) {
    add(str.replace(/\u200C/g, ' '));
    add(str.replace(/\u200C/g, ''));
  }
  for (const v of expandSearchVariants(str.replace(/\u200C/g, ' '), maxVariants)) {
    add(v);
  }
  return out;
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
    .replace(/[\u200B-\u200D\uFEFF]/g, ' ')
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
      if (hits === 0) return -1;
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
      else score -= 45;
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

function normalizeRecord(rec, source = 'lrclib') {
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
    source
  };
}

function pickBest(items, duration, targetTitle, targetArtist, source) {
  let best = null;
  let bestScore = MIN_ACCEPT_SCORE - 1;
  for (const item of items) {
    const s = scoreCandidate(item, duration, targetTitle, targetArtist);
    if (s > bestScore) {
      bestScore = s;
      best = item;
    }
  }
  return normalizeRecord(best, source);
}

async function searchBase(baseUrl, { query = '', title = '', artist = '' } = {}) {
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
  const data = await fetchJson(`${baseUrl}/search?${params.toString()}`);
  return Array.isArray(data) ? data : [];
}

/**
 * Search LRCLIB with free-text query or structured fields.
 */
export async function searchLrclib({ query = '', title = '', artist = '' } = {}) {
  return searchBase(LRCLIB_BASE, { query, title, artist });
}

async function queryCompatibleApi(baseUrl, source, { title, artist, album, duration }) {
  const primaryArtist = getPrimaryArtist(artist);

  if (artist) {
    const params = new URLSearchParams({
      track_name: title,
      artist_name: artist
    });
    if (album) params.set('album_name', album);
    if (duration > 0) params.set('duration', String(Math.round(duration)));

    const exact = await fetchJson(`${baseUrl}/get?${params.toString()}`);
    if (exact?.instrumental) {
      return { instrumental: true, source, title: exact.trackName || title, artist: exact.artistName || artist };
    }
    if (exact?.syncedLyrics?.trim() && scoreCandidate(exact, duration, title, artist) >= MIN_ACCEPT_SCORE) {
      return normalizeRecord(exact, source);
    }
    const exactFallback = exact && scoreCandidate(exact, duration, title, artist) >= MIN_ACCEPT_SCORE
      ? normalizeRecord(exact, source)
      : null;

    const results = await searchBase(baseUrl, { title, artist: primaryArtist || artist });
    const best = pickBest(results, duration, title, artist, source);
    if (best?.format === 'synced') return best;

    const broadQuery = primaryArtist ? `${primaryArtist} ${title}` : title;
    const broadVariants = expandPersianVariants(broadQuery, 5);
    const broadBatches = await Promise.all(broadVariants.map((q) => searchBase(baseUrl, { query: q })));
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
    const broadBest = pickBest(broadResults, duration, title, artist, source);
    if (broadBest?.format === 'synced') return broadBest;
    return exactFallback || best || broadBest || null;
  }

  const unknownBatches = await Promise.all(
    expandPersianVariants(title, 5).map((q) => searchBase(baseUrl, { query: q }))
  );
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
  return pickBest(broadResults, duration, title, '', source);
}

/**
 * Automatically finds the best synced (or plain) lyrics match for a track.
 * Tries LRCLIB -> Karalyr (CORS-open LRCLIB-compatible) -> NetEase proxy (if available).
 */
export async function fetchBestLyricsFromLrclib({ title = '', artist = '', album = '', duration = 0 } = {}) {
  const cleanTitle = cleanQueryPart(title);
  const cleanArtist = artist && artist !== 'Unknown Artist' ? cleanQueryPart(artist) : '';
  const cleanAlbum = cleanQueryPart(album);

  if (!cleanTitle) return null;

  const opts = { title: cleanTitle, artist: cleanArtist, album: cleanAlbum, duration };

  // 1. Primary: LRCLIB
  const lrcResult = await queryCompatibleApi(LRCLIB_BASE, 'lrclib', opts);
  if (lrcResult?.instrumental || lrcResult?.format === 'synced') return lrcResult;

  // 2. Secondary: Karalyr (free, CORS-enabled, no proxy needed — great fallback on GitHub Pages)
  const karalyrResult = await queryCompatibleApi(KARALYR_BASE, 'karalyr', opts);
  if (karalyrResult?.format === 'synced') return karalyrResult;

  // 3. Tertiary: Optional NetEase proxy (for Persian tracks when a proxy is configured)
  const primaryArtist = getPrimaryArtist(cleanArtist);
  const netease = await fetchBestLyricsFromNetease({
    title: cleanTitle,
    artist: primaryArtist || cleanArtist,
    duration
  });
  if (netease?.format === 'synced') return netease;

  return lrcResult || karalyrResult || netease || null;
}
