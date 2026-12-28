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

function buildTextFrame(id, text) {
  const clean = String(text ?? '').trim();
  if (!clean) return null;
  const payload = concatBytes([new Uint8Array([0x01]), encodeUTF16LE(clean, true)]);
  return buildFrame(id, payload);
}

function buildApicFrame(coverBytes, mime = 'image/jpeg', description = 'Cover') {
  if (!coverBytes || !coverBytes.byteLength) return null;
  const mimeBytes = new TextEncoder().encode(mime || 'image/jpeg');
  const descBytes = encodeUTF16LE(description, true);
  const payload = concatBytes([
    new Uint8Array([0x01]),     // UTF-16 encoding
    mimeBytes,
    new Uint8Array([0x00]),     // MIME null terminator
    new Uint8Array([0x03]),     // Picture type: 3 = Cover (front)
    descBytes,
    new Uint8Array([0x00, 0x00]), // Description UTF-16 null terminator
    coverBytes instanceof Uint8Array ? coverBytes : new Uint8Array(coverBytes)
  ]);
  return buildFrame('APIC', payload);
}

function dataUrlToBytes(dataUrl) {
  if (!dataUrl || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:')) return null;
  const comma = dataUrl.indexOf(',');
  if (comma === -1) return null;
  const meta = dataUrl.slice(5, comma);
  const mime = meta.split(';')[0] || 'image/jpeg';
  const b64 = dataUrl.slice(comma + 1);
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return { bytes, mime };
}

/**
 * Full ID3v2.3 writer: updates metadata (TIT2/TPE1/TALB/TYER/TRCK/TCON),
 * optional cover art (APIC), and/or lyrics (USLT + SYLT) while preserving untouched frames.
 */
export async function writeId3TagsAndLyrics(blob, opts = {}) {
  const {
    title,
    artist,
    album,
    year,
    track,
    genre,
    coverDataUrl, // string data: URL to write, null to clear, undefined to keep existing
    lrcText,      // string to write, undefined to keep existing
    parsedLines = [],
    lang = 'fas'
  } = opts;

  const arrayBuffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(arrayBuffer);

  const dropIds = new Set();
  if (title !== undefined) dropIds.add('TIT2');
  if (artist !== undefined) dropIds.add('TPE1');
  if (album !== undefined) dropIds.add('TALB');
  if (year !== undefined) { dropIds.add('TDRC'); dropIds.add('TYER'); }
  if (track !== undefined) dropIds.add('TRCK');
  if (genre !== undefined) dropIds.add('TCON');
  if (coverDataUrl !== undefined) dropIds.add('APIC');
  if (lrcText !== undefined) { dropIds.add('USLT'); dropIds.add('SYLT'); }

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

      if (!dropIds.has(id)) {
        if (version === 4) {
          // Rewrite ID3v2.4 frame header with standard 32-bit BE size for ID3v2.3 compatibility
          const frameFlags = bytes.subarray(pos + 8, pos + 10);
          const framePayload = bytes.subarray(pos + 10, frameEnd);
          const frameIdBytes = bytes.subarray(pos, pos + 4);
          keptFrames.push(concatBytes([frameIdBytes, uint32BE(framePayload.byteLength), frameFlags, framePayload]));
        } else {
          keptFrames.push(bytes.subarray(pos, frameEnd));
        }
      }
      pos = frameEnd;
    }
  }

  const newFrames = [...keptFrames];
  if (title !== undefined) { const f = buildTextFrame('TIT2', title); if (f) newFrames.push(f); }
  if (artist !== undefined) { const f = buildTextFrame('TPE1', artist); if (f) newFrames.push(f); }
  if (album !== undefined) { const f = buildTextFrame('TALB', album); if (f) newFrames.push(f); }
  if (year !== undefined) { const f = buildTextFrame('TYER', String(year).slice(0, 4)); if (f) newFrames.push(f); }
  if (track !== undefined) { const f = buildTextFrame('TRCK', track); if (f) newFrames.push(f); }
  if (genre !== undefined) { const f = buildTextFrame('TCON', genre); if (f) newFrames.push(f); }

  if (coverDataUrl && typeof coverDataUrl === 'string') {
    const parsedCover = dataUrlToBytes(coverDataUrl);
    if (parsedCover) {
      const f = buildApicFrame(parsedCover.bytes, parsedCover.mime);
      if (f) newFrames.push(f);
    }
  }

  if (lrcText !== undefined && lrcText !== null) {
    newFrames.push(buildUsltFrame(lrcText, lang));
    const timedOnly = (parsedLines || []).filter((l) => l.time !== null && Number.isFinite(l.time));
    if (timedOnly.length > 0) {
      newFrames.push(buildSyltFrame(timedOnly, lang));
    }
  }

  const body = concatBytes(newFrames);
  const id3Header = concatBytes([
    new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00]), // ID3v2.3
    toSyncsafe(body.byteLength)
  ]);

  const audioData = bytes.subarray(audioStart);
  return new Blob([id3Header, body, audioData], { type: 'audio/mpeg' });
}

/**
 * Backwards-compatible wrapper that embeds USLT + SYLT frames into an MP3 Blob.
 */
export async function embedLyricsInMp3(blob, lrcText, parsedLines = [], lang = 'fas') {
  return writeId3TagsAndLyrics(blob, { lrcText, parsedLines, lang });
}

/* ── Shared binary helpers for FLAC & M4A ───────────────────── */
function uint32LE(num) {
  return new Uint8Array([
    num & 0xff,
    (num >>> 8) & 0xff,
    (num >>> 16) & 0xff,
    (num >>> 24) & 0xff
  ]);
}

function uint24BE(num) {
  return new Uint8Array([
    (num >>> 16) & 0xff,
    (num >>> 8) & 0xff,
    num & 0xff
  ]);
}

function readUint32BE(bytes, offset) {
  return (
    ((bytes[offset] << 24) |
      (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) |
      bytes[offset + 3]) >>>
    0
  );
}

function readUint32LE(bytes, offset) {
  return (
    (bytes[offset] |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24)) >>>
    0
  );
}

function readAscii(bytes, offset, len) {
  let s = '';
  for (let i = 0; i < len && offset + i < bytes.length; i++) {
    s += String.fromCharCode(bytes[offset + i]);
  }
  return s;
}

/* ── FLAC Metadata Block Writer (VORBIS_COMMENT + PICTURE) ──── */
function parseVorbisCommentBlock(blockData) {
  const enc = new TextDecoder('utf-8');
  let pos = 0;
  if (pos + 4 > blockData.length) return { vendor: 'ODINE', comments: [] };
  const vendorLen = readUint32LE(blockData, pos);
  pos += 4;
  if (pos + vendorLen > blockData.length) return { vendor: 'ODINE', comments: [] };
  const vendor = enc.decode(blockData.subarray(pos, pos + vendorLen));
  pos += vendorLen;
  if (pos + 4 > blockData.length) return { vendor, comments: [] };
  const count = readUint32LE(blockData, pos);
  pos += 4;
  const comments = [];
  for (let i = 0; i < count && pos + 4 <= blockData.length; i++) {
    const len = readUint32LE(blockData, pos);
    pos += 4;
    if (pos + len > blockData.length) break;
    const entry = enc.decode(blockData.subarray(pos, pos + len));
    pos += len;
    const eq = entry.indexOf('=');
    if (eq > 0) {
      comments.push([entry.slice(0, eq), entry.slice(eq + 1)]);
    }
  }
  return { vendor, comments };
}

function buildVorbisCommentBlock(vendor, comments) {
  const enc = new TextEncoder();
  const vendorBytes = enc.encode(vendor || 'ODINE');
  const parts = [uint32LE(vendorBytes.length), vendorBytes, uint32LE(comments.length)];
  for (const [k, v] of comments) {
    const raw = enc.encode(`${k}=${v}`);
    parts.push(uint32LE(raw.length), raw);
  }
  return concatBytes(parts);
}

function buildFlacPictureBlock(coverBytes, mime = 'image/jpeg', description = 'Cover') {
  const enc = new TextEncoder();
  const mimeBytes = enc.encode(mime || 'image/jpeg');
  const descBytes = enc.encode(description || '');
  return concatBytes([
    uint32BE(3), // Picture type: 3 = Cover (front)
    uint32BE(mimeBytes.length),
    mimeBytes,
    uint32BE(descBytes.length),
    descBytes,
    uint32BE(0), // width (unknown)
    uint32BE(0), // height (unknown)
    uint32BE(0), // color depth
    uint32BE(0), // indexed colors
    uint32BE(coverBytes.byteLength),
    coverBytes instanceof Uint8Array ? coverBytes : new Uint8Array(coverBytes)
  ]);
}

/**
 * Zero-dependency FLAC writer: updates VORBIS_COMMENT fields (TITLE, ARTIST, ALBUM,
 * DATE, TRACKNUMBER, GENRE, LYRICS, SYNCEDLYRICS) and optional front-cover PICTURE block,
 * preserving STREAMINFO, other metadata blocks, and all audio frames untouched.
 */
export async function writeFlacTagsAndLyrics(blob, opts = {}) {
  const {
    title,
    artist,
    album,
    year,
    track,
    genre,
    coverDataUrl,
    lrcText
  } = opts;

  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (bytes.length < 4 || readAscii(bytes, 0, 4) !== 'fLaC') {
    throw new Error('invalid-flac');
  }

  let pos = 4;
  const keptBlocks = [];
  let existingVendor = 'ODINE';
  let existingComments = [];
  let hasPictureReplace = coverDataUrl !== undefined;

  while (pos + 4 <= bytes.length) {
    const header = bytes[pos];
    const isLast = (header & 0x80) !== 0;
    const blockType = header & 0x7f;
    const len = (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3];
    const dataStart = pos + 4;
    const dataEnd = dataStart + len;
    if (dataEnd > bytes.length) break;

    const data = bytes.subarray(dataStart, dataEnd);
    if (blockType === 4) {
      const parsed = parseVorbisCommentBlock(data);
      if (parsed.vendor) existingVendor = parsed.vendor;
      existingComments = parsed.comments;
    } else if (blockType === 6 && hasPictureReplace) {
      // Dropped; replaced below if coverDataUrl is a non-empty data URL
    } else if (blockType !== 1) {
      // Skip old PADDING blocks (type 1) to keep file compact
      keptBlocks.push({ type: blockType, data });
    }
    pos = dataEnd;
    if (isLast) break;
  }

  const audioFrames = bytes.subarray(pos);

  const replaceKeys = new Set();
  if (title !== undefined) replaceKeys.add('TITLE');
  if (artist !== undefined) replaceKeys.add('ARTIST');
  if (album !== undefined) replaceKeys.add('ALBUM');
  if (year !== undefined) replaceKeys.add('DATE');
  if (track !== undefined) replaceKeys.add('TRACKNUMBER');
  if (genre !== undefined) replaceKeys.add('GENRE');
  if (lrcText !== undefined) {
    replaceKeys.add('LYRICS');
    replaceKeys.add('UNSYNCEDLYRICS');
    replaceKeys.add('SYNCEDLYRICS');
  }

  const nextComments = existingComments.filter(([k]) => !replaceKeys.has(k.toUpperCase()));
  const pushIf = (key, val) => {
    const clean = String(val ?? '').trim();
    if (clean) nextComments.push([key, clean]);
  };
  if (title !== undefined) pushIf('TITLE', title);
  if (artist !== undefined) pushIf('ARTIST', artist);
  if (album !== undefined) pushIf('ALBUM', album);
  if (year !== undefined) pushIf('DATE', String(year).slice(0, 4));
  if (track !== undefined) pushIf('TRACKNUMBER', track);
  if (genre !== undefined) pushIf('GENRE', genre);
  if (lrcText !== undefined && lrcText !== null) {
    const cleanLrc = String(lrcText);
    if (cleanLrc.trim()) {
      nextComments.push(['LYRICS', cleanLrc]);
      if (/\[\d{1,2}:\d{2}/.test(cleanLrc)) {
        nextComments.push(['SYNCEDLYRICS', cleanLrc]);
      }
    }
  }

  const outBlocks = [...keptBlocks];
  outBlocks.push({
    type: 4,
    data: buildVorbisCommentBlock(existingVendor, nextComments)
  });

  if (coverDataUrl && typeof coverDataUrl === 'string') {
    const parsedCover = dataUrlToBytes(coverDataUrl);
    if (parsedCover) {
      outBlocks.push({
        type: 6,
        data: buildFlacPictureBlock(parsedCover.bytes, parsedCover.mime)
      });
    }
  }

  const parts = [new TextEncoder().encode('fLaC')];
  outBlocks.forEach((b, idx) => {
    const isLast = idx === outBlocks.length - 1;
    parts.push(new Uint8Array([(isLast ? 0x80 : 0x00) | (b.type & 0x7f)]));
    parts.push(uint24BE(b.data.byteLength));
    parts.push(b.data);
  });
  parts.push(audioFrames);

  return new Blob(parts, { type: 'audio/flac' });
}

/* ── M4A / MP4 (iTunes ilst) Writer ─────────────────────────── */
function parseMp4Boxes(bytes, start, end) {
  const boxes = [];
  let pos = start;
  while (pos + 8 <= end) {
    let size = readUint32BE(bytes, pos);
    const type = readAscii(bytes, pos + 4, 4);
    let headerSize = 8;
    if (size === 1) {
      if (pos + 16 > end) break;
      const hi = readUint32BE(bytes, pos + 8);
      const lo = readUint32BE(bytes, pos + 12);
      size = hi * 0x100000000 + lo;
      headerSize = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < headerSize || pos + size > end) break;
    boxes.push({ type, start: pos, dataStart: pos + headerSize, end: pos + size, size, headerSize });
    pos += size;
  }
  return boxes;
}

function buildMp4Box(type, payload) {
  const typeBytes = new Uint8Array([
    type.charCodeAt(0) & 0xff,
    type.charCodeAt(1) & 0xff,
    type.charCodeAt(2) & 0xff,
    type.charCodeAt(3) & 0xff
  ]);
  return concatBytes([uint32BE(8 + payload.byteLength), typeBytes, payload]);
}

function buildItunesTextAtom(atomType, text) {
  const clean = String(text ?? '').trim();
  if (!clean) return null;
  const textBytes = new TextEncoder().encode(clean);
  const dataPayload = concatBytes([
    uint32BE(1), // UTF-8 text
    uint32BE(0), // locale
    textBytes
  ]);
  return buildMp4Box(atomType, buildMp4Box('data', dataPayload));
}

function buildItunesCoverAtom(coverBytes, mime = 'image/jpeg') {
  if (!coverBytes || !coverBytes.byteLength) return null;
  const typeFlag = mime.includes('png') ? 14 : 13; // 14 = PNG, 13 = JPEG
  const dataPayload = concatBytes([
    uint32BE(typeFlag),
    uint32BE(0),
    coverBytes instanceof Uint8Array ? coverBytes : new Uint8Array(coverBytes)
  ]);
  return buildMp4Box('covr', buildMp4Box('data', dataPayload));
}

function buildItunesTrackAtom(trackStr) {
  const match = String(trackStr ?? '').trim().match(/^(\d+)(?:\s*\/\s*(\d+))?/);
  if (!match) return null;
  const num = parseInt(match[1], 10) || 0;
  const total = parseInt(match[2], 10) || 0;
  const buf = new Uint8Array(8);
  buf[2] = (num >> 8) & 0xff;
  buf[3] = num & 0xff;
  buf[4] = (total >> 8) & 0xff;
  buf[5] = total & 0xff;
  const dataPayload = concatBytes([uint32BE(0), uint32BE(0), buf]);
  return buildMp4Box('trkn', buildMp4Box('data', dataPayload));
}

function adjustChunkOffsetsInPlace(moovBytes, delta, moovStart, moovEnd) {
  if (!delta) return;
  const walk = (start, end) => {
    const boxes = parseMp4Boxes(moovBytes, start, end);
    for (const b of boxes) {
      if (b.type === 'stco') {
        const count = readUint32BE(moovBytes, b.dataStart + 4);
        for (let i = 0; i < count; i++) {
          const offPos = b.dataStart + 8 + i * 4;
          if (offPos + 4 > b.end) break;
          const oldOff = readUint32BE(moovBytes, offPos);
          if (oldOff >= moovEnd) {
            const newOff = (oldOff + delta) >>> 0;
            moovBytes[offPos] = (newOff >>> 24) & 0xff;
            moovBytes[offPos + 1] = (newOff >>> 16) & 0xff;
            moovBytes[offPos + 2] = (newOff >>> 8) & 0xff;
            moovBytes[offPos + 3] = newOff & 0xff;
          }
        }
      } else if (b.type === 'co64') {
        const count = readUint32BE(moovBytes, b.dataStart + 4);
        for (let i = 0; i < count; i++) {
          const offPos = b.dataStart + 8 + i * 8;
          if (offPos + 8 > b.end) break;
          const hi = readUint32BE(moovBytes, offPos);
          const lo = readUint32BE(moovBytes, offPos + 4);
          const oldOff = hi * 0x100000000 + lo;
          if (oldOff >= moovEnd) {
            const newOff = oldOff + delta;
            const nHi = Math.floor(newOff / 0x100000000) >>> 0;
            const nLo = newOff >>> 0;
            moovBytes[offPos] = (nHi >>> 24) & 0xff;
            moovBytes[offPos + 1] = (nHi >>> 16) & 0xff;
            moovBytes[offPos + 2] = (nHi >>> 8) & 0xff;
            moovBytes[offPos + 3] = nHi & 0xff;
            moovBytes[offPos + 4] = (nLo >>> 24) & 0xff;
            moovBytes[offPos + 5] = (nLo >>> 16) & 0xff;
            moovBytes[offPos + 6] = (nLo >>> 8) & 0xff;
            moovBytes[offPos + 7] = nLo & 0xff;
          }
        }
      } else if (['trak', 'mdia', 'minf', 'stbl', 'dinf'].includes(b.type)) {
        walk(b.dataStart, b.end);
      }
    }
  };
  walk(8, moovBytes.length);
  void moovStart;
}

/**
 * Zero-dependency M4A/MP4 writer: updates iTunes ilst atoms inside moov.udta.meta.ilst
 * and adjusts stco/co64 chunk offsets if moov size changes before mdat.
 */
export async function writeM4aTagsAndLyrics(blob, opts = {}) {
  const { title, artist, album, year, track, genre, coverDataUrl, lrcText } = opts;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const topBoxes = parseMp4Boxes(bytes, 0, bytes.length);
  const moovBox = topBoxes.find((b) => b.type === 'moov');
  if (!moovBox) throw new Error('invalid-m4a');

  const dropTypes = new Set();
  if (title !== undefined) dropTypes.add('\u00a9nam');
  if (artist !== undefined) dropTypes.add('\u00a9ART');
  if (album !== undefined) dropTypes.add('\u00a9alb');
  if (year !== undefined) dropTypes.add('\u00a9day');
  if (track !== undefined) dropTypes.add('trkn');
  if (genre !== undefined) dropTypes.add('\u00a9gen');
  if (lrcText !== undefined) dropTypes.add('\u00a9lyr');
  if (coverDataUrl !== undefined) dropTypes.add('covr');

  const newAtoms = [];
  if (title !== undefined) { const a = buildItunesTextAtom('\u00a9nam', title); if (a) newAtoms.push(a); }
  if (artist !== undefined) { const a = buildItunesTextAtom('\u00a9ART', artist); if (a) newAtoms.push(a); }
  if (album !== undefined) { const a = buildItunesTextAtom('\u00a9alb', album); if (a) newAtoms.push(a); }
  if (year !== undefined) { const a = buildItunesTextAtom('\u00a9day', String(year).slice(0, 4)); if (a) newAtoms.push(a); }
  if (track !== undefined) { const a = buildItunesTrackAtom(track); if (a) newAtoms.push(a); }
  if (genre !== undefined) { const a = buildItunesTextAtom('\u00a9gen', genre); if (a) newAtoms.push(a); }
  if (lrcText !== undefined && lrcText !== null) {
    const a = buildItunesTextAtom('\u00a9lyr', lrcText);
    if (a) newAtoms.push(a);
  }
  if (coverDataUrl && typeof coverDataUrl === 'string') {
    const parsedCover = dataUrlToBytes(coverDataUrl);
    if (parsedCover) {
      const a = buildItunesCoverAtom(parsedCover.bytes, parsedCover.mime);
      if (a) newAtoms.push(a);
    }
  }

  const moovChildren = parseMp4Boxes(bytes, moovBox.dataStart, moovBox.end);
  const udtaBox = moovChildren.find((b) => b.type === 'udta');
  const otherMoovChildren = moovChildren
    .filter((b) => b.type !== 'udta')
    .map((b) => bytes.subarray(b.start, b.end));

  const keptIlst = [];
  const otherMetaChildren = [];
  const otherUdtaChildren = [];

  if (udtaBox) {
    const udtaChildren = parseMp4Boxes(bytes, udtaBox.dataStart, udtaBox.end);
    const metaBox = udtaChildren.find((b) => b.type === 'meta');
    for (const c of udtaChildren) {
      if (c.type !== 'meta') otherUdtaChildren.push(bytes.subarray(c.start, c.end));
    }
    if (metaBox && metaBox.dataStart + 4 <= metaBox.end) {
      // meta is a FullBox: 4 bytes version+flags before children
      const metaChildren = parseMp4Boxes(bytes, metaBox.dataStart + 4, metaBox.end);
      const ilstBox = metaChildren.find((b) => b.type === 'ilst');
      for (const c of metaChildren) {
        if (c.type !== 'ilst') otherMetaChildren.push(bytes.subarray(c.start, c.end));
      }
      if (ilstBox) {
        const ilstChildren = parseMp4Boxes(bytes, ilstBox.dataStart, ilstBox.end);
        for (const a of ilstChildren) {
          if (!dropTypes.has(a.type)) {
            keptIlst.push(bytes.subarray(a.start, a.end));
          }
        }
      }
    }
  }

  // Ensure meta has an hdlr atom when creating fresh metadata
  const hasHdlr = otherMetaChildren.some((c) => readAscii(c, 4, 4) === 'hdlr');
  if (!hasHdlr) {
    const hdlrPayload = concatBytes([
      uint32BE(0), // version + flags
      uint32BE(0), // pre_defined
      new TextEncoder().encode('mdirappl'),
      new Uint8Array(9) // reserved + null name
    ]);
    otherMetaChildren.unshift(buildMp4Box('hdlr', hdlrPayload));
  }

  const nextIlst = buildMp4Box('ilst', concatBytes([...keptIlst, ...newAtoms]));
  const nextMeta = buildMp4Box(
    'meta',
    concatBytes([uint32BE(0), ...otherMetaChildren, nextIlst])
  );
  const nextUdta = buildMp4Box('udta', concatBytes([...otherUdtaChildren, nextMeta]));
  const nextMoov = buildMp4Box('moov', concatBytes([...otherMoovChildren, nextUdta]));

  const delta = nextMoov.byteLength - moovBox.size;
  if (delta !== 0) {
    adjustChunkOffsetsInPlace(nextMoov, delta, moovBox.start, moovBox.end);
  }

  const outParts = [];
  for (const b of topBoxes) {
    if (b.type === 'moov') {
      outParts.push(nextMoov);
    } else {
      outParts.push(bytes.subarray(b.start, b.end));
    }
  }

  return new Blob(outParts, { type: blob.type || 'audio/mp4' });
}

/* ── Unified Multi-Format Dispatcher ────────────────────────── */
export const WRITABLE_FORMATS = new Set(['MP3', 'FLAC', 'M4A', 'MP4', 'AAC']);

export async function detectAudioWriteFormat(blob, hintFormat = '') {
  const hint = String(hintFormat || '').toUpperCase();
  try {
    const head = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
    if (head.length >= 4 && readAscii(head, 0, 4) === 'fLaC') return 'FLAC';
    if (head.length >= 8 && readAscii(head, 4, 4) === 'ftyp') return 'M4A';
    if (head.length >= 3 && head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) return 'MP3';
  } catch {
    /* fallback to hint */
  }
  if (hint === 'FLAC') return 'FLAC';
  if (hint === 'M4A' || hint === 'MP4' || hint === 'ALAC') return 'M4A';
  if (hint === 'MP3') return 'MP3';
  return hint || 'MP3';
}

export async function writeAudioTagsAndLyrics(blob, opts = {}, hintFormat = '') {
  const fmt = await detectAudioWriteFormat(blob, hintFormat);
  if (fmt === 'FLAC') {
    const out = await writeFlacTagsAndLyrics(blob, opts);
    return { blob: out, format: 'FLAC', ext: '.flac' };
  }
  if (fmt === 'M4A' || fmt === 'MP4') {
    const out = await writeM4aTagsAndLyrics(blob, opts);
    return { blob: out, format: 'M4A', ext: '.m4a' };
  }
  if (fmt === 'MP3') {
    const out = await writeId3TagsAndLyrics(blob, opts);
    return { blob: out, format: 'MP3', ext: '.mp3' };
  }
  throw new Error('unsupported-format');
}
