// Shared request handler for Cloudflare Worker and local Node dev server.
// Uses only Web-standard APIs (fetch, Request, Response) so both runtimes execute
// the exact same proxy code.

import { handleAccount } from './accounts.js';
import {
  configureVkWeb,
  handleVkQrStart,
  handleVkQrPoll,
  handleVkQrValidate,
  handleVkWebStart,
  handleVkWebStatus,
  handleVkWebComplete,
  handleVkWebOtp,
  handleVkCaptcha,
} from './vkweb.js';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const SC_API = 'https://api-v2.soundcloud.com';
// Public web client id; refreshed by scraping soundcloud.com when it stops working.
const FALLBACK_SC_CLIENT_ID = 'wWpjnJprPZHR7iMxKjkXiVEcOEGPrC6t';

const YM_CLIENT_ID = '23cabbbdc6cd418abb4b39c32c41195d';
const YM_CLIENT_SECRET = '53bc75238f0c4d08a118e51fe9203300';
const YM_OAUTH = 'https://oauth.yandex.ru';
const YM_API = 'https://api.music.yandex.net';
const YM_HEADERS = {
  'user-agent': 'Yandex-Music-API',
  'x-yandex-music-client': 'YandexMusicAndroid/24023621',
  accept: 'application/json',
};

const VK_WEB_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:153.0) Gecko/20100101 Firefox/153.0';
// Kate Mobile's own UA: tokens issued to client 2685278 only unlock the audio
// methods when the request looks like that client (same profile vk-musik-client uses).
const VK_KATE_UA = 'KateMobileAndroid/56 lite-460 (Android 4.4.2; SDK 19; x86; unknown Android SDK built for x86; en)';
// Password-grant tokens come from the VK Android app (client 2274003); retry
// audio calls with the matching client id and UA when the Kate shape fails.
const VK_ANDROID_UA =
  'VKAndroidApp/8.32-16548 (Android 11; SDK 30; arm64-v8a; Google Pixel 5; ru; 1080x2340)';
const VK_ANDROID_CLIENT_ID = '2274003';
const VK_WEB_API = 'https://api.vk.ru/method/';
const VK_KATE_API = 'https://api.vk.com/method/';
const VK_LEGACY_API = 'https://api.vk.com/method/';
const VK_KATE_VERSION = '5.131';
const VK_WEB_TOKEN_URL = 'https://login.vk.ru/?act=web_token';
// QR login state and its VK egress IP must live on one stable host. Cloudflare
// Workers egress rotates per request, so edge runtimes relay QR start/poll to
// the VPS Node relay, which talks to VK directly from a single IP.
const VK_QR_RELAY_ORIGIN = 'https://45.87.245.127.sslip.io/api';

function vkQrRelayNeeded() {
  // Workers/Pages with nodejs_compat expose a process shim, so detect the edge
  // runtime by its navigator string first and relay QR state to the Node host.
  const ua = typeof navigator !== 'undefined' && navigator ? String(navigator.userAgent || '') : '';
  if (/Cloudflare/i.test(ua)) return true;
  return !(typeof process !== 'undefined' && process.versions && process.versions.node);
}

async function relayVkQrToNode(request, url) {
  const target = `${VK_QR_RELAY_ORIGIN}${url.pathname}${url.search}`;
  const headers = { accept: 'application/json' };
  const contentType = request.headers.get('content-type');
  if (contentType) headers['content-type'] = contentType;
  const init = { method: request.method, headers };
  if (request.method !== 'GET' && request.method !== 'HEAD') init.body = await request.text();
  try {
    const res = await fetch(target, { ...init, signal: AbortSignal.timeout(95000) });
    const text = await res.text();
    return new Response(text, {
      status: res.status,
      headers: {
        'content-type': res.headers.get('content-type') || 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        ...CORS_HEADERS,
      },
    });
  } catch (e) {
    return json(
      {
        ok: false,
        state: 'network',
        error: 'VK QR relay: ' + ((e && e.message) || 'сеть недоступна'),
      },
      200,
      { 'cache-control': 'no-store', ...CORS_HEADERS }
    );
  }
}
const VK_WEB_APP_ID = '6287487';
const VK_WEB_VERSION = '5.282';
// Cache web_token per cookie set inside the isolate. VK binds the token to the
// egress IP that exchanged it, so it must be minted and used by this Worker.
const vkWebTokenCache = new Map();

// VK ID web application. Both /vk-login and the redirect /vk-callback must run
// on the registered Worker host (the only domain VK accepts as a trusted
// redirect); the callback exchanges the code on this Worker and only then
// bounces the access token to the PWA origin in the URL fragment.
const VK_ID_APP_ID = '54998483';
const VK_ID_REDIRECT_URI = 'https://vkmu-proxy-ru1.vkmu-proxy-ru1.workers.dev/vk-callback';
const VK_ID_APP_ORIGIN = 'https://45.87.245.127.sslip.io';
const VK_ID_AUTHORIZE_URL = 'https://id.vk.com/authorize';
const VK_ID_OAUTH_URL = 'https://id.vk.com/oauth2/auth';
const VK_ID_API = 'https://api.vk.com/method/';
const VK_ID_API_VERSION = '5.199';
const VK_ID_STATE_TTL_SECONDS = 900;
const vkIdStateMem = new Map();

const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, HEAD, OPTIONS',
  'access-control-allow-headers': 'content-type, x-ym-token, authorization, range, if-none-match, if-modified-since',
  'access-control-expose-headers': 'content-range, content-length, accept-ranges, content-type',
  'access-control-max-age': '86400',
};

const scClientCache = { id: '', at: 0 };
const SEARCH_CACHE_TTL_MS = 15 * 60 * 1000;
const scSearchCache = new Map();
const ytSearchCache = new Map();
const trackPlayCache = new Map();

function cacheGet(map, key) {
  const hit = map.get(key);
  if (!hit) return null;
  if (hit.at + SEARCH_CACHE_TTL_MS <= Date.now()) {
    map.delete(key);
    return null;
  }
  return hit.data;
}

function cacheSet(map, key, data) {
  map.set(key, { at: Date.now(), data });
  if (map.size > 240) map.delete(map.keys().next().value);
}

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...CORS_HEADERS, ...extraHeaders },
  });
}

function fail(message, status = 502) {
  return new Response(JSON.stringify({ error: String(message || 'proxy error').slice(0, 400) }), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...CORS_HEADERS,
    },
  });
}

async function fetchWithTimeout(url, options = {}, ms = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  const external = options && options.signal;
  const onExternalAbort = () => controller.abort();
  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener('abort', onExternalAbort, { once: true });
  }
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    if (external) external.removeEventListener('abort', onExternalAbort);
  }
}

// A fetch timeout only covers response headers; a stalled upstream body would
// otherwise pin the request until the runtime's 5-minute socket timeout.
// Read the body through a reader with its own deadline and a hard size cap.
async function readResponseBody(res, ms = 12000, mode = 'text', maxBytes = 12 * 1024 * 1024) {
  if (!res) throw new Error('пустой ответ');
  if (!res.body || typeof res.body.getReader !== 'function') {
    if (mode === 'json') return res.json();
    if (mode === 'bytes') return new Uint8Array(await res.arrayBuffer());
    return res.text();
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      reader.cancel().catch(() => {});
    } catch {
      // reader already closed by peer
    }
  }, ms);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (timedOut) throw new Error('таймаут тела ответа');
      if (!value || !value.length) continue;
      total += value.length;
      if (total > maxBytes) {
        try {
          reader.cancel().catch(() => {});
        } catch {
          // already closed
        }
        throw new Error('ответ слишком большой');
      }
      chunks.push(value);
    }
    if (timedOut) throw new Error('таймаут тела ответа');
    let bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    if (mode === 'bytes') return bytes;
    const text = new TextDecoder().decode(bytes);
    return mode === 'json' ? JSON.parse(text) : text;
  } finally {
    clearTimeout(timer);
  }
}

async function scrapeSoundCloudClientId() {
  const home = await fetchWithTimeout('https://soundcloud.com/', {
    headers: { 'user-agent': UA, 'accept-language': 'ru-RU,ru;q=0.9,en;q=0.8' },
  }, 7000);
  if (!home.ok) throw new Error(`soundcloud.com HTTP ${home.status}`);
  const html = await home.text();
  const scripts = [...html.matchAll(/src="(https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+\.js)"/g)].map((m) => m[1]);
  if (!scripts.length) {
    for (const m of html.matchAll(/"(https?:\/\/[^"]+sndcdn\.com\/assets\/[^"]+\.js)"/g)) scripts.push(m[1]);
  }
  const unique = [...new Set(scripts)].slice(0, 40);
  for (let i = 0; i < unique.length; i += 8) {
    const batch = unique.slice(i, i + 8);
    const texts = await Promise.all(
      batch.map(async (url) => {
        try {
          const r = await fetchWithTimeout(url, { headers: { 'user-agent': UA } }, 6000);
          return r.ok ? await r.text() : '';
        } catch {
          return '';
        }
      })
    );
    for (const js of texts) {
      const m = js.match(/client_id["']?\s*[:=]\s*["']([A-Za-z0-9]{20,})["']/);
      if (m) return m[1];
    }
  }
  return null;
}

let scClientRefresh = null;
let scClientRefreshFailedAt = 0;

async function refreshScClientId(env) {
  if (scClientRefresh) return scClientRefresh;
  // A failed scrape costs dozens of JS bundle fetches; do not replay it on
  // every 401/403 request until the cooldown expires.
  if (Date.now() - scClientRefreshFailedAt < 60000) {
    return (env && env.SC_CLIENT_ID) || scClientCache.id || FALLBACK_SC_CLIENT_ID;
  }
  scClientRefresh = (async () => {
    try {
      const found = await scrapeSoundCloudClientId();
      if (found) {
        scClientCache.id = found;
        scClientCache.at = Date.now();
        scClientRefreshFailedAt = 0;
        return found;
      }
    } catch {
      // Scraper may fail from datacenter IPs; fall through to env/fallback id.
    }
    scClientRefreshFailedAt = Date.now();
    return (env && env.SC_CLIENT_ID) || scClientCache.id || FALLBACK_SC_CLIENT_ID;
  })().finally(() => {
    scClientRefresh = null;
  });
  return scClientRefresh;
}

async function getClientId(env, force = false) {
  const ttl = 6 * 3600 * 1000;
  if (!force && scClientCache.id && Date.now() - scClientCache.at < ttl) return scClientCache.id;
  // Never scrape on the hot path: the pinned public client id works almost
  // always. Scraping soundcloud.com + dozens of JS bundles took seconds on a
  // cold isolate and made every first search crawl.
  if (!force) return (env && env.SC_CLIENT_ID) || FALLBACK_SC_CLIENT_ID;
  return refreshScClientId(env);
}

async function scApi(env, pathAndQuery) {
  let cid = await getClientId(env);
  for (let attempt = 0; attempt < 3; attempt++) {
    const sep = pathAndQuery.includes('?') ? '&' : '?';
    let res;
    try {
      res = await fetchWithTimeout(`${SC_API}${pathAndQuery}${sep}client_id=${encodeURIComponent(cid)}`, {
        headers: { 'user-agent': UA, accept: 'application/json' },
      });
    } catch (e) {
      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 120));
        continue;
      }
      throw e;
    }
    if ((res.status === 401 || res.status === 403) && attempt === 0) {
      if (res.body && res.body.cancel) res.body.cancel().catch(() => {});
      cid = await getClientId(env, true);
      continue;
    }
    if ((res.status === 429 || res.status >= 500) && attempt === 0) {
      if (res.body && res.body.cancel) res.body.cancel().catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 120));
      continue;
    }
    if (!res.ok) throw new Error(`SoundCloud HTTP ${res.status}`);
    return await readResponseBody(res, 12000, 'json');
  }
  throw new Error('SoundCloud: не удалось авторизовать client_id');
}

function pickCover(track) {
  let cover = String(track.artwork_url || (track.user && track.user.avatar_url) || '');
  if (cover.startsWith('http://')) cover = `https://${cover.slice(7)}`;
  // artwork_url is 100px "large"; swap to 500px for phone screens.
  cover = cover.replace(/-(large|t500x500|small|badge|tiny)\.(jpg|png|webp)$/i, '-t500x500.$2');
  return /^https:\/\//i.test(cover) ? cover : '';
}

function scSnippetInfo(t, sec) {
  const full = Number(t.full_duration) || 0;
  const transcodings = t.media && Array.isArray(t.media.transcodings) ? t.media.transcodings : [];
  const snipped = transcodings.length > 0 && transcodings.every((x) => x && x.snipped === true);
  const preview = t.policy === 'SNIP' || snipped || (full > 0 && sec > 0 && full - sec > 5000);
  return {
    preview,
    fullSec: full > sec && sec > 0 ? Math.round(full / 1000) : 0,
  };
}

/** True when the full track object is a SNIP/preview rendition, not a real short song. */
function scTrackIsPreview(t) {
  if (!t) return true;
  const transcodings = t.media && Array.isArray(t.media.transcodings) ? t.media.transcodings : [];
  if (transcodings.length > 0 && transcodings.every((x) => x && x.snipped === true)) return true;
  if (String(t.policy || '').toUpperCase() === 'SNIP') return true;
  const sec = Number(t.duration) || 0;
  const full = Number(t.full_duration) || 0;
  if (full > 0 && sec > 0 && full - sec > 5000) return true;
  return false;
}

function normalizeScCollection(raw, lim) {
  const seen = new Set();
  const collection = [];
  for (const t of Array.isArray(raw) ? raw : []) {
    if (!t || !t.id) continue;
    const id = String(t.id);
    if (seen.has(id)) continue;
    if (t.streamable === false || t.policy === 'BLOCK') continue;
    seen.add(id);
    const sec = Number(t.duration) || 0;
    const snippet = scSnippetInfo(t, sec);
    collection.push({
      provider: 'soundcloud',
      providerId: id,
      title: String(t.title || ''),
      artist: String((t.user && (t.user.username || t.user.full_name)) || ''),
      durationSec: sec > 0 ? Math.round(sec / 1000) : 0,
      preview: snippet.preview,
      fullDurationSec: snippet.fullSec || undefined,
      cover: pickCover(t),
      permalink: String(t.permalink_url || ''),
      streamable: true,
    });
    if (collection.length >= lim) break;
  }
  return collection;
}

async function scSearchCollection(env, query, lim = 20) {
  const q = String(query || '').replace(/\s+/g, ' ').trim();
  if (q.length < 2) return [];
  const cap = Math.min(50, Math.max(1, Number(lim) || 20));
  const cacheKey = `${q.toLowerCase()}|${cap}`;
  const cached = cacheGet(scSearchCache, cacheKey);
  if (cached) return cached.collection || [];
  const data = await scApi(env, `/search/tracks?q=${encodeURIComponent(q)}&limit=${cap}&app_locale=ru`);
  const collection = normalizeScCollection(data && data.collection, cap);
  cacheSet(scSearchCache, cacheKey, { collection, query: q });
  return collection;
}

async function handleScSearch(url, env) {
  const q = String(url.searchParams.get('q') || '').trim();
  if (q.length < 2) return json({ collection: [], query: q }, 200, { 'cache-control': 'public, max-age=60' });
  const lim = Math.min(50, Math.max(1, Number(url.searchParams.get('limit')) || 20));
  const cached = cacheGet(scSearchCache, `${q.toLowerCase()}|${lim}`);
  if (cached) return json(cached, 200, { 'cache-control': 'public, max-age=120' });
  const collection = await scSearchCollection(env, q, lim);
  const payload = { collection, query: q };
  return json(payload, 200, { 'cache-control': 'public, max-age=120' });
}

async function handleScRelated(url, env) {
  const id = String(url.searchParams.get('id') || '').replace(/[^0-9]/g, '');
  if (!id) return json({ collection: [], id: '' }, 400, { 'cache-control': 'no-store' });
  const lim = Math.min(50, Math.max(1, Number(url.searchParams.get('limit')) || 20));
  const cacheKey = `rel:${id}|${lim}`;
  const cached = cacheGet(scSearchCache, cacheKey);
  if (cached) return json(cached, 200, { 'cache-control': 'public, max-age=120' });
  let data = null;
  try {
    data = await scApi(env, `/tracks/${id}/related?limit=${lim}&app_locale=ru`);
  } catch {
    // Related is best-effort: a dead/private track must not fail wave discovery.
    return json({ collection: [], id }, 200, { 'cache-control': 'no-store' });
  }
  const collection = normalizeScCollection(data && data.collection, lim);
  const payload = { collection, id };
  cacheSet(scSearchCache, cacheKey, payload);
  return json(payload, 200, { 'cache-control': 'public, max-age=120' });
}

function pickTranscoding(track, { progressiveOnly = false } = {}) {
  const all = track && track.media && Array.isArray(track.media.transcodings) ? track.media.transcodings.slice() : [];
  const mime = (t) => String((t.format && t.format.mime_type) || '');
  const proto = (t) => String((t.format && t.format.protocol) || '');
  const quality = (t) => String(t.quality || '');
  const list = progressiveOnly ? all.filter((t) => proto(t) === 'progressive') : all;
  const rank = (t) => {
    const p = proto(t);
    const m = mime(t);
    // iOS Safari plays HLS natively; desktop uses hls.js. Progressive mp3 works everywhere.
    // Higher-quality progressive transcodings win ties so downloads keep the best MP3.
    const q = quality(t) === 'hq' ? 4 : quality(t) === 'sq' ? 2 : 0;
    if (p === 'progressive' && /mpeg/.test(m)) return 100 + q;
    if (p === 'progressive') return 90 + q;
    if (p === 'hls' && /mp4/.test(m)) return 80 + (quality(t) === 'sq' ? 5 : quality(t) === 'hq' ? 3 : 0);
    if (p === 'hls' && /mpeg/.test(m)) return 60;
    return 0;
  };
  return (
    list
      .filter((t) => t.url && rank(t) > 0)
      .sort((a, b) => Number(!!a.snipped) - Number(!!b.snipped) || rank(b) - rank(a))[0] || null
  );
}

const SC_STREAM_HOST_RE = /(^|\.)(soundcloud\.cloud|sndcdn\.com)$/i;
const scStreamCache = new Map();

function scDelay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Fetch a signed SoundCloud resource. Expired signatures (403/404/410) drop
// the cached track URL and re-resolve fresh; transient 429/5xx or network
// blips get one short retry. Bounded to two attempts so mobile startup never
// waits behind a dead mirror.
async function scFetchWithRetry(id, env, attemptFetch, { attempts = 2, progressive = false } = {}) {
  const cacheKey = progressive ? `${id}:p` : id;
  let entry = await resolveScStream(id, env, { progressive });
  let lastRes = null;
  let lastErr = null;
  for (let attempt = 0; attempt <= attempts; attempt++) {
    let res = null;
    try {
      res = await attemptFetch(entry);
    } catch (e) {
      lastErr = e;
      if (attempt < attempts) {
        await scDelay(120);
        continue;
      }
      throw e;
    }
    if (res && res.ok) return { entry, res };
    const status = res ? res.status : 0;
    if (res && res.body && res.body.cancel) res.body.cancel().catch(() => {});
    lastRes = res;
    lastErr = null;
    const refresh = status === 403 || status === 404 || status === 410;
    const transient = status === 0 || status === 429 || status >= 500;
    if (attempt < attempts && (refresh || transient)) {
      if (refresh) {
        scStreamCache.delete(cacheKey);
        try {
          entry = await resolveScStream(id, env, { progressive });
        } catch (e) {
          // The cached URL is dead and no fresh one could be resolved: do not
          // replay the expired URL, surface the resolver/network error instead.
          lastErr = e;
          lastRes = null;
          break;
        }
      }
      await scDelay(120);
      continue;
    }
    break;
  }
  if (!lastRes && lastErr) throw lastErr;
  return { entry, res: lastRes };
}

function httpError(message, status = 502) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function base64UrlEncode(value) {
  const bytes = new TextEncoder().encode(String(value));
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlDecode(value) {
  try {
    const normalized = String(value || '').replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  } catch {
    return '';
  }
}

function encodeScSegmentUrl(origin, absoluteUrl) {
  return `${origin}/sc/seg?u=${base64UrlEncode(absoluteUrl)}`;
}

// SoundCloud switched delivery to signed HLS (fMP4) playlists. Resolve a track
// id to the upstream stream and cache the signed URL until shortly before it
// expires so every playlist/segment request does not hammer the API.
const scResolveInflight = new Map();

async function resolveScStream(id, env, { progressive = false } = {}) {
  const now = Date.now();
  const cacheKey = progressive ? `${id}:p` : id;
  const cached = scStreamCache.get(cacheKey);
  if (cached && cached.expiresAt > now + 30000) return cached;
  const pending = scResolveInflight.get(cacheKey);
  if (pending) return pending;
  const task = (async () => {
    const track = await scApi(env, `/tracks/${id}`);
    if (!track) throw httpError('трек не найден в SoundCloud', 404);
    if (track.policy === 'BLOCK') throw httpError('трек заблокирован SoundCloud', 451);
    if (scTrackIsPreview(track)) throw httpError('только 30-секундный отрывок SoundCloud', 422);
    const transcoding = pickTranscoding(track, { progressiveOnly: progressive });
    if (!transcoding) {
      throw httpError(
        progressive ? 'нет прогрессивного потока SoundCloud' : 'нет доступного потока SoundCloud',
        404
      );
    }
    const cid = await getClientId(env);
    const sep = transcoding.url.includes('?') ? '&' : '?';
    let resolved = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      let res;
      try {
        res = await fetchWithTimeout(`${transcoding.url}${sep}client_id=${encodeURIComponent(cid)}`, {
          headers: { 'user-agent': UA, accept: 'application/json' },
        });
      } catch (e) {
        if (attempt === 0) {
          await scDelay(120);
          continue;
        }
        throw e;
      }
      if (res.ok) {
        resolved = await readResponseBody(res, 12000, 'json');
        break;
      }
      if (res.body && res.body.cancel) res.body.cancel().catch(() => {});
      if ((res.status === 429 || res.status >= 500) && attempt === 0) {
        await scDelay(120);
        continue;
      }
      throw httpError(`SoundCloud stream HTTP ${res.status}`);
    }
    if (!resolved || !resolved.url) throw httpError('SoundCloud не вернул URL потока');
    const doneAt = Date.now();
    let expiresAt = doneAt + 10 * 60 * 1000;
    try {
      const expire = Number(new URL(resolved.url).searchParams.get('expires')) * 1000;
      if (Number.isFinite(expire) && expire > doneAt) expiresAt = Math.min(expire - 60000, doneAt + 25 * 60 * 1000);
    } catch {
      // Non-standard URL: keep the conservative default TTL.
    }
    const formatProtocol = String((transcoding.format && transcoding.format.protocol) || '').toLowerCase();
    const isHls = formatProtocol === 'hls' || /\.m3u8(\?|#|$)/i.test(resolved.url);
    const entry = {
      url: resolved.url,
      protocol: isHls ? 'hls' : formatProtocol || 'progressive',
      quality: transcoding.quality || '',
      expiresAt,
    };
    scStreamCache.set(cacheKey, entry);
    if (scStreamCache.size > 512) scStreamCache.delete(scStreamCache.keys().next().value);
    return entry;
  })().finally(() => {
    if (scResolveInflight.get(cacheKey) === task) scResolveInflight.delete(cacheKey);
  });
  scResolveInflight.set(cacheKey, task);
  return task;
}

function scIdFromUrl(url) {
  const id = String(url.searchParams.get('id') || '').trim();
  return /^\d+$/.test(id) ? id : '';
}

// Returns a Worker-relative proxy URL instead of the raw CDN URL: RU clients
// often cannot reach SoundCloud's CDN directly, which surfaced as MediaError 4.
async function handleScStream(url, env, origin) {
  const id = scIdFromUrl(url);
  if (!id) return fail('bad track id', 400);
  // progressive=1 is used by downloads: the client needs one seekable file
  // body it can stream into a Blob, not an HLS playlist.
  const progressive = url.searchParams.get('progressive') === '1';
  try {
    const entry = await resolveScStream(id, env, { progressive });
    const streamUrl =
      entry.protocol === 'hls'
        ? `${origin}/sc/hls.m3u8?id=${id}`
        : `${origin}/sc/audio?id=${id}${progressive ? '&p=1' : ''}`;
    return json({ url: streamUrl, protocol: entry.protocol, quality: entry.quality });
  } catch (e) {
    return fail(e && e.message ? e.message : e, (e && e.status) || 502);
  }
}

// Normalizes a title/artist for SoundCloud candidate matching.
function normTrackText(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[([{][^)\]}]*(?:official|video|audio|lyrics?|hd|hq|4k|visualizer|remaster\w*|explicit|clean|clip|premiere|version)[^)\]}]*[)\]}]/gi, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function trackTokenList(text, limit = 12) {
  const out = [];
  for (const t of normTrackText(text).split(' ')) {
    if (t.length >= 2 && !out.includes(t) && out.length < limit) out.push(t);
  }
  return out;
}

function trackTokenCoverage(wanted, have) {
  if (!wanted || !wanted.length) return 0;
  const set = new Set(have || []);
  let hit = 0;
  for (const t of wanted) if (set.has(t)) hit++;
  return hit / wanted.length;
}

const SC_MATCH_BAD_WORDS = ['cover', 'karaoke', 'instrumental', 'remix', 'rmx', 'mashup', 'slowed', 'sped up', 'nightcore', '8d', 'reverb', 'parody'];

/** Score a SoundCloud search candidate against wanted { title, artist, durationMs }; -1 rejects it. */
function scMatchScore(wanted, cand) {
  if (!cand) return -1;
  const wantedSec = Math.max(0, Number(wanted.durationMs) || 0) / 1000;
  const candSec = Math.max(0, Number(cand.durationSec) || 0);
  if (cand.preview === true) return -1;
  if (candSec > 0 && candSec <= 35 && !(wantedSec > 0 && wantedSec <= 35)) return -1;
  const wantTitle = trackTokenList(wanted.title);
  const wantArtist = trackTokenList(wanted.artist);
  const candTitle = trackTokenList(cand.title);
  const candArtist = trackTokenList(`${cand.artist || ''} ${cand.title || ''}`);
  const titleCov = trackTokenCoverage(wantTitle, candTitle);
  const artistCov = wantArtist.length ? trackTokenCoverage(wantArtist, candArtist) : 0.7;
  // The song title is the identity: an unrelated title must never pass just
  // because the artist name matches (radio channels post many different songs).
  if (wantTitle.length && titleCov < 0.4) return -1;
  if (!wantTitle.length && artistCov < 0.5) return -1;
  if (wantArtist.length && artistCov < 0.34 && titleCov < 0.75) return -1;
  let score = titleCov * 2.2 + artistCov * 1.6;
  const wantedTitle = normTrackText(wanted.title);
  const candTitleNorm = normTrackText(cand.title);
  if (wantedTitle.length >= 3 && (candTitleNorm === wantedTitle || candTitleNorm.includes(wantedTitle))) score += 0.7;
  if (wantedSec > 0 && candSec > 0) {
    const diff = Math.abs(candSec - wantedSec);
    if (diff <= 6) score += 1.4;
    else if (diff <= 15) score += 1.1;
    else if (diff <= 30) score += 0.7;
    else if (diff <= 60) score += 0.3;
    else score -= 0.4;
  } else {
    score += 0.5;
  }
  const wantedLower = `${wanted.title || ''} ${wanted.artist || ''}`.toLowerCase();
  for (const bad of SC_MATCH_BAD_WORDS) {
    if (candTitle.includes(bad) && !wantedLower.includes(bad)) score -= 0.9;
  }
  return score;
}

async function findScStreamMatch(env, wanted) {
  const title = String(wanted.title || '').trim();
  const artist = String(wanted.artist || '').trim();
  if (!title && !artist) return null;
  const cacheKey = `${normTrackText(artist)}|${normTrackText(title)}|${Math.round((Number(wanted.durationMs) || 0) / 5000)}`;
  let ranked = cacheGet(trackPlayCache, cacheKey);
  if (!ranked) {
    const queries = [];
    const addQuery = (v) => {
      const q = String(v || '').replace(/\s+/g, ' ').trim();
      if (q.length >= 2 && !queries.some((x) => x.toLowerCase() === q.toLowerCase())) queries.push(q);
    };
    addQuery(`${artist} ${title}`);
    addQuery(title);
    const settled = await Promise.allSettled(queries.slice(0, 2).map((q) => scSearchCollection(env, q, 10)));
    const merged = [];
    const seen = new Set();
    for (const s of settled) {
      if (s.status !== 'fulfilled') continue;
      for (const c of s.value || []) {
        const id = String(c.providerId || '');
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const score = scMatchScore({ title, artist, durationMs: wanted.durationMs }, c);
        if (score >= 2.0) merged.push({ cand: c, score: Math.round(score * 100) / 100 });
      }
    }
    merged.sort((a, b) => b.score - a.score);
    ranked = merged.slice(0, 4);
    if (ranked.length) cacheSet(trackPlayCache, cacheKey, ranked);
  }
  if (!ranked || !ranked.length) return null;
  let lastErr = null;
  for (const item of ranked) {
    try {
      const entry = await resolveScStream(item.cand.providerId, env);
      return { cand: item.cand, score: item.score, entry };
    } catch (e) {
      lastErr = e;
    }
  }
  if (lastErr) throw lastErr;
  return null;
}

function scPlayableStream(origin, providerId, entry) {
  const streamUrl =
    entry.protocol === 'hls'
      ? `${origin}/sc/hls.m3u8?id=${providerId}`
      : `${origin}/sc/audio?id=${providerId}`;
  return {
    url: streamUrl,
    protocol: entry.protocol,
    quality: entry.quality,
    provider: 'soundcloud',
    providerId,
    verified: true,
  };
}

// One-round-trip playback resolver: the server searches SoundCloud, ranks the
// candidates and resolves the stream itself, so the phone does not spend three
// sequential RTTs (search -> stream -> probe) before audio starts.
async function handleTrackPlay(request, url, env, origin) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return fail('GET required', 405);
  const noStoreHeaders = { 'cache-control': 'no-store' };
  const provider = String(url.searchParams.get('provider') || '').toLowerCase();
  const id = String(url.searchParams.get('id') || '').replace(/[^0-9]/g, '');
  if (provider === 'soundcloud' && id) {
    try {
      const entry = await resolveScStream(id, env);
      return json(
        {
          ok: true,
          provider: 'soundcloud',
          providerId: id,
          stream: scPlayableStream(origin, id, entry),
        },
        200,
        noStoreHeaders
      );
    } catch (e) {
      return json(
        { ok: false, provider: 'soundcloud', providerId: id, error: e && e.message ? e.message : String(e) },
        200,
        noStoreHeaders
      );
    }
  }
  const title = String(url.searchParams.get('title') || '').slice(0, 200);
  const artist = String(url.searchParams.get('artist') || '').slice(0, 200);
  const durationMs = Math.max(0, Number(url.searchParams.get('dur')) || 0);
  if (!title && !artist) return json({ ok: false, error: 'нужны title/artist или provider+id' }, 400, noStoreHeaders);
  try {
    const match = await findScStreamMatch(env, { title, artist, durationMs });
    if (!match) return json({ ok: false, provider: 'soundcloud', error: 'SoundCloud: нет подходящего трека' }, 200, noStoreHeaders);
    const c = match.cand;
    return json(
      {
        ok: true,
        provider: 'soundcloud',
        providerId: c.providerId,
        title: c.title,
        artist: c.artist,
        durationSec: c.durationSec,
        cover: c.cover,
        score: match.score,
        stream: scPlayableStream(origin, c.providerId, match.entry),
      },
      200,
      noStoreHeaders
    );
  } catch (e) {
    return json(
      { ok: false, provider: 'soundcloud', error: e && e.message ? e.message : String(e) },
      200,
      noStoreHeaders
    );
  }
}

function rewriteScPlaylist(text, playlistUrl, origin) {
  const lines = String(text || '').split(/\r?\n/);
  const out = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      out.push(line);
      continue;
    }
    if (trimmed.startsWith('#')) {
      out.push(
        line.replace(/URI="([^"]+)"/g, (match, uri) => {
          try {
            return `URI="${encodeScSegmentUrl(origin, new URL(uri, playlistUrl).href)}"`;
          } catch {
            return match;
          }
        })
      );
      continue;
    }
    try {
      out.push(encodeScSegmentUrl(origin, new URL(trimmed, playlistUrl).href));
    } catch {
      out.push(line);
    }
  }
  return out.join('\n');
}

async function handleScHls(request, url, env, origin) {
  const id = scIdFromUrl(url);
  if (!id) return fail('bad track id', 400);
  if (request.method !== 'GET' && request.method !== 'HEAD') return fail('GET required', 405);
  let entry;
  let upstream;
  try {
    const opened = await scFetchWithRetry(id, env, (current) =>
      fetchWithTimeout(current.url, { headers: { 'user-agent': UA, accept: '*/*' } }, 15000)
    );
    entry = opened.entry;
    upstream = opened.res;
  } catch (e) {
    return fail(e && e.message ? e.message : e, (e && e.status) || 502);
  }
  if (!upstream || !upstream.ok) {
    if (upstream && upstream.body && upstream.body.cancel) upstream.body.cancel().catch(() => {});
    return fail(`SoundCloud HLS HTTP ${upstream ? upstream.status : '??'}`, 502);
  }
  const playlist = rewriteScPlaylist(await upstream.text(), entry.url, origin);
  const headers = {
    'content-type': 'application/vnd.apple.mpegurl; charset=utf-8',
    'cache-control': 'no-store',
    ...CORS_HEADERS,
  };
  if (request.method === 'HEAD') return new Response(null, { status: 200, headers });
  return new Response(playlist, { status: 200, headers });
}

async function handleScAudio(request, url, env) {
  const id = scIdFromUrl(url);
  if (!id) return fail('bad track id', 400);
  if (request.method !== 'GET' && request.method !== 'HEAD') return fail('GET required', 405);
  const range = request.headers.get('range') || '';
  const progressive = url.searchParams.get('p') === '1';
  const fetchAudio = (entry) => {
    const headers = { 'user-agent': UA, accept: '*/*' };
    if (range) headers.range = range;
    return fetchWithTimeout(entry.url, { headers }, 15000);
  };
  let upstream;
  try {
    const opened = await scFetchWithRetry(id, env, (entry) => fetchAudio(entry), { progressive });
    upstream = opened.res;
  } catch (e) {
    return fail(e && e.message ? e.message : e, (e && e.status) || 502);
  }
  if (!upstream || (upstream.status !== 200 && upstream.status !== 206)) {
    if (upstream && upstream.body && upstream.body.cancel) upstream.body.cancel().catch(() => {});
    return fail(`SoundCloud stream HTTP ${upstream ? upstream.status : '??'}`, 502);
  }
  const headers = {
    'content-type': upstream.headers.get('content-type') || 'audio/mpeg',
    'accept-ranges': upstream.headers.get('accept-ranges') || 'bytes',
    'cache-control': 'no-store',
    ...CORS_HEADERS,
  };
  const len = upstream.headers.get('content-length');
  if (len) headers['content-length'] = len;
  const cr = upstream.headers.get('content-range');
  if (cr) headers['content-range'] = cr;
  if (request.method === 'HEAD') {
    if (upstream.body && upstream.body.cancel) upstream.body.cancel().catch(() => {});
    return new Response(null, { status: upstream.status, headers });
  }
  return new Response(upstream.body, { status: upstream.status, headers });
}

async function handleScSeg(request, url) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return fail('GET required', 405);
  const decoded = base64UrlDecode(url.searchParams.get('u') || '');
  if (!decoded) return fail('bad segment', 400);
  let target;
  try {
    target = new URL(decoded);
  } catch {
    return fail('bad segment url', 400);
  }
  if (target.protocol !== 'https:' || !SC_STREAM_HOST_RE.test(target.hostname)) {
    return fail('segment host not allowed', 403);
  }
  const headers = { 'user-agent': UA, accept: '*/*' };
  const range = request.headers.get('range');
  if (range) headers.range = range;
  let upstream = null;
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      upstream = await fetchWithTimeout(target.href, { headers }, 20000);
    } catch (e) {
      lastErr = e;
      upstream = null;
      if (attempt === 0) {
        await scDelay(120);
        continue;
      }
      break;
    }
    if (upstream.status === 200 || upstream.status === 206) break;
    const retryable =
      upstream.status === 403 ||
      upstream.status === 404 ||
      upstream.status === 410 ||
      upstream.status === 429 ||
      upstream.status >= 500;
    if (attempt === 0 && retryable) {
      if (upstream.body && upstream.body.cancel) upstream.body.cancel().catch(() => {});
      upstream = null;
      await scDelay(120);
      continue;
    }
    break;
  }
  if (!upstream) {
    return fail(`SoundCloud segment: ${lastErr && lastErr.message ? lastErr.message : 'нет ответа'}`, 502);
  }
  if (upstream.status !== 200 && upstream.status !== 206) {
    if (upstream.body && upstream.body.cancel) upstream.body.cancel().catch(() => {});
    return fail(`SoundCloud segment HTTP ${upstream.status}`, 502);
  }
  const outHeaders = {
    'content-type': upstream.headers.get('content-type') || 'application/octet-stream',
    'accept-ranges': 'bytes',
    'cache-control': 'public, max-age=3600',
    ...CORS_HEADERS,
  };
  const len = upstream.headers.get('content-length');
  if (len) outHeaders['content-length'] = len;
  const cr = upstream.headers.get('content-range');
  if (cr) outHeaders['content-range'] = cr;
  if (request.method === 'HEAD') {
    if (upstream.body && upstream.body.cancel) upstream.body.cancel().catch(() => {});
    return new Response(null, { status: upstream.status, headers: outHeaders });
  }
  return new Response(upstream.body, { status: upstream.status, headers: outHeaders });
}

function randomDeviceId() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < 10; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}

async function readBodyText(request) {
  try {
    return await request.text();
  } catch {
    return '';
  }
}

async function handleYmDevice() {
  const body = new URLSearchParams({
    device_id: randomDeviceId(),
    device_name: 'VK Music Uncensored PWA',
    client_id: YM_CLIENT_ID,
    client_secret: YM_CLIENT_SECRET,
  });
  const res = await fetchWithTimeout(`${YM_OAUTH}/device/code`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
  });
  const text = await res.text();
  return new Response(text, {
    status: res.status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...CORS_HEADERS },
  });
}

async function handleYmToken(request) {
  const raw = await readBodyText(request);
  let deviceCode = '';
  try {
    deviceCode = JSON.parse(raw).device_code || '';
  } catch {
    deviceCode = new URLSearchParams(raw).get('device_code') || '';
  }
  if (!deviceCode) return json({ error: 'missing device_code' }, 400);
  const body = new URLSearchParams({
    grant_type: 'device_code',
    code: deviceCode,
    client_id: YM_CLIENT_ID,
    client_secret: YM_CLIENT_SECRET,
  });
  const res = await fetchWithTimeout(`${YM_OAUTH}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
  });
  const text = await res.text();
  return new Response(text, {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...CORS_HEADERS },
  });
}

async function handleYmApi(request, url) {
  const token = request.headers.get('x-ym-token') || '';
  if (!token) return fail('missing x-ym-token', 401);
  // /ym/api/users/123/likes/tracks -> https://api.music.yandex.net/users/123/likes/tracks
  const path = url.pathname.replace(/^\/ym\/api/, '') || '/';
  const target = `${YM_API}${path}${url.search}`;
  const headers = { ...YM_HEADERS, authorization: `OAuth ${token}` };
  let body;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    const raw = await readBodyText(request);
    const ct = request.headers.get('content-type') || '';
    if (raw) body = raw;
    if (ct) headers['content-type'] = ct;
  }
  const res = await fetchWithTimeout(target, { method: request.method, headers, body }, 25000);
  const text = await res.text();
  return new Response(text, {
    status: res.status,
    headers: {
      'content-type': res.headers.get('content-type') || 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...CORS_HEADERS,
    },
  });
}

function vkErrorCode(text) {
  try {
    const data = JSON.parse(text);
    return (data && data.error && Number(data.error.error_code)) || 0;
  } catch {
    return -1; // non-JSON reply: VK outage / captcha HTML, try the next profile
  }
}

async function vkWebCacheKey(cookies) {
  const data = new TextEncoder().encode(
    `${cookies.p}\n${cookies.remixsid || ''}\n${cookies.remixsid6 || ''}\n${cookies.remixnsid || ''}`
  );
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function exchangeVkWebToken(cookies) {
  const cookie = [
    `p=${cookies.p}`,
    cookies.remixsid ? `remixsid=${cookies.remixsid}` : '',
    cookies.remixsid6 ? `remixsid6=${cookies.remixsid6}` : '',
    cookies.remixnsid ? `remixnsid=${cookies.remixnsid}` : '',
  ]
    .filter(Boolean)
    .join('; ');
  let res;
  try {
    res = await fetchWithTimeout(
      VK_WEB_TOKEN_URL,
      {
        method: 'POST',
        headers: {
          'user-agent': VK_WEB_UA,
          'content-type': 'application/x-www-form-urlencoded',
          origin: 'https://vk.ru',
          referer: 'https://vk.ru/',
          cookie,
        },
        body: `version=1&app_id=${VK_WEB_APP_ID}`,
      },
      15000
    );
  } catch (e) {
    throw new Error(`VK web_token: сеть недоступна (${e && e.message ? e.message : e})`);
  }
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`VK web_token: ответ не JSON (HTTP ${res.status})`);
  }
  const inner = data && typeof data === 'object' && data.data && typeof data.data === 'object' ? data.data : null;
  const token = inner ? String(inner.access_token || '') : '';
  if (!data || data.type === 'error' || !token) {
    const info = String((data && (data.error_info || data.error || data.message)) || 'cookies не подошли').slice(0, 220);
    throw new Error(`VK web_token: ${info}`);
  }
  const expires = inner && Number(inner.expires) > 0 ? Number(inner.expires) : 0;
  return { token, expiresAt: expires ? Date.now() + expires * 1000 : 0 };
}

async function getVkWebToken(cookies, force = false) {
  const key = await vkWebCacheKey(cookies);
  const cached = vkWebTokenCache.get(key);
  if (!force && cached && cached.expiresAt > Date.now() + 60000) return cached.token;
  try {
    const fresh = await exchangeVkWebToken(cookies);
    vkWebTokenCache.set(key, {
      token: fresh.token,
      expiresAt: fresh.expiresAt || Date.now() + 30 * 60 * 1000,
    });
    if (vkWebTokenCache.size > 64) {
      const oldest = vkWebTokenCache.keys().next().value;
      vkWebTokenCache.delete(oldest);
    }
    return fresh.token;
  } catch (e) {
    vkWebTokenCache.delete(key);
    throw e;
  }
}

async function callVkWebMethod(method, token, params, version) {
  const qs = new URLSearchParams();
  qs.set('v', version);
  qs.set('access_token', token);
  qs.set('client_id', VK_WEB_APP_ID);
  qs.set('lang', 'ru');
  qs.set('https', '1');
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) {
    if (v !== undefined && v !== null && v !== '') body.set(k, String(v));
  }
  try {
    const res = await fetchWithTimeout(
      `${VK_WEB_API}${method}?${qs.toString()}`,
      {
        method: 'POST',
        headers: {
          'user-agent': VK_WEB_UA,
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
          origin: 'https://vk.ru',
          referer: 'https://vk.ru/',
        },
        body: body.toString(),
      },
      25000
    );
    return { status: res.status, text: await res.text() };
  } catch (e) {
    return { status: 502, text: JSON.stringify({ error: e && e.message ? e.message : String(e) }) };
  }
}

async function handleVkWeb(request, url) {
  if (request.method !== 'POST') return fail('POST required', 405);
  const method = url.pathname.replace(/^\/vkweb\//, '').replace(/[^a-zA-Z0-9._]/g, '');
  if (!method) return fail('missing method', 400);
  const raw = await readBodyText(request);
  let payload = null;
  try {
    payload = JSON.parse(raw || '{}');
  } catch {
    return fail('bad json body', 400);
  }
  if (!payload || typeof payload !== 'object') return fail('bad json body', 400);
  const cookies = {
    p: String(payload.p || '').trim(),
    remixsid: String(payload.remixsid || '').trim(),
    remixsid6: String(payload.remixsid6 || '').trim(),
    remixnsid: String(payload.remixnsid || '').trim(),
  };
  if (
    !cookies.p ||
    (!cookies.remixsid && !cookies.remixsid6) ||
    cookies.p.length > 4096 ||
    cookies.remixsid.length > 4096 ||
    cookies.remixsid6.length > 4096 ||
    cookies.remixnsid.length > 4096
  ) {
    return fail('нужны cookies VK p и remixsid/remixsid6', 400);
  }
  const params =
    payload.params && typeof payload.params === 'object' && !Array.isArray(payload.params) ? payload.params : {};
  const version = String(payload.v || VK_WEB_VERSION).replace(/[^0-9.]/g, '') || VK_WEB_VERSION;
  let token;
  try {
    token = await getVkWebToken(cookies, false);
  } catch (e) {
    return fail(e && e.message ? e.message : e, 400);
  }
  let out = await callVkWebMethod(method, token, params, version);
  // Token could be bound to a previous egress IP or expired: mint again once.
  if (out.status >= 200 && out.status < 300 && vkErrorCode(out.text) === 5) {
    try {
      token = await getVkWebToken(cookies, true);
    } catch (e) {
      return fail(e && e.message ? e.message : e, 400);
    }
    out = await callVkWebMethod(method, token, params, version);
  }
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...CORS_HEADERS,
  };
  if (out.status >= 200 && out.status < 300 && vkErrorCode(out.text) === 0) {
    headers['x-vk-profile'] = 'web-token';
  }
  return new Response(out.text, { status: out.status, headers });
}

async function handleVk(request, url) {
  const kateFirst = url.pathname.startsWith('/vkkate/');
  const legacyFirst = url.pathname.startsWith('/vklegacy/');
  const method = url.pathname
    .replace(/^\/vklegacy\//, '')
    .replace(/^\/vkkate\//, '')
    .replace(/^\/vk\//, '')
    .replace(/[^a-zA-Z0-9._]/g, '');
  if (!method) return fail('missing method', 400);

  const search = url.search.startsWith('?') ? url.search : '';
  const rawBody = request.method === 'GET' || request.method === 'HEAD' ? '' : await readBodyText(request);
  const contentType = request.headers.get('content-type') || '';
  // Web/legacy profiles keep the caller's query + body untouched (desktop app shape).
  // Kate profile folds everything into a form body on api.vk.com, pins v=5.131 and
  // drops client_id (the way vk-musik-client calls the official Kate client API).
  const order = kateFirst
    ? ['kate', 'android', 'web', 'legacy']
    : legacyFirst
      ? ['legacy', 'web', 'kate', 'android']
      : ['web', 'kate', 'android', 'legacy'];
  let firstResult = null;

  for (const profile of order) {
    const headers = { accept: 'application/json' };
    let target;
    let body;
    if (profile === 'kate' || profile === 'android') {
      const params = new URLSearchParams(search.slice(1));
      if (rawBody && (contentType.toLowerCase().includes('application/x-www-form-urlencoded') || !contentType)) {
        for (const [k, v] of new URLSearchParams(rawBody)) params.append(k, v);
      }
      params.set('v', VK_KATE_VERSION);
      if (profile === 'android') {
        params.set('client_id', VK_ANDROID_CLIENT_ID);
        headers['user-agent'] = VK_ANDROID_UA;
      } else {
        params.delete('client_id');
        headers['user-agent'] = VK_KATE_UA;
      }
      target = `${VK_KATE_API}${method}`;
      headers['content-type'] = 'application/x-www-form-urlencoded';
      body = params.toString();
    } else {
      target = `${profile === 'legacy' ? VK_LEGACY_API : VK_WEB_API}${method}${search}`;
      headers['user-agent'] = VK_WEB_UA;
      if (rawBody) {
        body = rawBody;
        headers['content-type'] = contentType || 'application/x-www-form-urlencoded';
      }
    }

    let status = 502;
    let text = '';
    try {
      const res = await fetchWithTimeout(target, { method: 'POST', headers, body }, 25000);
      status = res.status;
      text = await res.text();
    } catch (e) {
      text = JSON.stringify({ error: e && e.message ? e.message : String(e) });
    }
    const code = status >= 200 && status < 300 ? vkErrorCode(text) : -1;
    if (status >= 200 && status < 300 && code === 0) {
      return new Response(text, {
        status,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'x-vk-profile': profile,
          ...CORS_HEADERS,
        },
      });
    }
    if (!firstResult) firstResult = { status, text };
    // Captcha / rate limit / flood are account-level; another profile only repeats them.
    if (code === 6 || code === 9 || code === 14) break;
  }

  const out = firstResult || { status: 502, text: JSON.stringify({ error: 'VK proxy: no profile available' }) };
  return new Response(out.text, {
    status: out.status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...CORS_HEADERS },
  });
}

// --- VK password login (official Android client OAuth + 2FA/captcha) --------
// The client keeps credentials in memory only; this handler never logs or
// echoes them. VK Android's password grant issues a token bound to this
// server's egress IP, which /vkkate/* and /vklegacy/* then use for metadata.
const VK_LOGIN_OAUTH = 'https://oauth.vk.com/token';
const VK_LOGIN_API = 'https://api.vk.com/method/';
const VK_LOGIN_VERSION = '5.131';
const VK_LOGIN_UA = VK_ANDROID_UA;
const VK_LOGIN_PROFILES = [
  { id: '2274003', secret: 'hHbZxrka2uZ6jB1inYsH' }, // VK Android app
  { id: '3140623', secret: 'VeWdmVClDCtn6ihuP1nt' }, // VK iPhone app (fallback)
];

function vkLoginClean(value, max = 300) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function vkLoginDeviceId() {
  let out = '';
  for (let i = 0; i < 16; i++) out += '0123456789abcdef'[Math.floor(Math.random() * 16)];
  return out;
}

async function vkLoginFetch(url, form) {
  try {
    const res = await fetchWithTimeout(
      url,
      {
        method: 'POST',
        headers: {
          'user-agent': VK_LOGIN_UA,
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: form.toString(),
      },
      20000
    );
    const status = res.status;
    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
    return { status, data };
  } catch (e) {
    return {
      status: 0,
      data: null,
      netError: e && e.name === 'AbortError' ? 'VK не ответил вовремя' : 'VK недоступен по сети',
    };
  }
}

async function vkPasswordGrant(profile, creds) {
  const form = new URLSearchParams({
    grant_type: 'password',
    client_id: profile.id,
    client_secret: profile.secret,
    username: creds.login,
    password: creds.password,
    scope: 'audio,offline',
    v: VK_LOGIN_VERSION,
    '2fa_supported': '1',
    lang: 'ru',
    device_id: creds.deviceId || vkLoginDeviceId(),
  });
  if (creds.captchaSid) form.set('captcha_sid', creds.captchaSid);
  if (creds.captchaKey) form.set('captcha_key', creds.captchaKey);
  return vkLoginFetch(VK_LOGIN_OAUTH, form);
}

async function vkValidatePhone(profile, params) {
  const form = new URLSearchParams({
    client_id: profile.id,
    client_secret: profile.secret,
    validation_sid: params.validationSid,
    code: params.code,
    v: VK_LOGIN_VERSION,
    lang: 'ru',
    https: '1',
  });
  if (params.captchaSid) form.set('captcha_sid', params.captchaSid);
  if (params.captchaKey) form.set('captcha_key', params.captchaKey);
  return vkLoginFetch(VK_LOGIN_API + 'auth.validatePhone', form);
}

function vkExtractToken(data) {
  if (!data || typeof data !== 'object' || data.error) return null;
  const roots = [];
  if (data.response && typeof data.response === 'object') roots.push(data.response);
  if (data.data && typeof data.data === 'object') roots.push(data.data);
  roots.push(data);
  for (const root of roots) {
    const token = vkLoginClean(root.access_token || root.accessToken || root.token, 4096);
    if (!token) continue;
    return {
      token,
      expiresIn: Math.max(0, Math.min(10 * 365 * 86400, Number(root.expires_in ?? root.expiresIn) || 0)),
      userId: vkLoginClean(root.user_id ?? root.userId ?? root.uid ?? '', 32),
    };
  }
  return null;
}

function vkSuccessFlag(data) {
  if (!data || typeof data !== 'object' || data.error) return false;
  const r = data.response;
  return r === 1 || r === true || r === '1' || data.success === true || data.success === 1;
}

function vkResponseInfo(data) {
  const errObj = data && typeof data.error === 'object' && data.error !== null ? data.error : null;
  const rawType =
    data && typeof data.error === 'string'
      ? data.error
      : (errObj && (errObj.error_type || errObj.error || errObj.error_msg)) || (data && data.error_type) || '';
  const errorType = vkLoginClean(rawType, 80);
  const code = Number(errObj && errObj.error_code) || Number(data && data.error_code) || 0;
  const validationSid = vkLoginClean((data && data.validation_sid) || (errObj && errObj.validation_sid), 512);
  const validationType = vkLoginClean((data && data.validation_type) || (errObj && errObj.validation_type) || '2fa', 32);
  const phoneMask = vkLoginClean((data && data.phone_mask) || (errObj && errObj.phone_mask), 80);
  const captchaSid = vkLoginClean((data && data.captcha_sid) || (errObj && errObj.captcha_sid), 128);
  let captchaImg = String((data && data.captcha_img) || (errObj && errObj.captcha_img) || '').trim().slice(0, 500);
  if (captchaImg.startsWith('//')) captchaImg = 'https:' + captchaImg;
  if (!/^https?:\/\//i.test(captchaImg)) captchaImg = '';
  let message = vkLoginClean(
    (data && (data.error_description || data.error_msg)) || (errObj && errObj.error_msg) || '',
    300
  );
  if (!message && data && typeof data.error === 'string') message = vkLoginClean(data.error, 300);
  const needCaptcha = code === 14 || /captcha/i.test(errorType) || !!captchaSid;
  const needValidation = !needCaptcha && (/need_validation/i.test(errorType) || !!validationSid);
  return {
    errorType,
    code,
    message,
    validationSid,
    validationType,
    phoneMask,
    captchaSid,
    captchaImg,
    needCaptcha,
    needValidation,
  };
}

function vkTokenPayload(info) {
  return {
    ok: true,
    accessToken: info.token,
    expiresIn: info.expiresIn,
    userId: info.userId,
  };
}

function vkLoginFailure(data, status) {
  const info = vkResponseInfo(data);
  const payload = {
    ok: false,
    error:
      info.message ||
      (data ? 'VK отклонил вход' : 'VK вернул некорректный ответ' + (status ? ' (HTTP ' + status + ')' : '')),
  };
  if (info.errorType) payload.errorType = info.errorType;
  if (info.code) payload.code = info.code;
  if (info.needCaptcha) {
    payload.needCaptcha = true;
    if (info.captchaSid) payload.captchaSid = info.captchaSid;
    if (info.captchaImg) payload.captchaImg = info.captchaImg;
  } else if (info.needValidation && info.validationSid) {
    payload.needValidation = true;
    payload.validationSid = info.validationSid;
    payload.validationType = info.validationType;
    if (info.phoneMask) payload.phoneMask = info.phoneMask;
  }
  return payload;
}

function vkShouldTryNextProfile(data) {
  if (!data || typeof data !== 'object') return false;
  const info = vkResponseInfo(data);
  return (
    /invalid_client|unknown_client/i.test(info.errorType) ||
    /invalid_client|unknown.?client|unknown.?app|неизвестное приложение/i.test(info.message)
  );
}

async function vkTryProfiles(call) {
  let last = null;
  for (const profile of VK_LOGIN_PROFILES) {
    const out = await call(profile);
    last = out;
    if (out.netError || !out.data) return out;
    if (vkExtractToken(out.data) || vkSuccessFlag(out.data)) return out;
    if (vkShouldTryNextProfile(out.data)) continue;
    return out;
  }
  return last;
}

async function handleVkLogin(request) {
  const noStore = { 'cache-control': 'no-store' };
  if (request.method !== 'POST') return json({ ok: false, error: 'POST required' }, 405, noStore);
  const raw = await readBodyText(request);
  if (raw.length > 8192) return json({ ok: false, error: 'слишком большой запрос' }, 413, noStore);
  let body = null;
  try {
    body = JSON.parse(raw || '{}');
  } catch {
    return json({ ok: false, error: 'некорректный JSON' }, 400, noStore);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return json({ ok: false, error: 'некорректный JSON' }, 400, noStore);
  }
  const rawLogin = String(body.login ?? '').trim();
  const password = String(body.password ?? '');
  const rawCode = String(body.code ?? '').trim();
  const rawValidationSid = String(body.validation_sid ?? '').trim();
  const rawCaptchaSid = String(body.captcha_sid ?? '').trim();
  const rawCaptchaKey = String(body.captcha_key ?? '').trim();
  if (
    rawLogin.length > 256 ||
    password.length > 512 ||
    rawCode.length > 32 ||
    rawValidationSid.length > 512 ||
    rawCaptchaSid.length > 128 ||
    rawCaptchaKey.length > 128
  ) {
    return json({ ok: false, error: 'слишком длинные данные входа' }, 400, noStore);
  }
  const login = vkLoginClean(rawLogin, 256);
  const code = vkLoginClean(rawCode, 32);
  const validationSid = vkLoginClean(rawValidationSid, 512);
  const captchaSid = vkLoginClean(rawCaptchaSid, 128);
  const captchaKey = vkLoginClean(rawCaptchaKey, 128);
  const deviceId = vkLoginDeviceId();

  if (validationSid) {
    if (!code) {
      return json({ ok: false, error: 'Введи код подтверждения из SMS или приложения VK' }, 400, noStore);
    }
    const out = await vkTryProfiles((profile) =>
      vkValidatePhone(profile, { validationSid, code, captchaSid, captchaKey })
    );
    if (out.netError) return json({ ok: false, error: out.netError }, 502, noStore);
    const tok = vkExtractToken(out.data);
    if (tok) return json(vkTokenPayload(tok), 200, noStore);
    if (vkSuccessFlag(out.data)) {
      // Some VK clients return a bare success flag after validatePhone; fetch
      // the token with the already-validated password grant once.
      if (!login || !password) {
        return json({ ok: false, error: 'VK подтвердил код, но не выдал токен — войди заново' }, 200, noStore);
      }
      const retry = await vkTryProfiles((profile) =>
        vkPasswordGrant(profile, { login, password, deviceId, captchaSid, captchaKey })
      );
      if (retry.netError) return json({ ok: false, error: retry.netError }, 502, noStore);
      const retryTok = vkExtractToken(retry.data);
      if (retryTok) return json(vkTokenPayload(retryTok), 200, noStore);
      return json(vkLoginFailure(retry.data, retry.status), 200, noStore);
    }
    return json(vkLoginFailure(out.data, out.status), 200, noStore);
  }

  if (!login || !password) {
    return json({ ok: false, error: 'Введи логин (телефон или email) и пароль VK' }, 400, noStore);
  }
  const out = await vkTryProfiles((profile) =>
    vkPasswordGrant(profile, { login, password, deviceId, captchaSid, captchaKey })
  );
  if (out.netError) return json({ ok: false, error: out.netError }, 502, noStore);
  const tok = vkExtractToken(out.data);
  if (tok) return json(vkTokenPayload(tok), 200, noStore);
  if (vkSuccessFlag(out.data)) {
    return json({ ok: false, error: 'VK не выдал access_token' }, 200, noStore);
  }
  return json(vkLoginFailure(out.data, out.status), 200, noStore);
}

// --- YouTube (InnerTube search + audio proxy) --------------------------------
const YT_CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const YT_PLAYER_URL = 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false';
const YT_SEARCH_URL = 'https://www.youtube.com/youtubei/v1/search?prettyPrint=false';
const YT_PROFILES = [
  {
    // VISIONOS returns progressive googlevideo URLs without the ~1 MiB range
    // gate that IOS/ANDROID URLs carry from Cloudflare egress (verified 206
    // for mid-file and full ranges), so it is the primary extractor.
    name: 'VISIONOS',
    version: '1.02',
    clientId: 101,
    ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
    extra: {
      deviceMake: 'Apple',
      deviceModel: 'RealityDevice17,1',
      osName: 'visionOS',
      osVersion: '26.5.23O471',
      hl: 'en',
      gl: 'US',
    },
  },
  {
    // IOS usually answers OK from Cloudflare egress once the visitor session
    // is sent; kept as fallback when VISIONOS is challenged.
    name: 'IOS',
    version: '20.10.4',
    clientId: 5,
    ua: 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)',
    extra: {
      deviceMake: 'Apple',
      deviceModel: 'iPhone16,2',
      osName: 'iPhone',
      osVersion: '18.3.2.22D82',
      hl: 'en',
      gl: 'US',
    },
  },
  {
    name: 'ANDROID',
    version: '20.10.38',
    clientId: 3,
    ua: 'com.google.android.youtube/20.10.38 (Linux; U; Android 14; en_US) gzip',
    extra: { androidSdkVersion: 34, osName: 'Android', osVersion: '14', hl: 'en', gl: 'US' },
  },
  {
    name: 'ANDROID_VR',
    version: '1.60.19',
    clientId: 28,
    ua: 'com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12; en_US; Quest 3 Build/SQ3A.220605.009.A1) gzip',
    extra: {
      deviceMake: 'Oculus',
      deviceModel: 'Quest 3',
      androidSdkVersion: 32,
      osName: 'Android',
      osVersion: '12',
      hl: 'en',
      gl: 'US',
    },
  },
];
const ytAudioCache = new Map();
let ytSessionCache = { at: 0, visitorData: '', cookie: '' };

// Cloudflare egress is often bot-checked by YouTube's InnerTube API. Sending
// the visitorData + cookies from a real youtube.com HTML visit turns the same
// request into an accepted session from the same IP (verified with IOS/ANDROID
// profiles). Cache the visitor session briefly to keep stream startup fast.
let ytVisitorInflight = null;
let ytVisitorFailedAt = 0;

async function ytGetVisitor() {
  if (ytSessionCache.visitorData && Date.now() - ytSessionCache.at < 20 * 60 * 1000) {
    return ytSessionCache;
  }
  if (ytVisitorInflight) return ytVisitorInflight;
  if (Date.now() - ytVisitorFailedAt < 30000) return ytSessionCache;
  ytVisitorInflight = (async () => {
    try {
      const res = await fetchWithTimeout(
        'https://www.youtube.com/',
        {
          headers: {
            'user-agent': YT_CHROME_UA,
            'accept-language': 'en-US,en;q=0.9',
            accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          },
        },
        8000
      );
      if (!res.ok) {
        if (res.body && res.body.cancel) res.body.cancel().catch(() => {});
        ytVisitorFailedAt = Date.now();
        return ytSessionCache;
      }
      const html = await readResponseBody(res, 8000, 'text', 4 * 1024 * 1024);
      const m = html.match(/"visitorData":"([^"]+)"/);
      let cookie = '';
      try {
        const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
        cookie = list.map((x) => String(x).split(';')[0]).filter(Boolean).join('; ');
      } catch {
        cookie = '';
      }
      if (m && m[1]) {
        ytSessionCache = { at: Date.now(), visitorData: m[1], cookie };
        ytVisitorFailedAt = 0;
      } else {
        ytVisitorFailedAt = Date.now();
      }
    } catch {
      // Resolve without the visitor session; profile retries still apply.
      ytVisitorFailedAt = Date.now();
    } finally {
      ytVisitorInflight = null;
    }
    return ytSessionCache;
  })();
  return ytVisitorInflight;
}

function ytClient(profile, session = null) {
  const client = { clientName: profile.name, clientVersion: profile.version, ...profile.extra };
  if (session && session.visitorData) client.visitorData = session.visitorData;
  return client;
}

async function ytPost(url, body, headers, timeoutMs = 12000, signal = null) {
  return fetchWithTimeout(
    url,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://www.youtube.com',
        referer: 'https://www.youtube.com/',
        'accept-language': 'ru-RU,ru;q=0.9,en;q=0.8',
        ...headers,
      },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    },
    timeoutMs
  );
}

function ytReadText(value) {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return '';
  if (typeof value.simpleText === 'string') return value.simpleText;
  if (Array.isArray(value.runs)) return value.runs.map((r) => (r && r.text) || '').join('');
  return '';
}

function ytParseDuration(value) {
  const parts = String(value || '')
    .trim()
    .split(':')
    .map((p) => Number(p));
  if (!parts.length || parts.length > 3 || parts.some((n) => !Number.isFinite(n))) return 0;
  return parts.reduce((total, n) => total * 60 + n, 0);
}

function ytCollectSearch(data, lim) {
  const videos = [];
  const walk = (node) => {
    if (videos.length >= lim * 3) return;
    if (Array.isArray(node)) {
      for (const child of node) walk(child);
      return;
    }
    if (!node || typeof node !== 'object') return;
    if (node.videoRenderer) videos.push(node.videoRenderer);
    if (node.compactVideoRenderer) videos.push(node.compactVideoRenderer);
    for (const child of Object.values(node)) {
      if (child && typeof child === 'object') walk(child);
    }
  };
  walk(data && data.contents);
  const seen = new Set();
  const collection = [];
  for (const v of videos) {
    if (!v || !v.videoId) continue;
    const id = String(v.videoId);
    if (seen.has(id)) continue;
    const title = ytReadText(v.title).trim();
    if (!title) continue;
    seen.add(id);
    let artist = ytReadText(v.ownerText);
    if (!artist) artist = ytReadText(v.longBylineText);
    if (!artist) artist = ytReadText(v.shortBylineText);
    const thumbs = v.thumbnail && Array.isArray(v.thumbnail.thumbnails) ? v.thumbnail.thumbnails : [];
    const lastThumb = thumbs.length ? thumbs[thumbs.length - 1] : null;
    const cover = (
      lastThumb && lastThumb.url ? String(lastThumb.url) : `https://i.ytimg.com/vi/${id}/hqdefault.jpg`
    ).replace(/^http:\/\//, 'https://');
    collection.push({
      provider: 'youtube',
      providerId: id,
      title,
      artist: artist || 'YouTube',
      durationSec: ytParseDuration(ytReadText(v.lengthText)),
      cover,
      permalink: `https://www.youtube.com/watch?v=${id}`,
      streamable: true,
    });
    if (collection.length >= lim) break;
  }
  return collection;
}

function ytExtractInitialData(html) {
  const m = /ytInitialData\s*=\s*\{/.exec(html);
  if (!m) return null;
  const start = m.index + m[0].length - 1;
  const endLimit = Math.min(html.length, start + 6 * 1024 * 1024);
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < endLimit; i++) {
    const c = html.charCodeAt(i);
    if (inString) {
      if (escaped) escaped = false;
      else if (c === 0x5c) escaped = true;
      else if (c === 0x22) inString = false;
      continue;
    }
    if (c === 0x22) inString = true;
    else if (c === 0x7b) depth++;
    else if (c === 0x7d) {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

async function ytSearchHtml(q, lim) {
  const res = await fetchWithTimeout(
    `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}&hl=ru&gl=RU`,
    {
      headers: {
        'user-agent': YT_CHROME_UA,
        'accept-language': 'ru-RU,ru;q=0.9,en;q=0.8',
        accept: 'text/html,application/xhtml+xml',
      },
    },
    9000
  );
  if (!res.ok) throw new Error(`HTML HTTP ${res.status}`);
  const html = await res.text();
  const data = ytExtractInitialData(html);
  if (!data) throw new Error('HTML: нет ytInitialData');
  return ytCollectSearch(data, lim);
}

async function ytSearchInnerTube(q, lim, clientVersion) {
  const res = await ytPost(
    YT_SEARCH_URL,
    {
      context: { client: { clientName: 'WEB', clientVersion, hl: 'ru', gl: 'RU' } },
      query: q,
    },
    {
      'user-agent': YT_CHROME_UA,
      'x-youtube-client-name': '1',
      'x-youtube-client-version': clientVersion,
    },
    6000
  );
  if (!res.ok) {
    if (res.body && res.body.cancel) res.body.cancel().catch(() => {});
    throw new Error(`HTTP ${res.status}`);
  }
  const collection = ytCollectSearch(await readResponseBody(res, 6000, 'json'), lim);
  if (!collection.length) throw new Error('0 результатов');
  return collection;
}

async function handleYtSearch(url) {
  const q = String(url.searchParams.get('q') || '').trim();
  if (q.length < 2) return json({ collection: [], query: q }, 200, { 'cache-control': 'public, max-age=60' });
  const lim = Math.min(50, Math.max(1, Number(url.searchParams.get('limit')) || 20));
  const cacheKey = `${q.toLowerCase()}|${lim}`;
  const cached = cacheGet(ytSearchCache, cacheKey);
  if (cached) return json(cached, 200, { 'cache-control': 'public, max-age=120' });
  const now = new Date();
  const ymd = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}${String(
    now.getUTCDate()
  ).padStart(2, '0')}`;
  const clientVersion = `2.${ymd}.08.00`;
  const errors = [];
  const run = async (name, fn) => {
    try {
      return await fn();
    } catch (e) {
      errors.push(`${name}: ${e && e.message ? e.message : e}`);
      return null;
    }
  };
  // InnerTube and the HTML results page are raced: whichever answers with a
  // non-empty list first wins, so a slow/bot-blocked InnerTube never adds its
  // full timeout to the user's search.
  const tasks = [
    run('InnerTube', () => ytSearchInnerTube(q, lim, clientVersion)),
    run('HTML', () =>
      ytSearchHtml(q, lim).then((collection) => {
        if (!collection.length) throw new Error('0 результатов');
        return collection;
      })
    ),
  ];
  const collection = await new Promise((resolve) => {
    let remaining = tasks.length;
    let settled = false;
    for (const task of tasks) {
      task.then((col) => {
        remaining--;
        if (settled) return;
        if (col) {
          settled = true;
          resolve(col);
        } else if (remaining === 0) {
          settled = true;
          resolve(null);
        }
      });
    }
  });
  if (collection) {
    const payload = { collection, query: q };
    cacheSet(ytSearchCache, cacheKey, payload);
    return json(payload, 200, { 'cache-control': 'public, max-age=120' });
  }
  return fail(`YouTube search: ${errors.join('; ')}`);
}

function ytAudioRank(format) {
  const mime = String((format && format.mimeType) || '').toLowerCase();
  const bitrate = Number(format && format.bitrate) || 0;
  if (mime.startsWith('audio/mp4')) return 1000000 + bitrate;
  if (mime.startsWith('audio/webm')) return 800000 + bitrate;
  if (mime.startsWith('audio/')) return 500000 + bitrate;
  return 0;
}

function ytExtractJsonAfter(html, marker) {
  const idx = String(html || '').indexOf(marker);
  if (idx < 0) return null;
  let i = idx + marker.length;
  while (i < html.length && /\s/.test(html[i])) i++;
  if (html[i] !== '{') return null;
  const start = i;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (; i < html.length; i++) {
    const ch = html[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') {
      inStr = true;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function ytRankedAudioFormats(data, excluded) {
  const streaming = (data && data.streamingData) || {};
  const formats = [
    ...(Array.isArray(streaming.adaptiveFormats) ? streaming.adaptiveFormats : []),
    ...(Array.isArray(streaming.formats) ? streaming.formats : []),
  ];
  return formats
    .filter(
      (f) =>
        f &&
        typeof f.url === 'string' &&
        f.url.startsWith('https://') &&
        !excluded.has(f.url) &&
        ytAudioRank(f) > 0
    )
    .sort((a, b) => ytAudioRank(b) - ytAudioRank(a));
}

function ytCacheAudio(videoId, format, profile, ua) {
  let expiresAt = Date.now() + 25 * 60 * 1000;
  try {
    const expire = Number(new URL(format.url).searchParams.get('expire')) * 1000;
    if (Number.isFinite(expire) && expire > Date.now()) {
      expiresAt = Math.min(expire - 60000, Date.now() + 25 * 60 * 1000);
    }
  } catch {
    // Keep conservative TTL for unusual URLs.
  }
  const entry = {
    url: format.url,
    mimeType: String(format.mimeType || 'audio/mp4'),
    ua,
    profile,
    itag: format.itag,
    contentLength: Math.max(0, Number(format.contentLength) || 0),
    expiresAt,
  };
  ytAudioCache.set(videoId, entry);
  if (ytAudioCache.size > 256) ytAudioCache.delete(ytAudioCache.keys().next().value);
  return entry;
}

// InnerTube player calls from Cloudflare egress can be bot-checked across every
// client profile at once. The public watch page still exposes
// ytInitialPlayerResponse with direct googlevideo audio formats, so it is the
// last resolver fallback before giving up.
async function ytResolveAudioHtml(videoId, excluded = new Set(), session = null, signal = null) {
  const visitor = session || (await ytGetVisitor());
  const htmlHeaders = {
    'user-agent': YT_CHROME_UA,
    'accept-language': 'ru-RU,ru;q=0.9,en;q=0.8',
  };
  if (visitor && visitor.cookie) htmlHeaders.cookie = visitor.cookie;
  const res = await fetchWithTimeout(
    `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&bpctr=9999999999&has_verified=1`,
    { headers: htmlHeaders, ...(signal ? { signal } : {}) },
    3500
  );
  if (!res.ok) {
    if (res.body && res.body.cancel) res.body.cancel().catch(() => {});
    throw new Error(`HTML HTTP ${res.status}`);
  }
  const data = ytExtractJsonAfter(await readResponseBody(res, 4500, 'text', 6 * 1024 * 1024), 'ytInitialPlayerResponse =');
  if (!data) throw new Error('HTML: нет ytInitialPlayerResponse');
  const status = String((data.playabilityStatus && data.playabilityStatus.status) || '');
  if (status !== 'OK') {
    const reason = (data.playabilityStatus && data.playabilityStatus.reason) || '';
    throw new Error(`HTML: ${status || 'no status'} ${reason}`.trim());
  }
  const ranked = ytRankedAudioFormats(data, excluded);
  if (!ranked.length) throw new Error('HTML: нет прямого аудио-потока');
  return ytCacheAudio(videoId, ranked[0], 'HTML', YT_CHROME_UA);
}

// Public Invidious instances reachable from Cloudflare egress. They proxy
// YouTube's audio fMP4 through their own network, so `local=true` media URLs
// keep playing when youtube.com bot-checks the Worker's IP. Hosts are raced in
// parallel; each candidate URL is validated with a real 16 KiB Range request
// (the fMP4 init + sidx fit in ~1.2 KiB) before it is cached for the HLS/stream
// handlers. Hosts with a working latest_version endpoint take that single
// request fast path first and fall back to the API format list.
const YT_INVIDIOUS_HOSTS = [
  { base: 'https://invi.susurrando.com', latest: true },
  { base: 'https://invidious.protokolla.fi', latest: true },
  { base: 'https://inv.riverside.rocks', latest: true },
  { base: 'https://y.com.sb', latest: true },
  { base: 'https://yt.chocolatemoo53.com', latest: true },
  { base: 'https://invidious.darkness.services', latest: false },
];
const YT_INVIDIOUS_API_TIMEOUT_MS = 3000;
const YT_INVIDIOUS_PROBE_TIMEOUT_MS = 3500;
const YT_INVIDIOUS_TOTAL_TIMEOUT_MS = 6000;
const YT_INVIDIOUS_HOST_BUDGET_MS = 5000;
const YT_INVIDIOUS_PROBE_BYTES = 16384;
const YT_INVIDIOUS_PROBE_END = YT_INVIDIOUS_PROBE_BYTES - 1;
const YT_INVIDIOUS_PROBE_RANGE = `bytes=0-${YT_INVIDIOUS_PROBE_END}`;
const YT_INVIDIOUS_RETRY_DELAY_MS = 150;
const YT_RESOLVE_TOTAL_TIMEOUT_MS = 6500;
const YT_EDGE_CACHE_PREFIX = 'https://yt-audio.vkmu.internal/v2/';

function ytInvidiousHostBase(host) {
  return typeof host === 'string' ? host : String((host && host.base) || '');
}

function ytInvidiousHostLatest(host) {
  return !!(host && typeof host === 'object' && host.latest);
}

function ytErrorText(error) {
  return error && error.message ? String(error.message) : String(error);
}

function ytBytesToBase64(bytes) {
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(bytes.length, i + step)));
  }
  return btoa(binary);
}

function ytBase64ToBytes(value) {
  try {
    const binary = atob(String(value || ''));
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function ytEdgeCache() {
  try {
    return typeof caches !== 'undefined' && caches && caches.default ? caches.default : null;
  } catch {
    return null;
  }
}

async function ytLoadEdgeEntry(videoId) {
  const cache = ytEdgeCache();
  if (!cache) return null;
  try {
    const res = await cache.match(
      new Request(YT_EDGE_CACHE_PREFIX + encodeURIComponent(videoId), { method: 'GET' })
    );
    if (!res || !res.ok) return null;
    const data = await res.json();
    if (!data || typeof data.url !== 'string' || !/^https:\/\//i.test(data.url)) return null;
    if (!(Number(data.expiresAt) > Date.now() + 60000)) return null;
    const entry = { ...data };
    delete entry.firstBytesB64;
    delete entry.firstEnd;
    if (typeof data.firstBytesB64 === 'string') {
      const bytes = ytBase64ToBytes(data.firstBytesB64);
      if (bytes && bytes.length) {
        entry.firstBytes = bytes;
        entry.firstEnd = bytes.length - 1;
      }
    }
    return entry;
  } catch {
    return null;
  }
}

async function ytStoreEdgeEntry(videoId, entry) {
  const cache = ytEdgeCache();
  if (!cache || !entry) return;
  try {
    const ttl = Math.max(
      0,
      Math.min(600, Math.floor((Number(entry.expiresAt) - Date.now() - 60000) / 1000))
    );
    if (ttl < 60) return;
    const copy = { ...entry };
    if (copy.firstBytes) {
      copy.firstBytesB64 = ytBytesToBase64(copy.firstBytes);
      delete copy.firstBytes;
    }
    delete copy.firstEnd;
    await cache.put(
      new Request(YT_EDGE_CACHE_PREFIX + encodeURIComponent(videoId), { method: 'GET' }),
      new Response(JSON.stringify(copy), {
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': `public, max-age=${ttl}`,
        },
      })
    );
  } catch {
    // Edge cache is an optimisation; resolve still works from memory/upstream.
  }
}

function ytStoreEdgeEntryBackground(videoId, entry, ctx) {
  const task = ytStoreEdgeEntry(videoId, entry).catch(() => {});
  if (ctx && typeof ctx.waitUntil === 'function') {
    try {
      ctx.waitUntil(task);
    } catch {
      // Request context already finalised; the cache write stays best-effort.
    }
  }
}

// Signed stream descriptors let HLS init/segment requests open the resolved
// googlevideo URL directly. Without this each Worker isolate that receives a
// range request has to re-run YouTube extraction on its own egress IP, where
// profiles are bot-checked unpredictably and answer 502 after ~6 s.
const YT_STREAM_TOKEN_SECRET = 'vkmu-yt-hls-stream-token-v1:7c1f2a9d4e6b8053f1a2c4d6e8b9a0c2';
const YT_STREAM_TOKEN_MAX_LEN = 12288;
let ytStreamTokenKey = null;

function ytProfileUa(profile) {
  const hit = YT_PROFILES.find((p) => p.name === profile);
  return hit ? hit.ua : YT_CHROME_UA;
}

function ytTokenKey() {
  if (!ytStreamTokenKey) {
    const raw = new TextEncoder().encode(YT_STREAM_TOKEN_SECRET);
    ytStreamTokenKey = globalThis.crypto.subtle
      .importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
      .catch((e) => {
        ytStreamTokenKey = null;
        throw e;
      });
  }
  return ytStreamTokenKey;
}

async function ytTokenSignature(payload) {
  const key = await ytTokenKey();
  const sig = await globalThis.crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload));
  return ytBytesToBase64(new Uint8Array(sig).slice(0, 16))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function ytSafeEqual(a, b) {
  const x = String(a || '');
  const y = String(b || '');
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

async function ytMakeStreamToken(videoId, entry) {
  // Keep the signed token valid well past the upstream URL's own expiry: a
  // locked phone can sit on the same playlist for hours before the next
  // segment request arrives. When the embedded googlevideo URL has expired,
  // handleYtStream rotates to a fresh resolve instead of rejecting the token.
  const expiresAt = Math.max(
    Number(entry && entry.expiresAt) || 0,
    Date.now() + 6 * 60 * 60 * 1000
  );
  const payload = base64UrlEncode(
    JSON.stringify({
      v: 1,
      i: String(videoId),
      u: String((entry && entry.url) || ''),
      m: String((entry && entry.mimeType) || 'audio/mp4'),
      p: String((entry && entry.profile) || ''),
      h: String((entry && entry.host) || ''),
      l: Math.max(0, Number(entry && entry.contentLength) || 0),
      e: Math.floor(expiresAt / 1000),
    })
  );
  return `${payload}.${await ytTokenSignature(payload)}`;
}

async function ytVerifyStreamToken(token, videoId) {
  const raw = String(token || '');
  if (!raw || raw.length > YT_STREAM_TOKEN_MAX_LEN) return null;
  const dot = raw.lastIndexOf('.');
  if (dot <= 0 || dot === raw.length - 1) return null;
  const payload = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  const expected = await ytTokenSignature(payload);
  if (!ytSafeEqual(sig, expected)) return null;
  let data = null;
  try {
    data = JSON.parse(base64UrlDecode(payload));
  } catch {
    return null;
  }
  if (!data || data.v !== 1 || data.i !== String(videoId)) return null;
  if (!(Number(data.e) * 1000 > Date.now() + 30000)) return null;
  if (typeof data.u !== 'string' || !/^https:\/\//i.test(data.u)) return null;
  const profile = typeof data.p === 'string' && data.p ? data.p : 'TOKEN';
  return {
    url: data.u,
    mimeType: typeof data.m === 'string' && data.m ? data.m : 'audio/mp4',
    ua: ytProfileUa(profile),
    profile,
    host: typeof data.h === 'string' ? data.h : '',
    contentLength: Math.max(0, Number(data.l) || 0),
    expiresAt: Number(data.e) * 1000,
  };
}

function ytInvidiousCandidates(host, data, videoId) {
  const formats = Array.isArray(data && data.adaptiveFormats) ? data.adaptiveFormats : [];
  const mp4 = [];
  const urls = new Set();
  for (const f of formats) {
    if (!f || typeof f.url !== 'string' || !f.url) continue;
    const type = String(f.type || f.mimeType || '');
    if (!/^audio\/mp4(\s*;|$)/i.test(type)) continue;
    let url;
    try {
      url = new URL(f.url, host + '/').toString();
    } catch {
      continue;
    }
    if (!/^https:\/\//i.test(url) || urls.has(url)) continue;
    urls.add(url);
    mp4.push({
      url,
      itag: String(f.itag || ''),
      mimeType: type || 'audio/mp4',
      contentLength: Math.max(0, Number(f.clen || f.contentLength) || 0),
      bitrate: Number(f.bitrate) || 0,
    });
  }
  const rank = (c) =>
    (c.itag === '140' ? 400000 : c.itag === '139' ? 300000 : 0) + Math.min(99999, c.bitrate);
  mp4.sort((a, b) => rank(b) - rank(a));
  const preferred = [];
  for (const itag of ['140', '139', '234', '233']) {
    const hit = mp4.find((c) => c.itag === itag);
    if (hit) preferred.push(hit);
  }
  for (const c of mp4) if (!preferred.includes(c)) preferred.push(c);
  const out = [];
  const seen = new Set();
  const add = (c) => {
    if (!c || !c.url || seen.has(c.url) || !/^https:\/\//i.test(c.url)) return;
    seen.add(c.url);
    out.push(c);
  };
  for (const c of preferred.slice(0, 2)) {
    add(c);
    if (c.itag === '140' || c.itag === '139') {
      add({
        url: `${host}/latest_version?id=${encodeURIComponent(videoId)}&itag=${c.itag}&local=true`,
        itag: c.itag,
        mimeType: c.mimeType,
        contentLength: 0,
        bitrate: c.bitrate,
      });
    }
  }
  if (!out.length) {
    add({
      url: `${host}/latest_version?id=${encodeURIComponent(videoId)}&itag=140&local=true`,
      itag: '140',
      mimeType: 'audio/mp4; codecs="mp4a.40.2"',
      contentLength: 0,
      bitrate: 0,
    });
  }
  return out;
}

async function ytInvidiousProbe(candidate, { retry = true, signal = null } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt < (retry ? 2 : 1); attempt++) {
    if (signal && signal.aborted) throw new Error('запрос отменён');
    let res;
    try {
      res = await fetchWithTimeout(
        candidate.url,
        {
          method: 'GET',
          headers: {
            'user-agent': YT_CHROME_UA,
            accept: '*/*',
            'accept-language': 'en-US,en;q=0.9',
            range: YT_INVIDIOUS_PROBE_RANGE,
          },
          ...(signal ? { signal } : {}),
        },
        YT_INVIDIOUS_PROBE_TIMEOUT_MS
      );
    } catch (e) {
      lastErr = e;
      break;
    }
    if (res.status === 200 || res.status === 206) {
      let buf;
      try {
        buf = await readResponseBody(res, YT_INVIDIOUS_PROBE_TIMEOUT_MS, 'bytes', YT_INVIDIOUS_PROBE_BYTES * 2);
      } catch (e) {
        lastErr = e;
        continue;
      }
      const contentType = String(res.headers.get('content-type') || candidate.mimeType || 'audio/mp4')
        .split(',')[0]
        .trim();
      const lowerType = contentType.toLowerCase();
      if (!lowerType.startsWith('audio/') && !lowerType.startsWith('application/octet-stream')) {
        lastErr = new Error(`не аудио (${contentType || '?'})`);
        break;
      }
      if (buf.length < 16) {
        lastErr = new Error('короткий ответ');
        break;
      }
      const found = ytFindInitAndSidx(buf);
      if (!found.initEnd || !found.sidx) {
        lastErr = new Error('нет fMP4-индекса');
        break;
      }
      const cr = ytParseContentRange(res.headers.get('content-range'));
      let total = Math.max(0, Number(candidate.contentLength) || 0);
      if (cr && cr.total) total = cr.total;
      else if (res.status === 200) total = buf.length;
      const first = buf.length > YT_INVIDIOUS_PROBE_BYTES ? buf.slice(0, YT_INVIDIOUS_PROBE_BYTES) : buf;
      const finalUrl = /^https:\/\//i.test(String(res.url || '')) ? String(res.url) : candidate.url;
      return {
        bytes: first,
        finalUrl,
        contentType: lowerType.startsWith('audio/') ? contentType : candidate.mimeType || 'audio/mp4',
        total,
        initEnd: found.initEnd,
        sidxSize: found.sidx.size,
      };
    }
    if (res.body && res.body.cancel) res.body.cancel().catch(() => {});
    lastErr = new Error(`HTTP ${res.status}`);
    if ((res.status === 403 || res.status === 429) && attempt === 0) {
      await new Promise((resolve) => setTimeout(resolve, YT_INVIDIOUS_RETRY_DELAY_MS));
      continue;
    }
    break;
  }
  throw lastErr || new Error('поток отклонён');
}

function ytInvidiousExpiresAt(url) {
  let expiresAt = Date.now() + 10 * 60 * 1000;
  try {
    const expire = Number(new URL(url).searchParams.get('expire')) * 1000;
    if (Number.isFinite(expire) && expire > Date.now()) {
      expiresAt = Math.min(expire - 60000, Date.now() + 15 * 60 * 1000);
    }
  } catch {
    // Keep the conservative default TTL.
  }
  return Math.max(Date.now() + 60000, expiresAt);
}

async function ytInvidiousFromHost(host, videoId, excluded, signal = null) {
  const base = ytInvidiousHostBase(host);
  const startedAt = Date.now();
  const errors = [];
  const fail = (msg) => {
    if (msg) errors.push(msg);
    throw new Error(`${base}: ${errors.join('; ')}`);
  };
  const makeEntry = (candidate, probe) => {
    const finalUrl = probe.finalUrl || candidate.url;
    return {
      url: finalUrl,
      mimeType: probe.contentType || candidate.mimeType || 'audio/mp4',
      ua: YT_CHROME_UA,
      profile: 'INVIDIOUS',
      itag: candidate.itag,
      contentLength: probe.total || candidate.contentLength || 0,
      expiresAt: ytInvidiousExpiresAt(finalUrl),
      host: base,
      firstBytes: probe.bytes,
      firstEnd: probe.bytes.length - 1,
      initEnd: probe.initEnd,
    };
  };

  // Fast path: latest_version redirects straight to a signed fMP4 stream, so
  // a host that serves it validates in one request instead of API + probe.
  if (ytInvidiousHostLatest(host)) {
    const latestUrl = `${base}/latest_version?id=${encodeURIComponent(videoId)}&itag=140&local=true`;
    if (!excluded.has(latestUrl)) {
      const latestCandidate = {
        url: latestUrl,
        itag: '140',
        mimeType: 'audio/mp4; codecs="mp4a.40.2"',
        contentLength: 0,
      };
      try {
        const probe = await ytInvidiousProbe(latestCandidate, { retry: false, signal });
        const finalUrl = probe.finalUrl || latestCandidate.url;
        if (!excluded.has(finalUrl)) return makeEntry(latestCandidate, probe);
        errors.push('URL исключён');
      } catch (e) {
        errors.push(ytErrorText(e));
        if ((signal && signal.aborted) || Date.now() - startedAt > YT_INVIDIOUS_HOST_BUDGET_MS) fail('');
      }
    }
  }

  const apiUrl =
    `${base}/api/v1/videos/${encodeURIComponent(videoId)}` +
    '?fields=title,lengthSeconds,liveNow,adaptiveFormats&local=true';
  let res;
  try {
    res = await fetchWithTimeout(
      apiUrl,
      {
        headers: {
          'user-agent': YT_CHROME_UA,
          accept: 'application/json',
          'accept-language': 'en-US,en;q=0.9',
        },
        ...(signal ? { signal } : {}),
      },
      YT_INVIDIOUS_API_TIMEOUT_MS
    );
  } catch (e) {
    fail(ytErrorText(e));
  }
  if (!res.ok) {
    let detail = '';
    const type = String(res.headers.get('content-type') || '').toLowerCase();
    if (type.includes('json')) {
      try {
        const data = await readResponseBody(res, YT_INVIDIOUS_API_TIMEOUT_MS, 'json', 256 * 1024);
        if (data && data.error) detail = `: ${String(data.error).slice(0, 120)}`;
      } catch {
        // keep the status when the body is not readable JSON
      }
    }
    if (res.body && res.body.cancel) res.body.cancel().catch(() => {});
    fail(`API HTTP ${res.status}${detail}`);
  }
  let data;
  try {
    data = await readResponseBody(res, YT_INVIDIOUS_API_TIMEOUT_MS, 'json', 1024 * 1024);
  } catch {
    fail('API не JSON');
  }
  if (!data || typeof data !== 'object') fail('API пустой ответ');
  if (data.error) fail(String(data.error).slice(0, 120));
  if (data.liveNow) fail('прямой эфир');
  const candidates = ytInvidiousCandidates(base, data, videoId).filter(
    (c) => !excluded.has(c.url) && !/\/latest_version\?/.test(c.url)
  );
  if (!candidates.length) fail('нет audio/mp4');
  let lastErr = null;
  for (const candidate of candidates) {
    if ((signal && signal.aborted) || Date.now() - startedAt > YT_INVIDIOUS_HOST_BUDGET_MS) break;
    try {
      const probe = await ytInvidiousProbe(candidate, { signal });
      const finalUrl = probe.finalUrl || candidate.url;
      if (excluded.has(finalUrl)) {
        lastErr = new Error('URL исключён');
        continue;
      }
      return makeEntry(candidate, probe);
    } catch (e) {
      lastErr = e;
    }
  }
  fail(lastErr ? ytErrorText(lastErr) : 'аудио не открылось');
}

async function ytRaceWithTimeout(promises, ms) {
  let timer = null;
  try {
    return await Promise.race([
      Promise.any(promises),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`таймаут ${Math.round(ms / 1000)} с`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function ytResolveInvidious(videoId, { excluded = new Set(), skipped = new Set(), ctx = null, signal = null } = {}) {
  const hosts = YT_INVIDIOUS_HOSTS.filter((host) => {
    const base = ytInvidiousHostBase(host);
    if (!base) return false;
    if (skipped.has('INVIDIOUS') || skipped.has(base) || skipped.has('INVIDIOUS:' + base)) return false;
    try {
      if (skipped.has('INVIDIOUS:' + new URL(base).hostname)) return false;
    } catch {
      return false;
    }
    return true;
  });
  if (!hosts.length) throw new Error('Invidious: все зеркала пропущены');
  // One controller cancels every losing mirror as soon as a validated stream
  // lands (or the OuterTube race/Invidious race settles elsewhere), so failed
  // and slower hosts stop spending sockets and CPU in the background.
  const raceCtrl = new AbortController();
  const onOuterAbort = () => raceCtrl.abort();
  if (signal) {
    if (signal.aborted) raceCtrl.abort();
    else signal.addEventListener('abort', onOuterAbort, { once: true });
  }
  let entry;
  try {
    entry = await ytRaceWithTimeout(
      hosts.map((host) => ytInvidiousFromHost(host, videoId, excluded, raceCtrl.signal)),
      YT_INVIDIOUS_TOTAL_TIMEOUT_MS
    );
  } catch (agg) {
    const errors = (agg && Array.isArray(agg.errors) ? agg.errors : [agg])
      .map(ytErrorText)
      .slice(0, 6);
    throw new Error(`Invidious: ${errors.join('; ')}`);
  } finally {
    raceCtrl.abort();
    if (signal) signal.removeEventListener('abort', onOuterAbort);
  }
  ytAudioCache.set(videoId, entry);
  if (ytAudioCache.size > 256) ytAudioCache.delete(ytAudioCache.keys().next().value);
  ytStoreEdgeEntryBackground(videoId, entry, ctx);
  return entry;
}

const ytResolveInflight = new Map();
const ytNegativeCache = new Map();

async function ytPlayerProfile(videoId, profile, session, excluded, signal = null) {
  const res = await ytPost(
    YT_PLAYER_URL,
    {
      context: { client: ytClient(profile, session) },
      videoId,
      contentCheckOk: true,
      racyCheckOk: true,
    },
    {
      'user-agent': profile.ua,
      'x-youtube-client-name': String(profile.clientId),
      'x-youtube-client-version': profile.version,
      ...(session && session.visitorData ? { 'x-goog-visitor-id': session.visitorData } : {}),
      ...(session && session.cookie ? { cookie: session.cookie } : {}),
    },
    10000,
    signal
  );
  if (!res.ok) {
    if (res.body && res.body.cancel) res.body.cancel().catch(() => {});
    throw new Error(`${profile.name}: HTTP ${res.status}`);
  }
  const data = await readResponseBody(res, 10000, 'json', 2 * 1024 * 1024);
  const playability = (data && data.playabilityStatus) || {};
  const status = String(playability.status || '');
  if (status !== 'OK') {
    throw new Error(`${profile.name}: ${status || 'no status'} ${playability.reason || ''}`.trim());
  }
  const streaming = (data && data.streamingData) || {};
  const formats = [
    ...(Array.isArray(streaming.adaptiveFormats) ? streaming.adaptiveFormats : []),
    ...(Array.isArray(streaming.formats) ? streaming.formats : []),
  ];
  const ranked = formats
    .filter(
      (f) =>
        f &&
        typeof f.url === 'string' &&
        f.url.startsWith('https://') &&
        !excluded.has(f.url) &&
        ytAudioRank(f) > 0
    )
    .sort((a, b) => ytAudioRank(b) - ytAudioRank(a));
  if (!ranked.length) {
    throw new Error(`${profile.name}: нет прямого аудио-потока (форматов ${formats.length})`);
  }
  return ytCacheAudio(videoId, ranked[0], profile.name, profile.ua);
}

// Resolve the audio URL as fast as possible: race every InnerTube client
// profile and the watch-page HTML in parallel. From Cloudflare egress YouTube
// bot-checks all of them, so a staggered Invidious race starts 150 ms later and
// normally wins; on a network where InnerTube answers, it never runs. Invidious
// entries are also written to the colo edge cache because HLS init and segment
// requests arrive as separate Worker invocations. A short negative cache keeps
// repeated taps instant when every source is challenged.
function ytEntryUsable(entry, excluded, skipped) {
  if (!entry || !entry.url) return false;
  if (excluded.has(entry.url)) return false;
  if (!(entry.expiresAt > Date.now() + 60000)) return false;
  if (skipped.has(entry.profile)) return false;
  if (entry.profile === 'INVIDIOUS') {
    if (skipped.has('INVIDIOUS')) return false;
    if (entry.host && (skipped.has(entry.host) || skipped.has('INVIDIOUS:' + entry.host))) return false;
  }
  return true;
}

function ytCollectErrors(err, out = []) {
  if (!err) return out;
  if (Array.isArray(err.errors)) {
    for (const item of err.errors) ytCollectErrors(item, out);
  } else if (Array.isArray(err)) {
    for (const item of err) ytCollectErrors(item, out);
  } else {
    out.push(err && err.message ? err.message : String(err));
  }
  return out;
}

async function ytResolveAudio(videoId, { excludeUrls = null, skipProfiles = null, ctx = null } = {}) {
  const excluded = excludeUrls instanceof Set ? excludeUrls : new Set();
  const skipped = skipProfiles instanceof Set ? skipProfiles : new Set();
  const cached = ytAudioCache.get(videoId);
  if (ytEntryUsable(cached, excluded, skipped)) return cached;
  const clean = !excluded.size && !skipped.size;
  if (clean) {
    const pending = ytResolveInflight.get(videoId);
    if (pending) return pending;
  }
  const run = (async () => {
    if (clean) {
      const edge = await ytLoadEdgeEntry(videoId);
      if (ytEntryUsable(edge, excluded, skipped)) {
        ytAudioCache.set(videoId, edge);
        if (ytAudioCache.size > 256) ytAudioCache.delete(ytAudioCache.keys().next().value);
        return edge;
      }
    }
    const neg = ytNegativeCache.get(videoId);
    if (neg && neg.until > Date.now()) {
      const err = new Error(neg.message);
      err.status = 502;
      throw err;
    }
    // InnerTube and Invidious race from the same tick: InnerTube answers
    // fastest on networks YouTube does not bot-check, while Invidious starts
    // without a stagger so its first validated host is never delayed.
    const invidiousAbort = new AbortController();
    const tubeAbort = new AbortController();
    const invidiousTask = (async () => {
      if (skipped.has('INVIDIOUS')) throw new Error('YouTube: Invidious пропущен');
      return ytResolveInvidious(videoId, { excluded, skipped, ctx, signal: invidiousAbort.signal });
    })();
    const innerTubeTask = (async () => {
      const session = await ytGetVisitor();
      if (tubeAbort.signal.aborted) throw new Error('YouTube: отменено');
      const tasks = [];
      for (const profile of YT_PROFILES) {
        if (skipped.has(profile.name)) continue;
        tasks.push(ytPlayerProfile(videoId, profile, session, excluded, tubeAbort.signal));
      }
      if (!skipped.has('HTML')) tasks.push(ytResolveAudioHtml(videoId, excluded, session, tubeAbort.signal));
      if (!tasks.length) throw new Error('YouTube: все профили пропущены');
      return Promise.any(tasks);
    })();
    try {
      let entry;
      try {
        entry = await ytRaceWithTimeout([innerTubeTask, invidiousTask], YT_RESOLVE_TOTAL_TIMEOUT_MS);
      } finally {
        invidiousAbort.abort();
        tubeAbort.abort();
      }
      ytNegativeCache.delete(videoId);
      // Every winner must land in the colo edge cache, not just Invidious:
      // HLS playlist/init/segment requests arrive in fresh isolates where the
      // in-memory map is empty, and InnerTube URLs are the current fast path.
      await ytStoreEdgeEntry(videoId, entry);
      return entry;
    } catch (agg) {
      const errors = ytCollectErrors(agg);
      const message = `YouTube: не удалось получить аудио (${errors.slice(0, 8).join('; ')})`;
      ytNegativeCache.set(videoId, { until: Date.now() + 15000, message });
      if (ytNegativeCache.size > 128) ytNegativeCache.delete(ytNegativeCache.keys().next().value);
      const err = new Error(message);
      err.status = 502;
      throw err;
    }
  })();
  if (clean) {
    ytResolveInflight.set(videoId, run);
    run
      .finally(() => {
        if (ytResolveInflight.get(videoId) === run) ytResolveInflight.delete(videoId);
      })
      .catch(() => {});
  }
  return run;
}

async function handleYtResolve(url, ctx = null) {
  const id = String(url.searchParams.get('id') || '').trim();
  if (!/^[A-Za-z0-9_-]{11}$/.test(id)) return json({ ok: false, error: 'bad video id' }, 400);
  try {
    const entry = await ytResolveAudio(id, { ctx });
    return json(
      {
        ok: true,
        videoId: id,
        profile: entry.profile,
        mimeType: entry.mimeType,
        contentLength: entry.contentLength,
      },
      200,
      { 'cache-control': 'no-store' }
    );
  } catch (e) {
    return json(
      { ok: false, videoId: id, error: String(e && e.message ? e.message : e).slice(0, 300) },
      200,
      { 'cache-control': 'no-store' }
    );
  }
}

// One upstream fetch stays bounded (usually 1 MiB): googlevideo throttles
// open-ended/large requests starting at 0 to a crawl, while bounded chunks
// answer in ~1s. Client Range requests are satisfied from a stream of bounded
// chunks under one 206 response.
const YT_STREAM_CHUNK = 1024 * 1024;
// Startup only needs the first few seconds of audio: a smaller first upstream
// slice reaches the player sooner, the 1 MiB chunks keep flowing afterwards.
const YT_STREAM_FIRST_CHUNK = 256 * 1024;

function ytParseByteRange(header) {
  if (!header) return { start: 0, end: null, suffix: null };
  const m = /^bytes=(\d*)-(\d*)$/i.exec(String(header).trim());
  if (!m) return null;
  const a = m[1];
  const b = m[2];
  if (a === '' && b === '') return null;
  if (a === '') {
    const n = Number(b);
    if (!Number.isFinite(n) || n <= 0) return null;
    return { start: null, end: null, suffix: Math.floor(n) };
  }
  const start = Number(a);
  if (!Number.isFinite(start) || start < 0) return null;
  if (b === '') return { start: Math.floor(start), end: null, suffix: null };
  const end = Number(b);
  if (!Number.isFinite(end) || end < start) return null;
  return { start: Math.floor(start), end: Math.floor(end), suffix: null };
}

function ytParseContentRange(header) {
  const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(String(header || '').trim());
  if (!m) return null;
  return {
    start: Number(m[1]),
    end: Number(m[2]),
    total: m[3] === '*' ? 0 : Number(m[3]),
  };
}

function ytRange416(total) {
  return new Response(null, {
    status: 416,
    headers: {
      'content-range': `bytes */${total || 0}`,
      'accept-ranges': 'bytes',
      'cache-control': 'no-store',
      ...CORS_HEADERS,
    },
  });
}

async function handleYtStream(request, url, ctx = null) {
  const id = String(url.searchParams.get('id') || '').trim();
  if (!/^[A-Za-z0-9_-]{11}$/.test(id)) return fail('bad video id', 400);
  if (request.method !== 'GET' && request.method !== 'HEAD') return fail('GET required', 405);
  const parsedRange = ytParseByteRange(request.headers.get('range'));
  if (!parsedRange) return ytRange416(0);
  const rawToken = url.searchParams.get('t');
  let tokenEntry = null;
  if (rawToken) {
    tokenEntry = await ytVerifyStreamToken(rawToken, id);
    if (!tokenEntry) return fail('YouTube stream: некорректный токен', 403);
  }

  const excluded = new Set();
  const skipProfiles = new Set();
  let entry = tokenEntry;

  async function openChunk(rangeStart, rangeEnd, { allowSwitchProfile = true, tries = 0, signal = null } = {}) {
    const maxTries = tries || YT_PROFILES.length + 1;
    for (let attempt = 0; attempt < maxTries; attempt++) {
      if (signal && signal.aborted) throw new Error('YouTube stream: запрос отменён');
      if (!entry) entry = await ytResolveAudio(id, { excludeUrls: excluded, skipProfiles, ctx });
      const headers = {
        'user-agent': entry.ua,
        accept: '*/*',
        range: `bytes=${rangeStart}-${rangeEnd}`,
      };
      if (entry.profile !== 'INVIDIOUS') {
        headers.referer = 'https://www.youtube.com/';
        headers.origin = 'https://www.youtube.com';
      }
      let res = null;
      try {
        res = await fetchWithTimeout(
          entry.url,
          { method: 'GET', headers, ...(signal ? { signal } : {}) },
          20000
        );
      } catch (e) {
        if (signal && signal.aborted) throw e;
        if (attempt + 1 >= maxTries) throw e;
      }
      if (res && (res.status === 200 || res.status === 206)) return res;
      if (res && res.body && res.body.cancel) res.body.cancel().catch(() => {});
      // 403 past ~1 MiB means the cached client URL is range-gated; temporary
      // 429/5xx means one backend or host is unhealthy. Both rotate to a fresh
      // resolve instead of surfacing a dead stream to the player. During
      // playback only the URL is excluded (the same profile may issue a fresh
      // one); an initial chunk also drops that profile/host from the race so
      // the next attempt cannot pick the same failing source.
      if (
        !res ||
        res.status === 403 ||
        res.status === 404 ||
        res.status === 410 ||
        res.status === 429 ||
        res.status >= 500
      ) {
        excluded.add(entry.url);
        if (allowSwitchProfile && entry.profile === 'INVIDIOUS' && entry.host) {
          skipProfiles.add('INVIDIOUS:' + entry.host);
        } else if (allowSwitchProfile && entry.profile) {
          skipProfiles.add(entry.profile);
        }
        ytAudioCache.delete(id);
        entry = null;
        continue;
      }
      return res;
    }
    return null;
  }

  try {
    if (!entry) entry = await ytResolveAudio(id, { excludeUrls: excluded, skipProfiles, ctx });
  } catch (e) {
    return fail(`YouTube stream: ${e && e.message ? e.message : e}`, 502);
  }

  let total = Math.max(0, Number(entry.contentLength) || 0);
  let desiredStart = parsedRange.start == null ? 0 : parsedRange.start;
  let desiredEnd = parsedRange.end;

  if (parsedRange.suffix != null) {
    if (!total) {
      const probe = await openChunk(0, 0, { allowSwitchProfile: true });
      if (!probe) return fail('YouTube stream: все форматы отклонили запрос', 502);
      if (probe.status === 416) {
        const t = ytParseContentRange(probe.headers.get('content-range'));
        if (probe.body && probe.body.cancel) probe.body.cancel().catch(() => {});
        return ytRange416(t ? t.total : 0);
      }
      if (probe.status !== 200 && probe.status !== 206) {
        if (probe.body && probe.body.cancel) probe.body.cancel().catch(() => {});
        return fail(`YouTube stream HTTP ${probe.status}`, 502);
      }
      const cr = ytParseContentRange(probe.headers.get('content-range'));
      total = (cr && cr.total) || Number(probe.headers.get('content-length')) || 0;
      if (probe.body && probe.body.cancel) probe.body.cancel().catch(() => {});
      if (!total) return fail('YouTube stream: неизвестный размер потока', 502);
    }
    desiredStart = Math.max(0, total - parsedRange.suffix);
    desiredEnd = total - 1;
  } else if (total) {
    if (desiredStart >= total) return ytRange416(total);
    if (desiredEnd != null) desiredEnd = Math.min(desiredEnd, total - 1);
    else desiredEnd = total - 1;
  }

  // The resolver already validated the first 16 KiB of the stream. A closed
  // Range wholly inside that prefix is answered from memory, so startup and
  // small probe ranges never pay a second upstream round-trip.
  if (
    parsedRange.suffix == null &&
    parsedRange.start != null &&
    parsedRange.end != null &&
    total > 0 &&
    entry.firstBytes &&
    entry.firstBytes.length &&
    parsedRange.start >= 0 &&
    parsedRange.start < total
  ) {
    const cachedEnd = Math.min(parsedRange.end, total - 1);
    if (cachedEnd >= parsedRange.start && cachedEnd < entry.firstBytes.length) {
      const slice = entry.firstBytes.slice(parsedRange.start, cachedEnd + 1);
      const headers = {
        'content-type': entry.mimeType || 'audio/mp4',
        'accept-ranges': 'bytes',
        'content-length': String(slice.length),
        'content-range': `bytes ${parsedRange.start}-${cachedEnd}/${total}`,
        'cache-control': 'no-store',
        ...CORS_HEADERS,
      };
      if (request.method === 'HEAD') return new Response(null, { status: 206, headers });
      return new Response(slice, { status: 206, headers });
    }
  }

  // The resolver validated the first 16 KiB of the stream and cached it in
  // entry.firstBytes. An open-ended or wider range that starts at 0 answers
  // immediately from that prefix instead of paying a second upstream round-trip
  // before the player gets its first bytes.
  let first = null;
  let firstBuf = null;
  if (
    parsedRange.suffix == null &&
    desiredStart === 0 &&
    entry.firstBytes &&
    entry.firstBytes.length &&
    total > 0
  ) {
    const maxFirst = desiredEnd - desiredStart + 1;
    const prefixLen = Math.min(entry.firstBytes.length, maxFirst);
    if (prefixLen > 0) {
      first = {
        status: 206,
        headers: new Headers({
          'content-type': entry.mimeType || 'audio/mp4',
          'content-range': `bytes 0-${prefixLen - 1}/${total}`,
        }),
      };
      firstBuf = entry.firstBytes.slice(0, prefixLen);
    }
  }
  if (!first) {
    try {
      const firstEndRequested =
        desiredEnd != null
          ? Math.min(desiredStart + YT_STREAM_FIRST_CHUNK - 1, desiredEnd)
          : desiredStart + YT_STREAM_FIRST_CHUNK - 1;
      first = await openChunk(desiredStart, firstEndRequested, { allowSwitchProfile: true });
    } catch (e) {
      return fail(`YouTube stream: ${e && e.message ? e.message : e}`, 502);
    }
    if (!first) return fail('YouTube stream: все форматы отклонили запрос', 502);
  }
  if (first.status === 416) {
    const cr = ytParseContentRange(first.headers.get('content-range'));
    if (first.body && first.body.cancel) first.body.cancel().catch(() => {});
    return ytRange416((cr && cr.total) || total);
  }
  if (first.status !== 200 && first.status !== 206) {
    if (first.body && first.body.cancel) first.body.cancel().catch(() => {});
    return fail(`YouTube stream HTTP ${first.status}`, 502);
  }

  const contentType = first.headers.get('content-type') || entry.mimeType || 'audio/mp4';
  if (request.method === 'HEAD') {
    if (first.body && first.body.cancel) first.body.cancel().catch(() => {});
    const cr = ytParseContentRange(first.headers.get('content-range'));
    if (cr && cr.total) total = cr.total;
    if (!total) total = Number(first.headers.get('content-length')) || 0;
    if (!total) return fail('YouTube stream: неизвестный размер потока', 502);
    const end = desiredEnd != null ? Math.min(desiredEnd, total - 1) : total - 1;
    if (desiredStart >= total) return ytRange416(total);
    return new Response(null, {
      status: 206,
      headers: {
        'content-type': contentType,
        'accept-ranges': 'bytes',
        'content-length': String(end - desiredStart + 1),
        'content-range': `bytes ${desiredStart}-${end}/${total}`,
        'cache-control': 'no-store',
        ...CORS_HEADERS,
      },
    });
  }

  if (!firstBuf) {
    const headerRange = ytParseContentRange(first.headers.get('content-range'));
    if (first.status === 206 && headerRange && headerRange.total) total = headerRange.total;
    // 206 responses stream straight from the upstream body: buffering the whole
    // 256 KiB first range before responding added its full download time to
    // every cold start. Non-206 or unknown-size responses still buffer below.
    const canStream =
      first.status === 206 &&
      total > 0 &&
      first.body &&
      typeof first.body.getReader === 'function';
    if (!canStream) {
      try {
        firstBuf = new Uint8Array(await first.arrayBuffer());
      } catch (e) {
        return fail(`YouTube stream: ${e && e.message ? e.message : e}`, 502);
      }
    }
  }
  const cr = ytParseContentRange(first.headers.get('content-range'));
  if (firstBuf) {
    if (first.status === 200) {
      if (!total || firstBuf.length > total) total = firstBuf.length;
    } else if (cr && cr.total) {
      total = cr.total;
    }
    if (!total) total = desiredEnd != null ? desiredEnd + 1 : desiredStart + firstBuf.length;
  } else if (cr && cr.total) {
    total = cr.total;
  }
  if (!total) {
    if (first.body && first.body.cancel) first.body.cancel().catch(() => {});
    return fail('YouTube stream: неизвестный размер потока', 502);
  }
  if (desiredEnd == null) desiredEnd = total - 1;
  desiredEnd = Math.min(desiredEnd, total - 1);
  if (desiredStart >= total || desiredEnd < desiredStart) {
    if (first.body && first.body.cancel) first.body.cancel().catch(() => {});
    return ytRange416(total);
  }

  if (firstBuf) {
    if (first.status === 200) {
      // Upstream ignored Range and returned the whole file: keep only the slice.
      const from = desiredStart;
      const to = Math.min(desiredEnd + 1, firstBuf.length);
      firstBuf = firstBuf.slice(from, to);
    }
    const maxFirst = desiredEnd - desiredStart + 1;
    if (firstBuf.length > maxFirst) firstBuf = firstBuf.slice(0, maxFirst);
    if (!firstBuf.length) return fail('YouTube stream: пустой ответ', 502);
  }

  const status = 206;
  const maxFirst = desiredEnd - desiredStart + 1;
  const headers = {
    'content-type': contentType,
    'accept-ranges': 'bytes',
    'content-length': String(maxFirst),
    'content-range': `bytes ${desiredStart}-${desiredEnd}/${total}`,
    'cache-control': 'no-store',
    ...CORS_HEADERS,
  };

  let nextOffset = desiredStart;
  let cancelled = false;
  let pendingBuf = firstBuf;
  let reader = firstBuf ? null : first.body.getReader();
  const streamAbort = new AbortController();
  const body = new ReadableStream({
    async pull(controller) {
      try {
        if (cancelled) return;
        while (nextOffset <= desiredEnd) {
          let chunk = null;
          if (pendingBuf) {
            chunk = pendingBuf;
            pendingBuf = null;
          } else if (reader) {
            const read = await reader.read();
            if (cancelled) return;
            if (read.done) {
              reader = null;
              continue;
            }
            if (read.value && read.value.length) chunk = read.value;
          } else {
            const end = Math.min(nextOffset + YT_STREAM_CHUNK - 1, desiredEnd);
            const res = await openChunk(nextOffset, end, {
              allowSwitchProfile: false,
              tries: 4,
              signal: streamAbort.signal,
            });
            if (cancelled) {
              if (res && res.body && res.body.cancel) res.body.cancel().catch(() => {});
              return;
            }
            if (!res) throw new Error('YouTube stream: все форматы отклонили запрос');
            if (res.status !== 200 && res.status !== 206) {
              if (res.body && res.body.cancel) res.body.cancel().catch(() => {});
              throw new Error(`YouTube stream HTTP ${res.status}`);
            }
            if (res.status === 200) {
              const whole = new Uint8Array(await res.arrayBuffer());
              pendingBuf = nextOffset > 0 ? whole.subarray(nextOffset) : whole;
              continue;
            }
            if (!res.body || typeof res.body.getReader !== 'function') {
              pendingBuf = new Uint8Array(await res.arrayBuffer());
              continue;
            }
            reader = res.body.getReader();
            continue;
          }
          if (!chunk || !chunk.length) continue;
          const remaining = desiredEnd - nextOffset + 1;
          const out = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
          nextOffset += out.length;
          if (cancelled) return;
          controller.enqueue(out);
          if (nextOffset > desiredEnd) {
            if (reader) {
              const doneReader = reader;
              reader = null;
              try {
                doneReader.cancel().catch(() => {});
              } catch {
                // connection already closed
              }
            }
            controller.close();
          }
          return;
        }
        controller.close();
      } catch (e) {
        if (!cancelled) controller.error(e);
      }
    },
    cancel() {
      cancelled = true;
      streamAbort.abort();
      if (reader) {
        const openReader = reader;
        reader = null;
        try {
          openReader.cancel().catch(() => {});
        } catch {
          // already closed
        }
      }
    },
  });
  return new Response(body, { status, headers });
}

// Parse the fMP4 init segment and sidx index from the beginning of an audio
// stream. YouTube's DASH audio for itag 140 is ftyp+moov+sidx followed by
// fixed-duration moof/mdat fragments (each sidx reference is one fragment).
// Exposing those fragments as HLS byte-range segments lets iOS AVPlayer play
// YouTube audio natively (it rejects the raw DASH stream in <audio>).
function ytFindInitAndSidx(bytes) {
  let off = 0;
  let initEnd = 0;
  let sidx = null;
  const len = bytes.length;
  while (off + 8 <= len) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset + off);
    let size = dv.getUint32(0);
    const type = String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]);
    let header = 8;
    if (size === 1) {
      if (off + 16 > len) break;
      size = Number(dv.getBigUint64(8));
      header = 16;
    } else if (size === 0) {
      size = len - off;
    }
    if (size < header || off + size > len) break;
    if (type === 'moov') initEnd = off + size;
    if (type === 'sidx') {
      sidx = { offset: off, size };
      break;
    }
    off += size;
  }
  return { initEnd, sidx };
}

function ytParseSidx(bytes, sidx) {
  const base = sidx.offset;
  const dv = new DataView(bytes.buffer, bytes.byteOffset + base, sidx.size);
  const version = bytes[base + 8];
  const timescale = dv.getUint32(16);
  if (!timescale) return [];
  let p = 20;
  let firstOffset = 0;
  if (version === 0) {
    p += 4; // earliest_presentation_time
    firstOffset = dv.getUint32(p);
    p += 4;
  } else {
    p += 8;
    firstOffset = Number(dv.getBigUint64(p));
    p += 8;
  }
  p += 2; // reserved
  const count = dv.getUint16(p);
  p += 2;
  const refs = [];
  let offset = base + sidx.size + firstOffset;
  for (let i = 0; i < count && p + 12 <= sidx.size; i++) {
    const w1 = dv.getUint32(p);
    const w2 = dv.getUint32(p + 4);
    p += 12;
    const refSize = w1 & 0x7fffffff;
    const refType = w1 >>> 31;
    if (refSize <= 0) continue;
    if (refType === 0) {
      refs.push({ offset, size: refSize, duration: w2 / timescale });
    }
    offset += refSize;
  }
  return refs;
}

async function ytFetchFirstBytes(id, end, ctx = null, seedEntry = null) {
  const excluded = new Set();
  const skipped = new Set();
  let lastErr = null;
  let preset = seedEntry || null;
  const skipEntry = (entry) => {
    excluded.add(entry.url);
    if (entry.profile === 'INVIDIOUS' && entry.host) skipped.add('INVIDIOUS:' + entry.host);
    else if (entry.profile) skipped.add(entry.profile);
    ytAudioCache.delete(id);
  };
  for (let attempt = 0; attempt < 4; attempt++) {
    let entry;
    if (preset) {
      entry = preset;
      preset = null;
    } else {
      entry = await ytResolveAudio(id, { excludeUrls: excluded, skipProfiles: skipped, ctx });
    }
    if (entry.firstBytes && entry.firstBytes.length > end) {
      return { entry, bytes: entry.firstBytes.slice(0, end + 1) };
    }
    const headers = {
      'user-agent': entry.ua,
      accept: '*/*',
      range: `bytes=0-${end}`,
    };
    if (entry.profile !== 'INVIDIOUS') {
      headers.referer = 'https://www.youtube.com/';
      headers.origin = 'https://www.youtube.com';
    }
    let res;
    try {
      res = await fetchWithTimeout(entry.url, { method: 'GET', headers }, 20000);
    } catch (e) {
      // A reset/TLS blip on one googlevideo URL or Invidious host must rotate
      // to the next resolved source, not abort the whole HLS playlist.
      lastErr = e;
      skipEntry(entry);
      continue;
    }
    if (res.status === 200 || res.status === 206) {
      let bytes;
      try {
        bytes = await readResponseBody(res, 20000, 'bytes', 256 * 1024);
      } catch (e) {
        lastErr = e;
        skipEntry(entry);
        continue;
      }
      if (bytes.length > end + 1) bytes = bytes.slice(0, end + 1);
      // Keep the fetched prefix on the cached entry so the player's first
      // /yt/stream or /yt/hls-init request is served from memory/edge cache.
      entry.firstBytes = bytes;
      entry.firstEnd = bytes.length - 1;
      ytStoreEdgeEntryBackground(id, entry, ctx);
      return { entry, bytes };
    }
    if (res.body && res.body.cancel) res.body.cancel().catch(() => {});
    if (
      res.status === 403 ||
      res.status === 404 ||
      res.status === 410 ||
      res.status === 429 ||
      res.status >= 500
    ) {
      skipEntry(entry);
      continue;
    }
    throw new Error(`YouTube HLS: исходный поток HTTP ${res.status}`);
  }
  if (lastErr && lastErr.message) throw lastErr;
  throw new Error('YouTube HLS: не удалось открыть аудиопоток');
}

const YT_SEG_MAX_BYTES = 8 * 1024 * 1024;
const YT_SEG_MAX_INDEX = 100000;

/**
 * One complete HLS segment as a standalone 200 response. The playlist carries
 * offset and size, but both are checked against the signed token's stream
 * length so a malformed URL cannot ask for an unbounded upstream range.
 */
async function handleYtSeg(request, url, ctx = null) {
  const id = String(url.searchParams.get('id') || '').trim();
  if (!/^[A-Za-z0-9_-]{11}$/.test(id)) return fail('bad video id', 400);
  if (request.method !== 'GET' && request.method !== 'HEAD') return fail('GET required', 405);
  const rawToken = url.searchParams.get('t') || '';
  if (!rawToken) return fail('YouTube segment: нет токена', 403);
  const tokenEntry = await ytVerifyStreamToken(rawToken, id);
  if (!tokenEntry) return fail('YouTube segment: некорректный токен', 403);
  const n = Number(url.searchParams.get('n'));
  const offset = Number(url.searchParams.get('o'));
  const length = Number(url.searchParams.get('l'));
  if (
    !Number.isInteger(n) ||
    n < 0 ||
    n >= YT_SEG_MAX_INDEX ||
    !Number.isInteger(offset) ||
    offset < 0 ||
    !Number.isInteger(length) ||
    length <= 0 ||
    length > YT_SEG_MAX_BYTES
  ) {
    return fail('YouTube segment: некорректный диапазон', 400);
  }
  const total = Math.max(0, Number(tokenEntry.contentLength) || 0);
  if (total > 0 && offset + length > total) return ytRange416(total);

  const range = `bytes=${offset}-${offset + length - 1}`;
  const innerUrl = new URL(url.href);
  innerUrl.pathname = url.pathname.replace(/\/yt\/seg$/, '/yt/stream');
  innerUrl.searchParams.delete('n');
  innerUrl.searchParams.delete('o');
  innerUrl.searchParams.delete('l');
  const inner = new Request(innerUrl.href, {
    method: request.method === 'HEAD' ? 'HEAD' : 'GET',
    headers: { range },
  });
  const res = await handleYtStream(inner, innerUrl, ctx);
  if (res.status !== 206) return res;
  if (request.method === 'HEAD') {
    if (res.body && res.body.cancel) res.body.cancel().catch(() => {});
    const headers = new Headers(res.headers);
    headers.delete('content-range');
    headers.set('content-length', String(length));
    return new Response(null, { status: 200, headers });
  }
  const headers = new Headers(res.headers);
  // A segment URL is a complete resource with no Range negotiation: hide the
  // internal byte range and hand AVPlayer a plain 200 fragment.
  headers.delete('content-range');
  headers.set('content-length', String(res.headers.get('content-length') || length));
  return new Response(res.body, { status: 200, headers });
}

async function handleYtHls(request, url, ctx = null) {
  const id = String(url.searchParams.get('id') || '').trim();
  if (!/^[A-Za-z0-9_-]{11}$/.test(id)) return fail('bad video id', 400);
  if (request.method !== 'GET' && request.method !== 'HEAD') return fail('GET required', 405);
  let opened;
  try {
    opened = await ytFetchFirstBytes(id, YT_INVIDIOUS_PROBE_END, ctx);
  } catch (e) {
    return fail(e && e.message ? e.message : e, 502);
  }
  let { bytes } = opened;
  let { initEnd, sidx } = ytFindInitAndSidx(bytes);
  if (!sidx && bytes.length >= YT_INVIDIOUS_PROBE_BYTES) {
    // The index was beyond the probed prefix; ask for one bounded 64 KiB slice.
    try {
      opened = await ytFetchFirstBytes(id, 65535, ctx);
      bytes = opened.bytes;
      ({ initEnd, sidx } = ytFindInitAndSidx(bytes));
    } catch {
      // fall through to the error below
    }
  }
  if (!initEnd || !sidx) return fail('YouTube HLS: нет индекса fMP4', 502);
  const refs = ytParseSidx(bytes, sidx);
  if (!refs.length) return fail('YouTube HLS: индекс сегментов пуст', 502);
  let maxDuration = 0;
  let totalDuration = 0;
  for (const ref of refs) {
    if (ref.duration > maxDuration) maxDuration = ref.duration;
    totalDuration += ref.duration;
  }
  if (!(totalDuration > 0)) return fail('YouTube HLS: нулевая длительность', 502);
  const origin = (
    ctx && typeof ctx.baseUrl === 'string' && ctx.baseUrl ? ctx.baseUrl : url.origin
  ).replace(/\/+$/, '');
  const token = await ytMakeStreamToken(id, opened.entry);
  const initUri = `${origin}/yt/hls-init?id=${encodeURIComponent(id)}&n=${initEnd}&t=${token}`;
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    `#EXT-X-TARGETDURATION:${Math.max(1, Math.ceil(maxDuration - 0.001))}`,
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-PLAYLIST-TYPE:VOD',
    '#EXT-X-INDEPENDENT-SEGMENTS',
    `#EXT-X-MAP:URI="${initUri}"`,
  ];
  // Every segment gets its own stable URL that answers 200 with the whole
  // fragment. The old all-segments-share-one-URL + EXT-X-BYTERANGE playlist
  // worked in foreground Safari, but once iOS locked the screen and moved
  // playback to the media daemon, AVPlayer stalled on the repeated URL/range
  // requests (HTMLAudioElement went to "waiting"). Distinct per-segment URLs
  // mirror SoundCloud's HLS shape, which keeps playing while locked.
  for (let index = 0; index < refs.length; index++) {
    const ref = refs[index];
    lines.push(`#EXTINF:${ref.duration.toFixed(6)},`);
    lines.push(
      `${origin}/yt/seg?id=${encodeURIComponent(id)}&n=${index}&o=${ref.offset}&l=${ref.size}&t=${token}`
    );
  }
  lines.push('#EXT-X-ENDLIST');
  const playlist = lines.join('\n') + '\n';
  const headers = {
    'content-type': 'application/vnd.apple.mpegurl; charset=utf-8',
    'cache-control': 'no-store',
    ...CORS_HEADERS,
  };
  if (request.method === 'HEAD') return new Response(null, { status: 200, headers });
  return new Response(playlist, { status: 200, headers });
}

async function handleYtHlsInit(request, url, ctx = null) {
  const id = String(url.searchParams.get('id') || '').trim();
  if (!/^[A-Za-z0-9_-]{11}$/.test(id)) return fail('bad video id', 400);
  if (request.method !== 'GET' && request.method !== 'HEAD') return fail('GET required', 405);
  const requested = Math.max(8, Math.min(65536, Number(url.searchParams.get('n')) || 0));
  const rawToken = url.searchParams.get('t');
  let tokenEntry = null;
  if (rawToken) {
    tokenEntry = await ytVerifyStreamToken(rawToken, id);
    if (!tokenEntry) return fail('YouTube HLS: некорректный токен', 403);
  }
  let opened;
  try {
    opened = await ytFetchFirstBytes(id, requested - 1, ctx, tokenEntry);
  } catch (e) {
    return fail(e && e.message ? e.message : e, 502);
  }
  const { bytes } = opened;
  const found = ytFindInitAndSidx(bytes);
  const n = found.initEnd || Math.min(requested, bytes.length);
  if (!n) return fail('YouTube HLS: нет init-сегмента', 502);
  const init = bytes.slice(0, n);
  const headers = {
    'content-type': 'audio/mp4',
    'content-length': String(init.length),
    'cache-control': 'no-store',
    ...CORS_HEADERS,
  };
  if (request.method === 'HEAD') return new Response(null, { status: 200, headers });
  return new Response(init, { status: 200, headers });
}

/* ------------------------------------------------------------------ */
/*  Spotify track metadata (for the client-side track importer)        */
/* ------------------------------------------------------------------ */
const spotifyCache = new Map();
const SPOTIFY_TRACK_ID_RE = /^[A-Za-z0-9]{22}$/;

function extractSpotifyTrackId(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  if (SPOTIFY_TRACK_ID_RE.test(text)) return text;
  const m = text.match(/(?:spotify:track:|open\.spotify\.com\/(?:intl-[a-z]{2}\/)?track\/)([A-Za-z0-9]{22})/i);
  if (m) return m[1];
  try {
    const u = new URL(text);
    if (/(^|\.)spotify\.com$/i.test(u.hostname)) {
      const parts = u.pathname.split('/').filter(Boolean);
      const at = parts.indexOf('track');
      const id = at >= 0 ? parts[at + 1] : '';
      if (SPOTIFY_TRACK_ID_RE.test(id || '')) return id;
    }
  } catch {
    // not a URL
  }
  return '';
}

function findSpotifyTrackEntity(node, id, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 14) return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findSpotifyTrackEntity(item, id, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  const uri = String(node.uri || '');
  const type = String(node.type || '').toLowerCase();
  const hasTitle = !!(node.name || node.title);
  if (hasTitle && (node.id === id || uri.endsWith(`:track:${id}`) || (type === 'track' && node.duration))) {
    return node;
  }
  for (const key of Object.keys(node)) {
    const hit = findSpotifyTrackEntity(node[key], id, depth + 1);
    if (hit) return hit;
  }
  return null;
}

function spotifyCoverFromEntity(entity) {
  // Do not chain with `||` and an empty-array fallback: `[]` is truthy and
  // would short-circuit the later `visualIdentity.image` source.
  const lists = [
    entity.coverArt && entity.coverArt.sources,
    entity.album && entity.album.coverArt && entity.album.coverArt.sources,
    entity.albumOfTrack && entity.albumOfTrack.coverArt && entity.albumOfTrack.coverArt.sources,
    entity.images,
    entity.visualIdentity && entity.visualIdentity.image,
  ];
  let best = '';
  let bestWidth = -1;
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const src of list) {
      const url = String((src && (src.url || src.src)) || '');
      if (!url) continue;
      const width = Number(src.width || src.maxWidth || src.maxHeight) || 0;
      if (width >= bestWidth) {
        bestWidth = width;
        best = url;
      }
    }
  }
  return best;
}

/** Parse the track entity embedded in a Spotify embed page (`__NEXT_DATA__`). */
function parseSpotifyEmbed(html, id) {
  const text = String(html || '');
  const m = text.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
  if (!m) return null;
  let data;
  try {
    data = JSON.parse(m[1]);
  } catch {
    return null;
  }
  const entity = findSpotifyTrackEntity(data, id);
  if (!entity) return null;
  const title = String(entity.name || entity.title || '').trim();
  if (!title) return null;
  let artist = '';
  if (Array.isArray(entity.artists)) {
    artist = entity.artists
      .map((a) => (typeof a === 'string' ? a : a && (a.name || a.title)))
      .filter(Boolean)
      .join(', ');
  } else if (typeof entity.artist === 'string') {
    artist = entity.artist;
  }
  const album =
    (entity.album && (entity.album.name || entity.album.title)) ||
    (entity.albumOfTrack && (entity.albumOfTrack.name || entity.albumOfTrack.title)) ||
    String(entity.album_name || '');
  return {
    title,
    artist: artist.trim(),
    album: String(album || '').trim(),
    durationMs: Math.round(Number(entity.duration || entity.duration_ms) || 0),
    cover: spotifyCoverFromEntity(entity),
  };
}

function spotifyNorm(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function spotifyTitleMatch(wanted, candidate) {
  const a = spotifyNorm(wanted).split(/\s+/).filter(Boolean);
  const b = new Set(spotifyNorm(candidate).split(/\s+/).filter(Boolean));
  if (!a.length || !b.size) return 0;
  let hit = 0;
  for (const t of a) if (b.has(t)) hit++;
  return hit / Math.max(a.length, b.size);
}

async function fetchSpotifyEmbedMeta(id) {
  const res = await fetchWithTimeout(
    `https://open.spotify.com/embed/track/${id}`,
    { headers: { 'user-agent': UA, accept: 'text/html' } },
    7000
  );
  if (!res.ok) return null;
  const html = await res.text();
  return parseSpotifyEmbed(html, id);
}

async function fetchSpotifyOEmbed(id) {
  const trackUrl = `https://open.spotify.com/track/${id}`;
  const res = await fetchWithTimeout(
    `https://open.spotify.com/oembed?url=${encodeURIComponent(trackUrl)}`,
    { headers: { 'user-agent': UA, accept: 'application/json' } },
    6000
  );
  if (!res.ok) return null;
  const data = await res.json();
  const title = String((data && data.title) || '').replace(/\s*-\s*(?:Single|EP|Album)\s*$/i, '').trim();
  if (!title) return null;
  return { title, cover: String((data && data.thumbnail_url) || '') };
}

async function fetchSpotifyItunesMeta(title, artist) {
  const term = [title, artist].filter(Boolean).join(' ');
  const res = await fetchWithTimeout(
    `https://itunes.apple.com/search?term=${encodeURIComponent(term)}&entity=song&limit=8&country=US`,
    { headers: { 'user-agent': UA, accept: 'application/json' } },
    6000
  );
  if (!res.ok) return null;
  const data = await res.json();
  const rows = Array.isArray(data && data.results) ? data.results : [];
  const badMarker = /\b(remix|rmx|karaoke|instrumental|cover|live|sped up|slowed|nightcore|reverb|mashup)\b/i;
  const wantedBad = badMarker.test(title);
  let pick = null;
  for (const row of rows) {
    if (!row || !row.trackName) continue;
    let match = spotifyTitleMatch(title, row.trackName);
    if (match < 0.5) continue;
    if (!wantedBad && badMarker.test(row.trackName)) match -= 0.45;
    if (!wantedBad && /\b(remix|version|edit|mix)\b/i.test(row.trackName)) match -= 0.25;
    if (artist) {
      let aHit = 0;
      const artistTokens = spotifyNorm(row.artistName).split(/\s+/).filter(Boolean);
      for (const t of spotifyNorm(artist).split(/\s+/).filter(Boolean)) if (artistTokens.includes(t)) aHit++;
      match += aHit * 0.08;
    }
    if (!pick || match > pick.match) pick = { row, match };
  }
  if (!pick) return null;
  const r = pick.row;
  const art = String(r.artworkUrl100 || r.artworkUrl60 || '').replace(/\/\d+x\d+bb\./, '/600x600bb.');
  return {
    artist: String(r.artistName || ''),
    album: String(r.collectionName || '').replace(/\s*-\s*Single\s*$/i, ''),
    durationMs: Math.round(Number(r.trackTimeMillis) || 0),
    cover: art,
  };
}

async function handleSpotifyTrack(url) {
  const raw = url.searchParams.get('id') || url.searchParams.get('url') || '';
  const id = extractSpotifyTrackId(raw);
  if (!id) return json({ ok: false, error: 'bad spotify track id' }, 400, { 'cache-control': 'no-store' });
  const cached = cacheGet(spotifyCache, id);
  if (cached) return json(cached, 200, { 'cache-control': 'public, max-age=300' });
  const meta = {
    ok: true,
    provider: 'spotify',
    providerId: id,
    title: '',
    artist: '',
    album: '',
    durationMs: 0,
    cover: '',
    permalink: `https://open.spotify.com/track/${id}`,
  };
  try {
    const embed = await fetchSpotifyEmbedMeta(id);
    if (embed) Object.assign(meta, embed);
  } catch {
    // fall through to oEmbed + iTunes
  }
  if (!meta.title) {
    try {
      const oembed = await fetchSpotifyOEmbed(id);
      if (oembed) Object.assign(meta, oembed);
    } catch {
      // try iTunes only if oEmbed gave a title
    }
  }
  if (meta.title && (!meta.artist || !meta.durationMs || !meta.cover)) {
    try {
      const itunes = await fetchSpotifyItunesMeta(meta.title, meta.artist);
      if (itunes) {
        meta.artist = meta.artist || itunes.artist;
        meta.album = meta.album || itunes.album;
        meta.durationMs = meta.durationMs || itunes.durationMs;
        meta.cover = meta.cover || itunes.cover;
      }
    } catch {
      // metadata without duration is still importable
    }
  }
  if (!meta.title) return json({ ok: false, error: 'spotify metadata unavailable' }, 502, { 'cache-control': 'no-store' });
  cacheSet(spotifyCache, id, meta);
  return json(meta, 200, { 'cache-control': 'public, max-age=300' });
}

/* ------------------------------------------------------------------ */
/*  Spotify tokenless import: public links only (track, playlist,      */
/*  album, artist). No sign-in, no user cookies, no client ID.         */
/*  Playlists longer than the 100-track embed cap are paged through    */
/*  Spotify's public web-player endpoint using an anonymous token      */
/*  obtained by the worker itself; if that ever fails, the public      */
/*  embed page (up to 100 tracks) is the fallback.                     */
/* ------------------------------------------------------------------ */
const SPOTIFY_FREE_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const SPOTIFY_FALLBACK_CLIENT_VERSION = '1.3.7.2082.g27118464e36a';
const SPOTIFY_TOTP_FALLBACK_VERSION = 61;
const SPOTIFY_TOTP_FALLBACK_RAW = ',7/*F("rLJ2oxaKL^f+E1xvP@N';
const SPOTIFY_TOTP_REGISTRY_URL =
  'https://raw.githubusercontent.com/Jigen-Ohtsusuki/spotify-gql-registry/main/spotify_totp.json';
const SPOTIFY_HASH_REGISTRY_URL =
  'https://raw.githubusercontent.com/Jigen-Ohtsusuki/spotify-gql-registry/main/hashes.json';
const SPOTIFY_QUERY_HASHES = {
  fetchPlaylist: '5c94045b048151be305a86df3e5c339309cbe07082e2f7975dbf14b055b06e6b',
};
const SPOTIFY_LINK_KINDS = ['track', 'playlist', 'album', 'artist'];
const SPOTIFY_LINK_ID_RE = /^[A-Za-z0-9]{22}$/;
const SPOTIFY_EMBED_PLAYLIST_MAX = 100;

const spSessionCache = new Map();
const spQueryHashCache = { hashes: { ...SPOTIFY_QUERY_HASHES }, at: 0 };
const spTotpRegistryCache = { list: [], at: 0 };

function spHttpError(message, status = 502) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function spErrorStatus(e) {
  const status = Number(e && e.status);
  return status >= 400 && status < 600 ? status : 502;
}

function spSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function spDeviceId() {
  try {
    if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  } catch {
    // fall through to random bytes
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** TOTP key: decimal digits of each XOR-ed secret byte, joined as ASCII. */
function spTotpKeyBytes(secretBytes) {
  let key = '';
  for (let i = 0; i < secretBytes.length; i++) {
    key += String(secretBytes[i] ^ ((i % 33) + 9));
  }
  return new TextEncoder().encode(key);
}

function spBase32Decode(input) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = String(input || '').toUpperCase().replace(/=+$/g, '').replace(/[^A-Z2-7]/g, '');
  const out = [];
  let bits = 0;
  let value = 0;
  for (const ch of clean) {
    value = ((value << 5) | alphabet.indexOf(ch)) >>> 0;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

/** RFC 6238 TOTP, SHA-1, 30 s step, 6 digits. */
async function spGenerateTotp(keyBytes, unixSeconds) {
  const counter = Math.floor((Number(unixSeconds) || 0) / 30);
  const msg = new Uint8Array(8);
  const dv = new DataView(msg.buffer);
  dv.setUint32(0, Math.floor(counter / 0x100000000), false);
  dv.setUint32(4, counter >>> 0, false);
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign']
  );
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, msg));
  const offset = sig[sig.length - 1] & 0x0f;
  const code =
    ((sig[offset] & 0x7f) << 24) | (sig[offset + 1] << 16) | (sig[offset + 2] << 8) | sig[offset + 3];
  return String(code % 1000000).padStart(6, '0');
}

async function spLoadTotpRegistry(force = false) {
  if (!force && spTotpRegistryCache.list.length && Date.now() - spTotpRegistryCache.at < 30 * 60 * 1000) {
    return spTotpRegistryCache.list;
  }
  try {
    const res = await fetchWithTimeout(
      SPOTIFY_TOTP_REGISTRY_URL,
      { headers: { 'user-agent': SPOTIFY_FREE_UA, accept: 'application/json' } },
      6000
    );
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data)) {
        const list = [];
        for (const item of data) {
          const v = Number(item && item.v);
          const s = String((item && item.s) || '');
          if (!Number.isFinite(v) || v <= 0 || !/^[A-Z2-7=]+$/i.test(s)) continue;
          const bytes = spBase32Decode(s);
          if (bytes.length) list.push({ v, bytes });
        }
        list.sort((a, b) => b.v - a.v);
        if (list.length) {
          spTotpRegistryCache.list = list;
          spTotpRegistryCache.at = Date.now();
          return list;
        }
      }
    }
  } catch {
    // registry is optional; the bundled secret stays the fallback
  }
  spTotpRegistryCache.at = Date.now();
  return spTotpRegistryCache.list;
}

function spTotpCandidates() {
  const out = [];
  const seen = new Set();
  for (const item of spTotpRegistryCache.list) {
    if (item.bytes && item.bytes.length && !seen.has(item.v)) {
      out.push(item);
      seen.add(item.v);
    }
  }
  if (!seen.has(SPOTIFY_TOTP_FALLBACK_VERSION)) {
    out.push({
      v: SPOTIFY_TOTP_FALLBACK_VERSION,
      bytes: new TextEncoder().encode(SPOTIFY_TOTP_FALLBACK_RAW),
    });
  }
  return out;
}

async function spServerTime() {
  try {
    const res = await fetchWithTimeout(
      'https://open.spotify.com/api/server-time',
      { headers: { 'user-agent': SPOTIFY_FREE_UA, accept: 'application/json' } },
      4000
    );
    if (res.ok) {
      const data = await res.json();
      const t = Number(data && data.serverTime);
      if (Number.isFinite(t) && t > 1600000000) return t;
    }
  } catch {
    // fall through to the isolate clock
  }
  return Math.floor(Date.now() / 1000);
}

function spErrorDetail(data) {
  if (!data || typeof data !== 'object') return '';
  const raw = data.error || data.message || '';
  if (typeof raw === 'string') return raw;
  if (raw && typeof raw === 'object') {
    const msg = raw.message || raw.error_description || raw.errorType || raw.reason || raw.status || '';
    return String(msg || JSON.stringify(raw)).slice(0, 200);
  }
  return String(data.message || '').slice(0, 200);
}

async function spRequestAccessToken(spT) {
  const clientVersion = SPOTIFY_FALLBACK_CLIENT_VERSION;
  const nowSec = await spServerTime();
  let candidates = spTotpCandidates();
  let lastStatus = 0;
  let lastDetail = '';
  for (let round = 0; round < 2; round++) {
    for (const secret of candidates) {
      const code = await spGenerateTotp(spTotpKeyBytes(secret.bytes), nowSec);
      const tokenUrl = new URL('https://open.spotify.com/api/token');
      tokenUrl.searchParams.set('reason', 'init');
      tokenUrl.searchParams.set('productType', 'web-player');
      tokenUrl.searchParams.set('totp', code);
      tokenUrl.searchParams.set('totpServer', code);
      tokenUrl.searchParams.set('totpVer', String(secret.v));
      let res;
      try {
        res = await fetchWithTimeout(
          tokenUrl.toString(),
          {
            headers: {
              'user-agent': SPOTIFY_FREE_UA,
              accept: 'application/json',
              referer: 'https://open.spotify.com/',
              origin: 'https://open.spotify.com',
              'app-platform': 'WebPlayer',
              'spotify-app-version': clientVersion,
              cookie: `sp_t=${spT}`,
            },
          },
          10000
        );
      } catch (e) {
        throw spHttpError(`Spotify token: сеть недоступна (${e && e.message ? e.message : e})`, 502);
      }
      const text = await res.text();
      let data = null;
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
      lastStatus = res.status;
      lastDetail = spErrorDetail(data);
      if (res.ok && data && data.accessToken) {
        const accessToken = String(data.accessToken);
        const clientId = String(data.clientId || '');
        if (!clientId) throw spHttpError('Spotify не вернул clientId', 502);
        const expiresAt = Number(data.accessTokenExpirationTimestampMs) || Date.now() + 30 * 60 * 1000;
        return { accessToken, clientId, expiresAt, clientVersion };
      }
    }
    if (round === 0) {
      await spLoadTotpRegistry(true);
      const next = spTotpCandidates();
      const sig = (list) => list.map((s) => `${s.v}:${s.bytes.join(',')}`).join('|');
      if (sig(next) === sig(candidates)) break;
      candidates = next;
    }
  }
  throw spHttpError(
    `Spotify не выдал токен (HTTP ${lastStatus || '?'}${lastDetail ? `: ${lastDetail.slice(0, 160)}` : ''})`,
    lastStatus === 429 ? 429 : 502
  );
}

async function spRequestClientToken(clientVersion, clientId, deviceId) {
  const body = JSON.stringify({
    client_data: {
      client_version: clientVersion,
      client_id: clientId,
      js_sdk_data: {
        device_brand: 'unknown',
        device_model: 'unknown',
        os: 'windows',
        os_version: 'NT 10.0',
        device_id: deviceId,
        device_type: 'computer',
      },
    },
  });
  let lastStatus = 0;
  for (let attempt = 0; attempt < 2; attempt++) {
    let res;
    try {
      res = await fetchWithTimeout(
        'https://clienttoken.spotify.com/v1/clienttoken',
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json',
            'user-agent': SPOTIFY_FREE_UA,
            origin: 'https://open.spotify.com',
            referer: 'https://open.spotify.com/',
          },
          body,
        },
        10000
      );
    } catch (e) {
      if (attempt === 0) {
        await spSleep(200);
        continue;
      }
      throw spHttpError(`Spotify client-token: сеть недоступна (${e && e.message ? e.message : e})`, 502);
    }
    lastStatus = res.status;
    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
    const token = data && data.granted_token && data.granted_token.token;
    if (res.ok && data && data.response_type === 'RESPONSE_GRANTED_TOKEN_RESPONSE' && token) {
      return String(token);
    }
    if (res.status < 500 && res.status !== 429) break;
    if (attempt === 0) await spSleep(250);
  }
  throw spHttpError(`Spotify не выдал client-token (HTTP ${lastStatus || '?'})`, 502);
}

function spNormalizeHashMap(raw, base) {
  const out = { ...base };
  const ops =
    raw && raw.operations && typeof raw.operations === 'object'
      ? raw.operations
      : raw && typeof raw === 'object'
        ? raw
        : null;
  if (!ops) return out;
  for (const op of Object.keys(SPOTIFY_QUERY_HASHES)) {
    const entry = ops[op];
    const hash = String(entry && typeof entry === 'object' ? entry.hash || '' : entry || '');
    if (/^[a-f0-9]{64}$/i.test(hash)) out[op] = hash.toLowerCase();
  }
  return out;
}

async function spQueryHashes(force = false) {
  // Bundled hash is verified current; the registry is only consulted when
  // Spotify rejects it (HTTP 412 / PersistedQueryNotFound).
  if (!force) return spQueryHashCache.hashes;
  try {
    const res = await fetchWithTimeout(
      SPOTIFY_HASH_REGISTRY_URL,
      { headers: { 'user-agent': SPOTIFY_FREE_UA, accept: 'application/json' } },
      7000
    );
    if (res.ok) {
      const data = await res.json();
      spQueryHashCache.hashes = spNormalizeHashMap(data, spQueryHashCache.hashes);
    }
  } catch {
    // keep the previously known hash
  }
  spQueryHashCache.at = Date.now();
  return spQueryHashCache.hashes;
}

async function spGetSession(force = false) {
  const key = 'anon';
  const cached = spSessionCache.get(key);
  if (!force && cached && cached.expiresAt > Date.now() + 60000) return cached;
  if (force) spSessionCache.delete(key);
  const deviceId = spDeviceId();
  const token = await spRequestAccessToken(deviceId);
  const clientToken = await spRequestClientToken(token.clientVersion, token.clientId, deviceId);
  const session = {
    accessToken: token.accessToken,
    clientToken,
    clientVersion: token.clientVersion,
    expiresAt: token.expiresAt,
  };
  spSessionCache.set(key, session);
  return session;
}

async function spPathfinder(session, operation, variables) {
  if (!Object.prototype.hasOwnProperty.call(SPOTIFY_QUERY_HASHES, operation)) {
    throw spHttpError(`неизвестная операция Spotify: ${operation}`, 400);
  }
  let hashRefreshed = false;
  let rateTries = 0;
  for (let attempt = 0; attempt < 4; attempt++) {
    const hashes = await spQueryHashes(false);
    const hash = hashes[operation] || SPOTIFY_QUERY_HASHES[operation];
    let res;
    try {
      res = await fetchWithTimeout(
        'https://api-partner.spotify.com/pathfinder/v2/query',
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json',
            authorization: `Bearer ${session.accessToken}`,
            'client-token': session.clientToken,
            'app-platform': 'WebPlayer',
            'spotify-app-version': session.clientVersion,
            'user-agent': SPOTIFY_FREE_UA,
            origin: 'https://open.spotify.com',
            referer: 'https://open.spotify.com/',
            'accept-language': 'en',
          },
          body: JSON.stringify({
            variables,
            operationName: operation,
            extensions: { persistedQuery: { version: 1, sha256Hash: hash } },
          }),
        },
        15000
      );
    } catch (e) {
      throw spHttpError(`Spotify ${operation}: сеть недоступна (${e && e.message ? e.message : e})`, 502);
    }
    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
    if (res.status === 429) {
      if (rateTries < 2) {
        rateTries++;
        await spSleep(600 * rateTries);
        continue;
      }
      throw spHttpError(`Spotify ${operation}: слишком много запросов (429)`, 429);
    }
    const persistedMissing =
      data &&
      Array.isArray(data.errors) &&
      data.errors.some((e) => /PersistedQueryNotFound/i.test(String((e && (e.message || e.errorType)) || '')));
    if (res.status === 412 || persistedMissing) {
      if (hashRefreshed) throw spHttpError(`Spotify ${operation}: устаревший hash запроса`, 502);
      hashRefreshed = true;
      await spQueryHashes(true);
      continue;
    }
    if (res.status === 401) throw spHttpError('Сессия Spotify истекла', 401);
    if (!res.ok || !data) {
      const detail = data && data.errors && data.errors[0] && (data.errors[0].message || data.errors[0].errorType);
      throw spHttpError(
        `Spotify ${operation}: HTTP ${res.status}${detail ? ` — ${String(detail).slice(0, 200)}` : ''}`,
        res.status === 404 ? 404 : res.status === 400 ? 400 : 502
      );
    }
    if (Array.isArray(data.errors) && data.errors.length) {
      const first = data.errors[0];
      const detail = (first && (first.message || first.errorType)) || 'ошибка запроса';
      throw spHttpError(`Spotify ${operation}: ${String(detail).slice(0, 200)}`, 502);
    }
    if (!data.data) throw spHttpError(`Spotify ${operation}: пустой ответ`, 502);
    return data.data;
  }
  throw spHttpError(`Spotify ${operation}: не удалось выполнить запрос`, 502);
}

async function spWithSession(task) {
  let session = await spGetSession(false);
  try {
    return await task(session);
  } catch (e) {
    if (e && e.status === 401) {
      session = await spGetSession(true);
      return await task(session);
    }
    throw e;
  }
}

function spPickArt(sources) {
  if (!Array.isArray(sources)) return '';
  let best = '';
  let bestScore = -1;
  for (const item of sources) {
    if (!item || !(item.url || item.src)) continue;
    const w = Number(item.width || item.maxWidth) || 0;
    const h = Number(item.height || item.maxHeight) || 0;
    const score = w * h || w || h || 1;
    if (score > bestScore) {
      bestScore = score;
      best = String(item.url || item.src);
    }
  }
  return best;
}

function spParsePathfinderTrack(item) {
  if (!item || typeof item !== 'object') return null;
  let node = item;
  let wrapperUri = String(item._uri || item.uri || '');
  for (const key of ['itemV2', 'item', 'track']) {
    if (node[key] && typeof node[key] === 'object') {
      node = node[key];
      wrapperUri = String(node._uri || node.uri || wrapperUri);
      break;
    }
  }
  if (node.data && typeof node.data === 'object') node = node.data;
  const typename = String(node.__typename || '');
  if (typename === 'LocalTrack' || typename === 'Episode' || typename === 'LocalEpisode') return null;
  const uri = String(node.uri || node._uri || wrapperUri || '');
  const idMatch = uri.match(/^spotify:track:([A-Za-z0-9]{22})$/);
  const id = idMatch ? idMatch[1] : '';
  if (!id) return null;
  const title = String(node.name || '').trim();
  if (!title) return null;
  const artistNodes =
    node.artists && Array.isArray(node.artists.items)
      ? node.artists.items
      : Array.isArray(node.artists)
        ? node.artists
        : [];
  const artists = [];
  for (const a of artistNodes) {
    const name = String((a && ((a.profile && a.profile.name) || a.name)) || '').trim();
    if (name && !artists.includes(name)) artists.push(name);
  }
  if (!artists.length) return null;
  const albumNode = node.albumOfTrack && typeof node.albumOfTrack === 'object' ? node.albumOfTrack : node.album || {};
  const album = String(albumNode.name || '').trim();
  const coverSources =
    (albumNode.coverArt && albumNode.coverArt.sources) ||
    (node.albumOfTrack && node.albumOfTrack.coverArt && node.albumOfTrack.coverArt.sources) ||
    [];
  const cover = spPickArt(coverSources);
  const durationMs =
    Number(node.trackDuration && node.trackDuration.totalMilliseconds) ||
    Number(node.duration && node.duration.totalMilliseconds) ||
    Number(node.durationMs) ||
    0;
  const explicit = String((node.contentRating && node.contentRating.label) || '').toUpperCase() === 'EXPLICIT';
  return {
    id,
    title,
    artist: artists.join(', '),
    album,
    durationMs: Math.max(0, Math.round(durationMs)),
    cover,
    permalink: `https://open.spotify.com/track/${id}`,
    explicit,
  };
}

function spParseTrackItems(items) {
  const out = [];
  for (const item of Array.isArray(items) ? items : []) {
    const track = spParsePathfinderTrack(item);
    if (track) out.push(track);
  }
  return out;
}

function spParsePlaylistPage(payload, offset, limit) {
  const pl = payload && payload.playlistV2;
  if (!pl || typeof pl !== 'object' || pl.__typename === 'NotFound') {
    throw spHttpError('плейлист Spotify не найден или приватный', 404);
  }
  const content = pl.content && typeof pl.content === 'object' ? pl.content : {};
  const rawItems = Array.isArray(content.items) ? content.items : [];
  const total = Number(content.totalCount);
  const images = pl.images && Array.isArray(pl.images.items) ? pl.images.items : [];
  const cover = images.length ? spPickArt(images[0] && images[0].sources) : '';
  const owner = String((pl.ownerV2 && pl.ownerV2.data && pl.ownerV2.data.name) || '').trim();
  const uri = String(pl.uri || '');
  const idMatch = uri.match(/^spotify:playlist:([A-Za-z0-9]{22})$/);
  return {
    id: idMatch ? idMatch[1] : '',
    name: String(pl.name || '').trim(),
    owner,
    cover,
    total: Number.isFinite(total) && total >= 0 ? Math.round(total) : rawItems.length,
    offset,
    limit,
    nextOffset: offset + rawItems.length,
    items: spParseTrackItems(rawItems),
  };
}

function spQueryParamInt(url, name, fallback, min, max) {
  const raw = url.searchParams.get(name);
  const n = raw === null || raw === '' ? NaN : Number(raw);
  const value = Number.isFinite(n) ? Math.floor(n) : fallback;
  return Math.max(min, Math.min(max, value));
}

/** Parse a Spotify link or URI into { kind, id }; null when unsupported. */
function spParseSpotifyLink(input) {
  const text = String(input || '').trim();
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

function spIsShortSpotifyLink(text) {
  try {
    const u = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
    return /(^|\.)(?:spotify\.link|spoti\.fi)$/i.test(u.hostname);
  } catch {
    return false;
  }
}

async function spResolveSpotifyLink(raw) {
  const text = String(raw || '').trim();
  const direct = spParseSpotifyLink(text);
  if (direct) return direct;
  const shortText = /^https?:\/\//i.test(text) ? text : `https://${text}`;
  if (!spIsShortSpotifyLink(shortText)) return null;
  let res;
  try {
    res = await fetchWithTimeout(
      shortText,
      { headers: { 'user-agent': SPOTIFY_FREE_UA, accept: 'text/html' }, redirect: 'follow' },
      8000
    );
    try {
      if (res.body && typeof res.body.cancel === 'function') await res.body.cancel();
    } catch {
      // body already consumed/closed
    }
  } catch (e) {
    throw spHttpError(`Spotify: короткая ссылка недоступна (${e && e.message ? e.message : e})`, 502);
  }
  return spParseSpotifyLink(res.url) || spParseSpotifyLink(String(text));
}

/** Parse a public embed page entity (playlist, album, artist) — no auth. */
function spParseEmbedEntity(html, kind, id) {
  const m = String(html || '').match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
  if (!m) return null;
  let data;
  try {
    data = JSON.parse(m[1]);
  } catch {
    return null;
  }
  const pp = data && data.props && data.props.pageProps;
  const entity = pp && pp.state && pp.state.data && pp.state.data.entity;
  if (!entity || typeof entity !== 'object') return null;
  const entityType = String(entity.type || '').toLowerCase();
  if (entityType && entityType !== kind) return null;
  const uri = String(entity.uri || '');
  if (uri && !uri.endsWith(`:${id}`)) return null;
  const name = String(entity.name || entity.title || '').trim();
  if (!name) return null;
  const cover = spPickArt(
    (entity.coverArt && entity.coverArt.sources) ||
      (entity.visualIdentity && entity.visualIdentity.image) ||
      (entity.images && entity.images.items && entity.images.items[0] && entity.images.items[0].sources) ||
      []
  );
  const subtitle = String(entity.subtitle || '').replace(/\u00a0/g, ' ').trim();
  const list = Array.isArray(entity.trackList) ? entity.trackList : [];
  const items = [];
  const seen = new Set();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const itemUri = String(item.uri || '');
    const idMatch = itemUri.match(/^spotify:track:([A-Za-z0-9]{22})$/);
    if (!idMatch || seen.has(idMatch[1])) continue;
    const title = String(item.title || item.name || '').replace(/\u00a0/g, ' ').trim();
    const artist = String(item.subtitle || item.artist || '').replace(/\u00a0/g, ' ').trim();
    if (!title || !artist) continue;
    seen.add(idMatch[1]);
    const labels = item.contentRatings && Array.isArray(item.contentRatings.labels) ? item.contentRatings.labels : [];
    items.push({
      id: idMatch[1],
      title,
      artist,
      album: kind === 'album' ? name : '',
      durationMs: Math.max(0, Math.round(Number(item.duration) || Number(item.durationMs) || 0)),
      cover,
      permalink: `https://open.spotify.com/track/${idMatch[1]}`,
      explicit: item.isExplicit === true || labels.includes('EXPLICIT'),
    });
  }
  return {
    kind,
    id,
    name,
    owner: kind === 'artist' ? '' : subtitle,
    cover,
    total: items.length,
    offset: 0,
    limit: items.length,
    nextOffset: items.length,
    items,
  };
}

async function spFetchEmbedEntity(kind, id) {
  let res;
  try {
    res = await fetchWithTimeout(
      `https://open.spotify.com/embed/${kind}/${id}`,
      { headers: { 'user-agent': SPOTIFY_FREE_UA, accept: 'text/html' } },
      8000
    );
  } catch (e) {
    throw spHttpError(`Spotify: сеть недоступна (${e && e.message ? e.message : e})`, 502);
  }
  if (!res.ok) {
    throw spHttpError(
      kind === 'album'
        ? 'Spotify: альбом не найден'
        : kind === 'artist'
          ? 'Spotify: артист не найден'
          : 'Spotify: плейлист не найден или приватный',
      res.status === 404 || res.status === 400 ? 404 : 502
    );
  }
  const html = await res.text();
  const entity = spParseEmbedEntity(html, kind, id);
  if (!entity) throw spHttpError(`Spotify: не удалось разобрать страницу ${kind}`, 502);
  return entity;
}

async function spFetchPlaylistPage(id, offset, limit) {
  return await spWithSession(async (session) => {
    const payload = await spPathfinder(session, 'fetchPlaylist', {
      uri: `spotify:playlist:${id}`,
      offset,
      limit,
      enableWatchFeedEntrypoint: false,
    });
    const page = spParsePlaylistPage(payload, offset, limit);
    return { kind: 'playlist', ...page };
  });
}

async function handleSpotifyFreePlaylist(request, url) {
  if (request.method !== 'GET') return fail('GET required', 405);
  const rawId = String(url.searchParams.get('id') || '').trim();
  const id = rawId.replace(/^spotify:playlist:/, '');
  if (!SPOTIFY_LINK_ID_RE.test(id)) return fail('нужен id плейлиста Spotify (22 символа)', 400);
  const offset = spQueryParamInt(url, 'offset', 0, 0, 1000000);
  const limit = spQueryParamInt(url, 'limit', SPOTIFY_EMBED_PLAYLIST_MAX, 1, 343);
  try {
    const page = await spFetchPlaylistPage(id, offset, limit);
    return json({ ok: true, ...page }, 200, { 'cache-control': 'no-store' });
  } catch (e) {
    return fail(e && e.message ? e.message : e, spErrorStatus(e));
  }
}

async function spTrackMeta(id) {
  const cached = cacheGet(spotifyCache, id);
  if (cached) return cached;
  const meta = {
    ok: true,
    provider: 'spotify',
    providerId: id,
    title: '',
    artist: '',
    album: '',
    durationMs: 0,
    cover: '',
    permalink: `https://open.spotify.com/track/${id}`,
  };
  try {
    const embed = await fetchSpotifyEmbedMeta(id);
    if (embed) Object.assign(meta, embed);
  } catch {
    // fall through to oEmbed + iTunes
  }
  if (!meta.title) {
    try {
      const oembed = await fetchSpotifyOEmbed(id);
      if (oembed) Object.assign(meta, oembed);
    } catch {
      // try iTunes only if oEmbed gave a title
    }
  }
  if (meta.title && (!meta.artist || !meta.durationMs || !meta.cover)) {
    try {
      const itunes = await fetchSpotifyItunesMeta(meta.title, meta.artist);
      if (itunes) {
        meta.artist = meta.artist || itunes.artist;
        meta.album = meta.album || itunes.album;
        meta.durationMs = meta.durationMs || itunes.durationMs;
        meta.cover = meta.cover || itunes.cover;
      }
    } catch {
      // metadata without duration is still importable
    }
  }
  if (!meta.title) return null;
  cacheSet(spotifyCache, id, meta);
  return meta;
}

async function handleSpotifyLink(request, url) {
  if (request.method !== 'GET') return fail('GET required', 405);
  const raw = String(url.searchParams.get('url') || url.searchParams.get('id') || '').trim();
  if (!raw) return fail('нужна ссылка Spotify (плейлист, альбом, артист или трек)', 400);
  try {
    const parsed = await spResolveSpotifyLink(raw);
    if (!parsed) return fail('не похоже на ссылку Spotify (плейлист, альбом, артист или трек)', 400);
    const { kind, id } = parsed;
    if (kind === 'playlist') {
      try {
        const page = await spFetchPlaylistPage(id, 0, SPOTIFY_EMBED_PLAYLIST_MAX);
        return json({ ok: true, ...page }, 200, { 'cache-control': 'no-store' });
      } catch (e) {
        // Embed page holds the first 100 tracks and needs no token at all.
        try {
          const embed = await spFetchEmbedEntity('playlist', id);
          return json({ ok: true, ...embed }, 200, { 'cache-control': 'no-store' });
        } catch {
          const notFound = spErrorStatus(e) === 404;
          return fail(
            notFound || spErrorStatus(e) === 404
              ? 'плейлист Spotify не найден или приватный — нужен публичный плейлист'
              : e && e.message
                ? e.message
                : e,
            notFound ? 404 : spErrorStatus(e)
          );
        }
      }
    }
    if (kind === 'track') {
      const meta = await spTrackMeta(id);
      if (!meta) return fail('Spotify не отдал метаданные трека', 502);
      return json(
        {
          ok: true,
          kind: 'track',
          id,
          name: meta.title,
          owner: meta.artist || '',
          cover: meta.cover || '',
          total: 1,
          offset: 0,
          limit: 1,
          nextOffset: 1,
          items: [
            {
              id,
              title: meta.title,
              artist: meta.artist || 'Spotify',
              album: meta.album || '',
              durationMs: meta.durationMs || 0,
              cover: meta.cover || '',
              permalink: meta.permalink || `https://open.spotify.com/track/${id}`,
              explicit: false,
            },
          ],
        },
        200,
        { 'cache-control': 'no-store' }
      );
    }
    const entity = await spFetchEmbedEntity(kind, id);
    return json({ ok: true, ...entity }, 200, { 'cache-control': 'no-store' });
  } catch (e) {
    return fail(e && e.message ? e.message : e, spErrorStatus(e));
  }
}

function vkIdBase64Url(bytes) {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function vkIdRandom(bytes) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return vkIdBase64Url(buf);
}

async function vkIdChallenge(verifier) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return vkIdBase64Url(new Uint8Array(digest));
}

async function vkIdStateSave(env, state, verifier) {
  const value = JSON.stringify({ verifier, at: Date.now() });
  if (env && env.ACCOUNTS && typeof env.ACCOUNTS.put === 'function') {
    await env.ACCOUNTS.put(`vkid:state:${state}`, value, { expirationTtl: VK_ID_STATE_TTL_SECONDS });
    return;
  }
  vkIdStateMem.set(state, { value, exp: Date.now() + VK_ID_STATE_TTL_SECONDS * 1000 });
  if (vkIdStateMem.size > 256) vkIdStateMem.delete(vkIdStateMem.keys().next().value);
}

async function vkIdStateTake(env, state) {
  if (env && env.ACCOUNTS && typeof env.ACCOUNTS.get === 'function') {
    const value = await env.ACCOUNTS.get(`vkid:state:${state}`);
    if (env.ACCOUNTS.delete) {
      try {
        await env.ACCOUNTS.delete(`vkid:state:${state}`);
      } catch {
        // deleting a spent PKCE entry is best-effort; the TTL reaps it too
      }
    }
    if (!value) return null;
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }
  const hit = vkIdStateMem.get(state);
  vkIdStateMem.delete(state);
  if (!hit || hit.exp < Date.now()) return null;
  try {
    return JSON.parse(hit.value);
  } catch {
    return null;
  }
}

function vkIdAppRedirect(params) {
  const hash = params.toString();
  return new Response(null, {
    status: 302,
    headers: {
      location: hash ? `${VK_ID_APP_ORIGIN}/#${hash}` : `${VK_ID_APP_ORIGIN}/`,
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
    },
  });
}

function vkIdAppError(error, description = '') {
  const out = new URLSearchParams();
  out.set('vk_id_error', String(error || 'vk_id_failed').slice(0, 128));
  if (description) out.set('vk_id_error_description', String(description).slice(0, 300));
  return vkIdAppRedirect(out);
}

async function handleVkIdLogin(env) {
  const state = vkIdRandom(32);
  const verifier = vkIdRandom(48);
  try {
    await vkIdStateSave(env, state, verifier);
  } catch (e) {
    return vkIdAppError('state_store', e && e.message ? e.message : 'не удалось сохранить состояние входа');
  }
  const challenge = await vkIdChallenge(verifier);
  const qs = new URLSearchParams({
    v: '2.6.14',
    sdk_type: 'vkid',
    app_id: VK_ID_APP_ID,
    redirect_uri: VK_ID_REDIRECT_URI,
    lang_id: '3',
    scheme: 'bright_light',
    code_challenge: challenge,
    code_challenge_method: 's256',
    client_id: VK_ID_APP_ID,
    response_type: 'code',
    scope: '',
    state,
  });
  return new Response(null, {
    status: 302,
    headers: {
      location: `${VK_ID_AUTHORIZE_URL}?${qs.toString()}`,
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
    },
  });
}

async function exchangeVkIdCode(code, verifier, state, deviceId) {
  const qs = new URLSearchParams({
    grant_type: 'authorization_code',
    redirect_uri: VK_ID_REDIRECT_URI,
    client_id: VK_ID_APP_ID,
    code_verifier: verifier,
    state,
  });
  if (deviceId) qs.set('device_id', deviceId);
  let res;
  let text = '';
  try {
    res = await fetchWithTimeout(
      `${VK_ID_OAUTH_URL}?${qs.toString()}`,
      {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/x-www-form-urlencoded',
          'user-agent': VK_WEB_UA,
        },
        body: new URLSearchParams({ code }).toString(),
      },
      20000
    );
    text = await res.text();
  } catch (e) {
    return { ok: false, error: 'network', error_description: e && e.message ? e.message : 'сеть' };
  }
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false, error: `http_${res.status}`, error_description: 'VK ID вернул не JSON' };
  }
  if (!data || typeof data !== 'object') {
    return { ok: false, error: `http_${res.status}`, error_description: 'пустой ответ VK ID' };
  }
  if (data.error) {
    return {
      ok: false,
      error: String(data.error),
      error_description: String(data.error_description || ''),
    };
  }
  const accessToken = String(data.access_token || '');
  if (!accessToken) return { ok: false, error: 'no_token', error_description: 'VK ID не вернул access_token' };
  return {
    ok: true,
    access_token: accessToken,
    expires_in: Number(data.expires_in) || 3600,
    user_id: String(data.user_id || ''),
  };
}

async function handleVkIdCallback(url, env) {
  const error = url.searchParams.get('error') || '';
  const errorDesc = url.searchParams.get('error_description') || '';
  if (error) return vkIdAppError(error, errorDesc);
  const code = url.searchParams.get('code') || '';
  const state = url.searchParams.get('state') || '';
  const deviceId = url.searchParams.get('device_id') || '';
  if (!code) return vkIdAppError('no_code', 'VK ID не вернул код авторизации');
  if (!state) return vkIdAppError('no_state', 'VK ID не вернул state');
  const saved = await vkIdStateTake(env, state);
  if (!saved || !saved.verifier) {
    return vkIdAppError('state_expired', 'состояние входа устарело — попробуй ещё раз');
  }
  // VK ID access tokens are bound to the egress IP that exchanged the code.
  // Hand the one-time code and PKCE verifier to the PWA server over HTTPS so
  // it exchanges the code and later calls VK API from its stable IP.
  const forward = new URLSearchParams();
  forward.set('code', code);
  forward.set('state', state);
  if (deviceId) forward.set('device_id', deviceId);
  forward.set('verifier', saved.verifier);
  return new Response(null, {
    status: 302,
    headers: {
      location: `https://45.87.245.127.sslip.io/api/vkid-callback?${forward.toString()}`,
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
    },
  });
}

async function handleVkIdApi(request, url) {
  const method = url.pathname.replace(/^\/vkid\//, '').replace(/[^a-zA-Z0-9._]/g, '');
  if (!method) return fail('missing method', 400);
  const auth = request.headers.get('authorization') || '';
  const bearer = auth.replace(/^Bearer\s+/i, '').trim();
  const token = bearer || String(request.headers.get('x-vk-token') || '').trim();
  if (!token || token.length > 4096) return fail('missing VK ID token', 401);
  const params = new URLSearchParams(url.search.startsWith('?') ? url.search.slice(1) : '');
  params.delete('access_token');
  if (!params.get('v')) params.set('v', VK_ID_API_VERSION);
  if (!params.get('lang')) params.set('lang', 'ru');
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    const raw = await readBodyText(request);
    if (raw) {
      const ct = request.headers.get('content-type') || '';
      if (ct.toLowerCase().includes('application/json')) {
        try {
          const obj = JSON.parse(raw);
          if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
            for (const [k, v] of Object.entries(obj)) {
              if (v !== undefined && v !== null && v !== '') params.set(k, String(v));
            }
          }
        } catch {
          return fail('bad json body', 400);
        }
      } else {
        for (const [k, v] of new URLSearchParams(raw)) params.set(k, v);
      }
    }
  }
  const target = `${VK_ID_API}${encodeURIComponent(method)}?${params.toString()}`;
  let res;
  let text = '';
  try {
    res = await fetchWithTimeout(
      target,
      {
        method: 'GET',
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${token}`,
          'user-agent': VK_WEB_UA,
        },
      },
      25000
    );
    text = await res.text();
  } catch (e) {
    return fail(`VK ID API: ${e && e.message ? e.message : e}`, 502);
  }
  return new Response(text, {
    status: res.status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...CORS_HEADERS,
    },
  });
}

async function handleVkIdExchange(request) {
  const noStore = { 'cache-control': 'no-store' };
  if (request.method !== 'POST') return json({ ok: false, error: 'POST required' }, 405, noStore);
  const raw = await readBodyText(request);
  if (raw.length > 8192) return json({ ok: false, error: 'слишком большой запрос' }, 413, noStore);
  let body = null;
  try {
    body = JSON.parse(raw || '{}');
  } catch {
    return json({ ok: false, error: 'некорректный JSON' }, 400, noStore);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return json({ ok: false, error: 'некорректный JSON' }, 400, noStore);
  }
  const code = vkLoginClean(body.code, 4096);
  const codeVerifier = vkLoginClean(body.code_verifier, 256);
  const state = vkLoginClean(body.state, 512);
  const deviceId = vkLoginClean(body.device_id, 256);
  if (!code || !codeVerifier) {
    return json({ ok: false, error: 'нужны code и code_verifier' }, 400, noStore);
  }
  const qs = new URLSearchParams({
    grant_type: 'authorization_code',
    redirect_uri: VK_ID_REDIRECT_URI,
    client_id: VK_ID_APP_ID,
    code_verifier: codeVerifier,
  });
  if (state) qs.set('state', state);
  if (deviceId) qs.set('device_id', deviceId);
  let res;
  let text = '';
  try {
    res = await fetchWithTimeout(
      `${VK_ID_OAUTH_URL}?${qs.toString()}`,
      {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/x-www-form-urlencoded',
          'user-agent': VK_WEB_UA,
        },
        body: new URLSearchParams({ code }).toString(),
      },
      20000
    );
    text = await res.text();
  } catch (e) {
    return json(
      { ok: false, error: 'VK ID недоступен: ' + (e && e.message ? e.message : 'сеть') },
      502,
      noStore
    );
  }
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  if (!data || typeof data !== 'object') {
    return json({ ok: false, error: `VK ID вернул не JSON (${res.status})` }, 502, noStore);
  }
  if (data.error) {
    return json(
      {
        ok: false,
        error: String(data.error),
        error_description: String(data.error_description || ''),
        state: String(data.state || ''),
      },
      200,
      noStore
    );
  }
  const accessToken = String(data.access_token || '');
  if (!accessToken) return json({ ok: false, error: 'VK ID не вернул access_token' }, 502, noStore);
  return json(
    {
      ok: true,
      access_token: accessToken,
      refresh_token: String(data.refresh_token || ''),
      token_type: String(data.token_type || 'Bearer'),
      expires_in: Number(data.expires_in) || 3600,
      user_id: String(data.user_id || ''),
      id_token: String(data.id_token || ''),
      scope: String(data.scope || ''),
    },
    200,
    noStore
  );
}

configureVkWeb({ getVkWebToken, callVkWebMethod, VK_WEB_VERSION });

export async function handle(request, env = {}, ctx = null) {
  const url = new URL(request.url);
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  try {
    if (url.pathname.startsWith('/account/')) return await handleAccount(request, url, env);
    if (url.pathname === '/health')
      return json(
        {
          ok: true,
          ts: Date.now(),
          colo: (request.cf && request.cf.colo) || '',
          v: 4,
        },
        200,
        { 'cache-control': 'no-store' }
      );
    const origin = (
      ctx && typeof ctx.baseUrl === 'string' && ctx.baseUrl ? ctx.baseUrl : url.origin
    ).replace(/\/+$/, '');
    if (url.pathname === '/track/play') return await handleTrackPlay(request, url, env, origin);
    if (url.pathname === '/sc/search') return await handleScSearch(url, env);
    if (url.pathname === '/sc/related') return await handleScRelated(url, env);
    if (url.pathname === '/sc/stream') return await handleScStream(url, env, origin);
    if (url.pathname === '/sc/hls' || url.pathname === '/sc/hls.m3u8')
      return await handleScHls(request, url, env, origin);
    if (url.pathname === '/sc/audio') return await handleScAudio(request, url, env);
    if (url.pathname === '/sc/seg') return await handleScSeg(request, url);
    if (url.pathname === '/sp/track') return await handleSpotifyTrack(url);
    if (url.pathname === '/sp/link') return await handleSpotifyLink(request, url);
    if (url.pathname === '/sp/playlist') return await handleSpotifyFreePlaylist(request, url);
    if (url.pathname === '/ym/device' && request.method === 'POST') return await handleYmDevice();
    if (url.pathname === '/ym/token' && request.method === 'POST') return await handleYmToken(request);
    if (url.pathname.startsWith('/ym/api/')) return await handleYmApi(request, url);
    if (url.pathname === '/yt/search') return await handleYtSearch(url);
    if (url.pathname === '/yt/resolve') return await handleYtResolve(url, ctx);
    if (url.pathname === '/yt/hls' || url.pathname === '/yt/hls.m3u8') return await handleYtHls(request, url, ctx);
    if (url.pathname === '/yt/hls-init') return await handleYtHlsInit(request, url, ctx);
    if (url.pathname === '/yt/seg') return await handleYtSeg(request, url, ctx);
    if (url.pathname === '/yt/stream') return await handleYtStream(request, url, ctx);
    if (url.pathname === '/vk-login') return await handleVkIdLogin(env);
    if (url.pathname === '/vk-callback') return await handleVkIdCallback(url, env);
    if (url.pathname === '/vkid/exchange') return await handleVkIdExchange(request);
    if (url.pathname.startsWith('/vkid/')) return await handleVkIdApi(request, url);
    if (url.pathname === '/vklogin/token') return await handleVkLogin(request);
    if (
      url.pathname === '/vklogin/qr/start' ||
      url.pathname === '/vklogin/qr/poll' ||
      url.pathname === '/vklogin/qr/validate'
    ) {
      if (!vkQrRelayNeeded()) {
        if (url.pathname === '/vklogin/qr/start') return await handleVkQrStart(request, url, env);
        if (url.pathname === '/vklogin/qr/poll') return await handleVkQrPoll(request, url, env);
        return await handleVkQrValidate(request, url, env);
      }
      return await relayVkQrToNode(request, url);
    }
    if (url.pathname === '/vklogin/web/start') return await handleVkWebStart(request, url, env, ctx);
    if (url.pathname === '/vklogin/web/status' || url.pathname === '/vklogin/web/continue')
      return await handleVkWebStatus(request, url, env, ctx);
    if (url.pathname === '/vklogin/web/complete') return await handleVkWebComplete(request, url, env, ctx);
    if (url.pathname === '/vklogin/web/otp') return await handleVkWebOtp(request, url, env, ctx);
    if (url.pathname.startsWith('/vklogin/captcha/')) return await handleVkCaptcha(request, url, env, ctx);
    if (url.pathname.startsWith('/vkweb/')) return await handleVkWeb(request, url);
    if (url.pathname.startsWith('/vk/') || url.pathname.startsWith('/vklegacy/') || url.pathname.startsWith('/vkkate/')) {
      return await handleVk(request, url);
    }
    return fail('not found', 404);
  } catch (e) {
    return fail(e && e.message ? e.message : e, 502);
  }
}

export const __test__ = {
  pickTranscoding,
  pickCover,
  scSnippetInfo,
  scTrackIsPreview,
  normalizeScCollection,
  extractSpotifyTrackId,
  parseSpotifyEmbed,
  spParseSpotifyLink,
  spParseEmbedEntity,
  spTotpKeyBytes,
  spGenerateTotp,
  spParsePlaylistPage,
  spParsePathfinderTrack,
  spPickArt,
  spNormalizeHashMap,
  spErrorDetail,
  rewriteScPlaylist,
  scMatchScore,
  normTrackText,
  base64UrlEncode,
  base64UrlDecode,
  ytInvidiousCandidates,
  ytInvidiousExpiresAt,
  ytLoadEdgeEntry,
  ytStoreEdgeEntry,
  ytMakeStreamToken,
  ytVerifyStreamToken,
  ytAudioCache,
  ytFindInitAndSidx,
  ytParseSidx,
};
