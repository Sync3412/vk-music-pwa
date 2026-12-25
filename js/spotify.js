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

/* ------------------------------------------------------------------ */
/*  Spotify account import: Authorization Code + PKCE, liked tracks,   */
/*  playlists. Token exchange and Web API calls go straight from the   */
/*  browser (accounts.spotify.com echoes the page Origin in CORS).     */
/* ------------------------------------------------------------------ */

export const SPOTIFY_AUTH_URL = 'https://accounts.spotify.com/authorize';
export const SPOTIFY_TOKEN_URL = 'https://accounts.spotify.com/api/token';
export const SPOTIFY_API_BASE = 'https://api.spotify.com/v1';
export const SPOTIFY_SCOPES =
  'user-library-read playlist-read-private playlist-read-collaborative user-read-private';
export const SPOTIFY_PENDING_KEY = 'vkmu_spotify_oauth_v1';
export const SPOTIFY_PENDING_TTL_MS = 10 * 60 * 1000;
export const SPOTIFY_LIKED_PAGE = 50;
export const SPOTIFY_PLAYLIST_PAGE = 50;
export const SPOTIFY_PLAYLIST_ITEM_PAGE = 100;
export const SPOTIFY_MAX_LIKED = 10000;
export const SPOTIFY_MAX_PLAYLISTS = 200;
export const SPOTIFY_MAX_PLAYLIST_TRACKS = 5000;
const SPOTIFY_MAX_ATTEMPTS = 6;

function spotifyDefaultStorage() {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

function base64Url(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  const b64 =
    typeof btoa === 'function' ? btoa(bin) : Buffer.from(bytes).toString('base64');
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

/** RFC 7636 code_verifier: 43 chars of base64url for 32 random bytes. */
export function randomSpotifyVerifier(bytes = 32) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return base64Url(buf);
}

export function randomSpotifyState(bytes = 16) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return base64Url(buf);
}

export async function pkceChallenge(verifier) {
  const data = new TextEncoder().encode(String(verifier || ''));
  const digest = await crypto.subtle.digest('SHA-256', data);
  return base64Url(new Uint8Array(digest));
}

/** Redirect URI must be registered verbatim in the Spotify app dashboard. */
export function spotifyRedirectUri(loc = typeof location !== 'undefined' ? location : null) {
  if (!loc || !loc.origin || loc.origin === 'null') return '';
  return `${loc.origin}${loc.pathname || '/'}`;
}

export async function buildSpotifyAuthUrl({
  clientId,
  redirectUri,
  state,
  verifier,
  scope = SPOTIFY_SCOPES,
} = {}) {
  const cid = String(clientId || '').trim();
  const uri = String(redirectUri || '').trim();
  const st = String(state || '').trim();
  const ver = String(verifier || '').trim();
  if (!cid) throw new Error('Не указан Spotify Client ID');
  if (!uri) throw new Error('Не определён redirect URI');
  if (!st) throw new Error('Не сгенерирован state');
  if (!ver) throw new Error('Не сгенерирован code_verifier');
  const url = new URL(SPOTIFY_AUTH_URL);
  url.searchParams.set('client_id', cid);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('redirect_uri', uri);
  url.searchParams.set('scope', scope);
  url.searchParams.set('state', st);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('code_challenge', await pkceChallenge(ver));
  return url.toString();
}

export function loadSpotifyPending(storage = spotifyDefaultStorage()) {
  if (!storage || typeof storage.getItem !== 'function') return null;
  try {
    const raw = storage.getItem(SPOTIFY_PENDING_KEY);
    if (!raw) return null;
    const pending = JSON.parse(raw);
    if (
      !pending ||
      typeof pending !== 'object' ||
      !pending.state ||
      !pending.verifier ||
      !pending.redirectUri ||
      !pending.clientId
    ) {
      return null;
    }
    return pending;
  } catch {
    return null;
  }
}

export function clearSpotifyPending(storage = spotifyDefaultStorage()) {
  try {
    if (storage && typeof storage.removeItem === 'function') storage.removeItem(SPOTIFY_PENDING_KEY);
  } catch {
    // storage disabled: nothing to clear
  }
}

/** Starts the redirect flow: stores PKCE verifier + state, returns Spotify URL. */
export async function startSpotifyAuth({
  clientId,
  redirectUri,
  storage = spotifyDefaultStorage(),
  now = () => Date.now(),
} = {}) {
  const cid = String(clientId || '').trim();
  const uri = String(redirectUri || '').trim();
  if (!cid) throw new Error('Не указан Spotify Client ID');
  if (!uri) throw new Error('Не определён redirect URI (открой сайт по https или localhost)');
  if (!storage) throw new Error('localStorage недоступен — вход невозможен');
  const verifier = randomSpotifyVerifier();
  const state = randomSpotifyState();
  const url = await buildSpotifyAuthUrl({ clientId: cid, redirectUri: uri, state, verifier });
  try {
    storage.setItem(
      SPOTIFY_PENDING_KEY,
      JSON.stringify({ v: 1, clientId: cid, redirectUri: uri, state, verifier, createdAt: now() })
    );
  } catch {
    throw new Error('Не удалось сохранить состояние входа в localStorage');
  }
  return url;
}

/** Accepts a full callback URL (pasted from Safari) or a bare query string. */
export function parseSpotifyCallbackInput(input) {
  const text = String(input || '').trim();
  const out = { code: '', state: '', error: '', errorDescription: '' };
  if (!text) return out;
  let query = '';
  try {
    if (/^https?:\/\//i.test(text)) {
      const u = new URL(text);
      query = u.search || '';
      if (!query && u.hash && u.hash.includes('=')) query = u.hash.slice(1);
    } else if (text.includes('?')) {
      query = text.slice(text.indexOf('?') + 1);
      if (query.includes('#')) query = query.slice(0, query.indexOf('#'));
    } else {
      query = text.replace(/^#/, '');
    }
  } catch {
    query = '';
  }
  const params = new URLSearchParams(query);
  out.code = params.get('code') || '';
  out.state = params.get('state') || '';
  out.error = params.get('error') || '';
  out.errorDescription = params.get('error_description') || '';
  return out;
}

function stateEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Exchanges ?code for tokens using the stored PKCE pending state. */
export async function completeSpotifyAuth({
  input,
  storage = spotifyDefaultStorage(),
  fetchImpl = fetch,
  now = () => Date.now(),
} = {}) {
  const cb = parseSpotifyCallbackInput(input);
  if (cb.error) {
    clearSpotifyPending(storage);
    const detail = cb.errorDescription || cb.error;
    const suffix = cb.error === 'access_denied' ? ' (доступ отклонён)' : '';
    throw new Error(`Spotify отказал во входе: ${detail}${suffix}`);
  }
  if (!cb.code || !cb.state) {
    throw new Error('В ссылке нет code/state — скопируй адрес страницы целиком после входа в Spotify');
  }
  const pending = loadSpotifyPending(storage);
  if (!pending) {
    throw new Error('Сессия входа не найдена или уже использована — нажми «Войти через Spotify» ещё раз');
  }
  const created = Number(pending.createdAt) || 0;
  if (created && now() - created > SPOTIFY_PENDING_TTL_MS) {
    clearSpotifyPending(storage);
    throw new Error('Сессия входа истекла (10 минут) — нажми «Войти через Spotify» ещё раз');
  }
  if (!stateEqual(pending.state, cb.state)) {
    clearSpotifyPending(storage);
    throw new Error('state не совпал — попробуй войти заново');
  }
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code: cb.code,
    redirect_uri: pending.redirectUri,
    client_id: pending.clientId,
    code_verifier: pending.verifier,
  });
  let res;
  try {
    res = await fetchImpl(SPOTIFY_TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: body.toString(),
    });
  } catch (e) {
    throw new Error('Spotify: сеть недоступна при обмене кода — ' + (e && e.message ? e.message : String(e)));
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok || !data || !data.access_token) {
    clearSpotifyPending(storage);
    const detail = (data && (data.error_description || data.error)) || `HTTP ${res.status}`;
    const err = new Error('Spotify не принял код входа: ' + detail);
    err.status = res.status;
    throw err;
  }
  clearSpotifyPending(storage);
  return {
    accessToken: String(data.access_token),
    refreshToken: String(data.refresh_token || ''),
    expiresAt: now() + (Number(data.expires_in) || 3600) * 1000,
    scope: String(data.scope || ''),
  };
}

/** Refreshes an access token (PKCE public client: no secret, only client_id). */
export async function refreshSpotifyToken({
  clientId,
  refreshToken,
  fetchImpl = fetch,
  now = () => Date.now(),
} = {}) {
  const cid = String(clientId || '').trim();
  const rt = String(refreshToken || '').trim();
  if (!cid) throw new Error('Не указан Spotify Client ID');
  if (!rt) {
    const err = new Error('Сессия Spotify истекла — войди заново');
    err.status = 401;
    throw err;
  }
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: rt,
    client_id: cid,
  });
  let res;
  try {
    res = await fetchImpl(SPOTIFY_TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: body.toString(),
    });
  } catch (e) {
    throw new Error('Spotify: сеть недоступна при обновлении токена — ' + (e && e.message ? e.message : String(e)));
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok || !data || !data.access_token) {
    const detail = (data && (data.error_description || data.error)) || `HTTP ${res.status}`;
    const err = new Error('Spotify не обновил токен: ' + detail);
    err.status = res.status;
    throw err;
  }
  return {
    accessToken: String(data.access_token),
    refreshToken: String(data.refresh_token || rt),
    expiresAt: now() + (Number(data.expires_in) || 3600) * 1000,
    scope: String(data.scope || ''),
  };
}

function spotifyImageUrl(images) {
  if (!Array.isArray(images)) return '';
  let best = null;
  let bestScore = -1;
  for (const img of images) {
    if (!img || !img.url) continue;
    const w = Number(img.width) || 0;
    const h = Number(img.height) || 0;
    const score = w * h || w || h || 1;
    if (score > bestScore) {
      best = img;
      bestScore = score;
    }
  }
  return best ? String(best.url) : '';
}

/** Convert a Spotify Web API track object to the app catalog track shape. */
export function trackFromSpotifyApi(raw) {
  if (!raw || typeof raw !== 'object' || raw.is_local) return null;
  if (raw.type === 'episode' || raw.type === 'local') return null;
  const id = String(raw.id || '');
  if (!SPOTIFY_ID_RE.test(id)) return null;
  const title = String(raw.name || '').trim();
  if (!title) return null;
  const album = raw.album && typeof raw.album === 'object' ? raw.album : {};
  const artists = Array.isArray(raw.artists)
    ? raw.artists
        .map((a) => (a && a.name) || '')
        .filter(Boolean)
        .join(', ')
    : '';
  const permalink =
    raw.external_urls && raw.external_urls.spotify
      ? String(raw.external_urls.spotify)
      : `https://open.spotify.com/track/${id}`;
  const track = trackFromSpotify({
    providerId: id,
    title,
    artist: artists || 'Spotify',
    album: album.name || '',
    durationMs: Number(raw.duration_ms) || 0,
    cover: spotifyImageUrl(album.images),
    permalink,
  });
  if (raw.explicit) track.metrics = { ...(track.metrics || {}), explicit: true };
  return track;
}

/** Entry from GET /playlists/{id}/items: new `item`, or legacy `track`. */
export function trackFromSpotifyPlaylistEntry(entry) {
  if (!entry || typeof entry !== 'object' || entry.is_local) return null;
  const raw = entry.item || entry.track || null;
  if (!raw || typeof raw !== 'object' || raw.is_local) return null;
  return trackFromSpotifyApi(raw);
}

/**
 * Imports the whole Spotify library: profile, saved ("liked") tracks and the
 * user's playlists. Returns the same shape as importYandex():
 *   { profile, playlists: [{ id, source: 'spotify', sourceId, title, cover, trackIds }], tracks }
 */
export async function importSpotifyAccount({
  clientId,
  accessToken = '',
  refreshToken = '',
  expiresAt = 0,
  fetchImpl = fetch,
  log = () => {},
  onToken = null,
  now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  const cid = String(clientId || '').trim();
  if (!cid) throw new Error('Не указан Spotify Client ID');
  let tok = {
    accessToken: String(accessToken || ''),
    refreshToken: String(refreshToken || ''),
    expiresAt: Number(expiresAt) || 0,
  };
  if (!tok.accessToken && !tok.refreshToken) {
    const err = new Error('Нет токена Spotify — войди в аккаунт');
    err.status = 401;
    throw err;
  }
  const refresh = async () => {
    let next;
    try {
      next = await refreshSpotifyToken({
        clientId: cid,
        refreshToken: tok.refreshToken,
        fetchImpl,
        now,
      });
    } catch (e) {
      if (e && (e.status === 400 || e.status === 401 || !tok.refreshToken)) {
        const err = new Error('Сессия Spotify истекла — войди заново');
        err.status = 401;
        throw err;
      }
      throw e;
    }
    tok = {
      accessToken: next.accessToken,
      refreshToken: next.refreshToken || tok.refreshToken,
      expiresAt: next.expiresAt,
    };
    if (typeof onToken === 'function') {
      try {
        onToken({ ...tok, scope: next.scope || '' });
      } catch {
        // persistence callback must not abort the import
      }
    }
  };
  const getJson = async (path) => {
    let refreshed = false;
    const url = `${SPOTIFY_API_BASE}${path}`;
    for (let attempt = 0; attempt < SPOTIFY_MAX_ATTEMPTS; attempt++) {
      if (tok.expiresAt && now() >= tok.expiresAt - 30000 && !refreshed) {
        await refresh();
        refreshed = true;
      }
      let res;
      try {
        res = await fetchImpl(url, {
          method: 'GET',
          headers: { authorization: `Bearer ${tok.accessToken}`, accept: 'application/json' },
        });
      } catch (e) {
        throw new Error('Spotify: сеть недоступна — ' + (e && e.message ? e.message : String(e)));
      }
      if (res.status === 401 && !refreshed && tok.refreshToken) {
        await refresh();
        refreshed = true;
        continue;
      }
      if (res.status === 429) {
        if (attempt === SPOTIFY_MAX_ATTEMPTS - 1) break;
        const ra = Number(res.headers && res.headers.get ? res.headers.get('retry-after') : 0) || 1;
        const waitMs = Math.min(60, Math.max(1, ra)) * 1000;
        log(`Spotify: лимит запросов, жду ${Math.round(waitMs / 1000)} с…`);
        await sleep(waitMs);
        continue;
      }
      let data = null;
      try {
        data = await res.json();
      } catch {
        data = null;
      }
      if (!res.ok) {
        const msg =
          data && data.error
            ? typeof data.error === 'string'
              ? data.error
              : data.error.message || ''
            : '';
        const err = new Error(`Spotify API ${res.status}${msg ? ': ' + msg : ''}`);
        err.status = res.status;
        throw err;
      }
      return data;
    }
    const err = new Error('Spotify API: не удалось выполнить запрос после повторов');
    err.status = 429;
    throw err;
  };
  const fetchPaged = async (pathBase, pageSize, onPage) => {
    let offset = 0;
    let total = Infinity;
    for (let guard = 0; guard < 500; guard++) {
      if (offset >= total) break;
      const sep = pathBase.includes('?') ? '&' : '?';
      const page = await getJson(`${pathBase}${sep}limit=${pageSize}&offset=${offset}`);
      const items = page && Array.isArray(page.items) ? page.items : [];
      const declared = Number(page && page.total);
      if (Number.isFinite(declared) && declared >= 0) total = declared;
      else if (!(page && page.next)) total = offset + items.length;
      if (!items.length) break;
      const keepGoing = onPage(items, page);
      offset += items.length;
      if (keepGoing === false) break;
    }
  };

  const started = Date.now();
  const me = await getJson('/me');
  const uid = String((me && me.id) || '');
  if (!uid) throw new Error('Spotify не вернул профиль пользователя');
  const displayName = String((me && (me.display_name || me.displayName)) || uid);
  log(`Spotify: профиль ${displayName}`);

  const trackMap = new Map();
  const playlists = [];
  const addTrack = (track, sourceLiked = false) => {
    if (!track || !track.id) return null;
    const prev = trackMap.get(track.id);
    const merged = prev
      ? {
          ...prev,
          ...track,
          metrics: { ...(prev.metrics || {}), ...(track.metrics || {}) },
        }
      : { ...track, metrics: { ...(track.metrics || {}) } };
    if (sourceLiked) merged.metrics = { ...merged.metrics, sourceLiked: true };
    trackMap.set(track.id, merged);
    return merged;
  };

  const likedIds = [];
  const likedSeen = new Set();
  let likedCover = '';
  const tLiked = Date.now();
  await fetchPaged('/me/tracks', SPOTIFY_LIKED_PAGE, (items) => {
    for (const entry of items) {
      if (likedIds.length >= SPOTIFY_MAX_LIKED) return false;
      const raw = entry && entry.track ? entry.track : entry && entry.item ? entry.item : entry;
      const track = trackFromSpotifyApi(raw);
      if (!track || likedSeen.has(track.id)) continue;
      likedSeen.add(track.id);
      likedIds.push(track.id);
      addTrack(track, true);
      if (!likedCover && track.cover) likedCover = track.cover;
    }
    return likedIds.length < SPOTIFY_MAX_LIKED;
  });
  if (likedIds.length) {
    log(`Spotify: ${likedIds.length} треков в «Мне нравится» за ${Date.now() - tLiked} мс`);
    playlists.push({
      id: `sp:liked:${uid}`,
      source: 'spotify',
      sourceId: `liked:${uid}`,
      title: 'Spotify — Мне нравится',
      cover: likedCover,
      trackIds: likedIds.slice(),
    });
  } else {
    log('Spotify: «Мне нравится» пусто');
  }

  const list = [];
  const tList = Date.now();
  try {
    await fetchPaged('/me/playlists', SPOTIFY_PLAYLIST_PAGE, (items) => {
      for (const p of items) {
        if (list.length >= SPOTIFY_MAX_PLAYLISTS) break;
        if (p && p.id) list.push(p);
      }
      return list.length < SPOTIFY_MAX_PLAYLISTS;
    });
    log(`Spotify: ${list.length} плейлистов за ${Date.now() - tList} мс`);
  } catch (e) {
    log(`Spotify /me/playlists: ${e.message}`);
  }

  let processed = 0;
  for (const p of list) {
    if (processed >= SPOTIFY_MAX_PLAYLISTS) break;
    const title = String(p.name || 'Плейлист').trim() || 'Плейлист';
    const tPl = Date.now();
    const ids = [];
    const seen = new Set();
    let firstCover = '';
    const base = `/playlists/${encodeURIComponent(p.id)}/items`;
    const readItems = async (pathBase) => {
      await fetchPaged(pathBase, SPOTIFY_PLAYLIST_ITEM_PAGE, (items) => {
        for (const entry of items) {
          if (ids.length >= SPOTIFY_MAX_PLAYLIST_TRACKS) return false;
          const track = trackFromSpotifyPlaylistEntry(entry);
          if (!track || seen.has(track.id)) continue;
          seen.add(track.id);
          ids.push(track.id);
          addTrack(track);
          if (!firstCover && track.cover) firstCover = track.cover;
        }
        return ids.length < SPOTIFY_MAX_PLAYLIST_TRACKS;
      });
    };
    try {
      await readItems(base);
    } catch (e) {
      // Followed/editorial playlists can refuse item reads; try the legacy
      // /tracks endpoint once, then skip this playlist and keep the rest.
      if (!ids.length && e && (e.status === 404 || e.status === 400 || e.status === 403)) {
        try {
          await readItems(`/playlists/${encodeURIComponent(p.id)}/tracks`);
        } catch (e2) {
          log(`Spotify плейлист «${title}»: пропущен — ${e2.message}`);
          continue;
        }
      } else if (!ids.length) {
        log(`Spotify плейлист «${title}»: пропущен — ${e.message}`);
        continue;
      }
    }
    if (!ids.length) continue;
    processed++;
    const cover = spotifyImageUrl(p.images) || firstCover || '';
    playlists.push({
      id: `sp:${uid}:${p.id}`,
      source: 'spotify',
      sourceId: String(p.id),
      title: `Spotify — ${title}`,
      cover,
      trackIds: ids,
    });
    log(`Spotify плейлист «${title}»: ${ids.length} треков за ${Date.now() - tPl} мс`);
  }

  if (!playlists.length) {
    throw new Error('Spotify не вернул ни одного трека — проверь, что в аккаунте есть любимые треки или плейлисты');
  }
  log(`Spotify: итого ${trackMap.size} уникальных треков, ${playlists.length} плейлистов за ${Date.now() - started} мс`);
  return {
    profile: { id: uid, name: displayName, login: displayName },
    playlists,
    tracks: [...trackMap.values()],
  };
}
