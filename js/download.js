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
