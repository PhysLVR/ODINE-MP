import { store } from '../core/store.js';
import { bus } from '../core/eventBus.js';
import { formatTime, escapeHtml, splitArtistsList } from '../core/utils.js';
import { sanitizeImageUrl } from './icons.js';
import { t } from '../i18n/index.js';
import { audioEngine } from '../audio/engine.js';
import { router, albumKeyOf } from '../core/router.js';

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
    barEl.classList.add('is-dragging');
    barEl.setPointerCapture(e.pointerId);
    seekFromEvent(e);
  });
  barEl.addEventListener('pointermove', (e) => {
    if (dragging) seekFromEvent(e);
  });
  const endDrag = () => {
    dragging = false;
    barEl.classList.remove('is-dragging');
  };
  barEl.addEventListener('pointerup', endDrag);
  barEl.addEventListener('pointercancel', endDrag);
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

  // Mobile gestures on minimized bottom player bar:
  // Swipe UP → open Now Playing | Swipe LEFT/RIGHT → Next / Previous track
  const playerBarEl = document.querySelector('.player-bar');
  if (playerBarEl) {
    let pbStartX = 0;
    let pbStartY = 0;
    let pbDx = 0;
    let pbDy = 0;
    let pbTracking = false;

    playerBarEl.addEventListener('touchstart', (e) => {
      if (e.target.closest('#pb-seek, .seek-bar, .pb-controls button')) return;
      const t = e.touches?.[0];
      if (!t) return;
      pbStartX = t.clientX;
      pbStartY = t.clientY;
      pbDx = 0;
      pbDy = 0;
      pbTracking = true;
    }, { passive: true });

    playerBarEl.addEventListener('touchmove', (e) => {
      if (!pbTracking) return;
      const t = e.touches?.[0];
      if (!t) return;
      pbDx = t.clientX - pbStartX;
      pbDy = t.clientY - pbStartY;
    }, { passive: true });

    playerBarEl.addEventListener('touchend', () => {
      if (!pbTracking) return;
      pbTracking = false;
      if (pbDy < -44 && Math.abs(pbDy) > Math.abs(pbDx)) {
        bus.emit('nowplaying:open-tab', 'cover');
      } else if (Math.abs(pbDx) > 48 && Math.abs(pbDx) > Math.abs(pbDy)) {
        if (pbDx < 0) {
          handlers?.nextTrack?.();
        } else {
          handlers?.prevTrack?.();
        }
      }
    }, { passive: true });
    playerBarEl.addEventListener('touchcancel', () => { pbTracking = false; }, { passive: true });
  }

  // Clicking an artist name inside Now Playing closes it and opens their routed page
  document.getElementById('np-sub')?.addEventListener('click', (e) => {
    const artLink = e.target.closest('[data-np-artist]');
    if (artLink?.dataset.npArtist) {
      bus.emit('nowplaying:close');
      router.navigate({ name: 'artist', params: { name: artLink.dataset.npArtist } });
      return;
    }
    const albLink = e.target.closest('[data-np-album]');
    if (albLink?.dataset.npAlbum) {
      bus.emit('nowplaying:close');
      router.navigate({ name: 'album', params: { key: albLink.dataset.npAlbum } });
    }
  });

  // Sync play/pause buttons + OS MediaSession playbackState
  const updatePlayBtns = (playing) => {
    document.querySelectorAll('.js-play').forEach((btn) => {
      btn.setAttribute('aria-pressed', String(playing));
      btn.setAttribute('aria-label', playing ? t('player.pause') : t('player.play'));
    });
    if ('mediaSession' in navigator) {
      try {
        navigator.mediaSession.playbackState = playing ? 'playing' : 'paused';
      } catch { /* unsupported */ }
    }
  };

  // Sync track metadata across PlayerBar + NowPlaying + MediaSession (with classy cross-fade)
  let lastTrackId = null;
  let switchTimer = null;

  let bgTimer = null;
  let mediaSessionTimer = null;

  const getEmptyCoverMarkup = (track) => {
    const style = store.get('settings').emptyCoverStyle || 'aurora';
    if (style === 'vinyl') {
      return `<div class="np-empty-emblem" aria-hidden="true"><div class="np-empty-disc"><div class="np-empty-hub"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/></svg></div></div></div>`;
    }
    if (style === 'wave') {
      return `<div class="np-empty-emblem" aria-hidden="true"><div class="np-empty-wave"><span></span><span></span><span></span><span></span><span></span><span></span><span></span><span></span></div></div>`;
    }
    if (style === 'od' || style === 'monogram') {
      const fmt = (track?.format || 'AUDIO').toUpperCase();
      return `<div class="np-empty-emblem" aria-hidden="true"><div class="np-empty-od">
        <svg viewBox="0 0 180 180" fill="none" aria-hidden="true">
          <defs>
            <linearGradient id="od-g1" x1="20" y1="20" x2="160" y2="160" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stop-color="currentColor" stop-opacity="0.95"/>
              <stop offset="100%" stop-color="currentColor" stop-opacity="0.45"/>
            </linearGradient>
          </defs>
          <circle cx="90" cy="90" r="76" stroke="currentColor" stroke-opacity="0.08" stroke-width="1"/>
          <circle cx="90" cy="90" r="64" stroke="currentColor" stroke-opacity="0.12" stroke-width="1.2" stroke-dasharray="3 5"/>
          <circle cx="90" cy="90" r="52" stroke="currentColor" stroke-opacity="0.1" stroke-width="1"/>
          <circle cx="70" cy="90" r="26" stroke="url(#od-g1)" stroke-width="8.5"/>
          <circle cx="70" cy="90" r="5" fill="currentColor" fill-opacity="0.82"/>
          <path d="M98 64 L98 116 L111 116 C127 116 138 105 138 90 C138 75 127 64 111 64 Z" stroke="url(#od-g1)" stroke-width="8.5" stroke-linejoin="round" fill="none"/>
          <rect x="46" y="132" width="3" height="10" rx="1.5" fill="currentColor" fill-opacity="0.35"/>
          <rect x="53" y="128" width="3" height="18" rx="1.5" fill="currentColor" fill-opacity="0.55"/>
          <rect x="60" y="133" width="3" height="8" rx="1.5" fill="currentColor" fill-opacity="0.4"/>
          <rect x="117" y="133" width="3" height="8" rx="1.5" fill="currentColor" fill-opacity="0.4"/>
          <rect x="124" y="128" width="3" height="18" rx="1.5" fill="currentColor" fill-opacity="0.55"/>
          <rect x="131" y="132" width="3" height="10" rx="1.5" fill="currentColor" fill-opacity="0.35"/>
        </svg>
        <span class="np-empty-tag">${fmt}</span>
      </div></div>`;
    }
    // Default: 'aurora'
    return `<div class="np-empty-emblem" aria-hidden="true"><div class="np-empty-aurora"><div class="np-empty-aurora-ring"><div class="np-empty-aurora-core"></div></div></div></div>`;
  };

  const npFavBtn = document.getElementById('np-fav-btn');
  const applyTrackDom = (track, isFav) => {
    const safeCover = sanitizeImageUrl(track?.cover);
    const hasCover = Boolean(safeCover);
    if (pbTitle) pbTitle.textContent = track ? track.title : t('player.noTrack');
    if (pbArtist) pbArtist.textContent = track ? track.artist : t('app.tagline');
    if (pbCover) {
      pbCover.className = `art ph-${Number(track?.ph) || 1}${hasCover ? '' : ' is-empty'}`;
      pbCover.innerHTML = hasCover ? `<img src="${escapeHtml(safeCover)}" alt="" decoding="async">` : '';
    }
    if (pbFav) {
      pbFav.setAttribute('aria-pressed', String(isFav));
      pbFav.classList.toggle('on', isFav);
    }
    if (npFavBtn) {
      npFavBtn.setAttribute('aria-pressed', String(isFav));
      npFavBtn.classList.toggle('on', isFav);
    }

    const npTitle = document.getElementById('np-title');
    const npSub = document.getElementById('np-sub');
    const npCover = document.getElementById('np-cover');
    const npBg = document.getElementById('np-bg');
    const npFile = document.getElementById('np-file');
    if (npTitle) npTitle.textContent = track ? track.title : t('player.noTrack');
    if (npSub) {
      if (track) {
        const splitEnabled = store.get('settings')?.splitArtists !== false;
        const parts = splitArtistsList(track.artist || 'Unknown', splitEnabled);
        const artistHtml = parts
          .map((name) => `<span class="artist-link np-artist-link" data-np-artist="${escapeHtml(name)}">${escapeHtml(name)}</span>`)
          .join(', ');
        const albLink = track.album
          ? ` · <span class="artist-link np-artist-link np-album-link" data-np-album="${escapeHtml(albumKeyOf(track))}">${escapeHtml(track.album)}</span>`
          : '';
        npSub.innerHTML = `${artistHtml}${albLink}`;
      } else {
        npSub.textContent = '';
      }
    }
    if (npCover) {
      npCover.className = `art ph-${Number(track?.ph) || 1} np-cover${hasCover ? '' : ' is-empty'}`;
      npCover.innerHTML = hasCover ? `<img src="${escapeHtml(safeCover)}" alt="" decoding="sync">` : getEmptyCoverMarkup(track);
    }
    if (npFile) {
      npFile.textContent = track
        ? `${track.format || 'AUDIO'}${track.sampleRate ? ` · ${Math.round(track.sampleRate / 1000)}kHz` : ''}`
        : '';
    }

    // Coalesce heavy full-screen blurred background swaps during rapid skipping
    if (bgTimer) clearTimeout(bgTimer);
    bgTimer = setTimeout(() => {
      bgTimer = null;
      if (npBg) {
        npBg.className = `np-bg ph-${Number(track?.ph) || 1}`;
        npBg.style.backgroundImage = safeCover ? `url("${safeCover.replace(/["\\]/g, '')}")` : '';
      }
    }, 90);

    // Coalesce OS MediaSession IPC calls (required for Windows taskbar thumbnail controls)
    if (mediaSessionTimer) clearTimeout(mediaSessionTimer);
    if ('mediaSession' in navigator && track) {
      mediaSessionTimer = setTimeout(() => {
        mediaSessionTimer = null;
        try {
          navigator.mediaSession.metadata = new MediaMetadata({
            title: track.title || '',
            artist: track.artist || '',
            album: track.album || '',
            artwork: safeCover ? [{ src: safeCover, sizes: '512x512' }] : []
          });
          navigator.mediaSession.playbackState = store.get('isPlaying') ? 'playing' : 'paused';
        } catch { /* unsupported */ }
      }, 120);
    }
    const announcer = document.getElementById('aria-announcer');
    if (announcer && track) {
      announcer.textContent = `${track.title || ''} — ${track.artist || ''}`;
    }
  };

  let pendingDir = 1;
  let activeCoverAnim = null;
  let activeMetaAnim = null;
  let activeStageAnim = null;
  let activeGhost = null;
  let activeGhostAnim = null;
  let animGen = 0;
  bus.on('track:switch-dir', ({ dir }) => {
    pendingDir = dir < 0 ? -1 : 1;
  });

  const killGhost = () => {
    if (activeGhostAnim) {
      activeGhostAnim.onfinish = null;
      activeGhostAnim.oncancel = null;
      activeGhostAnim.cancel();
      activeGhostAnim = null;
    }
    if (activeGhost) {
      activeGhost.remove();
      activeGhost = null;
    }
  };

  let lastSwitchAt = 0;

  const updateTrackMeta = () => {
    const track = store.getCurrentTrack();
    const isFav = track ? store.get('favorites').has(track.id) : false;
    const npEl = document.querySelector('.np');
    const now = performance.now();
    const isRapidBurst = now - lastSwitchAt < 110;
    lastSwitchAt = now;
    const isSwitchingTrack = Boolean(
      track && lastTrackId && track.id !== lastTrackId &&
      npEl && npEl.classList.contains('open') &&
      document.documentElement.dataset.motion !== 'reduced'
    );
    lastTrackId = track?.id || null;

    if (!isSwitchingTrack) {
      killGhost();
      if (npEl) delete npEl.dataset.animating;
      applyTrackDom(track, isFav);
      return;
    }

    const gen = ++animGen;
    const dir = pendingDir; // 1 = next (glide left), -1 = prev (glide right)
    pendingDir = 1;

    const coverEl = document.getElementById('np-cover');
    const coverWrap = coverEl?.parentElement;
    const metaEl = npEl.querySelector('.np-meta-text') || npEl.querySelector('.np-meta');
    const stageEl = npEl.querySelector('.np-stage');
    const lyricsHidden = npEl.classList.contains('lyrics-hidden');

    // 1. Replace any prior ghost so at most 1 outgoing layer exists (skip ghost on rapid-fire bursts)
    killGhost();
    if (!isRapidBurst && coverEl && coverWrap) {
      const ghost = document.createElement('div');
      ghost.className = `${coverEl.className.replace(/\bnp-cover\b/g, '').trim()} np-cover-ghost`;
      ghost.innerHTML = coverEl.innerHTML;
      ghost.setAttribute('aria-hidden', 'true');
      coverWrap.appendChild(ghost);
      activeGhost = ghost;
    }

    // 2. Cancel prior in-flight animations cleanly (zero race conditions)
    if (activeCoverAnim) { activeCoverAnim.onfinish = null; activeCoverAnim.oncancel = null; activeCoverAnim.cancel(); activeCoverAnim = null; }
    if (activeMetaAnim) { activeMetaAnim.cancel(); activeMetaAnim = null; }
    if (activeStageAnim) { activeStageAnim.cancel(); activeStageAnim = null; }

    // 3. Instant DOM swap — zero waiting, zero blank frame on rapid clicks
    applyTrackDom(track, isFav);

    const enterEase = 'cubic-bezier(0.22, 1, 0.36, 1)';
    const exitEase = 'cubic-bezier(0.25, 0.46, 0.45, 0.94)';

    // 4. Outgoing ghost slides horizontally and dissolves (never moves vertically)
    if (activeGhost) {
      const g = activeGhost;
      const endX = dir > 0 ? -28 : 28;
      const gAnim = g.animate(
        [
          { transform: 'translate3d(0, 0, 0) scale(1)', opacity: 1 },
          { transform: `translate3d(${endX}px, 0, 0) scale(0.96)`, opacity: 0 }
        ],
        { duration: 200, easing: exitEase, fill: 'forwards' }
      );
      activeGhostAnim = gAnim;
      const done = () => {
        if (activeGhost === g) {
          activeGhost = null;
          activeGhostAnim = null;
        }
        g.remove();
      };
      gAnim.onfinish = done;
      gAnim.oncancel = done;
    }

    // 5. Incoming cover glides horizontally into dead center (iOS butter curve)
    if (coverEl) {
      npEl.dataset.animating = '1';
      coverEl.style.transform = '';
      coverEl.style.opacity = '';
      const inX = isRapidBurst ? (dir > 0 ? 18 : -18) : (dir > 0 ? 30 : -30);
      const startOpacity = isRapidBurst ? 0.72 : 0.42;
      const cAnim = coverEl.animate(
        [
          { transform: `translate3d(${inX}px, 0, 0) scale(0.965)`, opacity: startOpacity },
          { transform: 'translate3d(0, 0, 0) scale(1)', opacity: 1 }
        ],
        { duration: isRapidBurst ? 180 : 250, easing: enterEase }
      );
      activeCoverAnim = cAnim;
      const clearAnim = () => {
        if (gen === animGen) {
          activeCoverAnim = null;
          delete npEl.dataset.animating;
        }
      };
      cAnim.onfinish = clearAnim;
      cAnim.oncancel = clearAnim;
    }

    // 6. Subtle horizontal micro-glide for title & artist (works identically w/ lyrics open or closed)
    if (metaEl) {
      const mX = dir > 0 ? 18 : -18;
      activeMetaAnim = metaEl.animate(
        [
          { transform: `translate3d(${mX}px, 0, 0)`, opacity: 0.45 },
          { transform: 'translate3d(0, 0, 0)', opacity: 1 }
        ],
        { duration: 240, easing: enterEase }
      );
    }

    // 7. Gentle opacity fade on lyrics stage only when visible
    if (stageEl && !lyricsHidden) {
      activeStageAnim = stageEl.animate(
        [
          { opacity: 0.48 },
          { opacity: 1 }
        ],
        { duration: 220, easing: enterEase }
      );
    }
  };

  // Cached DOM references & last formatted timestamps to avoid layout/text churn per frame
  const npCur = document.getElementById('np-cur-time');
  const npDur = document.getElementById('np-dur-time');
  const npFill = document.getElementById('np-seek-fill');
  const npThumb = document.getElementById('np-seek-thumb');
  let lastCurStr = '';
  let lastDurStr = '';
  let lastPosSyncAt = 0;

  const pbMobFill = document.getElementById('pb-mobile-progress-fill');
  const updateProgress = (currentTime, duration) => {
    const useFa = store.get('settings').lang === 'fa' && store.get('settings').persianDigits;
    const ratio = duration > 0 ? Math.max(0, Math.min(1, currentTime / duration)) : 0;
    const pct = ratio * 100;

    // GPU-composited progress bars (zero layout reflow)
    if (pbFill) pbFill.style.transform = `scaleX(${ratio})`;
    if (pbMobFill) pbMobFill.style.transform = `scaleX(${ratio})`;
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

    // Throttled OS MediaSession position state sync (helps Windows SMTC & taskbar preview)
    const now = performance.now();
    if ('mediaSession' in navigator && typeof navigator.mediaSession.setPositionState === 'function' && duration > 0 && now - lastPosSyncAt > 1000) {
      lastPosSyncAt = now;
      try {
        navigator.mediaSession.setPositionState({
          duration: Math.max(0, duration),
          playbackRate: audioEngine.getPlaybackRate() || 1,
          position: Math.max(0, Math.min(duration, currentTime))
        });
      } catch { /* unsupported */ }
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
  if (npFavBtn) {
    npFavBtn.addEventListener('click', () => {
      const id = store.get('currentTrackId');
      if (id) handlers.toggleFavorite(id);
    });
  }

  const applyVolume = (rawVal) => {
    const clamped = Math.max(0, Math.min(100, Math.round(rawVal)));
    const v = clamped / 100;
    store.set('volume', v);
    store.set('muted', false);
    audioEngine.setVolume(v);
    audioEngine.setMuted(false);
    volRanges.forEach((r) => { r.value = String(clamped); });
    document.querySelectorAll('.js-mute').forEach((b) => b.classList.remove('on'));
  };

  volRanges.forEach((range) => {
    range.value = String(Math.round(store.get('volume') * 100));
    range.addEventListener('input', (e) => {
      applyVolume(Number(e.target.value));
    });
    const host = range.closest('.vol, .np-vol-pill') || range;
    host.addEventListener('wheel', (e) => {
      e.preventDefault();
      const delta = e.deltaY < 0 ? 5 : -5;
      const cur = Math.round((store.get('volume') || 0) * 100);
      applyVolume(cur + delta);
    }, { passive: false });
  });

  document.querySelectorAll('.js-mute').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = !store.get('muted');
      store.set('muted', next);
      audioEngine.setMuted(next);
      document.querySelectorAll('.js-mute').forEach((b) => b.classList.toggle('on', next));
    });
  });

  // MediaSession hardware key & Windows taskbar thumbnail controls support
  if ('mediaSession' in navigator) {
    const safeHandler = (action, fn) => {
      try { navigator.mediaSession.setActionHandler(action, fn); } catch { /* unsupported */ }
    };
    safeHandler('play', () => {
      if (!store.get('isPlaying')) handlers.togglePlay();
    });
    safeHandler('pause', () => {
      if (store.get('isPlaying')) handlers.togglePlay();
    });
    safeHandler('previoustrack', () => handlers.prevTrack());
    safeHandler('nexttrack', () => handlers.nextTrack());
    safeHandler('seekbackward', (details) => {
      const step = details?.seekOffset || 10;
      const dur = store.get('duration') || 0;
      if (dur > 0) audioEngine.seek(Math.max(0, (store.get('currentTime') || 0) - step));
    });
    safeHandler('seekforward', (details) => {
      const step = details?.seekOffset || 10;
      const dur = store.get('duration') || 0;
      if (dur > 0) audioEngine.seek(Math.min(dur, (store.get('currentTime') || 0) + step));
    });
    safeHandler('seekto', (details) => {
      if (typeof details?.seekTime === 'number' && Number.isFinite(details.seekTime)) {
        const dur = store.get('duration') || 0;
        audioEngine.seek(Math.max(0, dur > 0 ? Math.min(dur, details.seekTime) : details.seekTime));
      }
    });
  }

  // Lightweight RTL-aware hybrid marquee (hover-only for lists/player bar, periodic for Now Playing)
  const syncMarqueeEl = (el, isPeriodic = false) => {
    if (!el) return;
    const prevInner = el.querySelector('.mq-inner');
    el.classList.remove('is-overflowing');
    el.style.removeProperty('--mq-dist');
    el.style.removeProperty('--mq-dur');
    if (prevInner) {
      while (prevInner.firstChild) el.insertBefore(prevInner.firstChild, prevInner);
      prevInner.remove();
    }
    if (!el.textContent?.trim()) return;
    const overflow = el.scrollWidth - el.clientWidth;
    if (overflow <= 2) return;
    const isRtl = document.documentElement.dir === 'rtl';
    const dist = Math.round(overflow + 14);
    const span = document.createElement('span');
    span.className = 'mq-inner';
    while (el.firstChild) span.appendChild(el.firstChild);
    el.appendChild(span);
    el.style.setProperty('--mq-dist', `${isRtl ? dist : -dist}px`);
    el.style.setProperty('--mq-dur', `${Math.max(isPeriodic ? 7.5 : 3.8, Math.min(isPeriodic ? 15 : 10, dist / (isPeriodic ? 22 : 34))).toFixed(2)}s`);
    el.classList.add('is-overflowing');
  };

  const syncAllActiveMarquees = () => {
    requestAnimationFrame(() => {
      syncMarqueeEl(pbTitle, false);
      syncMarqueeEl(pbArtist, false);
      syncMarqueeEl(document.getElementById('np-title'), true);
      syncMarqueeEl(document.getElementById('np-sub'), true);
    });
  };

  // Delegated zero-overhead measurement on hover (rows, player bar)
  document.addEventListener('pointerenter', (e) => {
    const row = e.target.closest?.('.t-row');
    if (row) {
      row.querySelectorAll('.t-title, .t-album').forEach((el) => syncMarqueeEl(el, false));
      return;
    }
    const trigger = e.target.closest?.('.pb-now-trigger');
    if (trigger) {
      syncMarqueeEl(pbTitle, false);
      syncMarqueeEl(pbArtist, false);
    }
  }, true);

  window.addEventListener('resize', () => {
    syncAllActiveMarquees();
  }, { passive: true });

  // Event subscriptions
  bus.on('state:isPlaying', updatePlayBtns);
  bus.on('state:currentTrackId', () => { updateTrackMeta(); syncAllActiveMarquees(); });
  bus.on('nowplaying:open', () => {
    setTimeout(() => {
      syncMarqueeEl(document.getElementById('np-title'), true);
      syncMarqueeEl(document.getElementById('np-sub'), true);
    }, 80);
  });
  bus.on('state:favorites', updateTrackMeta);
  bus.on('settings:changed', () => {
    const tr = store.getCurrentTrack();
    if (tr && !tr.cover) applyTrackDom(tr, store.get('favorites').has(tr.id));
  });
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
    syncAllActiveMarquees();
  });

  updateTrackMeta();
  syncAllActiveMarquees();
}
