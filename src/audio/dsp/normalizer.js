/**
 * ODINE DSP — Volume Normalizer (DynamicsCompressorNode)
 * Softly tames peaks when enabled, bypasses cleanly when off.
 */
export class NormalizerNode {
  /** @param {AudioContext} ctx */
  constructor(ctx) {
    this.ctx = ctx;
    this.enabled = false;
    this.compressor = ctx.createDynamicsCompressor();
    this.input = this.compressor;
    this.output = this.compressor;
    this.setEnabled(false);
  }

  setEnabled(enabled) {
    this.enabled = Boolean(enabled);
    const now = this.ctx.currentTime;
    if (this.enabled) {
      this.compressor.threshold.setTargetAtTime(-18, now, 0.05);
      this.compressor.knee.setTargetAtTime(24, now, 0.05);
      this.compressor.ratio.setTargetAtTime(4, now, 0.05);
      this.compressor.attack.setTargetAtTime(0.01, now, 0.05);
      this.compressor.release.setTargetAtTime(0.22, now, 0.05);
    } else {
      // Effectively transparent bypass without disconnecting audio graph
      this.compressor.threshold.setTargetAtTime(0, now, 0.05);
      this.compressor.ratio.setTargetAtTime(1, now, 0.05);
    }
  }
}
