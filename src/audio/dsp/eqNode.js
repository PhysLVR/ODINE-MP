/**
 * ODINE DSP — 10-Band Peaking Equalizer Bank
 * Pluggable node graph module: connect(input, output).
 */

export const EQ_FREQUENCIES = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];

export const EQ_PRESETS = {
  flat:      [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  warm:      [2.5, 2, 1.5, 0.5, 0, -0.5, -1, -0.5, 0, 0.5],
  bass:      [5.5, 4.5, 3, 1.5, 0, -0.5, 0, 0.5, 1, 1],
  vocal:     [-1.5, -1, -0.5, 1, 2.5, 3.5, 3, 1.5, 0, -0.5],
  classical: [0, 0, 0, 0, 0, 0, -1, -1.5, 1, 2],
  lateNight: [3, 2, 0.5, 0, -0.5, 0, 0.5, -1, -2, -2.5]
};

export class EqBank {
  /** @param {AudioContext} ctx */
  constructor(ctx) {
    this.ctx = ctx;
    this.enabled = true;
    this.gains = [...EQ_PRESETS.flat];

    this.filters = EQ_FREQUENCIES.map((freq, idx) => {
      const f = ctx.createBiquadFilter();
      if (idx === 0) f.type = 'lowshelf';
      else if (idx === EQ_FREQUENCIES.length - 1) f.type = 'highshelf';
      else f.type = 'peaking';
      f.frequency.value = freq;
      f.Q.value = idx === 0 || idx === EQ_FREQUENCIES.length - 1 ? 0.7 : 1.15;
      f.gain.value = 0;
      return f;
    });

    for (let i = 0; i < this.filters.length - 1; i++) {
      this.filters[i].connect(this.filters[i + 1]);
    }

    this.input = this.filters[0];
    this.output = this.filters[this.filters.length - 1];
  }

  setEnabled(enabled) {
    this.enabled = Boolean(enabled);
    this.applyGains();
  }

  setBandGain(index, gainDb) {
    if (index < 0 || index >= this.filters.length) return;
    const clamped = Math.max(-12, Math.min(12, Number(gainDb) || 0));
    this.gains[index] = clamped;
    this.applyGains();
  }

  setAllGains(gains = []) {
    for (let i = 0; i < this.filters.length; i++) {
      this.gains[i] = Math.max(-12, Math.min(12, Number(gains[i]) || 0));
    }
    this.applyGains();
  }

  applyGains() {
    const now = this.ctx.currentTime;
    this.filters.forEach((filter, idx) => {
      const target = this.enabled ? this.gains[idx] : 0;
      filter.gain.setTargetAtTime(target, now, 0.025);
    });
  }
}
