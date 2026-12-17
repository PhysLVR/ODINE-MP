import { store } from '../core/store.js';
import { t } from '../i18n/index.js';
import { escapeHtml, formatLrcTimestamp } from '../core/utils.js';
import { parseLyrics, serializeToLrc } from '../lyrics/parser.js';
import { db } from '../storage/db.js';
import { embedLyricsInMp3 } from '../audio/tagWriter.js';
import { fetchBestLyricsFromLrclib } from '../lyrics/lrclib.js';
import { showToast } from './toast.js';

/**
 * ODINE — Built-in Synced Lyrics Studio
 * Paste plain text or LRC, tap Space/Enter while listening to stamp exact timestamps,
 * save to IndexedDB library, export as .lrc, or embed USLT+SYLT directly into MP3!
 */
export function initLyricsStudio(handlers) {
  const modal = document.getElementById('lyrics-studio-modal');
  const textarea = document.getElementById('studio-textarea');
  const preview = document.getElementById('studio-preview');
  const trackLabel = document.getElementById('studio-track-label');
  const lrclibBtn = document.getElementById('studio-btn-lrclib');
  const tapBtn = document.getElementById('studio-btn-tap');
  const stampBtn = document.getElementById('studio-btn-stamp');
  const undoBtn = document.getElementById('studio-btn-undo');
  const saveBtn = document.getElementById('studio-btn-save');
  const exportBtn = document.getElementById('studio-btn-export');
  const embedBtn = document.getElementById('studio-btn-embed');

  let targetTrackId = null;
  let tapMode = false;
  let studioLines = []; // { time: number|null, text: string }
  let tapCursor = 0;

  const parseEditorToLines = () => {
    const raw = (textarea.value || '').replace(/\r\n?/g, '\n');
    const rows = raw.split('\n').map((s) => s.trim()).filter(Boolean);
    const parsed = [];
    for (const row of rows) {
      const m = row.match(/^\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\](.*)$/);
      if (m) {
        const mins = Number(m[1]) || 0;
        const secs = Number(m[2]) || 0;
        const frac = (m[3] || '0').padEnd(3, '0').slice(0, 3);
        parsed.push({
          time: mins * 60 + secs + Number(frac) / 1000,
          text: m[4].trim()
        });
      } else {
        parsed.push({ time: null, text: row });
      }
    }
    return parsed;
  };

  const renderPreview = () => {
    if (!preview) return;
    if (!studioLines.length) {
      preview.innerHTML = `<div class="lyric-empty" style="padding:24px"><p>${escapeHtml(t('studio.placeholder'))}</p></div>`;
      return;
    }
    preview.innerHTML = studioLines.map((line, i) => `
      <div class="studio-line ${tapMode && i === tapCursor ? 'current' : ''}">
        <span class="studio-time">${line.time !== null ? formatLrcTimestamp(line.time) : '--:--.--'}</span>
        <span class="ell" style="flex:1">${escapeHtml(line.text)}</span>
      </div>
    `).join('');

    const cur = preview.querySelector('.studio-line.current');
    if (cur) cur.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  };

  const syncTextareaFromLines = () => {
    textarea.value = studioLines.map((l) =>
      l.time !== null ? `${formatLrcTimestamp(l.time)}${l.text}` : l.text
    ).join('\n');
  };

  const stampCurrentLine = () => {
    if (!studioLines.length || tapCursor >= studioLines.length) return;
    studioLines[tapCursor].time = Math.max(0, store.get('currentTime') || 0);
    tapCursor = Math.min(studioLines.length, tapCursor + 1);
    syncTextareaFromLines();
    renderPreview();
    if (tapCursor >= studioLines.length) {
      setTapMode(false);
    }
  };

  const setTapMode = (on) => {
    tapMode = on;
    if (tapBtn) {
      tapBtn.textContent = on ? t('studio.stopTap') : t('studio.startTap');
      tapBtn.classList.toggle('btn-primary', on);
    }
    if (stampBtn) stampBtn.disabled = !on;
    if (undoBtn) undoBtn.disabled = !on;
    renderPreview();
  };

  const open = async (trackId = null) => {
    targetTrackId = trackId || store.get('currentTrackId');
    const track = store.get('tracks').find((tr) => tr.id === targetTrackId);
    if (!track) {
      showToast(t('studio.noTrack'));
      return;
    }

    if (trackLabel) trackLabel.textContent = `${track.title} — ${track.artist}`;
    const existing = await db.getLyrics(track.id);
    if (existing?.raw) {
      textarea.value = existing.raw;
    } else if (track.id === store.get('currentTrackId') && store.get('lyrics')) {
      textarea.value = serializeToLrc(store.get('lyrics').lines);
    } else {
      textarea.value = '';
    }
    studioLines = parseEditorToLines();
    tapCursor = 0;
    setTapMode(false);
    modal.classList.add('open');
  };

  const close = () => {
    setTapMode(false);
    modal.classList.remove('open');
  };

  textarea?.addEventListener('input', () => {
    studioLines = parseEditorToLines();
    renderPreview();
  });

  lrclibBtn?.addEventListener('click', async () => {
    if (!targetTrackId) return;
    const track = store.get('tracks').find((tr) => tr.id === targetTrackId);
    if (!track) return;
    if (!navigator.onLine) {
      showToast(t('toasts.lrclibOffline'));
      return;
    }
    lrclibBtn.disabled = true;
    const origText = lrclibBtn.textContent;
    lrclibBtn.textContent = t('panel.fetchingLrclib');
    try {
      const result = await fetchBestLyricsFromLrclib({
        title: track.title,
        artist: track.artist,
        album: track.album,
        duration: track.duration
      });
      if (!result) {
        showToast(t('toasts.lrclibNotFound'));
      } else {
        textarea.value = result.raw;
        studioLines = parseEditorToLines();
        renderPreview();
        showToast(t('toasts.lrclibFound', { format: result.format === 'synced' ? t('table.synced') : t('table.plain') }));
      }
    } finally {
      lrclibBtn.disabled = false;
      lrclibBtn.textContent = origText;
    }
  });

  tapBtn?.addEventListener('click', () => {
    studioLines = parseEditorToLines();
    if (!tapMode) {
      tapCursor = studioLines.findIndex((l) => l.time === null);
      if (tapCursor < 0) tapCursor = 0;
      setTapMode(true);
    } else {
      setTapMode(false);
    }
  });

  stampBtn?.addEventListener('click', stampCurrentLine);
  undoBtn?.addEventListener('click', () => {
    if (tapCursor > 0) {
      tapCursor--;
      studioLines[tapCursor].time = null;
      syncTextareaFromLines();
      renderPreview();
    }
  });

  saveBtn?.addEventListener('click', async () => {
    if (!targetTrackId) return;
    const raw = textarea.value.trim();
    const parsed = parseLyrics(raw, 'custom');
    await db.saveLyrics(targetTrackId, raw, 'custom', parsed?.format || 'plain');

    const tracks = store.get('tracks').map((tr) =>
      tr.id === targetTrackId ? { ...tr, lyricFormat: parsed?.format || null } : tr
    );
    store.set('tracks', tracks);
    const updated = tracks.find((tr) => tr.id === targetTrackId);
    if (updated) await db.saveTrack(updated);

    if (targetTrackId === store.get('currentTrackId')) {
      store.set('lyrics', parsed);
    }
    showToast(t('studio.savedOk'));
  });

  exportBtn?.addEventListener('click', () => {
    const track = store.get('tracks').find((tr) => tr.id === targetTrackId);
    const lrc = serializeToLrc(parseEditorToLines(), {
      title: track?.title,
      artist: track?.artist,
      album: track?.album
    });
    const blob = new Blob([lrc], { type: 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${(track?.title || 'lyrics').replace(/[\\/:*?"<>|]/g, '_')}.lrc`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    showToast(t('studio.exportedLrc'));
  });

  embedBtn?.addEventListener('click', async () => {
    if (!targetTrackId) return;
    const track = store.get('tracks').find((tr) => tr.id === targetTrackId);
    if (!track || (track.format || '').toUpperCase() !== 'MP3') {
      showToast(t('studio.embedNotMp3'));
      return;
    }
    const blob = await db.getBlob(targetTrackId);
    if (!blob) {
      showToast(t('studio.embedNotMp3'));
      return;
    }
    const lines = parseEditorToLines();
    const lrc = serializeToLrc(lines, {
      title: track.title,
      artist: track.artist,
      album: track.album
    });
    const langCode = store.get('settings').lang === 'fa' ? 'fas' : 'eng';
    const taggedBlob = await embedLyricsInMp3(blob, lrc, lines, langCode);

    const a = document.createElement('a');
    a.href = URL.createObjectURL(taggedBlob);
    a.download = `${(track.title || 'track').replace(/[\\/:*?"<>|]/g, '_')}_lyrics.mp3`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 3000);
    showToast(t('studio.embedSuccess'));
  });

  document.querySelectorAll('[data-action="open-lyrics-studio"]').forEach((btn) => {
    btn.addEventListener('click', () => open(store.get('currentTrackId')));
  });
  document.querySelectorAll('[data-action="close-studio"]').forEach((btn) => {
    btn.addEventListener('click', close);
  });
  modal?.addEventListener('click', (e) => {
    if (e.target === modal) close();
  });

  // Keyboard shortcut for live tap-sync inside studio
  document.addEventListener('keydown', (e) => {
    if (!modal.classList.contains('open') || !tapMode) return;
    if (document.activeElement === textarea) return;
    if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault();
      stampCurrentLine();
    }
  });

  return { open, close, isOpen: () => modal.classList.contains('open') };
}
