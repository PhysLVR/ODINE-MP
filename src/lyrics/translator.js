import { db } from '../storage/db.js';
import { isBlankLyricLine } from './controller.js';

/**
 * ODINE — Client-Side Automatic Lyrics Translator
 * Translates synced or plain lyrics line-by-line while preserving exact timestamps,
 * batches lines per request, and caches results in IndexedDB for offline reuse.
 */

const CHUNK_CHAR_LIMIT = 1400;
const LINE_SEP = '\n';

async function fetchGoogleTranslate(text, targetLang) {
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(targetLang)}&dt=t&q=${encodeURIComponent(text)}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  if (!Array.isArray(data?.[0])) throw new Error('Invalid translate payload');
  return data[0].map((part) => (Array.isArray(part) ? part[0] || '' : '')).join('');
}

async function fetchMyMemory(text, targetLang) {
  const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=autodetect|${encodeURIComponent(targetLang)}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  const translated = data?.responseData?.translatedText;
  if (typeof translated !== 'string') throw new Error('Invalid MyMemory payload');
  return translated;
}

function splitIntoChunks(items) {
  // items: [{ index, text }]
  const chunks = [];
  let current = [];
  let charCount = 0;

  for (const item of items) {
    const nextLen = item.text.length + 1;
    if (current.length && charCount + nextLen > CHUNK_CHAR_LIMIT) {
      chunks.push(current);
      current = [];
      charCount = 0;
    }
    current.push(item);
    charCount += nextLen;
  }
  if (current.length) chunks.push(current);
  return chunks;
}

/**
 * Returns an array matching `lines.length` with translated strings (or null for blank lines).
 */
export async function translateLyricsLines(trackId, lines, targetLang = 'fa') {
  if (!Array.isArray(lines) || !lines.length) {
    return { lines: [], source: 'empty' };
  }

  // 1. Check IndexedDB cache first for instant offline display
  if (trackId) {
    const cached = await db.getTranslation(trackId, targetLang).catch(() => null);
    if (Array.isArray(cached) && cached.length === lines.length) {
      return { lines: cached, source: 'cache' };
    }
  }

  if (!navigator.onLine) {
    throw new Error('offline');
  }

  const output = new Array(lines.length).fill(null);
  const nonEmpty = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!isBlankLyricLine(line) && typeof line?.text === 'string') {
      nonEmpty.push({ index: i, text: line.text.replace(/\r?\n/g, ' ').trim() });
    }
  }

  if (!nonEmpty.length) {
    return { lines: output, source: 'empty' };
  }

  const chunks = splitIntoChunks(nonEmpty);
  let usedProvider = 'gtx';

  for (const chunk of chunks) {
    const payload = chunk.map((c) => c.text).join(LINE_SEP);
    let translatedBlock = '';
    try {
      translatedBlock = await fetchGoogleTranslate(payload, targetLang);
    } catch {
      usedProvider = 'mymemory';
      // Translate smaller batch / fallback via MyMemory
      const fallbackParts = [];
      for (const item of chunk) {
        try {
          fallbackParts.push(await fetchMyMemory(item.text, targetLang));
        } catch {
          fallbackParts.push('');
        }
      }
      translatedBlock = fallbackParts.join(LINE_SEP);
    }

    const splitLines = translatedBlock.replace(/\r\n?/g, '\n').split('\n');
    for (let j = 0; j < chunk.length; j++) {
      const val = (splitLines[j] || '').trim();
      output[chunk[j].index] = val || null;
    }
  }

  // Persist to IndexedDB cache
  if (trackId) {
    await db.saveTranslation(trackId, targetLang, output).catch(() => {});
  }

  return { lines: output, source: usedProvider };
}

/**
 * Interleave original lyric lines with their translations line by line.
 * Each translated line gets the exact same timestamp as its source line
 * so players display both lines together in sync.
 */
export function interleaveLyricsWithTranslation(lines = [], translation = null) {
  const hasTranslation =
    Array.isArray(translation) &&
    translation.length === lines.length &&
    translation.some((tr) => typeof tr === 'string' && tr.trim().length > 0);

  if (!hasTranslation) {
    return { lines, bilingual: false };
  }

  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const orig = lines[i];
    if (!orig) continue;
    const origText = (orig.text || '').trim();
    out.push(orig);

    const transText = typeof translation[i] === 'string' ? translation[i].trim() : '';
    if (transText && transText !== origText) {
      out.push({
        time: orig.time ?? null,
        text: transText
      });
    }
  }
  return { lines: out, bilingual: true };
}
