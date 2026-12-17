import { fa } from './locales/fa.js';
import { en } from './locales/en.js';
import { bus } from '../core/eventBus.js';
import { toLocaleDigits } from '../core/utils.js';

/**
 * ODINE — Lightweight Zero-Dependency i18n Engine
 * Adding a new language is as simple as adding a file in src/i18n/locales/
 * and registering it in LOCALES below.
 */
export const LOCALES = {
  fa: { meta: { code: 'fa', name: 'فارسی', dir: 'rtl' }, dict: fa },
  en: { meta: { code: 'en', name: 'English', dir: 'ltr' }, dict: en }
};

let currentLocale = 'fa';
let usePersianDigits = true;

function resolveKey(dict, key) {
  return key.split('.').reduce((acc, part) => (acc && acc[part] !== undefined ? acc[part] : undefined), dict);
}

export function getLocale() {
  return currentLocale;
}

export function getDir() {
  return LOCALES[currentLocale]?.meta.dir || 'rtl';
}

export function setLocale(code, persianDigitsPref = true) {
  if (!LOCALES[code]) code = 'en';
  currentLocale = code;
  usePersianDigits = code === 'fa' ? persianDigitsPref : false;
  const { dir } = LOCALES[code].meta;
  document.documentElement.lang = code;
  document.documentElement.dir = dir;
  applyDomTranslations();
  bus.emit('i18n:changed', { code, dir });
}

export function setPersianDigits(enabled) {
  usePersianDigits = currentLocale === 'fa' ? Boolean(enabled) : false;
}

export function num(value) {
  return toLocaleDigits(value, usePersianDigits);
}

/**
 * Translate a key with optional {param} interpolation.
 * Falls back to English, then to the raw key.
 */
export function t(key, params = {}) {
  const activeDict = LOCALES[currentLocale]?.dict || {};
  const fallbackDict = LOCALES.en.dict;
  let template = resolveKey(activeDict, key);
  if (template === undefined) template = resolveKey(fallbackDict, key);
  if (template === undefined) return key;

  return String(template).replace(/\{(\w+)\}/g, (_, k) => {
    const val = params[k];
    if (val === undefined) return `{${k}}`;
    return typeof val === 'number' ? num(val) : String(val);
  });
}

/**
 * Automatically updates declarative data-i18n / data-i18n-placeholder / data-i18n-aria attributes.
 */
export function applyDomTranslations(root = document) {
  root.querySelectorAll('[data-i18n]').forEach((el) => {
    const key = el.getAttribute('data-i18n');
    if (key) el.textContent = t(key);
  });
  root.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
    const key = el.getAttribute('data-i18n-placeholder');
    if (key) el.setAttribute('placeholder', t(key));
  });
  root.querySelectorAll('[data-i18n-aria]').forEach((el) => {
    const key = el.getAttribute('data-i18n-aria');
    if (key) el.setAttribute('aria-label', t(key));
  });
  root.querySelectorAll('[data-i18n-title]').forEach((el) => {
    const key = el.getAttribute('data-i18n-title');
    if (key) el.setAttribute('title', t(key));
  });
}
