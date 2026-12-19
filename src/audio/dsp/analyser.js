/**
 * ODINE DSP — Frequency & Waveform Analyser Hook
 * Ready for future visualizers, spectrum meters, and LUFS loudness analysis.
 */
export class AudioAnalyser {
  /** @param {AudioContext} ctx */
  constructor(ctx) {
    this.node = ctx.createAnalyser();
    this.node.fftSize = 512;
    this.node.smoothingTimeConstant = 0.56;
    this.freqData = new Uint8Array(this.node.frequencyBinCount);
    this.timeData = new Uint8Array(this.node.frequencyBinCount);
  }

  getFrequencyBins() {
    this.node.getByteFrequencyData(this.freqData);
    return this.freqData;
  }

  getWaveform() {
    this.node.getByteTimeDomainData(this.timeData);
    return this.timeData;
  }
}
