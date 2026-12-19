import { bus } from '../core/eventBus.js';
import { EqBank } from './dsp/eqNode.js';
import { NormalizerNode } from './dsp/normalizer.js';
import { AudioAnalyser } from './dsp/analyser.js';
import { trackAnalyzer } from './dsp/trackAnalyzer.js';

/**
 * ODINE — Modular Web Audio Engine
 * Signal Chain:
 *   MediaElementSource -> PreGain -> EqBank (10-band) -> Normalizer -> Analyser -> MasterGain -> Destination
 *
 * Future DSP extensions (Reverb, Spatial Panner, AudioWorklet, Dual-Deck Crossfade)
 * can be inserted directly inside `_initGraph()` without touching any UI code.
 */
export class AudioEngine {
  constructor() {
    this.audio = new Audio();
    this.audio.preload = 'metadata';
    this.audio.crossOrigin = 'anonymous';

    /** @type {AudioContext|null} */
    this.ctx = null;
    this.source = null;
    this.preGain = null;
    this.eq = null;
    this.normalizer = null;
    this.analyser = null;
    this.masterGain = null;
    this._currentObjectUrl = null;
    this._rafId = null;
    this._transitionId = 0;
    this._fadeTimer = null;

    this._pendingSettings = {
      volume: 0.82,
      muted: false,
      eqEnabled: true,
      eqGains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      normalize: false
    };

    this._bindElementEvents();
  }

  _initGraph() {
    if (this.ctx) return;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;

    this.ctx = new AudioCtx();
    this.source = this.ctx.createMediaElementSource(this.audio);
    this.preGain = this.ctx.createGain();
    this.preGain.gain.value = 1;

    this.eq = new EqBank(this.ctx);
    this.normalizer = new NormalizerNode(this.ctx);
    this.analyser = new AudioAnalyser(this.ctx);
    this.fadeGain = this.ctx.createGain();
    this.fadeGain.gain.value = 1;
    this.masterGain = this.ctx.createGain();

    this.source.connect(this.preGain);
    this.preGain.connect(this.eq.input);
    this.eq.output.connect(this.normalizer.input);
    this.normalizer.output.connect(this.analyser.node);
    this.analyser.node.connect(this.fadeGain);
    this.fadeGain.connect(this.masterGain);
    this.masterGain.connect(this.ctx.destination);

    // Apply queued settings
    this.setVolume(this._pendingSettings.volume);
    this.setMuted(this._pendingSettings.muted);
    this.setEqEnabled(this._pendingSettings.eqEnabled);
    this.setEqGains(this._pendingSettings.eqGains);
    this.setNormalize(this._pendingSettings.normalize);
  }

  _rampFade(target, durationMs) {
    if (!this.fadeGain || !this.ctx) return Promise.resolve();
    const g = this.fadeGain.gain;
    const now = this.ctx.currentTime;
    const durSec = Math.max(0.02, durationMs / 1000);
    g.cancelScheduledValues(now);
    g.setValueAtTime(Math.max(0.0001, g.value), now);
    g.exponentialRampToValueAtTime(Math.max(0.0001, target), now + durSec);
    return new Promise((resolve) => {
      if (this._fadeTimer) clearTimeout(this._fadeTimer);
      this._fadeTimer = setTimeout(() => {
        this._fadeTimer = null;
        if (target <= 0.001) g.setValueAtTime(0, this.ctx.currentTime);
        resolve();
      }, durationMs);
    });
  }

  _bindElementEvents() {
    this.audio.addEventListener('play', () => {
      this._startRaf();
      bus.emit('audio:play');
    });
    this.audio.addEventListener('pause', () => {
      this._stopRaf();
      bus.emit('audio:pause');
    });
    this.audio.addEventListener('ended', () => {
      this._stopRaf();
      bus.emit('audio:ended');
    });
    this.audio.addEventListener('loadedmetadata', () => {
      bus.emit('audio:loaded', { duration: this.audio.duration || 0 });
    });
    this.audio.addEventListener('timeupdate', () => {
      bus.emit('audio:timeupdate', {
        currentTime: this.audio.currentTime || 0,
        duration: this.audio.duration || 0
      });
    });
    this.audio.addEventListener('error', (err) => {
      this._stopRaf();
      bus.emit('audio:error', err);
    });
  }

  _startRaf() {
    if (this._rafId) return;
    const tick = () => {
      if (!this.audio.paused) {
        bus.emit('audio:timeupdate', {
          currentTime: this.audio.currentTime || 0,
          duration: this.audio.duration || 0
        });
        this._rafId = requestAnimationFrame(tick);
      } else {
        this._rafId = null;
      }
    };
    this._rafId = requestAnimationFrame(tick);
  }

  _stopRaf() {
    if (this._rafId) {
      cancelAnimationFrame(this._rafId);
      this._rafId = null;
    }
  }

  getPlaybackRate() {
    return this.audio.playbackRate || 1;
  }

  /**
   * Temporarily releases the active <audio> source URL so Windows allows
   * FileSystemFileHandle.createWritable() to overwrite the MP3 file in place.
   */
  captureAndReleaseSrc() {
    const snap = {
      time: this.audio.currentTime || 0,
      playing: !this.audio.paused && !this.audio.ended
    };
    this.audio.pause();
    this.audio.removeAttribute('src');
    this.audio.load();
    if (this._currentObjectUrl) {
      URL.revokeObjectURL(this._currentObjectUrl);
      this._currentObjectUrl = null;
    }
    return snap;
  }

  async restoreAfterRelease(blob, snap) {
    if (!blob) return;
    this.loadBlob(blob);
    const targetTime = snap?.time || 0;
    await new Promise((resolve) => {
      const done = () => {
        this.audio.removeEventListener('loadedmetadata', done);
        this.audio.removeEventListener('error', done);
        resolve();
      };
      this.audio.addEventListener('loadedmetadata', done, { once: true });
      this.audio.addEventListener('error', done, { once: true });
      setTimeout(done, 800);
    });
    if (targetTime > 0 && Number.isFinite(targetTime)) {
      try { this.audio.currentTime = targetTime; } catch { /* ignore */ }
    }
    if (snap?.playing) {
      await this.play().catch(() => {});
    }
  }

  loadBlob(blob) {
    if (this._currentObjectUrl) {
      URL.revokeObjectURL(this._currentObjectUrl);
    }
    this._currentObjectUrl = URL.createObjectURL(blob);
    this.audio.src = this._currentObjectUrl;
    this.audio.load();
  }

  /**
   * Classy hi-fi fade-out -> swap track -> fade-in transition.
   * Guarded by a monotonic transitionId so rapid track skipping stays glitch-free.
   */
  async transitionToBlob(blob, { autoplay = true, fadeOutMs = 110, fadeInMs = 220 } = {}) {
    const nowMs = performance.now();
    const isRapidSkip = Boolean(this._lastTransitionMs && (nowMs - this._lastTransitionMs) < 420);
    this._lastTransitionMs = nowMs;

    const effFadeOut = isRapidSkip ? 0 : fadeOutMs;
    const effFadeIn = isRapidSkip ? 140 : fadeInMs;

    const tid = ++this._transitionId;
    this._initGraph();
    if (this.ctx && this.ctx.state === 'suspended') {
      await this.ctx.resume().catch(() => {});
    }

    const wasPlaying = !this.audio.paused && !this.audio.ended && this.audio.currentTime > 0;
    if (wasPlaying && effFadeOut > 0 && this.fadeGain && this.ctx && !this._pendingSettings.muted) {
      await this._rampFade(0.0001, effFadeOut);
      if (tid !== this._transitionId) return false;
    }

    this.audio.pause();
    this.loadBlob(blob);

    if (!autoplay) {
      if (this.fadeGain && this.ctx) {
        this.fadeGain.gain.cancelScheduledValues(this.ctx.currentTime);
        this.fadeGain.gain.setValueAtTime(1, this.ctx.currentTime);
      }
      return true;
    }

    if (this.fadeGain && this.ctx) {
      const now = this.ctx.currentTime;
      this.fadeGain.gain.cancelScheduledValues(now);
      this.fadeGain.gain.setValueAtTime(0.0001, now);
    }

    try {
      await this.audio.play();
    } catch {
      if (this.fadeGain && this.ctx) {
        this.fadeGain.gain.setValueAtTime(1, this.ctx.currentTime);
      }
      return false;
    }

    if (tid !== this._transitionId) return false;
    await this._rampFade(1, effFadeIn);
    return true;
  }

  async play({ fadeInMs = 180 } = {}) {
    const tid = ++this._transitionId;
    this._initGraph();
    if (this.ctx && this.ctx.state === 'suspended') {
      await this.ctx.resume().catch(() => {});
    }
    if (this.fadeGain && this.ctx && !this._pendingSettings.muted) {
      const now = this.ctx.currentTime;
      this.fadeGain.gain.cancelScheduledValues(now);
      this.fadeGain.gain.setValueAtTime(0.0001, now);
    }
    const res = await this.audio.play();
    if (tid === this._transitionId && this.fadeGain && this.ctx) {
      this._rampFade(1, fadeInMs);
    }
    return res;
  }

  async pause({ fadeOutMs = 150 } = {}) {
    const tid = ++this._transitionId;
    if (!this.audio.paused && this.fadeGain && this.ctx && !this._pendingSettings.muted) {
      await this._rampFade(0.0001, fadeOutMs);
      if (tid !== this._transitionId) return;
    }
    this.audio.pause();
    if (this.fadeGain && this.ctx) {
      this.fadeGain.gain.cancelScheduledValues(this.ctx.currentTime);
      this.fadeGain.gain.setValueAtTime(1, this.ctx.currentTime);
    }
  }

  seek(seconds) {
    if (!Number.isFinite(seconds)) return;
    const max = Number.isFinite(this.audio.duration) ? this.audio.duration : seconds;
    this.audio.currentTime = Math.max(0, Math.min(seconds, max));
    bus.emit('audio:timeupdate', {
      currentTime: this.audio.currentTime,
      duration: this.audio.duration || 0
    });
  }

  setVolume(val) {
    const v = Math.max(0, Math.min(1, Number(val)));
    this._pendingSettings.volume = v;
    this.audio.volume = v;
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(this._pendingSettings.muted ? 0 : 1, this.ctx.currentTime, 0.02);
    }
  }

  setMuted(muted) {
    this._pendingSettings.muted = Boolean(muted);
    this.audio.muted = this._pendingSettings.muted;
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(this._pendingSettings.muted ? 0 : 1, this.ctx.currentTime, 0.02);
    }
  }

  setEqEnabled(enabled) {
    this._pendingSettings.eqEnabled = Boolean(enabled);
    if (this.eq) this.eq.setEnabled(enabled);
  }

  setEqGains(gains) {
    this._pendingSettings.eqGains = [...gains];
    if (this.eq) this.eq.setAllGains(gains);
  }

  setEqBand(index, gainDb) {
    this._pendingSettings.eqGains[index] = gainDb;
    if (this.eq) this.eq.setBandGain(index, gainDb);
  }

  setNormalize(enabled) {
    this._pendingSettings.normalize = Boolean(enabled);
    if (this.normalizer) this.normalizer.setEnabled(enabled);
  }

  setPlaybackRate(rate) {
    const r = Math.max(0.5, Math.min(2.5, Number(rate) || 1));
    this.audio.playbackRate = r;
  }

  getFrequencyBins() {
    return this.analyser ? this.analyser.getFrequencyBins() : null;
  }

  /**
   * Average normalized energy (0..1) from live frequency bins — used by the Smart Crossfader.
   */
  getEnergyLevel() {
    const bins = this.getFrequencyBins();
    if (!bins || !bins.length) return 0.5;
    let sum = 0;
    const len = Math.min(bins.length, 48);
    for (let i = 0; i < len; i++) sum += bins[i];
    return Math.max(0, Math.min(1, (sum / len) / 255));
  }

  /**
   * Smart Crossfade: dynamically shapes fade-out time based on analyzed track profile
   * (when available from the progressive Web Audio analyzer) or live FFT outro energy.
   * Quiet outros transition swiftly; loud endings receive a smooth longer exponential taper.
   */
  getSmartFadeMs(configuredSeconds = 0, trackId = null) {
    const baseSec = Math.max(0, Math.min(12, Number(configuredSeconds) || 0));
    if (baseSec <= 0) return { fadeOutMs: 110, fadeInMs: 220 };
    const profile = trackId ? trackAnalyzer.getProfile(trackId) : null;
    const energy = profile ? profile.energy : this.getEnergyLevel();
    const factor = energy < 0.16 ? 0.48 : (energy < 0.36 ? 0.78 : 1.0);
    return {
      fadeOutMs: Math.round(baseSec * 1000 * factor),
      fadeInMs: Math.round(Math.min(baseSec, 4.5) * 520)
    };
  }

  enqueueAnalysis(trackId, sourceOrGetter) {
    trackAnalyzer.enqueue(trackId, sourceOrGetter);
  }

  analyzeTrackNow(trackId, source) {
    return trackAnalyzer.analyzeNow(trackId, source);
  }

  getTrackProfile(trackId) {
    return trackAnalyzer.getProfile(trackId);
  }

  getAnalyzerStats() {
    return trackAnalyzer.getStats();
  }

  setAnalyzerEnabled(enabled) {
    trackAnalyzer.setEnabled(enabled);
  }

  clearAnalyzerCache() {
    trackAnalyzer.clearCache();
  }

  getSampleRate() {
    return this.ctx ? this.ctx.sampleRate : 48000;
  }
}

export const audioEngine = new AudioEngine();
