import { db } from '../storage/db.js';
import { store } from './store.js';

/**
 * ODINE — Low-Bandwidth Artist Photo Fetcher & WebP Compressor
 * · Strictly opt-in (settings.fetchArtistPhotos)
 * · Deduplicates in-flight requests & caches misses
 * · Compresses every image client-side to <= 200x200 WebP (quality 0.72)
 */

const CACHE_KEY = 'artistPhotos';
const MAX_SIZE = 200;
const WEBP_QUALITY = 0.72;
const REQUEST_TIMEOUT_MS = 7000;

const inFlight = new Map();
let memoryCache = null;

function normKey(name = '') {
  return String(name).trim().toLowerCase();
}

export async function loadArtistPhotoCache() {
  if (memoryCache) return memoryCache;
  try {
    const saved = await db.getMeta(CACHE_KEY, {});
    memoryCache = saved && typeof saved === 'object' ? saved : {};
  } catch {
    memoryCache = {};
  }
  store.set('artistPhotos', memoryCache);
  return memoryCache;
}

export function getCachedArtistPhoto(name = '') {
  if (!memoryCache) return undefined;
  const key = normKey(name);
  if (!key || !(key in memoryCache)) return undefined;
  return memoryCache[key]; // string (data:image/webp;base64,...) | null (cached miss)
}

async function compressUrlToWebp(url) {
  const res = await fetch(url);
  if (!res.ok) return null;
  const blob = await res.blob();
  const bitmap = await createImageBitmap(blob);
  try {
    const scale = Math.min(1, MAX_SIZE / Math.max(bitmap.width, bitmap.height));
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(bitmap, 0, 0, w, h);
    const dataUrl = canvas.toDataURL('image/webp', WEBP_QUALITY);
    return dataUrl && dataUrl.startsWith('data:image/webp') ? dataUrl : canvas.toDataURL('image/jpeg', 0.7);
  } finally {
    bitmap.close?.();
  }
}

async function fetchFromTheAudioDB(artistName) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const url = `https://www.theaudiodb.com/api/v1/json/2/search.php?s=${encodeURIComponent(artistName)}`;
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return null;
    const json = await res.json();
    const artist = json?.artists?.[0];
    return artist?.strArtistThumb || artist?.strArtistCutout || artist?.strArtistWideThumb || null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchFromWikipedia(artistName) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const slug = encodeURIComponent(artistName.replace(/\s+/g, '_'));
    const url = `https://en.wikipedia.org/api/rest_v1/page/summary/${slug}`;
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return null;
    const json = await res.json();
    if (json?.type === 'disambiguation') return null;
    const desc = (json?.description || '').toLowerCase();
    // Skip obviously unrelated non-music Wikipedia pages
    if (desc && !/singer|musician|band|rapper|composer|dj|producer|songwriter|artist|duo|group|orchestra|pianist|guitarist|vocalist|music/.test(desc)) {
      return null;
    }
    return json?.thumbnail?.source || null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchArtistImageUrl(artistName) {
  // Real artist portrait sources only (never song/album cover art)
  const fromAudioDb = await fetchFromTheAudioDB(artistName);
  if (fromAudioDb) return fromAudioDb;
  const fromWiki = await fetchFromWikipedia(artistName);
  if (fromWiki) return fromWiki;
  return null;
}

export async function fetchAndCacheArtistPhoto(artistName) {
  const clean = String(artistName || '').trim();
  const key = normKey(clean);
  if (!key || key === 'unknown' || key === 'unknown artist') return null;

  await loadArtistPhotoCache();
  if (key in memoryCache) return memoryCache[key];

  if (!navigator.onLine) return null;
  if (inFlight.has(key)) return inFlight.get(key);

  const task = (async () => {
    try {
      const imgUrl = await fetchArtistImageUrl(clean);
      const webp = imgUrl ? await compressUrlToWebp(imgUrl) : null;
      memoryCache = { ...memoryCache, [key]: webp || null };
      store.set('artistPhotos', memoryCache);
      await db.setMeta(CACHE_KEY, memoryCache);
      return webp || null;
    } catch {
      return null;
    } finally {
      inFlight.delete(key);
    }
  })();

  inFlight.set(key, task);
  return task;
}

export function setArtistPhotosBulk(mapObj) {
  memoryCache = mapObj && typeof mapObj === 'object' ? { ...mapObj } : {};
  store.set('artistPhotos', memoryCache);
  return db.setMeta(CACHE_KEY, memoryCache);
}
