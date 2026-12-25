// Pure helpers for the track download flow: filename safety, container
// extension from the served MIME type, and progress formatting.

export function sanitizeFilenamePart(value, maxLen = 80) {
  let out = String(value ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[. ]+|[. ]+$/g, '');
  if (out.length > maxLen) out = out.slice(0, maxLen).trim();
  return out;
}

export function extensionForMime(mime, provider = '') {
  const m = String(mime || '')
    .toLowerCase()
    .split(';')[0]
    .trim();
  if (m === 'audio/mpeg' || m === 'audio/mp3') return 'mp3';
  if (m === 'audio/flac' || m === 'audio/x-flac') return 'flac';
  if (m === 'audio/mp4' || m === 'audio/x-m4a' || m === 'audio/aac') return 'm4a';
  if (m === 'audio/webm') return 'webm';
  if (m === 'audio/ogg' || m === 'audio/opus') return 'opus';
  if (m === 'audio/wav' || m === 'audio/x-wav') return 'wav';
  return provider === 'youtube' ? 'm4a' : 'mp3';
}

export function buildFilename(track, ext) {
  const artist = sanitizeFilenamePart(track && track.artist, 60);
  const title = sanitizeFilenamePart(track && track.title, 90) || 'track';
  const base = (artist ? `${artist} - ${title}` : title).slice(0, 150).trim() || 'track';
  const clean = String(ext || '')
    .replace(/[^a-z0-9]/gi, '')
    .toLowerCase();
  return `${base}.${clean || 'mp3'}`;
}

export function formatBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return `${n} Б`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} КБ`;
  return `${(n / (1024 * 1024)).toFixed(1).replace('.', ',')} МБ`;
}

export function progressLabel(loaded, total) {
  const got = Math.max(0, Number(loaded) || 0);
  const all = Math.max(0, Number(total) || 0);
  if (all > 0) {
    const pct = Math.min(99, Math.max(0, Math.floor((got / all) * 100)));
    return `${pct}% · ${formatBytes(got)}`;
  }
  return formatBytes(got);
}

function hasId(setLike, id) {
  if (!setLike) return false;
  if (typeof setLike.has === 'function') return setLike.has(id);
  if (Array.isArray(setLike)) return setLike.includes(id);
  return false;
}

/**
 * Splits a playlist into tracks still needing a download and how many were
 * already stored locally. Duplicate ids inside one playlist are collapsed.
 */
export function partitionDownloads(tracks = [], downloadedIds = null) {
  const seen = new Set();
  const queue = [];
  let skipped = 0;
  for (const t of Array.isArray(tracks) ? tracks : []) {
    if (!t || !t.id) continue;
    const id = String(t.id);
    if (seen.has(id)) continue;
    seen.add(id);
    if (hasId(downloadedIds, id)) skipped++;
    else queue.push(t);
  }
  return { queue, skipped };
}

export function batchSummary({ ok = 0, failed = 0, skipped = 0, cancelled = false, total = 0 } = {}) {
  if (cancelled) return `Отменено: скачано ${ok} из ${total}`;
  const parts = [`скачано ${ok}`];
  if (skipped) parts.push(`уже были ${skipped}`);
  if (failed) parts.push(`ошибок ${failed}`);
  return parts.join(', ');
}

function parseByteRangeSpec(value) {
  const m = String(value || '')
    .trim()
    .match(/^(\d+)(?:@(\d+))?$/);
  if (!m) return null;
  return { length: Number(m[1]), offset: m[2] !== undefined ? Number(m[2]) : null };
}

function resolvePlaylistUri(uri, baseUrl) {
  const raw = String(uri || '').trim();
  if (!raw) return '';
  if (!baseUrl) return raw;
  try {
    return new URL(raw, baseUrl).href;
  } catch {
    return raw;
  }
}

/**
 * Parses an HLS media playlist (the Worker rewrites every URI to /sc/seg).
 * Returns init segments from EXT-X-MAP (fMP4), media segments with optional
 * byte ranges, and whether the stream is encrypted or actually a master
 * playlist. SoundCloud serves VOD playlists, so EXT-X-MEDIA-SEQUENCE is unused.
 */
export function parseHlsMediaPlaylist(text, baseUrl = '') {
  const lines = String(text || '').split(/\r?\n/);
  const init = [];
  const segments = [];
  const ends = new Map();
  let pendingRange = null;
  let encrypted = false;
  let master = false;
  let durationSec = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#')) {
      if (line.startsWith('#EXT-X-STREAM-INF')) {
        master = true;
        continue;
      }
      if (line.startsWith('#EXT-X-KEY:')) {
        const method = (line.match(/METHOD=([^,\s]+)/i) || [])[1] || '';
        if (method && method.toUpperCase() !== 'NONE') encrypted = true;
        continue;
      }
      if (line.startsWith('#EXT-X-MAP:')) {
        const uri = (line.match(/URI="([^"]+)"/) || [])[1];
        if (uri) {
          const url = resolvePlaylistUri(uri, baseUrl);
          const spec = parseByteRangeSpec((line.match(/BYTERANGE="([^"]+)"/) || [])[1] || '');
          const entry = { url };
          if (spec) {
            const start = spec.offset != null ? spec.offset : 0;
            entry.range = { start, end: start + spec.length - 1 };
          }
          init.push(entry);
        }
        continue;
      }
      if (line.startsWith('#EXT-X-BYTERANGE:')) {
        const spec = parseByteRangeSpec(line.slice(line.indexOf(':') + 1));
        if (spec) pendingRange = spec;
        continue;
      }
      if (line.startsWith('#EXTINF:')) {
        const n = parseFloat(line.slice(line.indexOf(':') + 1));
        if (Number.isFinite(n) && n > 0) durationSec += n;
      }
      continue;
    }
    if (master) continue;
    const url = resolvePlaylistUri(line, baseUrl);
    if (!url) continue;
    const entry = { url };
    if (pendingRange) {
      const start = pendingRange.offset != null ? pendingRange.offset : ends.get(url) || 0;
      entry.range = { start, end: start + pendingRange.length - 1 };
      ends.set(url, start + pendingRange.length);
      pendingRange = null;
    }
    segments.push(entry);
  }
  return { init, segments, encrypted, master, durationSec };
}

/**
 * Picks the container a concatenated HLS download should be stored as.
 * fMP4 (EXT-X-MAP or styp/moof boxes) needs init + fragments concatenated and
 * plays as .m4a; MP3 and raw ADTS AAC segments concatenate directly; MPEG-TS
 * segments stay .ts.
 */
export function hlsOutputFormat({ hasMap = false, init = null, firstSegment = null, contentType = '' } = {}) {
  const ctype = String(contentType || '')
    .toLowerCase()
    .split(';')[0]
    .trim();
  const initBytes = init instanceof Uint8Array ? init : null;
  const first = firstSegment instanceof Uint8Array ? firstSegment : null;
  const atomAt4 = (bytes) =>
    bytes && bytes.length >= 8 ? String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]) : '';
  if (hasMap) return { mime: 'audio/mp4', ext: 'm4a' };
  const atom = atomAt4(first) || atomAt4(initBytes);
  if (atom === 'ftyp' || atom === 'styp' || atom === 'moof' || atom === 'moov') {
    return { mime: 'audio/mp4', ext: 'm4a' };
  }
  if (first && first.length >= 3 && first[0] === 0x49 && first[1] === 0x44 && first[2] === 0x33) {
    return { mime: 'audio/mpeg', ext: 'mp3' };
  }
  if (first && first.length >= 2 && first[0] === 0xff && (first[1] & 0xe0) === 0xe0) {
    const adts = (first[1] & 0x06) === 0;
    return adts ? { mime: 'audio/aac', ext: 'aac' } : { mime: 'audio/mpeg', ext: 'mp3' };
  }
  if (first && first.length > 188 && first[0] === 0x47 && first[188] === 0x47) {
    return { mime: 'video/mp2t', ext: 'ts' };
  }
  if (ctype === 'audio/mp4' || ctype === 'audio/x-m4a') return { mime: 'audio/mp4', ext: 'm4a' };
  if (ctype === 'video/mp2t' || ctype === 'audio/mp2t') return { mime: 'video/mp2t', ext: 'ts' };
  if (ctype === 'audio/aac') return { mime: 'audio/aac', ext: 'aac' };
  return { mime: 'audio/mpeg', ext: 'mp3' };
}
