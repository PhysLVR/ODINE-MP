import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

/**
 * ODINE — PWA Icon Generator (zero dependencies)
 * Rasterizes the OD monogram emblem into real PNG icons required for
 * Android WebAPK installation (192 / 512 / maskable / apple-touch).
 * Run once:  node scripts/generate-icons.mjs
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.resolve(__dirname, "..", "assets", "icons");

/* ── Minimal PNG encoder (RGBA8) ───────────────────────────── */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++)
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}
function encodePng(width, height, rgba) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    sig,
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/* ── SDF helpers (normalized 0..1 space) ───────────────────── */
const clamp01 = (v) => Math.max(0, Math.min(1, v));
const mix = (a, b, t) => a + (b - a) * t;
const mix3 = (a, b, t) => [
  mix(a[0], b[0], t),
  mix(a[1], b[1], t),
  mix(a[2], b[2], t),
];
function sdCircle(x, y, cx, cy, r) {
  return Math.hypot(x - cx, y - cy) - r;
}
function sdBox(x, y, cx, cy, hw, hh, r) {
  const dx = Math.abs(x - cx) - (hw - r);
  const dy = Math.abs(y - cy) - (hh - r);
  const ax = Math.max(dx, 0);
  const ay = Math.max(dy, 0);
  return Math.hypot(ax, ay) + Math.min(Math.max(dx, dy), 0) - r;
}
function coverage(d, aa) {
  return clamp01(0.5 - d / aa);
}

/* Palette — ODINE obsidian + teal→indigo mark */
const BG_TOP = [16, 22, 42];
const BG_BOT = [7, 10, 18];
const TEAL = [45, 212, 191];
const INDIGO = [99, 102, 241];

function markSdf(x, y) {
  // "O" ring + hub dot
  const oRing = Math.abs(sdCircle(x, y, 0.365, 0.5, 0.15)) - 0.03;
  const oDot = sdCircle(x, y, 0.365, 0.5, 0.03);
  // "D" stem + half-ring bowl
  const stem = sdBox(x, y, 0.575, 0.5, 0.03, 0.15, 0.012);
  const bowlRing = Math.abs(sdCircle(x, y, 0.605, 0.5, 0.15)) - 0.03;
  const bowl = Math.max(bowlRing, 0.605 - x);
  return Math.min(oRing, oDot, stem, bowl);
}
function barsSdf(x, y) {
  const bars = [
    [0.27, 0.05],
    [0.305, 0.09],
    [0.34, 0.042],
    [0.66, 0.042],
    [0.695, 0.09],
    [0.73, 0.05],
  ];
  let d = Infinity;
  for (const [cx, h] of bars) {
    d = Math.min(d, sdBox(x, y, cx, 0.745 - h / 2, 0.011, h / 2, 0.008));
  }
  return d;
}

function render(size, { contentScale = 1, rounded = true }) {
  const rgba = Buffer.alloc(size * size * 4);
  const aa = 1.5 / size;
  const cornerR = 0.22;
  for (let py = 0; py < size; py++) {
    const v = (py + 0.5) / size;
    for (let px = 0; px < size; px++) {
      const u = (px + 0.5) / size;
      // Background: vertical obsidian gradient + faint teal aura
      let col = mix3(BG_TOP, BG_BOT, v);
      const aura = Math.exp(-Math.hypot(u - 0.3, v - 0.24) * 3.4) * 0.16;
      col = mix3(col, TEAL, aura);
      let alpha = 1;
      if (rounded) {
        const dBg = sdBox(u, v, 0.5, 0.5, 0.5, 0.5, cornerR);
        alpha = coverage(dBg, aa);
      }
      // Content coordinates (maskable safe-zone scaling)
      const x = 0.5 + (u - 0.5) / contentScale;
      const y = 0.5 + (v - 0.5) / contentScale;
      const dMark = markSdf(x, y);
      const dBars = barsSdf(x, y);
      // Soft accent glow hugging the emblem
      const glow = Math.exp(-Math.max(0, Math.min(dMark, dBars)) * 26) * 0.3;
      col = mix3(col, mix3(TEAL, INDIGO, y), glow);
      // Emblem fill: teal → indigo vertical gradient
      const markCol = mix3(TEAL, INDIGO, clamp01((y - 0.3) / 0.42));
      const cMark = coverage(dMark, aa);
      col = mix3(col, markCol, cMark);
      // Equalizer bars at half strength
      const cBars = coverage(dBars, aa) * 0.55;
      col = mix3(col, INDIGO, cBars);
      const i = (py * size + px) * 4;
      rgba[i] = Math.round(col[0]);
      rgba[i + 1] = Math.round(col[1]);
      rgba[i + 2] = Math.round(col[2]);
      rgba[i + 3] = Math.round(alpha * 255);
    }
  }
  return encodePng(size, size, rgba);
}

fs.mkdirSync(OUT_DIR, { recursive: true });
const targets = [
  ["icon-192.png", 192, { contentScale: 1, rounded: true }],
  ["icon-512.png", 512, { contentScale: 1, rounded: true }],
  ["maskable-512.png", 512, { contentScale: 0.78, rounded: false }],
  ["apple-touch-icon-180.png", 180, { contentScale: 0.86, rounded: false }],
];
for (const [name, size, opts] of targets) {
  const file = path.join(OUT_DIR, name);
  fs.writeFileSync(file, render(size, opts));
  console.log(`✓ ${path.relative(process.cwd(), file)} (${size}×${size})`);
}
console.log(
  "\nODINE PWA icons generated. Reload the app twice, then install from Chrome menu.",
);
