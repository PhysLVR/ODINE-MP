import { formatLrcTimestamp } from '../core/utils.js';

/**
 * ODINE — Lyrics Parser & Serializer
 * Supports:
 *  - Standard LRC: [mm:ss.xx] line text
 *  - Enhanced LRC: [mm:ss.xx] <mm:ss.xx>word <mm:ss.xx>word
 *  - Multiple timestamps per line: [00:12.00][01:24.00] Chorus line
 *  - Global [offset:+/-ms] tag
 *  - SYLT frame array input: [{ time: sec, text: string }]
 *  - Plain unsynced text fallback
 */

const LINE_TIME_RE = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
const OFFSET_RE = /^\[offset:\s*([+-]?\d+)\s*\]$/i;
const META_RE = /^\[(ar|ti|al|by|re|ve|length|id):(.*)\]$/i;
const WORD_TIME_RE = /<(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?>([^<]*)/g;

function parseTimeParts(minStr, secStr, fracStr = '0') {
  const mins = Number(minStr) || 0;
  const secs = Number(secStr) || 0;
  const frac = fracStr.padEnd(3, '0').slice(0, 3);
  return mins * 60 + secs + Number(frac) / 1000;
}

export function parseLyrics(rawInput, source = 'unknown') {
  if (!rawInput) return null;

  // Already a SYLT array from binary tag parser
  if (Array.isArray(rawInput)) {
    const lines = rawInput
      .filter((item) => item && typeof item.text === 'string' && item.text.trim())
      .map((item) => ({
        time: Math.max(0, Number(item.time) || 0),
        text: item.text.trim(),
        words: null
      }))
      .sort((a, b) => a.time - b.time);
    if (!lines.length) return null;
    return {
      format: 'synced',
      source: source || 'embedded-sylt',
      offsetMs: 0,
      meta: {},
      lines
    };
  }

  const text = String(rawInput).replace(/\r\n?/g, '\n').trim();
  if (!text) return null;

  const rawLines = text.split('\n');
  const timedLines = [];
  const plainLines = [];
  const meta = {};
  let offsetMs = 0;

  for (const line of rawLines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    const offsetMatch = trimmed.match(OFFSET_RE);
    if (offsetMatch) {
      offsetMs = parseInt(offsetMatch[1], 10) || 0;
      continue;
    }

    const metaMatch = trimmed.match(META_RE);
    if (metaMatch) {
      meta[metaMatch[1].toLowerCase()] = metaMatch[2].trim();
      continue;
    }

    LINE_TIME_RE.lastIndex = 0;
    const timestamps = [];
    let match;
    let lastEnd = 0;
    while ((match = LINE_TIME_RE.exec(trimmed)) !== null) {
      timestamps.push(parseTimeParts(match[1], match[2], match[3]));
      lastEnd = match.index + match[0].length;
    }

    if (timestamps.length > 0) {
      const content = trimmed.slice(lastEnd).trim();
      // Check Enhanced LRC word timing
      WORD_TIME_RE.lastIndex = 0;
      const words = [];
      let wMatch;
      let cleanText = content;
      while ((wMatch = WORD_TIME_RE.exec(content)) !== null) {
        words.push({
          time: parseTimeParts(wMatch[1], wMatch[2], wMatch[3]),
          text: wMatch[4]
        });
      }
      if (words.length > 0) {
        cleanText = words.map((w) => w.text).join('').trim();
      }
      for (const t of timestamps) {
        timedLines.push({
          time: t,
          text: cleanText,
          words: words.length > 0 ? words : null
        });
      }
    } else {
      plainLines.push({ time: null, text: trimmed, words: null });
    }
  }

  if (timedLines.length > 0) {
    timedLines.sort((a, b) => a.time - b.time);
    return {
      format: timedLines.some((l) => l.words) ? 'enhanced' : 'synced',
      source,
      offsetMs,
      meta,
      lines: timedLines
    };
  }

  if (plainLines.length > 0) {
    return {
      format: 'plain',
      source,
      offsetMs: 0,
      meta,
      lines: plainLines
    };
  }

  return null;
}

/**
 * Serialize parsed lyrics lines back to standard LRC text.
 */
export function serializeToLrc(lines = [], meta = {}) {
  const out = [];
  if (meta.title) out.push(`[ti:${meta.title}]`);
  if (meta.artist) out.push(`[ar:${meta.artist}]`);
  if (meta.album) out.push(`[al:${meta.album}]`);
  if (out.length) out.push('');

  for (const line of lines) {
    const text = (line.text || '').trim();
    if (!text) continue;
    if (line.time !== null && Number.isFinite(line.time)) {
      out.push(`${formatLrcTimestamp(line.time)}${text}`);
    } else {
      out.push(text);
    }
  }
  return out.join('\n');
}

/**
 * Binary search for active lyric index at playback time.
 */
export function findActiveLineIndex(lines, timeSec) {
  if (!lines || !lines.length) return -1;
  let lo = 0;
  let hi = lines.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const t = lines[mid].time;
    if (t !== null && t <= timeSec) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}
