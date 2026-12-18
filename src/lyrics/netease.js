/**
 * ODINE — Zero-Dependency NetEase Cloud Music Lyrics Fallback
 * Especially useful for Persian and international tracks missing from LRCLIB.
 * Uses local proxy routes (/api/netease/*) in scripts/dev-server.mjs to bypass CORS.
 */

const REQUEST_TIMEOUT_MS = 8500;
const LRC_TS_RE = /\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\]/;

function cleanPart(str = '') {
  return String(str)
    .replace(/\([^)]*(?:official|video|audio|lyric|remix|remaster|hd|hq|320|128|live|mp3)[^)]*\)/gi, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\b(ft\.?|feat\.?|featuring)\b.*/gi, '')
    .replace(/[_]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function norm(str = '') {
  return String(str)
    .toLowerCase()
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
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

function scoreSong(song, targetTitle, targetArtist, targetDuration) {
  if (!song || !song.id) return -1;
  let score = 0;

  const sTitle = norm(song.name || '');
  const tTitle = norm(targetTitle);
  if (tTitle && sTitle) {
    if (sTitle === tTitle) score += 60;
    else if (sTitle.includes(tTitle) || tTitle.includes(sTitle)) score += 35;
  }

  const artists = Array.isArray(song.artists) ? song.artists.map((a) => norm(a?.name || '')).join(' ') : '';
  const tArtist = norm(targetArtist);
  if (tArtist && artists) {
    if (artists.includes(tArtist)) score += 45;
    else {
      const tokens = tArtist.split(' ').filter((w) => w.length >= 2);
      const hits = tokens.filter((w) => artists.includes(w)).length;
      if (hits > 0) score += Math.min(35, hits * 15);
    }
  }

  const durSec = Number.isFinite(song.duration) ? song.duration / 1000 : 0;
  if (durSec > 0 && Number.isFinite(targetDuration) && targetDuration > 0) {
    const diff = Math.abs(durSec - targetDuration);
    if (diff <= 2) score += 35;
    else if (diff <= 5) score += 22;
    else if (diff <= 12) score += 10;
    else if (diff > 30) score -= Math.min(35, diff / 3);
  }

  return score;
}

/**
 * Search NetEase Cloud Music and return best synced (or plain) lyrics match.
 * @returns {Promise<{raw: string, format: 'synced'|'plain', source: 'netease', title: string, artist: string, album: string, duration: number} | null>}
 */
export async function fetchBestLyricsFromNetease({ title = '', artist = '', duration = 0 } = {}) {
  const cleanTitle = cleanPart(title);
  const cleanArtist = artist && artist !== 'Unknown Artist' ? cleanPart(artist) : '';
  if (!cleanTitle) return null;

  const queries = [];
  if (cleanArtist) queries.push(`${cleanArtist} ${cleanTitle}`);
  queries.push(cleanTitle);

  const getProxyBase = () => {
    const custom = (typeof window !== 'undefined' && window.ODINE_NETEASE_PROXY) ? String(window.ODINE_NETEASE_PROXY).replace(/\/+$/, '') : '';
    if (custom) return custom;
    try {
      const saved = typeof localStorage !== 'undefined' ? localStorage.getItem('odine_netease_proxy') : '';
      if (saved) return saved.replace(/\/+$/, '');
    } catch { /* ignore */ }
    return '/api/netease';
  };
  const proxyBase = getProxyBase();

  let bestCandidates = [];
  for (const q of queries) {
    const data = await fetchJson(`${proxyBase}/search?s=${encodeURIComponent(q)}&limit=8`);
    const songs = data?.result?.songs;
    if (Array.isArray(songs) && songs.length > 0) {
      bestCandidates = songs
        .map((song) => ({ song, score: scoreSong(song, cleanTitle, cleanArtist, duration) }))
        .filter((x) => x.score >= 20)
        .sort((a, b) => b.score - a.score)
        .slice(0, 3);
      if (bestCandidates.length > 0) break;
    }
  }

  if (!bestCandidates.length) return null;

  let plainFallback = null;
  for (const { song } of bestCandidates) {
    const lyrData = await fetchJson(`${proxyBase}/lyric?id=${encodeURIComponent(song.id)}`);
    const raw = (lyrData?.lrc?.lyric || '').trim();
    if (!raw) continue;

    // Ignore pure instrumental placeholder returned by NetEase
    if (/^\[00:00\.00\]\s*纯音乐[，,]?\s*请欣赏/i.test(raw)) continue;

    const isSynced = LRC_TS_RE.test(raw);
    const normalized = {
      id: song.id,
      title: song.name || cleanTitle,
      artist: Array.isArray(song.artists) ? song.artists.map((a) => a?.name).filter(Boolean).join(', ') : cleanArtist,
      album: song.album?.name || '',
      duration: Number.isFinite(song.duration) ? Math.round(song.duration / 1000) : 0,
      raw,
      format: isSynced ? 'synced' : 'plain',
      source: 'netease'
    };

    if (isSynced) return normalized;
    if (!plainFallback) plainFallback = normalized;
  }

  return plainFallback;
}
