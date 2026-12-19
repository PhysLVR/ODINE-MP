/**
 * ODINE — Playlist Import / Export & Multi-Format Parser
 * Supports: ODINE JSON, M3U / M3U8, PLS, and plain text / CSV lines.
 * Matches imported entries against the user's local library by ID, filename, or artist/title.
 */

function norm(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/\.(mp3|flac|m4a|wav|ogg|opus|aac|webm)$/i, '')
    .replace(/[\(\)\[\]\{\}_\-\.\,\!\?\:\;\"\'\/\\]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function downloadFile(filename, content, mime = 'text/plain;charset=utf-8') {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function exportPlaylistJson(playlist, tracks) {
  const trackMap = new Map(tracks.map((tr) => [tr.id, tr]));
  const items = (playlist.trackIds || [])
    .map((id) => trackMap.get(id))
    .filter(Boolean)
    .map((tr) => ({
      id: tr.id,
      title: tr.title || '',
      artist: tr.artist || '',
      album: tr.album || '',
      duration: Math.round(tr.duration || 0),
      fileName: tr.fileName || ''
    }));
  const payload = {
    format: 'odine-playlist',
    version: 1,
    name: playlist.name || 'Playlist',
    exportedAt: new Date().toISOString(),
    tracks: items
  };
  const safeName = (playlist.name || 'playlist').replace(/[<>:"/\\|?*]+/g, '_');
  downloadFile(`${safeName}.json`, JSON.stringify(payload, null, 2), 'application/json;charset=utf-8');
}

export function exportPlaylistM3u8(playlist, tracks) {
  const trackMap = new Map(tracks.map((tr) => [tr.id, tr]));
  const lines = ['#EXTM3U', `#PLAYLIST:${playlist.name || 'Playlist'}`];
  for (const id of (playlist.trackIds || [])) {
    const tr = trackMap.get(id);
    if (!tr) continue;
    const dur = Math.round(tr.duration || -1);
    const label = [tr.artist, tr.title].filter(Boolean).join(' - ') || tr.fileName || tr.id;
    lines.push(`#EXTINF:${dur},${label}`);
    lines.push(tr.fileName || `${label}.mp3`);
  }
  const safeName = (playlist.name || 'playlist').replace(/[<>:"/\\|?*]+/g, '_');
  downloadFile(`${safeName}.m3u8`, lines.join('\n'), 'application/vnd.apple.mpegurl;charset=utf-8');
}

function parseEntryLine(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const base = s.split(/[\\/]/).pop() || s;
  const clean = base.replace(/\.(mp3|flac|m4a|wav|ogg|opus|aac|webm)$/i, '').trim();
  const dashIdx = clean.indexOf(' - ');
  if (dashIdx > 0) {
    return {
      artist: clean.slice(0, dashIdx).trim(),
      title: clean.slice(dashIdx + 3).trim(),
      fileName: base
    };
  }
  return { artist: '', title: clean, fileName: base };
}

export function parsePlaylistText(rawText, fallbackName = 'Imported Playlist') {
  const text = String(rawText || '').replace(/^\uFEFF/, '').trim();
  if (!text) return { name: fallbackName, entries: [] };

  // 1. JSON (ODINE or generic array of track objects / strings)
  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      const data = JSON.parse(text);
      const list = Array.isArray(data) ? data : (data.tracks || data.items || []);
      const name = (!Array.isArray(data) && (data.name || data.title)) ? String(data.name || data.title).trim() : fallbackName;
      const entries = list.map((it) => {
        if (typeof it === 'string') return parseEntryLine(it);
        if (it && typeof it === 'object') {
          return {
            id: it.id || '',
            artist: it.artist || '',
            title: it.title || '',
            fileName: it.fileName || it.filename || it.path || ''
          };
        }
        return null;
      }).filter(Boolean);
      return { name, entries };
    } catch {
      // Fall through to text parsers
    }
  }

  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

  // 2. M3U / M3U8
  if (lines.some((l) => l.startsWith('#EXTM3U') || l.startsWith('#EXTINF'))) {
    let name = fallbackName;
    const entries = [];
    let pendingMeta = null;
    for (const line of lines) {
      if (line.startsWith('#PLAYLIST:')) {
        name = line.slice(10).trim() || name;
      } else if (line.startsWith('#EXTINF:')) {
        const comma = line.indexOf(',');
        const label = comma >= 0 ? line.slice(comma + 1).trim() : '';
        pendingMeta = parseEntryLine(label);
      } else if (!line.startsWith('#')) {
        const fileEntry = parseEntryLine(line);
        if (pendingMeta) {
          entries.push({
            artist: pendingMeta.artist || fileEntry?.artist || '',
            title: pendingMeta.title || fileEntry?.title || '',
            fileName: fileEntry?.fileName || ''
          });
          pendingMeta = null;
        } else if (fileEntry) {
          entries.push(fileEntry);
        }
      }
    }
    return { name, entries };
  }

  // 3. PLS
  if (lines[0]?.toLowerCase() === '[playlist]') {
    const map = new Map();
    for (const line of lines) {
      const m = line.match(/^(File|Title)(\d+)=(.+)$/i);
      if (!m) continue;
      const key = m[1].toLowerCase();
      const idx = m[2];
      const val = m[3].trim();
      if (!map.has(idx)) map.set(idx, {});
      map.get(idx)[key] = val;
    }
    const entries = Array.from(map.values()).map((o) => {
      const meta = o.title ? parseEntryLine(o.title) : null;
      const file = o.file ? parseEntryLine(o.file) : null;
      return {
        artist: meta?.artist || file?.artist || '',
        title: meta?.title || file?.title || '',
        fileName: file?.fileName || ''
      };
    }).filter((e) => e.title || e.fileName);
    return { name: fallbackName, entries };
  }

  // 4. Plain text / CSV lines
  const entries = [];
  for (const line of lines) {
    if (line.startsWith('#')) continue;
    // Skip obvious CSV header row
    if (/^title\s*,/i.test(line) && /artist/i.test(line)) continue;
    if (line.includes(',')) {
      const cols = line.split(',').map((c) => c.replace(/^"|"$/g, '').trim());
      if (cols.length >= 2 && cols[0] && cols[1]) {
        entries.push({ title: cols[0], artist: cols[1], fileName: cols[2] || '' });
        continue;
      }
    }
    const parsed = parseEntryLine(line);
    if (parsed) entries.push(parsed);
  }
  return { name: fallbackName, entries };
}

export function matchEntriesToLibrary(entries, tracks) {
  const byId = new Map();
  const byFile = new Map();
  const byArtistTitle = new Map();
  const byTitle = new Map();

  for (const tr of tracks) {
    byId.set(tr.id, tr.id);
    if (tr.fileName) byFile.set(norm(tr.fileName), tr.id);
    const nt = norm(tr.title);
    const na = norm(tr.artist);
    if (nt) {
      if (!byTitle.has(nt)) byTitle.set(nt, tr.id);
      if (na) byArtistTitle.set(`${na}|${nt}`, tr.id);
    }
  }

  const matchedIds = [];
  const seen = new Set();
  for (const e of entries) {
    let found = null;
    if (e.id && byId.has(e.id)) found = byId.get(e.id);
    if (!found && e.fileName) found = byFile.get(norm(e.fileName)) || null;
    const nt = norm(e.title);
    const na = norm(e.artist);
    if (!found && na && nt) found = byArtistTitle.get(`${na}|${nt}`) || null;
    if (!found && nt) found = byTitle.get(nt) || null;
    if (found && !seen.has(found)) {
      seen.add(found);
      matchedIds.push(found);
    }
  }
  return {
    trackIds: matchedIds,
    matchedCount: matchedIds.length,
    totalEntries: entries.length
  };
}
