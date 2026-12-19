/**
 * ODINE — Derived Library Index
 * ------------------------------------------------------------
 * Single shared cache for filtered tracks, albums and artists.
 * Both the view renderer and the album/artist/stats pages consume
 * the same derived entities, keyed consistently:
 *   · album identity = "<album>::<albumArtist>" (collision-safe)
 *   · artist identity = split artist name
 * ensureDerived()        → filtered by the current search query (grid views)
 * ensureDerived({ all }) → unfiltered (album / artist / stats detail pages)
 */

import { store } from './store.js';
import { normalizeText, splitArtistsList } from './utils.js';
import { albumKeyOf } from './router.js';

const SINGLE = 'Single';

let lastTracksRef = null;
let lastQuery = '';
let lastSort = '';
let lastSplit = true;

let cachedFiltered = [];
let cachedAlbums = [];        // filtered (grid)
let cachedArtists = [];       // filtered (grid)
let cachedAllAlbums = [];     // unfiltered (detail pages)
let cachedAllArtists = [];    // unfiltered (detail pages)

function buildIndex(list) {
  const albMap = new Map();
  const artMap = new Map();
  for (let i = 0; i < list.length; i++) {
    const tr = list[i];
    const key = albumKeyOf(tr);
    if (!albMap.has(key)) {
      albMap.set(key, {
        key,
        name: (tr.album && String(tr.album).trim()) || SINGLE,
        artist: (tr.albumArtist && String(tr.albumArtist).trim()) || tr.artist || 'Unknown',
        year: tr.year || '',
        ph: tr.ph || 1,
        cover: tr.cover || null,
        tracks: []
      });
    }
    albMap.get(key).tracks.push(tr);

    for (const rName of splitArtistsList(tr.artist || 'Unknown', splitEnabledRef)) {
      if (!artMap.has(rName)) {
        artMap.set(rName, { name: rName, ph: tr.ph || 1, tracks: [] });
      }
      artMap.get(rName).tracks.push(tr);
    }
  }
  return {
    albums: Array.from(albMap.values()),
    artists: Array.from(artMap.values())
  };
}

let splitEnabledRef = true;

export function ensureDerived({ all = false } = {}) {
  const tracks = store.get('tracks');
  const query = normalizeText(store.get('searchQuery'));
  const settings = store.get('settings') || {};
  const sortBy = settings.sortBy || store.get('sortBy') || 'title';
  const splitEnabled = settings.splitArtists !== false;
  splitEnabledRef = splitEnabled;

  if (tracks === lastTracksRef && query === lastQuery && sortBy === lastSort && splitEnabled === lastSplit) {
    return all
      ? { tracks, filtered: tracks, albums: cachedAllAlbums, artists: cachedAllArtists }
      : { tracks, filtered: cachedFiltered, albums: cachedAlbums, artists: cachedArtists };
  }

  lastTracksRef = tracks;
  lastQuery = query;
  lastSort = sortBy;
  lastSplit = splitEnabled;

  let list = tracks;
  if (query) {
    list = tracks.filter((tr) =>
      normalizeText(tr.title).includes(query) ||
      normalizeText(tr.artist).includes(query) ||
      normalizeText(tr.album).includes(query)
    );
  }

  cachedFiltered = [...list].sort((a, b) => {
    if (sortBy === 'artist') return (a.artist || '').localeCompare(b.artist || '');
    if (sortBy === 'album') return (a.album || '').localeCompare(b.album || '');
    if (sortBy === 'duration') return (b.duration || 0) - (a.duration || 0);
    if (sortBy === 'added') return (b.addedAt || 0) - (a.addedAt || 0);
    return (a.title || '').localeCompare(b.title || '');
  });

  const filteredIdx = buildIndex(cachedFiltered);
  cachedAlbums = filteredIdx.albums;
  cachedArtists = filteredIdx.artists;

  const allIdx = query ? buildIndex(tracks) : filteredIdx;
  cachedAllAlbums = allIdx.albums;
  cachedAllArtists = allIdx.artists;

  return all
    ? { tracks, filtered: tracks, albums: cachedAllAlbums, artists: cachedAllArtists }
    : { tracks, filtered: cachedFiltered, albums: cachedAlbums, artists: cachedArtists };
}

export function findAlbumByKey(key) {
  if (!key) return null;
  const { albums } = ensureDerived({ all: true });
  const k = String(key);
  return albums.find((a) => a.key === k) || null;
}

export function findArtistByName(name) {
  if (!name) return null;
  const { artists } = ensureDerived({ all: true });
  const target = String(name).toLowerCase();
  return artists.find((a) => a.name.toLowerCase() === target) || null;
}

export function invalidateDerived() {
  lastTracksRef = null;
  lastQuery = null;
}
