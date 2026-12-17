/**
 * ODINE — Zero-Dependency MP3 ID3v2.3 Lyrics Embedder
 * Preserves existing audio data and non-lyric ID3 frames, then writes
 * both USLT (LRC text) and SYLT (true millisecond-synced binary frame)
 * encoded in UTF-16LE with BOM for maximum player compatibility (including Persian!).
 */

function toSyncsafe(num) {
  return new Uint8Array([
    (num >> 21) & 0x7f,
    (num >> 14) & 0x7f,
    (num >> 7) & 0x7f,
    num & 0x7f
  ]);
}

function readSyncsafe(bytes, offset) {
  return (
    ((bytes[offset] & 0x7f) << 21) |
    ((bytes[offset + 1] & 0x7f) << 14) |
    ((bytes[offset + 2] & 0x7f) << 7) |
    (bytes[offset + 3] & 0x7f)
  );
}

function uint32BE(num) {
  return new Uint8Array([
    (num >>> 24) & 0xff,
    (num >>> 16) & 0xff,
    (num >>> 8) & 0xff,
    num & 0xff
  ]);
}

function encodeUTF16LE(str, withBOM = true) {
  const len = str.length * 2 + (withBOM ? 2 : 0);
  const out = new Uint8Array(len);
  let pos = 0;
  if (withBOM) {
    out[pos++] = 0xff;
    out[pos++] = 0xfe;
  }
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    out[pos++] = code & 0xff;
    out[pos++] = (code >> 8) & 0xff;
  }
  return out;
}

function concatBytes(arrays) {
  const total = arrays.reduce((sum, a) => sum + a.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.byteLength;
  }
  return out;
}

function buildFrame(id, payload) {
  const idBytes = new TextEncoder().encode(id);
  const header = concatBytes([idBytes, uint32BE(payload.byteLength), new Uint8Array([0, 0])]);
  return concatBytes([header, payload]);
}

function buildUsltFrame(lrcText, lang = 'fas') {
  const langBytes = new TextEncoder().encode(lang.slice(0, 3).padEnd(3, 'x'));
  const desc = new Uint8Array([0x00, 0x00]); // empty UTF-16 null terminator
  const textBytes = encodeUTF16LE(lrcText, true);
  // Encoding 0x01 = UTF-16 with BOM
  const payload = concatBytes([new Uint8Array([0x01]), langBytes, desc, textBytes]);
  return buildFrame('USLT', payload);
}

function buildSyltFrame(lines, lang = 'fas') {
  const langBytes = new TextEncoder().encode(lang.slice(0, 3).padEnd(3, 'x'));
  const tsFormat = 0x02; // milliseconds
  const contentType = 0x01; // lyrics
  const desc = new Uint8Array([0xff, 0xfe, 0x00, 0x00]); // empty UTF-16LE BOM + null

  const parts = [new Uint8Array([0x01]), langBytes, new Uint8Array([tsFormat, contentType]), desc];
  for (const line of lines) {
    if (line.time === null || !Number.isFinite(line.time)) continue;
    const text = (line.text || '').trim();
    if (!text) continue;
    const ms = Math.max(0, Math.round(line.time * 1000));
    parts.push(encodeUTF16LE(text, true));
    parts.push(new Uint8Array([0x00, 0x00]));
    parts.push(uint32BE(ms));
  }
  return buildFrame('SYLT', concatBytes(parts));
}

/**
 * Embeds USLT + SYLT frames into an MP3 Blob and returns a new Blob.
 */
export async function embedLyricsInMp3(blob, lrcText, parsedLines = [], lang = 'fas') {
  const arrayBuffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(arrayBuffer);

  let audioStart = 0;
  const keptFrames = [];

  if (bytes.length >= 10 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
    const version = bytes[3];
    const tagSize = readSyncsafe(bytes, 6);
    audioStart = Math.min(10 + tagSize, bytes.length);

    let pos = 10;
    const end = audioStart;
    while (pos + 10 <= end) {
      const id = String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]);
      if (!/^[A-Z0-9]{4}$/.test(id)) break;
      const view = new DataView(bytes.buffer, pos + 4, 4);
      const size = version === 4 ? readSyncsafe(bytes, pos + 4) : view.getUint32(0, false);
      const frameEnd = pos + 10 + size;
      if (size <= 0 || frameEnd > end) break;

      if (id !== 'USLT' && id !== 'SYLT') {
        keptFrames.push(bytes.subarray(pos, frameEnd));
      }
      pos = frameEnd;
    }
  }

  const newFrames = [...keptFrames, buildUsltFrame(lrcText, lang)];
  const timedOnly = parsedLines.filter((l) => l.time !== null && Number.isFinite(l.time));
  if (timedOnly.length > 0) {
    newFrames.push(buildSyltFrame(timedOnly, lang));
  }

  const body = concatBytes(newFrames);
  const id3Header = concatBytes([
    new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00]), // ID3v2.3
    toSyncsafe(body.byteLength)
  ]);

  const audioData = bytes.subarray(audioStart);
  return new Blob([id3Header, body, audioData], { type: 'audio/mpeg' });
}
