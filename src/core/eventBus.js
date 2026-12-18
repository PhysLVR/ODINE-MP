/**
 * ODINE — Decoupled Pub/Sub Event Bus
 * Enables loose coupling between AudioEngine, LyricsController, Storage, and UI.
 */
export class EventBus {
  constructor() {
    /** @type {Map<string, Set<Function>>} */
    this._listeners = new Map();
  }

  on(event, handler) {
    if (!this._listeners.has(event)) {
      this._listeners.set(event, new Set());
    }
    this._listeners.get(event).add(handler);
    return () => this.off(event, handler);
  }

  off(event, handler) {
    const set = this._listeners.get(event);
    if (set) set.delete(handler);
  }

  emit(event, payload) {
    const set = this._listeners.get(event);
    if (!set) return;
    for (const handler of set) {
      try {
        handler(payload);
      } catch (err) {
        console.error(`[EventBus] Error in listener for "${event}":`, err);
      }
    }
  }
}

export const EVENTS = Object.freeze({
  STATE_VIEW: 'state:view',
  STATE_TRACKS: 'state:tracks',
  STATE_PLAYLISTS: 'state:playlists',
  STATE_FAVORITES: 'state:favorites',
  STATE_RECENT_IDS: 'state:recentIds',
  STATE_PLAY_COUNTS: 'state:playCounts',
  STATE_PLAY_HISTORY: 'state:playHistory',
  STATE_QUEUE: 'state:queue',
  STATE_CURRENT_TRACK_ID: 'state:currentTrackId',
  STATE_IS_PLAYING: 'state:isPlaying',
  STATE_CURRENT_TIME: 'state:currentTime',
  STATE_DURATION: 'state:duration',
  STATE_VOLUME: 'state:volume',
  STATE_MUTED: 'state:muted',
  STATE_SHUFFLE: 'state:shuffle',
  STATE_REPEAT: 'state:repeat',
  STATE_LYRICS: 'state:lyrics',
  STATE_ACTIVE_LYRIC_INDEX: 'state:activeLyricIndex',
  STATE_LYRICS_TRANSLATION: 'state:lyricsTranslation',
  STATE_SHOW_TRANSLATION: 'state:showTranslation',
  STATE_SEARCH_QUERY: 'state:searchQuery',
  STATE_SORT_BY: 'state:sortBy',
  STATE_SETTINGS: 'state:settings',
  SETTINGS_CHANGED: 'settings:changed',
  I18N_CHANGED: 'i18n:changed',
  AUDIO_PLAY: 'audio:play',
  AUDIO_PAUSE: 'audio:pause',
  AUDIO_ENDED: 'audio:ended',
  AUDIO_LOADED: 'audio:loaded',
  AUDIO_TIMEUPDATE: 'audio:timeupdate',
  AUDIO_ERROR: 'audio:error',
  TRACK_SWITCH_DIR: 'track:switch-dir',
  LYRICS_FETCH_SOURCE: 'lyrics:fetch-source'
});

export const bus = new EventBus();
