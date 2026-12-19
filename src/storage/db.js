/**
 * ODINE — IndexedDB Storage Layer (v2)
 * Persists library metadata, audio blobs, native file handles, embedded/custom lyrics,
 * cached lyric translations, playlists, and stats.
 * Uses batched single-transaction writes for lag-free streaming imports.
 */
const DB_NAME = "odine_music_db";
const DB_VERSION = 2;
let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains("tracks")) {
        db.createObjectStore("tracks", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("blobs")) {
        db.createObjectStore("blobs", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("handles")) {
        db.createObjectStore("handles", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("lyrics")) {
        db.createObjectStore("lyrics", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("translations")) {
        db.createObjectStore("translations", { keyPath: "key" });
      }
      if (!db.objectStoreNames.contains("playlists")) {
        db.createObjectStore("playlists", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("meta")) {
        db.createObjectStore("meta", { keyPath: "key" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

async function tx(storeName, mode, operation) {
  const database = await openDB();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(storeName, mode);
    const store = transaction.objectStore(storeName);
    const req = operation(store);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function txBatch(storeName, records) {
  if (!records || !records.length) return;
  const database = await openDB();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(storeName, "readwrite");
    const store = transaction.objectStore(storeName);
    for (let i = 0; i < records.length; i++) {
      store.put(records[i]);
    }
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}

export const db = {
  async getAllTracks() {
    return (await tx("tracks", "readonly", (s) => s.getAll())) || [];
  },
  async getTrack(id) {
    return (await tx("tracks", "readonly", (s) => s.get(id))) || null;
  },
  async saveTrack(track) {
    return tx("tracks", "readwrite", (s) => s.put(track));
  },
  async saveTracksBatch(tracks) {
    return txBatch("tracks", tracks);
  },
  async deleteTrack(id) {
    const database = await openDB();
    return new Promise((resolve, reject) => {
      const names = ["tracks", "blobs", "handles", "lyrics"];
      const transaction = database.transaction(names, "readwrite");
      names.forEach((n) => transaction.objectStore(n).delete(id));
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
    });
  },
  async saveBlob(id, blob) {
    return tx("blobs", "readwrite", (s) => s.put({ id, blob }));
  },
  async saveBlobsBatch(entries) {
    // entries: [{ id, blob }]
    return txBatch("blobs", entries);
  },
  async getBlob(id) {
    const rec = await tx("blobs", "readonly", (s) => s.get(id));
    return rec ? rec.blob : null;
  },
  async saveHandle(id, handle) {
    return tx("handles", "readwrite", (s) => s.put({ id, handle }));
  },
  async saveHandlesBatch(entries) {
    // entries: [{ id, handle }]
    return txBatch("handles", entries);
  },
  async getHandle(id) {
    const rec = await tx("handles", "readonly", (s) => s.get(id));
    return rec ? rec.handle : null;
  },
  async getAllHandles() {
    return (await tx("handles", "readonly", (s) => s.getAll())) || [];
  },
  async saveLyrics(id, raw, source, format = "lrc") {
    return tx("lyrics", "readwrite", (s) =>
      s.put({ id, raw, source, format, updatedAt: Date.now() }),
    );
  },
  async saveLyricsBatch(entries) {
    // entries: [{ id, raw, source, format, updatedAt }]
    return txBatch("lyrics", entries);
  },
  async getLyrics(id) {
    return tx("lyrics", "readonly", (s) => s.get(id));
  },
  async saveTranslation(trackId, targetLang, lines) {
    const key = `${trackId}::${targetLang}`;
    return tx("translations", "readwrite", (s) =>
      s.put({ key, trackId, targetLang, lines, updatedAt: Date.now() }),
    );
  },
  async getTranslation(trackId, targetLang) {
    const key = `${trackId}::${targetLang}`;
    const rec = await tx("translations", "readonly", (s) => s.get(key));
    return rec ? rec.lines : null;
  },
  async getAllPlaylists() {
    return (await tx("playlists", "readonly", (s) => s.getAll())) || [];
  },
  async savePlaylist(pl) {
    return tx("playlists", "readwrite", (s) => s.put(pl));
  },
  async deletePlaylist(id) {
    return tx("playlists", "readwrite", (s) => s.delete(id));
  },
  async getMeta(key, fallback = null) {
    const rec = await tx("meta", "readonly", (s) => s.get(key));
    return rec ? rec.value : fallback;
  },
  async setMeta(key, value) {
    return tx("meta", "readwrite", (s) => s.put({ key, value }));
  },
  async clearAll() {
    const database = await openDB();
    const names = [
      "tracks",
      "blobs",
      "handles",
      "lyrics",
      "translations",
      "playlists",
      "meta",
    ];
    return new Promise((resolve, reject) => {
      const t = database.transaction(names, "readwrite");
      names.forEach((n) => t.objectStore(n).clear());
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error);
    });
  },
};
