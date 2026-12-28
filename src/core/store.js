import { bus } from './eventBus.js';

/**
 * ODINE — Centralized Reactive Store
 * Single source of truth for application state.
 */
const initialState = {
  // Navigation & UI
  view: 'home',              // home | songs | albums | album | artists | artist | playlists | favorites | stats
  route: { name: 'home', params: {} },   // mirror of the hash router
  activePlaylistId: null,
  activeArtistName: null,
  activeAlbumKey: null,      // "<album>::<albumArtist>" — collision-safe identity
  panel: null,               // null | 'lyrics' | 'queue'
  searchQuery: '',
  sortBy: 'title',           // title | artist | album | duration | added

  // Library
  tracks: [],                // Track metadata objects
  playlists: [],             // { id, name, trackIds, ph }
  favorites: new Set(),      // Set<trackId>
  recentIds: [],             // Array<trackId>
  playCounts: {},            // Record<trackId, number> (scrobbles)
  playHistory: [],           // listening sessions (see core/stats.js)
  completedCounts: {},       // Record<trackId, number> sessions reaching ≥80%
  listensByTrack: {},        // Record<trackId, number[]> completion fractions
  artistPhotos: {},          // Record<normalizedArtist, webpDataUrl | null>

  // Playback
  queue: [],                 // Array<trackId>
  currentTrackId: null,
  isPlaying: false,
  currentTime: 0,
  duration: 0,
  volume: 0.82,
  muted: false,
  shuffle: false,
  repeat: 'off',             // off | all | one

  // Active Track Lyrics
  lyrics: null,              // Parsed lyrics object { format, source, lines: [...] }
  activeLyricIndex: -1,
  lyricsTranslation: null,   // Array<string|null> aligned with lyrics.lines
  showTranslation: false,

  // Settings (persisted to localStorage / IndexedDB)
  settings: {
    lang: 'fa',
    theme: 'dark',           // dark | light | cosmic | minimal-light | minimal-dark | system
    accent: 'indigo',        // indigo | slate | emerald | rose | amber
    motion: 'auto',          // auto | full | reduced
    lyricSize: 'medium',     // small | medium | large | xl
    autoFetchLrclib: true,
    autoScrollLyrics: true,
    lyricOffsetMs: 0,
    gapless: true,
    crossfade: 0,
    progressiveAnalyze: true,
    normalize: false,
    eqEnabled: true,
    eqPreset: 'flat',
    eqGains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    persianDigits: true,
    sidebarCollapsed: false,
    fetchArtistPhotos: false,
    lowDataMode: true,
    autoSaveBlobs: false,
    autoSyncFolders: true,
    lyricTranslateLang: 'fa',
    // Listening stats engine options
    playCountMode: 'standard',  // standard (50%|4min) | lenient (30s) | strict (90%)
    statsRange: '30d',         // 7d | 30d | 16w | all
    emptyCoverStyle: 'aurora',   // aurora | vinyl | wave | od
    visualizerStyle: 'halo',     // halo | bars | rings | wave
    splitArtists: true,          // split / & feat. into individual artist pages
    wallpaper: 'none',
    songsViewMode: 'list',       // list | collage
    miniPlayerAutoOpen: true,
    miniPlayerButtons: {
      collapse: true,
      lyrics: true,
      volume: true,
      shuffle: true,
      repeat: true
    }
  }
};

export const store = {
  state: initialState,

  get(key) {
    return this.state[key];
  },

  set(key, value) {
    this.state[key] = value;
    bus.emit(`state:${key}`, value);
  },

  updateSettings(patch, opts = {}) {
    this.state.settings = { ...this.state.settings, ...patch };
    try {
      localStorage.setItem('odine_settings', JSON.stringify(this.state.settings));
    } catch { /* ignore quota */ }
    if (opts && opts.silent) return;
    bus.emit('state:settings', this.state.settings);
    bus.emit('settings:changed', this.state.settings);
  },

  loadSettings() {
    try {
      const raw = localStorage.getItem('odine_settings');
      if (raw) {
        const parsed = JSON.parse(raw);
        this.state.settings = { ...this.state.settings, ...parsed };
      }
    } catch { /* ignore */ }
    return this.state.settings;
  },

  getCurrentTrack() {
    if (!this.state.currentTrackId) return null;
    return this.state.tracks.find((t) => t.id === this.state.currentTrackId) || null;
  }
};
