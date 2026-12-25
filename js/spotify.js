// Spotify track import. The worker's /sp/track endpoint resolves a link to
// metadata via the Spotify embed page; when an older proxy does not have that
// route (or Spotify refuses the embed), the client falls back to Spotify's
// public oEmbed (title + cover) and iTunes Search (artist, album, duration).
import { titleScore, artistScore } from './score.js';

const SPOTIFY_ID_RE = /^[A-Za-z0-9]{22}$/;
const SPOTIFY_URL_RE = /(?:spotify:track:|open\.spotify\.com\/(?:intl-[a-z]{2}\/)?track\/)([A-Za-z0-9]{22})/i;
const ITUNES_TIMEOUT_MS = 8000;

/** Extract the 22-character track id from a link, URI or bare id. */
export function spotifyTrackId(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  if (SPOTIFY_ID_RE.test(text)) return text;
  const m = text.match(SPOTIFY_URL_RE);
  if (m) return m[1];
  try {
    const u = new URL(text);
    if (/(^|\.)spotify\.com$/i.test(u.hostname)) {
      const parts = u.pathname.split('/').filter(Boolean);
      const at = parts.indexOf('track');
      const id = at >= 0 ? parts[at + 1] : '';
      if (SPOTIFY_ID_RE.test(id || '')) return id;
    }
  } catch {
    // not a URL
  }
  return '';
}

function cleanTitle(value) {
  return String(value || '')
    .replace(/\s*-\s*(?:Single|EP|Album)\s*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function withTimeout(promise, ms, fallback) {
  let timer = null;
  return Promise.race([
    Promise.resolve(promise).catch(() => fallback),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(fallback), ms);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function fetchJson(url, timeoutMs = ITUNES_TIMEOUT_MS) {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: controller ? controller.signal : undefined,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function spotifyOEmbed(id) {
  const trackUrl = `https://open.spotify.com/track/${id}`;
  const data = await fetchJson(
    `https://open.spotify.com/oembed?url=${encodeURIComponent(trackUrl)}`
  );
  if (!data || typeof data !== 'object' || !data.title) throw new Error('oembed: пустой ответ');
  return {
    title: cleanTitle(data.title),
    cover: String(data.thumbnail_url || ''),
  };
}

function pickItunesMatch(title, artist, list) {
  const rows = Array.isArray(list) ? list : [];
  let best = null;
  for (const r of rows) {
    if (!r || !r.trackName) continue;
    const t = titleScore(title, r.trackName);
    if (t < 0.5) continue;
    const a = artist ? artistScore(artist, r.artistName || '') : 0;
    const score = artist ? t * 0.7 + a * 0.3 : t;
    if (!best || score > best.score) best = { row: r, score };
  }
  return best ? best.row : null;
}

async function itunesLookup(title, artist) {
  const term = [title, artist].filter(Boolean).join(' ');
  const url = `https://itunes.apple.com/search?term=${encodeURIComponent(term)}&entity=song&limit=8&country=US`;
  const data = await fetchJson(url);
  const row = pickItunesMatch(title, artist, data && data.results);
  if (!row) return null;
  const art = String(row.artworkUrl100 || row.artworkUrl60 || '').replace(/\/\d+x\d+bb\./, '/600x600bb.');
  return {
    artist: String(row.artistName || ''),
    album: String(row.collectionName || '').replace(/\s*-\s*Single\s*$/i, ''),
    durationMs: Number(row.trackTimeMillis) || 0,
    cover: art || '',
  };
}

/** Merge worker metadata with the client fallbacks; never returns empty fields. */
export function mergeSpotifyMeta(primary, fallback, id) {
  const a = primary && typeof primary === 'object' ? primary : {};
  const b = fallback && typeof fallback === 'object' ? fallback : {};
  const title = cleanTitle(a.title || b.title || '');
  const artist = String(a.artist || b.artist || '').trim();
  const dur = Number(a.durationMs) || Number(b.durationMs) || 0;
  return {
    provider: 'spotify',
    providerId: id || String(a.providerId || b.providerId || ''),
    title,
    artist: artist || 'Spotify',
    album: String(a.album || b.album || '').trim(),
    durationMs: Math.round(dur),
    cover: String(a.cover || b.cover || ''),
    permalink: `https://open.spotify.com/track/${id || a.providerId || b.providerId || ''}`,
  };
}

/** Convert resolved Spotify metadata to the app's catalog track shape. */
export function trackFromSpotify(meta) {
  const id = String((meta && (meta.providerId || meta.id)) || '');
  const title = cleanTitle(meta && meta.title) || 'Без названия';
  const artist = String((meta && meta.artist) || '').trim() || 'Spotify';
  const durationMs = Math.round(Number(meta && meta.durationMs) || 0);
  return {
    id: `spotify:${id}`,
    source: 'spotify',
    sourceKey: id,
    providerId: id,
    title,
    artist,
    album: String((meta && meta.album) || ''),
    durationMs,
    cover: String((meta && meta.cover) || ''),
    permalink: String((meta && meta.permalink) || `https://open.spotify.com/track/${id}`),
    preview: false,
  };
}

/**
 * Resolve a Spotify link/URI/id to track metadata. Tries the proxy route
 * first, then oEmbed + iTunes Search directly from the browser.
 */
export async function fetchSpotifyMeta(input, { api = null } = {}) {
  const id = spotifyTrackId(input);
  if (!id) throw new Error('не похоже на ссылку Spotify (нужен /track/…)');
  let primary = null;
  if (api && typeof api.spotifyTrack === 'function') {
    primary = await withTimeout(api.spotifyTrack(id), 9000, null);
    if (primary && primary.title) primary.providerId = primary.providerId || id;
  }
  let fallback = null;
  if (!primary || !primary.title || !primary.artist || !primary.durationMs) {
    let oembed = null;
    try {
      oembed = await spotifyOEmbed(id);
    } catch {
      oembed = null;
    }
    if (oembed && oembed.title) {
      let itunes = null;
      try {
        itunes = await itunesLookup(oembed.title, primary && primary.artist ? primary.artist : '');
      } catch {
        itunes = null;
      }
      fallback = {
        ...(itunes || {}),
        title: oembed.title,
        cover: (itunes && itunes.cover) || oembed.cover || '',
      };
    }
  }
  const meta = mergeSpotifyMeta(primary, fallback, id);
  if (!meta.title) throw new Error('не удалось получить название трека из Spotify');
  return meta;
}
