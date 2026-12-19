import { db } from '../storage/db.js';
import { store } from './store.js';
import { parseAudioFileTags } from '../audio/tags.js';
import { embedLyricsInMp3, writeId3TagsAndLyrics } from '../audio/tagWriter.js';
import { parseLyrics } from '../lyrics/parser.js';
import { generateId, hashToPlaceholder, normalizeText, stripExtension, toLocaleDigits } from './utils.js';

/**
 * ODINE — High-Performance Background Library Importer
 * · Parses metadata off the Main Thread inside a dedicated Web Worker (desktop)
 * · Mobile: main-thread header-slice parsing (SAF-backed Files are unreliable
 *   when structured-cloned into workers on Android)
 * · Android directory picker is requested in 'read' mode — the Android File
 *   System Access implementation rejects 'readwrite' and burns the tap gesture
 * · Folder walking is stall-guarded, abortable and tolerant of unreadable subfolders
 * · Zero Audio() elements during import; batched single-transaction IDB writes
 */

export const AUDIO_EXT_RE = /\.(mp3|flac|ogg|opus|wav|m4a|aac|webm)$/i;
export const LRC_EXT_RE = /\.lrc$/i;

const FIRST_BATCH_SIZE = 4;
const BATCH_SIZE = 24;
const WORKER_CONCURRENCY = 2;
const MAX_HANDLE_BLOB_CACHE = 6;
const WORKER_TIMEOUT_MS = 4000;
const GETFILE_TIMEOUT_MS = 8000;
const SCAN_STALL_TIMEOUT_MS = 25000;
const IDB_BATCH_TIMEOUT_MS = 30000;

/* ── Platform detection ─────────────────────────────────────── */
export function isAndroid() {
  return /android/i.test(navigator.userAgent || '');
}
export function isIOS() {
  const ua = navigator.userAgent || '';
  return /iP(hone|ad|od)/.test(ua) ||
    (/Macintosh/.test(ua) && (navigator.maxTouchPoints || 0) > 1);
}
export function isMobileDevice() {
  return isAndroid() || isIOS();
}

/* ── Shared async guards ────────────────────────────────────── */
function withTimeout(promise, ms, label = 'timeout') {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(label)), ms);
    promise.then(
      (val) => { clearTimeout(timer); resolve(val); },
      (err) => { clearTimeout(timer); reject(err); }
    );
  });
}
function abortError() {
  const err = new Error('scan-aborted');
  err.name = 'AbortError';
  return err;
}

/* ── Localized import-flow messages (self-contained) ────────── */
const IMPORT_MSG = {
  fa: {
    scanning: 'در حال اسکن پوشه… {count} فایل پیدا شد',
    pickerFailed: 'انتخاب‌گر پوشه باز نشد؛ یک‌بار دیگر بزنید تا انتخاب‌گر کلاسیک باز شود',
    scanFailed: 'اسکن پوشه کامل نشد؛ دوباره «افزودن پوشه» را بزنید (این‌بار حالت کلاسیک)',
    folderEmpty: 'در این پوشه هیچ فایل صوتی یا LRC پیدا نشد',
    iosHint: 'در iPhone/iPad انتخاب پوشه پشتیبانی نمی‌شود؛ آهنگ‌ها را به‌صورت چندتایی انتخاب کنید',
    importFailed: 'افزودن آهنگ‌ها ناموفق بود؛ لطفاً دوباره تلاش کنید'
  },
  en: {
    scanning: 'Scanning folder… {count} files found',
    pickerFailed: 'Folder picker failed; tap again to open the classic picker',
    scanFailed: 'Folder scan did not finish; tap “Add folder” again (classic mode this time)',
    folderEmpty: 'No audio or LRC files found in this folder',
    iosHint: 'Folder selection is not supported on iPhone/iPad; pick multiple audio files instead',
    importFailed: 'Import failed; please try again'
  }
};
export function importMsg(key, params = {}) {
  const lang = document.documentElement.lang === 'fa' ? 'fa' : 'en';
  const useFaDigits = lang === 'fa' && store.get('settings')?.persianDigits !== false;
  const template = IMPORT_MSG[lang][key] || IMPORT_MSG.en[key] || key;
  return String(template).replace(/\{(\w+)\}/g, (_, k) => {
    const val = params[k];
    if (val === undefined) return `{${k}}`;
    return typeof val === 'number' ? toLocaleDigits(String(val), useFaDigits) : String(val);
  });
}

/* ── Dedicated Web Worker (desktop only) ────────────────────── */
let tagWorker = null;
let workerFailed = false;
let workerSeq = 0;
const workerCallbacks = new Map();

function permanentlyDisableWorker() {
  workerFailed = true;
  try { tagWorker?.terminate(); } catch { /* ignore */ }
  tagWorker = null;
  workerCallbacks.forEach((cb) => cb({}));
  workerCallbacks.clear();
}

function getTagWorker() {
  // SAF-backed File clones into workers are unreliable on Android; the
  // main-thread parser only reads tiny header slices, so it is safe there.
  if (workerFailed || isMobileDevice()) return null;
  if (tagWorker) return tagWorker;
  try {
    tagWorker = new Worker(new URL('./importWorker.js', import.meta.url), { type: 'module' });
    tagWorker.onmessage = (event) => {
      const { id, tags } = event.data || {};
      const cb = workerCallbacks.get(id);
      if (cb) {
        workerCallbacks.delete(id);
        cb(tags || {});
      }
    };
    tagWorker.onerror = () => permanentlyDisableWorker();
    return tagWorker;
  } catch {
    workerFailed = true;
    return null;
  }
}

async function parseTagsOffThread(file) {
  const worker = getTagWorker();
  if (!worker) {
    return parseAudioFileTags(file).catch(() => ({}));
  }
  return new Promise((resolve) => {
    const id = ++workerSeq;
    const timer = setTimeout(() => {
      if (workerCallbacks.has(id)) {
        workerCallbacks.delete(id);
        // Wedged worker: permanently fall back so every next file is fast.
        permanentlyDisableWorker();
        resolve({});
      }
    }, WORKER_TIMEOUT_MS);
    workerCallbacks.set(id, (tags) => {
      clearTimeout(timer);
      resolve(tags || {});
    });
    worker.postMessage({ id, file });
  });
}

export function supportsNativeDirectoryPicker() {
  return typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function';
}

function yieldToBrowser() {
  return new Promise((resolve) => {
    if (typeof requestIdleCallback === 'function') {
      requestIdleCallback(() => resolve(), { timeout: 60 });
    } else {
      setTimeout(resolve, 16);
    }
  });
}

function isAudioFile(file) {
  return Boolean(file && ((file.type && file.type.startsWith('audio/')) || AUDIO_EXT_RE.test(file.name || '')));
}
function isLrcFile(file) {
  return Boolean(file && LRC_EXT_RE.test(file.name || ''));
}

/**
 * Opens the native OS folder picker.
 * Android: single 'read' call (readwrite is rejected there and a second
 * picker call would lose the transient user activation).
 * Desktop: 'readwrite' first, one 'read' retry for restrictive environments.
 */
export async function pickNativeFolder() {
  if (!supportsNativeDirectoryPicker()) {
    throw new Error('unsupported');
  }
  const mode = isAndroid() ? 'read' : 'readwrite';
  try {
    return await window.showDirectoryPicker({ mode });
  } catch (err) {
    if (err?.name === 'AbortError') return null;
    if (!isAndroid() && mode === 'readwrite') {
      try {
        return await window.showDirectoryPicker({ mode: 'read' });
      } catch (err2) {
        if (err2?.name === 'AbortError') return null;
        throw err2;
      }
    }
    throw err;
  }
}

/* ── Robust directory iteration (entries / values / iterable) ── */
async function* iterateDirEntries(dirHandle) {
  if (typeof dirHandle.entries === 'function') {
    for await (const pair of dirHandle.entries()) yield pair;
  } else if (typeof dirHandle.values === 'function') {
    for await (const entry of dirHandle.values()) yield [entry.name, entry];
  } else {
    for await (const entry of dirHandle) yield [entry.name, entry];
  }
}

/**
 * Lazily walks a FileSystemDirectoryHandle recursively, yielding { file, handle, relPath }.
 * · signal-aware between every await
 * · per-file getFile() timeout (a wedged SAF document can never stall the walk)
 * · unreadable subfolders are skipped, never fatal
 * · progressRef.ts ticks on EVERY visited entry (used by the stall watchdog)
 */
export async function* walkDirectoryHandle(dirHandle, prefix = '', signal = null, progressRef = null) {
  const folderName = prefix || dirHandle.name || '';
  for await (const [name, entry] of iterateDirEntries(dirHandle)) {
    if (signal?.aborted) return;
    if (progressRef) progressRef.ts = Date.now();
    const relPath = folderName ? `${folderName}/${name}` : name;
    if (entry.kind === 'directory') {
      try {
        yield* walkDirectoryHandle(entry, relPath, signal, progressRef);
      } catch {
        // One unreadable subfolder must not kill the whole import
      }
    } else if (entry.kind === 'file') {
      if (AUDIO_EXT_RE.test(name) || LRC_EXT_RE.test(name)) {
        try {
          const file = await withTimeout(entry.getFile(), GETFILE_TIMEOUT_MS, 'getfile-timeout');
          if (signal?.aborted) return;
          if (progressRef) progressRef.ts = Date.now();
          yield { file, handle: entry, relPath };
        } catch {
          // Skip unreadable / wedged files gracefully
        }
      }
    }
  }
}

/**
 * Collects all audio/LRC entries of a picked folder with a stall watchdog:
 * if the platform iterator wedges (no visited entry for SCAN_STALL_TIMEOUT_MS),
 * it throws instead of leaving the import dock open forever.
 */
export async function collectFolderEntries(dirHandle, {
  signal = null,
  onFound = null,
  stallTimeoutMs = SCAN_STALL_TIMEOUT_MS
} = {}) {
  const entries = [];
  const progress = { ts: Date.now() };
  const walker = walkDirectoryHandle(dirHandle, dirHandle.name, signal, progress);
  try {
    while (true) {
      if (signal?.aborted) throw abortError();
      const idleFor = Date.now() - progress.ts;
      if (idleFor > stallTimeoutMs) throw new Error('scan-stalled');
      const waitMs = Math.max(1000, stallTimeoutMs - idleFor + 1000);
      let next;
      try {
        next = await withTimeout(walker.next(), waitMs, 'scan-stalled');
      } catch (err) {
        if (signal?.aborted) throw abortError();
        throw err;
      }
      if (next.done) break;
      entries.push(next.value);
      if (onFound) {
        try { onFound(entries.length, next.value); } catch { /* ignore */ }
      }
    }
  } finally {
    try { walker.return?.(); } catch { /* ignore */ }
  }
  return entries;
}

async function readEntryFiles(entry, prefix = '') {
  const out = [];
  if (entry.isFile) {
    if (!AUDIO_EXT_RE.test(entry.name) && !LRC_EXT_RE.test(entry.name)) return out;
    const file = await new Promise((resolve) => entry.file(resolve, () => resolve(null)));
    if (file) out.push({ file, handle: null, relPath: prefix ? `${prefix}/${file.name}` : file.name });
  } else if (entry.isDirectory) {
    const reader = entry.createReader();
    const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
    let batch = [];
    do {
      batch = await new Promise((resolve) => reader.readEntries(resolve, () => resolve([])));
      for (const child of batch) {
        const sub = await readEntryFiles(child, nextPrefix);
        out.push(...sub);
      }
    } while (batch.length > 0);
  }
  return out;
}

export async function collectDroppedEntries(dataTransfer, signal = null) {
  const entries = [];
  const items = dataTransfer?.items ? Array.from(dataTransfer.items) : [];
  const fallbackFilesSnapshot = Array.from(dataTransfer?.files || []);

  // Capture ALL sync handles/entries BEFORE any await so the browser doesn't clear DataTransferItemList!
  const hasHandles = items.some((it) => typeof it.getAsFileSystemHandle === 'function');
  if (hasHandles) {
    const handlePromises = [];
    const fallbacks = [];
    for (const item of items) {
      if (item.kind !== 'file') continue;
      fallbacks.push(item.getAsFile?.() || null);
      handlePromises.push(item.getAsFileSystemHandle().catch(() => null));
    }
    const handles = await Promise.all(handlePromises);
    for (let i = 0; i < handles.length; i++) {
      if (signal?.aborted) break;
      const handle = handles[i];
      if (handle) {
        try {
          if (handle.kind === 'directory') {
            for await (const rec of walkDirectoryHandle(handle, handle.name, signal)) {
              entries.push(rec);
            }
          } else if (handle.kind === 'file') {
            const file = await handle.getFile();
            if (isAudioFile(file) || isLrcFile(file)) {
              entries.push({ file, handle, relPath: file.name });
            }
          }
          continue;
        } catch { /* fall through to fallback file */ }
      }
      const fallbackFile = fallbacks[i];
      if (fallbackFile && (isAudioFile(fallbackFile) || isLrcFile(fallbackFile))) {
        entries.push({ file: fallbackFile, handle: null, relPath: fallbackFile.name });
      }
    }
    if (entries.length) return entries;
  }

  const hasWebkit = items.some((it) => typeof it.webkitGetAsEntry === 'function');
  if (hasWebkit) {
    const webkitEntries = items.map((it) => it.webkitGetAsEntry?.() || null).filter(Boolean);
    for (const entry of webkitEntries) {
      if (signal?.aborted) break;
      const found = await readEntryFiles(entry);
      entries.push(...found);
    }
    if (entries.length) return entries;
  }

  for (const file of fallbackFilesSnapshot) {
    if (isAudioFile(file) || isLrcFile(file)) {
      entries.push({ file, handle: null, relPath: file.webkitRelativePath || file.name });
    }
  }
  return entries;
}

/**
 * Multi-layer deduplication index covering BOTH newly imported tracks and legacy tracks
 * that were saved before fileKey/fileName/fileSize existed.
 */
function buildDedupIndex(existingTracks) {
  const fileKeys = new Set();
  const titleArtistKeys = new Set();
  const baseNameKeys = new Set();
  for (const tr of existingTracks) {
    if (tr.fileKey) fileKeys.add(tr.fileKey.toLowerCase());
    if (tr.fileName && tr.fileSize) {
      fileKeys.add(`${tr.fileName.toLowerCase()}::${tr.fileSize}`);
    }
    const normTitle = normalizeText(tr.title || '');
    const normArtist = normalizeText(tr.artist || '');
    if (normTitle) {
      titleArtistKeys.add(`${normTitle}::${normArtist}`);
      if (!normArtist || normArtist === 'unknown artist') {
        baseNameKeys.add(normTitle);
      }
    }
    if (tr.fileName) {
      const normBase = normalizeText(stripExtension(tr.fileName));
      if (normBase) baseNameKeys.add(normBase);
    }
  }
  return { fileKeys, titleArtistKeys, baseNameKeys };
}

function isDuplicateTrack(dedup, { fileKey, title, artist, album }) {
  if (fileKey && dedup.fileKeys.has(fileKey.toLowerCase())) return true;
  const normTitle = normalizeText(title || '');
  const normArtist = normalizeText(artist || '');
  const normAlbum = normalizeText(album || '');
  if (normTitle && normArtist && normArtist !== 'unknown artist') {
    const key = normAlbum ? `${normTitle}::${normArtist}::${normAlbum}` : `${normTitle}::${normArtist}`;
    if (dedup.titleArtistKeys.has(key)) return true;
  }
  return false;
}

function registerTrackInDedup(dedup, { fileKey, title, artist, album }) {
  if (fileKey) dedup.fileKeys.add(fileKey.toLowerCase());
  const normTitle = normalizeText(title || '');
  const normArtist = normalizeText(artist || '');
  const normAlbum = normalizeText(album || '');
  if (normTitle && normArtist && normArtist !== 'unknown artist') {
    const key = normAlbum ? `${normTitle}::${normArtist}::${normAlbum}` : `${normTitle}::${normArtist}`;
    dedup.titleArtistKeys.add(key);
  }
}

async function processSingleAudio(entry, lrcByBase) {
  const { file, handle, relPath } = entry;
  const tags = await parseTagsOffThread(file);
  const baseName = stripExtension(file.name);
  const id = generateId('trk');

  // Priority: sidecar .lrc > embedded SYLT > FLAC SYNCEDLYRICS > embedded USLT
  let rawLyrics = null;
  let lyricSource = null;
  let parsedLyrics = null;
  const lowerBase = baseName.toLowerCase();
  if (lrcByBase.has(lowerBase)) {
    rawLyrics = lrcByBase.get(lowerBase);
    lyricSource = 'sidecar-lrc';
    parsedLyrics = parseLyrics(rawLyrics, lyricSource);
  } else if (tags.sylt && tags.sylt.length) {
    lyricSource = 'embedded-sylt';
    parsedLyrics = parseLyrics(tags.sylt, lyricSource);
    rawLyrics = JSON.stringify(tags.sylt);
  } else if (tags.syncedLyrics) {
    rawLyrics = tags.syncedLyrics;
    lyricSource = 'embedded-flac';
    parsedLyrics = parseLyrics(rawLyrics, lyricSource);
  } else if (tags.uslt) {
    rawLyrics = tags.uslt;
    lyricSource = tags.format === 'FLAC' ? 'embedded-flac' : 'embedded-uslt';
    parsedLyrics = parseLyrics(rawLyrics, lyricSource);
  }

  const folder = relPath && relPath.includes('/')
    ? relPath.split('/').slice(0, -1).join('/')
    : '';
  const title = tags.title || baseName;
  const artist = tags.artist || 'Unknown Artist';
  const fileKey = `${file.name.toLowerCase()}::${file.size || 0}`;

  const track = {
    id,
    title,
    artist,
    albumArtist: tags.albumArtist || '',
    album: tags.album || '',
    year: tags.year || '',
    duration: Number.isFinite(tags.duration) ? tags.duration : 0,
    format: tags.format || (file.name.split('.').pop() || '').toUpperCase(),
    sampleRate: tags.sampleRate || 0,
    track: tags.track || '',
    genre: tags.genre || '',
    cover: tags.cover || null,
    ph: hashToPlaceholder(title),
    lyricFormat: parsedLyrics?.format || null,
    lyricSource: lyricSource || null,
    fileName: file.name,
    fileSize: file.size || 0,
    fileKey,
    folder,
    hasHandle: Boolean(handle),
    addedAt: Date.now()
  };

  return {
    track,
    file,
    handle: handle || null,
    baseName,
    lyricsRecord: parsedLyrics && rawLyrics
      ? { id, raw: rawLyrics, source: lyricSource, format: parsedLyrics.format, updatedAt: Date.now() }
      : null
  };
}

/**
 * Fast, non-blocking batch importer with zero full-audio browser bloat.
 */
export async function streamImportEntries(entries, {
  existingTracks = [],
  autoSaveBlobs = false,
  memoryBlobs,
  signal = null,
  onProgress = () => {},
  onBatch = () => {},
  onLrcOnly = () => {}
} = {}) {
  if (!entries || !entries.length) {
    return { imported: 0, skipped: 0, cancelled: false };
  }

  const audioEntries = [];
  const lrcEntries = [];
  for (const e of entries) {
    if (isAudioFile(e.file)) audioEntries.push(e);
    else if (isLrcFile(e.file)) lrcEntries.push(e);
  }

  if (!audioEntries.length && lrcEntries.length) {
    const text = await lrcEntries[0].file.text();
    await onLrcOnly(text, lrcEntries[0].file.name);
    return { imported: 0, skipped: 0, cancelled: false };
  }

  const lrcByBase = new Map();
  for (const lrcEntry of lrcEntries) {
    try {
      const base = stripExtension(lrcEntry.file.name).toLowerCase();
      lrcByBase.set(base, await lrcEntry.file.text());
    } catch { /* ignore */ }
  }

  const dedup = buildDedupIndex(existingTracks);

  const candidates = [];
  let skipped = 0;
  for (const entry of audioEntries) {
    const fileKey = `${entry.file.name.toLowerCase()}::${entry.file.size || 0}`;
    if (dedup.fileKeys.has(fileKey)) {
      skipped++;
      continue;
    }
    candidates.push(entry);
  }

  const total = candidates.length;
  if (!total) {
    return { imported: 0, skipped, cancelled: false };
  }

  let processed = 0;
  let imported = 0;
  let firstBatchDone = false;
  let cursor = 0;
  onProgress({ processed: 0, total, imported: 0, skipped });

  const flushBatch = async (batchResults) => {
    if (!batchResults.length) return;
    const tracks = [];
    const blobRecords = [];
    const handleRecords = [];
    const lyricsRecords = [];
    for (const r of batchResults) {
      tracks.push(r.track);
      if (r.handle) {
        handleRecords.push({ id: r.track.id, handle: r.handle });
      } else if (autoSaveBlobs) {
        blobRecords.push({ id: r.track.id, blob: r.file });
      } else if (memoryBlobs) {
        memoryBlobs.set(r.track.id, r.file);
      }
      if (r.lyricsRecord) lyricsRecords.push(r.lyricsRecord);
    }
    // Watchdog: a wedged IndexedDB transaction must reject, never hang the dock.
    await withTimeout(Promise.all([
      db.saveTracksBatch(tracks),
      blobRecords.length ? db.saveBlobsBatch(blobRecords) : Promise.resolve(),
      handleRecords.length ? db.saveHandlesBatch(handleRecords) : Promise.resolve(),
      lyricsRecords.length ? db.saveLyricsBatch(lyricsRecords) : Promise.resolve()
    ]), IDB_BATCH_TIMEOUT_MS, 'idb-batch-timeout');
    imported += tracks.length;
    onBatch(tracks, { processed, total, imported, skipped });
  };

  while (cursor < total) {
    if (signal?.aborted) {
      return { imported, skipped, cancelled: true };
    }
    const batchSize = firstBatchDone ? BATCH_SIZE : FIRST_BATCH_SIZE;
    const slice = candidates.slice(cursor, cursor + batchSize);
    cursor += slice.length;

    const batchResults = [];
    for (let i = 0; i < slice.length; i += WORKER_CONCURRENCY) {
      if (signal?.aborted) break;
      const chunk = slice.slice(i, i + WORKER_CONCURRENCY);
      const settled = await Promise.all(
        chunk.map((entry) => processSingleAudio(entry, lrcByBase).catch(() => null))
      );
      for (const item of settled) {
        processed++;
        if (!item) continue;
        if (isDuplicateTrack(dedup, {
          fileKey: item.track.fileKey,
          baseName: item.baseName,
          title: item.track.title,
          artist: item.track.artist
        })) {
          skipped++;
          continue;
        }
        registerTrackInDedup(dedup, {
          fileKey: item.track.fileKey,
          baseName: item.baseName,
          title: item.track.title,
          artist: item.track.artist
        });
        batchResults.push(item);
      }
      onProgress({ processed, total, imported: imported + batchResults.length, skipped });
    }

    await flushBatch(batchResults);
    firstBatchDone = true;
    if (cursor < total) {
      await yieldToBrowser();
    }
  }

  return { imported, skipped, cancelled: Boolean(signal?.aborted) };
}

/**
 * Resolves a playable File/Blob for a track ID:
 * memory session cache -> native FileSystemFileHandle -> legacy IndexedDB blob.
 */
const handleBlobLru = new Map();
function rememberHandleBlob(trackId, file) {
  if (handleBlobLru.has(trackId)) handleBlobLru.delete(trackId);
  handleBlobLru.set(trackId, file);
  while (handleBlobLru.size > MAX_HANDLE_BLOB_CACHE) {
    const oldest = handleBlobLru.keys().next().value;
    handleBlobLru.delete(oldest);
  }
}

export async function inspectLibraryHandles() {
  const supported = supportsNativeDirectoryPicker();
  if (!supported) {
    return { supported: false, totalHandles: 0, writableCount: 0, pendingCount: 0 };
  }
  const records = await db.getAllHandles().catch(() => []);
  let writableCount = 0;
  let pendingCount = 0;
  for (const rec of records) {
    const h = rec?.handle;
    if (!h || typeof h.queryPermission !== 'function') continue;
    try {
      const perm = await h.queryPermission({ mode: 'readwrite' });
      if (perm === 'granted') writableCount++;
      else pendingCount++;
    } catch {
      pendingCount++;
    }
  }
  return {
    supported: true,
    totalHandles: writableCount + pendingCount,
    writableCount,
    pendingCount
  };
}

export async function requestLibraryWritePermission() {
  const supported = supportsNativeDirectoryPicker();
  if (!supported) {
    return { supported: false, totalHandles: 0, writableCount: 0, pendingCount: 0, newlyGranted: 0 };
  }
  const records = await db.getAllHandles().catch(() => []);
  let writableCount = 0;
  let pendingCount = 0;
  let newlyGranted = 0;
  for (const rec of records) {
    const h = rec?.handle;
    if (!h || typeof h.queryPermission !== 'function') continue;
    try {
      let perm = await h.queryPermission({ mode: 'readwrite' });
      if (perm === 'granted') {
        writableCount++;
        continue;
      }
      if (typeof h.requestPermission === 'function') {
        perm = await h.requestPermission({ mode: 'readwrite' });
        if (perm === 'granted') {
          writableCount++;
          newlyGranted++;
        } else {
          pendingCount++;
        }
      } else {
        pendingCount++;
      }
    } catch {
      pendingCount++;
    }
  }
  return {
    supported: true,
    totalHandles: writableCount + pendingCount,
    writableCount,
    pendingCount,
    newlyGranted
  };
}

export async function resolveTrackBlob(trackId, memoryBlobs) {
  if (memoryBlobs?.has(trackId)) return memoryBlobs.get(trackId);
  if (handleBlobLru.has(trackId)) {
    const cached = handleBlobLru.get(trackId);
    handleBlobLru.delete(trackId);
    handleBlobLru.set(trackId, cached);
    return cached;
  }
  const handle = await db.getHandle(trackId).catch(() => null);
  if (handle) {
    try {
      const perm = await handle.queryPermission?.({ mode: 'read' });
      if (perm !== 'granted') {
        const req = await handle.requestPermission?.({ mode: 'read' });
        if (req !== 'granted') return null;
      }
      const file = await handle.getFile();
      rememberHandleBlob(trackId, file);
      return file;
    } catch {
      return null;
    }
  }
  return db.getBlob(trackId);
}

async function writeTaggedBlobToHandleOrDownload(track, taggedBlob, { onBeforeWrite, onAfterWrite, suffix = '_updated' } = {}) {
  const handle = await db.getHandle(track.id).catch(() => null);
  let writeError = null;
  if (handle && typeof handle.createWritable === 'function') {
    try {
      let perm = await handle.queryPermission?.({ mode: 'readwrite' });
      if (perm !== 'granted') {
        perm = await handle.requestPermission?.({ mode: 'readwrite' });
      }
      if (perm === 'granted') {
        if (typeof onBeforeWrite === 'function') await onBeforeWrite();
        try {
          if (!taggedBlob || taggedBlob.size === 0) {
            throw new Error('empty-blob');
          }
          const writable = await handle.createWritable({ keepExistingData: false });
          try {
            await writable.write(taggedBlob);
            await writable.close();
          } catch (writeErr) {
            if (typeof writable.abort === 'function') {
              await writable.abort().catch(() => {});
            }
            throw writeErr;
          }
          try {
            const fresh = await handle.getFile();
            rememberHandleBlob(track.id, fresh);
          } catch { /* ignore */ }
          if (typeof onAfterWrite === 'function') await onAfterWrite(taggedBlob);
          return { mode: 'disk', blob: taggedBlob };
        } catch (innerErr) {
          if (typeof onAfterWrite === 'function') await onAfterWrite(null);
          throw innerErr;
        }
      } else {
        writeError = new Error('permission-denied');
      }
    } catch (err) {
      writeError = err;
      console.warn('[ODINE] Direct disk write failed:', err?.name, err?.message);
    }
  } else {
    writeError = new Error('no-handle');
  }

  const a = document.createElement('a');
  a.href = URL.createObjectURL(taggedBlob);
  a.download = `${(track.title || 'track').replace(/[\\/:*?"<>|]/g, '_')}${suffix}.mp3`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 3000);
  return { mode: 'download', blob: taggedBlob, reason: writeError?.name || writeError?.message || 'unknown' };
}

/**
 * Embeds lyrics (USLT + SYLT) into an MP3 file.
 * Writes directly back to disk via FileSystemFileHandle when writable; otherwise downloads.
 */
export async function embedLyricsIntoTrackFile(track, lrcText, parsedLines = [], langCode = 'fas', memoryBlobs = null, hooks = {}) {
  if (!track) throw new Error('no-track');
  if ((track.format || '').toUpperCase() !== 'MP3') {
    throw new Error('not-mp3');
  }
  const blob = await resolveTrackBlob(track.id, memoryBlobs);
  if (!blob) throw new Error('no-blob');
  const taggedBlob = await embedLyricsInMp3(blob, lrcText, parsedLines, langCode);
  if (memoryBlobs?.has(track.id)) memoryBlobs.set(track.id, taggedBlob);
  rememberHandleBlob(track.id, taggedBlob);
  return writeTaggedBlobToHandleOrDownload(track, taggedBlob, { ...hooks, suffix: '_lyrics' });
}

/**
 * Embeds full ID3v2.3 tags, optional album art, and optional lyrics into an MP3 file.
 */
export async function embedTagsAndLyricsIntoTrackFile(track, tagOpts, memoryBlobs = null, hooks = {}) {
  if (!track) throw new Error('no-track');
  if ((track.format || '').toUpperCase() !== 'MP3') {
    throw new Error('not-mp3');
  }
  const blob = await resolveTrackBlob(track.id, memoryBlobs);
  if (!blob) throw new Error('no-blob');
  const taggedBlob = await writeId3TagsAndLyrics(blob, tagOpts);
  if (memoryBlobs?.has(track.id)) memoryBlobs.set(track.id, taggedBlob);
  rememberHandleBlob(track.id, taggedBlob);
  return writeTaggedBlobToHandleOrDownload(track, taggedBlob, { ...hooks, suffix: '_tagged' });
}