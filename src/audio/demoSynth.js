/**
 * ODINE — Warm Ambient Demo Track Generator
 * Synthesizes a gentle 32-second WAV chord progression entirely client-side
 * so users can test playback, EQ, spectrum visualizer, and synced Persian/English
 * lyrics immediately before importing their own local library.
 */

export const DEMO_LRC = `[ti:پژواک نیمه‌شب (ODINE Demo)]
[ar:ODINE Acoustic Engine]
[al:First Resonance]
[00:00.20]در سکوتِ آرامِ شب، صدا جان می‌گیرد
[00:04.20]Echoes drifting softly through the glass
[00:08.00]هر نت با دقت و آرامش در فضا می‌پیچد
[00:12.00]Precision audio, crafted for stillness
[00:16.00]چشم‌ها را ببند و به موجِ ملایم گوش بسپار
[00:20.00]Bilingual lyrics, moving line by line
[00:24.00]فایل‌های MP3 یا FLAC خود را اینجا رها کنید
[00:28.00]ODINE — pure sound, zero noise`;

export function createDemoTrackBlob() {
  const sampleRate = 22050;
  const duration = 32;
  const totalSamples = sampleRate * duration;
  const pcm = new Float32Array(totalSamples);

  // Soft minor-9th ambient chords (4 chords × 8 seconds)
  const chords = [
    [146.83, 220.00, 261.63, 329.63], // Dm7
    [116.54, 174.61, 220.00, 293.66], // Bbmaj7
    [130.81, 196.00, 246.94, 293.66], // C6/G
    [110.00, 164.81, 207.65, 246.94]  // A7sus/E
  ];

  for (let i = 0; i < totalSamples; i++) {
    const t = i / sampleRate;
    const chordIdx = Math.floor(t / 8) % chords.length;
    const localT = t % 8;
    const env = Math.sin(Math.min(1, localT / 1.5) * Math.PI * 0.5) *
                Math.sin(Math.min(1, (8 - localT) / 1.8) * Math.PI * 0.5);
    const lfo = 0.88 + 0.12 * Math.sin(2 * Math.PI * 0.25 * t);

    let sample = 0;
    const chord = chords[chordIdx];
    for (let j = 0; j < chord.length; j++) {
      const freq = chord[j];
      sample += Math.sin(2 * Math.PI * freq * t) * (0.28 / chord.length);
      sample += Math.sin(2 * Math.PI * freq * 2 * t) * (0.04 / chord.length);
    }

    // Master fade in / out
    const masterFade = Math.min(1, t / 1.2) * Math.min(1, (duration - t) / 1.6);
    pcm[i] = sample * env * lfo * masterFade * 0.72;
  }

  // Encode 16-bit mono WAV
  const buffer = new ArrayBuffer(44 + totalSamples * 2);
  const view = new DataView(buffer);
  const writeStr = (off, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + totalSamples * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, totalSamples * 2, true);

  let offset = 44;
  for (let i = 0; i < totalSamples; i++, offset += 2) {
    const s = Math.max(-1, Math.min(1, pcm[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }

  return new Blob([buffer], { type: 'audio/wav' });
}
