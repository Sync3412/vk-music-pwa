// Spotify track import. The worker's /sp/track endpoint resolves a link to
// metadata via the Spotify embed page; when an older proxy does not have that
// route (or Spotify refuses the embed), the client falls back to Spotify's
// public oEmbed (title + cover) and iTunes Search (artist, album, duration).
import { titleScore, artistScore } from './score.js?v=79';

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

/* ------------------------------------------------------------------ */
/*  Spotify tokenless link import: playlist / album / artist / track   */
/*  Public links only — no sign-in, no cookies, no tokens, no Premium. */
/*  Playlists larger than 100 tracks are paged through anonymous       */
/*  web-player queries handled by the worker; other kinds come from    */
/*  Spotify's public embed pages.                                      */
/* ------------------------------------------------------------------ */
export const SPOTIFY_LINK_KINDS = ['track', 'playlist', 'album', 'artist'];
export const SPOTIFY_FREE_PLAYLIST_PAGE = 100;
export const SPOTIFY_MAX_PLAYLIST_TRACKS = 5000;
export const SPOTIFY_MAX_LINKS = 300;

const SPOTIFY_LINK_ID_RE = /^[A-Za-z0-9]{22}$/;

/** Parse a Spotify link or URI into { kind, id }; null when not recognised. */
export function parseSpotifyLink(value) {
  const text = String(value || '').trim();
  if (!text) return null;
  const uri = text.match(/^spotify:(track|playlist|album|artist):([A-Za-z0-9]{22})(?:[?#].*)?$/i);
  if (uri) return { kind: uri[1].toLowerCase(), id: uri[2] };
  let candidate = text;
  if (!/^https?:\/\//i.test(candidate)) {
    if (/^(?:open|play|embed)\.spotify\.com\//i.test(candidate)) candidate = `https://${candidate}`;
    else return null;
  }
  try {
    const u = new URL(candidate);
    if (!/(^|\.)spotify\.com$/i.test(u.hostname)) return null;
    const parts = u.pathname.split('/').filter(Boolean);
    let i = 0;
    if (/^intl-[a-z]{2}$/i.test(parts[0] || '')) i = 1;
    if (String(parts[i] || '').toLowerCase() === 'embed') i++;
    const kind = String(parts[i] || '').toLowerCase();
    const id = String(parts[i + 1] || '');
    if (!SPOTIFY_LINK_KINDS.includes(kind) || !SPOTIFY_LINK_ID_RE.test(id)) return null;
    return { kind, id };
  } catch {
    return null;
  }
}

/** Split pasted text into unique Spotify link tokens (newline/space separated). */
export function splitSpotifyLinks(text) {
  const seen = new Set();
  const out = [];
  for (const raw of String(text || '').split(/\s+/)) {
    const token = raw.trim().replace(/^[<("']+|[>)"',.;]+$/g, '');
    if (!token || seen.has(token)) continue;
    seen.add(token);
    out.push(token);
    if (out.length >= SPOTIFY_MAX_LINKS) break;
  }
  return out;
}

/** Convert a worker-parsed track to the app's catalog shape. */
export function trackFromSpotifyFree(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = spotifyTrackId(String(raw.id || raw.providerId || ''));
  if (!id) return null;
  const title = String(raw.title || '').trim();
  if (!title) return null;
  const track = trackFromSpotify({
    providerId: id,
    title,
    artist: raw.artist,
    album: raw.album,
    durationMs: raw.durationMs,
    cover: raw.cover,
    permalink: raw.permalink || `https://open.spotify.com/track/${id}`,
  });
  if (raw.explicit) track.metrics = { ...(track.metrics || {}), explicit: true };
  return track;
}

/**
 * Import one or more Spotify links without any tokens/cookies:
 * track, playlist (full length via paging), album, artist top tracks.
 * Returns the same mergeable shape as importYandex()/old account import:
 *   { playlists: [{ id, source: 'spotify', sourceId, title, cover, trackIds }], tracks, entries }
 */
export async function importSpotifyLinks(input, { api = null, log = () => {} } = {}) {
  const tokens = splitSpotifyLinks(input);
  if (!tokens.length) {
    throw new Error('Вставь хотя бы одну ссылку Spotify (плейлист, альбом, артист или трек)');
  }
  if (
    !api ||
    typeof api.spotifyLink !== 'function' ||
    typeof api.spotifyPlaylistPage !== 'function'
  ) {
    throw new Error('Прокси не поддерживает импорт Spotify по ссылкам — обнови приложение');
  }
  const started = Date.now();
  const trackMap = new Map();
  const playlists = [];
  const entries = [];
  let failedLinks = 0;
  let firstError = null;

  const addTrack = (track) => {
    if (!track || !track.id) return;
    const prev = trackMap.get(track.id);
    if (!prev) {
      trackMap.set(track.id, { ...track, metrics: { ...(track.metrics || {}) } });
      return;
    }
    trackMap.set(track.id, {
      ...prev,
      ...track,
      metrics: { ...(prev.metrics || {}), ...(track.metrics || {}) },
    });
  };

  for (const token of tokens) {
    const t0 = Date.now();
    let info;
    try {
      info = await api.spotifyLink(token);
    } catch (e) {
      failedLinks++;
      if (!firstError) firstError = e;
      log(`Spotify: ссылка пропущена — ${e && e.message ? e.message : e}`);
      continue;
    }
    if (!info || typeof info !== 'object') {
      failedLinks++;
      log('Spotify: ссылка пропущена — пустой ответ');
      continue;
    }
    const kind = SPOTIFY_LINK_KINDS.includes(String(info.kind || '')) ? String(info.kind) : 'playlist';
    const pid = String(info.id || '').trim();
    if (!SPOTIFY_LINK_ID_RE.test(pid)) {
      failedLinks++;
      log('Spotify: ссылка пропущена — не удалось определить id');
      continue;
    }
    const name = String(info.name || '').trim() || 'Spotify';
    let cover = String(info.cover || '');
    let total = Math.max(0, Number(info.total) || 0);
    const ids = [];
    const seen = new Set();
    const addItems = (items) => {
      for (const raw of Array.isArray(items) ? items : []) {
        if (ids.length >= SPOTIFY_MAX_PLAYLIST_TRACKS) break;
        const track = trackFromSpotifyFree(raw);
        if (!track || seen.has(track.id)) continue;
        seen.add(track.id);
        ids.push(track.id);
        addTrack(track);
      }
    };
    addItems(info.items);

    if (kind === 'playlist' && ids.length < SPOTIFY_MAX_PLAYLIST_TRACKS) {
      let offset = Number(info.nextOffset);
      if (!Number.isFinite(offset)) offset = (Number(info.offset) || 0) + (Array.isArray(info.items) ? info.items.length : 0);
      for (let guard = 0; guard < 100; guard++) {
        if (offset <= 0 || offset >= total || ids.length >= SPOTIFY_MAX_PLAYLIST_TRACKS) break;
        let page;
        try {
          page = await api.spotifyPlaylistPage(pid, offset, SPOTIFY_FREE_PLAYLIST_PAGE);
        } catch (e) {
          log(`Spotify «${name}»: часть треков не догрузилась — ${e && e.message ? e.message : e}`);
          break;
        }
        if (!page || typeof page !== 'object') break;
        const items = Array.isArray(page.items) ? page.items : [];
        if (!cover && page.cover) cover = String(page.cover);
        const declared = Number(page.total);
        if (Number.isFinite(declared) && declared >= 0) total = Math.round(declared);
        addItems(items);
        if (!items.length) break;
        const advanced = Number(page.nextOffset);
        const next = Number.isFinite(advanced) ? advanced : offset + items.length;
        if (next <= offset) break;
        offset = next;
      }
    }

    if (!ids.length) {
      log(`Spotify «${name}»: треков нет — пропущен`);
      continue;
    }
    const playlistId = `sp:${kind}:${pid}`;
    playlists.push({
      id: playlistId,
      source: 'spotify',
      sourceId: `${kind}:${pid}`,
      title: `Spotify — ${name}`,
      cover,
      trackIds: ids,
    });
    entries.push({ kind, id: pid, name, playlistId, count: ids.length });
    const label =
      kind === 'playlist' ? 'плейлист' : kind === 'album' ? 'альбом' : kind === 'artist' ? 'артист' : 'трек';
    log(`Spotify ${label} «${name}»: ${ids.length} треков за ${Date.now() - t0} мс`);
  }

  if (!playlists.length) {
    if (firstError) throw firstError;
    throw new Error('Spotify не вернул ни одного трека — проверь, что ссылки публичные');
  }
  log(
    `Spotify: итого ${trackMap.size} уникальных треков, ${playlists.length} плейлистов` +
      (failedLinks ? `, пропущено ссылок: ${failedLinks}` : '') +
      ` за ${Date.now() - started} мс`
  );
  return { playlists, tracks: [...trackMap.values()], entries };
}
