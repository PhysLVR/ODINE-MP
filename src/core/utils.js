/**
 * ODINE — Shared Utilities
 */

const PERSIAN_DIGITS = ['۰', '۱', '۲', '۳', '۴', '۵', '۶', '۷', '۸', '۹'];

export function toLocaleDigits(input, usePersian = false) {
  const str = String(input);
  if (!usePersian) return str;
  return str.replace(/\d/g, (d) => PERSIAN_DIGITS[Number(d)]);
}

export function formatTime(seconds, usePersian = false) {
  if (!Number.isFinite(seconds) || seconds < 0) return toLocaleDigits('0:00', usePersian);
  const total = Math.floor(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  const out = `${mins}:${String(secs).padStart(2, '0')}`;
  return toLocaleDigits(out, usePersian);
}

export function formatLrcTimestamp(seconds) {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const mins = Math.floor(safe / 60);
  const secs = Math.floor(safe % 60);
  const hundredths = Math.floor((safe - Math.floor(safe)) * 100);
  return `[${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(hundredths).padStart(2, '0')}]`;
}

export function generateId(prefix = 'id') {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function hashToPlaceholder(str = '') {
  let h = 0;
  for (let i = 0; i < str.length; i++) {
    h = ((h << 5) - h + str.charCodeAt(i)) | 0;
  }
  return (Math.abs(h) % 6) + 1;
}

export function getInitials(name = '?') {
  const clean = name.trim();
  if (!clean) return '?';
  const parts = clean.split(/\s+/);
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

export function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function debounce(fn, wait = 180) {
  let t;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), wait);
  };
}

const SPECIAL_CHAR_MAP = {
  'ı': 'i', 'İ': 'I',
  'ş': 's', 'Ş': 'S',
  'ğ': 'g', 'Ğ': 'G',
  'ß': 'ss',
  'ø': 'o', 'Ø': 'O',
  'æ': 'ae', 'Æ': 'AE',
  'œ': 'oe', 'Œ': 'OE',
  'ł': 'l', 'Ł': 'L',
  'đ': 'd', 'Đ': 'D',
  'ð': 'd', 'Ð': 'D',
  'þ': 'th', 'Þ': 'TH',
  'ي': 'ی', 'ى': 'ی', 'ئ': 'ی', 'ك': 'ک', 'ة': 'ه', 'ۀ': 'ه',
  'أ': 'ا', 'إ': 'ا', 'آ': 'ا', 'ٱ': 'ا', 'ؤ': 'و'
};
const SPECIAL_CHAR_RE = /[ıİşŞğĞßøØæÆœŒłŁđĐðÐþÞيىئكةۀأإآٱؤ]/g;

/**
 * Fold accented/diacritic Latin (incl. Turkish ı/İ/ş/ğ/ç/ö/ü) and Arabic/Persian
 * character variants into plain base letters for forgiving search & matching.
 */
export function foldDiacritics(str = '') {
  return String(str)
    .replace(SPECIAL_CHAR_RE, (ch) => SPECIAL_CHAR_MAP[ch] || ch)
    .normalize('NFD')
    .replace(/[\u0300-\u036f\u064B-\u065F\u0670]/g, '')
    .normalize('NFC');
}

/**
 * Returns unique search query variants: [original, folded] (only adds folded if different).
 */
export function getSearchVariants(str = '') {
  const raw = String(str).trim();
  if (!raw) return [];
  const folded = foldDiacritics(raw).trim();
  if (!folded || folded.toLowerCase() === raw.toLowerCase()) return [raw];
  return [raw, folded];
}

/**
 * Expands a search query in BOTH directions (accented -> ASCII AND ASCII -> accented Turkish/Latin)
 * capped at `maxVariants` so online APIs stay fast while matching both "icime" and "İçime".
 */
export function expandSearchVariants(str = '', maxVariants = 4) {
  const raw = String(str).trim();
  if (!raw) return [];
  const seen = new Set();
  const out = [];
  const add = (val) => {
    const clean = String(val || '').trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (!seen.has(key) && out.length < maxVariants) {
      seen.add(key);
      out.push(clean);
    }
  };

  add(raw);
  const folded = foldDiacritics(raw);
  add(folded);

  // Reverse expansion for plain ASCII queries (especially Turkish c/ç, s/ş, g/ğ, i/İ)
  const lower = folded.toLowerCase();
  if (/[csgiou]/.test(lower)) {
    // 1. Common consonant diacritics (icime -> içime, yasar -> yaşar, aglatir -> ağlatir)
    const trConsonants = folded
      .replace(/c/g, 'ç').replace(/C/g, 'Ç')
      .replace(/s/g, 'ş').replace(/S/g, 'Ş')
      .replace(/g/g, 'ğ').replace(/G/g, 'Ğ');
    add(trConsonants);

    // 2. Turkish dotless ı after back-vowel syllables (Başaramadim -> Başaramadım, Ağlatir -> Ağlatır)
    const trDotlessI = trConsonants
      .replace(/([aouıAOU][bcçdfgğhjklmnprsştvyz]+)i/g, '$1ı')
      .replace(/([aouıAOU][bcçdfgğhjklmnprsştvyz]+)i/g, '$1ı');
    add(trDotlessI);

    // 3. Turkish dotted capital İ at word start (icime -> İçime, isyan -> İsyan)
    if (/(^|\s)i/i.test(trConsonants)) {
      add(trConsonants.replace(/(^|\s)i/gi, '$1İ'));
    }

    // 4. Vowel diacritics fallback (goz -> göz, gul -> gül)
    if (out.length < maxVariants && /[ou]/i.test(folded)) {
      add(
        trConsonants
          .replace(/o/g, 'ö').replace(/O/g, 'Ö')
          .replace(/u/g, 'ü').replace(/U/g, 'Ü')
      );
    }
  }

  return out;
}

export function normalizeText(str = '') {
  return foldDiacritics(str)
    .toLowerCase()
    .replace(/\u200c/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function stripExtension(filename = '') {
  return filename.replace(/\.[^/.]+$/, '');
}

/**
 * Splits multi-artist strings (e.g. "Artist A / Artist B & Artist C")
 * into individual artist names when splitEnabled is true.
 */
export function splitArtistsList(rawArtist = '', splitEnabled = true) {
  const clean = String(rawArtist || '').trim();
  if (!clean) return ['Unknown Artist'];
  if (!splitEnabled) return [clean];
  const parts = clean
    .split(/\s*(?:\/|&|;|,|\bfeat\.?\b|\bft\.?\b|\bwith\b|\bx\b)\s*/i)
    .map((s) => s.trim())
    .filter(Boolean);
  // Deduplicate case-insensitively while preserving display casing
  const seen = new Set();
  const out = [];
  for (const p of parts) {
    const k = p.toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      out.push(p);
    }
  }
  return out.length ? out : [clean];
}
