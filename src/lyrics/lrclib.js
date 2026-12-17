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

function scoreCandidate(item, targetDuration) {
  if (!item || item.instrumental) return -1;
  let score = 0;
  if (item.syncedLyrics && item.syncedLyrics.trim()) score += 100;
  else if (item.plainLyrics && item.plainLyrics.trim()) score += 30;
  else return -1;

  if (Number.isFinite(targetDuration) && targetDuration > 0 && Number.isFinite(item.duration)) {
    const diff = Math.abs(item.duration - targetDuration);
    if (diff <= 2) score += 40;
    else if (diff <= 5) score += 25;
    else if (diff <= 15) score += 10;
    else score -= Math.min(30, diff / 4);
  }
  return score;
}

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

  // 1. Exact match endpoint (/api/get)
  if (cleanArtist) {
    const params = new URLSearchParams({
      track_name: cleanTitle,
      artist_name: cleanArtist
    });
    if (cleanAlbum) params.set('album_name', cleanAlbum);
    if (duration > 0) params.set('duration', String(Math.round(duration)));

    const exact = await fetchJson(`${LRCLIB_BASE}/get?${params.toString()}`);
    if (exact?.syncedLyrics?.trim()) {
      return normalizeRecord(exact);
    }
    // Keep plain exact match as fallback while still searching for a synced version
    const exactFallback = normalizeRecord(exact);

    // 2. Structured search for best synced match
    const results = await searchLrclib({ title: cleanTitle, artist: cleanArtist });
    let best = null;
    let bestScore = -1;
    for (const item of results) {
      const s = scoreCandidate(item, duration);
      if (s > bestScore) {
        bestScore = s;
        best = item;
      }
    }
    const normalizedBest = normalizeRecord(best);
    if (normalizedBest?.format === 'synced') return normalizedBest;
    if (exactFallback) return exactFallback;
    if (normalizedBest) return normalizedBest;
  }

  // 3. Broad keyword search (?q=)
  const broadQuery = cleanArtist ? `${cleanArtist} ${cleanTitle}` : cleanTitle;
  const broadResults = await searchLrclib({ query: broadQuery });
  let best = null;
  let bestScore = -1;
  for (const item of broadResults) {
    const s = scoreCandidate(item, duration);
    if (s > bestScore) {
      bestScore = s;
      best = item;
    }
  }
  return normalizeRecord(best);
}
