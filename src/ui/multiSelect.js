import { store } from '../core/store.js';
import { bus } from '../core/eventBus.js';
import { db } from '../storage/db.js';
import { showToast } from './toast.js';
import { t } from '../i18n/index.js';
import { icon } from './icons.js';
import { showPromptModal, showConfirmModal } from './a11y.js';

/**
 * ODINE — Universal Multi-Select Mode Controller
 * Works across all track lists AND the Queue (desktop right-click + mobile long-press).
 * Fully localized via i18n and styled with ODINE theme tokens.
 */
class MultiSelectController {
  constructor() {
    this.active = false;
    this.selected = new Set();
    /** @type {'library'|'queue'|'playlist'} */
    this.scope = 'library';
    this.playlistId = null;
    this.bar = null;
    this.plPopover = null;
  }

  init() {
    if (this.bar) return;
    const bar = document.createElement('div');
    bar.id = 'multi-select-bar';
    bar.className = 'multi-select-bar';
    bar.setAttribute('aria-hidden', 'true');
    bar.innerHTML = `
      <div class="msb-left">
        <button class="icon-btn msb-close" type="button" data-msb="close" aria-label="${t('select.exit')}">
          ${icon('i-x', 'i-18')}
        </button>
        <span class="msb-count" id="msb-count"></span>
      </div>
      <div class="msb-actions">
        <button class="btn msb-btn" type="button" data-msb="queue" title="${t('select.queue')}">
          ${icon('i-queue', 'i-16')}
          <span class="msb-lbl" id="msb-queue-lbl"></span>
        </button>
        <button class="btn msb-btn" type="button" data-msb="fav" title="${t('select.favorite')}">
          ${icon('i-heart', 'i-16')}
          <span class="msb-lbl" id="msb-fav-lbl"></span>
        </button>
        <button class="btn msb-btn msb-pl-btn" type="button" data-msb="playlist" aria-expanded="false" title="${t('select.playlist')}">
          ${icon('i-plus', 'i-16')}
          <span class="msb-lbl" id="msb-pl-lbl"></span>
        </button>
        <button class="btn msb-btn danger" type="button" data-msb="delete" title="${t('select.delete')}">
          ${icon('i-trash', 'i-16')}
          <span class="msb-lbl" id="msb-del-lbl"></span>
        </button>
      </div>
    `;
    document.body.appendChild(bar);
    this.bar = bar;

    const pop = document.createElement('div');
    pop.id = 'msb-pl-popover';
    pop.className = 'ctx-menu msb-pl-popover';
    pop.setAttribute('aria-hidden', 'true');
    document.body.appendChild(pop);
    this.plPopover = pop;

    this._syncUI();
    bus.on('i18n:changed', () => this._syncUI());
    window.addEventListener('resize', () => this._closePlaylistPicker());

    bar.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-msb]');
      if (!btn) return;
      const act = btn.dataset.msb;
      if (act === 'close') this.exit();
      else if (act === 'queue') this._bulkAddToQueue();
      else if (act === 'fav') this._bulkFavorite();
      else if (act === 'playlist') this._togglePlaylistPicker();
      else if (act === 'delete') this._bulkRemove();
    });

    pop.addEventListener('click', async (e) => {
      const item = e.target.closest('[data-msb-pl]');
      if (!item) return;
      const plId = item.dataset.msbPl;
      this._closePlaylistPicker();
      if (plId === '__new__') {
        const name = await showPromptModal({
          title: t('select.newPlaylistTitle'),
          placeholder: t('select.newPlaylistPlaceholder'),
          okText: t('select.createAndAdd'),
          cancelText: t('select.cancel')
        });
        if (!name?.trim()) return;
        const ids = Array.from(this.selected);
        const newPl = {
          id: `pl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          name: name.trim(),
          trackIds: ids,
          ph: (Math.floor(Math.random() * 6) + 1),
          createdAt: Date.now()
        };
        await db.savePlaylist(newPl);
        store.set('playlists', [...(store.get('playlists') || []), newPl]);
        showToast(t('select.addedToPl', { count: ids.length, name: newPl.name }));
        this.exit();
        return;
      }
      const pls = store.get('playlists') || [];
      const target = pls.find((p) => p.id === plId);
      if (!target) return;
      const existing = new Set(target.trackIds || []);
      const added = [];
      for (const id of this.selected) {
        if (!existing.has(id)) {
          existing.add(id);
          added.push(id);
        }
      }
      if (!added.length) {
        showToast(t('select.allAlreadyInPl'));
        return;
      }
      const updated = { ...target, trackIds: [...(target.trackIds || []), ...added] };
      await db.savePlaylist(updated);
      store.set('playlists', pls.map((p) => (p.id === plId ? updated : p)));
      showToast(t('select.addedToPl', { count: added.length, name: target.name }));
      this.exit();
    });

    document.addEventListener('pointerdown', (e) => {
      if (
        this.plPopover?.classList.contains('open') &&
        !this.plPopover.contains(e.target) &&
        !e.target.closest('[data-msb="playlist"]')
      ) {
        this._closePlaylistPicker();
      }
    });

    // Global mobile long-press detector on any [data-track-id] row
    let lpTimer = null;
    let lpStartX = 0;
    let lpStartY = 0;
    let suppressClickUntil = 0;

    document.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) return;
      const row = e.target.closest('[data-track-id]');
      if (!row || e.target.closest('.q-grip, [data-fav-id], [data-edit-lyrics], .btn, button')) return;
      const t0 = e.touches[0];
      lpStartX = t0.clientX;
      lpStartY = t0.clientY;
      clearTimeout(lpTimer);
      lpTimer = setTimeout(() => {
        lpTimer = null;
        if (navigator.vibrate) try { navigator.vibrate(14); } catch {}
        const scope = this._detectScope(row);
        const plId = scope === 'playlist' ? (store.get('route')?.params?.id || null) : null;
        this.enter(row.dataset.trackId, scope, plId);
        suppressClickUntil = Date.now() + 500;
      }, 460);
    }, { passive: true });

    document.addEventListener('touchmove', (e) => {
      if (!lpTimer || !e.touches.length) return;
      const t0 = e.touches[0];
      if (Math.hypot(t0.clientX - lpStartX, t0.clientY - lpStartY) > 10) {
        clearTimeout(lpTimer);
        lpTimer = null;
      }
    }, { passive: true });

    const cancelLp = () => {
      if (lpTimer) {
        clearTimeout(lpTimer);
        lpTimer = null;
      }
    };
    document.addEventListener('touchend', cancelLp, { passive: true });
    document.addEventListener('touchcancel', cancelLp, { passive: true });

    // Capture-phase click interceptor when multi-select mode is active
    document.addEventListener('click', (e) => {
      if (Date.now() < suppressClickUntil) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (!this.active) return;
      if (this.bar?.contains(e.target) || this.plPopover?.contains(e.target)) return;
      const row = e.target.closest('[data-track-id]');
      if (row) {
        e.preventDefault();
        e.stopPropagation();
        this.toggle(row.dataset.trackId);
      }
    }, true);
  }

  _detectScope(row) {
    if (row.closest('#queue-list, #np-queue-list')) return 'queue';
    const route = store.get('route');
    if (route?.name === 'playlist' && route.params?.id) return 'playlist';
    return 'library';
  }

  enter(initialTrackId, scope = 'library', playlistId = null) {
    this.init();
    this.active = true;
    this.scope = scope;
    this.playlistId = playlistId;
    this.selected.clear();
    if (initialTrackId) this.selected.add(initialTrackId);
    document.body.classList.add('is-multi-select');
    this._syncUI();
  }

  exit() {
    this.active = false;
    this.selected.clear();
    this._closePlaylistPicker();
    document.body.classList.remove('is-multi-select');
    this.bar?.classList.remove('open');
    this.bar?.setAttribute('aria-hidden', 'true');
    document.querySelectorAll('.is-selected').forEach((el) => el.classList.remove('is-selected'));
  }

  toggle(trackId) {
    if (!trackId) return;
    if (this.selected.has(trackId)) this.selected.delete(trackId);
    else this.selected.add(trackId);
    if (this.selected.size === 0) {
      this.exit();
      return;
    }
    this._syncUI();
  }

  _syncUI() {
    if (!this.bar) return;
    this.bar.classList.toggle('open', this.active);
    this.bar.setAttribute('aria-hidden', String(!this.active));

    const closeBtn = this.bar.querySelector('.msb-close');
    if (closeBtn) closeBtn.setAttribute('aria-label', t('select.exit'));
    const countEl = this.bar.querySelector('#msb-count');
    if (countEl) countEl.textContent = t('select.count', { count: this.selected.size });

    const queueBtn = this.bar.querySelector('[data-msb="queue"]');
    if (queueBtn) {
      queueBtn.hidden = this.scope === 'queue';
      queueBtn.title = t('select.queue');
    }
    const queueLbl = this.bar.querySelector('#msb-queue-lbl');
    if (queueLbl) queueLbl.textContent = t('select.queue');

    const favBtn = this.bar.querySelector('[data-msb="fav"]');
    if (favBtn) favBtn.title = t('select.favorite');
    const favLbl = this.bar.querySelector('#msb-fav-lbl');
    if (favLbl) favLbl.textContent = t('select.favorite');

    const plBtn = this.bar.querySelector('[data-msb="playlist"]');
    if (plBtn) plBtn.title = t('select.playlist');
    const plLbl = this.bar.querySelector('#msb-pl-lbl');
    if (plLbl) plLbl.textContent = t('select.playlist');

    const delBtn = this.bar.querySelector('[data-msb="delete"]');
    const delText = this.scope === 'queue'
      ? t('select.removeQueue')
      : (this.scope === 'playlist' ? t('select.removePlaylist') : t('select.delete'));
    if (delBtn) delBtn.title = delText;
    const delLbl = this.bar.querySelector('#msb-del-lbl');
    if (delLbl) delLbl.textContent = delText;

    document.querySelectorAll('[data-track-id]').forEach((el) => {
      el.classList.toggle('is-selected', this.selected.has(el.dataset.trackId));
    });
  }

  refreshDomSelection() {
    if (!this.active) return;
    document.querySelectorAll('[data-track-id]').forEach((el) => {
      el.classList.toggle('is-selected', this.selected.has(el.dataset.trackId));
    });
  }

  _bulkAddToQueue() {
    const queue = store.get('queue') || [];
    const existing = new Set(queue);
    const added = [];
    for (const id of this.selected) {
      if (!existing.has(id)) {
        existing.add(id);
        added.push(id);
      }
    }
    if (!added.length) {
      showToast(t('select.allAlreadyInQueue'));
      return;
    }
    store.set('queue', [...queue, ...added]);
    showToast(t('select.addedToQueue', { count: added.length }));
    this.exit();
  }

  async _bulkFavorite() {
    const favs = new Set(store.get('favorites') || []);
    let added = 0;
    for (const id of this.selected) {
      if (!favs.has(id)) {
        favs.add(id);
        added++;
      }
    }
    await db.setMeta('favorites', Array.from(favs));
    store.set('favorites', favs);
    showToast(added > 0 ? t('select.addedToFav', { count: added }) : t('select.allAlreadyFav'));
    this.exit();
  }

  _togglePlaylistPicker() {
    if (!this.plPopover || !this.bar) return;
    if (this.plPopover.classList.contains('open')) {
      this._closePlaylistPicker();
      return;
    }
    const pls = store.get('playlists') || [];
    const safeEsc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
    const html = [
      `<button class="ctx-item" type="button" data-msb-pl="__new__">${icon('i-plus', 'i-16')}<span>${safeEsc(t('select.newPlaylist'))}</span></button>`,
      ...(pls.length ? ['<div class="ctx-sep"></div>'] : []),
      ...pls.map((pl) => `<button class="ctx-item" type="button" data-msb-pl="${safeEsc(pl.id)}">${icon('i-queue', 'i-16')}<span>${safeEsc(pl.name)}</span></button>`)
    ].join('');
    this.plPopover.innerHTML = html;

    // Open full-width aligned directly under the multi-select bar
    const barRect = this.bar.getBoundingClientRect();
    const pad = 12;
    const popW = Math.min(barRect.width, window.innerWidth - pad * 2);
    const left = Math.max(pad, Math.min(window.innerWidth - popW - pad, barRect.left));

    this.plPopover.style.width = `${Math.round(popW)}px`;
    this.plPopover.style.left = `${Math.round(left)}px`;
    this.plPopover.style.top = `${Math.round(barRect.bottom + 8)}px`;

    const measuredH = Math.min(this.plPopover.scrollHeight || 160, Math.max(120, window.innerHeight - pad * 2 - 70));
    if (barRect.bottom + 8 + measuredH > window.innerHeight - pad) {
      this.plPopover.style.top = `${Math.max(pad, Math.round(barRect.top - measuredH - 8))}px`;
    }

    const plBtn = this.bar.querySelector('[data-msb="playlist"]');
    if (plBtn) {
      plBtn.classList.add('is-open');
      plBtn.setAttribute('aria-expanded', 'true');
    }
    this.plPopover.setAttribute('aria-hidden', 'false');
    requestAnimationFrame(() => this.plPopover.classList.add('open'));
  }

  _closePlaylistPicker() {
    if (!this.plPopover) return;
    this.plPopover.classList.remove('open');
    this.plPopover.setAttribute('aria-hidden', 'true');
    const plBtn = this.bar?.querySelector('[data-msb="playlist"]');
    if (plBtn) {
      plBtn.classList.remove('is-open');
      plBtn.setAttribute('aria-expanded', 'false');
    }
  }

  async _bulkRemove() {
    const ids = Array.from(this.selected);
    if (!ids.length) return;
    const idSet = new Set(ids);

    if (this.scope === 'queue') {
      store.set('queue', (store.get('queue') || []).filter((id) => !idSet.has(id)));
      showToast(t('select.removedQueue', { count: ids.length }));
      this.exit();
      return;
    }

    if (this.scope === 'playlist' && this.playlistId) {
      const pls = store.get('playlists') || [];
      const target = pls.find((p) => p.id === this.playlistId);
      if (target) {
        const updated = { ...target, trackIds: (target.trackIds || []).filter((id) => !idSet.has(id)) };
        await db.savePlaylist(updated);
        store.set('playlists', pls.map((p) => (p.id === this.playlistId ? updated : p)));
        showToast(t('select.removedPlaylist', { count: ids.length }));
      }
      this.exit();
      return;
    }

    const ok = await showConfirmModal({
      title: t('select.confirmDeleteTitle'),
      message: t('select.confirmDeleteMsg', { count: ids.length }),
      okText: t('select.delete'),
      cancelText: t('select.cancel'),
      danger: true
    });
    if (!ok) return;

    for (const id of ids) await db.deleteTrack(id);
    store.set('tracks', (store.get('tracks') || []).filter((tr) => !idSet.has(tr.id)));
    store.set('queue', (store.get('queue') || []).filter((id) => !idSet.has(id)));
    showToast(t('select.removedLib', { count: ids.length }));
    this.exit();
  }
}

export const multiSelect = new MultiSelectController();
