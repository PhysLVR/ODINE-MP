/**
 * ODINE — Zero-Dependency Quran Recitation Lyrics & Synced Timestamps Client
 * Uses free, CORS-friendly public APIs (no API key required):
 *  - https://api.quran.com/api/v4/chapter_recitations/{reciterId}/{surah}?segments=true
 *    for exact ayah-level timestamps when a known studio/murattal reciter matches.
 *  - https://api.alquran.cloud/v1/surah/{surah}/quran-uthmani
 *    for verified Uthmani Arabic Surah text (ayah by ayah).
 *
 * For live / historic recordings (e.g. Sheikh Muhammad Rifaat live majlis),
 * where no official timestamp file exists, returns verified ayah-by-ayah text
 * ready for one-tap syncing in ODINE's Lyrics Studio.
 */

const QURAN_COM_BASE = 'https://api.quran.com/api/v4';
const ALQURAN_BASE = 'https://api.alquran.cloud/v1';
const REQUEST_TIMEOUT_MS = 9000;

const ARABIC_DIGITS = ['٠', '١', '٢', '٣', '٤', '٥', '٦', '٧', '٨', '٩'];

function toArabicDigits(n) {
  return String(n).replace(/\d/g, (d) => ARABIC_DIGITS[Number(d)]);
}

function formatLrcTime(seconds) {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const mins = Math.floor(safe / 60);
  const secs = Math.floor(safe % 60);
  const hundredths = Math.floor((safe - Math.floor(safe)) * 100);
  return `[${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(hundredths).padStart(2, '0')}]`;
}

export function normArabic(str = '') {
  return String(str)
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670\u06D6-\u06ED\u200B-\u200F\uFEFF]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/[يیىئ]/g, 'ی')
    .replace(/[كک]/g, 'ک')
    .replace(/[ةۀه]/g, 'ه')
    .replace(/ؤ/g, 'و')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// All 114 Surahs: [number, arabic/persian canonical name, english/transliterated aliases]
const SURAHS = [
  [1, 'الفاتحه', ['fatiha', 'fatihah', 'al-fatihah', 'حمد']],
  [2, 'البقره', ['baqarah', 'baqara', 'al-baqarah']],
  [3, 'ال عمران', ['imran', 'ali imran', 'al-imran', 'aal imran']],
  [4, 'النساء', ['nisa', 'an-nisa', 'nisaa']],
  [5, 'المائده', ['maidah', 'maida', 'al-maidah']],
  [6, 'الانعام', ['anam', 'al-anam']],
  [7, 'الاعراف', ['araf', 'al-araf']],
  [8, 'الانفال', ['anfal', 'al-anfal']],
  [9, 'التوبه', ['tawbah', 'tawba', 'at-tawbah', 'توبه', 'براءه']],
  [10, 'یونس', ['yunus', 'younus']],
  [11, 'هود', ['hud', 'hood']],
  [12, 'یوسف', ['yusuf', 'youssef', 'yousef']],
  [13, 'الرعد', ['rad', 'ar-rad']],
  [14, 'ابراهیم', ['ibrahim', 'ebrahim']],
  [15, 'الحجر', ['hijr', 'al-hijr']],
  [16, 'النحل', ['nahl', 'an-nahl']],
  [17, 'الاسراء', ['isra', 'al-isra', 'بنی اسرائیل']],
  [18, 'الکهف', ['kahf', 'al-kahf']],
  [19, 'مریم', ['maryam', 'mariam']],
  [20, 'طه', ['taha', 'ta-ha']],
  [21, 'الانبیاء', ['anbiya', 'anbya', 'al-anbiya']],
  [22, 'الحج', ['hajj', 'al-hajj']],
  [23, 'المومنون', ['muminun', 'muminoon', 'al-muminun']],
  [24, 'النور', ['nur', 'noor', 'an-nur']],
  [25, 'الفرقان', ['furqan', 'al-furqan']],
  [26, 'الشعراء', ['shuara', 'ash-shuara']],
  [27, 'النمل', ['naml', 'an-naml']],
  [28, 'القصص', ['qasas', 'al-qasas']],
  [29, 'العنکبوت', ['ankabut', 'al-ankabut']],
  [30, 'الروم', ['rum', 'ar-rum', 'room']],
  [31, 'لقمان', ['luqman', 'loqman']],
  [32, 'السجده', ['sajdah', 'sajda', 'as-sajdah']],
  [33, 'الاحزاب', ['ahzab', 'al-ahzab']],
  [34, 'سبا', ['saba']],
  [35, 'فاطر', ['fatir', 'fater']],
  [36, 'یس', ['yasin', 'yaseen', 'ya-sin']],
  [37, 'الصافات', ['saffat', 'as-saffat']],
  [38, 'ص', ['sad', 'saad']],
  [39, 'الزمر', ['zumar', 'az-zumar']],
  [40, 'غافر', ['ghafir', 'ghafer', 'مومن']],
  [41, 'فصلت', ['fussilat', 'foselat']],
  [42, 'الشوری', ['shura', 'ash-shura']],
  [43, 'الزخرف', ['zukhruf', 'az-zukhruf']],
  [44, 'الدخان', ['dukhan', 'ad-dukhan']],
  [45, 'الجاثیه', ['jathiyah', 'al-jathiyah']],
  [46, 'الاحقاف', ['ahqaf', 'al-ahqaf']],
  [47, 'محمد', ['muhammad', 'mohammad']],
  [48, 'الفتح', ['fath', 'al-fath']],
  [49, 'الحجرات', ['hujurat', 'al-hujurat']],
  [50, 'ق', ['qaf', 'qaaf']],
  [51, 'الذاریات', ['dhariyat', 'adh-dhariyat']],
  [52, 'الطور', ['tur', 'at-tur']],
  [53, 'النجم', ['najm', 'an-najm']],
  [54, 'القمر', ['qamar', 'al-qamar']],
  [55, 'الرحمن', ['rahman', 'ar-rahman']],
  [56, 'الواقعه', ['waqiah', 'waqia', 'al-waqiah']],
  [57, 'الحدید', ['hadid', 'al-hadid']],
  [58, 'المجادله', ['mujadila', 'mujadilah', 'al-mujadila']],
  [59, 'الحشر', ['hashr', 'al-hashr']],
  [60, 'الممتحنه', ['mumtahanah', 'al-mumtahanah']],
  [61, 'الصف', ['saf', 'saff', 'as-saf']],
  [62, 'الجمعه', ['jumuah', 'jumua', 'al-jumuah']],
  [63, 'المنافقون', ['munafiqun', 'al-munafiqun']],
  [64, 'التغابن', ['taghabun', 'at-taghabun']],
  [65, 'الطلاق', ['talaq', 'at-talaq']],
  [66, 'التحریم', ['tahrim', 'at-tahrim']],
  [67, 'الملک', ['mulk', 'al-mulk']],
  [68, 'القلم', ['qalam', 'al-qalam']],
  [69, 'الحاقه', ['haqqah', 'haqqa', 'al-haqqah']],
  [70, 'المعارج', ['maarij', 'al-maarij']],
  [71, 'نوح', ['nuh', 'nooh']],
  [72, 'الجن', ['jinn', 'al-jinn']],
  [73, 'المزمل', ['muzzammil', 'muzammil', 'al-muzzammil']],
  [74, 'المدثر', ['muddaththir', 'mudathir', 'al-muddaththir']],
  [75, 'القیامه', ['qiyamah', 'qiyama', 'al-qiyamah']],
  [76, 'الانسان', ['insan', 'al-insan', 'دهر', 'الدهر']],
  [77, 'المرسلات', ['mursalat', 'al-mursalat']],
  [78, 'النبا', ['naba', 'an-naba', 'عم']],
  [79, 'النازعات', ['naziat', 'an-naziat']],
  [80, 'عبس', ['abasa']],
  [81, 'التکویر', ['takwir', 'at-takwir']],
  [82, 'الانفطار', ['infitar', 'al-infitar']],
  [83, 'المطففین', ['mutaffifin', 'al-mutaffifin']],
  [84, 'الانشقاق', ['inshiqaq', 'al-inshiqaq']],
  [85, 'البروج', ['buruj', 'al-buruj']],
  [86, 'الطارق', ['tariq', 'at-tariq']],
  [87, 'الاعلی', ['ala', 'al-ala']],
  [88, 'الغاشیه', ['ghashiyah', 'al-ghashiyah']],
  [89, 'الفجر', ['fajr', 'al-fajr']],
  [90, 'البلد', ['balad', 'al-balad']],
  [91, 'الشمس', ['shams', 'ash-shams']],
  [92, 'اللیل', ['layl', 'lail', 'al-layl']],
  [93, 'الضحی', ['duha', 'duhaa', 'ad-duhaa']],
  [94, 'الشرح', ['sharh', 'ash-sharh', 'انشراح', 'الانشراح']],
  [95, 'التین', ['tin', 'at-tin']],
  [96, 'العلق', ['alaq', 'al-alaq']],
  [97, 'القدر', ['qadr', 'al-qadr']],
  [98, 'البینه', ['bayyinah', 'bayyina', 'al-bayyinah']],
  [99, 'الزلزله', ['zalzalah', 'zalzala', 'az-zalzalah']],
  [100, 'العادیات', ['adiyat', 'al-adiyat']],
  [101, 'القارعه', ['qariah', 'qaria', 'al-qariah']],
  [102, 'التکاثر', ['takathur', 'at-takathur']],
  [103, 'العصر', ['asr', 'al-asr']],
  [104, 'الهمزه', ['humazah', 'humaza', 'al-humazah']],
  [105, 'الفیل', ['fil', 'feel', 'al-fil']],
  [106, 'قریش', ['quraysh', 'quraish']],
  [107, 'الماعون', ['maun', 'al-maun']],
  [108, 'الکوثر', ['kawthar', 'kauthar', 'al-kawthar']],
  [109, 'الکافرون', ['kafirun', 'kafiroon', 'al-kafirun']],
  [110, 'النصر', ['nasr', 'an-nasr']],
  [111, 'المسد', ['masad', 'al-masad', 'تبّت', 'تبت']],
  [112, 'الاخلاص', ['ikhlas', 'al-ikhlas', 'توحید', 'التوحید']],
  [113, 'الفلق', ['falaq', 'al-falaq']],
  [114, 'الناس', ['nas', 'naas', 'an-nas']],
];

// Known Quran.com chapter_recitations IDs for exact ayah timestamp matching
const RECITER_IDS = [
  { id: 1, patterns: ['عبدالباسط مجود', 'عبد الباسط مجود', 'abdul basit mujawwad', 'abdulbasit mujawwad'] },
  { id: 2, patterns: ['عبدالباسط', 'عبد الباسط', 'abdul basit', 'abdulbasit', 'abdelbasset', 'صمد'] },
  { id: 3, patterns: ['سدیاس', 'السدیاس', 'sudais', 'as-sudais'] },
  { id: 4, patterns: ['شاطری', 'الشاطری', 'shatri', 'al-shatri'] },
  { id: 5, patterns: ['رفاعی', 'هانی الرفاعی', 'rifai', 'ar-rifai'] },
  { id: 6, patterns: ['حصری', 'الحصری', 'husary', 'hosary', 'al-husary'] },
  { id: 7, patterns: ['مشار', 'عفاسی', 'العفاسی', 'مشاریا', 'afasy', 'alafasy', 'mishary', 'mishari'] },
  { id: 8, patterns: ['منشاوی مجود', 'المنشاوی مجود', 'minshawi mujawwad'] },
  { id: 9, patterns: ['منشاوی', 'المنشاوی', 'minshawi', 'al-minshawi'] },
  { id: 10, patterns: ['شریم', 'الشریم', 'shuraim', 'al-shuraim'] },
  { id: 11, patterns: ['طبلاوی', 'الطبلاوی', 'tablawi', 'al-tablawi'] },
];

const QURAN_HINT_RE = /(?:سوره|سورة|تلاوت|تلاوه|قران|القران|الشیخ|القاری|قاری|ترتیل|تحقیق|مجلسی|محفل|surah|surat|sura|quran|qur'an|tilawat|tilawa|recitation|sheikh|shaykh|qari)/i;
const LIVE_HINT_RE = /(?:\blive\b|حفله|حفل|مجلس|محفل|زنده|نادر|خاشعه)/i;

function matchReciterId(artist = '', title = '') {
  const hay = normArabic(`${artist} ${title}`);
  for (const rec of RECITER_IDS) {
    for (const p of rec.patterns) {
      if (hay.includes(normArabic(p))) return rec.id;
    }
  }
  return null;
}

function stripAlPrefix(s) {
  return s.replace(/^ال/, '').trim();
}

export function findSurahNumbers(rawText = '') {
  const norm = normArabic(rawText);
  if (!norm) return [];

  const found = []; // [{ num, pos }]
  const seen = new Set();

  // Numeric surah references like "Surah 24" or "سوره 36"
  const numRe = /(?:سوره|surah|surat|sura)\s*0*(\d{1,3})\b/gi;
  let nm;
  while ((nm = numRe.exec(norm)) !== null) {
    const n = parseInt(nm[1], 10);
    if (n >= 1 && n <= 114 && !seen.has(n)) {
      seen.add(n);
      found.push({ num: n, pos: nm.index });
    }
  }

  // Exact or word-boundary match on Arabic/Persian/English names
  // Check longer names first so compound names like "ال عمران" win over short pieces
  const sorted = [...SURAHS].sort((a, b) => b[1].length - a[1].length);
  for (const [num, arName, aliases] of sorted) {
    if (seen.has(num)) continue;
    const arNorm = normArabic(arName);
    const bareAr = stripAlPrefix(arNorm);

    // For very short names (1–2 chars like یس, ص, ق, طه), require explicit surah prefix
    if (bareAr.length <= 2) {
      const explicitRe = new RegExp(`(?:^|\\s)(?:سوره|surah|surat|sura)\\s+(?:${arNorm}|${aliases.map(normArabic).join('|')})(?:\\s|$)`, 'i');
      const m = explicitRe.exec(norm);
      if (m) {
        seen.add(num);
        found.push({ num, pos: m.index });
      }
      continue;
    }

    // Surah 47 ("محمد") commonly appears inside reciters' names (e.g. "احمد محمد شبیب")
    if (num === 47) {
      const explicitM = /(?:^|\s)(?:سوره|surah|surat|sura)\s+(?:محمد|muhammad|mohammad)(?:\s|$)/i.exec(norm);
      if (explicitM) {
        seen.add(num);
        found.push({ num, pos: explicitM.index });
      }
      continue;
    }

    const candidates = [arNorm, bareAr, ...aliases.map(normArabic)].filter((c) => c.length >= 3);
    for (const cand of candidates) {
      const re = new RegExp(`(?:^|\\s)(${cand.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})(?:\\s|$)`, 'i');
      const m = re.exec(norm);
      if (m) {
        seen.add(num);
        found.push({ num, pos: m.index });
        break;
      }
    }
  }

  return found.sort((a, b) => a.pos - b.pos).map((x) => x.num);
}

function findSurahNumber(rawText = '') {
  const list = findSurahNumbers(rawText);
  return list.length ? list[0] : null;
}

function toLatinDigits(str = '') {
  return String(str)
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06F0))
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660));
}

/**
 * Extracts an optional ayah range from a title/filename, e.g.
 * "NOOR[35-41]", "آیات ۱۸۹ تا ۱۹۵", "(12-20)".
 */
export function parseAyahRange(rawText = '') {
  const s = toLatinDigits(rawText);
  let m = s.match(/[\[(]\s*(\d{1,3})\s*[-–—~:]\s*(\d{1,3})\s*[\])]/);
  if (!m) {
    m = s.match(/(?:آیات|ایات|آية|آیه|ایه|ayahs?|ayat|vv?\.?)\s*(\d{1,3})\s*(?:تا|الی|إلى|to|[-–—~])\s*(\d{1,3})/i);
  }
  if (!m) return null;
  const a = parseInt(m[1], 10);
  const b = parseInt(m[2], 10);
  if (!Number.isFinite(a) || !Number.isFinite(b) || a < 1 || b < 1 || a > 286 || b > 286) return null;
  return { start: Math.min(a, b), end: Math.max(a, b) };
}

/**
 * Detects whether a track is a Quran recitation.
 * Returns `{ surah, surahs, reciterId, isLive, ayahRange }` or `null`.
 */
export function detectQuranRecitation({ title = '', artist = '', album = '', genre = '' } = {}) {
  const combined = `${title} ${album} ${artist} ${genre}`;
  const normCombined = normArabic(combined);
  const hasHint = QURAN_HINT_RE.test(normCombined) || QURAN_HINT_RE.test(combined);
  let surahs = findSurahNumbers(title);
  if (!surahs.length) surahs = findSurahNumbers(album);
  if (!surahs.length) return null;

  const explicitPrefix = /(?:سوره|سورة|surah|surat|sura)/i.test(`${title} ${album}`);
  const ayahRange = parseAyahRange(`${title} ${album}`);
  const reciterId = matchReciterId(artist, title);
  // Allow multi-surah filenames (e.g. "منشاوی. حشر علق حمد") even without explicit "سوره"
  if (!hasHint && !explicitPrefix && !ayahRange && !reciterId && surahs.length < 2) return null;

  return {
    surah: surahs[0],
    surahs,
    reciterId,
    isLive: LIVE_HINT_RE.test(combined) || LIVE_HINT_RE.test(normCombined),
    ayahRange,
  };
}

async function fetchJson(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'GET',
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const surahTextCache = new Map();

async function fetchSurahAyahs(surah) {
  if (surahTextCache.has(surah)) return surahTextCache.get(surah);
  const data = await fetchJson(`${ALQURAN_BASE}/surah/${surah}/quran-uthmani`);
  const ayahs = data?.data?.ayahs;
  if (!Array.isArray(ayahs) || !ayahs.length) return null;
  const result = {
    name: data.data.name || '',
    englishName: data.data.englishName || '',
    ayahs: ayahs.map((a) => ({
      numberInSurah: a.numberInSurah,
      text: String(a.text || '').trim(),
    })),
  };
  surahTextCache.set(surah, result);
  return result;
}

/**
 * Fetches exact synced timestamps (when reciter matches Quran.com) or verified
 * ayah-by-ayah Arabic text ready for tap-syncing in Lyrics Studio.
 */
export async function fetchQuranLyrics({ title = '', artist = '', album = '', genre = '', duration = 0 } = {}) {
  const detected = detectQuranRecitation({ title, artist, album, genre });
  if (!detected) return null;

  const { surahs, surah, reciterId, isLive, ayahRange } = detected;
  const targetSurahs = Array.isArray(surahs) && surahs.length ? surahs : [surah];

  // Fetch all detected surahs in parallel (supports multi-surah files like "منشاوی. حشر علق حمد")
  const loadedSurahs = (await Promise.all(targetSurahs.map((n) => fetchSurahAyahs(n)))).filter(Boolean);
  if (!loadedSurahs.length) return null;

  const isMulti = loadedSurahs.length > 1;
  const firstSurah = loadedSurahs[0];

  // Single-surah exact ayah timestamps from Quran.com when reciter is known and not live/partial
  if (!isMulti && reciterId && !isLive && !ayahRange) {
    const ayahTextMap = new Map(firstSurah.ayahs.map((a) => [a.numberInSurah, a.text]));
    const timed = await fetchJson(`${QURAN_COM_BASE}/chapter_recitations/${reciterId}/${surah}?segments=true`);
    const timestamps = timed?.audio_file?.timestamps;
    if (Array.isArray(timestamps) && timestamps.length) {
      const lastEndMs = Number(timestamps[timestamps.length - 1]?.timestamp_to || 0);
      const apiDurSec = lastEndMs / 1000;
      const durOk =
        !duration ||
        !apiDurSec ||
        Math.abs(apiDurSec - duration) / Math.max(apiDurSec, duration) <= 0.22;

      if (durOk) {
        const lines = timestamps
          .map((t) => {
            const parts = String(t.verse_key || '').split(':');
            const ayahNum = parseInt(parts[1], 10);
            const txt = ayahTextMap.get(ayahNum);
            if (!txt) return null;
            const startSec = Math.max(0, Number(t.timestamp_from || 0) / 1000);
            return `${formatLrcTime(startSec)} ${txt} ﴿${toArabicDigits(ayahNum)}﴾`;
          })
          .filter(Boolean);

        if (lines.length) {
          return {
            title: firstSurah.name || title,
            artist: artist || '',
            album: album || '',
            duration: Math.round(apiDurSec || duration || 0),
            raw: lines.join('\n'),
            format: 'synced',
            source: 'quran',
          };
        }
      }
    }
  }

  // Plain ayah-by-ayah text (scoped to ayahRange for single-surah partial files,
  // or clearly separated by surah headers for multi-surah recitations)
  const plainLines = [];
  const surahSections = [];

  for (const sData of loadedSurahs) {
    const inRange = (num) => isMulti || !ayahRange || (num >= ayahRange.start && num <= ayahRange.end);
    const scopedAyahs = sData.ayahs.filter((a) => inRange(a.numberInSurah));
    const list = scopedAyahs.length ? scopedAyahs : sData.ayahs;
    const header = sData.name || sData.englishName || '';
    if (isMulti && header) {
      surahSections.push({ name: header, lineIdx: plainLines.length });
      plainLines.push(`── ${header} ──`);
    }
    for (const a of list) {
      plainLines.push(`${a.text} ﴿${toArabicDigits(a.numberInSurah)}﴾`);
    }
  }

  return {
    title: isMulti ? loadedSurahs.map((s) => s.name).filter(Boolean).join(' · ') : (firstSurah.name || title),
    artist: artist || '',
    album: album || '',
    duration: Math.round(duration || 0),
    raw: plainLines.join('\n'),
    format: 'plain',
    source: 'quran-plain',
    isLive,
    ayahRange: isMulti ? null : ayahRange,
    surahSections,
  };
}
