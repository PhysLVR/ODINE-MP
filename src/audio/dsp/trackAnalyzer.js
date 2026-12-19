import { bus } from '../../core/eventBus.js';

/**
 * ODINE — Progressive Web Audio Track Analyzer
 * Lightweight, zero-dependency background DSP analyzer using native Web Audio API.
 * Computes BPM (onset autocorrelation), RMS energy, intro/outro timestamps, and a
 * compact 48-sample waveform envelope per track, persisted in localStorage.
 */

const CACHE_KEY = 'odine_audio_profiles_v1';
const MAX_CACHED_PROFILES = 600;
const WAVEFORM_POINTS = 48;
// Phones: decode audio at a low sample rate in mono so full-file decode is
// ~8x cheaper (less RAM and CPU heat). Features only need coarse energy.
const ANALYSIS_SAMPLE_RATE = 11025;
const MAX_QUEUE = 2;
const IS_MOBILE =
  typeof navigator !== 'undefined' &&
  /android|iphone|ipad|ipod|mobile/i.test(navigator.userAgent || '');

class TrackAnalyzer {
  constructor() {
    /** @type {Map<string, object>} */
    this.profiles = new Map();
    /** @type {Array<{trackId: string, getSource: () => (Blob|ArrayBuffer|string|null)}>} */
    this._queue = [];
    this._queuedIds = new Set();
    this._running = false;
    this._enabled = true;
    /** @type {AudioContext|null} */
    this._decodeCtx = null;

    this._loadCache();
  }

  _loadCache() {
    try {
      const raw = localStorage.getItem(CACHE_KEY);
      if (!raw) return;
      const obj = JSON.parse(raw);
      if (!obj || typeof obj !== 'object') return;
      for (const [id, prof] of Object.entries(obj)) {
        if (prof && typeof prof === 'object') this.profiles.set(id, prof);
      }
    } catch {
      // Ignore corrupt cache
    }
  }

  _saveCache() {
    try {
      const entries = Array.from(this.profiles.entries()).slice(-MAX_CACHED_PROFILES);
      const obj = {};
      for (const [id, prof] of entries) obj[id] = prof;
      localStorage.setItem(CACHE_KEY, JSON.stringify(obj));
    } catch {
      // Quota full — fail silently
    }
  }

  _getDecodeCtx() {
    if (this._decodeCtx) return this._decodeCtx;
    // OfflineAudioContext does not open the audio output device and lets us
    // pick a low resample rate. decodeAudioData resamples to that rate.
    const OfflineCtx =
      window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (OfflineCtx) {
      this._decodeCtx = new OfflineCtx(1, 1, ANALYSIS_SAMPLE_RATE);
      return this._decodeCtx;
    }
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;
    this._decodeCtx = new AudioCtx();
    return this._decodeCtx;
  }

  setEnabled(enabled) {
    this._enabled = Boolean(enabled);
    if (this._enabled) this._scheduleNext();
  }

  isEnabled() {
    return this._enabled;
  }

  getProfile(trackId) {
    if (!trackId) return null;
    return this.profiles.get(trackId) || null;
  }

  getStats() {
    return {
      analyzed: this.profiles.size,
      queued: this._queue.length,
      running: this._running
    };
  }

  clearCache() {
    this.profiles.clear();
    try {
      localStorage.removeItem(CACHE_KEY);
    } catch {}
    bus.emit('analyzer:updated', this.getStats());
  }

  /**
   * Enqueue a track for progressive background analysis.
   * `sourceOrGetter` can be a Blob, ArrayBuffer, URL string, or lazy getter function.
   */
  enqueue(trackId, sourceOrGetter) {
    if (!trackId || this.profiles.has(trackId) || this._queuedIds.has(trackId)) return;
    const getSource = typeof sourceOrGetter === 'function'
      ? sourceOrGetter
      : () => sourceOrGetter;
    // Drop stale jobs when the user skips tracks quickly, so the analyzer
    // never piles up work and keeps the phone busy.
    while (this._queue.length >= MAX_QUEUE) {
      const dropped = this._queue.shift();
      if (dropped) this._queuedIds.delete(dropped.trackId);
    }
    this._queuedIds.add(trackId);
    this._queue.push({ trackId, getSource });
    bus.emit('analyzer:updated', this.getStats());
    this._scheduleNext();
  }

  /**
   * Immediately analyze a track source (e.g. when playback begins) and return its profile.
   */
  async analyzeNow(trackId, source) {
    if (!trackId) return null;
    const cached = this.profiles.get(trackId);
    if (cached) return cached;
    if (!source) return null;
    try {
      const profile = await this._decodeAndAnalyze(source);
      if (!profile) return null;
      this.profiles.set(trackId, profile);
      this._queuedIds.delete(trackId);
      this._saveCache();
      bus.emit('track:analyzed', { trackId, profile });
      bus.emit('analyzer:updated', this.getStats());
      return profile;
    } catch {
      this._queuedIds.delete(trackId);
      return null;
    }
  }

  _scheduleNext() {
    if (!this._enabled || this._running || this._queue.length === 0) return;
    const run = () => {
      if (!this._enabled || this._running || this._queue.length === 0) return;
      // Do not burn CPU while the app is in the background (installed PWA)
      if (typeof document !== 'undefined' && document.hidden) {
        setTimeout(() => this._scheduleNext(), 2000);
        return;
      }
      this._processOne();
    };
    if (typeof requestIdleCallback === 'function') {
      requestIdleCallback(run, { timeout: 2500 });
    } else {
      setTimeout(run, 320);
    }
  }

  async _processOne() {
    const job = this._queue.shift();
    if (!job) return;
    this._running = true;
    bus.emit('analyzer:updated', this.getStats());
    try {
      if (!this.profiles.has(job.trackId)) {
        const src = await job.getSource();
        if (src) {
          const profile = await this._decodeAndAnalyze(src);
          if (profile) {
            this.profiles.set(job.trackId, profile);
            this._saveCache();
            bus.emit('track:analyzed', { trackId: job.trackId, profile });
          }
        }
      }
    } catch {
      // Skip unreadable tracks quietly
    } finally {
      this._queuedIds.delete(job.trackId);
      this._running = false;
      bus.emit('analyzer:updated', this.getStats());
      if (this._queue.length > 0 && this._enabled) {
        setTimeout(() => this._scheduleNext(), IS_MOBILE ? 1200 : 450);
      }
    }
  }

  async _decodeAndAnalyze(source) {
    const ctx = this._getDecodeCtx();
    if (!ctx) return null;

    let arrayBuf = null;
    if (source instanceof ArrayBuffer) {
      arrayBuf = source.slice(0);
    } else if (source instanceof Blob) {
      arrayBuf = await source.arrayBuffer();
    } else if (typeof source === 'string') {
      const res = await fetch(source);
      if (!res.ok) return null;
      arrayBuf = await res.arrayBuffer();
    } else {
      return null;
    }

    if (!arrayBuf || arrayBuf.byteLength < 1024) return null;
    const audioBuf = await ctx.decodeAudioData(arrayBuf);
    return this._extractFeatures(audioBuf);
  }

  /**
   * Computes RMS energy envelope, intro/outro timestamps, 48-point waveform,
   * and BPM via half-wave-rectified onset-flux autocorrelation.
   */
  _extractFeatures(audioBuf) {
    const sr = audioBuf.sampleRate;
    const duration = audioBuf.duration || 0;
    const ch0 = audioBuf.getChannelData(0);
    const ch1 = audioBuf.numberOfChannels > 1 ? audioBuf.getChannelData(1) : null;
    const total = ch0.length;
    if (!total || duration < 4) return null;

    // Frame energy envelope at ~43 fps (hop = 1024 @ 44.1kHz)
    const hop = Math.max(512, Math.round(sr / 43));
    const numFrames = Math.floor(total / hop);
    if (numFrames < 64) return null;

    const rms = new Float32Array(numFrames);
    let maxRms = 0;
    let rmsSum = 0;

    for (let f = 0; f < numFrames; f++) {
      const start = f * hop;
      let acc = 0;
      const step = 4; // downsample 4x for fast non-blocking CPU analysis
      let count = 0;
      for (let i = start; i < start + hop && i < total; i += step) {
        const s = ch1 ? (ch0[i] + ch1[i]) * 0.5 : ch0[i];
        acc += s * s;
        count++;
      }
      const val = count ? Math.sqrt(acc / count) : 0;
      rms[f] = val;
      if (val > maxRms) maxRms = val;
      rmsSum += val;
    }

    const avgRms = rmsSum / numFrames;
    const normDiv = Math.max(0.0001, maxRms);
    const energy = Math.max(0, Math.min(1, avgRms / Math.max(0.0001, normDiv * 0.65)));

    // Intro / Outro threshold detection (12% of track peak)
    const thr = maxRms * 0.12;
    let introFrame = 0;
    for (let f = 0; f < numFrames; f++) {
      if (rms[f] > thr) {
        introFrame = f;
        break;
      }
    }
    let outroFrame = numFrames - 1;
    for (let f = numFrames - 1; f >= Math.floor(numFrames * 0.55); f--) {
      if (rms[f] > thr) {
        outroFrame = f;
        break;
      }
    }
    const fps = sr / hop;
    const introSec = Number((introFrame / fps).toFixed(2));
    const outroSec = Number(Math.max(introSec + 1, outroFrame / fps).toFixed(2));

    // Compact 48-point normalized waveform
    const waveform = [];
    const block = numFrames / WAVEFORM_POINTS;
    for (let i = 0; i < WAVEFORM_POINTS; i++) {
      const s0 = Math.floor(i * block);
      const s1 = Math.max(s0 + 1, Math.min(numFrames, Math.floor((i + 1) * block)));
      let peak = 0;
      for (let f = s0; f < s1; f++) {
        if (rms[f] > peak) peak = rms[f];
      }
      waveform.push(Number((peak / normDiv).toFixed(3)));
    }

    // BPM estimation via onset-flux autocorrelation on up to 60s around track middle
    const bpm = this._estimateBpm(rms, fps);

    return {
      bpm,
      energy: Number(energy.toFixed(3)),
      introSec,
      outroSec,
      duration: Number(duration.toFixed(2)),
      waveform,
      ts: Date.now()
    };
  }

  _estimateBpm(rms, fps) {
    const windowFrames = Math.min(rms.length, Math.round(fps * 60));
    const start = Math.max(0, Math.floor((rms.length - windowFrames) * 0.5));
    const flux = new Float32Array(windowFrames);
    for (let i = 1; i < windowFrames; i++) {
      const diff = rms[start + i] - rms[start + i - 1];
      flux[i] = diff > 0 ? diff : 0;
    }

    const minLag = Math.max(2, Math.floor((fps * 60) / 185)); // 185 BPM
    const maxLag = Math.min(windowFrames - 2, Math.ceil((fps * 60) / 65)); // 65 BPM
    if (maxLag <= minLag) return 0;

    let bestLag = minLag;
    let bestScore = -1;
    for (let lag = minLag; lag <= maxLag; lag++) {
      let score = 0;
      const limit = windowFrames - lag;
      for (let i = 0; i < limit; i++) {
        score += flux[i] * flux[i + lag];
      }
      if (score > bestScore) {
        bestScore = score;
        bestLag = lag;
      }
    }

    let bpm = (fps * 60) / bestLag;
    while (bpm < 70) bpm *= 2;
    while (bpm > 175) bpm *= 0.5;
    return Math.round(bpm);
  }
}

export const trackAnalyzer = new TrackAnalyzer();
