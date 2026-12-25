// Shared request handler for Cloudflare Worker and local Node dev server.
// Uses only Web-standard APIs (fetch, Request, Response) so both runtimes execute
// the exact same proxy code.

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
const VK_WEB_API = 'https://api.vk.ru/method/';
const VK_KATE_API = 'https://api.vk.com/method/';
const VK_LEGACY_API = 'https://api.vk.com/method/';
const VK_KATE_VERSION = '5.131';
const VK_WEB_TOKEN_URL = 'https://login.vk.ru/?act=web_token';
const VK_WEB_APP_ID = '6287487';
const VK_WEB_VERSION = '5.282';
// One-click VK ID login: the public silent-token page gives the anonymous auth
// token VK expects for auth.validateAccount, then connect_authorize issues the
// session cookies (p + remixsid) the /vkweb flow already knows how to mint.
const VK_LOGIN_APP_ID = '7913379';
const VK_LOGIN_PAGE = 'https://id.vk.ru/auth';
const VK_LOGIN_ACTION = 'https://login.vk.ru/?act=';
const VK_LOGIN_API = 'https://api.vk.ru/method/';
const VK_LOGIN_VERSION = '5.280';
const VK_LOGIN_REDIRECT = 'https://vk.com/feed';
// Mirrors the supported_ways list the live VK ID web client sends (O_ in the
// bundle); passkey is appended by that client behind a feature flag, so it is
// left out here.
const VK_LOGIN_WAYS =
  'push,email,qr_code,codegen,sms,callreset,password,reserve_code,max_messenger,max_code,official_messenger';
// The phone flow VK ID's web client actually uses: auth.validatePhone both
// picks the channel and sends the code, so no ecosystem.sendOtp* call is made.
const VK_LOGIN_PHONE_WAYS = 'messenger,max_messenger,max_code,push,email,passkey';
const VK_LOGIN_PHONE_WAYS_SETTINGS = 'callreset_preview_enabled';
const VK_LOGIN_COOKIE_MAX = 16 * 1024;
// ecosystem.sendOtp* RPC per verification method, same map as the web client.
const VK_LOGIN_SEND_METHODS = {
  sms: 'ecosystem.sendOtpSms',
  push: 'ecosystem.sendOtpPush',
  email: 'ecosystem.sendOtpEmail',
  callreset: 'ecosystem.sendOtpCallReset',
  official_messenger: 'ecosystem.sendOtpOfficialMessenger',
  telegram: 'ecosystem.sendOtpMessenger',
  viber: 'ecosystem.sendOtpMessenger',
  whatsapp: 'ecosystem.sendOtpMessenger',
};
const VK_LOGIN_MESSENGERS = new Set(['telegram', 'viber', 'whatsapp']);
// Error codes from VK ID's error enum: sending failed / flood control, wrong
// OTP code, expired anonymous token, captcha.
const VK_LOGIN_SEND_OTP_ERROR = 3615;
const VK_LOGIN_SEND_OTP_FLOOD = 3616;
const VK_LOGIN_OTP_WRONG = new Set([9, 11, 1110]);
const VK_LOGIN_ANON_EXPIRED = 1114;
// OTP delivery can try several channels and alternate wire shapes when VK
// answers 8/1153. Everything after the login is validated shares one 12s
// budget so the Worker always returns a real VK error instead of letting the
// browser abort the fetch mid-retry. Per-call fetch timeout is capped lower.
const VK_LOGIN_OTP_BUDGET_MS = 12000;
const VK_LOGIN_OTP_CALL_TIMEOUT_MS = 6000;
// VK ID's not-robot captcha page refuses third-party framing (CSP
// frame-ancestors lists only VK domains) and api.vk.ru answers CORS only for
// https://id.vk.ru. The Worker mirrors the page under /vklogin/captcha and
// its API under /method/*, same-origin with the iframe: CSP is dropped,
// apiDomain points at the Worker host, and Set-Cookie loses Domain= so the
// browser stores VK cookies on this proxy and ships them back to /method/*.
const VK_CAPTCHA_PAGE = 'https://id.vk.ru/not_robot_captcha';
const VK_CAPTCHA_API = 'https://api.vk.ru';
const VK_CAPTCHA_BODY_MAX = 256 * 1024;
// Cache web_token per cookie set inside the isolate. VK binds the token to the
// egress IP that exchanged it, so it must be minted and used by this Worker.
const vkWebTokenCache = new Map();

const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, HEAD, OPTIONS',
  'access-control-allow-headers': 'content-type, x-ym-token, authorization, range, if-none-match, if-modified-since',
  'access-control-expose-headers': 'content-range, content-length, accept-ranges, content-type',
  'access-control-max-age': '86400',
};

const scClientCache = { id: '', at: 0 };
const SEARCH_CACHE_TTL_MS = 5 * 60 * 1000;
const scSearchCache = new Map();
const ytSearchCache = new Map();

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
  if (map.size > 120) map.delete(map.keys().next().value);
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
  try {
    return await fetch(url, { ...options, signal: controller.signal });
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

async function getClientId(env, force = false) {
  const ttl = 6 * 3600 * 1000;
  if (!force && scClientCache.id && Date.now() - scClientCache.at < ttl) return scClientCache.id;
  // Never scrape on the hot path: the pinned public client id works almost
  // always. Scraping soundcloud.com + dozens of JS bundles took seconds on a
  // cold isolate and made every first search crawl.
  if (!force) return (env && env.SC_CLIENT_ID) || FALLBACK_SC_CLIENT_ID;
  try {
    const found = await scrapeSoundCloudClientId();
    if (found) {
      scClientCache.id = found;
      scClientCache.at = Date.now();
      return found;
    }
  } catch {
    // Scraper may fail from datacenter IPs; fall through to the env/fallback id.
  }
  if (env && env.SC_CLIENT_ID) return env.SC_CLIENT_ID;
  return scClientCache.id || FALLBACK_SC_CLIENT_ID;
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
    return res.json();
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
    collection.push({
      provider: 'soundcloud',
      providerId: id,
      title: String(t.title || ''),
      artist: String((t.user && (t.user.username || t.user.full_name)) || ''),
      durationSec: sec > 0 ? Math.round(sec / 1000) : 0,
      cover: pickCover(t),
      permalink: String(t.permalink_url || ''),
      streamable: true,
    });
    if (collection.length >= lim) break;
  }
  return collection;
}

async function handleScSearch(url, env) {
  const q = String(url.searchParams.get('q') || '').trim();
  if (q.length < 2) return json({ collection: [], query: q }, 200, { 'cache-control': 'public, max-age=60' });
  const lim = Math.min(50, Math.max(1, Number(url.searchParams.get('limit')) || 20));
  const cacheKey = `${q.toLowerCase()}|${lim}`;
  const cached = cacheGet(scSearchCache, cacheKey);
  if (cached) return json(cached, 200, { 'cache-control': 'public, max-age=120' });
  const data = await scApi(env, `/search/tracks?q=${encodeURIComponent(q)}&limit=${lim}&app_locale=ru`);
  const collection = normalizeScCollection(data && data.collection, lim);
  const payload = { collection, query: q };
  cacheSet(scSearchCache, cacheKey, payload);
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
  return list.filter((t) => t.url && rank(t) > 0).sort((a, b) => rank(b) - rank(a))[0] || null;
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
async function resolveScStream(id, env, { progressive = false } = {}) {
  const now = Date.now();
  const cacheKey = progressive ? `${id}:p` : id;
  const cached = scStreamCache.get(cacheKey);
  if (cached && cached.expiresAt > now + 30000) return cached;
  const track = await scApi(env, `/tracks/${id}`);
  if (!track) throw httpError('трек не найден в SoundCloud', 404);
  if (track.policy === 'BLOCK') throw httpError('трек заблокирован SoundCloud', 451);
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
      resolved = await res.json();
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
  let expiresAt = now + 10 * 60 * 1000;
  try {
    const expire = Number(new URL(resolved.url).searchParams.get('expires')) * 1000;
    if (Number.isFinite(expire) && expire > now) expiresAt = Math.min(expire - 60000, now + 25 * 60 * 1000);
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
  if (scStreamCache.size > 256) scStreamCache.delete(scStreamCache.keys().next().value);
  return entry;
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
  const data = new TextEncoder().encode(`${cookies.p}\n${cookies.remixsid}\n${cookies.remixnsid || ''}`);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function exchangeVkWebToken(cookies) {
  const cookie = [
    `p=${cookies.p}`,
    `remixsid=${cookies.remixsid}`,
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
    remixnsid: String(payload.remixnsid || '').trim(),
  };
  if (
    !cookies.p ||
    !cookies.remixsid ||
    cookies.p.length > 4096 ||
    cookies.remixsid.length > 4096 ||
    cookies.remixnsid.length > 4096
  ) {
    return fail('нужны cookies VK p и remixsid', 400);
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

// --- VK ID one-click login ---------------------------------------------------
// Multi-step login is stateless on the Worker: the opaque `state` travels back
// to the browser (cookies + VK tokens, never the password) and returns with the
// next step. Each step re-sends the cookie jar VK issued so far.

function vkLoginError(message) {
  const err = new Error(message);
  err.login = true;
  return err;
}

function vkLoginRandom(len, alphabet) {
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < len; i++) out += alphabet[bytes[i] % alphabet.length];
  return out;
}

// VK ID's web client sends phone numbers in +7XXXXXXXXXX form. Accept the
// ways users type a Russian number in the PWA: 8999..., 7999..., 999... and
// formatted variants, and return '' for logins that are not phone numbers.
function vkLoginNormalizePhone(raw) {
  const text = String(raw || '').trim();
  if (!text || text.length > 40) return '';
  if (!/^[+\d][\d\s().-]+$/.test(text)) return '';
  let digits = text.replace(/\D/g, '');
  if (digits.length === 10) digits = '7' + digits;
  else if (digits.length === 11 && digits[0] === '8') digits = '7' + digits.slice(1);
  if (digits.length !== 11 || digits[0] !== '7') return '';
  return '+' + digits;
}

function encodeVkLoginState(state) {
  return base64UrlEncode(JSON.stringify(state));
}

function decodeVkLoginState(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > VK_LOGIN_COOKIE_MAX) {
    throw vkLoginError('Сессия входа потеряна — начни вход заново');
  }
  let state;
  try {
    state = JSON.parse(base64UrlDecode(raw));
  } catch {
    throw vkLoginError('Сессия входа повреждена — начни вход заново');
  }
  if (!state || typeof state !== 'object' || state.v !== 1) {
    throw vkLoginError('Сессия входа устарела — начни вход заново');
  }
  if (!state.cookies || typeof state.cookies !== 'object') state.cookies = {};
  if (!state.deviceId) {
    state.deviceId = vkLoginRandom(21, 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_');
  }
  return state;
}

function vkCookieJar(state) {
  const jar = new Map();
  for (const [k, v] of Object.entries(state.cookies || {})) {
    if (/^[A-Za-z0-9_.-]+$/.test(k) && typeof v === 'string' && v) jar.set(k, v);
  }
  return jar;
}

function vkStoreCookies(res, jar) {
  let list = [];
  if (typeof res.headers.getSetCookie === 'function') list = res.headers.getSetCookie();
  else {
    const single = res.headers.get('set-cookie');
    if (single) list = [single];
  }
  for (const raw of list) {
    const pair = String(raw || '').split(';')[0];
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (!name) continue;
    if (!value || /^DELETED$/i.test(value) || /max-age\s*=\s*0\b/i.test(raw)) jar.delete(name);
    else jar.set(name, value);
  }
}

// VK's login endpoints answer with redirects whose Set-Cookie headers carry
// the session. Workers fetch has no cookie jar, and a followed redirect hides
// intermediate Set-Cookie headers, so every hop is fetched with manual redirect
// and its cookies are folded into the jar before following the Location.
const VK_LOGIN_REDIRECT_LIMIT = 8;
function vkLoginUrlAllowed(raw) {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    return host === 'vk.ru' || host.endsWith('.vk.ru') || host === 'vk.com' || host.endsWith('.vk.com');
  } catch {
    return false;
  }
}

async function vkLoginFetch(url, { method = 'GET', headers = {}, body, jar, timeout = 15000 } = {}) {
  let currentUrl = String(url);
  let currentMethod = method;
  let currentBody = body;
  let res = null;
  for (let hop = 0; hop <= VK_LOGIN_REDIRECT_LIMIT; hop++) {
    const h = {
      'user-agent': VK_WEB_UA,
      'accept-language': 'ru-RU,ru;q=0.9,en;q=0.7',
      ...headers,
    };
    if (currentMethod === 'GET' || currentMethod === 'HEAD') delete h['content-type'];
    if (jar && jar.size) h.cookie = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    res = await fetchWithTimeout(
      currentUrl,
      { method: currentMethod, headers: h, body: currentBody, redirect: 'manual' },
      timeout
    );
    if (jar) vkStoreCookies(res, jar);
    const status = res.status;
    const redirect = status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
    const loc = redirect ? res.headers.get('location') : '';
    if (!loc) break;
    if (res.body && res.body.cancel) res.body.cancel().catch(() => {});
    let nextUrl = '';
    try {
      nextUrl = new URL(loc, currentUrl).toString();
    } catch {
      break;
    }
    if (!vkLoginUrlAllowed(nextUrl)) break;
    if (status === 303 || ((status === 301 || status === 302) && currentMethod === 'POST')) {
      currentMethod = 'GET';
      currentBody = undefined;
    }
    try {
      if (new URL(currentUrl).hostname !== new URL(nextUrl).hostname) {
        delete headers.origin;
        delete headers.referer;
      }
    } catch {}
    currentUrl = nextUrl;
  }
  const text = await res.text();
  return { status: res.status, text, url: currentUrl };
}

function vkLoginBtoa(value) {
  const bytes = new TextEncoder().encode(String(value));
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function vkLoginParseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function vkCaptchaRetryParams(params, payload) {
  if (!payload || !payload.successToken) return;
  params.success_token = String(payload.successToken);
  // VK's web client replays the captcha answer with the original captcha
  // timestamp/attempt/sid; auth.validateAccount asks for captcha again if the
  // retry only carries success_token.
  params.captcha_key = '';
  params.is_sound_captcha = '0';
  if (payload.captchaSid) params.captcha_sid = String(payload.captchaSid);
  if (payload.captchaTs !== undefined && payload.captchaTs !== null && payload.captchaTs !== '') {
    params.captcha_ts = String(payload.captchaTs);
  }
  if (payload.captchaAttempt !== undefined && payload.captchaAttempt !== null && payload.captchaAttempt !== '') {
    params.captcha_attempt = String(payload.captchaAttempt);
  }
  if (payload.remixstlid) params.remixstlid = String(payload.remixstlid);
}

function vkCaptchaChallenge(error, stage, state, jar) {
  if (!error || Number(error.error_code) !== 14) return null;
  const redirectUri = String(error.redirect_uri || '');
  // error.remixstlid arrives as a 19-digit JSON number and loses precision in
  // JS; the cookie holds the full value (<number>_<hash>) VK expects back.
  const errRemix = error.remixstlid;
  const remixstlid = String(
    (typeof errRemix === 'string' && errRemix) ||
      (jar && jar.get('remixstlid')) ||
      (errRemix != null && errRemix !== '' ? errRemix : '') ||
      ''
  );
  if (!redirectUri) {
    return { type: 'captcha', stage, unsupported: true, state: encodeVkLoginState(state) };
  }
  return {
    type: 'captcha',
    stage,
    redirectUri,
    remixstlid,
    captchaSid: String(error.captcha_sid || ''),
    captchaTs: error.captcha_ts !== undefined && error.captcha_ts !== null ? String(error.captcha_ts) : '',
    captchaAttempt: error.captcha_attempt !== undefined && error.captcha_attempt !== null ? String(error.captcha_attempt) : '',
    state: encodeVkLoginState(state),
  };
}

async function vkLoginAuthPage(state) {
  const jar = vkCookieJar(state);
  const uuid = state.uuid || vkLoginRandom(11, 'abcdefghijklmnopqrstuvwxyz0123456789');
  const url =
    `${VK_LOGIN_PAGE}?app_id=${VK_LOGIN_APP_ID}&response_type=silent_token&v=1.46.0` +
    `&redirect_uri=${encodeURIComponent(VK_LOGIN_REDIRECT)}&uuid=${uuid}`;
  const page = await vkLoginFetch(url, { headers: { accept: 'text/html' }, jar, timeout: 10000 });
  if (page.status < 200 || page.status >= 300) {
    throw vkLoginError(`VK ID не открылся (HTTP ${page.status})`);
  }
  const m = page.text.match(/window\.init\s*=\s*({[\s\S]*?});/);
  if (!m) throw vkLoginError('VK ID вернул незнакомую страницу — попробуй позже');
  const cfg = vkLoginParseJson(m[1]);
  const auth = cfg && cfg.auth ? cfg.auth : null;
  const token = auth && typeof auth.access_token === 'string' ? auth.access_token : '';
  if (!token) throw vkLoginError('VK ID не выдал токен входа — попробуй позже');
  const data = cfg.data && typeof cfg.data === 'object' ? cfg.data : {};
  const settings = data.settings && typeof data.settings === 'object' ? data.settings : {};
  const redirect = settings.redirect && typeof settings.redirect === 'object' ? settings.redirect : {};
  const oauth = data.oauth && typeof data.oauth === 'object' ? data.oauth : {};
  const oauth2 = data.oauth2 && typeof data.oauth2 === 'object' ? data.oauth2 : {};
  const app = data.app && typeof data.app === 'object' ? data.app : {};
  const hashes =
    oauth.hashes && typeof oauth.hashes === 'object' && !Array.isArray(oauth.hashes) ? oauth.hashes : {};
  state.appId = String(auth.host_app_id || VK_LOGIN_APP_ID);
  state.uuid = data.uuid || uuid;
  state.authToken = token;
  state.anonymousToken = String(auth.anonymous_token || '');
  state.serviceGroup = vkLoginServiceGroup(data.config ? data.config.service_groups : null);
  // Fields the VK ID web client spreads into connect_authorize (modules
  // 58964/37014): oauth_response_type, oauth_state, oauth_version, to.
  state.oauthResponseType = String(oauth.response_type || 'silent_token').slice(0, 40);
  state.redirectUri = String(redirect.uri || VK_LOGIN_REDIRECT).slice(0, 500);
  state.redirectState = String(redirect.state || '').slice(0, 200);
  state.oauth2Enabled = !!oauth2.enabled;
  state.oauthForceHash = !!oauth.force_hash;
  state.oauthMigrated = !!app.authorize_using_oauth_process;
  state.vkidOAuthHash = String(hashes.vkid_oauth_hash || '').slice(0, 200);
  state.cookies = Object.fromEntries(jar);
}

// VK joins config.service_groups as key_value pairs with commas (module 81015
// in the web bundle); undefined groups mean the parameter is omitted.
function vkLoginServiceGroup(groups) {
  if (!groups || typeof groups !== 'object') return '';
  try {
    return Object.entries(groups)
      .map(([k, v]) => `${k}_${v}`)
      .join(',');
  } catch {
    return '';
  }
}

function vkLoginStateMethods(state) {
  const raw = Array.isArray(state && state.otpMethods) ? state.otpMethods : [];
  const out = [];
  for (const m of raw.slice(0, 16)) {
    const name = String((m && m.name) || '')
      .trim()
      .toLowerCase()
      .slice(0, 40);
    if (!name || out.some((x) => x.name === name)) continue;
    out.push({ name, canFallback: !!(m && m.canFallback), timeout: Number(m && m.timeout) || 0 });
  }
  return out;
}

// VK ID's web client (module 20909) serialises request bodies with its own form
// encoder: every key survives, undefined becomes an empty value, and spaces are
// percent-encoded. URLSearchParams would turn a missing field into a dropped
// key and '+' into a literal plus inside base64-ish tokens.
function vkLoginFormEncode(params) {
  const out = [];
  for (const key of Object.keys(params || {})) {
    const raw = params[key];
    const value = raw === undefined || raw === null ? '' : String(raw);
    out.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
  }
  return out.join('&');
}

function vkLoginErrorDiag(method, err) {
  const e = err && typeof err === 'object' ? err : {};
  return {
    method: String(method || ''),
    error_code: Number(e.error_code) || 0,
    error_subcode: Number(e.error_subcode) || 0,
    error_msg: String(e.error_msg || '').slice(0, 200),
    error_text: String(e.error_text || '').slice(0, 200),
  };
}

async function vkLoginApiRaw(state, jar, method, urlQuery, body, timeout = 0) {
  const out = await vkLoginFetch(`${VK_LOGIN_API}${method}?${urlQuery}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
      origin: 'https://id.vk.ru',
      referer: 'https://id.vk.ru/',
    },
    body,
    jar,
    ...(timeout > 0 ? { timeout } : {}),
  });
  state.cookies = Object.fromEntries(jar);
  return vkLoginParseJson(out.text);
}

async function vkLoginApi(state, jar, method, params, timeout = 0, withAccessToken = true) {
  // Same wire shape the VK ID web client builds (module 20909): v and
  // client_id ride in the query string, method parameters go in the body.
  // access_token is present for validateAccount/checkOtp/sendOtp (empty for
  // anonymous calls), but auth.validatePhone and auth.validatePhoneConfirm are
  // sent without it — the live web client omits the field for those two RPCs.
  const query = `v=${encodeURIComponent(VK_LOGIN_VERSION)}&client_id=${encodeURIComponent(state.appId || '')}`;
  const bodyParams = { ...(params || {}) };
  if (withAccessToken) bodyParams.access_token = '';
  return await vkLoginApiRaw(state, jar, method, query, vkLoginFormEncode(bodyParams), timeout);
}

// Cookies the browser stored on the proxy host during the VK ID captcha
// session (captcha proxy strips Domain= so they live on the proxy origin).
// The app sends them with credentials:'include'; they are the live VK cookies
// for this login attempt and supersede the older jar captured with the auth
// page fetch.
function vkLoginRequestCookies(request) {
  const out = {};
  const raw = request && request.headers ? request.headers.get('cookie') || '' : '';
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (!value || value.length > 4096) continue;
    if (!/^(p|remix[A-Za-z0-9_]*)$/.test(name)) continue;
    out[name] = value;
  }
  return out;
}

function vkLoginMergeCookies(state, extra) {
  if (!state.cookies || typeof state.cookies !== 'object') state.cookies = {};
  for (const [k, v] of Object.entries(extra || {})) {
    if (v) state.cookies[k] = v;
  }
}

async function vkLoginMethods(state, jar) {
  let data = null;
  try {
    data = await vkLoginApi(state, jar, 'ecosystem.getVerificationMethods', {
      sid: state.sid,
      device_id: state.deviceId,
      anonymous_token: state.anonymousToken,
    }, 8000);
  } catch (e) {
    state.methodsDiag = {
      method: 'ecosystem.getVerificationMethods',
      error_msg: e && e.message ? String(e.message).slice(0, 200) : String(e).slice(0, 200),
    };
    return [];
  }
  if (!data) {
    state.methodsDiag = { method: 'ecosystem.getVerificationMethods', error_msg: 'empty response' };
    return [];
  }
  if (data.error) {
    // Keep the VK error instead of silently degrading to an empty method list:
    // the OTP send error then names the real subcode/method.
    state.methodsDiag = vkLoginErrorDiag('ecosystem.getVerificationMethods', data.error);
    state.methodsRawNames = [];
    return [];
  }
  state.methodsDiag = null;
  const raw = data.response && Array.isArray(data.response.methods) ? data.response.methods : [];
  state.methodsRawNames = raw
    .slice(0, 16)
    .map((m) => String((m && m.name) || '').trim().toLowerCase())
    .filter(Boolean);
  const out = [];
  for (const m of raw.slice(0, 16)) {
    const name = String((m && m.name) || '')
      .trim()
      .toLowerCase()
      .slice(0, 40);
    if (!name || out.some((x) => x.name === name)) continue;
    out.push({
      name,
      canFallback: !!(m && m.can_fallback),
      timeout: Number(m && m.timeout) || 0,
    });
  }
  return out;
}

function vkLoginOtpChallenge(state, method, methods) {
  state.otpPending = false;
  state.otpMethod = method;
  state.otpMethods = vkLoginStateMethods({ otpMethods: methods });
  return {
    challenge: {
      type: 'otp',
      method,
      methods: state.otpMethods,
      state: encodeVkLoginState(state),
    },
  };
}

function vkLoginPasswordChallenge(state) {
  state.otpPending = false;
  state.otpMethod = '';
  return {
    challenge: {
      type: 'password',
      canSkipPassword: !!state.canSkipPassword,
      state: encodeVkLoginState(state),
    },
  };
}

function vkLoginSendErrorText(err, method, state, tried, exhausted = false) {
  const diag = vkLoginErrorDiag(method, err);
  const code = diag.error_code;
  const sub = diag.error_subcode;
  const msg = String((err && (err.error_msg || err.error_text || err.error_description)) || '').trim();
  const text = String((err && err.error_text) || '').trim();
  const where = diag.method ? ` [${diag.method}]` : '';
  let out;
  if (code === VK_LOGIN_SEND_OTP_FLOOD) {
    out = `VK временно ограничил отправку кода — подожди минуту или выбери другой способ${where}`;
  } else if (code === VK_LOGIN_SEND_OTP_ERROR) {
    out = `VK не смог отправить код этим способом${msg ? `: ${msg}` : ''}${where} — выбери другой способ`;
  } else if (code) {
    const detail = [msg, text && text !== msg ? text : ''].filter(Boolean).join(' — ') || 'ошибка VK';
    out = `VK не отправил код подтверждения (код ${sub ? `${code}/${sub}` : code}): ${detail}${where}`;
  } else {
    out = `VK не отправил код подтверждения: ${msg || 'ошибка сети'}${where}`;
  }
  const extras = [];
  if (exhausted) extras.push('лимит времени VK 12 с');
  if (Array.isArray(tried) && tried.length > 1) extras.push(`пробовал: ${tried.join(',')}`);
  if (state && Array.isArray(state.methodsRawNames) && state.methodsRawNames.length) {
    extras.push(`способы VK: ${state.methodsRawNames.join(',')}`);
  }
  const md = state && state.methodsDiag;
  if (md && md.method) {
    const mdCode = md.error_code
      ? md.error_subcode
        ? `${md.error_code}/${md.error_subcode}`
        : String(md.error_code)
      : '';
    const mdMsg = [mdCode, md.error_msg || md.error_text].filter(Boolean).join(' ');
    extras.push(`getVerificationMethods: ${mdMsg || 'ошибка'}`);
  }
  if (extras.length) out += ` (${extras.join('; ')})`;
  return out.slice(0, 900);
}

function vkLoginBudgetTimeout(deadline, cap = VK_LOGIN_OTP_CALL_TIMEOUT_MS) {
  const left = deadline - Date.now();
  if (left <= 400) return 0;
  return Math.max(400, Math.min(cap, left));
}

async function vkLoginSendOtp(state, jar, method, payload, deadline = Date.now() + VK_LOGIN_OTP_BUDGET_MS) {
  const rpc = VK_LOGIN_SEND_METHODS[method];
  if (!rpc) return { unsupported: true };
  const params = {
    sid: state.sid,
    device_id: state.deviceId,
    anonymous_token: state.anonymousToken,
  };
  // pk.sendSms/sendPush/... always send service_group (ZP(undefined) -> empty
  // string); sendMessenger instead sends messenger and no service_group.
  if (VK_LOGIN_MESSENGERS.has(method)) params.messenger = method;
  else params.service_group = state.serviceGroup || '';
  vkCaptchaRetryParams(params, payload);
  let data = null;
  const firstTimeout = vkLoginBudgetTimeout(deadline);
  if (!firstTimeout) return { error: { error_msg: 'время на отправку кода истекло' }, rpc, exhausted: true };
  try {
    data = await vkLoginApi(state, jar, rpc, params, firstTimeout);
  } catch (e) {
    return { error: { error_msg: e && e.message ? e.message : String(e) }, rpc };
  }
  if (!data) return { error: { error_msg: 'VK не ответил на отправку кода' }, rpc };
  if (data.error) {
    // 8/1153 is VK ID's generic "Invalid request / Failed to sign in". Its
    // exact trigger is not documented; when the web shape gets it, retry the
    // same RPC with the two older shapes known to work against api.vk.ru:
    // (A) v/client_id in the body and no access_token field, (B) anonymous
    // token in access_token instead of the anonymous_token body field.
    if (Number(data.error.error_code) === 8) {
      const query = `v=${encodeURIComponent(VK_LOGIN_VERSION)}&client_id=${encodeURIComponent(state.appId || '')}`;
      const variants = [
        vkLoginFormEncode({ v: VK_LOGIN_VERSION, client_id: state.appId, ...params }),
        vkLoginFormEncode({ ...params, access_token: state.anonymousToken }),
      ];
      for (const bodyAlt of variants) {
        const altTimeout = vkLoginBudgetTimeout(deadline);
        if (!altTimeout) break;
        try {
          const alt = await vkLoginApiRaw(state, jar, rpc, query, bodyAlt, altTimeout);
          if (alt && !alt.error) return { ok: true, rpc };
        } catch {
          // try the next shape; the original error is reported below
        }
      }
    }
    return { error: data.error, rpc };
  }
  return { ok: true, rpc };
}

// Sends the OTP through the method VK picked. On send errors 3615/3616 it
// repeats what the web OTP screen does: pick the first entry with can_fallback
// && !timeout and either send through it or go to the password screen when that
// entry is "password". Any other non-captcha failure (e.g. 8/1153 from
// sendOtpPush) falls through the remaining listed channels too, because the
// PWA never reaches the OTP screen — and its manual "Другой способ" switch —
// when the very first send dies. When getVerificationMethods failed and the
// list is empty, the built-in channels are tried once so a push-specific
// rejection does not hide a working SMS.
async function vkLoginDeliverOtp(state, jar, methods, preferred, payload, stage) {
  const list = vkLoginStateMethods({ otpMethods: methods });
  const captchaFor = (err) => {
    const cap = vkCaptchaChallenge(err, stage, state, jar);
    if (!cap) return null;
    state.remixstlid = cap.remixstlid || state.remixstlid || '';
    cap.state = encodeVkLoginState(state);
    return { challenge: cap };
  };
  let lastErr = null;
  let lastRpc = '';
  let primaryErr = null;
  let primaryRpc = '';
  const tried = [];
  const deadline = Date.now() + VK_LOGIN_OTP_BUDGET_MS;
  let exhausted = false;
  const attempt = async (name) => {
    if (Date.now() >= deadline - 400) {
      exhausted = true;
      return { exhausted: true };
    }
    tried.push(name);
    const sent = await vkLoginSendOtp(state, jar, name, payload, deadline);
    if (sent.exhausted) exhausted = true;
    if (sent.ok) return { ok: true };
    lastErr = sent.error || null;
    lastRpc = sent.rpc || VK_LOGIN_SEND_METHODS[name] || '';
    if (!primaryRpc) {
      primaryErr = lastErr;
      primaryRpc = lastRpc;
    }
    const code = Number(lastErr && lastErr.error_code) || 0;
    if (code === 14) {
      state.otpMethod = name;
      state.otpPending = true;
      const cap = captchaFor(lastErr);
      if (cap) return { challenge: cap };
      state.otpMethod = '';
      state.otpPending = false;
    }
    return { code };
  };
  if (preferred && VK_LOGIN_SEND_METHODS[preferred]) {
    const r = await attempt(preferred);
    if (r.ok) return vkLoginOtpChallenge(state, preferred, list);
    if (r.challenge) return r.challenge;
    if (r.exhausted) exhausted = true;
  } else if (preferred) {
    lastErr = { error_msg: `способ «${preferred}» не поддерживается в PWA` };
  }
  // Web fallback order: entries allowed to fall back and not on cooldown.
  for (const m of list) {
    if (!m.canFallback || m.timeout) continue;
    if (tried.includes(m.name)) continue;
    if (m.name === 'password') return vkLoginPasswordChallenge(state);
    if (!VK_LOGIN_SEND_METHODS[m.name]) continue;
    const r = await attempt(m.name);
    if (r.ok) return vkLoginOtpChallenge(state, m.name, list);
    if (r.challenge) return r.challenge;
    if (r.exhausted) break;
  }
  // Remaining listed channels (web lets the user pick any of them manually).
  for (const m of list) {
    if (m.timeout || m.name === 'password' || tried.includes(m.name)) continue;
    if (!VK_LOGIN_SEND_METHODS[m.name]) continue;
    const r = await attempt(m.name);
    if (r.ok) return vkLoginOtpChallenge(state, m.name, list);
    if (r.challenge) return r.challenge;
    if (r.exhausted) break;
  }
  // Always try the standard channels that were not attempted yet: when VK's
  // method list is empty or lists only push/codegen/reserve_code, an SMS or
  // email send can still go through (the web lists channels it allows, but a
  // push rejection must not hide a working SMS).
  for (const name of ['sms', 'email', 'callreset', 'push', 'official_messenger']) {
    if (tried.includes(name) || !VK_LOGIN_SEND_METHODS[name]) continue;
    const r = await attempt(name);
    if (r.ok) return vkLoginOtpChallenge(state, name, list);
    if (r.challenge) return r.challenge;
    if (r.exhausted) break;
  }
  // Report the first failure VK gave (the primary channel) so the error names
  // the RPC that actually got rejected; tried list carries the rest.
  if (primaryRpc) throw vkLoginError(vkLoginSendErrorText(primaryErr, primaryRpc, state, tried, exhausted));
  throw vkLoginError(vkLoginSendErrorText(lastErr, lastRpc, state, tried, exhausted));
}

async function vkLoginValidate(state, payload) {
  const jar = vkCookieJar(state);
  // Captcha retry for a sendOtp call made after validateAccount succeeded:
  // skip re-validating the login and repeat only the failed send.
  if (state.otpPending && state.otpMethod) {
    const method = state.otpMethod;
    return await vkLoginDeliverOtp(state, jar, vkLoginStateMethods(state), method, payload, 'validate');
  }
  // Module 37014 validateAccount shape: client_id stays in the body alongside
  // the query copy, service_group and super_app_token are always present (empty
  // when unused), access_token is appended by vkLoginApi.
  const params = {
    login: state.login,
    client_id: state.appId,
    device_id: state.deviceId,
    sid: '',
    super_app_token: '',
    service_group: state.serviceGroup || '',
    supported_ways: VK_LOGIN_WAYS,
    auth_token: state.authToken,
    is_edu_flow: 0,
    anonymous_token: state.anonymousToken,
  };
  vkCaptchaRetryParams(params, payload);
  const data = await vkLoginApi(state, jar, 'auth.validateAccount', params, 10000);
  if (!data) throw vkLoginError('VK не ответил на проверку логина');
  if (data.error) {
    const captcha = vkCaptchaChallenge(data.error, 'validate', state, jar);
    if (captcha) {
      state.remixstlid = captcha.remixstlid || state.remixstlid || '';
      captcha.state = encodeVkLoginState(state);
      return { challenge: captcha };
    }
    const diag = vkLoginErrorDiag('auth.validateAccount', data.error);
    const code = diag.error_code;
    if (code === 5 || code === VK_LOGIN_ANON_EXPIRED) {
      throw vkLoginError('Сессия входа истекла — начни вход заново');
    }
    const detail = [diag.error_msg, diag.error_text && diag.error_text !== diag.error_msg ? diag.error_text : '']
      .filter(Boolean)
      .join(' — ');
    throw vkLoginError(
      `VK: ${detail || 'ошибка проверки логина'}${code ? ` (код ${diag.error_subcode ? `${code}/${diag.error_subcode}` : code})` : ''}`
    );
  }
  const resp = data.response;
  if (!resp || !resp.sid) throw vkLoginError('Аккаунт VK не найден — проверь логин');
  state.sid = String(resp.sid);
  state.canSkipPassword = !!resp.can_skip_password;
  const nextStep = resp.next_step && typeof resp.next_step === 'object' ? resp.next_step : null;
  const nextMethod = nextStep ? String(nextStep.verification_method || '').trim().toLowerCase() : '';
  if (!nextMethod || nextMethod === 'password') return vkLoginPasswordChallenge(state);
  const methods = await vkLoginMethods(state, jar);
  state.otpMethods = methods;
  // The captcha token in payload was spent on validateAccount; forwarding it
  // to sendOtp* makes VK answer 8 Invalid request, so the first send goes out
  // clean. A captcha raised by sendOtp* itself is retried in the branch above.
  return await vkLoginDeliverOtp(state, jar, methods, nextMethod, {}, 'validate');
}

function vkLoginPhoneErrorText(method, err) {
  const diag = vkLoginErrorDiag(method, err);
  const code = diag.error_code;
  if (code === 1000 || code === 1004) return 'VK не принял номер телефона — проверь номер и попробуй снова';
  if (code === 103) return 'VK временно ограничил запросы кода — подожди минуту и попробуй снова';
  if (code === 104) return 'VK не нашёл аккаунт с таким номером — проверь номер';
  if (code === 5 || code === VK_LOGIN_ANON_EXPIRED) return 'Сессия входа истекла — начни вход заново';
  const detail = [diag.error_msg, diag.error_text && diag.error_text !== diag.error_msg ? diag.error_text : '']
    .filter(Boolean)
    .join(' — ');
  const head = `VK не дал войти по номеру${detail ? `: ${detail}` : ''}`;
  return `${head}${code ? ` (код ${diag.error_subcode ? `${code}/${diag.error_subcode}` : code})` : ''} [${method}]`;
}

function vkLoginPhoneChallenge(state, resp) {
  let method = String(resp.validation_type || state.validationType || 'sms')
    .trim()
    .toLowerCase();
  if (method === 'call_reset' || method === 'callreset_preview') method = 'callreset';
  if (resp.sid) state.sid = String(resp.sid);
  state.mode = 'phone';
  state.validationType = method;
  state.validationResend = String(resp.validation_resend || state.validationResend || '')
    .trim()
    .toLowerCase();
  state.otpMethod = method;
  state.otpMethods = [{ name: method, canFallback: false, timeout: 0 }];
  state.codeLength = Number(resp.code_length) || state.codeLength || 0;
  state.delay = Number(resp.delay) || 0;
  if (resp.phone) state.maskedLogin = String(resp.phone);
  if (resp.device_name) state.deviceName = String(resp.device_name).slice(0, 120);
  state.otpPending = false;
  return {
    challenge: {
      type: 'otp',
      method,
      methods: [],
      fallback: false,
      codeLength: state.codeLength || 6,
      delay: state.delay || 0,
      state: encodeVkLoginState(state),
    },
  };
}

// auth.validatePhone is the RPC the live VK ID web client calls for a phone
// login: it picks the channel, sends the code itself and returns
// {type:'general', sid, validation_type:'max_code'|'sms'|..., validation_resend}.
// It is sent without access_token (matching the web client) and the code is
// confirmed with auth.validatePhoneConfirm.
async function vkLoginPhoneSend(state, jar, phone, sid, payload) {
  const params = {
    phone: phone || '',
    supported_ways: VK_LOGIN_PHONE_WAYS,
    supported_ways_settings: VK_LOGIN_PHONE_WAYS_SETTINGS,
    sid: sid || '',
    super_app_token: '',
    device_id: state.deviceId,
    external_device_id: '',
    service_group: state.serviceGroup || '',
    lang: 'ru',
    auth_token: state.authToken,
    allow_callreset: '1',
  };
  vkCaptchaRetryParams(params, payload);
  const data = await vkLoginApi(state, jar, 'auth.validatePhone', params, 10000, false);
  if (!data) throw vkLoginError('VK не ответил на вход по номеру');
  if (data.error) {
    const cap = vkCaptchaChallenge(data.error, sid ? 'otp' : 'validate', state, jar);
    if (cap) {
      state.remixstlid = cap.remixstlid || state.remixstlid || '';
      cap.state = encodeVkLoginState(state);
      return { challenge: cap };
    }
    throw vkLoginError(vkLoginPhoneErrorText('auth.validatePhone', data.error));
  }
  const resp = data.response && typeof data.response === 'object' ? data.response : {};
  if (resp.type === 'qr_code') {
    throw vkLoginError('VK предлагает вход по QR-коду — войди по cookies в разделе «Для продвинутых»');
  }
  if (!resp.sid) throw vkLoginError('VK не выдал sid для входа — попробуй ещё раз');
  return vkLoginPhoneChallenge(state, resp);
}

async function vkLoginValidatePhoneStart(state, payload) {
  const jar = vkCookieJar(state);
  const phone = vkLoginNormalizePhone(state.phone || state.login) || vkLoginNormalizePhone(payload.login);
  if (!phone) throw vkLoginError('Укажи номер телефона VK');
  state.mode = 'phone';
  state.phone = phone;
  state.login = phone;
  return await vkLoginPhoneSend(state, jar, phone, '', payload);
}

async function handleVkLoginPhoneOtp(state, payload) {
  const code = String(payload.code || '').replace(/\s+/g, '');
  if (!code || code.length > 20) throw vkLoginError('Введи код подтверждения из VK');
  if (!state.sid || !state.phone) throw vkLoginError('Код подтверждения сейчас не запрашивался');
  const jar = vkCookieJar(state);
  const params = {
    device_id: state.deviceId,
    sid: state.sid,
    phone: state.phone,
    code,
    auth_token: state.authToken,
    service_group: state.serviceGroup || '',
    verification_type: state.validationType || '',
  };
  vkCaptchaRetryParams(params, payload);
  const data = await vkLoginApi(state, jar, 'auth.validatePhoneConfirm', params, 0, false);
  if (!data) throw vkLoginError('VK не ответил на проверку кода');
  if (data.error) {
    const captcha = vkCaptchaChallenge(data.error, 'otp', state, jar);
    if (captcha) {
      state.remixstlid = captcha.remixstlid || state.remixstlid || '';
      captcha.state = encodeVkLoginState(state);
      return json({ challenge: captcha });
    }
    const diag = vkLoginErrorDiag('auth.validatePhoneConfirm', data.error);
    const codeNum = diag.error_code;
    const errMsg = diag.error_msg;
    if (VK_LOGIN_OTP_WRONG.has(codeNum) || /code|код/i.test(errMsg)) {
      throw vkLoginError('Неверный код подтверждения — проверь и попробуй снова');
    }
    if (codeNum === 5 || codeNum === VK_LOGIN_ANON_EXPIRED) {
      throw vkLoginError('Сессия входа истекла — начни вход заново');
    }
    const detail = [errMsg, diag.error_text && diag.error_text !== errMsg ? diag.error_text : '']
      .filter(Boolean)
      .join(' — ');
    throw vkLoginError(
      detail
        ? `VK: ${detail}${codeNum ? ` (код ${diag.error_subcode ? `${codeNum}/${diag.error_subcode}` : codeNum})` : ''}`
        : 'VK: ошибка проверки кода'
    );
  }
  const resp = data.response && typeof data.response === 'object' ? data.response : {};
  if (resp.sid) state.sid = String(resp.sid);
  if (resp.auth_hash) state.authHash = String(resp.auth_hash);
  if (resp.profile && typeof resp.profile === 'object') {
    state.profile = {
      id: String(resp.profile.id || '').slice(0, 40),
      first_name: String(resp.profile.first_name || '').slice(0, 100),
      last_name: String(resp.profile.last_name || '').slice(0, 100),
    };
  }
  const nextStep = String(resp.next_step || '')
    .trim()
    .toLowerCase();
  if (resp.profile_exist === false || nextStep === 'registration') {
    throw vkLoginError('VK не нашёл профиль у этого номера — войди по cookies в разделе «Для продвинутых»');
  }
  if (nextStep === 'show_with_account_recovery') {
    throw vkLoginError('VK просит восстановить доступ — восстанови вход в браузере VK или войди по cookies ниже');
  }
  state.otpMethod = '';
  state.otpPending = false;
  state.nextStep = nextStep;
  state.canSkipPassword =
    !nextStep ||
    nextStep === 'auth' ||
    nextStep === 'show_without_password' ||
    nextStep === 'on_success_validation' ||
    Number(resp.hide_password) === 2 ||
    !!resp.can_skip_password;
  if (nextStep === 'show_with_password') state.canSkipPassword = false;
  return json(vkLoginPasswordChallenge(state));
}

async function handleVkLoginPhoneOtpSend(state, payload) {
  if (!state.phone || !state.sid || !state.authToken) {
    throw vkLoginError('Сессия входа истекла — начни вход заново');
  }
  const jar = vkCookieJar(state);
  const requested = String(payload.method || state.otpMethod || '')
    .trim()
    .toLowerCase()
    .slice(0, 40);
  if (!requested) throw vkLoginError('Не выбран способ подтверждения');
  if (requested === 'password') return json(vkLoginPasswordChallenge(state));
  if (
    ![
      'sms',
      'email',
      'push',
      'callreset',
      'max_code',
      'max_messenger',
      'official_messenger',
      'messenger',
      'codegen',
      'passkey',
    ].includes(requested)
  ) {
    throw vkLoginError(`Способ «${requested}» здесь недоступен`);
  }
  // Same channel => resend (validatePhone with phone:'' and the existing sid);
  // another channel => switch method (phone + sid), like the web client.
  const switching = requested !== (state.validationType || state.otpMethod || '');
  return json(await vkLoginPhoneSend(state, jar, switching ? state.phone : '', state.sid, payload));
}

async function handleVkLoginStart(payload, reqCookies = {}) {
  const login = String(payload.login || '').trim();
  if (!login || login.length > 200) return fail('Укажи телефон, email или ID VK', 400);
  const normalizedPhone = vkLoginNormalizePhone(login);
  const state = payload.state
    ? decodeVkLoginState(payload.state)
    : {
        v: 1,
        login: normalizedPhone || login,
        deviceId: vkLoginRandom(21, 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_'),
        cookies: {},
      };
  if (payload.state) {
    const sameLogin = normalizedPhone
      ? vkLoginNormalizePhone(state.login) === normalizedPhone
      : state.login === login;
    if (!sameLogin) {
      throw vkLoginError('Логин изменился — начни вход заново');
    }
  }
  state.login = normalizedPhone || login;
  vkLoginMergeCookies(state, reqCookies);
  if (!state.authToken || !state.appId || !state.anonymousToken) await vkLoginAuthPage(state);
  if (normalizedPhone) return json(await vkLoginValidatePhoneStart(state, payload));
  return json(await vkLoginValidate(state, payload));
}

async function handleVkLoginOtp(payload, reqCookies) {
  const state = decodeVkLoginState(payload.state);
  vkLoginMergeCookies(state, reqCookies);
  if (state.mode === 'phone') return await handleVkLoginPhoneOtp(state, payload);
  const code = String(payload.code || '').replace(/\s+/g, '');
  if (!code || code.length > 20) throw vkLoginError('Введи код подтверждения из VK');
  if (!state.otpMethod) throw vkLoginError('Код подтверждения сейчас не запрашивался');
  const jar = vkCookieJar(state);
  // pk.checkOtp sends sid, device_id, code, verification_method,
  // anonymous_token, service_group and auth_hash in the body.
  const params = {
    sid: state.sid,
    device_id: state.deviceId,
    code,
    verification_method: state.otpMethod,
    anonymous_token: state.anonymousToken,
    service_group: state.serviceGroup || '',
  };
  vkCaptchaRetryParams(params, payload);
  const data = await vkLoginApi(state, jar, 'ecosystem.checkOtp', params);
  if (!data) throw vkLoginError('VK не ответил на проверку кода');
  if (data.error) {
    const captcha = vkCaptchaChallenge(data.error, 'otp', state, jar);
    if (captcha) {
      state.remixstlid = captcha.remixstlid || state.remixstlid || '';
      captcha.state = encodeVkLoginState(state);
      return json({ challenge: captcha });
    }
    const diag = vkLoginErrorDiag('ecosystem.checkOtp', data.error);
    const codeNum = diag.error_code;
    const errMsg = diag.error_msg;
    if (VK_LOGIN_OTP_WRONG.has(codeNum) || /code|код/i.test(errMsg)) {
      throw vkLoginError('Неверный код подтверждения — проверь и попробуй снова');
    }
    if (codeNum === 5 || codeNum === VK_LOGIN_ANON_EXPIRED) {
      throw vkLoginError('Сессия входа истекла — начни вход заново');
    }
    const detail = [errMsg, diag.error_text && diag.error_text !== errMsg ? diag.error_text : '']
      .filter(Boolean)
      .join(' — ');
    throw vkLoginError(
      detail
        ? `VK: ${detail}${codeNum ? ` (код ${diag.error_subcode ? `${codeNum}/${diag.error_subcode}` : codeNum})` : ''}`
        : 'VK: ошибка проверки кода'
    );
  }
  const resp = data.response && typeof data.response === 'object' ? data.response : {};
  if (resp.sid) state.sid = String(resp.sid);
  if (resp.auth_hash) state.authHash = String(resp.auth_hash);
  const nextStep = typeof resp.next_step === 'string' ? resp.next_step : '';
  state.nextStep = nextStep;
  state.canSkipPassword =
    !!resp.can_skip_password || nextStep === 'show_without_password' || nextStep === 'auth';
  state.otpMethod = '';
  if (nextStep === 'registration') {
    throw vkLoginError('VK не нашёл профиль у этого логина — войди по cookies в разделе «Для продвинутых»');
  }
  return json(vkLoginPasswordChallenge(state));
}

// Re-sends the code or switches verification method from the OTP screen
// («Отправить ещё раз» / «Другой способ» in the VK web client).
async function handleVkLoginOtpSend(payload, reqCookies) {
  const state = decodeVkLoginState(payload.state);
  vkLoginMergeCookies(state, reqCookies);
  if (state.mode === 'phone') return await handleVkLoginPhoneOtpSend(state, payload);
  if (!state.login || !state.sid || !state.authToken || !state.uuid) {
    throw vkLoginError('Сессия входа устарела — начни вход заново');
  }
  const jar = vkCookieJar(state);
  const requested = String(payload.method || state.otpMethod || '')
    .trim()
    .toLowerCase()
    .slice(0, 40);
  if (!requested) throw vkLoginError('Не выбран способ подтверждения');
  if (requested === 'password') return json(vkLoginPasswordChallenge(state));
  if (!VK_LOGIN_SEND_METHODS[requested]) {
    throw vkLoginError(`Способ «${requested}» здесь недоступен — выбери SMS, email, звонок или пароль`);
  }
  const methods = vkLoginStateMethods(state);
  return json(await vkLoginDeliverOtp(state, jar, methods, requested, payload, 'otp'));
}

// Mirrors the param set the VK ID web client builds for connect_authorize
// (module 58964 oP + AuthComponent.authorize): login fields, oauth_* flow
// flags and mode=redirect's `to` (base64 of settings.redirect.uri).
function vkLoginAuthorizeParams(state, password) {
  const params = {
    username: state.login,
    password,
    auth_token: state.authToken,
    sid: state.sid,
    uuid: state.uuid,
    device_id: state.deviceId,
    app_id: state.appId,
    v: VK_LOGIN_VERSION,
    service_group: state.serviceGroup || '',
    agreement_hash: state.agreementHash || '',
    oauth_version: state.oauth2Enabled ? '2' : '',
    oauth_force_hash: state.oauthForceHash ? '1' : '0',
    is_registration: '0',
    oauth_response_type: state.oauthResponseType || 'silent_token',
    vkid_oauth_hash: state.vkidOAuthHash || '',
    is_oauth_migrated_flow: state.oauthMigrated ? '1' : '0',
    oauth_state: state.redirectState || '',
    save_user: '1',
    version: '1',
  };
  if (state.agreementShown) params.additional_sign_up_agreement_showed = 'true';
  const redirectUri = state.redirectUri || VK_LOGIN_REDIRECT;
  if (redirectUri) params.to = vkLoginBtoa(redirectUri);
  return params;
}

async function vkLoginConnectAuthorize(state, jar, password, payload) {
  const params = vkLoginAuthorizeParams(state, password);
  vkCaptchaRetryParams(params, payload);
  return await vkLoginFetch(`${VK_LOGIN_ACTION}connect_authorize`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
      origin: 'https://id.vk.ru',
      referer: 'https://id.vk.ru/',
    },
    body: new URLSearchParams(params).toString(),
    jar,
  });
}

// connect_authorize can answer {type:'okay'} with response_type other than
// auth_token: need_validate / need_2fa / need_verify continue the login with
// an OTP step (the app already speaks that challenge), while registration /
// inactive / linked-provider replies cannot be completed here.
async function vkLoginPasswordFollowUp(state, jar, responseType, result) {
  if (responseType === 'need_fields') {
    throw vkLoginError('VK просит заполнить данные профиля — заверши вход в браузере VK и войди по cookies ниже');
  }
  if (
    responseType === 'need_validate' ||
    responseType === 'need_2fa' ||
    responseType === 'need_verify' ||
    responseType === 'login_with_user_need_phone_validate' ||
    responseType === 'need_phone_validate'
  ) {
    const form = result.form_info && typeof result.form_info === 'object' ? result.form_info : {};
    if (form.form === 'compromised_form') {
      if (form.sid) state.sid = String(form.sid);
      throw vkLoginError('VK считает пароль скомпрометированным — смени пароль в VK или войди по cookies ниже');
    }
    const vi = result.validate_info && typeof result.validate_info === 'object' ? result.validate_info : {};
    if (vi.sid) state.sid = String(vi.sid);
    else if (result.sid) state.sid = String(result.sid);
    if (!state.sid) throw vkLoginError('VK просит подтвердить вход, но не выдал sid — начни вход заново');
    const nextStep = vi.next_step && typeof vi.next_step === 'object' ? vi.next_step : {};
    let preferred = String(nextStep.verification_method || vi.validation_type || '')
      .trim()
      .toLowerCase();
    if (preferred === 'call_reset' || preferred === 'callreset_preview') preferred = 'callreset';
    if (preferred === 'password') return vkLoginPasswordChallenge(state);
    const methods = await vkLoginMethods(state, jar);
    if (preferred && !methods.some((m) => m.name === preferred)) {
      methods.unshift({ name: preferred, canFallback: false, timeout: 0 });
    }
    state.otpMethods = vkLoginStateMethods({ otpMethods: methods });
    const sendable = (name) => !!(name && VK_LOGIN_SEND_METHODS[name]);
    let chosen = sendable(preferred) ? preferred : '';
    if (!chosen) {
      const candidate =
        methods.find((m) => m.canFallback && sendable(m.name)) || methods.find((m) => sendable(m.name));
      if (candidate) chosen = candidate.name;
    }
    if (chosen) return await vkLoginDeliverOtp(state, jar, methods, chosen, {}, 'password');
    if (state.otpMethods.length) {
      return vkLoginOtpChallenge(state, preferred || state.otpMethods[0].name, methods);
    }
    throw vkLoginError('VK просит подтвердить вход, но не предложил способ — попробуй ещё раз или войди по cookies ниже');
  }
  if (responseType === 'inactive') throw vkLoginError('Аккаунт VK неактивен — восстанови доступ через VK');
  if (responseType === 'email_already_used') {
    throw vkLoginError('Email уже привязан к другому аккаунту VK — войди по cookies ниже');
  }
  if (responseType === 'restore_redirect') {
    throw vkLoginError('VK просит восстановить доступ — восстанови вход в браузере VK или войди по cookies ниже');
  }
  if (/has_link$|_connect_error$/.test(responseType)) {
    throw vkLoginError('VK просит связать аккаунты — заверши вход в браузере VK или войди по cookies ниже');
  }
  throw vkLoginError(
    `VK вернул неожиданный шаг входа (${responseType || 'без типа'}) — попробуй ещё раз или войди по cookies ниже`
  );
}

async function handleVkLoginPassword(payload, reqCookies) {
  const state = decodeVkLoginState(payload.state);
  vkLoginMergeCookies(state, reqCookies);
  if (!state.login || !state.sid || !state.authToken || !state.uuid) {
    throw vkLoginError('Сессия входа устарела — начни вход заново');
  }
  const password = String(payload.password || '');
  if (!password && !state.canSkipPassword) throw vkLoginError('Введи пароль VK');
  if (password.length > 512) throw vkLoginError('Слишком длинный пароль');
  const jar = vkCookieJar(state);
  // A captcha retry for the OTP send triggered by need_validate/need_2fa must
  // repeat the send, not the password POST that led to it.
  if (state.otpPending && state.otpMethod) {
    const out = await vkLoginDeliverOtp(state, jar, vkLoginStateMethods(state), state.otpMethod, payload, 'password');
    state.cookies = Object.fromEntries(jar);
    return json(out);
  }
  const cookiesFromJar = () => ({
    p: jar.get('p') || '',
    remixsid: jar.get('remixsid') || jar.get('remixsid6') || '',
    remixnsid: jar.get('remixnsid') || '',
  });
  const captchaFrom = (raw) => {
    const rawRemix = raw.remixstlid;
    const captcha = {
      type: 'captcha',
      stage: 'password',
      redirectUri: String(raw.redirect_uri || ''),
      remixstlid: String(
        (typeof rawRemix === 'string' && rawRemix) ||
          jar.get('remixstlid') ||
          (rawRemix != null && rawRemix !== '' ? rawRemix : '') ||
          ''
      ),
      captchaSid: String(raw.captcha_sid || ''),
      captchaTs: raw.captcha_ts !== undefined && raw.captcha_ts !== null ? String(raw.captcha_ts) : '',
      captchaAttempt:
        raw.captcha_attempt !== undefined && raw.captcha_attempt !== null ? String(raw.captcha_attempt) : '',
    };
    if (!captcha.redirectUri) captcha.unsupported = true;
    captcha.state = encodeVkLoginState(state);
    return captcha;
  };
  const rejectFrom = (raw) => {
    const err = raw.error && typeof raw.error === 'object' ? raw.error : raw;
    const code = String(err.error_code || '');
    const info = String(err.error_info || err.error_msg || err.error_description || '').trim();
    if (code === 'incorrect_password' || /password|парол/i.test(info)) {
      throw vkLoginError('Неверный логин или пароль VK');
    }
    throw vkLoginError(info || `VK отклонил вход (${code || 'без кода'})`);
  };
  let result = {};
  for (let attempt = 0; attempt < 2; attempt++) {
    const out = await vkLoginConnectAuthorize(state, jar, password, payload);
    state.cookies = Object.fromEntries(jar);
    const data = vkLoginParseJson(out.text);
    if (!data) {
      const cookies = cookiesFromJar();
      // A redirect chain that ends on HTML after setting the session cookies
      // (p + remixsid) is a completed login, not a broken reply.
      if (cookies.p && cookies.remixsid) {
        return json({ ok: true, cookies, userId: String(result.user_id || '') });
      }
      throw vkLoginError(`VK вернул неожиданный ответ (HTTP ${out.status})`);
    }
    if (data.type === 'captcha') return json({ challenge: captchaFrom(data) });
    if (data.type !== 'okay') rejectFrom(data);
    result = data.data && typeof data.data === 'object' ? data.data : {};
    if (result.is_user_banned) throw vkLoginError('Аккаунт VK заблокирован');
    const responseType = String(result.response_type || 'auth_token');
    if (responseType === 'auth_token') break;
    if (responseType === 'sign_in_agreement_required' && attempt === 0) {
      // The web client confirms the service-user agreement screen once, then
      // repeats connect_authorize with agreement_hash and the shown flag.
      state.sid = String(result.sid || state.sid);
      state.agreementHash = String(result.agreement_hash || '');
      state.agreementShown = true;
      continue;
    }
    const followUp = await vkLoginPasswordFollowUp(state, jar, responseType, result);
    state.cookies = Object.fromEntries(jar);
    return json(followUp);
  }
  const responseType = String(result.response_type || 'auth_token');
  const cookies = cookiesFromJar();
  if (!cookies.p || !cookies.remixsid) {
    const names = [...new Set([...jar.keys()])].sort().join(', ') || 'нет';
    throw vkLoginError(
      `VK принял пароль, но не выдал cookies сессии (ответ: ${responseType}; cookies: ${names}) — попробуй ещё раз или войди по cookies ниже`
    );
  }
  return json({
    ok: true,
    cookies,
    userId: result.user_id ? String(result.user_id) : '',
  });
}

function vkRelaySetCookies(outHeaders, upstreamHeaders) {
  let list = [];
  if (typeof upstreamHeaders.getSetCookie === 'function') list = upstreamHeaders.getSetCookie();
  else {
    const single = upstreamHeaders.get('set-cookie');
    if (single) list = [single];
  }
  for (const raw of list) {
    // Domain=.vk.ru is rejected for a Pages/Workers host; host-only cookies
    // keep the VK captcha session bound to this proxy and /method/* receives
    // them back through the browser Cookie header.
    const cookie = String(raw || '').replace(/;\s*domain=[^;]*/gi, '');
    if (cookie) outHeaders.append('set-cookie', cookie);
  }
}

async function handleVkCaptchaPage(request, url) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return fail('GET required', 405);
  const res = await fetchWithTimeout(
    `${VK_CAPTCHA_PAGE}${url.search}`,
    {
      headers: {
        'user-agent': request.headers.get('user-agent') || VK_WEB_UA,
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'accept-language': request.headers.get('accept-language') || 'ru-RU,ru;q=0.9,en;q=0.7',
      },
    },
    20000
  );
  const html = await res.text();
  if (!res.ok) {
    return new Response(html.slice(0, 4000), {
      status: res.status,
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
    });
  }
  // Only API calls are same-origin-rewritten; static assets on id.vk.ru stay
  // cross-origin script/link/img loads, which browsers permit without CORS.
  const patched = html.replace(/("apiDomain"\s*:\s*")[^"]*(")/g, `$1${url.host}$2`);
  const headers = new Headers({
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
  });
  vkRelaySetCookies(headers, res.headers);
  return new Response(patched, { status: 200, headers });
}

async function handleVkCaptchaApi(request, url) {
  if (request.method !== 'POST') return fail('POST required', 405);
  if (!/^\/method\/[A-Za-z0-9_.]{1,80}$/.test(url.pathname)) return fail('bad method', 400);
  const raw = await readBodyText(request);
  if (raw.length > VK_CAPTCHA_BODY_MAX) return fail('captcha request too large', 413);
  const headers = {
    'content-type': request.headers.get('content-type') || 'application/x-www-form-urlencoded',
    'user-agent': request.headers.get('user-agent') || VK_WEB_UA,
    'accept-language': request.headers.get('accept-language') || 'ru-RU,ru;q=0.9,en;q=0.7',
    accept: 'application/json',
    origin: 'https://id.vk.ru',
    referer: 'https://id.vk.ru/',
  };
  const cookie = request.headers.get('cookie');
  if (cookie) headers.cookie = cookie;
  const res = await fetchWithTimeout(
    `${VK_CAPTCHA_API}${url.pathname}${url.search}`,
    { method: 'POST', headers, body: raw },
    20000
  );
  const text = await res.text();
  const outHeaders = new Headers({
    'content-type': res.headers.get('content-type') || 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  vkRelaySetCookies(outHeaders, res.headers);
  return new Response(text, { status: res.status, headers: outHeaders });
}

async function handleVkLogin(request, url) {
  // Credentialed CORS for /vklogin/*: the app sends cookies collected on this
  // proxy host during the captcha session (credentials:'include'), so the
  // Worker can merge the live VK cookies into the login jar.
  const origin = request.headers.get('origin') || '';
  const cors = origin
    ? {
        'access-control-allow-origin': origin,
        'access-control-allow-credentials': 'true',
        'access-control-allow-methods': 'POST, OPTIONS',
        'access-control-allow-headers': 'content-type',
        vary: 'Origin',
      }
    : {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'POST, OPTIONS',
        'access-control-allow-headers': 'content-type',
      };
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  let res;
  if (request.method !== 'POST') {
    res = fail('POST required', 405);
  } else {
    let payload = null;
    try {
      payload = JSON.parse((await readBodyText(request)) || '{}');
    } catch {
      res = fail('bad json body', 400);
    }
    if (!res && (!payload || typeof payload !== 'object')) res = fail('bad json body', 400);
    if (!res) {
      const reqCookies = vkLoginRequestCookies(request);
      try {
        if (url.pathname === '/vklogin/start') res = await handleVkLoginStart(payload, reqCookies);
        else if (url.pathname === '/vklogin/otp') res = await handleVkLoginOtp(payload, reqCookies);
        else if (url.pathname === '/vklogin/otp/send') res = await handleVkLoginOtpSend(payload, reqCookies);
        else if (url.pathname === '/vklogin/password') res = await handleVkLoginPassword(payload, reqCookies);
        else res = fail('not found', 404);
      } catch (e) {
        const message = e && e.message ? e.message : String(e);
        res = fail(message, e && e.status ? e.status : 400);
      }
    }
  }
  const headers = new Headers(res.headers);
  for (const key of [
    'access-control-allow-origin',
    'access-control-allow-credentials',
    'access-control-allow-methods',
    'access-control-allow-headers',
    'access-control-expose-headers',
    'access-control-max-age',
  ]) {
    headers.delete(key);
  }
  for (const [key, value] of Object.entries(cors)) headers.set(key, value);
  return new Response(res.body, { status: res.status, headers });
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
    ? ['kate', 'web', 'legacy']
    : legacyFirst
      ? ['legacy', 'web', 'kate']
      : ['web', 'kate', 'legacy'];
  let firstResult = null;

  for (const profile of order) {
    const headers = { accept: 'application/json' };
    let target;
    let body;
    if (profile === 'kate') {
      const params = new URLSearchParams(search.slice(1));
      if (rawBody && (contentType.toLowerCase().includes('application/x-www-form-urlencoded') || !contentType)) {
        for (const [k, v] of new URLSearchParams(rawBody)) params.append(k, v);
      }
      params.set('v', VK_KATE_VERSION);
      params.delete('client_id');
      target = `${VK_KATE_API}${method}`;
      headers['user-agent'] = VK_KATE_UA;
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
async function ytGetVisitor() {
  if (ytSessionCache.visitorData && Date.now() - ytSessionCache.at < 20 * 60 * 1000) {
    return ytSessionCache;
  }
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
    const html = res.ok ? await res.text() : '';
    if (!res.ok && res.body && res.body.cancel) res.body.cancel().catch(() => {});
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
    }
  } catch {
    // Resolve without the visitor session; profile retries still apply.
  }
  return ytSessionCache;
}

function ytClient(profile, session = null) {
  const client = { clientName: profile.name, clientVersion: profile.version, ...profile.extra };
  if (session && session.visitorData) client.visitorData = session.visitorData;
  return client;
}

async function ytPost(url, body, headers, timeoutMs = 12000) {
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
  const collection = ytCollectSearch(await res.json(), lim);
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
  if (ytAudioCache.size > 128) ytAudioCache.delete(ytAudioCache.keys().next().value);
  return entry;
}

// InnerTube player calls from Cloudflare egress can be bot-checked across every
// client profile at once. The public watch page still exposes
// ytInitialPlayerResponse with direct googlevideo audio formats, so it is the
// last resolver fallback before giving up.
async function ytResolveAudioHtml(videoId, excluded = new Set(), session = null) {
  const visitor = session || (await ytGetVisitor());
  const htmlHeaders = {
    'user-agent': YT_CHROME_UA,
    'accept-language': 'ru-RU,ru;q=0.9,en;q=0.8',
  };
  if (visitor && visitor.cookie) htmlHeaders.cookie = visitor.cookie;
  const res = await fetchWithTimeout(
    `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&bpctr=9999999999&has_verified=1`,
    { headers: htmlHeaders },
    3500
  );
  if (!res.ok) {
    if (res.body && res.body.cancel) res.body.cancel().catch(() => {});
    throw new Error(`HTML HTTP ${res.status}`);
  }
  const data = ytExtractJsonAfter(await res.text(), 'ytInitialPlayerResponse =');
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

async function ytInvidiousProbe(candidate, { retry = true } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt < (retry ? 2 : 1); attempt++) {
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
        buf = new Uint8Array(await res.arrayBuffer());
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

async function ytInvidiousFromHost(host, videoId, excluded) {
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
        const probe = await ytInvidiousProbe(latestCandidate, { retry: false });
        const finalUrl = probe.finalUrl || latestCandidate.url;
        if (!excluded.has(finalUrl)) return makeEntry(latestCandidate, probe);
        errors.push('URL исключён');
      } catch (e) {
        errors.push(ytErrorText(e));
        if (Date.now() - startedAt > YT_INVIDIOUS_HOST_BUDGET_MS) fail('');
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
        const data = await res.json();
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
    data = await res.json();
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
    if (Date.now() - startedAt > YT_INVIDIOUS_HOST_BUDGET_MS) break;
    try {
      const probe = await ytInvidiousProbe(candidate);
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

async function ytResolveInvidious(videoId, { excluded = new Set(), skipped = new Set(), ctx = null } = {}) {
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
  let entry;
  try {
    entry = await ytRaceWithTimeout(
      hosts.map((host) => ytInvidiousFromHost(host, videoId, excluded)),
      YT_INVIDIOUS_TOTAL_TIMEOUT_MS
    );
  } catch (agg) {
    const errors = (agg && Array.isArray(agg.errors) ? agg.errors : [agg])
      .map(ytErrorText)
      .slice(0, 6);
    throw new Error(`Invidious: ${errors.join('; ')}`);
  }
  ytAudioCache.set(videoId, entry);
  if (ytAudioCache.size > 128) ytAudioCache.delete(ytAudioCache.keys().next().value);
  ytStoreEdgeEntryBackground(videoId, entry, ctx);
  return entry;
}

const ytResolveInflight = new Map();
const ytNegativeCache = new Map();

async function ytPlayerProfile(videoId, profile, session, excluded) {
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
    10000
  );
  if (!res.ok) {
    if (res.body && res.body.cancel) res.body.cancel().catch(() => {});
    throw new Error(`${profile.name}: HTTP ${res.status}`);
  }
  const data = await res.json();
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
        if (ytAudioCache.size > 128) ytAudioCache.delete(ytAudioCache.keys().next().value);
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
    const invidiousTask = (async () => {
      if (skipped.has('INVIDIOUS')) throw new Error('YouTube: Invidious пропущен');
      return ytResolveInvidious(videoId, { excluded, skipped, ctx });
    })();
    const innerTubeTask = (async () => {
      const session = await ytGetVisitor();
      const tasks = [];
      for (const profile of YT_PROFILES) {
        if (skipped.has(profile.name)) continue;
        tasks.push(ytPlayerProfile(videoId, profile, session, excluded));
      }
      if (!skipped.has('HTML')) tasks.push(ytResolveAudioHtml(videoId, excluded, session));
      if (!tasks.length) throw new Error('YouTube: все профили пропущены');
      return Promise.any(tasks);
    })();
    try {
      const entry = await ytRaceWithTimeout([innerTubeTask, invidiousTask], YT_RESOLVE_TOTAL_TIMEOUT_MS);
      ytNegativeCache.delete(videoId);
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

  const excluded = new Set();
  const skipProfiles = new Set();
  let entry = null;

  async function openChunk(rangeStart, rangeEnd, { allowSwitchProfile = true, tries = 0 } = {}) {
    const maxTries = tries || YT_PROFILES.length + 1;
    for (let attempt = 0; attempt < maxTries; attempt++) {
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
        res = await fetchWithTimeout(entry.url, { method: 'GET', headers }, 20000);
      } catch (e) {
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
    entry = await ytResolveAudio(id, { excludeUrls: excluded, skipProfiles, ctx });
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

  let first;
  try {
    const firstEndRequested =
      desiredEnd != null
        ? Math.min(desiredStart + YT_STREAM_CHUNK - 1, desiredEnd)
        : desiredStart + YT_STREAM_CHUNK - 1;
    first = await openChunk(desiredStart, firstEndRequested, { allowSwitchProfile: true });
  } catch (e) {
    return fail(`YouTube stream: ${e && e.message ? e.message : e}`, 502);
  }
  if (!first) return fail('YouTube stream: все форматы отклонили запрос', 502);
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

  let firstBuf;
  try {
    firstBuf = new Uint8Array(await first.arrayBuffer());
  } catch (e) {
    return fail(`YouTube stream: ${e && e.message ? e.message : e}`, 502);
  }
  const cr = ytParseContentRange(first.headers.get('content-range'));
  if (first.status === 200) {
    if (!total || firstBuf.length > total) total = firstBuf.length;
  } else if (cr && cr.total) {
    total = cr.total;
  }
  if (!total) total = desiredEnd != null ? desiredEnd + 1 : desiredStart + firstBuf.length;
  if (desiredEnd == null) desiredEnd = total - 1;
  desiredEnd = Math.min(desiredEnd, total - 1);
  if (desiredStart >= total || desiredEnd < desiredStart) return ytRange416(total);

  if (first.status === 200) {
    // Upstream ignored Range and returned the whole file: keep only the slice.
    const from = desiredStart;
    const to = Math.min(desiredEnd + 1, firstBuf.length);
    firstBuf = firstBuf.slice(from, to);
  }
  const maxFirst = desiredEnd - desiredStart + 1;
  if (firstBuf.length > maxFirst) firstBuf = firstBuf.slice(0, maxFirst);
  if (!firstBuf.length) return fail('YouTube stream: пустой ответ', 502);

  const status = 206;
  const headers = {
    'content-type': contentType,
    'accept-ranges': 'bytes',
    'content-length': String(maxFirst),
    'content-range': `bytes ${desiredStart}-${desiredEnd}/${total}`,
    'cache-control': 'no-store',
    ...CORS_HEADERS,
  };

  let sentFirst = false;
  let nextOffset = desiredStart;
  let cancelled = false;
  const body = new ReadableStream({
    async pull(controller) {
      try {
        if (cancelled) return;
        if (sentFirst && nextOffset > desiredEnd) {
          controller.close();
          return;
        }
        let bytes;
        if (!sentFirst) {
          sentFirst = true;
          bytes = firstBuf;
        } else {
          const end = Math.min(nextOffset + YT_STREAM_CHUNK - 1, desiredEnd);
          const res = await openChunk(nextOffset, end, { allowSwitchProfile: false, tries: 4 });
          if (!res) {
            controller.error(new Error('YouTube stream: все форматы отклонили запрос'));
            return;
          }
          if (res.status !== 200 && res.status !== 206) {
            if (res.body && res.body.cancel) res.body.cancel().catch(() => {});
            controller.error(new Error(`YouTube stream HTTP ${res.status}`));
            return;
          }
          bytes = new Uint8Array(await res.arrayBuffer());
          if (res.status === 200) {
            if (nextOffset > 0) bytes = bytes.slice(nextOffset);
          }
          const remaining = desiredEnd - nextOffset + 1;
          if (bytes.length > remaining) bytes = bytes.slice(0, remaining);
        }
        if (cancelled) return;
        if (!bytes || !bytes.length) {
          controller.error(new Error('YouTube stream: пустой фрагмент'));
          return;
        }
        controller.enqueue(bytes);
        nextOffset += bytes.length;
        if (nextOffset > desiredEnd) controller.close();
      } catch (e) {
        controller.error(e);
      }
    },
    cancel() {
      cancelled = true;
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

async function ytFetchFirstBytes(id, end, ctx = null) {
  const excluded = new Set();
  const skipped = new Set();
  let lastErr = null;
  const skipEntry = (entry) => {
    excluded.add(entry.url);
    if (entry.profile === 'INVIDIOUS' && entry.host) skipped.add('INVIDIOUS:' + entry.host);
    else if (entry.profile) skipped.add(entry.profile);
    ytAudioCache.delete(id);
  };
  for (let attempt = 0; attempt < 4; attempt++) {
    const entry = await ytResolveAudio(id, { excludeUrls: excluded, skipProfiles: skipped, ctx });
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
        bytes = new Uint8Array(await res.arrayBuffer());
      } catch (e) {
        lastErr = e;
        skipEntry(entry);
        continue;
      }
      if (bytes.length > end + 1) bytes = bytes.slice(0, end + 1);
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
  const streamUri = `${origin}/yt/stream?id=${encodeURIComponent(id)}`;
  const initUri = `${origin}/yt/hls-init?id=${encodeURIComponent(id)}&n=${initEnd}`;
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    `#EXT-X-TARGETDURATION:${Math.max(1, Math.ceil(maxDuration - 0.001))}`,
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-PLAYLIST-TYPE:VOD',
    '#EXT-X-INDEPENDENT-SEGMENTS',
    `#EXT-X-MAP:URI="${initUri}"`,
  ];
  for (const ref of refs) {
    lines.push(`#EXTINF:${ref.duration.toFixed(6)},`);
    lines.push(`#EXT-X-BYTERANGE:${ref.size}@${ref.offset}`);
    lines.push(streamUri);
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
  let opened;
  try {
    opened = await ytFetchFirstBytes(id, requested - 1, ctx);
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

export async function handle(request, env = {}, ctx = null) {
  const url = new URL(request.url);
  // /vklogin/* answers its own preflight with credentialed CORS; the generic
  // wildcard headers below would break cookies for the captcha session.
  if (request.method === 'OPTIONS' && !url.pathname.startsWith('/vklogin/')) {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  try {
    if (url.pathname === '/health')
      return json(
        {
          ok: true,
          ts: Date.now(),
          colo: (request.cf && request.cf.colo) || '',
          v: 3,
        },
        200,
        { 'cache-control': 'no-store' }
      );
    const origin = (
      ctx && typeof ctx.baseUrl === 'string' && ctx.baseUrl ? ctx.baseUrl : url.origin
    ).replace(/\/+$/, '');
    if (url.pathname === '/sc/search') return await handleScSearch(url, env);
    if (url.pathname === '/sc/related') return await handleScRelated(url, env);
    if (url.pathname === '/sc/stream') return await handleScStream(url, env, origin);
    if (url.pathname === '/sc/hls' || url.pathname === '/sc/hls.m3u8')
      return await handleScHls(request, url, env, origin);
    if (url.pathname === '/sc/audio') return await handleScAudio(request, url, env);
    if (url.pathname === '/sc/seg') return await handleScSeg(request, url);
    if (url.pathname === '/ym/device' && request.method === 'POST') return await handleYmDevice();
    if (url.pathname === '/ym/token' && request.method === 'POST') return await handleYmToken(request);
    if (url.pathname.startsWith('/ym/api/')) return await handleYmApi(request, url);
    if (url.pathname === '/yt/search') return await handleYtSearch(url);
    if (url.pathname === '/yt/resolve') return await handleYtResolve(url, ctx);
    if (url.pathname === '/yt/hls' || url.pathname === '/yt/hls.m3u8') return await handleYtHls(request, url, ctx);
    if (url.pathname === '/yt/hls-init') return await handleYtHlsInit(request, url, ctx);
    if (url.pathname === '/yt/stream') return await handleYtStream(request, url, ctx);
    if (url.pathname === '/vklogin/captcha') return await handleVkCaptchaPage(request, url);
    if (url.pathname.startsWith('/method/')) return await handleVkCaptchaApi(request, url);
    if (url.pathname.startsWith('/vklogin/')) return await handleVkLogin(request, url);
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
  rewriteScPlaylist,
  base64UrlEncode,
  base64UrlDecode,
  ytInvidiousCandidates,
  ytInvidiousExpiresAt,
  ytLoadEdgeEntry,
  ytStoreEdgeEntry,
  ytAudioCache,
  ytFindInitAndSidx,
  ytParseSidx,
};
