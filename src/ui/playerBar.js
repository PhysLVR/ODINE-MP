import { store } from '../core/store.js';
import { bus } from '../core/eventBus.js';
import { formatTime } from '../core/utils.js';
import { t } from '../i18n/index.js';
import { audioEngine } from '../audio/engine.js';

/**
 * ODINE — Bottom Player Bar + Interactive Seeking + MediaSession API
 */

function attachSeekHandler(barEl) {
  if (!barEl) return;
  let dragging = false;

  const seekFromEvent = (e) => {
    const rect = barEl.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const dur = store.get('duration') || 0;
    if (dur > 0) audioEngine.seek(ratio * dur);
  };

  barEl.addEventListener('pointerdown', (e) => {
    dragging = true;
    barEl.setPointerCapture(e.pointerId);
    seekFromEvent(e);
  });
  barEl.addEventListener('pointermove', (e) => {
    if (dragging) seekFromEvent(e);
  });
  barEl.addEventListener('pointerup', () => { dragging = false; });
  barEl.addEventListener('pointercancel', () => { dragging = false; });
}

export function initPlayerBar(handlers) {
  const pbCover = document.querySelector('.pb-cover .art');
  const pbTitle = document.querySelector('.pb-title');
  const pbArtist = document.querySelector('.pb-artist');
  const pbFav = document.querySelector('.pb-left .js-fav');
  const pbCur = document.getElementById('pb-cur-time');
  const pbDur = document.getElementById('pb-dur-time');
  const pbSeek = document.getElementById('pb-seek');
  const pbFill = document.getElementById('pb-seek-fill');
  const pbThumb = document.getElementById('pb-seek-thumb');
  const volRanges = document.querySelectorAll('.js-volume');

  attachSeekHandler(pbSeek);
  attachSeekHandler(document.getElementById('np-seek'));

  // Sync play/pause buttons
  const updatePlayBtns = (playing) => {
    document.querySelectorAll('.js-play').forEach((btn) => {
      btn.setAttribute('aria-pressed', String(playing));
      btn.setAttribute('aria-label', playing ? t('player.pause') : t('player.play'));
    });
  };

  // Sync track metadata across PlayerBar + NowPlaying + MediaSession (with classy cross-fade)
  let lastTrackId = null;
  let switchTimer = null;

  const applyTrackDom = (track, isFav) => {
    if (pbTitle) pbTitle.textContent = track ? track.title : t('player.noTrack');
    if (pbArtist) pbArtist.textContent = track ? track.artist : t('app.tagline');
    if (pbCover) {
      pbCover.className = `art ph-${track?.ph || 1}`;
      pbCover.innerHTML = track?.cover ? `<img src="${track.cover}" alt="">` : '';
    }
    if (pbFav) {
      pbFav.setAttribute('aria-pressed', String(isFav));
      pbFav.classList.toggle('on', isFav);
    }

    const npTitle = document.getElementById('np-title');
    const npSub = document.getElementById('np-sub');
    const npCover = document.getElementById('np-cover');
    const npBg = document.getElementById('np-bg');
    const npFile = document.getElementById('np-file');
    if (npTitle) npTitle.textContent = track ? track.title : t('player.noTrack');
    if (npSub) npSub.textContent = track ? `${track.artist}${track.album ? ` · ${track.album}` : ''}` : '';
    if (npCover) {
      npCover.className = `art ph-${track?.ph || 1} np-cover`;
      npCover.innerHTML = track?.cover ? `<img src="${track.cover}" alt="">` : '';
    }
    if (npBg) {
      npBg.className = `np-bg ph-${track?.ph || 1}`;
      npBg.style.backgroundImage = track?.cover ? `url("${track.cover}")` : '';
    }
    if (npFile) {
      npFile.textContent = track
        ? `${track.format || 'AUDIO'}${track.sampleRate ? ` · ${Math.round(track.sampleRate / 1000)}kHz` : ''}`
        : '';
    }

    if ('mediaSession' in navigator && track) {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: track.title,
        artist: track.artist,
        album: track.album || '',
        artwork: track.cover ? [{ src: track.cover }] : []
      });
    }
  };

  const updateTrackMeta = () => {
    const track = store.getCurrentTrack();
    const isFav = track ? store.get('favorites').has(track.id) : false;
    const npEl = document.querySelector('.np');
    const isSwitchingTrack = Boolean(
      track && lastTrackId && track.id !== lastTrackId &&
      npEl && npEl.classList.contains('open') &&
      document.documentElement.dataset.motion !== 'reduced'
    );
    lastTrackId = track?.id || null;

    if (!isSwitchingTrack) {
      applyTrackDom(track, isFav);
      return;
    }

    if (switchTimer) clearTimeout(switchTimer);
    npEl.classList.add('is-switching');
    switchTimer = setTimeout(() => {
      applyTrackDom(track, isFav);
      requestAnimationFrame(() => {
        npEl.classList.remove('is-switching');
      });
      switchTimer = null;
    }, 190);
  };

  // Cached DOM references & last formatted timestamps to avoid layout/text churn per frame
  const npCur = document.getElementById('np-cur-time');
  const npDur = document.getElementById('np-dur-time');
  const npFill = document.getElementById('np-seek-fill');
  const npThumb = document.getElementById('np-seek-thumb');
  let lastCurStr = '';
  let lastDurStr = '';

  const updateProgress = (currentTime, duration) => {
    const useFa = store.get('settings').lang === 'fa' && store.get('settings').persianDigits;
    const ratio = duration > 0 ? Math.max(0, Math.min(1, currentTime / duration)) : 0;
    const pct = ratio * 100;

    // GPU-composited progress bars (zero layout reflow)
    if (pbFill) pbFill.style.transform = `scaleX(${ratio})`;
    if (pbThumb) pbThumb.style.left = `${pct}%`;
    if (npFill) npFill.style.transform = `scaleX(${ratio})`;
    if (npThumb) npThumb.style.left = `${pct}%`;

    // Only write time text DOM nodes when the formatted second actually changes
    const curStr = formatTime(currentTime, useFa);
    if (curStr !== lastCurStr) {
      lastCurStr = curStr;
      if (pbCur) pbCur.textContent = curStr;
      if (npCur) npCur.textContent = curStr;
    }
    const durStr = formatTime(duration, useFa);
    if (durStr !== lastDurStr) {
      lastDurStr = durStr;
      if (pbDur) pbDur.textContent = durStr;
      if (npDur) npDur.textContent = durStr;
    }
  };

  // Controls (Prev/Next support short tap = skip track, long-press >= 320ms = smooth seek)
  const bindHoldSeek = (btn, dir, onTap) => {
    let holdTimer = null;
    let scrubInterval = null;
    let didHold = false;
    let step = 3.5;

    const clearHold = () => {
      if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
      if (scrubInterval) { clearInterval(scrubInterval); scrubInterval = null; }
      step = 3.5;
    };

    const doSeekStep = () => {
      const dur = store.get('duration') || 0;
      const cur = store.get('currentTime') || 0;
      if (dur > 0) {
        audioEngine.seek(Math.max(0, Math.min(dur, cur + dir * step)));
        step = Math.min(10, step + 0.8);
      }
    };

    btn.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      didHold = false;
      clearHold();
      holdTimer = setTimeout(() => {
        didHold = true;
        if (navigator.vibrate) try { navigator.vibrate(10); } catch {}
        doSeekStep();
        scrubInterval = setInterval(doSeekStep, 180);
      }, 320);
    });

    const endHold = () => clearHold();
    btn.addEventListener('pointerup', endHold);
    btn.addEventListener('pointerleave', endHold);
    btn.addEventListener('pointercancel', endHold);
    btn.addEventListener('click', (e) => {
      if (didHold) {
        e.preventDefault();
        e.stopPropagation();
        didHold = false;
        return;
      }
      onTap();
    });
  };

  document.querySelectorAll('.js-play').forEach((btn) => {
    btn.addEventListener('click', () => handlers.togglePlay());
  });
  document.querySelectorAll('.js-prev').forEach((btn) => {
    bindHoldSeek(btn, -1, () => handlers.prevTrack());
  });
  document.querySelectorAll('.js-next').forEach((btn) => {
    bindHoldSeek(btn, 1, () => handlers.nextTrack());
  });
  document.querySelectorAll('.js-shuffle').forEach((btn) => {
    btn.addEventListener('click', () => handlers.toggleShuffle());
  });
  document.querySelectorAll('.js-repeat').forEach((btn) => {
    btn.addEventListener('click', () => handlers.cycleRepeat());
  });
  if (pbFav) {
    pbFav.addEventListener('click', () => {
      const id = store.get('currentTrackId');
      if (id) handlers.toggleFavorite(id);
    });
  }

  volRanges.forEach((range) => {
    range.value = String(Math.round(store.get('volume') * 100));
    range.addEventListener('input', (e) => {
      const v = Number(e.target.value) / 100;
      store.set('volume', v);
      store.set('muted', false);
      audioEngine.setVolume(v);
      audioEngine.setMuted(false);
      volRanges.forEach((r) => { if (r !== e.target) r.value = e.target.value; });
    });
  });

  document.querySelectorAll('.js-mute').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = !store.get('muted');
      store.set('muted', next);
      audioEngine.setMuted(next);
      document.querySelectorAll('.js-mute').forEach((b) => b.classList.toggle('on', next));
    });
  });

  // MediaSession hardware key support
  if ('mediaSession' in navigator) {
    try {
      navigator.mediaSession.setActionHandler('play', () => handlers.togglePlay());
      navigator.mediaSession.setActionHandler('pause', () => handlers.togglePlay());
      navigator.mediaSession.setActionHandler('previoustrack', () => handlers.prevTrack());
      navigator.mediaSession.setActionHandler('nexttrack', () => handlers.nextTrack());
    } catch { /* unsupported handler */ }
  }

  // Event subscriptions
  bus.on('state:isPlaying', updatePlayBtns);
  bus.on('state:currentTrackId', updateTrackMeta);
  bus.on('state:favorites', updateTrackMeta);
  bus.on('state:shuffle', (on) => {
    document.querySelectorAll('.js-shuffle').forEach((b) => {
      b.setAttribute('aria-pressed', String(on));
      b.classList.toggle('on', on);
    });
  });
  bus.on('state:repeat', (mode) => {
    const label = mode === 'one' ? t('player.repeatOne') : mode === 'all' ? t('player.repeatAll') : t('player.repeatOff');
    document.querySelectorAll('.js-repeat').forEach((b) => {
      b.dataset.mode = mode;
      b.setAttribute('aria-pressed', String(mode !== 'off'));
      b.setAttribute('aria-label', label);
    });
  });
  bus.on('audio:timeupdate', ({ currentTime, duration }) => {
    store.set('currentTime', currentTime);
    if (duration > 0) store.set('duration', duration);
    updateProgress(currentTime, duration || store.get('duration'));
  });
  bus.on('audio:loaded', ({ duration }) => {
    store.set('duration', duration);
    updateProgress(store.get('currentTime'), duration);
  });
  bus.on('i18n:changed', () => {
    updateTrackMeta();
    updatePlayBtns(store.get('isPlaying'));
    updateProgress(store.get('currentTime'), store.get('duration'));
  });

  updateTrackMeta();
}
