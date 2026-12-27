/**
 * ODINE — Zero-Dependency Free Enhanced Lyrics Aggregator
 * Replaces dead/suspended community LyricsPlus mirrors with active free sources:
 *  1. BetterLyrics TTML API (api.betterlyrics.org / lyrics-api.boidu.dev)
 *  2. BiniLyrics / lrc.red TTML API (lyrics-api.binimum.org)
 *  3. Optional user-configured LyricsPlus v2 server (only if explicitly set)
 *
 * Converts Apple-style TTML and LyricsPlus JSON directly into Enhanced LRC:
 *   [mm:ss.xxx]<mm:ss.xxx>word1 <mm:ss.xxx>word2
 * so they integrate natively with ODINE's parser, IndexedDB cache, and renderer.
 *
 * Note: LRCLIB's new word-synced Lyricsfile YAML format is handled directly
 * inside src/lyrics/lrclib.js (zero CORS issues, open community database).
 */

const BETTER_LYRICS_URLS = [
  'https://api.betterlyrics.org',
  'https://lyrics-api.boidu.dev'
];
const BINIMUM_API_URL = 'https://lyrics-api.binimum.org';
const REQUEST_TIMEOUT_MS = 7000;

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

function getPrimaryArtist(str = '') {
  return String(str)
    .split(/\s*(?:&|,|\/|\band\b|\bft\.?\b|\bfeat\.?\b|و)\s*/i)[0]
    ?.trim() || '';
}

function formatMsTimestamp(ms) {
  const safe = Math.max(0, Math.round(Number(ms) || 0));
  const mins = Math.floor(safe / 60000);
  const secs = Math.floor((safe % 60000) / 1000);
  const millis = safe % 1000;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(millis).padStart(3, '0')}`;
}

function parseTtmlTimeMs(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  if (!s) return null;
  if (/^\d+(?:\.\d+)?ms$/i.test(s)) return Math.round(parseFloat(s));
  if (/^\d+(?:\.\d+)?s$/i.test(s)) return Math.round(parseFloat(s) * 1000);

  const parts = s.split(':').map((p) => Number(p));
  if (parts.some((n) => !Number.isFinite(n))) return null;
  if (parts.length === 3) return Math.round((parts[0] * 3600 + parts[1] * 60 + parts[2]) * 1000);
  if (parts.length === 2) return Math.round((parts[0] * 60 + parts[1]) * 1000);
  if (parts.length === 1) return Math.round(parts[0] * 1000);
  return null;
}

function getCustomLyricsPlusBase() {
  const custom = (typeof window !== 'undefined' && window.ODINE_LYRICSPLUS_BASE)
    ? String(window.ODINE_LYRICSPLUS_BASE).replace(/\/+$/, '')
    : '';
  if (custom) return custom;
  try {
    const saved = typeof localStorage !== 'undefined' ? localStorage.getItem('odine_lyricsplus_base') : '';
    return saved ? saved.replace(/\/+$/, '') : '';
  } catch {
    return '';
  }
}

async function fetchWithTimeout(url, accept = 'application/json') {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'GET',
      signal: controller.signal,
      headers: { Accept: accept }
    });
    if (!res.ok) return null;
    return res;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson(url) {
  const res = await fetchWithTimeout(url, 'application/json');
  if (!res) return null;
  try {
    return await res.json();
  } catch {
    return null;
  }
}

async function fetchText(url) {
  const res = await fetchWithTimeout(url, 'application/ttml+xml, application/xml, text/xml, text/plain, */*');
  if (!res) return null;
  try {
    return await res.text();
  } catch {
    return null;
  }
}

/**
 * Convert Apple Music / BetterLyrics / BiniLyrics TTML XML string
 * into Enhanced LRC ([mm:ss.xxx]<mm:ss.xxx>word1 <mm:ss.xxx>word2).
 */
export function convertTtmlToEnhancedLrc(ttmlText) {
  if (!ttmlText || typeof DOMParser === 'undefined') return null;
  const trimmed = String(ttmlText).trim();
  if (!trimmed.startsWith('<')) return null;

  let doc;
  try {
    doc = new DOMParser().parseFromString(trimmed, 'application/xml');
  } catch {
    return null;
  }
  if (!doc || doc.querySelector('parsererror')) return null;

  const paragraphs = Array.from(doc.getElementsByTagName('p'));
  if (!paragraphs.length) return null;

  let hasWordTiming = false;
  const outLines = [];

  for (const p of paragraphs) {
    const lineMs = parseTtmlTimeMs(p.getAttribute('begin'));
    if (lineMs === null) continue;
    const lineTag = `[${formatMsTimestamp(lineMs)}]`;

    const timedWords = [];
    let pendingText = '';

    for (const node of Array.from(p.childNodes)) {
      if (node.nodeType === 1 && node.localName === 'span') {
        const role = node.getAttribute('ttm:role') || node.getAttribute('role') || '';
        if (role === 'x-translation' || role === 'x-roman') continue;
        const wMs = parseTtmlTimeMs(node.getAttribute('begin'));
        const wText = node.textContent || '';
        if (wMs !== null && wText.length > 0) {
          if (timedWords.length > 0 && pendingText) {
            timedWords[timedWords.length - 1].text += pendingText;
            pendingText = '';
          }
          timedWords.push({ ms: wMs, text: wText });
        } else if (wText) {
          pendingText += wText;
        }
      } else if (node.nodeType === 3) {
        pendingText += node.nodeValue || '';
      }
    }

    if (timedWords.length > 0 && pendingText) {
      timedWords[timedWords.length - 1].text += pendingText;
    }

    if (timedWords.length > 0) {
      hasWordTiming = true;
      const wordStr = timedWords
        .map((w) => `<${formatMsTimestamp(w.ms)}>${w.text}`)
        .join('');
      outLines.push(`${lineTag}${wordStr}`);
    } else {
      const plain = (p.textContent || '').replace(/\s+/g, ' ').trim();
      if (plain) outLines.push(`${lineTag}${plain}`);
    }
  }

  if (!outLines.length) return null;
  return {
    raw: outLines.join('\n'),
    format: hasWordTiming ? 'enhanced' : 'synced'
  };
}

/**
 * Convert a LyricsPlus v2 JSON payload to Enhanced LRC (when syllabus exists)
 * or standard synced LRC.
 */
export function convertLyricsPlusToLrc(payload) {
  if (!payload || !Array.isArray(payload.lyrics) || !payload.lyrics.length) {
    return null;
  }

  let hasWordTiming = false;
  const outLines = [];

  for (const item of payload.lyrics) {
    if (!item) continue;
    const lineMs = Number(item.time);
    if (!Number.isFinite(lineMs)) continue;
    const lineTag = `[${formatMsTimestamp(lineMs)}]`;

    const syllabus = Array.isArray(item.syllabus) ? item.syllabus : null;
    if (syllabus && syllabus.length > 0) {
      const validWords = syllabus.filter(
        (s) => s && typeof s.text === 'string' && s.text.length > 0 && Number.isFinite(Number(s.time))
      );
      if (validWords.length > 0) {
        hasWordTiming = true;
        const wordStr = validWords
          .map((s) => `<${formatMsTimestamp(Number(s.time))}>${s.text}`)
          .join('');
        outLines.push(`${lineTag}${wordStr}`);
        continue;
      }
    }

    const text = typeof item.text === 'string' ? item.text.trim() : '';
    if (!text) continue;
    outLines.push(`${lineTag}${text}`);
  }

  if (!outLines.length) return null;
  return {
    raw: outLines.join('\n'),
    format: hasWordTiming ? 'enhanced' : 'synced'
  };
}

function isLocalDevOrigin() {
  if (typeof window === 'undefined' || !window.location) return false;
  const h = window.location.hostname;
  return h === '127.0.0.1' || h === 'localhost';
}

async function fetchFromBetterLyrics({ title, artist, album, duration }) {
  const attempts = [];
  const p1 = new URLSearchParams({ s: title });
  if (artist) p1.set('a', artist);
  if (album) p1.set('al', album);
  if (duration > 0) p1.set('d', String(Math.round(duration)));
  attempts.push(p1.toString());

  if (album) {
    const p2 = new URLSearchParams({ s: title });
    if (artist) p2.set('a', artist);
    if (duration > 0) p2.set('d', String(Math.round(duration)));
    attempts.push(p2.toString());
  }

  const customProxy = (typeof window !== 'undefined' && window.ODINE_BETTERLYRICS_PROXY)
    ? String(window.ODINE_BETTERLYRICS_PROXY).replace(/\/+$/, '')
    : '';
  const urls = customProxy
    ? [customProxy]
    : (isLocalDevOrigin() ? ['/api/betterlyrics'] : BETTER_LYRICS_URLS);

  for (const qs of attempts) {
    for (const base of urls) {
      const data = await fetchJson(`${base}/getLyrics?${qs}`);
      const ttml = data?.ttml || data?.lyrics || '';
      const converted = convertTtmlToEnhancedLrc(ttml);
      if (!converted) continue;
      return {
        raw: converted.raw,
        format: converted.format,
        source: 'lyricsplus',
        provider: 'BetterLyrics',
        title,
        artist,
        album,
        duration: Math.round(duration || 0)
      };
    }
  }
  return null;
}

async function fetchFromBiniLyrics({ title, artist, album, duration }) {
  const attempts = [];
  const p1 = new URLSearchParams({ track: title });
  if (artist) p1.set('artist', artist);
  if (album) p1.set('album', album);
  if (duration > 0) p1.set('duration', String(Math.round(duration)));
  attempts.push(p1.toString());

  if (album) {
    const p2 = new URLSearchParams({ track: title });
    if (artist) p2.set('artist', artist);
    if (duration > 0) p2.set('duration', String(Math.round(duration)));
    attempts.push(p2.toString());
  }

  const base = isLocalDevOrigin() ? '/api/binilyrics' : `${BINIMUM_API_URL}/`;
  for (const qs of attempts) {
    const data = await fetchJson(`${base}?${qs}`);
    if (!data) continue;

    let ttml = typeof data?.ttml === 'string' ? data.ttml : '';
    if (!ttml && typeof data?.lyricsUrl === 'string' && data.lyricsUrl.startsWith('http')) {
      ttml = (await fetchText(data.lyricsUrl)) || '';
    }
    const converted = convertTtmlToEnhancedLrc(ttml);
    if (!converted) continue;
    return {
      raw: converted.raw,
      format: converted.format,
      source: 'lyricsplus',
      provider: 'BiniLyrics',
      title,
      artist,
      album,
      duration: Math.round(duration || 0)
    };
  }
  return null;
}

async function fetchFromCustomLyricsPlus({ title, artist, album, duration }) {
  const base = getCustomLyricsPlusBase();
  if (!base) return null;

  const params = new URLSearchParams({
    title,
    source: 'apple,lyricsplus,musixmatch-word,spotify,qq,deezer,musixmatch'
  });
  if (artist) params.set('artist', artist);
  if (album) params.set('album', album);
  if (duration > 0) params.set('duration', String(Math.round(duration)));

  const data = await fetchJson(`${base}/v2/lyrics/get?${params.toString()}`);
  const converted = convertLyricsPlusToLrc(data);
  if (!converted) return null;
  return {
    raw: converted.raw,
    format: converted.format,
    source: 'lyricsplus',
    provider: String(data?.metadata?.source || 'Custom LyricsPlus').trim(),
    title,
    artist,
    album,
    duration: Math.round(duration || 0)
  };
}

/**
 * Fetch best enhanced (word-synced) or line-synced lyrics from free public providers.
 * Tries: custom LyricsPlus server (if configured) -> BetterLyrics TTML -> BiniLyrics TTML.
 */
export async function fetchBestLyricsFromLyricsPlus({
  title = '',
  artist = '',
  album = '',
  duration = 0
} = {}) {
  const cleanTitle = cleanQueryPart(title);
  const rawArtist = artist && artist !== 'Unknown Artist' ? cleanQueryPart(artist) : '';
  const cleanArtist = getPrimaryArtist(rawArtist) || rawArtist;
  const cleanAlbum = cleanQueryPart(album);

  if (!cleanTitle) return null;
  const opts = { title: cleanTitle, artist: cleanArtist, album: cleanAlbum, duration };

  let syncedFallback = null;

  for (const fetcher of [fetchFromCustomLyricsPlus, fetchFromBetterLyrics, fetchFromBiniLyrics]) {
    const res = await fetcher(opts);
    if (!res) continue;
    if (res.format === 'enhanced') return res;
    if (!syncedFallback) syncedFallback = res;
  }

  return syncedFallback;
}
