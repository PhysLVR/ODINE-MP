import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

/**
 * ODINE — PWA Icon Generator (zero dependencies)
 * Rasterizes the exact in-app logo (assets/logo-mark.svg) into real PNG icons
 * required for Android WebAPK installation (192 / 512 / maskable / apple-touch).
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
const TAU = Math.PI * 2;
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
/** Circular arc stroke (sweep flag 1: increasing angle in screen coords). */
function sdArc(x, y, cx, cy, R, halfW, a0, a1) {
  const dx = x - cx;
  const dy = y - cy;
  const d = Math.hypot(dx, dy);
  let delta = (Math.atan2(dy, dx) - a0) % TAU;
  if (delta < 0) delta += TAU;
  if (delta <= a1 - a0) return Math.abs(d - R) - halfW;
  const p0x = cx + Math.cos(a0) * R;
  const p0y = cy + Math.sin(a0) * R;
  const p1x = cx + Math.cos(a1) * R;
  const p1y = cy + Math.sin(a1) * R;
  return (
    Math.min(Math.hypot(x - p0x, y - p0y), Math.hypot(x - p1x, y - p1y)) - halfW
  );
}
function coverage(d, aa) {
  return clamp01(0.5 - d / aa);
}

/* ── Exact geometry from assets/logo-mark.svg (512×512 viewBox) ── */
const S = 512;
const BG = [18, 18, 23]; // #121217
const LIGHT = [236, 236, 241]; // #ececf1
const INDIGO = [99, 102, 241]; // #6366f1

const ARC1_A1 = Math.atan2(324 - 256, 124 - 256);
const ARC2_A0 = Math.atan2(256 - 256, 164 - 256);
let ARC2_A1 = Math.atan2(183 - 256, 312 - 256);
if (ARC2_A1 < ARC2_A0) ARC2_A1 += TAU;

const ARC1 = {
  cx: 256 / S,
  cy: 256 / S,
  r: 148 / S,
  hw: 17 / S,
  a0: Math.atan2(108 - 256, 256 - 256),
  a1: ARC1_A1,
};
const ARC2 = {
  cx: 256 / S,
  cy: 256 / S,
  r: 92 / S,
  hw: 12 / S,
  a0: ARC2_A0,
  a1: ARC2_A1,
};
const DOT = { cx: 136 / S, cy: 256 / S, r: 14 / S };
const NEEDLE = { cx: 256 / S, cy: 256 / S, hw: 14 / S, hh: 38 / S, r: 14 / S };

function render(size, { contentScale = 1, rounded = true, border = true }) {
  const rgba = Buffer.alloc(size * size * 4);
  const aa = 1.5 / size;
  const cornerR = 112 / S;
  const borderR = 96 / S;
  const borderHalf = 238 / S;
  const borderStroke = 2 / S; // stroke-width 4
  for (let py = 0; py < size; py++) {
    const v = (py + 0.5) / size;
    for (let px = 0; px < size; px++) {
      const u = (px + 0.5) / size;
      let alpha = 1;
      if (rounded) {
        alpha = coverage(sdBox(u, v, 0.5, 0.5, 0.5, 0.5, cornerR), aa);
      }
      let col = BG;
      if (border && !rounded) {
        const dEdge = sdBox(u, v, 0.5, 0.5, borderHalf, borderHalf, borderR);
        const dLine = Math.abs(dEdge) - borderStroke;
        col = mix3(col, LIGHT, coverage(dLine, aa) * 0.07);
      } else if (border) {
        const dEdge = sdBox(u, v, 0.5, 0.5, borderHalf, borderHalf, borderR);
        const dLine = Math.abs(dEdge) - borderStroke;
        col = mix3(col, LIGHT, coverage(dLine, aa) * 0.07);
      }
      // Content coordinates (maskable / apple safe-zone scaling)
      const x = 0.5 + (u - 0.5) / contentScale;
      const y = 0.5 + (v - 0.5) / contentScale;

      // Outer architectural acoustic ring
      const cArc1 = coverage(
        sdArc(x, y, ARC1.cx, ARC1.cy, ARC1.r, ARC1.hw, ARC1.a0, ARC1.a1),
        aa,
      );
      col = mix3(col, LIGHT, cArc1);
      // Secondary inner phase arc (indigo accent)
      const cArc2 = coverage(
        sdArc(x, y, ARC2.cx, ARC2.cy, ARC2.r, ARC2.hw, ARC2.a0, ARC2.a1),
        aa,
      );
      col = mix3(col, INDIGO, cArc2);
      // Center needle / resonance bar
      const cNeedle = coverage(
        sdBox(
          x,
          y,
          NEEDLE.cx,
          NEEDLE.cy,
          NEEDLE.hw,
          NEEDLE.hh,
          NEEDLE.r,
        ),
        aa,
      );
      col = mix3(col, LIGHT, cNeedle);
      // Harmonic micro dot
      const cDot = coverage(
        sdCircle(x, y, DOT.cx, DOT.cy, DOT.r),
        aa,
      );
      col = mix3(col, INDIGO, cDot);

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
  ["icon-192.png", 192, { contentScale: 1, rounded: true, border: true }],
  ["icon-512.png", 512, { contentScale: 1, rounded: true, border: true }],
  ["maskable-512.png", 512, { contentScale: 0.78, rounded: false, border: true }],
  ["apple-touch-icon-180.png", 180, { contentScale: 0.86, rounded: false, border: true }],
];
for (const [name, size, opts] of targets) {
  const file = path.join(OUT_DIR, name);
  fs.writeFileSync(file, render(size, opts));
  console.log(`✓ ${path.relative(process.cwd(), file)} (${size}×${size})`);
}
console.log(
  "\nODINE PWA icons generated from assets/logo-mark.svg. Reload the app twice, then install from Chrome menu.",
);
