/**
 * ODINE — Batch Lyrics Modal Controller
 * Extracted from main.js: fetch / embed lyrics for many tracks at once,
 * with sidebar progress mirroring and stop/pause control.
 */

import { store } from '../core/store.js';
import { t } from '../i18n/index.js';
import { db } from '../storage/db.js';
import { parseLyrics } from '../lyrics/parser.js';
import { embedLyricsIntoTrackFile } from '../core/importer.js';

/**
 * @param {{ memoryBlobs: Map, fetchLyricsBySource: Function }} deps
 *        shared blob cache + the app's lyrics fetching orchestrator
 */
export function initBatchLyricsModal({ memoryBlobs, fetchLyricsBySource }) {
// Golden-Ratio Batch Lyrics Controller (runs in background when modal closes; only Stop cancels)
const batchModal = document.getElementById('batch-lyrics-modal');
const batchSourceField = document.getElementById('batch-source-field');
const batchSourceSel = document.getElementById('batch-source-sel');
const batchSkipInstEl = document.getElementById('batch-skip-inst');
const batchLowDataEl = document.getElementById('batch-low-data');
const batchWelcomeEl = document.getElementById('batch-welcome');
const batchEligibleBadge = document.getElementById('batch-eligible-badge');
const batchProgressArea = document.getElementById('batch-progress-area');
const batchStatusEl = document.getElementById('batch-status-text');
const batchPctEl = document.getElementById('batch-percent-text');
const batchFillEl = document.getElementById('batch-progress-fill');
const batchKpiOk = document.getElementById('batch-kpi-ok');
const batchKpiInst = document.getElementById('batch-kpi-inst');
const batchKpiSkip = document.getElementById('batch-kpi-skip');
const batchKpiFail = document.getElementById('batch-kpi-fail');
const batchLogEl = document.getElementById('batch-log');
const batchStartBtn = document.getElementById('batch-btn-start');
const batchPauseBtn = document.getElementById('batch-btn-pause');
const batchStopBtn = document.getElementById('batch-btn-stop');
const sbBatchBtn = document.getElementById('sb-batch-btn');
const sbBatchPct = document.getElementById('sb-batch-pct');

let batchMode = 'fetch';
let batchRunning = false;
let batchPaused = false;
let batchCancelled = false;

const syncSidebarBatch = (pct = 0, running = false) => {
  if (!sbBatchBtn) return;
  sbBatchBtn.classList.toggle('is-running', running);
  sbBatchBtn.style.setProperty('--batch-pct', `${pct}%`);
  if (sbBatchPct) sbBatchPct.textContent = `${pct}%`;
};

const isSwitchOn = (el, fallback = true) =>
  el ? el.getAttribute('aria-checked') === 'true' : fallback;
const setSwitchState = (el, on) => {
  if (el) el.setAttribute('aria-checked', String(Boolean(on)));
};

const getBatchEligible = (mode) => {
  const all = store.get('tracks').filter((tr) => !tr.isDemo);
  const skipInst = isSwitchOn(batchSkipInstEl, true);
  if (mode === 'embed') {
    return all.filter((tr) =>
      (tr.format || '').toUpperCase() === 'MP3' &&
      (tr.lyricFormat === 'synced' || tr.lyricFormat === 'enhanced') &&
      tr.lyricSource !== 'embedded-sylt' &&
      tr.lyricSource !== 'embedded-uslt'
    );
  }
  return all.filter((tr) => !tr.lyricFormat && (!skipInst || !tr.isInstrumental));
};

const refreshBatchEligible = () => {
  if (batchRunning) return;
  const list = getBatchEligible(batchMode);
  if (batchSourceField) batchSourceField.hidden = batchMode !== 'fetch';
  if (batchEligibleBadge) batchEligibleBadge.textContent = String(list.length);
  if (batchStatusEl) batchStatusEl.textContent = list.length ? t('batch.idle', { count: list.length }) : t('batch.empty');
  if (batchStartBtn) { batchStartBtn.hidden = false; batchStartBtn.disabled = !list.length; }
};

const resetBatchUI = () => {
  if (batchWelcomeEl) batchWelcomeEl.hidden = false;
  if (batchProgressArea) batchProgressArea.hidden = true;
  if (batchPctEl) batchPctEl.textContent = '0%';
  if (batchFillEl) batchFillEl.style.width = '0%';
  if (batchKpiOk) batchKpiOk.textContent = '0';
  if (batchKpiInst) batchKpiInst.textContent = '0';
  if (batchKpiSkip) batchKpiSkip.textContent = '0';
  if (batchKpiFail) batchKpiFail.textContent = '0';
  if (batchLogEl) batchLogEl.innerHTML = '';
  if (batchPauseBtn) { batchPauseBtn.hidden = true; batchPauseBtn.textContent = t('batch.pause'); }
  if (batchStopBtn) batchStopBtn.hidden = true;
  refreshBatchEligible();
};

const appendBatchLog = (msg, kind = '') => {
  if (!batchLogEl) return;
  const row = document.createElement('div');
  row.className = kind ? `batch-log-row ${kind}` : 'batch-log-row';
  row.textContent = msg;
  batchLogEl.appendChild(row);
  batchLogEl.scrollTop = batchLogEl.scrollHeight;
};

// Closing the modal MUST NOT stop the running job — only Stop cancels it
const closeBatchModal = () => {
  batchModal?.classList.remove('open');
};

document.querySelectorAll('[data-action="open-batch-lyrics"]').forEach((el) => {
  el.addEventListener('click', () => {
    if (!batchRunning) {
      setSwitchState(batchLowDataEl, store.get('settings')?.lowDataMode !== false);
      resetBatchUI();
    }
    batchModal?.classList.add('open');
  });
});
document.querySelectorAll('[data-action="close-batch-lyrics"]').forEach((el) => {
  el.addEventListener('click', closeBatchModal);
});
batchModal?.addEventListener('click', (e) => {
  if (e.target === batchModal) closeBatchModal();
});
batchSkipInstEl?.addEventListener('click', () => {
  setSwitchState(batchSkipInstEl, !isSwitchOn(batchSkipInstEl, true));
  refreshBatchEligible();
});
batchLowDataEl?.addEventListener('click', () => {
  setSwitchState(batchLowDataEl, !isSwitchOn(batchLowDataEl, true));
});
document.querySelectorAll('[data-batch-mode]').forEach((btn) => {
  btn.addEventListener('click', () => {
    if (batchRunning) return;
    batchMode = btn.dataset.batchMode === 'embed' ? 'embed' : 'fetch';
    const seg = btn.closest('.seg');
    if (seg) seg.style.setProperty('--seg-idx', batchMode === 'embed' ? '1' : '0');
    document.querySelectorAll('[data-batch-mode]').forEach((b) => b.classList.toggle('active', b === btn));
    refreshBatchEligible();
  });
});
batchPauseBtn?.addEventListener('click', () => {
  if (!batchRunning) return;
  batchPaused = !batchPaused;
  batchPauseBtn.textContent = batchPaused ? t('batch.resume') : t('batch.pause');
});
batchStopBtn?.addEventListener('click', () => {
  batchCancelled = true;
  batchPaused = false;
});

// Resilient fetcher: exponential backoff retry + automatic cross-source fallback
const fetchLyricsResilient = async (trackId, primarySource, { lowData }) => {
  const order = primarySource === 'lyricsplus'
    ? ['lyricsplus', 'lrclib', 'netease']
    : primarySource === 'netease'
      ? ['netease', 'lrclib']
      : (primarySource === 'lrclib' ? ['lrclib', 'lyricsplus', 'netease'] : ['auto']);
  let lastErr = null;
  for (let sIdx = 0; sIdx < order.length; sIdx++) {
    const targetSrc = order[sIdx];
    for (let attempt = 0; attempt < 2; attempt++) {
      if (batchCancelled) return false;
      try {
        const res = await fetchLyricsBySource(trackId, targetSrc, { silent: true });
        if (res === true || res === 'instrumental') return res;
        break; // definitive miss on this source — fall through to fallback source
      } catch (err) {
        lastErr = err;
        if (attempt === 0) {
          const backoff = (lowData ? 1100 : 650) + Math.floor(Math.random() * 350);
          await new Promise((r) => setTimeout(r, backoff));
        }
      }
    }
  }
  if (lastErr) throw lastErr;
  return false;
};

batchStartBtn?.addEventListener('click', async () => {
  if (batchRunning) return;
  const queue = getBatchEligible(batchMode);
  if (!queue.length) return;
  const src = batchSourceSel?.value || 'auto';
  const lowData = isSwitchOn(batchLowDataEl, false) || Boolean(store.get('settings')?.lowDataMode);

  batchRunning = true;
  batchPaused = false;
  batchCancelled = false;
  if (batchWelcomeEl) batchWelcomeEl.hidden = true;
  if (batchProgressArea) batchProgressArea.hidden = false;
  if (batchStartBtn) batchStartBtn.hidden = true;
  if (batchPauseBtn) { batchPauseBtn.hidden = false; batchPauseBtn.textContent = t('batch.pause'); }
  if (batchStopBtn) batchStopBtn.hidden = false;
  if (batchLogEl) batchLogEl.innerHTML = '';
  if (batchKpiOk) batchKpiOk.textContent = '0';
  if (batchKpiInst) batchKpiInst.textContent = '0';
  if (batchKpiSkip) batchKpiSkip.textContent = '0';
  if (batchKpiFail) batchKpiFail.textContent = '0';
  syncSidebarBatch(0, true);

  let ok = 0; let inst = 0; let skip = 0; let fail = 0; let done = 0;
  let consecutiveFails = 0;
  for (const tr of queue) {
    while (batchPaused && !batchCancelled) {
      if (batchStatusEl) batchStatusEl.textContent = t('batch.paused', { done, total: queue.length });
      await new Promise((r) => setTimeout(r, 150));
    }
    if (batchCancelled) break;
    if (batchStatusEl) batchStatusEl.textContent = t('batch.running', { done: done + 1, total: queue.length });
    try {
      if (batchMode === 'fetch') {
        const res = await fetchLyricsResilient(tr.id, src, { lowData });
        consecutiveFails = 0;
        if (res === true) { ok++; appendBatchLog(`✓ ${tr.title}`, 'ok'); }
        else if (res === 'instrumental') { inst++; appendBatchLog(`♪ ${tr.title}`, 'inst'); }
        else { skip++; appendBatchLog(`– ${tr.title}`, 'skip'); }
        const pace = lowData ? 520 : 180;
        if (!batchCancelled) await new Promise((r) => setTimeout(r, pace));
      } else {
        const rec = await db.getLyrics(tr.id);
        if (!rec?.raw) { skip++; appendBatchLog(`– ${tr.title}`, 'skip'); }
        else {
          const parsed = parseLyrics(rec.raw, rec.source);
          const lrc = serializeToLrc(parsed.lines, { title: tr.title, artist: tr.artist, album: tr.album });
          const embedLang = store.get('settings')?.lang === 'fa' ? 'fas' : 'eng';
          await embedLyricsIntoTrackFile(tr, lrc, parsed.lines, embedLang, memoryBlobs, {});
          ok++; appendBatchLog(`✓ ${tr.title}`, 'ok');
        }
      }
    } catch {
      fail++; consecutiveFails++;
      appendBatchLog(`✕ ${tr.title}`, 'fail');
      // Adaptive cooldown on repeated rate limits / transient failures
      const cooldown = Math.min(4000, 700 * consecutiveFails);
      if (!batchCancelled) await new Promise((r) => setTimeout(r, cooldown));
    }
    done++;
    const pct = Math.round((done / queue.length) * 100);
    if (batchPctEl) batchPctEl.textContent = `${pct}%`;
    if (batchFillEl) batchFillEl.style.width = `${pct}%`;
    if (batchKpiOk) batchKpiOk.textContent = String(ok);
    if (batchKpiInst) batchKpiInst.textContent = String(inst);
    if (batchKpiSkip) batchKpiSkip.textContent = String(skip);
    if (batchKpiFail) batchKpiFail.textContent = String(fail);
    syncSidebarBatch(pct, true);
  }

  batchRunning = false;
  syncSidebarBatch(0, false);
  if (batchStartBtn) { batchStartBtn.hidden = false; batchStartBtn.disabled = false; }
  if (batchPauseBtn) batchPauseBtn.hidden = true;
  if (batchStopBtn) batchStopBtn.hidden = true;
  if (batchStatusEl) {
    batchStatusEl.textContent = batchCancelled
      ? t('batch.cancelled', { done, total: queue.length, ok })
      : t('batch.done', { ok, inst, skip, fail });
  }
});
}
