/**
 * ODINE — Hash Router
 * ------------------------------------------------------------
 * Gives every surface a real, addressable URL:
 *   #/                     home
 *   #/songs                all songs
 *   #/albums  #/album/:k   albums grid / album detail (k = album::artist)
 *   #/artists #/artist/:n  artists grid / artist detail
 *   #/playlists #/playlist/:id
 *   #/favorites  #/stats
 * Browser back/forward works; in-app "back" buttons use history.back().
 * Works from file:// too (hash routing needs no server rewrites).
 */

import { store } from './store.js';
import { bus } from './eventBus.js';

let applyCallback = null;
let lastHash = null;
let navCount = 0;   // in-app hash navigations since boot → safe history.back()

function parseHash(hash = location.hash) {
  const raw = String(hash || '').replace(/^#/, '');
  const [pathPart] = raw.split('?');
  const parts = pathPart.split('/').filter(Boolean).map(decodeURIComponent);
  if (!parts.length) return { name: 'home', params: {} };
  const [name, ...rest] = parts;
  switch (name) {
    case 'album':
      return rest.length ? { name: 'album', params: { key: rest.join('/') } } : { name: 'albums', params: {} };
    case 'artist':
      return rest.length ? { name: 'artist', params: { name: rest.join('/') } } : { name: 'artists', params: {} };
    case 'playlist':
      return rest.length ? { name: 'playlist', params: { id: rest.join('/') } } : { name: 'playlists', params: {} };
    case 'songs':
    case 'albums':
    case 'artists':
    case 'playlists':
    case 'favorites':
    case 'stats':
    case 'home':
      return { name, params: {} };
    default:
      return { name: 'home', params: {} };
  }
}

function serialize({ name, params = {} }) {
  switch (name) {
    case 'album': return `#/album/${encodeURIComponent(params.key || '')}`;
    case 'artist': return `#/artist/${encodeURIComponent(params.name || '')}`;
    case 'playlist': return `#/playlist/${encodeURIComponent(params.id || '')}`;
    case 'home': return '#/';
    default: return `#/${name}`;
  }
}

function apply(hash) {
  if (hash === lastHash) return;
  lastHash = hash;
  const route = parseHash(hash);
  store.set('route', route);
  if (applyCallback) applyCallback(route);
  bus.emit('route:changed', route);
}

export const router = {
  /** @param {(route)=>void} cb applies route to app state (views, store keys). */
  init(cb) {
    applyCallback = cb;
    window.addEventListener('hashchange', () => {
      navCount++;
      apply(location.hash);
    });
    apply(location.hash);
  },

  /** Navigate to a route object or path string. */
  navigate(target, { replace = false } = {}) {
    const path = typeof target === 'string'
      ? (target.startsWith('#') ? target : `#/${target.replace(/^\//, '')}`)
      : serialize(target);
    if (path === location.hash && !replace) return;
    if (replace) {
      history.replaceState(null, '', path);
      apply(path);
    } else {
      location.hash = path;
    }
  },

  /** In-app back: real history if possible, otherwise the parent page. */
  back(fallback = '#/') {
    if (navCount > 0) {
      navCount -= 1;
      history.back();
      return;
    }
    this.navigate(fallback);
  },

  current() {
    return parseHash(location.hash);
  },

  href(target) {
    return serialize(typeof target === 'string' ? parseHash(`#/${target}`) : target);
  },

  // convenience builders (used all over the renderer / pages)
  albumHref(key) { return `#/album/${encodeURIComponent(key)}`; },
  artistHref(name) { return `#/artist/${encodeURIComponent(name)}`; },
  playlistHref(id) { return `#/playlist/${encodeURIComponent(id)}`; }
};

/** Stable album identity key — same-named albums from different artists no longer collide. */
export function albumKeyOf(track) {
  const album = (track.album && String(track.album).trim()) || 'Single';
  const artist = (track.albumArtist && String(track.albumArtist).trim())
    || (track.artist && String(track.artist).trim())
    || 'Unknown';
  return `${album}::${artist}`;
}
