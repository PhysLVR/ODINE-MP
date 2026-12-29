import { db } from "../storage/db.js";
import { store } from "./store.js";
import { t } from "../i18n/index.js";
import { parseAudioFileTags } from "../audio/tags.js";
import {
  embedLyricsInMp3,
  writeId3TagsAndLyrics,
  writeAudioTagsAndLyrics,
} from "../audio/tagWriter.js";
import { parseLyrics, serializeToLrc } from "../lyrics/parser.js";
import {
  generateId,
  hashToPlaceholder,
  normalizeText,
  stripExtension,
} from "./utils.js";

/**
 * ODINE — High-Performance Background Library Importer
 * · Desktop: metadata parsing off the Main Thread in a dedicated Web Worker
 * · Mobile: main-thread header-slice parsing (SAF File clones are unreliable in workers)
 * · Android picker requested in 'read' mode (readwrite is rejected there)
 * · Folder SOURCE handles are persisted: one permission grant per folder covers
 *   every track, resolved lazily through the directory tree — never per-file prompts
 * · Imported File snapshots stay in the session memory cache (cheap references,
 *   bytes remain on disk) so playback/editing never re-prompts after import
 * · Stall-guarded, abortable folder walking; batched single-transaction IDB writes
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
  return /android/i.test(navigator.userAgent || "");
}
export function isIOS() {
  const ua = navigator.userAgent || "";
  return (
    /iP(hone|ad|od)/.test(ua) ||
    (/Macintosh/.test(ua) && (navigator.maxTouchPoints || 0) > 1)
  );
}
export function isMobileDevice() {
  return isAndroid() || isIOS();
}

/* ── Shared async guards ────────────────────────────────────── */
function withTimeout(promise, ms, label = "timeout") {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(label)), ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}
function abortError() {
  const err = new Error("scan-aborted");
  err.name = "AbortError";
  return err;
}

/* ── Localized import-flow messages (delegates to main i18n) ─ */
export function importMsg(key, params = {}) {
  return t(`import.${key}`, params);
}

/* ── Dedicated Web Worker (desktop only) ────────────────────── */
let tagWorker = null;
let workerFailed = false;
let workerSeq = 0;
const workerCallbacks = new Map();

function permanentlyDisableWorker() {
  workerFailed = true;
  try {
    tagWorker?.terminate();
  } catch {
    /* ignore */
  }
  tagWorker = null;
  workerCallbacks.forEach((cb) => cb({}));
  workerCallbacks.clear();
}

function getTagWorker() {
  if (workerFailed || isMobileDevice()) return null;
  if (tagWorker) return tagWorker;
  try {
    tagWorker = new Worker(new URL("./importWorker.js", import.meta.url), {
      type: "module",
    });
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

const SAF_STREAM_BASE = "https://odine.local/__odine_saf__?uri=";
let safScanSeq = 0;
const safScanHandlers = new Map();
let safPickResolver = null;

export function hasNativeSafBridge() {
  return Boolean(
    typeof window !== "undefined" &&
      window.OdineNativeSAF &&
      typeof window.OdineNativeSAF.isAvailable === "function" &&
      window.OdineNativeSAF.isAvailable(),
  );
}

async function fetchSafFile(meta) {
  const uri = meta?.uri || meta?.safUri;
  if (!uri) throw new Error("missing-saf-uri");
  const res = await fetch(`${SAF_STREAM_BASE}${encodeURIComponent(uri)}`);
  if (!res.ok) throw new Error(`saf-fetch-${res.status}`);
  const blob = await res.blob();
  return new File([blob], meta.name || "audio", {
    type: meta.mime || meta.safMime || blob.type || "application/octet-stream",
    lastModified: meta.lastModified || Date.now(),
  });
}

function createSafFolderHandle(treeUri, name = "Folder") {
  return {
    kind: "directory",
    name: name || "Folder",
    isSafBridge: true,
    treeUri,
    async queryPermission() {
      if (!hasNativeSafBridge()) return "prompt";
      try {
        return window.OdineNativeSAF.hasFolderPermission(treeUri)
          ? "granted"
          : "prompt";
      } catch {
        return "prompt";
      }
    },
    async requestPermission() {
      if (!hasNativeSafBridge()) return "denied";
      try {
        if (window.OdineNativeSAF.hasFolderPermission(treeUri)) return "granted";
        return "prompt";
      } catch {
        return "prompt";
      }
    },
    async isSameEntry(other) {
      return Boolean(other?.isSafBridge && other.treeUri === treeUri);
    },
  };
}

function pickSafFolder() {
  if (!hasNativeSafBridge()) return Promise.reject(new Error("unsupported"));
  return new Promise((resolve, reject) => {
    if (safPickResolver) {
      const prev = safPickResolver;
      safPickResolver = null;
      prev.resolve(null);
    }
    safPickResolver = { resolve, reject };
    window.__odineSafPickCallback = (res) => {
      const pending = safPickResolver;
      safPickResolver = null;
      if (!pending) return;
      if (res?.ok && res.uri) {
        pending.resolve(createSafFolderHandle(res.uri, res.name || "Folder"));
      } else if (res?.cancelled) {
        pending.resolve(null);
      } else {
        pending.reject(new Error(res?.error || "picker-failed"));
      }
    };
    try {
      window.OdineNativeSAF.pickFolder();
    } catch (err) {
      safPickResolver = null;
      reject(err);
    }
  });
}

async function scanSafFolder(treeUri, { signal = null, onFound = null } = {}) {
  if (!hasNativeSafBridge()) throw new Error("unsupported");
  const cbId = `saf_${++safScanSeq}_${Date.now()}`;
  if (!window.__odineSafScanCallback) {
    window.__odineSafScanCallback = (id, payload) => {
      const h = safScanHandlers.get(id);
      if (!h) return;
      safScanHandlers.delete(id);
      h.resolve(payload);
    };
    window.__odineSafScanProgress = (id, count) => {
      const h = safScanHandlers.get(id);
      if (h?.onFound) {
        try {
          h.onFound(count);
        } catch {
          /* ignore */
        }
      }
    };
  }
  const payload = await new Promise((resolve, reject) => {
    const onAbort = () => {
      safScanHandlers.delete(cbId);
      reject(abortError());
    };
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    safScanHandlers.set(cbId, {
      onFound,
      resolve: (res) => {
        if (signal) signal.removeEventListener("abort", onAbort);
        resolve(res);
      },
    });
    try {
      window.OdineNativeSAF.scanFolderAsync(treeUri, cbId);
    } catch (err) {
      if (signal) signal.removeEventListener("abort", onAbort);
      safScanHandlers.delete(cbId);
      reject(err);
    }
  });
  if (!payload?.ok) {
    throw new Error(payload?.error || "scan-failed");
  }
  const rawFiles = Array.isArray(payload.files) ? payload.files : [];
  return rawFiles.map((f) => ({
    file: {
      name: f.name || "audio",
      size: f.size || 0,
      type: f.mime || "",
      lastModified: f.lastModified || 0,
    },
    handle: null,
    relPath: f.relPath || f.name || "audio",
    safUri: f.uri,
    safMime: f.mime || "",
    isSafStub: true,
  }));
}

export function supportsNativeDirectoryPicker() {
  return (
    hasNativeSafBridge() ||
    (typeof window !== "undefined" &&
      typeof window.showDirectoryPicker === "function")
  );
}

function yieldToBrowser() {
  return new Promise((resolve) => {
    if (typeof requestIdleCallback === "function") {
      requestIdleCallback(() => resolve(), { timeout: 60 });
    } else {
      setTimeout(resolve, 16);
    }
  });
}

function isAudioFile(file) {
  return Boolean(
    file &&
    ((file.type && file.type.startsWith("audio/")) ||
      AUDIO_EXT_RE.test(file.name || "")),
  );
}
function isLrcFile(file) {
  return Boolean(file && LRC_EXT_RE.test(file.name || ""));
}

/**
 * Opens the native OS folder picker.
 * Android: single 'read' call. Desktop: 'readwrite' first, one 'read' retry.
 */
export async function pickNativeFolder() {
  if (hasNativeSafBridge()) {
    return pickSafFolder();
  }
  if (!supportsNativeDirectoryPicker()) {
    throw new Error("unsupported");
  }
  const mode = isAndroid() ? "read" : "readwrite";
  try {
    return await window.showDirectoryPicker({ mode });
  } catch (err) {
    if (err?.name === "AbortError") return null;
    if (!isAndroid() && mode === "readwrite") {
      try {
        return await window.showDirectoryPicker({ mode: "read" });
      } catch (err2) {
        if (err2?.name === "AbortError") return null;
        throw err2;
      }
    }
    throw err;
  }
}

/* ── Persisted folder SOURCES (one grant covers the whole tree) ── */
const deniedSourceIdsThisSession = new Set();

export async function getFolderSources() {
  const list = await db.getMeta("folderSources", []).catch(() => []);
  if (!Array.isArray(list)) return [];
  return list.map((s) => {
    if (s?.safTreeUri && !s.handle) {
      return { ...s, handle: createSafFolderHandle(s.safTreeUri, s.name) };
    }
    return s;
  });
}

async function saveFolderSources(list) {
  const serializable = (Array.isArray(list) ? list : []).map((s) => {
    if (s?.safTreeUri || s?.handle?.isSafBridge) {
      const { handle, ...rest } = s;
      return {
        ...rest,
        safTreeUri: s.safTreeUri || handle?.treeUri || null,
        name: s.name || handle?.name || "Folder",
      };
    }
    return s;
  });
  await db.setMeta("folderSources", serializable).catch(() => {});
}

async function findMatchingSourceIndex(list, dirHandle) {
  for (let i = 0; i < list.length; i++) {
    const s = list[i];
    if (dirHandle?.isSafBridge && s?.safTreeUri) {
      if (s.safTreeUri === dirHandle.treeUri) return i;
      continue;
    }
    if (!s?.handle) continue;
    try {
      if (typeof s.handle.isSameEntry === "function") {
        if (await s.handle.isSameEntry(dirHandle)) return i;
        continue;
      }
    } catch {
      /* fall through to name match */
    }
    if ((s.handle.name || s.name) === (dirHandle.name || "")) return i;
  }
  return -1;
}

/**
 * Links existing tracks without sourceId whose relPath or folder starts with
 * the folder source's root name so legacy imports inherit folder-level access.
 */
async function relinkLegacyTracksToSource(source, existingTracks = null) {
  if (!source?.id || !source?.name) return 0;
  const tracks = existingTracks || (await db.getAllTracks().catch(() => []));
  const rootName = source.name;
  const prefix = `${rootName}/`;
  const updated = [];
  for (const tr of tracks) {
    if (!tr || tr.sourceId) continue;
    const rel = String(tr.relPath || "");
    const folder = String(tr.folder || "");
    if (rel.startsWith(prefix) || folder === rootName || folder.startsWith(prefix)) {
      tr.sourceId = source.id;
      tr.sourceName = rootName;
      updated.push(tr);
    }
  }
  if (updated.length) {
    await db.saveTracksBatch(updated).catch(() => {});
  }
  return updated.length;
}

export async function registerFolderSource(dirHandle) {
  if (!dirHandle) return null;
  const list = await getFolderSources();
  const idx = await findMatchingSourceIndex(list, dirHandle);
  const now = Date.now();
  if (idx >= 0) {
    const existing = list[idx];
    existing.handle = dirHandle;
    if (dirHandle.isSafBridge) existing.safTreeUri = dirHandle.treeUri;
    existing.name = dirHandle.name || existing.name || "Folder";
    existing.lastSyncedAt = now;
    if (typeof existing.autoSync !== "boolean") existing.autoSync = true;
    await saveFolderSources(list);
    deniedSourceIdsThisSession.delete(existing.id);
    await relinkLegacyTracksToSource(existing);
    return existing.id;
  }
  const id = generateId("src");
  const entry = {
    id,
    handle: dirHandle,
    safTreeUri: dirHandle.isSafBridge ? dirHandle.treeUri : null,
    name: dirHandle.name || "Folder",
    addedAt: now,
    lastSyncedAt: now,
    trackCount: 0,
    autoSync: true,
  };
  list.push(entry);
  await saveFolderSources(list);
  deniedSourceIdsThisSession.delete(id);
  await relinkLegacyTracksToSource(entry);
  return id;
}

export async function inspectFolderSources(tracksSnapshot = null) {
  const list = await getFolderSources();
  const tracks = tracksSnapshot || (await db.getAllTracks().catch(() => []));
  const counts = new Map();
  for (const tr of tracks) {
    if (tr?.sourceId) {
      counts.set(tr.sourceId, (counts.get(tr.sourceId) || 0) + 1);
    }
  }
  const out = [];
  for (const s of list) {
    if (!s?.id) continue;
    let permission = "unsupported";
    if (s.handle && typeof s.handle.queryPermission === "function") {
      try {
        permission = await s.handle.queryPermission({ mode: "read" });
      } catch {
        permission = "prompt";
      }
    } else if (s.handle) {
      permission = "granted";
    }
    const trackCount = counts.get(s.id) || 0;
    out.push({
      id: s.id,
      name: s.handle?.name || s.name || "Folder",
      addedAt: s.addedAt || 0,
      lastSyncedAt: s.lastSyncedAt || s.addedAt || 0,
      autoSync: s.autoSync !== false,
      trackCount,
      permission,
      hasHandle: Boolean(s.handle),
    });
  }
  return out;
}

export async function requestFolderPermission(sourceId, mode = "read") {
  const list = await getFolderSources();
  const source = list.find((s) => s?.id === sourceId);
  if (!source?.handle) return "unsupported";
  const safeMode = isAndroid() ? "read" : mode;
  try {
    let perm = await source.handle.queryPermission?.({ mode: safeMode });
    if (perm !== "granted" && typeof source.handle.requestPermission === "function") {
      perm = await source.handle.requestPermission({ mode: safeMode });
    }
    if (perm === "granted") {
      deniedSourceIdsThisSession.delete(sourceId);
    } else {
      deniedSourceIdsThisSession.add(sourceId);
    }
    return perm || "denied";
  } catch {
    return "prompt";
  }
}

export async function toggleFolderAutoSync(sourceId, enabled) {
  const list = await getFolderSources();
  const source = list.find((s) => s?.id === sourceId);
  if (!source) return false;
  source.autoSync = Boolean(enabled);
  await saveFolderSources(list);
  return source.autoSync;
}

export async function removeFolderSource(sourceId, { deleteTracks = false } = {}) {
  const list = await getFolderSources();
  const target = list.find((s) => s?.id === sourceId);
  if (target?.safTreeUri && hasNativeSafBridge()) {
    try {
      window.OdineNativeSAF.removePersistedFolder(target.safTreeUri);
    } catch {
      /* ignore */
    }
  }
  const next = list.filter((s) => s?.id !== sourceId);
  await saveFolderSources(next);
  deniedSourceIdsThisSession.delete(sourceId);
  const removedTrackIds = [];
  if (deleteTracks) {
    const tracks = await db.getAllTracks().catch(() => []);
    for (const tr of tracks) {
      if (tr?.sourceId === sourceId) {
        removedTrackIds.push(tr.id);
        await db.deleteTrack(tr.id).catch(() => {});
      }
    }
  }
  return { removed: list.length - next.length, removedTrackIds };
}

export async function markFolderSourceSynced(sourceId, trackCount = null) {
  const list = await getFolderSources();
  const source = list.find((s) => s?.id === sourceId);
  if (!source) return;
  source.lastSyncedAt = Date.now();
  if (typeof trackCount === "number") source.trackCount = trackCount;
  await saveFolderSources(list);
}

/**
 * Re-scans a persisted folder source to pick up new audio/LRC files without
 * forcing the user to re-pick or re-import existing tracks.
 */
export async function syncFolderSource(
  sourceId,
  {
    existingTracks = [],
    autoSaveBlobs = false,
    memoryBlobs = null,
    requestPermission = false,
    signal = null,
    onFound = null,
    onProgress = () => {},
    onBatch = () => {},
  } = {},
) {
  const list = await getFolderSources();
  const source = list.find((s) => s?.id === sourceId);
  if (!source?.handle) {
    return { sourceId, name: source?.name || "", status: "missing", imported: 0, skipped: 0 };
  }
  const folderName = source.handle.name || source.name || "Folder";
  let perm = "granted";
  if (typeof source.handle.queryPermission === "function") {
    try {
      perm = await source.handle.queryPermission({ mode: "read" });
    } catch {
      perm = "prompt";
    }
  }
  if (perm !== "granted") {
    if (!requestPermission) {
      return { sourceId, name: folderName, status: "needs-permission", imported: 0, skipped: 0 };
    }
    perm = await requestFolderPermission(sourceId, "read");
    if (perm !== "granted") {
      return { sourceId, name: folderName, status: "needs-permission", imported: 0, skipped: 0 };
    }
  }

  await relinkLegacyTracksToSource(source, existingTracks);

  const entries = await collectFolderEntries(source.handle, { signal, onFound });

  // Detect & prune tracks from this folder whose files were deleted or moved.
  // Only run on a full, non-aborted scan to avoid accidental removals.
  const removedIds = [];
  if (!signal?.aborted) {
    const presentRelPaths = new Set();
    const presentFileKeys = new Set();
    for (const e of entries) {
      if (!e?.file || !AUDIO_EXT_RE.test(e.file.name || "")) continue;
      if (e.relPath) presentRelPaths.add(String(e.relPath).toLowerCase());
      const fk = `${(e.file.name || "").toLowerCase()}::${e.file.size || 0}`;
      presentFileKeys.add(fk);
    }
    const candidates = (existingTracks || []).filter(
      (tr) => tr && tr.sourceId === sourceId,
    );
    for (const tr of candidates) {
      const rel = tr.relPath ? String(tr.relPath).toLowerCase() : "";
      const fk = tr.fileKey ? String(tr.fileKey).toLowerCase() : "";
      const stillExists =
        (rel && presentRelPaths.has(rel)) || (fk && presentFileKeys.has(fk));
      if (!stillExists) {
        removedIds.push(tr.id);
      }
    }
    if (removedIds.length) {
      for (const id of removedIds) {
        try {
          await db.deleteTrack(id);
        } catch {
          /* ignore individual deletion errors */
        }
        if (memoryBlobs && typeof memoryBlobs.delete === "function") {
          memoryBlobs.delete(id);
        }
      }
    }
  }

  if (!entries.length) {
    await markFolderSourceSynced(sourceId);
    return {
      sourceId,
      name: folderName,
      status: "ok",
      imported: 0,
      skipped: 0,
      removed: removedIds.length,
      removedIds,
    };
  }
  const res = await streamImportEntries(entries, {
    existingTracks,
    autoSaveBlobs,
    memoryBlobs,
    dirHandle: source.handle,
    signal,
    onProgress,
    onBatch,
  });
  await markFolderSourceSynced(sourceId);
  return {
    sourceId,
    name: folderName,
    status: res.cancelled ? "cancelled" : "ok",
    imported: res.imported || 0,
    skipped: res.skipped || 0,
    removed: removedIds.length,
    removedIds,
  };
}

export async function syncAllFolderSources({
  onlyAutoSync = false,
  requestPermission = false,
  existingTracks = [],
  autoSaveBlobs = false,
  memoryBlobs = null,
  signal = null,
  onProgress = () => {},
  onBatch = () => {},
} = {}) {
  const list = await getFolderSources();
  const targets = onlyAutoSync ? list.filter((s) => s?.autoSync !== false) : list;
  const results = [];
  let totalImported = 0;
  let totalSkipped = 0;
  let totalRemoved = 0;
  const removedIds = [];
  let needsPermission = 0;
  const workingTracks = [...existingTracks];
  for (const s of targets) {
    if (signal?.aborted) break;
    const res = await syncFolderSource(s.id, {
      existingTracks: workingTracks,
      autoSaveBlobs,
      memoryBlobs,
      requestPermission,
      signal,
      onProgress,
      onBatch: (batchTracks, meta) => {
        workingTracks.push(...batchTracks);
        onBatch(batchTracks, meta);
      },
    }).catch(() => ({
      sourceId: s.id,
      name: s.name || "Folder",
      status: "error",
      imported: 0,
      skipped: 0,
      removed: 0,
      removedIds: [],
    }));
    results.push(res);
    totalImported += res.imported || 0;
    totalSkipped += res.skipped || 0;
    totalRemoved += res.removed || 0;
    if (res.removedIds?.length) {
      const rmSet = new Set(res.removedIds);
      removedIds.push(...res.removedIds);
      for (let i = workingTracks.length - 1; i >= 0; i--) {
        if (rmSet.has(workingTracks[i].id)) workingTracks.splice(i, 1);
      }
    }
    if (res.status === "needs-permission") needsPermission++;
  }
  return { results, totalImported, totalSkipped, totalRemoved, removedIds, needsPermission };
}

async function resolveFileFromSource(source, track) {
  let segs = String(track.relPath || "")
    .split("/")
    .filter(Boolean);
  const rootName = source.handle.name || source.name || "";
  if (segs.length && segs[0] === rootName) segs = segs.slice(1);
  const fileName = segs.pop() || track.fileName;
  if (!fileName) return null;
  let dir = source.handle;
  for (const seg of segs) {
    dir = await dir.getDirectoryHandle(seg);
  }
  const fileHandle = await dir.getFileHandle(fileName);
  return fileHandle.getFile();
}

/* ── Robust directory iteration (entries / values / iterable) ── */
async function* iterateDirEntries(dirHandle) {
  if (typeof dirHandle.entries === "function") {
    for await (const pair of dirHandle.entries()) yield pair;
  } else if (typeof dirHandle.values === "function") {
    for await (const entry of dirHandle.values()) yield [entry.name, entry];
  } else {
    for await (const entry of dirHandle) yield [entry.name, entry];
  }
}

/**
 * Lazily walks a FileSystemDirectoryHandle recursively, yielding { file, handle, relPath }.
 */
export async function* walkDirectoryHandle(
  dirHandle,
  prefix = "",
  signal = null,
  progressRef = null,
) {
  const folderName = prefix || dirHandle.name || "";
  for await (const [name, entry] of iterateDirEntries(dirHandle)) {
    if (signal?.aborted) return;
    if (progressRef) progressRef.ts = Date.now();
    const relPath = folderName ? `${folderName}/${name}` : name;
    if (entry.kind === "directory") {
      try {
        yield* walkDirectoryHandle(entry, relPath, signal, progressRef);
      } catch {
        // One unreadable subfolder must not kill the whole import
      }
    } else if (entry.kind === "file") {
      if (AUDIO_EXT_RE.test(name) || LRC_EXT_RE.test(name)) {
        try {
          const file = await withTimeout(
            entry.getFile(),
            GETFILE_TIMEOUT_MS,
            "getfile-timeout",
          );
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
 * Collects all audio/LRC entries of a picked folder with a stall watchdog.
 */
export async function collectFolderEntries(
  dirHandle,
  {
    signal = null,
    onFound = null,
    stallTimeoutMs = SCAN_STALL_TIMEOUT_MS,
  } = {},
) {
  if (dirHandle?.isSafBridge) {
    return scanSafFolder(dirHandle.treeUri, { signal, onFound });
  }
  const entries = [];
  const progress = { ts: Date.now() };
  const walker = walkDirectoryHandle(
    dirHandle,
    dirHandle.name,
    signal,
    progress,
  );
  try {
    while (true) {
      if (signal?.aborted) throw abortError();
      const idleFor = Date.now() - progress.ts;
      if (idleFor > stallTimeoutMs) throw new Error("scan-stalled");
      const waitMs = Math.max(1000, stallTimeoutMs - idleFor + 1000);
      let next;
      try {
        next = await withTimeout(walker.next(), waitMs, "scan-stalled");
      } catch (err) {
        if (signal?.aborted) throw abortError();
        throw err;
      }
      if (next.done) break;
      entries.push(next.value);
      if (onFound) {
        try {
          onFound(entries.length, next.value);
        } catch {
          /* ignore */
        }
      }
    }
  } finally {
    try {
      walker.return?.();
    } catch {
      /* ignore */
    }
  }
  return entries;
}

async function readEntryFiles(entry, prefix = "") {
  const out = [];
  if (entry.isFile) {
    if (!AUDIO_EXT_RE.test(entry.name) && !LRC_EXT_RE.test(entry.name))
      return out;
    const file = await new Promise((resolve) =>
      entry.file(resolve, () => resolve(null)),
    );
    if (file)
      out.push({
        file,
        handle: null,
        relPath: prefix ? `${prefix}/${file.name}` : file.name,
      });
  } else if (entry.isDirectory) {
    const reader = entry.createReader();
    const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
    let batch = [];
    do {
      batch = await new Promise((resolve) =>
        reader.readEntries(resolve, () => resolve([])),
      );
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

  const hasHandles = items.some(
    (it) => typeof it.getAsFileSystemHandle === "function",
  );
  if (hasHandles) {
    const handlePromises = [];
    const fallbacks = [];
    for (const item of items) {
      if (item.kind !== "file") continue;
      fallbacks.push(item.getAsFile?.() || null);
      handlePromises.push(item.getAsFileSystemHandle().catch(() => null));
    }
    const handles = await Promise.all(handlePromises);
    for (let i = 0; i < handles.length; i++) {
      if (signal?.aborted) break;
      const handle = handles[i];
      if (handle) {
        try {
          if (handle.kind === "directory") {
            for await (const rec of walkDirectoryHandle(
              handle,
              handle.name,
              signal,
            )) {
              entries.push(rec);
            }
          } else if (handle.kind === "file") {
            const file = await handle.getFile();
            if (isAudioFile(file) || isLrcFile(file)) {
              entries.push({ file, handle, relPath: file.name });
            }
          }
          continue;
        } catch {
          /* fall through to fallback file */
        }
      }
      const fallbackFile = fallbacks[i];
      if (
        fallbackFile &&
        (isAudioFile(fallbackFile) || isLrcFile(fallbackFile))
      ) {
        entries.push({
          file: fallbackFile,
          handle: null,
          relPath: fallbackFile.name,
        });
      }
    }
    if (entries.length) return entries;
  }

  const hasWebkit = items.some(
    (it) => typeof it.webkitGetAsEntry === "function",
  );
  if (hasWebkit) {
    const webkitEntries = items
      .map((it) => it.webkitGetAsEntry?.() || null)
      .filter(Boolean);
    for (const entry of webkitEntries) {
      if (signal?.aborted) break;
      const found = await readEntryFiles(entry);
      entries.push(...found);
    }
    if (entries.length) return entries;
  }

  for (const file of fallbackFilesSnapshot) {
    if (isAudioFile(file) || isLrcFile(file)) {
      entries.push({
        file,
        handle: null,
        relPath: file.webkitRelativePath || file.name,
      });
    }
  }
  return entries;
}

/**
 * Multi-layer deduplication index covering BOTH newly imported tracks and legacy tracks.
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
    const normTitle = normalizeText(tr.title || "");
    const normArtist = normalizeText(tr.artist || "");
    if (normTitle) {
      titleArtistKeys.add(`${normTitle}::${normArtist}`);
      if (!normArtist || normArtist === "unknown artist") {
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
  const normTitle = normalizeText(title || "");
  const normArtist = normalizeText(artist || "");
  const normAlbum = normalizeText(album || "");
  if (normTitle && normArtist && normArtist !== "unknown artist") {
    const key = normAlbum
      ? `${normTitle}::${normArtist}::${normAlbum}`
      : `${normTitle}::${normArtist}`;
    if (dedup.titleArtistKeys.has(key)) return true;
  }
  return false;
}

function registerTrackInDedup(dedup, { fileKey, title, artist, album }) {
  if (fileKey) dedup.fileKeys.add(fileKey.toLowerCase());
  const normTitle = normalizeText(title || "");
  const normArtist = normalizeText(artist || "");
  const normAlbum = normalizeText(album || "");
  if (normTitle && normArtist && normArtist !== "unknown artist") {
    const key = normAlbum
      ? `${normTitle}::${normArtist}::${normAlbum}`
      : `${normTitle}::${normArtist}`;
    dedup.titleArtistKeys.add(key);
  }
}

async function processSingleAudio(entry, lrcByBase, sourceId = null) {
  const { handle, relPath } = entry;
  const file = entry.isSafStub
    ? await fetchSafFile({
        uri: entry.safUri,
        name: entry.file?.name,
        mime: entry.safMime,
        lastModified: entry.file?.lastModified,
      })
    : entry.file;
  const tags = await parseTagsOffThread(file);
  const baseName = stripExtension(file.name);
  const id = generateId("trk");

  // Priority: sidecar .lrc > embedded SYLT > FLAC SYNCEDLYRICS > embedded USLT
  let rawLyrics = null;
  let lyricSource = null;
  let parsedLyrics = null;
  const lowerBase = baseName.toLowerCase();
  if (lrcByBase.has(lowerBase)) {
    rawLyrics = lrcByBase.get(lowerBase);
    lyricSource = "sidecar-lrc";
    parsedLyrics = parseLyrics(rawLyrics, lyricSource);
  } else if (tags.sylt && tags.sylt.length) {
    const usltParsed = tags.uslt ? parseLyrics(tags.uslt, "embedded-uslt") : null;
    if (usltParsed?.format === "enhanced") {
      rawLyrics = tags.uslt;
      lyricSource = tags.format === "FLAC" ? "embedded-flac" : "embedded-uslt";
      parsedLyrics = usltParsed;
    } else {
      lyricSource = "embedded-sylt";
      parsedLyrics = parseLyrics(tags.sylt, lyricSource);
      rawLyrics = parsedLyrics ? serializeToLrc(parsedLyrics.lines) : null;
    }
  } else if (tags.syncedLyrics) {
    rawLyrics = tags.syncedLyrics;
    lyricSource = "embedded-flac";
    parsedLyrics = parseLyrics(rawLyrics, lyricSource);
  } else if (tags.uslt) {
    rawLyrics = tags.uslt;
    lyricSource = tags.format === "FLAC" ? "embedded-flac" : "embedded-uslt";
    parsedLyrics = parseLyrics(rawLyrics, lyricSource);
  }

  const folder =
    relPath && relPath.includes("/")
      ? relPath.split("/").slice(0, -1).join("/")
      : "";
  const title = tags.title || baseName;
  const artist = tags.artist || "Unknown Artist";
  const fileKey = `${file.name.toLowerCase()}::${file.size || 0}`;

  const track = {
    id,
    title,
    artist,
    albumArtist: tags.albumArtist || "",
    album: tags.album || "",
    year: tags.year || "",
    duration: Number.isFinite(tags.duration) ? tags.duration : 0,
    format: tags.format || (file.name.split(".").pop() || "").toUpperCase(),
    sampleRate: tags.sampleRate || 0,
    track: tags.track || "",
    genre: tags.genre || "",
    cover: tags.cover || null,
    ph: hashToPlaceholder(title),
    lyricFormat: parsedLyrics?.format || null,
    lyricSource: lyricSource || null,
    fileName: file.name,
    fileSize: file.size || 0,
    fileKey,
    folder,
    relPath: relPath || file.name,
    sourceId: sourceId || null,
    safUri: entry.safUri || null,
    hasHandle: Boolean(handle || entry.safUri),
    addedAt: Date.now(),
  };

  return {
    track,
    file,
    handle: handle || null,
    baseName,
    lyricsRecord:
      parsedLyrics && rawLyrics
        ? {
            id,
            raw: rawLyrics,
            source: lyricSource,
            format: parsedLyrics.format,
            updatedAt: Date.now(),
          }
        : null,
  };
}

/**
 * Fast, non-blocking batch importer with zero full-audio browser bloat.
 */
export async function streamImportEntries(
  entries,
  {
    existingTracks = [],
    autoSaveBlobs = false,
    memoryBlobs,
    dirHandle = null,
    signal = null,
    onProgress = () => {},
    onBatch = () => {},
    onLrcOnly = () => {},
  } = {},
) {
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
    const firstLrc = lrcEntries[0].isSafStub
      ? await fetchSafFile({
          uri: lrcEntries[0].safUri,
          name: lrcEntries[0].file?.name,
          mime: lrcEntries[0].safMime,
        })
      : lrcEntries[0].file;
    const text = await firstLrc.text();
    await onLrcOnly(text, firstLrc.name);
    return { imported: 0, skipped: 0, cancelled: false };
  }

  const lrcByBase = new Map();
  for (const lrcEntry of lrcEntries) {
    try {
      const base = stripExtension(lrcEntry.file.name).toLowerCase();
      const lrcFile = lrcEntry.isSafStub
        ? await fetchSafFile({
            uri: lrcEntry.safUri,
            name: lrcEntry.file?.name,
            mime: lrcEntry.safMime,
          })
        : lrcEntry.file;
      lrcByBase.set(base, await lrcFile.text());
    } catch {
      /* ignore */
    }
  }

  // Persist the folder SOURCE once — a single future permission grant covers all tracks
  const sourceId = dirHandle ? await registerFolderSource(dirHandle) : null;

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
      if (r.track.safUri) {
        // Native SAF tracks stream lazily on demand from content:// URI —
        // do not pin full audio bytes in RAM or duplicate them into IDB.
      } else {
        // Session memory cache ALWAYS holds the lazy File snapshot (a cheap
        // reference — audio bytes stay on disk). This guarantees zero permission
        // prompts for playback/editing for the whole session after import.
        if (memoryBlobs) memoryBlobs.set(r.track.id, r.file);
        if (r.handle) {
          handleRecords.push({ id: r.track.id, handle: r.handle });
        } else if (autoSaveBlobs) {
          blobRecords.push({ id: r.track.id, blob: r.file });
        }
      }
      if (r.lyricsRecord) lyricsRecords.push(r.lyricsRecord);
    }
    await withTimeout(
      Promise.all([
        db.saveTracksBatch(tracks),
        blobRecords.length ? db.saveBlobsBatch(blobRecords) : Promise.resolve(),
        handleRecords.length
          ? db.saveHandlesBatch(handleRecords)
          : Promise.resolve(),
        lyricsRecords.length
          ? db.saveLyricsBatch(lyricsRecords)
          : Promise.resolve(),
      ]),
      IDB_BATCH_TIMEOUT_MS,
      "idb-batch-timeout",
    );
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
        chunk.map((entry) =>
          processSingleAudio(entry, lrcByBase, sourceId).catch(() => null),
        ),
      );
      for (const item of settled) {
        processed++;
        if (!item) continue;
        if (
          isDuplicateTrack(dedup, {
            fileKey: item.track.fileKey,
            baseName: item.baseName,
            title: item.track.title,
            artist: item.track.artist,
          })
        ) {
          skipped++;
          continue;
        }
        registerTrackInDedup(dedup, {
          fileKey: item.track.fileKey,
          baseName: item.baseName,
          title: item.track.title,
          artist: item.track.artist,
        });
        batchResults.push(item);
      }
      onProgress({
        processed,
        total,
        imported: imported + batchResults.length,
        skipped,
      });
      // Phones parse tags on the main thread — yield every 2 files so the UI
      // stays responsive during big imports.
      if (isMobileDevice() && i + WORKER_CONCURRENCY < slice.length) {
        await yieldToBrowser();
      }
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
 * Resolves a playable File/Blob for a track ID without per-file prompts:
 * session memory → LRU → granted file handle → folder SOURCE (one grant for
 * the whole tree) → legacy per-file request → legacy IndexedDB blob.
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
  // Chrome/Android File System Access is read-only — the write panel must say so
  // truthfully instead of reporting a false "all writable" state.
  if (!supportsNativeDirectoryPicker() || isAndroid()) {
    return {
      supported: false,
      totalHandles: 0,
      writableCount: 0,
      pendingCount: 0,
    };
  }
  const records = await db.getAllHandles().catch(() => []);
  let writableCount = 0;
  let pendingCount = 0;
  for (const rec of records) {
    const h = rec?.handle;
    if (!h || typeof h.queryPermission !== "function") continue;
    try {
      const perm = await h.queryPermission({ mode: "readwrite" });
      if (perm === "granted") writableCount++;
      else pendingCount++;
    } catch {
      pendingCount++;
    }
  }
  return {
    supported: true,
    totalHandles: writableCount + pendingCount,
    writableCount,
    pendingCount,
  };
}

export async function requestLibraryWritePermission() {
  if (!supportsNativeDirectoryPicker() || isAndroid()) {
    return {
      supported: false,
      totalHandles: 0,
      writableCount: 0,
      pendingCount: 0,
      newlyGranted: 0,
    };
  }
  const before = await inspectLibraryHandles();

  // ONE request per folder SOURCE covers every child file (desktop semantics)
  const sources = await getFolderSources();
  for (const s of sources) {
    const h = s?.handle;
    if (!h || typeof h.queryPermission !== "function") continue;
    try {
      let perm = await h.queryPermission({ mode: "readwrite" });
      if (perm !== "granted" && typeof h.requestPermission === "function") {
        await h.requestPermission({ mode: "readwrite" });
      }
    } catch {
      /* gesture consumed or denied — final inspect reports the truth */
    }
  }

  // Legacy tracks without a folder source still need individual requests
  const records = await db.getAllHandles().catch(() => []);
  for (const rec of records) {
    const h = rec?.handle;
    if (!h || typeof h.queryPermission !== "function") continue;
    try {
      const perm = await h.queryPermission({ mode: "readwrite" });
      if (perm !== "granted" && typeof h.requestPermission === "function") {
        await h.requestPermission({ mode: "readwrite" });
      }
    } catch {
      /* ignore */
    }
  }

  // Single source of truth: toast count and panel status derive from the SAME query
  const after = await inspectLibraryHandles();
  return {
    ...after,
    newlyGranted: Math.max(0, after.writableCount - before.writableCount),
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

  const track = await db.getTrack(trackId).catch(() => null);
  const handle = await db.getHandle(trackId).catch(() => null);

  // 0. Native Android SAF bridge — stream directly via persistent content:// grant
  if (track?.safUri && hasNativeSafBridge()) {
    try {
      const file = await fetchSafFile({
        uri: track.safUri,
        name: track.fileName || track.title || "audio",
      });
      rememberHandleBlob(trackId, file);
      memoryBlobs?.set(trackId, file);
      return file;
    } catch {
      /* revoked or moved — fall through to cached blob / other sources */
    }
  }

  // 1. Direct file handle — only if already granted (never prompt per file here)
  if (handle) {
    try {
      const perm = await handle.queryPermission?.({ mode: "read" });
      if (perm === "granted") {
        const file = await handle.getFile();
        rememberHandleBlob(trackId, file);
        memoryBlobs?.set(trackId, file);
        return file;
      }
    } catch {
      /* fall through to folder source */
    }
  }

  // 2. Folder SOURCE — one read grant covers the entire imported tree
  //    Also matches legacy tracks without sourceId by root folder name.
  const sources = await getFolderSources();
  let source = null;
  if (track?.sourceId) {
    source = sources.find((s) => s?.id === track.sourceId && s.handle) || null;
  }
  if (!source && track) {
    const rel = String(track.relPath || "");
    const folder = String(track.folder || "");
    source =
      sources.find((s) => {
        if (!s?.handle) return false;
        const name = s.handle.name || s.name || "";
        return (
          name &&
          (rel.startsWith(`${name}/`) ||
            folder === name ||
            folder.startsWith(`${name}/`))
        );
      }) || null;
  }

  if (source) {
    try {
      let perm = await source.handle.queryPermission?.({ mode: "read" });
      if (perm !== "granted" && !deniedSourceIdsThisSession.has(source.id)) {
        perm = await source.handle.requestPermission?.({ mode: "read" });
        if (perm !== "granted") {
          deniedSourceIdsThisSession.add(source.id);
        } else {
          deniedSourceIdsThisSession.delete(source.id);
        }
      }
      if (perm === "granted") {
        const file = await resolveFileFromSource(source, track);
        if (file) {
          rememberHandleBlob(trackId, file);
          memoryBlobs?.set(trackId, file);
          return file;
        }
      }
    } catch {
      /* no gesture / denied / moved file — do NOT fall back to per-file prompt */
    }
    // Check offline cached blob in IDB, never spam per-file permission prompts
    return db.getBlob(trackId);
  }

  // 3. Cached offline blob before any legacy per-file prompt
  const cachedBlob = await db.getBlob(trackId).catch(() => null);
  if (cachedBlob) {
    memoryBlobs?.set(trackId, cachedBlob);
    return cachedBlob;
  }

  // 4. Legacy standalone file without a folder source
  if (handle) {
    try {
      const req = await handle.requestPermission?.({ mode: "read" });
      if (req === "granted") {
        const file = await handle.getFile();
        rememberHandleBlob(trackId, file);
        memoryBlobs?.set(trackId, file);
        return file;
      }
    } catch {
      /* ignore */
    }
  }

  return null;
}

async function writeTaggedBlobToHandleOrDownload(
  track,
  taggedBlob,
  { onBeforeWrite, onAfterWrite, suffix = "_updated", extOverride = null } = {},
) {
  const handle = await db.getHandle(track.id).catch(() => null);
  let writeError = null;
  if (handle && typeof handle.createWritable === "function" && !isAndroid()) {
    try {
      let perm = await handle.queryPermission?.({ mode: "readwrite" });
      if (perm !== "granted") {
        perm = await handle.requestPermission?.({ mode: "readwrite" });
      }
      if (perm === "granted") {
        if (typeof onBeforeWrite === "function") await onBeforeWrite();
        try {
          if (!taggedBlob || taggedBlob.size === 0) {
            throw new Error("empty-blob");
          }
          const writable = await handle.createWritable({
            keepExistingData: false,
          });
          try {
            await writable.write(taggedBlob);
            await writable.close();
          } catch (writeErr) {
            if (typeof writable.abort === "function") {
              await writable.abort().catch(() => {});
            }
            throw writeErr;
          }
          try {
            const fresh = await handle.getFile();
            rememberHandleBlob(track.id, fresh);
          } catch {
            /* ignore */
          }
          if (typeof onAfterWrite === "function")
            await onAfterWrite(taggedBlob);
          return { mode: "disk", blob: taggedBlob };
        } catch (innerErr) {
          if (typeof onAfterWrite === "function") await onAfterWrite(null);
          throw innerErr;
        }
      } else {
        writeError = new Error("permission-denied");
      }
    } catch (err) {
      writeError = err;
      console.warn(
        "[ODINE] Direct disk write failed:",
        err?.name,
        err?.message,
      );
    }
  } else {
    writeError = new Error("no-handle");
  }

  const a = document.createElement("a");
  a.href = URL.createObjectURL(taggedBlob);
  const ext = extOverride || `.${(track.format || "mp3").toLowerCase().replace(/^mp4$/, "m4a")}`;
  a.download = `${(track.title || "track").replace(/[\\/:*?"<>|]/g, "_")}${suffix}${ext}`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 3000);
  return {
    mode: "download",
    blob: taggedBlob,
    reason: writeError?.name || writeError?.message || "unknown",
  };
}

/**
 * Embeds lyrics into an MP3, FLAC, or M4A file.
 * Writes directly back to disk via FileSystemFileHandle when writable; otherwise downloads.
 */
export async function embedLyricsIntoTrackFile(
  track,
  lrcText,
  parsedLines = [],
  langCode = "fas",
  memoryBlobs = null,
  hooks = {},
) {
  if (!track) throw new Error("no-track");
  const blob = await resolveTrackBlob(track.id, memoryBlobs);
  if (!blob) throw new Error("no-blob");
  const { blob: taggedBlob, ext } = await writeAudioTagsAndLyrics(
    blob,
    { lrcText, parsedLines, lang: langCode },
    track.format,
  );
  if (memoryBlobs?.has(track.id)) memoryBlobs.set(track.id, taggedBlob);
  rememberHandleBlob(track.id, taggedBlob);
  return writeTaggedBlobToHandleOrDownload(track, taggedBlob, {
    ...hooks,
    suffix: "_lyrics",
    extOverride: ext,
  });
}

/**
 * Embeds full tags, optional album art, and optional lyrics into an MP3, FLAC, or M4A file.
 */
export async function embedTagsAndLyricsIntoTrackFile(
  track,
  tagOpts,
  memoryBlobs = null,
  hooks = {},
) {
  if (!track) throw new Error("no-track");
  const blob = await resolveTrackBlob(track.id, memoryBlobs);
  if (!blob) throw new Error("no-blob");
  const { blob: taggedBlob, ext } = await writeAudioTagsAndLyrics(
    blob,
    tagOpts,
    track.format,
  );
  if (memoryBlobs?.has(track.id)) memoryBlobs.set(track.id, taggedBlob);
  rememberHandleBlob(track.id, taggedBlob);
  return writeTaggedBlobToHandleOrDownload(track, taggedBlob, {
    ...hooks,
    suffix: "_tagged",
    extOverride: ext,
  });
}
