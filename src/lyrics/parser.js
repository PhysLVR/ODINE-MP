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

// Leading metadata / credit lines commonly injected at the start of NetEase/QQ/LRCLIB lyrics
const LEADING_CREDIT_RE = /^(?:作[词詞]|词|詞|作曲|曲|编曲|編曲|制作人?|製作人?|监制|監製|出品人?|混音师?|混音|母带师?|母帶师?|母带|母帶|录音师?|錄音师?|录音|錄音|和声编写?|和聲編寫?|和声|和聲|合声|合聲|配唱制作人?|配唱|音乐总监|音樂總監|声音设计|聲音設計|音频编辑|吉他|电吉他|木吉他|贝斯|贝司|鼓|钢琴|鋼琴|键盘|鍵盤|弦乐|弦樂|萨克斯|统筹|統籌|企划|企劃|发行|發行|唱片|OP|SP|歌词|歌詞|演唱|原唱|翻唱|歌手|艺人|藝人|歌名|专辑|專輯|词曲|詞曲|词\/曲|LRC|Synced\s+by|Lyrics?\s*(?:by)?|Lyricist|Written\s+by|Words?\s*(?:by)?|Composed\s+by|Composer|Music\s+by|Produced\s+by|Producer|Executive\s+Producer|Co-?Producer|Mixed\s+by|Mixing|Mastered\s+by|Mastering|Arranged\s+by|Arranger|Arrangement|Recorded\s+by|Recording|Engineer|Engineered\s+by|Vocals?\s*(?:by)?|Artist|Title|Album|Credit(?:s)?|Source|شاعر|ترانه\s*سرا|آهنگساز|تنظیم(?:\s*کننده)?|میکس(?:\s*و\s*مستر)?|مسترینگ|مستر|خواننده|تهیه\s*کننده|ضبط)\s*[:：]/i;

const MAX_LEADING_CREDIT_SCAN = 16;

function stripLeadingCreditLines(lines) {
  if (!Array.isArray(lines) || !lines.length) return lines;
  let start = 0;
  const limit = Math.min(lines.length, MAX_LEADING_CREDIT_SCAN);
  while (start < limit) {
    const txt = (lines[start]?.text || '').trim();
    if (!txt) {
      start++;
      continue;
    }
    if (LEADING_CREDIT_RE.test(txt)) {
      start++;
      continue;
    }
    break;
  }
  return start > 0 ? lines.slice(start) : lines;
}

export function parseLyrics(rawInput, source = 'unknown') {
  if (!rawInput) return null;

  // Already a SYLT array from binary tag parser
  if (Array.isArray(rawInput)) {
    let lines = rawInput
      .filter((item) => item && typeof item.text === 'string' && item.text.trim())
      .map((item) => ({
        time: Math.max(0, Number(item.time) || 0),
        text: item.text.trim(),
        words: null
      }))
      .sort((a, b) => a.time - b.time);
    lines = stripLeadingCreditLines(lines);
    if (!lines.length) return null;
    return {
      format: 'synced',
      source: source || 'embedded-sylt',
      offsetMs: 0,
      meta: {},
      lines
    };
  }

  const text = String(rawInput).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
  if (!text) return null;

  // Handle JSON-serialized SYLT arrays (e.g. legacy IndexedDB entries or embedded JSON tags)
  if (text.startsWith('[') && text.endsWith(']')) {
    try {
      const maybeJson = JSON.parse(text);
      if (
        Array.isArray(maybeJson) &&
        maybeJson.some((item) => item && typeof item === 'object' && typeof item.text === 'string' && Number.isFinite(Number(item.time)))
      ) {
        return parseLyrics(maybeJson, source || 'embedded-sylt');
      }
    } catch {
      /* not valid JSON, fall through to LRC / plain parsing */
    }
  }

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
    const cleanedTimed = stripLeadingCreditLines(timedLines);
    if (cleanedTimed.length > 0) {
      return {
        format: cleanedTimed.some((l) => l.words) ? 'enhanced' : 'synced',
        source,
        offsetMs,
        meta,
        lines: cleanedTimed
      };
    }
  }

  if (plainLines.length > 0) {
    const cleanedPlain = stripLeadingCreditLines(plainLines);
    if (cleanedPlain.length > 0) {
      return {
        format: 'plain',
        source,
        offsetMs: 0,
        meta,
        lines: cleanedPlain
      };
    }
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
  // When consecutive lines share the exact same timestamp (e.g. bilingual
  // original + translation), anchor to the first line of that group so the
  // entire pair highlights and scrolls together.
  if (ans > 0 && lines[ans].time !== null) {
    const targetTime = lines[ans].time;
    while (
      ans > 0 &&
      lines[ans - 1].time !== null &&
      Math.abs(lines[ans - 1].time - targetTime) < 0.02
    ) {
      ans--;
    }
  }
  return ans;
}
