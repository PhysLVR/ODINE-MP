/**
 * ODINE — Weighted Squarified Treemap Layout Engine
 * Reference implementation: quantize (in prepareItems) / worstAspect / squarify / prepareItems kept verbatim.
 */

export function formatPlays(n) {
  n = Number(n) || 0;
  if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'K';
  return String(Math.round(n));
}

export function normalizeSong(s, { fullThreshold = 0.9, halfCredit = 0.5 } = {}) {
  let full = 0, half = 0, plays = 0;

  if (Array.isArray(s.listens)) {
    for (const e of s.listens) {
      const p = typeof e === 'number' ? e : Number(e && e.progress);
      if (!Number.isFinite(p) || p <= 0) continue;
      plays++;
      if (p >= fullThreshold) full++; else half++;
    }
  } else if (s.completed != null && Number.isFinite(+s.completed)) {
    full = Math.max(0, Math.floor(+s.completed));
    plays = Math.max(full, Math.floor(+(s.plays ?? full)));
    half = plays - full;
  } else {
    plays = Math.max(0, Math.floor(+(s.plays ?? 0)));
    full = plays;
    half = 0;
  }

  const effective = full + halfCredit * half;
  return { ...s, fullPlays: full, halfPlays: half, plays, effective };
}

export function songsToWeights(songs, cfg = {}) {
  const fullThreshold = cfg.fullThreshold ?? 0.9;
  const halfCredit = cfg.halfCredit ?? 0.5;

  let list = songs
    .map(s => normalizeSong(s, { fullThreshold, halfCredit }))
    .filter(s => s.plays > 0 && s.effective > 0);

  if (!list.length) return [];

  const transform = cfg.transform ?? 'linear';
  const f = ({ linear: x => x, sqrt: Math.sqrt, log: Math.log1p })[transform] || (x => x);

  const vals = list.map(s => f(s.effective));
  const minV = Math.min(...vals);
  const base = minV > 0 ? minV : 1;

  list.forEach((s, i) => { s.weight = vals[i] / base; });
  return list;
}

export function prepareItems(raw, opts = {}) {
  const minWeight = opts.minWeight ?? 1;
  let quantum = opts.quantum ?? 1;

  let list = raw.filter(it => Number.isFinite(it.weight) && it.weight >= minWeight);
  if (!list.length) return [];

  if (quantum === 'auto') {
    const ws = list.map(i => i.weight);
    const ratio = Math.max(...ws) / Math.min(...ws);
    quantum = ratio < 2 ? 0.05 : ratio < 10 ? 0.25 : ratio < 50 ? 0.5 : 1;
  } else {
    quantum = Number(quantum) || 1;
  }

  list = list.map(it => {
    const q = Math.max(minWeight, Math.round(it.weight / quantum) * quantum);
    return { ...it, weight: Math.round(q * 1e6) / 1e6 };
  });

  // وزن نزولی → پخش کامل نزولی → پخش کل نزولی → id
  list.sort((a, b) =>
    b.weight - a.weight ||
    (b.fullPlays || 0) - (a.fullPlays || 0) ||
    (b.plays || 0) - (a.plays || 0) ||
    String(a.id).localeCompare(String(b.id))
  );

  return list;
}

export function worstAspect(areas, sum, side) {
  let mx = 0, mn = Infinity;
  for (const a of areas) { if (a > mx) mx = a; if (a < mn) mn = a; }
  if (sum <= 0 || mn <= 0 || side <= 0) return Infinity;
  const s2 = sum * sum, side2 = side * side;
  return Math.max((side2 * mx) / s2, s2 / (side2 * mn));
}

export function squarify(items, W, H, minWeight = 1) {
  const total = items.reduce((s, i) => s + i.weight, 0);
  if (total <= 0 || W <= 0 || H <= 0) return { rects: [], lastRow: [] };

  const scale = (W * H) / total;
  const list = items.map(it => ({ ...it, area: it.weight * scale }));

  const rects = [];
  let x = 0, y = 0, w = W, h = H;
  let idx = 0;
  const n = list.length;
  let lastRow = [];

  while (idx < n && w > 1e-6 && h > 1e-6) {
    const side = Math.min(w, h);
    const row = [];
    const rowAreas = [];
    let rowSum = 0;
    let bestWorst = Infinity;

    while (idx < n) {
      const it = list[idx];
      // قید پایان: وزن ۱ با ردیف سنگین‌تر قاطی نمی‌شود
      if (row.length > 0 && it.weight === minWeight && row[0].weight > minWeight) break;

      const a = it.area;
      const s = rowSum + a;
      rowAreas.push(a);
      const worst = worstAspect(rowAreas, s, side);

      if (worst <= bestWorst + 1e-9) {
        row.push(it); rowSum = s; bestWorst = worst; idx++;
      } else {
        rowAreas.pop();
        break;
      }
    }

    if (row.length === 0) { row.push(list[idx]); rowSum = list[idx].area; idx++; }

    if (w >= h) {
      const colW = rowSum / h;
      let cy = y;
      for (const it of row) {
        const ch = it.area / colW;
        rects.push({ item: it, x, y: cy, w: colW, h: ch });
        cy += ch;
      }
      x += colW; w -= colW;
    } else {
      const rowH = rowSum / w;
      let cx = x;
      for (const it of row) {
        const cw = it.area / rowH;
        rects.push({ item: it, x: cx, y, w: cw, h: rowH });
        cx += cw;
      }
      y += rowH; h -= rowH;
    }

    lastRow = row.map(r => r.weight);
  }

  return { rects, lastRow };
}
