import { store } from "./core/store.js";
import { bus } from "./core/eventBus.js";
import { debounce, generateId, hashToPlaceholder } from "./core/utils.js";
import {
  supportsNativeDirectoryPicker,
  pickNativeFolder,
  collectFolderEntries,
  importMsg,
  isIOS,
  collectDroppedEntries,
  streamImportEntries,
  resolveTrackBlob,
  embedLyricsIntoTrackFile,
  inspectFolderSources,
  requestFolderPermission,
  syncFolderSource,
  syncAllFolderSources,
  removeFolderSource,
} from "./core/importer.js";
import { t } from "./i18n/index.js";
import { db } from "./storage/db.js";
import { audioEngine } from "./audio/engine.js";
import { parseLyrics, serializeToLrc } from "./lyrics/parser.js";
import { LyricsController } from "./lyrics/controller.js";
import { fetchBestLyricsFromLrclib } from "./lyrics/lrclib.js";
import { fetchBestLyricsFromLyricsPlus } from "./lyrics/lyricsplus.js";
import { detectQuranRecitation, fetchQuranLyrics } from "./lyrics/quran.js";
import { fetchBestLyricsFromNetease } from "./lyrics/netease.js";
import {
  translateLyricsLines,
  interleaveLyricsWithTranslation,
} from "./lyrics/translator.js";
import { renderViews, bindViewEvents } from "./ui/renderer.js";
import { initPlayerBar } from "./ui/playerBar.js";
import { initRightPanel } from "./ui/rightPanel.js";
import { initNowPlaying } from "./ui/nowPlaying.js";
import { initKineticLyrics } from "./ui/kineticLyrics.js";
import { initLyricsStudio } from "./ui/lyricsStudio.js";
import { initAudioLab } from "./ui/audioDrawer.js";
import { initSettingsModal } from "./ui/settingsModal.js";
import { initMiniPlayer } from "./ui/miniPlayer.js";
import {
  initCustomSelects,
  refreshCustomSelectLabels,
} from "./ui/customSelect.js";
import { initSlidingPills } from "./ui/slidingPills.js";
import { showToast } from "./ui/toast.js";
import {
  showPromptModal,
  showConfirmModal,
  showShortcutsSheet,
} from "./ui/a11y.js";
import { loadArtistPhotoCache } from "./core/artistPhotos.js";
import { stats } from "./core/stats.js";
import { initBatchLyricsModal } from "./ui/batchLyricsModal.js";
import { router } from "./core/router.js";
import { multiSelect } from "./ui/multiSelect.js";
import { initPwaInstall, isNativeCapacitor } from "./pwa.js";
import { openFirstRun, maybeShowFirstRun } from "./ui/firstRun.js";

/**
 * ODINE — Application Bootstrap & Orchestrator
 * · Streaming, non-blocking batch importer with native File System Access API folders
 * · Auto-translation of synced/plain lyrics with IndexedDB caching
 * · One-click direct MP3 lyric embedding (writes in-place when handle is writable)
 */

// Keep session-only blobs in memory when autoSaveBlobs is disabled or handle-backed
const memoryBlobs = new Map();
let activeImportController = null;
let activeScanController = null;
let forceClassicFolder = false;
let importingLibrary = false;
let importHideTimer = null;

function setImportProgressUI({ open, done = 0, total = 0, text = null }) {
  const bar = document.getElementById("import-progress");
  const label = document.getElementById("import-progress-text");
  const fill = document.getElementById("import-progress-fill");
  if (!bar) return;

  if (importHideTimer) {
    clearTimeout(importHideTimer);
    importHideTimer = null;
  }

  if (!open) {
    bar.classList.remove("open");
    bar.setAttribute("aria-hidden", "true");
    return;
  }

  bar.classList.add("open");
  bar.setAttribute("aria-hidden", "false");
  const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 8;
  if (fill) fill.style.width = `${pct}%`;
  if (label) label.textContent = text || t("toasts.importing", { done, total });
}

async function runStreamingImport(entries, { dirHandle = null } = {}) {
  if (!entries || !entries.length) return;
  // Cancel any prior scan/import gracefully before starting a new one
  if (activeScanController) {
    activeScanController.abort();
    activeScanController = null;
  }
  if (activeImportController) {
    activeImportController.abort();
  }
  const controller = new AbortController();
  activeImportController = controller;
  let startedPlayback = Boolean(store.get("currentTrackId"));
  const pendingTracks = [];
  let batchFlushTimer = null;
  let flushedOnce = false;
  const flushPendingTracks = () => {
    if (batchFlushTimer) {
      clearTimeout(batchFlushTimer);
      batchFlushTimer = null;
    }
    if (!pendingTracks.length) return;
    const chunk = pendingTracks.splice(0, pendingTracks.length);
    const nextTracks = [...store.get("tracks"), ...chunk];
    store.set("tracks", nextTracks);
    const q = store.get("queue");
    const qSet = new Set(q);
    let qChanged = false;
    const nextQ = [...q];
    for (const tr of chunk) {
      if (!qSet.has(tr.id)) {
        qSet.add(tr.id);
        nextQ.push(tr.id);
        qChanged = true;
      }
    }
    if (qChanged) store.set("queue", nextQ);
    if (!startedPlayback && chunk[0]) {
      startedPlayback = true;
      playTrack(chunk[0].id, false).catch(() => {});
    }
  };
  setImportProgressUI({ open: true, done: 0, total: entries.length });
  importingLibrary = true;
  try {
    const result = await streamImportEntries(entries, {
      existingTracks: store.get("tracks"),
      autoSaveBlobs: store.get("settings").autoSaveBlobs,
      memoryBlobs,
      dirHandle,
      signal: controller.signal,
      onProgress: ({ processed, total }) => {
        setImportProgressUI({ open: true, done: processed, total });
      },
      onBatch: (batchTracks) => {
        if (!batchTracks.length) return;
        pendingTracks.push(...batchTracks);
        if (!flushedOnce) {
          flushedOnce = true;
          flushPendingTracks();
        } else if (!batchFlushTimer) {
          batchFlushTimer = setTimeout(flushPendingTracks, 450);
        }
      },
      onLrcOnly: async (rawText) => {
        const curTrack = store.getCurrentTrack();
        if (curTrack) {
          await attachLyricsToTrack(curTrack.id, rawText, "sidecar-lrc");
          showToast(t("toasts.lrcAttached", { title: curTrack.title }));
        }
      },
    });
    flushPendingTracks();
    if (result.cancelled) {
      showToast(t("toasts.importCancelled", { count: result.imported }));
    } else if (result.imported === 0 && result.skipped > 0) {
      showToast(t("toasts.importAllSkipped", { skipped: result.skipped }));
    } else if (result.imported > 0 && result.skipped > 0) {
      showToast(
        t("toasts.importSkipped", {
          count: result.imported,
          skipped: result.skipped,
        }),
      );
    } else if (result.imported > 0) {
      showToast(t("toasts.importDone", { count: result.imported }));
    }
  } catch (err) {
    console.warn("[ODINE] Import failed:", err?.message || err);
    showToast(importMsg("importFailed"));
  } finally {
    flushPendingTracks();
    importingLibrary = false;
    // Run the (now light) track analysis once the import is done, not during it.
    const curId = store.get("currentTrackId");
    const curBlob = curId ? memoryBlobs.get(curId) : null;
    if (curId && curBlob && store.get("settings").progressiveAnalyze !== false) {
      audioEngine.enqueueAnalysis(curId, curBlob);
    }
    if (activeImportController === controller) {
      activeImportController = null;
      importHideTimer = setTimeout(
        () => setImportProgressUI({ open: false }),
        1100,
      );
    }
    if (dirHandle) {
      bus.emit("folders:changed");
      refreshFolderPermBanner();
    }
  }
}

let folderBannerDismissed = false;

function appendSyncedTracks(batchTracks) {
  if (!batchTracks?.length) return;
  const existing = store.get("tracks") || [];
  const seen = new Set(existing.map((tr) => tr.id));
  const additions = batchTracks.filter((tr) => tr && !seen.has(tr.id));
  if (!additions.length) return;
  store.set("tracks", [...existing, ...additions]);
  const q = store.get("queue") || [];
  const qSet = new Set(q);
  const nextQ = [...q];
  let qChanged = false;
  for (const tr of additions) {
    if (!qSet.has(tr.id)) {
      qSet.add(tr.id);
      nextQ.push(tr.id);
      qChanged = true;
    }
  }
  if (qChanged) store.set("queue", nextQ);
}

async function refreshFolderPermBanner() {
  const banner = document.getElementById("folder-perm-banner");
  const titleEl = document.getElementById("folder-perm-banner-title");
  if (!banner || folderBannerDismissed) {
    banner?.classList.remove("open");
    return;
  }
  const sources = await inspectFolderSources(store.get("tracks")).catch(() => []);
  const pending = sources.filter((s) => s.permission === "prompt");
  if (!pending.length) {
    banner.classList.remove("open");
    return;
  }
  if (titleEl) {
    titleEl.textContent =
      pending.length === 1
        ? t("folders.bannerTitleOne", { name: pending[0].name })
        : t("folders.bannerTitle", { count: pending.length });
  }
  banner.classList.add("open");
}

async function grantFolderWithUI(sourceId) {
  const sources = await inspectFolderSources(store.get("tracks")).catch(() => []);
  const target = sources.find((s) => s.id === sourceId);
  const perm = await requestFolderPermission(sourceId, "read");
  if (perm === "granted") {
    showToast(t("folders.grantedToast", { name: target?.name || "" }));
    // If current track wasn't loaded yet because of permission, reload its blob silently
    const curId = store.get("currentTrackId");
    if (curId && !memoryBlobs.has(curId)) {
      resolveTrackBlob(curId, memoryBlobs)
        .then((blob) => {
          if (blob && store.get("currentTrackId") === curId) {
            audioEngine.loadBlob(blob);
          }
        })
        .catch(() => {});
    }
  }
  bus.emit("folders:changed");
  await refreshFolderPermBanner();
  return perm;
}

async function grantAllPendingFolders() {
  const sources = await inspectFolderSources(store.get("tracks")).catch(() => []);
  const pending = sources.filter((s) => s.permission === "prompt");
  for (const s of pending) {
    await requestFolderPermission(s.id, "read");
  }
  const curId = store.get("currentTrackId");
  if (curId && !memoryBlobs.has(curId)) {
    resolveTrackBlob(curId, memoryBlobs)
      .then((blob) => {
        if (blob && store.get("currentTrackId") === curId) {
          audioEngine.loadBlob(blob);
        }
      })
      .catch(() => {});
  }
  bus.emit("folders:changed");
  await refreshFolderPermBanner();
}

async function syncFolderWithUI(sourceId, { requestPermission = true } = {}) {
  const sources = await inspectFolderSources(store.get("tracks")).catch(() => []);
  const target = sources.find((s) => s.id === sourceId);
  const name = target?.name || "Folder";
  setImportProgressUI({
    open: true,
    done: 0,
    total: 0,
    text: t("folders.syncing", { name }),
  });
  try {
    const res = await syncFolderSource(sourceId, {
      existingTracks: store.get("tracks") || [],
      autoSaveBlobs: store.get("settings").autoSaveBlobs,
      memoryBlobs,
      requestPermission,
      onProgress: ({ processed, total }) => {
        setImportProgressUI({ open: true, done: processed, total });
      },
      onBatch: (batchTracks) => appendSyncedTracks(batchTracks),
    });
    if (res.status === "needs-permission") {
      showToast(t("folders.syncNeedsPerm", { name: res.name || name }));
    } else if (res.imported > 0) {
      showToast(t("folders.syncDoneNew", { count: res.imported }));
    } else if (res.status === "ok") {
      showToast(t("folders.syncDoneUpToDate"));
    }
    bus.emit("folders:changed");
    await refreshFolderPermBanner();
    return res;
  } finally {
    importHideTimer = setTimeout(
      () => setImportProgressUI({ open: false }),
      900,
    );
  }
}

async function syncAllFoldersWithUI({
  onlyAutoSync = false,
  requestPermission = false,
} = {}) {
  const res = await syncAllFolderSources({
    onlyAutoSync,
    requestPermission,
    existingTracks: store.get("tracks") || [],
    autoSaveBlobs: store.get("settings").autoSaveBlobs,
    memoryBlobs,
    onProgress: ({ processed, total }) => {
      if (requestPermission) {
        setImportProgressUI({ open: true, done: processed, total });
      }
    },
    onBatch: (batchTracks) => appendSyncedTracks(batchTracks),
  });
  if (requestPermission) {
    if (res.totalImported > 0) {
      showToast(t("folders.syncDoneNew", { count: res.totalImported }));
    } else {
      showToast(t("folders.syncDoneUpToDate"));
    }
    importHideTimer = setTimeout(
      () => setImportProgressUI({ open: false }),
      900,
    );
  } else if (res.totalImported > 0) {
    showToast(t("folders.syncDoneNew", { count: res.totalImported }));
  }
  bus.emit("folders:changed");
  await refreshFolderPermBanner();
  return res;
}

async function removeFolderWithUI(sourceId, name) {
  const ok = await showConfirmModal({
    title: t("folders.remove"),
    message: t("folders.removeConfirm", { name }),
    confirmText: t("folders.remove"),
    danger: true,
  });
  if (!ok) return;
  await removeFolderSource(sourceId, { deleteTracks: false });
  bus.emit("folders:changed");
  await refreshFolderPermBanner();
}

async function importFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;
  const entries = files.map((file) => ({
    file,
    handle: null,
    relPath: file.webkitRelativePath || file.name,
  }));
  await runStreamingImport(entries);
}

function openClassicFolderPicker(folderInput) {
  // iOS Safari and Capacitor Android WebView cannot safely use webkitdirectory — use multi-file picker.
  if (isNativeCapacitor() || isIOS()) {
    if (isIOS()) showToast(importMsg("iosHint"));
    document.getElementById("file-input-audio")?.click();
    return;
  }
  if (folderInput) {
    folderInput.click();
    return;
  }
  document.getElementById("file-input-audio")?.click();
}
async function openNativeOrFallbackFolder(folderInput) {
  // Classic path runs SYNCHRONOUSLY inside the tap gesture (mobile file inputs
  // ignore .click() once transient user activation is gone).
  if (isNativeCapacitor() || forceClassicFolder || !supportsNativeDirectoryPicker()) {
    openClassicFolderPicker(folderInput);
    return;
  }
  let dirHandle = null;
  try {
    dirHandle = await pickNativeFolder();
  } catch (err) {
    console.warn("[ODINE] Directory picker failed:", err?.name, err?.message);
    forceClassicFolder = true;
    showToast(importMsg("pickerFailed"));
    openClassicFolderPicker(folderInput);
    return;
  }
  if (!dirHandle) return; // user cancelled picker
  const scanController = new AbortController();
  activeScanController = scanController;
  let lastScanUiAt = 0;
  setImportProgressUI({
    open: true,
    done: 0,
    total: 0,
    text: importMsg("scanning", { count: 0 }),
  });
  let entries = [];
  try {
    entries = await collectFolderEntries(dirHandle, {
      signal: scanController.signal,
      onFound: (count) => {
        const now = Date.now();
        if (count % 10 === 0 || now - lastScanUiAt > 180) {
          lastScanUiAt = now;
          setImportProgressUI({
            open: true,
            done: 0,
            total: 0,
            text: importMsg("scanning", { count }),
          });
        }
      },
    });
  } catch (err) {
    setImportProgressUI({ open: false });
    if (err?.name === "AbortError" || scanController.signal.aborted) {
      showToast(t("toasts.importCancelled", { count: 0 }));
    } else {
      console.warn("[ODINE] Folder scan failed:", err?.message || err);
      forceClassicFolder = true;
      showToast(importMsg("scanFailed"));
    }
    return;
  } finally {
    if (activeScanController === scanController) activeScanController = null;
  }
  if (!entries.length) {
    setImportProgressUI({ open: false });
    showToast(importMsg("folderEmpty"));
    return;
  }
  await runStreamingImport(entries, { dirHandle });
}

async function attachLyricsToTrack(trackId, rawText, source = "sidecar-lrc") {
  const parsed = parseLyrics(rawText, source);
  await db.saveLyrics(trackId, rawText, source, parsed?.format || "plain");
  const updated = store
    .get("tracks")
    .map((tr) =>
      tr.id === trackId ? { ...tr, lyricFormat: parsed?.format || null } : tr,
    );
  store.set("tracks", updated);
  const tr = updated.find((x) => x.id === trackId);
  if (tr) await db.saveTrack(tr);
  if (trackId === store.get("currentTrackId")) {
    store.set("lyricsTranslation", null);
    store.set("lyrics", parsed);
  }
}

async function fetchFromLrclib(trackId, { silent = false } = {}) {
  return fetchLyricsBySource(trackId, "lrclib", { silent });
}

async function fetchLyricsBySource(
  trackId,
  source = "auto",
  { silent = false } = {},
) {
  if (!trackId) return false;
  const track = store.get("tracks").find((tr) => tr.id === trackId);
  if (!track) return false;

  if (!navigator.onLine) {
    if (!silent) showToast(t("toasts.lrclibOffline"));
    return false;
  }

  const isQuran = source === "quran" || Boolean(detectQuranRecitation(track));
  const label =
    source === "quran"
      ? "Quran"
      : source === "lyricsplus"
        ? "LyricsPlus"
        : source === "netease"
          ? "NetEase"
          : source === "lrclib"
            ? isQuran
              ? "Quran / LRCLIB"
              : "LRCLIB / Karalyr"
            : isQuran
              ? "Quran / LRCLIB"
              : "LyricsPlus / LRCLIB / Karalyr / NetEase";
  if (!silent) {
    showToast(
      isQuran
        ? t("panel.fetchingQuran")
        : `${t("panel.fetchingLrclib")} (${label})`,
    );
  }

  let result = null;
  if (
    isQuran &&
    (source === "quran" || source === "auto" || source === "lrclib")
  ) {
    result = await fetchQuranLyrics({
      title: track.title,
      artist: track.artist,
      album: track.album,
      genre: track.genre,
      duration: track.duration,
    });
  }
  if (!result && (source === "lyricsplus" || (source === "auto" && !isQuran))) {
    result = await fetchBestLyricsFromLyricsPlus({
      title: track.title,
      artist: track.artist,
      album: track.album,
      duration: track.duration,
    });
  }
  if (!result && (source === "lrclib" || source === "auto")) {
    result = await fetchBestLyricsFromLrclib({
      title: track.title,
      artist: track.artist,
      album: track.album,
      duration: track.duration,
    });
  } else if (
    source === "auto" &&
    result &&
    result.format !== "enhanced" &&
    !result.instrumental &&
    !isQuran
  ) {
    // If LyricsPlus returned line-synced only, check LRCLIB in case it has a word-synced Lyricsfile
    const lrcUpgrade = await fetchBestLyricsFromLrclib({
      title: track.title,
      artist: track.artist,
      album: track.album,
      duration: track.duration,
    });
    if (lrcUpgrade?.format === "enhanced") {
      result = lrcUpgrade;
    }
  }
  if (!result && (source === "netease" || source === "auto")) {
    result = await fetchBestLyricsFromNetease({
      title: track.title,
      artist: track.artist,
      duration: track.duration,
    });
  }

  if (!result) {
    if (!silent && trackId === store.get("currentTrackId")) {
      showToast(t("toasts.fetchSourceNone", { source: label }));
    }
    return false;
  }

  if (result.instrumental) {
    const updated = store
      .get("tracks")
      .map((tr) => (tr.id === trackId ? { ...tr, isInstrumental: true } : tr));
    store.set("tracks", updated);
    const savedTr = updated.find((x) => x.id === trackId);
    if (savedTr) await db.saveTrack(savedTr);
    if (trackId === store.get("currentTrackId")) {
      store.set("lyricsTranslation", null);
      store.set("lyrics", null);
      if (!silent) showToast(t("toasts.instrumentalDetected"));
    }
    return "instrumental";
  }

  await attachLyricsToTrack(trackId, result.raw, result.source || source);
  if (!silent && trackId === store.get("currentTrackId")) {
    if (result.source === "quran-plain") {
      showToast(t("toasts.quranPlainLoaded"));
    } else {
      const srcName =
        result.source === "quran"
          ? "Quran API"
          : result.source === "lyricsplus"
            ? result.provider
              ? `LyricsPlus (${result.provider})`
              : "LyricsPlus"
            : result.source === "karalyr"
              ? "Karalyr"
              : result.source === "netease"
                ? "NetEase"
                : "LRCLIB";
      const fmtLabel =
        result.format === "enhanced"
          ? t("table.enhanced")
          : result.format === "synced"
            ? t("table.synced")
            : t("table.plain");
      showToast(
        t("toasts.fetchSourceDone", {
          format: fmtLabel,
          source: srcName,
        }),
      );
    }
  }
  return true;
}

async function toggleTranslateLyrics() {
  const lyrics = store.get("lyrics");
  const trackId = store.get("currentTrackId");
  if (!lyrics || !lyrics.lines?.length || !trackId) {
    showToast(t("panel.noLyricsTitle"));
    return;
  }

  // Toggle off if already visible
  if (store.get("showTranslation")) {
    store.set("showTranslation", false);
    return;
  }

  // If already fetched for this track, just reveal immediately
  if (
    Array.isArray(store.get("lyricsTranslation")) &&
    store.get("lyricsTranslation").length === lyrics.lines.length
  ) {
    store.set("showTranslation", true);
    return;
  }

  const targetLang = store.get("settings").lyricTranslateLang || "fa";
  const btns = document.querySelectorAll('[data-action="translate-lyrics"]');
  btns.forEach((b) => b.classList.add("is-loading"));
  showToast(t("panel.translating"));

  try {
    const res = await translateLyricsLines(trackId, lyrics.lines, targetLang);
    // Ensure track didn't change while translating
    if (store.get("currentTrackId") !== trackId) return;
    store.set("lyricsTranslation", res.lines);
    store.set("showTranslation", true);
  } catch (err) {
    if (err?.message === "offline") {
      showToast(t("toasts.translateOffline"));
    } else {
      showToast(t("toasts.translateError"));
    }
  } finally {
    btns.forEach((b) => b.classList.remove("is-loading"));
  }
}

async function embedCurrentLyrics() {
  const track = store.getCurrentTrack();
  const lyrics = store.get("lyrics");
  if (!track) {
    showToast(t("studio.noTrack"));
    return;
  }
  if (!lyrics || !lyrics.lines?.length) {
    showToast(t("panel.noLyricsTitle"));
    return;
  }
  if ((track.format || "").toUpperCase() !== "MP3") {
    showToast(t("studio.embedNotMp3"));
    return;
  }

  const translation = store.get("lyricsTranslation");
  const { lines: exportLines, bilingual } = interleaveLyricsWithTranslation(
    lyrics.lines,
    translation,
  );

  const lrc = serializeToLrc(exportLines, {
    title: track.title,
    artist: track.artist,
    album: track.album,
  });
  const targetLang = store.get("settings").lyricTranslateLang || "fa";
  const langCode = bilingual
    ? targetLang === "fa"
      ? "fas"
      : "eng"
    : store.get("settings").lang === "fa"
      ? "fas"
      : "eng";

  try {
    let audioSnap = null;
    const isPlayingTarget = track.id === store.get("currentTrackId");
    const res = await embedLyricsIntoTrackFile(
      track,
      lrc,
      exportLines,
      langCode,
      memoryBlobs,
      {
        onBeforeWrite: () => {
          if (isPlayingTarget) audioSnap = audioEngine.captureAndReleaseSrc();
        },
        onAfterWrite: async (newBlob) => {
          if (isPlayingTarget && audioSnap) {
            const restoreBlob =
              newBlob || (await resolveTrackBlob(track.id, memoryBlobs));
            await audioEngine.restoreAfterRelease(restoreBlob, audioSnap);
          }
        },
      },
    );
    await db.saveLyrics(
      track.id,
      lrc,
      "embedded-uslt",
      lyrics.format || "plain",
    );
    if (res.mode === "disk") {
      showToast(t("studio.embedDiskSuccess"));
    } else {
      showToast(
        res.reason
          ? `${t("studio.embedSuccess")} (${res.reason})`
          : t("studio.embedSuccess"),
      );
    }
  } catch (err) {
    const msg = String(err?.message || err?.name || "");
    if (msg === "not-mp3") {
      showToast(t("studio.embedNotMp3"));
    } else if (msg === "permission-denied" || msg === "NotAllowedError") {
      showToast(
        "دسترسی نوشتن روی فایل صوتی مجاز نیست (مجوز فایل را بررسی کنید)",
      );
    } else if (msg === "no-blob") {
      showToast("فایل صوتی در دسترس نیست؛ لطفاً دوباره پوشه را انتخاب کنید");
    } else {
      showToast(`${t("studio.embedNotMp3")} (${msg || "error"})`);
    }
  }
}

let lrclibDebounceTimer = null;
let playRequestId = 0;

async function loadLyricsForTrack(trackId, reqId) {
  if (lrclibDebounceTimer) {
    clearTimeout(lrclibDebounceTimer);
    lrclibDebounceTimer = null;
  }
  store.set("lyricsTranslation", null);
  store.set("showTranslation", false);

  const rec = await db.getLyrics(trackId);
  // Stale check: user already skipped to another track
  if (reqId !== playRequestId) return;

  if (!rec) {
    store.set("lyrics", null);
    if (store.get("settings").autoFetchLrclib !== false && navigator.onLine) {
      // Only fetch online lyrics after user settles on this track for 350ms
      lrclibDebounceTimer = setTimeout(() => {
        lrclibDebounceTimer = null;
        if (
          reqId === playRequestId &&
          store.get("currentTrackId") === trackId
        ) {
          fetchFromLrclib(trackId, { silent: true }).catch(() => {});
        }
      }, 350);
    }
    return;
  }
  if (rec.source === "embedded-sylt") {
    try {
      store.set("lyrics", parseLyrics(JSON.parse(rec.raw), "embedded-sylt"));
      return;
    } catch {
      /* fallback below */
    }
  }
  store.set("lyrics", parseLyrics(rec.raw, rec.source));
}

let pendingLoadTimer = null;
let recentSaveTimer = null;
let lastPlayClickMs = 0;

async function commitTrackLoad(track, trackId, autoplay, reqId) {
  if (reqId !== playRequestId) return;

  // Start cached lyrics lookup (online LRCLIB fetch is further debounced 350ms)
  loadLyricsForTrack(trackId, reqId);

  // Resolve audio blob asynchronously — cancel if user already skipped ahead!
  let blob = await resolveTrackBlob(trackId, memoryBlobs);
  if (reqId !== playRequestId) return;

  if (!blob || reqId !== playRequestId) return;

  const s = store.get("settings");
  audioEngine.setAnalyzerEnabled(s.progressiveAnalyze !== false);
  const { fadeOutMs, fadeInMs } = audioEngine.getSmartFadeMs(
    s.crossfade,
    trackId,
  );
  await audioEngine.transitionToBlob(blob, {
    autoplay,
    fadeOutMs,
    fadeInMs,
  });
  if (s.progressiveAnalyze !== false && !importingLibrary) {
    audioEngine.enqueueAnalysis(trackId, blob);
  }
}

let activePlayTrackId = null; // compatibility guard for legacy listeners

async function playTrack(trackId, autoplay = true) {
  const track = store.get("tracks").find((tr) => tr.id === trackId);
  if (!track) return;

  const nowMs = performance.now();
  const isRapidBurst = nowMs - lastPlayClickMs < 180;
  lastPlayClickMs = nowMs;

  const reqId = ++playRequestId;
  if (pendingLoadTimer) {
    clearTimeout(pendingLoadTimer);
    pendingLoadTimer = null;
  }

  // Session-based listening telemetry — measured in real audio time (see core/stats.js)
  stats.beginSession(trackId, track.duration || 0);
  activePlayTrackId = trackId;

  // 1. Update UI state SYNCHRONOUSLY (0ms latency — feels like swiping pre-loaded cards!)
  store.set("activeLyricIndex", -1);
  store.set("currentTrackId", trackId);
  store.set("currentTime", 0);
  store.set("duration", track.duration || 0);

  // Add to queue if absent
  const q = store.get("queue");
  if (!q.includes(trackId)) {
    store.set("queue", [...q, trackId]);
  }

  // Update recent list in memory; debounce IndexedDB write
  const recents = [
    trackId,
    ...store.get("recentIds").filter((id) => id !== trackId),
  ].slice(0, 12);
  store.set("recentIds", recents);
  if (recentSaveTimer) clearTimeout(recentSaveTimer);
  recentSaveTimer = setTimeout(() => {
    recentSaveTimer = null;
    db.setMeta("recentIds", recents);
  }, 500);

  // 2. Normal single click -> load immediately (0ms). Rapid burst -> coalesce 90ms so audio/IDB never thrashes!
  if (isRapidBurst) {
    pendingLoadTimer = setTimeout(() => {
      pendingLoadTimer = null;
      commitTrackLoad(track, trackId, autoplay, reqId);
    }, 90);
  } else {
    commitTrackLoad(track, trackId, autoplay, reqId);
  }
}

async function togglePlay() {
  const curId = store.get("currentTrackId");
  if (!curId) {
    const first = store.get("queue")[0] || store.get("tracks")[0]?.id;
    if (first) await playTrack(first, true);
    else openNativeOrFallbackFolder(document.getElementById("file-input-folder"));
    return;
  }
  if (store.get("isPlaying")) {
    audioEngine.pause();
  } else {
    // If restored track has no loaded src yet (e.g. needs user gesture for requestPermission), load it now
    if (!audioEngine.audio.src || audioEngine.audio.readyState === 0) {
      const tr = store.get("tracks").find((x) => x.id === curId);
      let blob = await resolveTrackBlob(curId, memoryBlobs).catch(() => null);
      if (blob) {
        const savedTime = store.get("currentTime") || 0;
        audioEngine.loadBlob(blob);
        if (savedTime > 0 && tr?.duration && savedTime < tr.duration - 1) {
          audioEngine.audio.addEventListener(
            "loadedmetadata",
            () => {
              try {
                audioEngine.audio.currentTime = savedTime;
              } catch {
                /* ignore */
              }
            },
            { once: true },
          );
        }
      } else {
        showToast(
          t("toasts.filePermissionNeeded") || "دسترسی به فایل صوتی مجاز نیست",
        );
        return;
      }
    }
    await audioEngine.play().catch(() => {});
  }
}

// Forward-only shuffle history: Next randomizes forward, Prev walks back through played tracks
// Persists until Shuffle is toggled off/on again.
let shuffleHistory = [];
let shuffleCursor = -1;

function resetShuffleHistory(seedTrackId = null) {
  shuffleHistory = seedTrackId ? [seedTrackId] : [];
  shuffleCursor = shuffleHistory.length - 1;
}

function nextTrack(auto = false) {
  const q = store.get("queue");
  if (!q.length) return;
  const repeat = store.get("repeat");
  const shuffle = store.get("shuffle");
  const curId = store.get("currentTrackId");

  if (auto && repeat === "one" && curId) {
    audioEngine.seek(0);
    audioEngine.play().catch(() => {});
    return;
  }

  let idx = q.indexOf(curId);
  if (shuffle && q.length > 1) {
    if (shuffleCursor < 0 && curId) {
      resetShuffleHistory(curId);
    }

    // If user previously stepped backward, replay forward along the exact same history
    while (shuffleCursor < shuffleHistory.length - 1) {
      shuffleCursor++;
      const candidateId = shuffleHistory[shuffleCursor];
      if (q.includes(candidateId) && candidateId !== curId) {
        bus.emit("track:switch-dir", { dir: 1 });
        playTrack(candidateId, true);
        return;
      }
    }

    // At the tip of history: pick a random unplayed track in this shuffle session
    const seen = new Set(shuffleHistory);
    let pool = q.filter((id) => id !== curId && !seen.has(id));
    if (!pool.length) {
      // Every track in the queue has been played; fall back to any other track
      pool = q.filter((id) => id !== curId);
    }
    const nextId = pool[Math.floor(Math.random() * pool.length)];
    shuffleHistory.push(nextId);
    shuffleCursor = shuffleHistory.length - 1;
    bus.emit("track:switch-dir", { dir: 1 });
    playTrack(nextId, true);
    return;
  }

  idx++;
  if (idx >= q.length) {
    if (repeat === "all" || !auto) idx = 0;
    else return;
  }
  bus.emit("track:switch-dir", { dir: 1 });
  playTrack(q[idx], true);
}

function prevTrack() {
  if ((store.get("currentTime") || 0) > 3) {
    audioEngine.seek(0);
    return;
  }
  const q = store.get("queue");
  if (!q.length) return;
  const shuffle = store.get("shuffle");
  const curId = store.get("currentTrackId");

  if (shuffle) {
    if (shuffleCursor < 0 && curId) {
      resetShuffleHistory(curId);
    }
    while (shuffleCursor > 0) {
      shuffleCursor--;
      const prevId = shuffleHistory[shuffleCursor];
      if (q.includes(prevId)) {
        bus.emit("track:switch-dir", { dir: -1 });
        playTrack(prevId, true);
        return;
      }
    }
    // Already at the beginning of shuffle history
    audioEngine.seek(0);
    return;
  }

  let idx = q.indexOf(curId);
  idx = idx <= 0 ? q.length - 1 : idx - 1;
  bus.emit("track:switch-dir", { dir: -1 });
  playTrack(q[idx], true);
}

function toggleShuffle() {
  const next = !store.get("shuffle");
  store.set("shuffle", next);
  resetShuffleHistory(next ? store.get("currentTrackId") : null);
}

function cycleRepeat() {
  const modes = ["off", "all", "one"];
  const next = modes[(modes.indexOf(store.get("repeat")) + 1) % modes.length];
  store.set("repeat", next);
}

async function toggleFavorite(trackId) {
  const favs = new Set(store.get("favorites"));
  if (favs.has(trackId)) favs.delete(trackId);
  else favs.add(trackId);
  store.set("favorites", favs);
  await db.setMeta("favorites", Array.from(favs));
}

// Which nav button lights up for detail routes
const VIEW_NAV_PARENT = {
  album: "albums",
  artist: "artists",
  playlist: "playlists",
};

function setView(viewName) {
  store.set("view", viewName);
  document.querySelectorAll(".view").forEach((v) => {
    v.classList.toggle("active", v.dataset.view === viewName);
  });
  const navView = VIEW_NAV_PARENT[viewName] || viewName;
  document.querySelectorAll("[data-view]").forEach((el) => {
    if (el.classList.contains("view")) return;
    const active = el.dataset.view === navView;
    el.classList.toggle("active", active);
    el.setAttribute("aria-pressed", String(active));
  });
  const wrap = document.querySelector(".view-wrap");
  if (wrap) wrap.scrollTop = 0;
}

/**
 * Router callback: translate a parsed route into app state + active view.
 * Order matters — identity keys are set BEFORE the view switch so the
 * renderer's dirty-view listeners see a consistent state.
 */
function applyRoute(route) {
  const { name, params } = route || { name: "home", params: {} };
  if (name === "album") {
    store.set("activeAlbumKey", params?.key || null);
  } else if (store.state.activeAlbumKey != null) {
    store.set("activeAlbumKey", null);
  }
  if (name === "artist") {
    store.set("activeArtistName", params?.name || null);
  } else if (store.state.activeArtistName != null) {
    store.set("activeArtistName", null);
  }
  if (name === "playlist") {
    store.set("activePlaylistId", params?.id || null);
  } else if (store.state.activePlaylistId != null) {
    store.set("activePlaylistId", null);
  }

  setView(name);
}

async function boot() {
  // 1. Load persisted settings & apply audio DSP defaults
  const s = store.loadSettings();
  loadArtistPhotoCache().catch(() => {});
  audioEngine.setVolume(store.get("volume"));
  audioEngine.setEqEnabled(s.eqEnabled);
  audioEngine.setEqGains(s.eqGains);
  audioEngine.setNormalize(s.normalize);

  // 2. Initialize Lyrics sync controller
  new LyricsController();

  // 3. File inputs
  const fileInput = document.getElementById("file-input-audio");
  const folderInput = document.getElementById("file-input-folder");
  const lrcInput = document.getElementById("file-input-lrc");

  fileInput?.addEventListener("change", (e) => {
    importFiles(e.target.files);
    e.target.value = "";
  });
  folderInput?.addEventListener("change", (e) => {
    importFiles(e.target.files);
    e.target.value = "";
  });
  lrcInput?.addEventListener("change", (e) => {
    importFiles(e.target.files);
    e.target.value = "";
  });

  // Cancel button on streaming import dock
  document
    .getElementById("import-progress-cancel")
    ?.addEventListener("click", () => {
      activeScanController?.abort();
      activeImportController?.abort();
    });

  // 4. Shared handlers
  const handlers = {
    memoryBlobs,
    playTrack,
    togglePlay,
    nextTrack: () => nextTrack(false),
    prevTrack,
    toggleShuffle,
    cycleRepeat,
    toggleFavorite,
    setView,
    openFilePicker: () => fileInput?.click(),
    openFolderPicker: () => openNativeOrFallbackFolder(folderInput),
    openLrcPicker: () => lrcInput?.click(),
    openLyricsStudio: (id) => lyricsStudio.open(id),
    fetchFromLrclib: (id) => fetchFromLrclib(id, { silent: false }),
    toggleTranslateLyrics,
    embedCurrentLyrics,
  };

  const firstRunHandlers = {
    onPickFolder: () => openNativeOrFallbackFolder(folderInput),
    onPickFiles: () => fileInput?.click(),
    onFinish: () => {
      refreshFolderPermBanner();
    },
  };

  // 5. Initialize UI Modules
  const settingsModal = initSettingsModal({
    onAddFolder: () => openNativeOrFallbackFolder(folderInput),
    onSyncFolder: (id) => syncFolderWithUI(id, { requestPermission: true }),
    onSyncAllFolders: (opts) => syncAllFoldersWithUI(opts),
    onGrantFolder: (id) => grantFolderWithUI(id),
    onRemoveFolder: (id, name) => removeFolderWithUI(id, name),
    onReplayFirstRun: () => openFirstRun({ mode: "replay", handlers: firstRunHandlers }),
  });

  document
    .getElementById("btn-folder-banner-grant")
    ?.addEventListener("click", () => {
      grantAllPendingFolders();
    });
  document
    .getElementById("btn-folder-banner-dismiss")
    ?.addEventListener("click", () => {
      folderBannerDismissed = true;
      document.getElementById("folder-perm-banner")?.classList.remove("open");
    });
  bus.on("i18n:changed", () => refreshFolderPermBanner());
  const miniPlayer = initMiniPlayer(handlers);
  const nowPlaying = initNowPlaying();
  const kineticLyrics = initKineticLyrics(handlers);
  const lyricsStudio = initLyricsStudio(handlers);
  const audioLab = initAudioLab();
  initPlayerBar(handlers);
  initRightPanel(handlers);
  bindViewEvents(handlers);
  initCustomSelects();
  initSlidingPills();
  multiSelect.init();
  bus.on("i18n:changed", refreshCustomSelectLabels);

  // 6. Wire topnav, sidebar & mobile bottom nav actions
  const sidebarEl = document.getElementById("sidebar");
  const sidebarBackdrop = document.getElementById("sidebar-backdrop");
  const sidebarToggleBtn = document.getElementById("btn-sidebar-toggle");

  // Pending fade-out timer so the backdrop animates away before hiding
  let sidebarCloseTimer = null;

  const closeMobileSidebar = () => {
    if (!sidebarEl || !sidebarEl.classList.contains("open-mobile")) return;
    sidebarEl.classList.remove("open-mobile");
    sidebarToggleBtn?.setAttribute("aria-expanded", "false");
    if (sidebarBackdrop) {
      clearTimeout(sidebarCloseTimer);
      sidebarBackdrop.classList.add("is-closing");
      sidebarCloseTimer = setTimeout(() => {
        sidebarBackdrop.hidden = true;
        sidebarBackdrop.classList.remove("is-closing");
      }, 220);
    }
  };

  const toggleSidebar = () => {
    if (!sidebarEl) return;
    if (window.innerWidth <= 1024) {
      const opening = !sidebarEl.classList.contains("open-mobile");
      sidebarEl.classList.toggle("open-mobile", opening);
      sidebarToggleBtn?.setAttribute("aria-expanded", String(opening));
      if (sidebarBackdrop) {
        clearTimeout(sidebarCloseTimer);
        sidebarBackdrop.classList.remove("is-closing");
        sidebarBackdrop.hidden = !opening;
      }
    } else {
      const next = !sidebarEl.classList.contains("collapsed");
      sidebarEl.classList.toggle("collapsed", next);
      store.updateSettings({ sidebarCollapsed: next });
      sidebarToggleBtn?.setAttribute("aria-expanded", String(!next));
    }
  };

  if (sidebarEl && store.get("settings").sidebarCollapsed) {
    sidebarEl.classList.add("collapsed");
    sidebarToggleBtn?.setAttribute("aria-expanded", "false");
  }

  sidebarToggleBtn?.addEventListener("click", toggleSidebar);
  sidebarBackdrop?.addEventListener("click", closeMobileSidebar);

  document.querySelectorAll("[data-view]").forEach((el) => {
    if (el.classList.contains("view")) return;
    el.addEventListener("click", () => {
      if (window.innerWidth <= 1024) closeMobileSidebar();
      router.navigate(`#/${el.dataset.view}`);
      if (window.innerWidth <= 820) {
        const ws = document.querySelector(".workspace");
        if (ws?.classList.contains("panel-open")) {
          ws.classList.remove("panel-open");
          store.set("panel", null);
          document
            .querySelectorAll('[data-action="toggle-panel"]')
            .forEach((b) => {
              b.classList.remove("on");
              b.setAttribute("aria-pressed", "false");
            });
        }
      }
    });
  });

  // Equalizer / Audio Lab is handled exclusively by audioDrawer.js (#audio-lab-modal)

  bus.on("lyrics:fetch-source", ({ source, trackId }) => {
    const id = trackId || store.get("currentTrackId");
    if (id) fetchLyricsBySource(id, source || "auto", { silent: false });
  });

  // Batch Lyrics modal (self-contained module)
  initBatchLyricsModal({ memoryBlobs, fetchLyricsBySource });

  document.querySelectorAll('[data-action="import-files"]').forEach((el) => {
    el.addEventListener("click", () => fileInput?.click());
  });
  document.querySelectorAll('[data-action="import-folder"]').forEach((el) => {
    el.addEventListener("click", () => openNativeOrFallbackFolder(folderInput));
  });
  document
    .querySelectorAll('[data-action="translate-lyrics"]')
    .forEach((el) => {
      el.addEventListener("click", () => toggleTranslateLyrics());
    });
  document.querySelectorAll('[data-action="embed-lyrics"]').forEach((el) => {
    el.addEventListener("click", () => embedCurrentLyrics());
  });
  document.querySelectorAll('[data-action="shuffle-all"]').forEach((el) => {
    el.addEventListener("click", () => {
      const tracks = store.get("tracks");
      if (!tracks.length) return;
      const shuffled = [...tracks]
        .sort(() => Math.random() - 0.5)
        .map((tr) => tr.id);
      store.set("queue", shuffled);
      store.set("shuffle", true);
      playTrack(shuffled[0], true);
    });
  });
  document.querySelectorAll('[data-action="new-playlist"]').forEach((el) => {
    el.addEventListener("click", async () => {
      const name = await showPromptModal({
        title: t("prompts.newPlaylist"),
        defaultValue: t("prompts.defaultPlaylist"),
      });
      if (!name || !name.trim()) return;
      const pl = {
        id: generateId("pl"),
        name: name.trim(),
        trackIds: store.get("currentTrackId")
          ? [store.get("currentTrackId")]
          : [],
        ph: hashToPlaceholder(name),
      };
      await db.savePlaylist(pl);
      store.set("playlists", [...store.get("playlists"), pl]);
      showToast(t("toasts.playlistCreated", { name: pl.name }));
    });
  });

  // Global delegation for Playlist CRUD (Rename / Delete)
  document.addEventListener("click", async (e) => {
    const renameBtn = e.target.closest('[data-action="rename-playlist"]');
    if (renameBtn) {
      const plId = renameBtn.dataset.plId;
      const pls = store.get("playlists");
      const target = pls.find((p) => p.id === plId);
      if (!target) return;
      const nextName = await showPromptModal({
        title: "تغییر نام پلی‌لیست",
        defaultValue: target.name,
      });
      if (!nextName || !nextName.trim()) return;
      const updated = { ...target, name: nextName.trim() };
      await db.savePlaylist(updated);
      store.set(
        "playlists",
        pls.map((p) => (p.id === plId ? updated : p)),
      );
      return;
    }

    const delBtn = e.target.closest('[data-action="delete-playlist"]');
    if (delBtn) {
      const plId = delBtn.dataset.plId;
      const pls = store.get("playlists");
      const target = pls.find((p) => p.id === plId);
      if (!target) return;
      const confirmed = await showConfirmModal({
        title: "حذف پلی‌لیست",
        message: `آیا از حذف «${target.name}» مطمئن هستید؟`,
        okText: "حذف",
        danger: true,
      });
      if (!confirmed) return;
      await db.deletePlaylist?.(plId);
      store.set(
        "playlists",
        pls.filter((p) => p.id !== plId),
      );
      store.set("activePlaylistId", null);
      renderViews();
    }
  });

  // Sort selects (Songs / Albums / Artists) & List/Collage view mode toggle
  const sortSelect = document.getElementById("songs-sort-select");
  sortSelect?.addEventListener("change", (e) => {
    store.set("sortBy", e.target.value);
  });
  const albumsSortSelect = document.getElementById("albums-sort-select");
  albumsSortSelect?.addEventListener("change", (e) => {
    store.set("albumsSortBy", e.target.value);
    renderViews();
  });
  const artistsSortSelect = document.getElementById("artists-sort-select");
  artistsSortSelect?.addEventListener("change", (e) => {
    store.set("artistsSortBy", e.target.value);
    renderViews();
  });
  document.querySelectorAll("[data-songs-vm]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const raw = btn.dataset.songsVm;
      const mode =
        raw === "collage" ? "collage" : raw === "treemap" ? "treemap" : "list";
      store.updateSettings({ songsViewMode: mode });
      renderViews();
    });
  });

  // Treemap Zoom In / Zoom Out (responsive column count control)
  const getTmBounds = () => {
    const w = window.innerWidth;
    if (w <= 820) return { base: 1, min: 1, max: 3 };
    if (w <= 1120) return { base: 2, min: 1, max: 4 };
    if (w >= 1440) return { base: 4, min: 2, max: 6 };
    return { base: 3, min: 2, max: 6 };
  };
  const applyTmZoom = (animate = false) => {
    const { base, min, max } = getTmBounds();
    const rawCols = store.get("settings").treemapCols;
    const cols = Math.max(
      min,
      Math.min(max, Number.isFinite(rawCols) ? rawCols : base),
    );
    const grid = document.querySelector("#view-songs-body .tm-spiral-stack");
    if (grid) {
      grid.style.setProperty("--tm-cols", String(cols));
      grid.classList.toggle(
        "tm-dense",
        cols >= (window.innerWidth <= 820 ? 2 : 5),
      );
      if (animate) {
        grid.classList.remove("is-tab-morphing");
        void grid.offsetWidth;
        grid.classList.add("is-tab-morphing");
      }
    }
    const label = document.getElementById("tm-zoom-label");
    if (label) label.textContent = String(cols);
    const outBtn = document.getElementById("tm-zoom-out");
    const inBtn = document.getElementById("tm-zoom-in");
    if (outBtn) outBtn.disabled = cols >= max;
    if (inBtn) inBtn.disabled = cols <= min;
    return { cols, min, max };
  };
  window.applyTmZoom = applyTmZoom;
  document.getElementById("tm-zoom-in")?.addEventListener("click", () => {
    const { cols, min } = applyTmZoom(false);
    const next = Math.max(min, cols - 1);
    if (next !== cols) {
      store.updateSettings({ treemapCols: next }, { silent: true });
      applyTmZoom(true);
    }
  });
  document.getElementById("tm-zoom-out")?.addEventListener("click", () => {
    const { cols, max } = applyTmZoom(false);
    const next = Math.min(max, cols + 1);
    if (next !== cols) {
      store.updateSettings({ treemapCols: next }, { silent: true });
      applyTmZoom(true);
    }
  });
  window.addEventListener(
    "resize",
    debounce(() => {
      if (
        store.get("view") === "songs" &&
        store.get("settings").songsViewMode === "treemap"
      ) {
        applyTmZoom(false);
      }
    }, 120),
  );

  // Search input & clear button
  const searchInput = document.getElementById("search-input");
  const searchClearBtn = document.getElementById("search-clear");
  const searchWrap = searchInput?.closest(".search");
  const syncSearchHasValue = (val) => {
    searchWrap?.classList.toggle("has-value", Boolean(val && val.length > 0));
  };
  const applySearchNow = (val) => {
    syncSearchHasValue(val);
    store.set("searchQuery", val);
    if (store.get("view") === "home" && val.trim()) {
      router.navigate("#/songs", { replace: true });
    }
  };
  const debouncedSearch = debounce((val) => {
    store.set("searchQuery", val);
    if (store.get("view") === "home" && val.trim()) {
      router.navigate("#/songs", { replace: true });
    }
  }, 120);

  if (searchInput) {
    syncSearchHasValue(searchInput.value);
    searchInput.addEventListener("input", (e) => {
      const val = e.target.value;
      syncSearchHasValue(val);
      if (!val) {
        applySearchNow("");
      } else {
        debouncedSearch(val);
      }
    });
    searchInput.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        if (searchInput.value) {
          e.preventDefault();
          searchInput.value = "";
          applySearchNow("");
        } else {
          searchInput.blur();
        }
      }
    });
    searchClearBtn?.addEventListener("click", (e) => {
      e.preventDefault();
      searchInput.value = "";
      applySearchNow("");
      searchInput.focus();
    });
    bus.on("state:searchQuery", (q) => {
      const next = typeof q === "string" ? q : "";
      if (document.activeElement !== searchInput && searchInput.value !== next) {
        searchInput.value = next;
      }
      syncSearchHasValue(searchInput.value);
    });
  }

  // Drag & Drop anywhere on window (with native folder traversal!)
  const dropOverlay = document.getElementById("drop-overlay");
  let dragCounter = 0;
  window.addEventListener("dragenter", (e) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    dragCounter++;
    dropOverlay?.classList.add("active");
  });
  window.addEventListener("dragover", (e) => {
    if (e.dataTransfer?.types?.includes("Files")) e.preventDefault();
  });
  window.addEventListener("dragleave", () => {
    dragCounter = Math.max(0, dragCounter - 1);
    if (dragCounter === 0) dropOverlay?.classList.remove("active");
  });
  window.addEventListener("drop", async (e) => {
    e.preventDefault();
    dragCounter = 0;
    dropOverlay?.classList.remove("active");
    if (e.dataTransfer?.items?.length || e.dataTransfer?.files?.length) {
      const entries = await collectDroppedEntries(e.dataTransfer);
      if (entries.length) await runStreamingImport(entries);
    }
  });

  // Audio playback events -> store + stats engine
  bus.on("audio:play", () => {
    store.set("isPlaying", true);
  });
  bus.on("audio:pause", () => {
    store.set("isPlaying", false);
  });
  bus.on("audio:error", () => {
    const el = audioEngine.audio;
    const err = el?.error;
    // Ignore benign aborts (e.g. rapid track switching) or empty released src
    if (!el?.getAttribute("src") || err?.code === 1) return;
    store.set("isPlaying", false);
    stats.finishSession("skip");
    if (err?.code === 3) showToast(t("toasts.audioDecodeError"));
    else if (err?.code === 4) showToast(t("toasts.audioUnsupported"));
    else if (err?.code === 2) showToast(t("toasts.audioNetworkError"));
    else showToast(t("toasts.audioError"));
  });
  bus.on("audio:ended", () => {
    stats.finishSession("ended");
    nextTrack(true);
  });
  bus.on("audio:loaded", ({ duration }) => {
    stats.updateDuration(duration);
    const curId = store.get("currentTrackId");
    if (!curId || !Number.isFinite(duration) || duration <= 0) return;
    const tracks = store.get("tracks");
    const tr = tracks.find((t) => t.id === curId);
    if (tr && (!tr.duration || Math.abs(tr.duration - duration) > 1)) {
      const updated = tracks.map((x) =>
        x.id === curId ? { ...x, duration } : x,
      );
      store.set("tracks", updated);
      const saved = updated.find((x) => x.id === curId);
      if (saved) db.saveTrack(saved).catch(() => {});
    }
  });

  // Custom native context menu
  const ctxMenu = document.getElementById("ctx-menu");
  const closeCtxMenu = () => {
    if (!ctxMenu) return;
    ctxMenu.classList.remove("open");
    ctxMenu.setAttribute("aria-hidden", "true");
  };

  const openTrackCtxMenu = (trackId, clientX, clientY) => {
    if (!ctxMenu) return;
    const isFav = store.get("favorites").has(trackId);
    const pls = store.get("playlists") || [];
    const plItemsHtml = pls.length
      ? `<div class="ctx-sep"></div>` +
        pls
          .slice(0, 6)
          .map(
            (pl) => `
        <button class="ctx-item" type="button" data-ctx="add-pl" data-pl-id="${String(pl.id).replace(/"/g, "&quot;")}">
          <svg class="icon" aria-hidden="true"><use href="#i-plus"/></svg>
          <span>افزودن به: ${String(pl.name).replace(/</g, "&lt;")}</span>
        </button>
      `,
          )
          .join("")
      : "";
    ctxMenu.innerHTML = `
      <button class="ctx-item" type="button" data-ctx="play">
        <svg class="icon" aria-hidden="true"><use href="#i-play"/></svg>
        <span>${t("player.play")}</span>
      </button>
      <button class="ctx-item" type="button" data-ctx="queue">
        <svg class="icon" aria-hidden="true"><use href="#i-queue"/></svg>
        <span>${t("table.addToQueue")}</span>
      </button>
      <button class="ctx-item" type="button" data-ctx="fav">
        <svg class="icon" aria-hidden="true"><use href="#i-heart"/></svg>
        <span>${t("table.favorite")}${isFav ? " ✓" : ""}</span>
      </button>
      <button class="ctx-item" type="button" data-ctx="lyrics">
        <svg class="icon" aria-hidden="true"><use href="#i-lyrics"/></svg>
        <span>${t("table.editLyrics")}</span>
      </button>
      <button class="ctx-item" type="button" data-ctx="select">
        <svg class="icon" aria-hidden="true"><use href="#i-check"/></svg>
        <span>${t("select.menuSelect")}</span>
      </button>
      ${plItemsHtml}
      <div class="ctx-sep"></div>
      <button class="ctx-item danger" type="button" data-ctx="remove">
        <svg class="icon" aria-hidden="true"><use href="#i-trash"/></svg>
        <span>${t("table.removeTrack")}</span>
      </button>
    `;
    ctxMenu.dataset.trackId = trackId;
    ctxMenu.classList.add("open");
    ctxMenu.setAttribute("aria-hidden", "false");

    const rect = ctxMenu.getBoundingClientRect();
    const x = Math.min(clientX, window.innerWidth - rect.width - 12);
    const y = Math.min(clientY, window.innerHeight - rect.height - 12);
    ctxMenu.style.left = `${Math.max(8, x)}px`;
    ctxMenu.style.top = `${Math.max(8, y)}px`;
  };

  ctxMenu?.addEventListener("click", async (e) => {
    const item = e.target.closest("[data-ctx]");
    if (!item) return;
    const trackId = ctxMenu.dataset.trackId;
    const action = item.dataset.ctx;
    const plId = item.dataset.plId;
    closeCtxMenu();
    if (!trackId) return;

    if (action === "play") {
      await playTrack(trackId, true);
    } else if (action === "queue") {
      const q = store.get("queue");
      if (!q.includes(trackId)) {
        store.set("queue", [...q, trackId]);
      }
      showToast(t("toasts.addedQueue"));
    } else if (action === "fav") {
      await toggleFavorite(trackId);
    } else if (action === "lyrics") {
      lyricsStudio.open(trackId);
    } else if (action === "select") {
      const curRoute = store.get("route");
      const scope =
        ctxMenu.dataset.scope ||
        (curRoute?.name === "playlist" ? "playlist" : "library");
      const scopePlId =
        scope === "playlist" ? curRoute?.params?.id || null : null;
      multiSelect.enter(trackId, scope, scopePlId);
    } else if (action === "add-pl" && plId) {
      const pls = store.get("playlists") || [];
      const target = pls.find((p) => p.id === plId);
      if (target && !target.trackIds.includes(trackId)) {
        const updated = { ...target, trackIds: [...target.trackIds, trackId] };
        await db.savePlaylist(updated);
        store.set(
          "playlists",
          pls.map((p) => (p.id === plId ? updated : p)),
        );
        showToast(`به «${target.name}» اضافه شد`);
      }
    } else if (action === "remove") {
      await db.deleteTrack(trackId);
      memoryBlobs.delete(trackId);
      const tracks = store.get("tracks").filter((tr) => tr.id !== trackId);
      store.set("tracks", tracks);
      store.set(
        "queue",
        store.get("queue").filter((id) => id !== trackId),
      );
      if (store.get("currentTrackId") === trackId) {
        audioEngine.pause();
        store.set("currentTrackId", null);
        store.set("lyrics", null);
        store.set("lyricsTranslation", null);
        store.set("showTranslation", false);
      }
    }
  });

  document.addEventListener("contextmenu", (e) => {
    const tag = (e.target.tagName || "").toLowerCase();
    if (tag === "input" || tag === "textarea") return;
    e.preventDefault();
    const trackEl = e.target.closest("[data-track-id]");
    if (trackEl?.dataset.trackId) {
      const isTouchOnly = window.matchMedia?.(
        "(hover: none) and (pointer: coarse)",
      ).matches;
      const scope = trackEl.closest("#queue-list, #np-queue-list")
        ? "queue"
        : store.get("route")?.name === "playlist"
          ? "playlist"
          : "library";
      // On touch devices, merge long-press / contextmenu directly into the unified floating multi-select bar
      if (isTouchOnly) {
        closeCtxMenu();
        multiSelect.enter(
          trackEl.dataset.trackId,
          scope,
          scope === "playlist" ? store.get("route")?.params?.id || null : null,
        );
        return;
      }
      if (ctxMenu) ctxMenu.dataset.scope = scope;
      openTrackCtxMenu(trackEl.dataset.trackId, e.clientX, e.clientY);
    } else {
      closeCtxMenu();
    }
  });

  document.addEventListener("pointerdown", (e) => {
    if (ctxMenu && !ctxMenu.contains(e.target)) closeCtxMenu();
  });
  window.addEventListener("resize", closeCtxMenu);
  window.addEventListener("blur", closeCtxMenu);

  // Normalized, browser-conflict-safe keyboard shortcuts (layout-independent via e.code)
  const toggleSidePanel = (targetPanel) => {
    const ws = document.querySelector(".workspace");
    if (!ws) return;
    const cur = store.get("panel");
    if (cur === targetPanel && ws.classList.contains("panel-open")) {
      ws.classList.remove("panel-open");
      store.set("panel", null);
    } else {
      store.set("panel", targetPanel);
      ws.classList.add("panel-open");
    }
  };

  document.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    const target = e.target;
    const tag = (target?.tagName || "").toLowerCase();
    const isTyping =
      tag === "input" ||
      tag === "textarea" ||
      tag === "select" ||
      Boolean(target?.isContentEditable) ||
      target?.getAttribute?.("role") === "textbox";

    if (e.key === "Escape") {
      if (kineticLyrics.isOpen()) {
        kineticLyrics.close();
        return;
      }
      if (ctxMenu?.classList.contains("open")) {
        closeCtxMenu();
        return;
      }
      if (multiSelect.active) {
        multiSelect.exit();
        return;
      }
      if (sidebarEl?.classList.contains("open-mobile")) {
        closeMobileSidebar();
        return;
      }
      if (lyricsStudio.isOpen()) {
        lyricsStudio.close();
        return;
      }
      if (audioLab.isOpen()) {
        audioLab.close();
        return;
      }
      if (nowPlaying.isOpen()) {
        nowPlaying.close();
        return;
      }
      if (settingsModal.isOpen()) {
        settingsModal.close();
        return;
      }
      const ws = document.querySelector(".workspace");
      if (ws?.classList.contains("panel-open")) {
        ws.classList.remove("panel-open");
        store.set("panel", null);
      }
      return;
    }

    // Never intercept browser/OS modifier shortcuts (Ctrl/Cmd/Alt) or typing contexts
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (
      isTyping ||
      lyricsStudio.isOpen() ||
      settingsModal.isOpen() ||
      audioLab.isOpen() ||
      batchModal?.classList.contains("open")
    )
      return;

    const code = e.code;
    const shift = e.shiftKey;

    // Play / Pause
    if (code === "Space" || (code === "KeyK" && !shift)) {
      e.preventDefault();
      togglePlay();
      return;
    }

    // Seek ±5s (Arrows) / ±10s (J/L) and Previous/Next track (Shift+Arrows or P/N)
    if (code === "ArrowRight") {
      e.preventDefault();
      if (shift) nextTrack(false);
      else audioEngine.seek((store.get("currentTime") || 0) + 5);
      return;
    }
    if (code === "ArrowLeft") {
      e.preventDefault();
      if (shift) prevTrack();
      else audioEngine.seek((store.get("currentTime") || 0) - 5);
      return;
    }
    if (code === "KeyL" && !shift) {
      e.preventDefault();
      audioEngine.seek((store.get("currentTime") || 0) + 10);
      return;
    }
    if (code === "KeyJ" && !shift) {
      e.preventDefault();
      audioEngine.seek((store.get("currentTime") || 0) - 10);
      return;
    }
    if (code === "KeyN" && !shift) {
      e.preventDefault();
      nextTrack(false);
      return;
    }
    if (code === "KeyP" && !shift) {
      e.preventDefault();
      prevTrack();
      return;
    }

    // Volume ±5% (ArrowUp / ArrowDown) & Mute (M)
    if (code === "ArrowUp") {
      e.preventDefault();
      const v = Math.min(
        1,
        Number((store.get("volume") ?? 0.82) + 0.05).toFixed(2),
      );
      store.set("volume", v);
      if (store.get("muted")) {
        store.set("muted", false);
        audioEngine.setMuted(false);
      }
      audioEngine.setVolume(v);
      return;
    }
    if (code === "ArrowDown") {
      e.preventDefault();
      const v = Math.max(
        0,
        Number((store.get("volume") ?? 0.82) - 0.05).toFixed(2),
      );
      store.set("volume", v);
      audioEngine.setVolume(v);
      return;
    }
    if (code === "KeyM" && !shift) {
      e.preventDefault();
      const nextMuted = !store.get("muted");
      store.set("muted", nextMuted);
      audioEngine.setMuted(nextMuted);
      return;
    }

    // Playback modes & current track favorite
    if (code === "KeyS" && !shift) {
      e.preventDefault();
      toggleShuffle();
      return;
    }
    if (code === "KeyR" && !shift) {
      e.preventDefault();
      cycleRepeat();
      return;
    }
    if ((code === "KeyF" || code === "KeyH") && !shift) {
      const id = store.get("currentTrackId");
      if (id) {
        e.preventDefault();
        toggleFavorite(id);
      }
      return;
    }

    // Panels, Sidebar, Now Playing & Help
    if (code === "KeyB" && !shift) {
      e.preventDefault();
      toggleSidebar();
      return;
    }
    if (code === "KeyQ" && !shift) {
      e.preventDefault();
      toggleSidePanel("queue");
      return;
    }
    if (code === "KeyY" && !shift) {
      e.preventDefault();
      toggleSidePanel("lyrics");
      return;
    }
    if (code === "KeyO" && !shift) {
      e.preventDefault();
      if (nowPlaying.isOpen()) nowPlaying.close();
      else if (store.get("currentTrackId")) nowPlaying.open();
      return;
    }
    if (e.key === "?" || (code === "Slash" && shift)) {
      e.preventDefault();
      showShortcutsSheet();
      return;
    }

    // Jump to 0%..90% of track with Digit0..Digit9
    if (!shift && /^Digit[0-9]$/.test(code)) {
      const dur = store.get("duration") || audioEngine.audio.duration || 0;
      if (dur > 0) {
        e.preventDefault();
        const digit = Number(code.slice(5));
        audioEngine.seek((dur * digit) / 10);
      }
    }
  });

  // 7. Hydrate library & exact playback state from IndexedDB
  const [
    tracks,
    playlists,
    favArr,
    recentArr,
    playbackState,
    playCountsObj,
    playHistoryArr,
  ] = await Promise.all([
    db.getAllTracks(),
    db.getAllPlaylists(),
    db.getMeta("favorites", []),
    db.getMeta("recentIds", []),
    db.getMeta("playbackState", null),
    db.getMeta("playCounts", {}),
    db.getMeta("playHistory", []),
  ]);

  const safeTracks = tracks || [];
  const validIds = new Set(safeTracks.map((tr) => tr.id));
  const safeRecents = (recentArr || []).filter((id) => validIds.has(id));

  store.set(
    "playCounts",
    playCountsObj && typeof playCountsObj === "object" ? playCountsObj : {},
  );
  store.set("playHistory", Array.isArray(playHistoryArr) ? playHistoryArr : []);
  store.set(
    "favorites",
    new Set((favArr || []).filter((id) => validIds.has(id))),
  );
  store.set("recentIds", safeRecents);
  store.set("playlists", playlists || []);
  store.set("tracks", safeTracks);

  // Session-based stats engine (v2): loads playSessions + daily rollups,
  // migrates the legacy playHistory once, keeps playCounts compatible.
  await stats.init();

  // Restore exact queue order (keeping valid tracks & appending any newly added ones)
  let restoredQueue = [];
  if (Array.isArray(playbackState?.queue) && playbackState.queue.length) {
    const seen = new Set();
    for (const id of playbackState.queue) {
      if (validIds.has(id) && !seen.has(id)) {
        seen.add(id);
        restoredQueue.push(id);
      }
    }
    for (const tr of safeTracks) {
      if (!seen.has(tr.id)) restoredQueue.push(tr.id);
    }
  } else {
    restoredQueue = safeTracks.map((tr) => tr.id);
  }
  store.set("queue", restoredQueue);

  // Restore last active track & position WITHOUT overwriting recentIds history!
  const restoreTrackId =
    playbackState?.trackId && validIds.has(playbackState.trackId)
      ? playbackState.trackId
      : safeRecents[0] && validIds.has(safeRecents[0])
        ? safeRecents[0]
        : safeTracks[0]?.id || null;

  if (restoreTrackId) {
    const tr = safeTracks.find((x) => x.id === restoreTrackId);
    const savedTime = Number(playbackState?.currentTime) || 0;
    const reqId = ++playRequestId;
    store.set("activeLyricIndex", -1);
    store.set("currentTrackId", restoreTrackId);
    store.set("currentTime", savedTime > 0 ? savedTime : 0);
    store.set("duration", tr?.duration || 0);
    loadLyricsForTrack(restoreTrackId, reqId);
    resolveTrackBlob(restoreTrackId, memoryBlobs)
      .then((blob) => {
        if (!blob || reqId !== playRequestId) return;
        audioEngine.loadBlob(blob);
        if (savedTime > 0 && tr?.duration && savedTime < tr.duration - 1) {
          audioEngine.audio.addEventListener(
            "loadedmetadata",
            () => {
              try {
                audioEngine.audio.currentTime = savedTime;
              } catch {
                /* ignore */
              }
            },
            { once: true },
          );
        }
      })
      .catch(() => {});
  }

  // Smoothly dismiss the instant boot skeleton now that locale, theme & tracks are ready
  requestAnimationFrame(() => {
    delete document.documentElement.dataset.booting;
    const skel = document.getElementById("app-boot-skeleton");
    if (skel) setTimeout(() => skel.remove(), 340);
  });

  // First-run setup dialog, one-tap folder unlock banner & silent startup auto-sync
  setTimeout(async () => {
    await maybeShowFirstRun(firstRunHandlers).catch(() => false);
    await refreshFolderPermBanner().catch(() => {});
    if (store.get("settings").autoSyncFolders !== false) {
      syncAllFoldersWithUI({
        onlyAutoSync: true,
        requestPermission: false,
      }).catch(() => {});
    }
  }, 420);

  // Restore persisted audio control state (volume, muted, shuffle, repeat)
  if (Number.isFinite(playbackState?.volume)) {
    const vol = Math.max(0, Math.min(1, playbackState.volume));
    store.set("volume", vol);
    audioEngine.setVolume(vol);
  }
  if (typeof playbackState?.muted === "boolean") {
    store.set("muted", playbackState.muted);
    audioEngine.setMuted(playbackState.muted);
  }
  if (typeof playbackState?.shuffle === "boolean") {
    store.set("shuffle", playbackState.shuffle);
  }
  if (
    playbackState?.repeat === "off" ||
    playbackState?.repeat === "all" ||
    playbackState?.repeat === "one"
  ) {
    store.set("repeat", playbackState.repeat);
  }

  // Persist playback state & position smoothly (throttled + on tab close)
  let lastSavedPosMs = 0;
  const persistPlaybackState = () => {
    const trackId = store.get("currentTrackId");
    if (!trackId) return;
    db.setMeta("playbackState", {
      trackId,
      currentTime: store.get("currentTime") || 0,
      queue: store.get("queue") || [],
      volume: store.get("volume"),
      muted: Boolean(store.get("muted")),
      shuffle: Boolean(store.get("shuffle")),
      repeat: store.get("repeat") || "off",
    }).catch(() => {});
  };
  bus.on("audio:timeupdate", ({ currentTime }) => {
    // Real listening time: audio.currentTime deltas (seeks & pauses excluded)
    stats.tickAudioTime(Number(currentTime) || 0);
    if (Date.now() - lastSavedPosMs > 2000) {
      lastSavedPosMs = Date.now();
      persistPlaybackState();
    }
  });
  bus.on("state:currentTrackId", persistPlaybackState);
  bus.on("state:queue", persistPlaybackState);
  bus.on("state:volume", persistPlaybackState);
  bus.on("state:muted", persistPlaybackState);
  bus.on("state:shuffle", persistPlaybackState);
  bus.on("state:repeat", persistPlaybackState);
  window.addEventListener("beforeunload", () => {
    persistPlaybackState();
    stats.finishSession("unload");
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") persistPlaybackState();
  });

  // Hash router — every view, album, artist & playlist is addressable now.
  router.init(applyRoute);

  renderViews();

  // 8. PWA install prompt + Service Worker for offline use
  initPwaInstall();
  if (!isNativeCapacitor() && "serviceWorker" in navigator && location.protocol !== "file:") {
    const swBase = location.pathname.startsWith("/ODINE-MP")
      ? "/ODINE-MP/"
      : "./";
    navigator.serviceWorker
      .register(`${swBase}sw.js`, { scope: swBase })
      .catch(() => {});
  }
}

document.addEventListener("DOMContentLoaded", boot);

/* ── Pinch-zoom is always off ──
   viewport meta (user-scalable=no / maximum-scale=1) covers Chrome & Android,
   but iOS Safari ignores it for pinch gestures — the gesture* events are the
   only reliable switch there. Double-tap zoom is killed by
   `touch-action: pan-x pan-y` on <html> (base.css). */
["gesturestart", "gesturechange", "gestureend"].forEach((type) => {
  document.addEventListener(type, (e) => e.preventDefault(), {
    passive: false,
  });
});
