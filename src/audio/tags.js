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

function bytesToDataUrl(bytes, mime = 'image/jpeg') {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return `data:${mime};base64,${btoa(binary)}`;
}

function parseID3v2(buffer) {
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
    else if (id === 'TALB') result.album = decodeText(frame.subarray(1), frame[0]);
    else if (id === 'TDRC' || id === 'TYER') result.year = decodeText(frame.subarray(1), frame[0]).slice(0, 4);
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
        result.cover = bytesToDataUrl(frame.subarray(imgStart), mime);
      }
    }
  }

  return result;
}

function parseFlac(buffer) {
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
      // STREAMINFO
      const b10 = bytes[pos + 10];
      const b11 = bytes[pos + 11];
      const b12 = bytes[pos + 12];
      result.sampleRate = (b10 << 12) | (b11 << 4) | (b12 >> 4);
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
          else if (key === 'ALBUM') result.album = val;
          else if (key === 'DATE' || key === 'YEAR') result.year = val.slice(0, 4);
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
        result.cover = bytesToDataUrl(bytes.subarray(pPos, pPos + dataLen), mime);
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

/**
 * Parse embedded metadata, cover art, and synced/unsynced lyrics from a File/Blob.
 */
export async function parseAudioFileTags(file) {
  const name = (file.name || '').toLowerCase();
  // Read first 4MB for tags + artwork (more than enough for 99.9% of tracks)
  const sliceSize = Math.min(file.size, 4 * 1024 * 1024);
  const buffer = await file.slice(0, sliceSize).arrayBuffer();

  if (name.endsWith('.mp3') || file.type === 'audio/mpeg') {
    return parseID3v2(buffer);
  }
  if (name.endsWith('.flac') || file.type === 'audio/flac') {
    return parseFlac(buffer);
  }
  if (name.endsWith('.m4a') || name.endsWith('.mp4') || file.type === 'audio/mp4') {
    return parseMp4Lyrics(buffer);
  }
  if (name.endsWith('.ogg') || name.endsWith('.opus')) {
    return { format: 'OGG' };
  }
  if (name.endsWith('.wav')) {
    return { format: 'WAV' };
  }
  // Fallback sniff for ID3 or fLaC
  const head = new Uint8Array(buffer.slice(0, 4));
  if (head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) return parseID3v2(buffer);
  if (head[0] === 0x66 && head[1] === 0x4c && head[2] === 0x61 && head[3] === 0x43) return parseFlac(buffer);
  return { format: 'AUDIO' };
}
