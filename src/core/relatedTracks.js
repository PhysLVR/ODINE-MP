/**
 * ODINE — Related Tracks Discovery (Public Links Only)
 * Zero-dependency, zero-API-key client-side lookup using public endpoints:
 *  - Deezer Search (JSONP, no key, returns public deezer.com track links)
 *  - iTunes Search API (CORS JSON, no key, returns public Apple Music links)
 *  - Direct public search links for Spotify, Deezer & YouTube Music
 */

import { foldDiacritics } from './utils.js';

const REQUEST_TIMEOUT_MS = 7500;
const relatedCache = new Map();

function cleanPart(str = '') {
  return String(str)
    .replace(/\([^)]*(?:official|video|audio|lyric|remix|remaster|hd|hq|320|128|live|mp3)[^)]*\)/gi, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\b(ft\.?|feat\.?|featuring)\b.*/gi, '')
    .replace(/[_]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function normKey(str = '') {
  return foldDiacritics(str)
    .toLowerCase()
    .replace(/[\u200B-\u200F\uFEFF]/g, ' ')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Direct public search URLs (no API/auth required; always available).
 */
export function buildPublicSearchLinks({ title = '', artist = '' } = {}) {
  const cleanTitle = cleanPart(title);
  const cleanArtist = artist && artist !== 'Unknown Artist' ? cleanPart(artist) : '';
  const query = [cleanArtist, cleanTitle].filter(Boolean).join(' ').trim();
  if (!query) return [];
  const enc = encodeURIComponent(query);
  return [
    { id: 'spotify', label: 'Spotify', url: `https://open.spotify.com/search/${enc}` },
    { id: 'deezer', label: 'Deezer', url: `https://www.deezer.com/search/${enc}` },
    { id: 'ytm', label: 'YouTube Music', url: `https://music.youtube.com/search?q=${enc}` }
  ];
}

function fetchDeezerJsonp(query, limit = 8) {
  return new Promise((resolve) => {
    if (typeof document === 'undefined') {
      resolve([]);
      return;
    }
    const cbName = `__odineDz_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const script = document.createElement('script');
    let settled = false;

    const cleanup = () => {
      try { delete window[cbName]; } catch { window[cbName] = undefined; }
      script.remove();
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve([]);
    }, REQUEST_TIMEOUT_MS);

    window[cbName] = (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      const rows = Array.isArray(payload?.data) ? payload.data : [];
      resolve(
        rows
          .filter((r) => r && r.link && r.title)
          .map((r) => {
            const md5 = r.album?.md5_image || r.md5_image || '';
            const rawArt = r.album?.cover_medium || r.album?.cover_small || r.album?.cover_big || (md5 ? `https://cdn-images.dzcdn.net/images/cover/${md5}/250x250-000000-80-0-0.jpg` : '');
            const artwork = String(rawArt || '')
              .replace(/^http:\/\//i, 'https://')
              .replace('e-cdns-images.dzcdn.net', 'cdn-images.dzcdn.net');
            return {
              id: `dz_${r.id}`,
              title: String(r.title || '').trim(),
              artist: String(r.artist?.name || '').trim(),
              album: String(r.album?.title || '').trim(),
              duration: Number(r.duration) || 0,
              artwork,
              url: String(r.link),
              source: 'Deezer'
            };
          })
      );
    };

    script.onerror = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      resolve([]);
    };

    script.async = true;
    script.src = `https://api.deezer.com/search?q=${encodeURIComponent(query)}&limit=${limit}&output=jsonp&callback=${cbName}`;
    document.head.appendChild(script);
  });
}

async function fetchItunes(query, limit = 8) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const url = `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&entity=song&limit=${limit}`;
    const res = await fetch(url, { signal: controller.signal, headers: { Accept: 'application/json' } });
    if (!res.ok) return [];
    const data = await res.json();
    const rows = Array.isArray(data?.results) ? data.results : [];
    return rows
      .filter((r) => r && r.trackViewUrl && r.trackName)
      .map((r) => ({
        id: `it_${r.trackId}`,
        title: String(r.trackName || '').trim(),
        artist: String(r.artistName || '').trim(),
        album: String(r.collectionName || '').trim(),
        duration: Number.isFinite(r.trackTimeMillis) ? Math.round(r.trackTimeMillis / 1000) : 0,
        artwork: r.artworkUrl60 || r.artworkUrl100 || '',
        url: String(r.trackViewUrl),
        source: 'Apple Music'
      }));
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetches related tracks with public links only (Deezer JSONP + iTunes fallback).
 * Deduplicates by normalized artist + title.
 */
export async function fetchRelatedPublicTracks({ title = '', artist = '', limit = 6 } = {}) {
  const cleanTitle = cleanPart(title);
  const cleanArtist = artist && artist !== 'Unknown Artist' ? cleanPart(artist) : '';
  const query = [cleanArtist, cleanTitle].filter(Boolean).join(' ').trim();
  if (!query) return [];

  const cacheKey = `${normKey(cleanArtist)}|${normKey(cleanTitle)}`;
  if (relatedCache.has(cacheKey)) return relatedCache.get(cacheKey);

  // Query Deezer (JSONP) and iTunes (CORS JSON) in parallel; prioritize Deezer public links
  const [dz, it] = await Promise.all([
    fetchDeezerJsonp(cleanArtist || query, limit + 4),
    fetchItunes(cleanArtist || query, limit + 4)
  ]);

  const seen = new Set();
  const merged = [];
  for (const item of [...dz, ...it]) {
    const key = `${normKey(item.artist)}|${normKey(item.title)}`;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
    if (merged.length >= limit) break;
  }

  relatedCache.set(cacheKey, merged);
  return merged;
}
