/**
 * ODINE — IndexedDB Storage Layer
 * Persists library metadata, audio blobs, embedded/custom lyrics, playlists, and stats.
 */

const DB_NAME = 'odine_music_db';
const DB_VERSION = 1;

let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains('tracks')) {
        db.createObjectStore('tracks', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('blobs')) {
        db.createObjectStore('blobs', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('lyrics')) {
        db.createObjectStore('lyrics', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('playlists')) {
        db.createObjectStore('playlists', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('meta')) {
        db.createObjectStore('meta', { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

async function tx(storeName, mode, operation) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(storeName, mode);
    const store = transaction.objectStore(storeName);
    const req = operation(store);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export const db = {
  async getAllTracks() {
    return (await tx('tracks', 'readonly', (s) => s.getAll())) || [];
  },

  async saveTrack(track) {
    return tx('tracks', 'readwrite', (s) => s.put(track));
  },

  async deleteTrack(id) {
    await tx('tracks', 'readwrite', (s) => s.delete(id));
    await tx('blobs', 'readwrite', (s) => s.delete(id));
    await tx('lyrics', 'readwrite', (s) => s.delete(id));
  },

  async saveBlob(id, blob) {
    return tx('blobs', 'readwrite', (s) => s.put({ id, blob }));
  },

  async getBlob(id) {
    const rec = await tx('blobs', 'readonly', (s) => s.get(id));
    return rec ? rec.blob : null;
  },

  async saveLyrics(id, raw, source, format = 'lrc') {
    return tx('lyrics', 'readwrite', (s) => s.put({ id, raw, source, format, updatedAt: Date.now() }));
  },

  async getLyrics(id) {
    return tx('lyrics', 'readonly', (s) => s.get(id));
  },

  async getAllPlaylists() {
    return (await tx('playlists', 'readonly', (s) => s.getAll())) || [];
  },

  async savePlaylist(pl) {
    return tx('playlists', 'readwrite', (s) => s.put(pl));
  },

  async deletePlaylist(id) {
    return tx('playlists', 'readwrite', (s) => s.delete(id));
  },

  async getMeta(key, fallback = null) {
    const rec = await tx('meta', 'readonly', (s) => s.get(key));
    return rec ? rec.value : fallback;
  },

  async setMeta(key, value) {
    return tx('meta', 'readwrite', (s) => s.put({ key, value }));
  },

  async clearAll() {
    const database = await openDB();
    const names = ['tracks', 'blobs', 'lyrics', 'playlists', 'meta'];
    return new Promise((resolve, reject) => {
      const t = database.transaction(names, 'readwrite');
      names.forEach((n) => t.objectStore(n).clear());
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error);
    });
  }
};
