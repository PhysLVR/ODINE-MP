import { store } from '../core/store.js';
import { bus } from '../core/eventBus.js';
import { findActiveLineIndex } from './parser.js';

/**
 * ODINE — High-Precision Lyrics Sync Controller
 * Uses binary search + offset adjustment and canonical musical-gap detection.
 */

const FADE_OUT_LEAD = 0.95; // fade out gracefully before the next vocal line arrives
const INTRO_MIN_DURATION = 4.5;
const INTRO_APPEAR_DELAY = 1.6;
const BLANK_MIN_GAP = 4.2;
const BLANK_APPEAR_DELAY = 2.2;
const LONG_GAP_THRESHOLD = 10.5;
const LONG_GAP_APPEAR_DELAY = 6.0;

// Matches musical notes, music emojis, symbols, variation selectors & divider punctuation
const MUSIC_SYMBOLS_RE = /[\s\u200B-\u200D\uFEFF\uFE0E\uFE0F♪♫♬♩♭♮♯🎵🎶🎼🎧🎤🎙️🎹🎸🥁🎷🎺🎻🪕🪗🪘•·…—–\-~*_()[\]{}|/\\]+/gu;
// Matches common standalone instrumental cue labels with no actual lyric words
const INSTRUMENTAL_LABEL_RE = /^[\s(\[{]*(?:instrumental|music|intro|outro|interlude|solo|guitar\s+solo|piano\s+solo|beat|break|موزیک|اینسترومنتال|بی‌کلام|بی\s*کلام)[\s)\]}]*$/i;

export function isBlankLyricLine(line) {
  if (!line || typeof line.text !== 'string') return true;
  const trimmed = line.text.trim();
  if (!trimmed) return true;
  if (INSTRUMENTAL_LABEL_RE.test(trimmed)) return true;
  const withoutMusicSymbols = trimmed.replace(MUSIC_SYMBOLS_RE, '');
  return !withoutMusicSymbols;
}

/**
 * Single source of truth for musical / instrumental gaps.
 * Rules:
 * 1. Consecutive empty / music-icon-only timestamped lines collapse into ONE musical gap.
 * 2. A blank or music-icon-only line marks a vocal-free gap (>= 3.2s) with delayed reveal (~1.85s).
 * 3. Long intros before the first lyric (>= 4.2s) form an intro gap.
 * 4. Long spans between two non-empty lines with NO empty timestamp (>= 7.0s) form an interlude gap (~4.2s delay).
 */
export function computeMusicalGaps(lines, totalDuration = 0) {
  if (!Array.isArray(lines) || !lines.length) return [];

  const gaps = [];
  let i = 0;

  // Walk through lines and collapse blank runs vs. detect long inter-line gaps
  while (i < lines.length) {
    const line = lines[i];

    // Case A: Intro before the very first line (when first line is non-blank & late)
    if (i === 0 && !isBlankLyricLine(line) && line.time != null && line.time >= INTRO_MIN_DURATION) {
      const appearAt = INTRO_APPEAR_DELAY;
      const hideAt = line.time - FADE_OUT_LEAD;
      if (hideAt > appearAt + 0.6) {
        gaps.push({
          id: 'gap-intro',
          anchorLineIdx: -1,
          start: 0,
          end: line.time,
          appearAt,
          hideAt,
          isBlankSpan: false
        });
      }
    }

    // Case B: One or more consecutive empty timestamped lines -> single musical gap
    if (isBlankLyricLine(line)) {
      const runStartIdx = i;
      const anchorLineIdx = runStartIdx - 1; // -1 if leading blank(s)
      while (i < lines.length && isBlankLyricLine(lines[i])) {
        i++;
      }
      const nextNonBlankIdx = i < lines.length ? i : -1;
      const firstBlankTime = lines[runStartIdx]?.time;
      const endTime = nextNonBlankIdx >= 0
        ? lines[nextNonBlankIdx]?.time
        : (totalDuration > 0 ? totalDuration : null);

      if (firstBlankTime != null && endTime != null) {
        const span = endTime - firstBlankTime;
        // Include leading intro before first blank if this is at index 0
        const effectiveStart = anchorLineIdx === -1 ? 0 : firstBlankTime;
        const effectiveSpan = endTime - effectiveStart;

        if (effectiveSpan >= BLANK_MIN_GAP || span >= BLANK_MIN_GAP) {
          const appearAt = anchorLineIdx === -1
            ? Math.min(INTRO_APPEAR_DELAY, Math.max(0.25, firstBlankTime))
            : firstBlankTime + BLANK_APPEAR_DELAY;
          const hideAt = nextNonBlankIdx >= 0 ? endTime - FADE_OUT_LEAD : endTime - 0.5;
          if (hideAt > appearAt + 0.5) {
            gaps.push({
              id: `gap-blank-${runStartIdx}`,
              anchorLineIdx,
              start: effectiveStart,
              end: endTime,
              appearAt,
              hideAt,
              isBlankSpan: true
            });
          }
        }
      }
      continue;
    }

    // Case C: Two consecutive non-blank lines with a long vocal-free gap between them
    const next = lines[i + 1];
    if (next && !isBlankLyricLine(next) && line.time != null && next.time != null) {
      const gap = next.time - line.time;
      if (gap >= LONG_GAP_THRESHOLD) {
        const wordCount = (line.text || '').trim().split(/\s+/).filter(Boolean).length;
        const dynamicDelay = Math.max(LONG_GAP_APPEAR_DELAY, Math.min(9.0, 2.8 + wordCount * 0.48));
        const appearAt = line.time + dynamicDelay;
        const hideAt = next.time - FADE_OUT_LEAD;
        if (hideAt - appearAt >= 1.2) {
          gaps.push({
            id: `gap-long-${i}`,
            anchorLineIdx: i,
            start: line.time,
            end: next.time,
            appearAt,
            hideAt,
            isBlankSpan: false
          });
        }
      }
    }

    i++;
  }

  return gaps;
}

export class LyricsController {
  constructor() {
    this._lastIndex = -1;
    this._lastWordKey = '';
    this._lastInterludeKey = '';
    this._gaps = [];
    this._cachedLyricsRef = null;
    this._cachedDuration = 0;

    bus.on('audio:timeupdate', ({ currentTime }) => this.sync(currentTime));
    bus.on('state:lyrics', () => {
      this._lastIndex = -1;
      this._lastWordKey = '';
      this._lastInterludeKey = '';
      this._cachedLyricsRef = null;
      this.sync(store.get('currentTime'));
    });
    bus.on('audio:loaded', ({ duration }) => {
      this._cachedDuration = duration || 0;
      this._cachedLyricsRef = null;
      this.sync(store.get('currentTime'));
    });
    bus.on('settings:changed', () => {
      this.sync(store.get('currentTime'));
    });
  }

  _ensureGaps(lyrics) {
    const dur = store.get('duration') || this._cachedDuration || 0;
    if (this._cachedLyricsRef !== lyrics || Math.abs(this._cachedDuration - dur) > 0.5) {
      this._cachedLyricsRef = lyrics;
      this._cachedDuration = dur;
      this._gaps = lyrics && lyrics.format !== 'plain'
        ? computeMusicalGaps(lyrics.lines, dur)
        : [];
    }
    return this._gaps;
  }

  _emitInterlude(active, gapId, anchorIndex) {
    const key = `${active ? 1 : 0}:${gapId || ''}:${anchorIndex}`;
    if (key !== this._lastInterludeKey) {
      this._lastInterludeKey = key;
      bus.emit('lyrics:interlude', { active, gapId: gapId || null, anchorIndex });
    }
  }

  sync(currentTime) {
    const lyrics = store.get('lyrics');
    if (!lyrics || lyrics.format === 'plain' || !lyrics.lines.length) {
      if (this._lastIndex !== -1) {
        this._lastIndex = -1;
        store.set('activeLyricIndex', -1);
      }
      this._emitInterlude(false, null, -1);
      return;
    }

    const userOffset = (store.get('settings').lyricOffsetMs || 0) / 1000;
    const fileOffset = (lyrics.offsetMs || 0) / 1000;
    const effectiveTime = currentTime + userOffset + fileOffset;

    const lines = lyrics.lines;
    const idx = findActiveLineIndex(lines, effectiveTime);
    if (idx !== this._lastIndex) {
      this._lastIndex = idx;
      store.set('activeLyricIndex', idx);
      bus.emit('lyrics:linechange', { index: idx, line: lines[idx] || null });
    }

    // Match active musical gap (delayed reveal + graceful pre-lyric fade-out)
    const gaps = this._ensureGaps(lyrics);
    let activeGap = null;
    for (let g = 0; g < gaps.length; g++) {
      const gap = gaps[g];
      if (effectiveTime >= gap.appearAt && effectiveTime < gap.hideAt) {
        activeGap = gap;
        break;
      }
    }
    this._emitInterlude(!!activeGap, activeGap?.id ?? null, activeGap?.anchorLineIdx ?? -1);

    // Enhanced LRC word-by-word highlight
    if (idx >= 0 && !isBlankLyricLine(lines[idx]) && lines[idx]?.words) {
      const words = lines[idx].words;
      let wIdx = -1;
      for (let i = 0; i < words.length; i++) {
        if (words[i].time <= effectiveTime) wIdx = i;
        else break;
      }
      const key = `${idx}:${wIdx}`;
      if (key !== this._lastWordKey) {
        this._lastWordKey = key;
        bus.emit('lyrics:wordchange', { lineIndex: idx, wordIndex: wIdx });
      }
    }
  }
}
