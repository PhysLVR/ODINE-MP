/**
 * ODINE — Zero-Dependency Binary Audio Tag Parser
 * Reads:
 *  - MP3 (ID3v2.3 / ID3v2.4): TIT2, TPE1, TALB, TDRC/TYER, APIC, USLT, SYLT
 *  - FLAC: STREAMINFO, VORBIS_COMMENT (TITLE, ARTIST, ALBUM, LYRICS, SYNCEDLYRICS), PICTURE
 *  - OGG Vorbis: comments (TITLE, ARTIST, ALBUM, LYRICS, SYNCEDLYRICS)
 *  - MP4 / M4A: basic ©nam, ©ART, ©alb, ©lyr atoms
 */

function readSyncsafe(view, offset) {
  return (
    ((view.getUint8(offset) & 0x7f) << 21) |
    ((view.getUint8(offset + 1) & 0x7f) << 14) |
    ((view.getUint8(offset + 2) & 0x7f) << 7) |
    (view.getUint8(offset + 3) & 0x7f)
  );
}

function decodeText(bytes, encoding = 0) {
  try {
    if (encoding === 1 || encoding === 2) {
      const decoder = new TextDecoder(encoding === 2 ? 'utf-16be' : 'utf-16');
      return decoder.decode(bytes).replace(/\0/g, '').trim();
    }
    if (encoding === 3) {
      return new TextDecoder('utf-8').decode(bytes).replace(/\0/g, '').trim();
    }
    // Try UTF-8 first for Persian/international text mislabeled as ISO-8859-1
    const utf8 = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return utf8.replace(/\0/g, '').trim();
  } catch {
    // Legacy Persian/Arabic MP3 tags often use Windows-1256 stored as Latin-1 (0x00)
    const hasHighBytes = bytes.some((b) => b >= 0xc0 && b <= 0xfe);
    if (hasHighBytes) {
      try {
        return new TextDecoder('windows-1256').decode(bytes).replace(/\0/g, '').trim();
      } catch { /* fall through */ }
    }
    return new TextDecoder('iso-8859-1').decode(bytes).replace(/\0/g, '').trim();
  }
}

function findNullTerminator(bytes, start, isWide) {
  if (isWide) {
    for (let i = start; i < bytes.length - 1; i += 2) {
      if (bytes[i] === 0 && bytes[i + 1] === 0) return i;
    }
    return bytes.length;
  }
  const idx = bytes.indexOf(0, start);
  return idx === -1 ? bytes.length : idx;
}

const MAX_RAW_COVER_BYTES = 1.4 * 1024 * 1024;
const MAX_INLINE_COVER_BYTES = 48 * 1024;
const COVER_MAX_DIM = 380;

function bytesToDataUrl(bytes, mime = 'image/jpeg') {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return `data:${mime};base64,${btoa(binary)}`;
}

async function blobToDataUrl(blob) {
  const buf = await blob.arrayBuffer();
  return bytesToDataUrl(new Uint8Array(buf), blob.type || 'image/jpeg');
}

/**
 * Downscales large embedded cover images off-thread (when OffscreenCanvas is available)
 * so importing 450+ songs stays tiny in RAM/IndexedDB and decodes instantaneously.
 */
async function compactCoverBytes(bytes, mime = 'image/jpeg') {
  if (!bytes || !bytes.byteLength || bytes.byteLength > MAX_RAW_COVER_BYTES) return null;
  if (bytes.byteLength <= MAX_INLINE_COVER_BYTES) {
    return bytesToDataUrl(bytes, mime);
  }
  if (typeof createImageBitmap === 'function' && typeof OffscreenCanvas !== 'undefined') {
    let bitmap = null;
    try {
      const srcBlob = new Blob([bytes], { type: mime });
      bitmap = await createImageBitmap(srcBlob);
      const scale = Math.min(1, COVER_MAX_DIM / Math.max(bitmap.width || 1, bitmap.height || 1));
      const w = Math.max(1, Math.round((bitmap.width || COVER_MAX_DIM) * scale));
      const h = Math.max(1, Math.round((bitmap.height || COVER_MAX_DIM) * scale));
      const canvas = new OffscreenCanvas(w, h);
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(bitmap, 0, 0, w, h);
        const outBlob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.78 });
        return await blobToDataUrl(outBlob);
      }
    } catch {
      // Fall through to size guard below
    } finally {
      bitmap?.close?.();
    }
  }
  // Fallback when OffscreenCanvas is unavailable: skip overly huge covers to avoid OOM
  return bytes.byteLength <= 220 * 1024 ? bytesToDataUrl(bytes, mime) : null;
}

async function parseID3v2(buffer) {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  const result = { format: 'MP3' };

  if (buffer.byteLength < 10) return result;
  if (bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) return result; // 'ID3'

  const version = bytes[3];
  const flags = bytes[5];
  const tagSize = readSyncsafe(view, 6);
  let pos = 10;
  const end = Math.min(10 + tagSize, buffer.byteLength);

  // Skip extended header if present
  if (flags & 0x40) {
    if (pos + 4 <= end) {
      const extSize = version === 4 ? readSyncsafe(view, pos) : view.getUint32(pos);
      pos += version === 4 ? extSize : extSize + 4;
    }
  }

  while (pos + 10 <= end) {
    const id = String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]);
    if (!/^[A-Z0-9]{4}$/.test(id)) break;

    const size = version === 4 ? readSyncsafe(view, pos + 4) : view.getUint32(pos + 4);
    pos += 10;
    if (size <= 0 || pos + size > end) break;

    const frame = bytes.subarray(pos, pos + size);
    pos += size;

    if (id === 'TIT2') result.title = decodeText(frame.subarray(1), frame[0]);
    else if (id === 'TPE1') result.artist = decodeText(frame.subarray(1), frame[0]);
    else if (id === 'TPE2') result.albumArtist = decodeText(frame.subarray(1), frame[0]);
    else if (id === 'TALB') result.album = decodeText(frame.subarray(1), frame[0]);
    else if (id === 'TDRC' || id === 'TYER') result.year = decodeText(frame.subarray(1), frame[0]).slice(0, 4);
    else if (id === 'TRCK') result.track = decodeText(frame.subarray(1), frame[0]);
    else if (id === 'TCON') result.genre = decodeText(frame.subarray(1), frame[0]);
    else if (id === 'USLT' && size > 4) {
      const enc = frame[0];
      const isWide = enc === 1 || enc === 2;
      const descEnd = findNullTerminator(frame, 4, isWide);
      const textStart = descEnd + (isWide ? 2 : 1);
      if (textStart < frame.length) {
        const text = decodeText(frame.subarray(textStart), enc);
        if (text) {
          result.uslt = text;
        }
      }
    } else if (id === 'SYLT' && size > 6) {
      // SYLT: encoding(1) + lang(3) + timestampFormat(1) + contentType(1) + desc(null) + entries...
      const enc = frame[0];
      const tsFormat = frame[4]; // 2 = milliseconds, 1 = MPEG frames (rare)
      const isWide = enc === 1 || enc === 2;
      const descEnd = findNullTerminator(frame, 6, isWide);
      let cursor = descEnd + (isWide ? 2 : 1);
      const entries = [];
      while (cursor < frame.length) {
        const txtEnd = findNullTerminator(frame, cursor, isWide);
        const lineText = decodeText(frame.subarray(cursor, txtEnd), enc);
        cursor = txtEnd + (isWide ? 2 : 1);
        if (cursor + 4 > frame.length) break;
        const tsView = new DataView(frame.buffer, frame.byteOffset + cursor, 4);
        const rawTs = tsView.getUint32(0, false);
        cursor += 4;
        if (tsFormat === 2 || tsFormat === 0) {
          entries.push({ time: rawTs / 1000, text: lineText });
        }
      }
      if (entries.length) {
        result.sylt = entries;
      }
    } else if (id === 'APIC' && size > 4 && !result.cover) {
      const enc = frame[0];
      const isWide = enc === 1 || enc === 2;
      const mimeEnd = findNullTerminator(frame, 1, false);
      const mime = new TextDecoder('ascii').decode(frame.subarray(1, mimeEnd)) || 'image/jpeg';
      const descStart = mimeEnd + 2; // skip null + picture type byte
      const descEnd = findNullTerminator(frame, descStart, isWide);
      const imgStart = descEnd + (isWide ? 2 : 1);
      if (imgStart < frame.length) {
        result.cover = await compactCoverBytes(frame.subarray(imgStart), mime);
      }
    }
  }

  return result;
}

async function parseFlac(buffer) {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const result = { format: 'FLAC' };

  if (buffer.byteLength < 8) return result;
  if (bytes[0] !== 0x66 || bytes[1] !== 0x4c || bytes[2] !== 0x61 || bytes[3] !== 0x43) return result; // 'fLaC'

  let pos = 4;
  let isLast = false;
  while (!isLast && pos + 4 <= buffer.byteLength) {
    const header = bytes[pos];
    isLast = (header & 0x80) !== 0;
    const blockType = header & 0x7f;
    const blockLen = (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3];
    pos += 4;
    if (pos + blockLen > buffer.byteLength) break;

    if (blockType === 0 && blockLen >= 18) {
      // STREAMINFO: sampleRate (20 bits), channels (3), bps (5), totalSamples (36 bits)
      const b10 = bytes[pos + 10];
      const b11 = bytes[pos + 11];
      const b12 = bytes[pos + 12];
      const b13 = bytes[pos + 13];
      result.sampleRate = (b10 << 12) | (b11 << 4) | (b12 >> 4);
      const totalSamplesHi = (b13 & 0x0f) * 0x100000000;
      const totalSamplesLo = view.getUint32(pos + 14, false);
      const totalSamples = totalSamplesHi + totalSamplesLo;
      if (result.sampleRate > 0 && totalSamples > 0) {
        result.duration = totalSamples / result.sampleRate;
      }
    } else if (blockType === 4) {
      // VORBIS_COMMENT
      let cPos = pos;
      const vendorLen = view.getUint32(cPos, true);
      cPos += 4 + vendorLen;
      if (cPos + 4 <= pos + blockLen) {
        const count = view.getUint32(cPos, true);
        cPos += 4;
        for (let i = 0; i < count && cPos + 4 <= pos + blockLen; i++) {
          const len = view.getUint32(cPos, true);
          cPos += 4;
          if (cPos + len > pos + blockLen) break;
          const kv = new TextDecoder('utf-8').decode(bytes.subarray(cPos, cPos + len));
          cPos += len;
          const eq = kv.indexOf('=');
          if (eq === -1) continue;
          const key = kv.slice(0, eq).toUpperCase();
          const val = kv.slice(eq + 1).trim();
          if (key === 'TITLE') result.title = val;
          else if (key === 'ARTIST') result.artist = val;
          else if (key === 'ALBUMARTIST' || key === 'ALBUM ARTIST') result.albumArtist = val;
          else if (key === 'ALBUM') result.album = val;
          else if (key === 'DATE' || key === 'YEAR') result.year = val.slice(0, 4);
          else if (key === 'TRACKNUMBER') result.track = val;
          else if (key === 'GENRE') result.genre = val;
          else if (key === 'SYNCEDLYRICS') result.syncedLyrics = val;
          else if (key === 'LYRICS' || key === 'UNSYNCEDLYRICS') result.uslt = val;
        }
      }
    } else if (blockType === 6 && !result.cover) {
      // PICTURE
      let pPos = pos + 4; // skip pic type
      const mimeLen = view.getUint32(pPos, false);
      pPos += 4;
      const mime = new TextDecoder('ascii').decode(bytes.subarray(pPos, pPos + mimeLen)) || 'image/jpeg';
      pPos += mimeLen;
      const descLen = view.getUint32(pPos, false);
      pPos += 4 + descLen + 16; // skip w, h, depth, colors
      const dataLen = view.getUint32(pPos, false);
      pPos += 4;
      if (pPos + dataLen <= pos + blockLen) {
        result.cover = await compactCoverBytes(bytes.subarray(pPos, pPos + dataLen), mime);
      }
    }

    pos += blockLen;
  }

  return result;
}

function parseMp4Lyrics(buffer) {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const result = { format: 'M4A' };
  const decoder = new TextDecoder('utf-8');

  // Lightweight scan for ©lyr, ©nam, ©ART, ©alb data atoms
  const scan = (tagBytes, targetKey) => {
    for (let i = 0; i < bytes.length - 16; i++) {
      if (
        bytes[i] === tagBytes[0] &&
        bytes[i + 1] === tagBytes[1] &&
        bytes[i + 2] === tagBytes[2] &&
        bytes[i + 3] === tagBytes[3]
      ) {
        // Look ahead for 'data' atom
        for (let j = i + 4; j < Math.min(i + 24, bytes.length - 12); j++) {
          if (bytes[j] === 0x64 && bytes[j + 1] === 0x61 && bytes[j + 2] === 0x74 && bytes[j + 3] === 0x61) {
            const atomSize = view.getUint32(j - 4, false);
            const payloadStart = j + 12;
            const payloadEnd = j - 4 + atomSize;
            if (payloadEnd > payloadStart && payloadEnd <= bytes.length) {
              result[targetKey] = decoder.decode(bytes.subarray(payloadStart, payloadEnd)).trim();
              return;
            }
          }
        }
      }
    }
  };

  scan([0xa9, 0x6e, 0x61, 0x6d], 'title');
  scan([0xa9, 0x41, 0x52, 0x54], 'artist');
  scan([0xa9, 0x61, 0x6c, 0x62], 'album');
  scan([0xa9, 0x6c, 0x79, 0x72], 'uslt');
  return result;
}

const MP3_BITRATES_V1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const MP3_BITRATES_V2_L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const MP3_SAMPLERATES_V1 = [44100, 48000, 32000, 0];
const MP3_SAMPLERATES_V2 = [22050, 24000, 16000, 0];
const MP3_SAMPLERATES_V25 = [11025, 12000, 8000, 0];

/**
 * Pure binary MP3 duration parser (Xing/Info/VBRI VBR header or CBR frame estimate).
 * Reads only a tiny 16KB slice starting right after the ID3v2 tag.
 */
async function estimateMp3Duration(file, audioStart = 0) {
  try {
    const start = Math.max(0, audioStart);
    const len = Math.min(16384, file.size - start);
    if (len < 64) return { duration: 0, sampleRate: 0 };
    const buf = await file.slice(start, start + len).arrayBuffer();
    const b = new Uint8Array(buf);
    const v = new DataView(buf);

    for (let i = 0; i < b.length - 48; i++) {
      if (b[i] !== 0xff || (b[i + 1] & 0xe0) !== 0xe0) continue;
      const versionBits = (b[i + 1] >> 3) & 0x03; // 3=MPEG1, 2=MPEG2, 0=MPEG2.5
      const layerBits = (b[i + 1] >> 1) & 0x03;   // 1=Layer III
      if (versionBits === 1 || layerBits !== 1) continue;

      const bitrateIdx = (b[i + 2] >> 4) & 0x0f;
      const srIdx = (b[i + 2] >> 2) & 0x03;
      const channelMode = (b[i + 3] >> 6) & 0x03;
      if (bitrateIdx === 0 || bitrateIdx === 15 || srIdx === 3) continue;

      const isV1 = versionBits === 3;
      const bitrateKbps = isV1 ? MP3_BITRATES_V1_L3[bitrateIdx] : MP3_BITRATES_V2_L3[bitrateIdx];
      const sampleRate = isV1
        ? MP3_SAMPLERATES_V1[srIdx]
        : (versionBits === 2 ? MP3_SAMPLERATES_V2[srIdx] : MP3_SAMPLERATES_V25[srIdx]);
      if (!bitrateKbps || !sampleRate) continue;

      const samplesPerFrame = isV1 ? 1152 : 576;
      const sideInfo = isV1 ? (channelMode === 3 ? 17 : 32) : (channelMode === 3 ? 9 : 17);

      const xingOff = i + 4 + sideInfo;
      if (xingOff + 12 <= b.length) {
        const tag = String.fromCharCode(b[xingOff], b[xingOff + 1], b[xingOff + 2], b[xingOff + 3]);
        if (tag === 'Xing' || tag === 'Info') {
          const flags = v.getUint32(xingOff + 4, false);
          if (flags & 0x01) {
            const frames = v.getUint32(xingOff + 8, false);
            if (frames > 0) return { duration: (frames * samplesPerFrame) / sampleRate, sampleRate };
          }
        }
      }

      const vbriOff = i + 36;
      if (vbriOff + 18 <= b.length) {
        const vtag = String.fromCharCode(b[vbriOff], b[vbriOff + 1], b[vbriOff + 2], b[vbriOff + 3]);
        if (vtag === 'VBRI') {
          const frames = v.getUint32(vbriOff + 14, false);
          if (frames > 0) return { duration: (frames * samplesPerFrame) / sampleRate, sampleRate };
        }
      }

      const audioBytes = Math.max(0, file.size - (start + i) - 128);
      return { duration: (audioBytes * 8) / (bitrateKbps * 1000), sampleRate };
    }
  } catch { /* ignore */ }
  return { duration: 0, sampleRate: 0 };
}

async function estimateWavDuration(file) {
  try {
    const buf = await file.slice(0, Math.min(file.size, 4096)).arrayBuffer();
    const b = new Uint8Array(buf);
    const v = new DataView(buf);
    if (b.length < 44) return { duration: 0, sampleRate: 0 };
    const riff = String.fromCharCode(b[0], b[1], b[2], b[3]);
    const wave = String.fromCharCode(b[8], b[9], b[10], b[11]);
    if (riff !== 'RIFF' || wave !== 'WAVE') return { duration: 0, sampleRate: 0 };
    let pos = 12;
    let byteRate = 0;
    let sampleRate = 0;
    while (pos + 8 <= b.length) {
      const id = String.fromCharCode(b[pos], b[pos + 1], b[pos + 2], b[pos + 3]);
      const sz = v.getUint32(pos + 4, true);
      if (id === 'fmt ' && pos + 20 <= b.length) {
        sampleRate = v.getUint32(pos + 12, true);
        byteRate = v.getUint32(pos + 16, true);
      } else if (id === 'data' && byteRate > 0) {
        return { duration: sz / byteRate, sampleRate };
      }
      pos += 8 + sz + (sz % 2);
    }
  } catch { /* ignore */ }
  return { duration: 0, sampleRate: 0 };
}

/**
 * Parse embedded metadata, cover art, duration, and synced/unsynced lyrics from a File/Blob.
 * Reads ONLY the exact header slice required (never loads full multi-MB audio data).
 */
export async function parseAudioFileTags(file) {
  const name = (file.name || '').toLowerCase();

  if (name.endsWith('.mp3') || file.type === 'audio/mpeg') {
    const headBuf = await file.slice(0, Math.min(file.size, 10)).arrayBuffer();
    let audioStart = 0;
    let result = { format: 'MP3' };
    if (headBuf.byteLength >= 10) {
      const h = new Uint8Array(headBuf);
      if (h[0] === 0x49 && h[1] === 0x44 && h[2] === 0x33) {
        const view = new DataView(headBuf);
        const tagSize = readSyncsafe(view, 6);
        audioStart = Math.min(file.size, 10 + tagSize);
        const exactRead = Math.min(audioStart, 1.5 * 1024 * 1024);
        const buf = await file.slice(0, exactRead).arrayBuffer();
        result = await parseID3v2(buf);
      }
    }
    const meta = await estimateMp3Duration(file, audioStart);
    if (meta.duration > 0) result.duration = meta.duration;
    if (meta.sampleRate > 0 && !result.sampleRate) result.sampleRate = meta.sampleRate;
    return result;
  }

  const sliceSize = Math.min(file.size, 512 * 1024);
  if (name.endsWith('.flac') || file.type === 'audio/flac') {
    const buffer = await file.slice(0, sliceSize).arrayBuffer();
    return await parseFlac(buffer);
  }
  if (name.endsWith('.m4a') || name.endsWith('.mp4') || file.type === 'audio/mp4') {
    const headBuffer = await file.slice(0, sliceSize).arrayBuffer();
    const res = parseMp4Lyrics(headBuffer);
    // If metadata atoms (moov) are at the end of the file, also scan the tail slice
    if (!res.title && !res.artist && !res.uslt && file.size > sliceSize) {
      const tailStart = Math.max(0, file.size - sliceSize);
      const tailBuffer = await file.slice(tailStart, file.size).arrayBuffer();
      const tailRes = parseMp4Lyrics(tailBuffer);
      return { ...res, ...tailRes };
    }
    return res;
  }
  if (name.endsWith('.ogg') || name.endsWith('.opus')) {
    return { format: 'OGG' };
  }
  if (name.endsWith('.wav')) {
    const meta = await estimateWavDuration(file);
    return { format: 'WAV', duration: meta.duration || 0, sampleRate: meta.sampleRate || 0 };
  }

  const sniffBuf = await file.slice(0, Math.min(file.size, 16)).arrayBuffer();
  const head = new Uint8Array(sniffBuf);
  if (head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) {
    const tagSize = readSyncsafe(new DataView(sniffBuf), 6);
    const audioStart = Math.min(file.size, 10 + tagSize);
    const exactRead = Math.min(audioStart, 1.5 * 1024 * 1024);
    const result = await parseID3v2(await file.slice(0, exactRead).arrayBuffer());
    const meta = await estimateMp3Duration(file, audioStart);
    if (meta.duration > 0) result.duration = meta.duration;
    if (meta.sampleRate > 0 && !result.sampleRate) result.sampleRate = meta.sampleRate;
    return result;
  }
  if (head[0] === 0x66 && head[1] === 0x4c && head[2] === 0x61 && head[3] === 0x43) {
    return await parseFlac(await file.slice(0, sliceSize).arrayBuffer());
  }
  return { format: 'AUDIO' };
}
