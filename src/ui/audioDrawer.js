import { store } from '../core/store.js';
import { bus } from '../core/eventBus.js';
import { t, num } from '../i18n/index.js';
import { escapeHtml } from '../core/utils.js';
import { EQ_FREQUENCIES, EQ_PRESETS } from '../audio/dsp/eqNode.js';
import { audioEngine } from '../audio/engine.js';

/**
 * ODINE — Audio Lab & DSP Modal (10-Band EQ + Presets + Normalizer)
 */
export function initAudioLab() {
  const modal = document.getElementById('audio-lab-modal');
  const eqSwitch = document.getElementById('lab-eq-enable');
  const normSwitch = document.getElementById('lab-normalize');
  const presetsHost = document.getElementById('lab-presets');
  const bankHost = document.getElementById('lab-eq-bank');
  const pipelineHost = document.getElementById('lab-pipeline');

  const formatFreq = (hz) => (hz >= 1000 ? `${hz / 1000}k` : `${hz}`);

  const render = () => {
    const s = store.get('settings');
    if (eqSwitch) eqSwitch.setAttribute('aria-checked', String(s.eqEnabled));
    if (normSwitch) normSwitch.setAttribute('aria-checked', String(s.normalize));

    const eqCard = document.getElementById('lab-eq-card');
    if (eqCard) eqCard.classList.toggle('is-bypassed', !s.eqEnabled);

    if (presetsHost) {
      presetsHost.innerHTML = Object.keys(EQ_PRESETS).map((key) => `
        <button class="eq-chip ${s.eqPreset === key ? 'active' : ''}" type="button" data-eq-preset="${key}">
          ${escapeHtml(t(`audioLab.presets.${key}`))}
        </button>
      `).join('');
    }

    if (bankHost) {
      bankHost.innerHTML = EQ_FREQUENCIES.map((freq, idx) => {
        const val = s.eqGains[idx] || 0;
        const label = `${val > 0 ? '+' : ''}${val.toFixed(1)}`;
        const activeAttr = Math.abs(val) > 0.01 ? 'data-nonzero="1"' : '';
        return `
          <div class="eq-band">
            <span class="eq-val" id="eq-val-${idx}" ${activeAttr}>${label}</span>
            <input class="eq-slider" type="range" min="-12" max="12" step="0.5" value="${val}" data-eq-idx="${idx}" aria-label="${freq}Hz">
            <span class="eq-freq">${formatFreq(freq)}</span>
          </div>
        `;
      }).join('');
    }

    if (pipelineHost) {
      pipelineHost.innerHTML = `
        <span class="dsp-node active">Source</span>
        <span class="dsp-arrow">→</span>
        <span class="dsp-node ${s.eqEnabled ? 'active' : ''}">10-Band EQ</span>
        <span class="dsp-arrow">→</span>
        <span class="dsp-node ${s.normalize ? 'active' : ''}">Normalizer</span>
        <span class="dsp-arrow">→</span>
        <span class="dsp-node active">Analyser (${num(Math.round(audioEngine.getSampleRate() / 1000))}kHz)</span>
        <span class="dsp-arrow">→</span>
        <span class="dsp-node active">Master</span>
      `;
    }
  };

  const open = () => {
    render();
    modal.classList.add('open');
  };
  const close = () => modal.classList.remove('open');

  document.querySelectorAll('[data-action="open-audio-lab"]').forEach((btn) => {
    btn.addEventListener('click', open);
  });
  document.querySelectorAll('[data-action="close-audio-lab"]').forEach((btn) => {
    btn.addEventListener('click', close);
  });
  let pointerDownOnBackdrop = false;
  modal?.addEventListener('pointerdown', (e) => {
    pointerDownOnBackdrop = e.target === modal;
  });
  modal?.addEventListener('click', (e) => {
    if (pointerDownOnBackdrop && e.target === modal) close();
    pointerDownOnBackdrop = false;
  });

  eqSwitch?.addEventListener('click', () => {
    const next = !store.get('settings').eqEnabled;
    store.updateSettings({ eqEnabled: next });
    audioEngine.setEqEnabled(next);
    render();
  });

  normSwitch?.addEventListener('click', () => {
    const next = !store.get('settings').normalize;
    store.updateSettings({ normalize: next });
    audioEngine.setNormalize(next);
    render();
  });

  presetsHost?.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-eq-preset]');
    if (!chip) return;
    const preset = chip.dataset.eqPreset;
    const gains = [...(EQ_PRESETS[preset] || EQ_PRESETS.flat)];
    store.updateSettings({ eqPreset: preset, eqGains: gains, eqEnabled: true });
    audioEngine.setEqEnabled(true);
    audioEngine.setEqGains(gains);
    render();
  });

  bankHost?.addEventListener('input', (e) => {
    const slider = e.target.closest('[data-eq-idx]');
    if (!slider) return;
    const idx = Number(slider.dataset.eqIdx);
    const val = Number(slider.value);
    const gains = [...store.get('settings').eqGains];
    gains[idx] = val;
    store.updateSettings({ eqGains: gains, eqPreset: 'custom' });
    audioEngine.setEqBand(idx, val);
    const valEl = document.getElementById(`eq-val-${idx}`);
    if (valEl) {
      valEl.textContent = `${val > 0 ? '+' : ''}${val.toFixed(1)}`;
      if (Math.abs(val) > 0.01) valEl.setAttribute('data-nonzero', '1');
      else valEl.removeAttribute('data-nonzero');
    }
  });

  bus.on('i18n:changed', render);
  return { open, close, isOpen: () => modal.classList.contains('open') };
}
