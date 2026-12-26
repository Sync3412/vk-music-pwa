// Account + cloud library service for VK Music Uncensored.
// Runs inside the shared Worker handler (worker/core.js) and the local Node
// dev server. Self-contained: only Web-standard APIs (Request/Response, crypto.subtle)
// and the env.ACCOUNTS KV namespace (get/put/delete).
//
// Keys:
//   user:<uid>           account record (login, PBKDF2-SHA256 salt/hash, pwv)
//   sess:<sha256(token)> session record, TTL 180 days
//   lib:<uid>            cloud library snapshot { rev, updatedAt, data }
//
// Passwords are never stored or logged. VK/Yandex tokens and the device-local
// proxy setting are excluded from the synced library by sanitizeLibrary().

const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, HEAD, OPTIONS',
  'access-control-allow-headers': 'content-type, x-ym-token, authorization, range, if-none-match, if-modified-since',
  'access-control-expose-headers': 'content-range, content-length, accept-ranges, content-type',
  'access-control-max-age': '86400',
};

export const PBKDF2_ITERATIONS = 100000;
export const SESSION_TTL_S = 180 * 24 * 60 * 60;
export const MAX_SYNC_BODY_BYTES = 8 * 1024 * 1024;
export const MAX_SMALL_BODY_BYTES = 16 * 1024;

// Only these config fields travel between devices. Device-local settings
// (proxy URL) and auth secrets (VK cookies/tokens, Yandex tokens) never leave
// the browser's localStorage.
export const SYNC_CONFIG_KEYS = [
  'volume',
  'repeat',
  'shuffle',
  'waveMode',
  'waveLang',
  'waveGenres',
  'waveMoods',
  'waveEras',
  'waveHideExplicit',
  'waveHideRemixes',
  'waveMaxDuration',
  'waveSources',
];

export const LIMITS = {
  catalog: 6000,
  playlists: 300,
  playlistTrackIds: 5000,
  favorites: 3000,
  onlineFavorites: 800,
  sourceMap: 6000,
  sourcePrefs: 6000,
  waveStats: 6000,
  wavePool: 800,
  waveDisliked: 3000,
  history: 80,
  idLength: 512,
};

const LOGIN_RE = /^[\p{L}\p{N}][\p{L}\p{N}_.@+-]{2,31}$/u;
const STAT_FIELDS = ['plays', 'completions', 'skips', 'dislikes', 'lastPlayedAt'];
const HEX = '0123456789abcdef';

// Owner accounts get full diagnostic logs in the client; other accounts see
// only error lines. Keep in sync with the deployed /account/login response.
export const ADMIN_LOGINS = ['89996441786'];
const ADMIN_LOGIN_KEYS = new Set(ADMIN_LOGINS.map((l) => normalizeLoginKey(l)));
export function isAdminLogin(login) {
  return ADMIN_LOGIN_KEYS.has(normalizeLoginKey(login));
}

function isObj(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

// JSON.parse keeps an own "__proto__" key; copying it into a plain object
// mutates the prototype instead of adding data. Drop prototype keys everywhere
// a client-supplied id becomes an object key.
function isSafeKey(key) {
  return key !== '__proto__' && key !== 'prototype' && key !== 'constructor';
}

// UTF-8 byte length without allocating an encoded copy; string.length counts
// UTF-16 units, so Cyrillic JSON is up to 3x larger on the wire than it looks.
function utf8ByteLength(text) {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}

function str(v, max = 512) {
  if (v === undefined || v === null) return '';
  const s = String(v);
  return s.length > max ? s.slice(0, max) : s;
}

function finiteNumber(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function cloneJson(v) {
  try {
    return JSON.parse(JSON.stringify(v));
  } catch {
    return null;
  }
}

function parseJson(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const data = JSON.parse(raw);
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

function toHex(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += HEX[(bytes[i] >> 4) & 15] + HEX[bytes[i] & 15];
  }
  return out;
}

function fromHex(hex) {
  const clean = String(hex || '');
  const out = new Uint8Array(Math.floor(clean.length / 2));
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16) | 0;
  }
  return out;
}

function randomHex(bytes = 32) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return toHex(buf);
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(text)));
  return toHex(buf);
}

async function pbkdf2Hex(password, saltHex, iterations = PBKDF2_ITERATIONS) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(String(password)),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: fromHex(saltHex), iterations: Number(iterations) || PBKDF2_ITERATIONS, hash: 'SHA-256' },
    key,
    256
  );
  return toHex(bits);
}

function timingSafeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function normalizeLoginKey(login) {
  return String(login ?? '').trim().normalize('NFKC').toLowerCase();
}

export function validateLogin(login) {
  const raw = String(login ?? '').trim().normalize('NFKC');
  if (!raw) return 'Введи логин';
  if (raw.length < 3 || raw.length > 32 || !LOGIN_RE.test(raw)) {
    return 'Логин: 3–32 символа — буквы, цифры, точка, дефис, подчёркивание, @ или +';
  }
  return '';
}

export function validatePassword(password) {
  const s = String(password ?? '');
  if (s.length < 6) return 'Пароль должен быть не короче 6 символов';
  if (s.length > 128) return 'Пароль слишком длинный (максимум 128)';
  if (!s.trim()) return 'Пароль не может быть из пробелов';
  return '';
}

/* ------------------------------------------------------------------ */
/*  Library sanitize + merge                                           */
/* ------------------------------------------------------------------ */

function sanitizeIdList(raw, cap) {
  const out = [];
  const seen = new Set();
  if (!Array.isArray(raw)) return out;
  for (const v of raw) {
    if (out.length >= cap) break;
    if (typeof v !== 'string') continue;
    const id = str(v, LIMITS.idLength);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function sanitizeTrack(raw) {
  if (!isObj(raw)) return null;
  const cloned = cloneJson(raw);
  return isObj(cloned) ? cloned : null;
}

function sanitizeTrackMap(raw, cap) {
  const out = {};
  if (!isObj(raw)) return out;
  let count = 0;
  for (const [id, val] of Object.entries(raw)) {
    if (count >= cap) break;
    if (!isSafeKey(id)) continue;
    const track = sanitizeTrack(val);
    if (!track) continue;
    const key = str(id, LIMITS.idLength);
    if (!key || !isSafeKey(key)) continue;
    if (!track.id) track.id = key;
    out[key] = track;
    count++;
  }
  return out;
}

function sanitizeTrackList(raw, cap) {
  const out = [];
  const seen = new Set();
  if (!Array.isArray(raw)) return out;
  for (const item of raw) {
    if (out.length >= cap) break;
    const track = sanitizeTrack(item);
    if (!track || !track.id) continue;
    const id = str(track.id, LIMITS.idLength);
    if (!id || seen.has(id)) continue;
    track.id = id;
    seen.add(id);
    out.push(track);
  }
  return out;
}

function sanitizePlaylists(raw) {
  const out = [];
  const seen = new Set();
  if (!Array.isArray(raw)) return out;
  for (const item of raw) {
    if (out.length >= LIMITS.playlists) break;
    if (!isObj(item)) continue;
    const id = str(item.id, 256);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      title: str(item.title, 300),
      source: str(item.source, 64),
      sourceId: str(item.sourceId, 256),
      cover: str(item.cover, 2048),
      trackIds: sanitizeIdList(item.trackIds, LIMITS.playlistTrackIds),
    });
  }
  return out;
}

function sanitizeSourceMap(raw) {
  const out = {};
  if (!isObj(raw)) return out;
  let count = 0;
  for (const [id, val] of Object.entries(raw)) {
    if (count >= LIMITS.sourceMap) break;
    if (!isSafeKey(id) || !isObj(val)) continue;
    const provider = str(val.provider, 32);
    if (!provider) continue;
    const key = str(id, LIMITS.idLength);
    if (!key || !isSafeKey(key)) continue;
    out[key] = {
      provider,
      providerId: str(val.providerId, 256),
      score: finiteNumber(val.score, 0),
      matchTitle: str(val.matchTitle, 300),
      matchArtist: str(val.matchArtist, 300),
      at: finiteNumber(val.at, 0),
    };
    count++;
  }
  return out;
}

function sanitizeSourcePrefs(raw) {
  const out = {};
  if (!isObj(raw)) return out;
  let count = 0;
  for (const [id, val] of Object.entries(raw)) {
    if (count >= LIMITS.sourcePrefs) break;
    if (!isSafeKey(id) || (val !== 'soundcloud' && val !== 'youtube')) continue;
    const key = str(id, LIMITS.idLength);
    if (!key || !isSafeKey(key)) continue;
    out[key] = val;
    count++;
  }
  return out;
}

function sanitizeWaveStats(raw) {
  const out = {};
  if (!isObj(raw)) return out;
  let count = 0;
  for (const [id, val] of Object.entries(raw)) {
    if (count >= LIMITS.waveStats) break;
    if (!isSafeKey(id) || !isObj(val)) continue;
    const rec = {};
    for (const field of STAT_FIELDS) {
      const n = Number(val[field]);
      if (Number.isFinite(n) && n > 0) rec[field] = n;
    }
    if (!Object.keys(rec).length) continue;
    const key = str(id, LIMITS.idLength);
    if (!key || !isSafeKey(key)) continue;
    out[key] = rec;
    count++;
  }
  return out;
}

function sanitizeWavePool(raw) {
  const out = {};
  if (!isObj(raw)) return out;
  let count = 0;
  for (const [id, val] of Object.entries(raw)) {
    if (count >= LIMITS.wavePool) break;
    if (!isSafeKey(id) || !isObj(val)) continue;
    const key = str(id, LIMITS.idLength);
    if (!key || !isSafeKey(key)) continue;
    out[key] = {
      source: str(val.source, 64) || 'wave',
      addedAt: finiteNumber(val.addedAt, 0),
    };
    count++;
  }
  return out;
}

function sanitizeHistory(raw) {
  const out = [];
  if (!Array.isArray(raw)) return out;
  for (const item of raw) {
    if (out.length >= LIMITS.history) break;
    if (!isObj(item)) continue;
    const id = str(item.id, LIMITS.idLength);
    if (!id) continue;
    const track = sanitizeTrack(item.track);
    if (!track) continue;
    if (!track.id) track.id = id;
    out.push({ id, playedAt: finiteNumber(item.playedAt, 0), track });
  }
  return out;
}

function sanitizeConfig(raw) {
  const out = {};
  if (!isObj(raw)) return out;
  if (raw.volume !== undefined) {
    const v = Number(raw.volume);
    if (Number.isFinite(v)) out.volume = Math.min(1, Math.max(0, v));
  }
  if (raw.repeat !== undefined) {
    const r = String(raw.repeat);
    if (r === 'off' || r === 'all' || r === 'one') out.repeat = r;
  }
  if (raw.shuffle !== undefined) out.shuffle = !!raw.shuffle;
  if (raw.waveMode !== undefined) {
    const m = String(raw.waveMode);
    if (m === 'familiar' || m === 'balanced' || m === 'fresh') out.waveMode = m;
  }
  if (raw.waveLang !== undefined) {
    const l = str(raw.waveLang, 32);
    if (l) out.waveLang = l;
  }
  for (const key of ['waveGenres', 'waveMoods', 'waveEras', 'waveSources']) {
    if (raw[key] !== undefined) out[key] = sanitizeIdList(raw[key], 64);
  }
  for (const key of ['waveHideExplicit', 'waveHideRemixes', 'waveMaxDuration']) {
    if (raw[key] !== undefined) out[key] = !!raw[key];
  }
  return out;
}

export function sanitizeLibrary(raw) {
  const o = isObj(raw) ? raw : {};
  return {
    v: 1,
    catalog: sanitizeTrackMap(o.catalog, LIMITS.catalog),
    playlists: sanitizePlaylists(o.playlists),
    favorites: sanitizeIdList(o.favorites, LIMITS.favorites),
    onlineFavorites: sanitizeTrackList(o.onlineFavorites, LIMITS.onlineFavorites),
    sourceMap: sanitizeSourceMap(o.sourceMap),
    sourcePrefs: sanitizeSourcePrefs(o.sourcePrefs),
    waveStats: sanitizeWaveStats(o.waveStats),
    wavePool: sanitizeWavePool(o.wavePool),
    waveDisliked: sanitizeIdList(o.waveDisliked, LIMITS.waveDisliked),
    history: sanitizeHistory(o.history),
    config: sanitizeConfig(o.config),
  };
}

function uniqList(list, cap) {
  const out = [];
  const seen = new Set();
  for (const item of list || []) {
    if (out.length >= cap) break;
    if (seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function mergeTrackLists(clientList, serverList, cap) {
  const out = [];
  const index = new Map();
  for (const track of clientList || []) {
    if (index.has(track.id)) continue;
    index.set(track.id, out.length);
    out.push(track);
  }
  for (const track of serverList || []) {
    if (index.has(track.id)) {
      const i = index.get(track.id);
      out[i] = { ...track, ...out[i] };
    } else if (out.length < cap) {
      index.set(track.id, out.length);
      out.push(track);
    }
  }
  return out.slice(0, cap);
}

function mergePlaylists(clientList, serverList) {
  const out = [];
  const index = new Map();
  for (const pl of clientList || []) {
    if (index.has(pl.id)) continue;
    index.set(pl.id, out.length);
    out.push(pl);
  }
  for (const sp of serverList || []) {
    if (index.has(sp.id)) {
      const i = index.get(sp.id);
      const cp = out[i];
      out[i] = {
        ...sp,
        ...cp,
        title: cp.title || sp.title,
        source: cp.source || sp.source,
        sourceId: cp.sourceId || sp.sourceId,
        cover: cp.cover || sp.cover,
        trackIds: uniqList([...(cp.trackIds || []), ...(sp.trackIds || [])], LIMITS.playlistTrackIds),
      };
    } else if (out.length < LIMITS.playlists) {
      index.set(sp.id, out.length);
      out.push(sp);
    }
  }
  return out.slice(0, LIMITS.playlists);
}

function mergeSourceMap(clientMap, serverMap) {
  const out = {};
  const ids = new Set([...Object.keys(clientMap || {}), ...Object.keys(serverMap || {})]);
  for (const id of ids) {
    const c = clientMap && clientMap[id];
    const s = serverMap && serverMap[id];
    if (!s) out[id] = c;
    else if (!c) out[id] = s;
    else out[id] = finiteNumber(c.at, 0) >= finiteNumber(s.at, 0) ? c : s;
  }
  return out;
}

function mergeWaveStats(serverStats, clientStats) {
  const out = {};
  const ids = new Set([...Object.keys(serverStats || {}), ...Object.keys(clientStats || {})]);
  for (const id of ids) {
    const s = (serverStats && serverStats[id]) || {};
    const c = (clientStats && clientStats[id]) || {};
    const rec = {};
    for (const field of STAT_FIELDS) {
      const value = Math.max(finiteNumber(s[field], 0), finiteNumber(c[field], 0));
      if (value > 0) rec[field] = value;
    }
    if (Object.keys(rec).length) out[id] = rec;
  }
  return out;
}

function mergeWavePool(serverPool, clientPool) {
  const out = {};
  const ids = new Set([...Object.keys(serverPool || {}), ...Object.keys(clientPool || {})]);
  for (const id of ids) {
    const s = serverPool && serverPool[id];
    const c = clientPool && clientPool[id];
    if (!s) out[id] = c;
    else if (!c) out[id] = s;
    else out[id] = finiteNumber(c.addedAt, 0) >= finiteNumber(s.addedAt, 0) ? c : s;
  }
  return out;
}

function mergeHistory(clientHistory, serverHistory) {
  const byId = new Map();
  for (const list of [clientHistory || [], serverHistory || []]) {
    for (const entry of list) {
      if (!entry || !entry.id) continue;
      const prev = byId.get(entry.id);
      if (!prev || finiteNumber(entry.playedAt, 0) > finiteNumber(prev.playedAt, 0)) {
        byId.set(entry.id, entry);
      }
    }
  }
  return [...byId.values()]
    .sort((a, b) => finiteNumber(b.playedAt, 0) - finiteNumber(a.playedAt, 0))
    .slice(0, LIMITS.history);
}

/**
 * Deterministic union of two library snapshots. Used when a device syncs with
 * a stale revision (or on first login): saved music, playlists, history and
 * stats from both sides survive. When baseRev matches the stored revision the
 * route replaces the snapshot instead, so deletions propagate normally.
 */
export function mergeLibrary(serverData, clientData) {
  const s = sanitizeLibrary(serverData);
  const c = sanitizeLibrary(clientData);
  const catalog = { ...s.catalog };
  for (const [id, track] of Object.entries(c.catalog)) {
    catalog[id] = catalog[id] ? { ...catalog[id], ...track } : track;
  }
  const merged = {
    v: 1,
    catalog,
    playlists: mergePlaylists(c.playlists, s.playlists),
    favorites: uniqList([...c.favorites, ...s.favorites], LIMITS.favorites),
    onlineFavorites: mergeTrackLists(c.onlineFavorites, s.onlineFavorites, LIMITS.onlineFavorites),
    sourceMap: mergeSourceMap(c.sourceMap, s.sourceMap),
    sourcePrefs: { ...s.sourcePrefs, ...c.sourcePrefs },
    waveStats: mergeWaveStats(s.waveStats, c.waveStats),
    wavePool: mergeWavePool(s.wavePool, c.wavePool),
    waveDisliked: uniqList([...c.waveDisliked, ...s.waveDisliked], LIMITS.waveDisliked),
    history: mergeHistory(c.history, s.history),
    config: { ...s.config, ...c.config },
  };
  return sanitizeLibrary(merged);
}

/* ------------------------------------------------------------------ */
/*  HTTP plumbing                                                      */
/* ------------------------------------------------------------------ */

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...CORS_HEADERS,
    },
  });
}

function fail(message, status = 400) {
  return json({ error: String(message || 'Ошибка аккаунтов').slice(0, 300) }, status);
}

function httpError(message, status) {
  const err = new Error(message);
  err.status = status;
  return err;
}

// Per-isolate sliding-window throttle for credential endpoints. Credential
// checking is PBKDF2-heavy and KV writes are capped per day, so a client that
// hammers register/login gets a 429 with retry-after instead of burning CPU.
const authAttempts = new Map();
const AUTH_RATE_LIMIT = 20;
const AUTH_RATE_WINDOW_MS = 60000;

function rateLimit(request, scope) {
  let ip = '';
  try {
    ip = String(request.headers.get('cf-connecting-ip') || '').trim();
  } catch {
    ip = '';
  }
  const now = Date.now();
  const key = `${scope}:${ip || 'unknown'}`;
  let entry = authAttempts.get(key);
  if (!entry || entry.resetAt <= now) {
    entry = { count: 0, resetAt: now + AUTH_RATE_WINDOW_MS };
    authAttempts.set(key, entry);
  }
  entry.count++;
  if (authAttempts.size > 2000) {
    for (const [k, v] of authAttempts) {
      if (v.resetAt <= now) authAttempts.delete(k);
    }
    while (authAttempts.size > 2000) authAttempts.delete(authAttempts.keys().next().value);
  }
  if (entry.count > AUTH_RATE_LIMIT) {
    const retry = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
    return new Response(
      JSON.stringify({ error: 'Слишком много попыток — попробуй позже', retryAfter: retry }),
      {
        status: 429,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'retry-after': String(retry),
          ...CORS_HEADERS,
        },
      }
    );
  }
  return null;
}

async function readJsonBody(request, maxBytes = MAX_SMALL_BODY_BYTES) {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) throw httpError('Слишком большой запрос', 413);
  let text = '';
  const body = request.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let total = 0;
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        const value = chunk.value;
        if (!value || !value.byteLength) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          reader.cancel().catch(() => {});
          throw httpError('Слишком большой запрос', 413);
        }
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // stream already cancelled/released
      }
    }
  } else {
    text = await request.text();
    if (utf8ByteLength(text) > maxBytes) throw httpError('Слишком большой запрос', 413);
  }
  if (!text) return {};
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw httpError('Некорректный JSON', 400);
  }
  if (!isObj(data)) throw httpError('Ожидался JSON-объект', 400);
  return data;
}

function getKv(env) {
  const kv = env && env.ACCOUNTS;
  if (!kv || typeof kv.get !== 'function' || typeof kv.put !== 'function') return null;
  return kv;
}

function sanitizeDevice(raw) {
  const d = isObj(raw) ? raw : {};
  return {
    platform: str(d.platform, 32),
    label: str(d.label, 160),
    browser: str(d.browser, 32),
    standalone: !!d.standalone,
    app: str(d.app, 24) || 'pwa',
  };
}

function publicUser(user) {
  return {
    uid: user.uid,
    login: user.login,
    createdAt: Number(user.createdAt) || 0,
    admin: isAdminLogin(user.login),
  };
}

/* ------------------------------------------------------------------ */
/*  Auth primitives                                                    */
/* ------------------------------------------------------------------ */

async function createSession(kv, user, device) {
  const token = randomHex(32);
  const tokenHash = await sha256Hex(token);
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_S * 1000;
  const record = {
    uid: user.uid,
    pwv: Number(user.pwv) || 1,
    createdAt: now,
    expiresAt,
    device: sanitizeDevice(device),
  };
  await kv.put('sess:' + tokenHash, JSON.stringify(record), { expirationTtl: SESSION_TTL_S });
  return { token, expiresAt };
}

async function authenticate(request, kv) {
  const header = String(request.headers.get('authorization') || '').trim();
  const match = /^Bearer\s+([A-Za-z0-9_-]{20,200})$/i.exec(header);
  if (!match) return { error: 'Требуется вход в аккаунт', status: 401 };
  const token = match[1];
  const tokenHash = await sha256Hex(token);
  const sessKey = 'sess:' + tokenHash;
  const sess = parseJson(await kv.get(sessKey));
  if (!sess || !sess.uid) return { error: 'Сессия недействительна — войди заново', status: 401 };
  if (sess.expiresAt && Number(sess.expiresAt) < Date.now()) {
    await kv.delete(sessKey);
    return { error: 'Сессия истекла — войди заново', status: 401 };
  }
  const user = parseJson(await kv.get('user:' + sess.uid));
  if (!user) return { error: 'Аккаунт не найден', status: 401 };
  if ((Number(sess.pwv) || 1) !== (Number(user.pwv) || 1)) {
    return { error: 'Сессия устарела — войди заново', status: 401 };
  }
  return { user, sess, sessKey };
}

async function readLibraryDoc(kv, uid) {
  const raw = parseJson(await kv.get('lib:' + uid));
  if (!raw) return { rev: 0, updatedAt: 0, data: sanitizeLibrary({}) };
  return {
    rev: Number(raw.rev) || 0,
    updatedAt: Number(raw.updatedAt) || 0,
    data: isObj(raw.data) ? raw.data : sanitizeLibrary({}),
  };
}

async function findUserByLogin(kv, loginRaw) {
  const key = normalizeLoginKey(loginRaw);
  const uid = await sha256Hex('vkmu-account:v1:' + key);
  return { uid, user: parseJson(await kv.get('user:' + uid)) };
}

/* ------------------------------------------------------------------ */
/*  Routes                                                             */
/* ------------------------------------------------------------------ */

async function registerRoute(request, kv) {
  const limited = rateLimit(request, 'register');
  if (limited) return limited;
  const body = await readJsonBody(request);
  const loginRaw = String(body.login ?? '').trim().normalize('NFKC');
  const loginErr = validateLogin(loginRaw);
  if (loginErr) return fail(loginErr, 400);
  const passErr = validatePassword(body.password);
  if (passErr) return fail(passErr, 400);

  const { uid, user: existing } = await findUserByLogin(kv, loginRaw);
  if (existing) return fail('Логин уже занят — выбери другой или войди', 409);

  const salt = randomHex(16);
  const hash = await pbkdf2Hex(String(body.password), salt);
  const now = Date.now();
  const user = {
    uid,
    login: loginRaw,
    loginKey: normalizeLoginKey(loginRaw),
    salt,
    hash,
    iterations: PBKDF2_ITERATIONS,
    pwv: 1,
    createdAt: now,
    updatedAt: now,
  };
  await kv.put('user:' + uid, JSON.stringify(user));
  const session = await createSession(kv, user, body.device);
  const doc = await readLibraryDoc(kv, uid);
  return json({ ok: true, token: session.token, expiresAt: session.expiresAt, user: publicUser(user), library: doc });
}

async function loginRoute(request, kv) {
  const limited = rateLimit(request, 'login');
  if (limited) return limited;
  const body = await readJsonBody(request);
  const loginRaw = String(body.login ?? '').trim().normalize('NFKC');
  const password = String(body.password ?? '');
  if (!loginRaw || !password) return fail('Введи логин и пароль', 400);

  const { user } = await findUserByLogin(kv, loginRaw);
  if (!user || !user.salt || !user.hash) {
    // Equalize timing with a throwaway derivation so login probing is expensive.
    await pbkdf2Hex(password, '00000000000000000000000000000000');
    return fail('Неверный логин или пароль', 401);
  }
  const iterations = Number(user.iterations) || PBKDF2_ITERATIONS;
  const hash = await pbkdf2Hex(password, user.salt, iterations);
  if (!timingSafeEqualHex(hash, user.hash)) return fail('Неверный логин или пароль', 401);

  const session = await createSession(kv, user, body.device);
  return json({ ok: true, token: session.token, expiresAt: session.expiresAt, user: publicUser(user) });
}

async function logoutRoute(request, kv) {
  const auth = await authenticate(request, kv);
  if (auth.error) return fail(auth.error, auth.status || 401);
  await kv.delete(auth.sessKey);
  return json({ ok: true });
}

async function meRoute(request, kv) {
  const auth = await authenticate(request, kv);
  if (auth.error) return fail(auth.error, auth.status || 401);
  return json({ ok: true, user: publicUser(auth.user) });
}

async function libraryRoute(request, kv) {
  const auth = await authenticate(request, kv);
  if (auth.error) return fail(auth.error, auth.status || 401);
  const doc = await readLibraryDoc(kv, auth.user.uid);
  return json({ ok: true, rev: doc.rev, updatedAt: doc.updatedAt, data: doc.data });
}

async function syncRoute(request, kv) {
  const auth = await authenticate(request, kv);
  if (auth.error) return fail(auth.error, auth.status || 401);
  const body = await readJsonBody(request, MAX_SYNC_BODY_BYTES);
  if (!isObj(body.data)) return fail('Пустые данные синхронизации', 400);
  const clientData = sanitizeLibrary(body.data);
  const doc = await readLibraryDoc(kv, auth.user.uid);
  const rawBase = body.baseRev;
  const baseRev = rawBase === null || rawBase === undefined ? null : Number(rawBase);

  let nextData;
  if (doc.rev > 0 && baseRev !== null && Number.isFinite(baseRev) && baseRev === doc.rev) {
    // Same revision as the last sync on this device: replace, so deletions
    // (favorite removed, playlist deleted, track dropped) propagate.
    nextData = clientData;
  } else if (doc.rev === 0) {
    nextData = clientData;
  } else {
    // Stale/unknown revision from another device: merge instead of overwrite.
    nextData = mergeLibrary(doc.data, clientData);
  }

  const prevSerialized = JSON.stringify(doc.data);
  const nextSerialized = JSON.stringify(nextData);
  if (nextSerialized === prevSerialized) {
    return json({ ok: true, rev: doc.rev, updatedAt: doc.updatedAt, data: doc.data, unchanged: true });
  }
  const nextDoc = {
    rev: (doc.rev || 0) + 1,
    updatedAt: Date.now(),
    data: nextData,
  };
  // Reuse the already-serialized data instead of stringifying the whole
  // library a second time; KV rejects values above 25 MiB by bytes, not chars.
  const meta = JSON.stringify({ rev: nextDoc.rev, updatedAt: nextDoc.updatedAt });
  const serialized = `${meta.slice(0, -1)},"data":${nextSerialized}}`;
  if (utf8ByteLength(serialized) > 24 * 1024 * 1024) {
    return fail('Библиотека слишком большая для облака (более 24 МБ). Удали лишние треки.', 413);
  }
  await kv.put('lib:' + auth.user.uid, serialized);
  return json({ ok: true, rev: nextDoc.rev, updatedAt: nextDoc.updatedAt, data: nextDoc.data });
}

async function passwordRoute(request, kv) {
  const auth = await authenticate(request, kv);
  if (auth.error) return fail(auth.error, auth.status || 401);
  const body = await readJsonBody(request);
  const current = String(body.current ?? '');
  const next = String(body.next ?? '');
  if (!current) return fail('Введи текущий пароль', 400);
  const passErr = validatePassword(next);
  if (passErr) return fail(passErr, 400);
  if (current === next) return fail('Новый пароль совпадает с текущим', 400);

  const iterations = Number(auth.user.iterations) || PBKDF2_ITERATIONS;
  const currentHash = await pbkdf2Hex(current, auth.user.salt, iterations);
  if (!timingSafeEqualHex(currentHash, auth.user.hash)) return fail('Текущий пароль неверный', 401);

  const salt = randomHex(16);
  const hash = await pbkdf2Hex(next, salt);
  const user = {
    ...auth.user,
    salt,
    hash,
    pwv: (Number(auth.user.pwv) || 1) + 1,
    updatedAt: Date.now(),
  };
  await kv.put('user:' + user.uid, JSON.stringify(user));

  // Keep the current session alive under the new password version; all other
  // sessions become stale automatically through the pwv check.
  const sess = { ...auth.sess, pwv: user.pwv };
  const ttl = Math.max(60, Math.ceil(((Number(sess.expiresAt) || 0) - Date.now()) / 1000));
  await kv.put(auth.sessKey, JSON.stringify(sess), { expirationTtl: ttl });
  return json({ ok: true, pwv: user.pwv });
}

async function deleteRoute(request, kv) {
  const auth = await authenticate(request, kv);
  if (auth.error) return fail(auth.error, auth.status || 401);
  const body = await readJsonBody(request);
  const password = String(body.password ?? '');
  if (!password) return fail('Введи пароль', 400);
  const iterations = Number(auth.user.iterations) || PBKDF2_ITERATIONS;
  const hash = await pbkdf2Hex(password, auth.user.salt, iterations);
  if (!timingSafeEqualHex(hash, auth.user.hash)) return fail('Пароль неверный', 401);

  await kv.delete('user:' + auth.user.uid);
  await kv.delete('lib:' + auth.user.uid);
  await kv.delete(auth.sessKey);
  return json({ ok: true });
}

export async function handleAccount(request, url, env = {}) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
  const kv = getKv(env);
  if (!kv) return fail('Хранилище аккаунтов не настроено', 503);
  const path = String(url && url.pathname ? url.pathname : '').replace(/\/+$/, '');
  try {
    if (path === '/account/register' && request.method === 'POST') return await registerRoute(request, kv);
    if (path === '/account/login' && request.method === 'POST') return await loginRoute(request, kv);
    if (path === '/account/logout' && request.method === 'POST') return await logoutRoute(request, kv);
    if (path === '/account/me' && request.method === 'GET') return await meRoute(request, kv);
    if (path === '/account/library' && request.method === 'GET') return await libraryRoute(request, kv);
    if (path === '/account/sync' && request.method === 'POST') return await syncRoute(request, kv);
    if (path === '/account/password' && request.method === 'POST') return await passwordRoute(request, kv);
    if (path === '/account/delete' && request.method === 'POST') return await deleteRoute(request, kv);
    return fail('Неизвестный маршрут аккаунтов', 404);
  } catch (e) {
    const status = Number(e && e.status) || 500;
    if (status >= 500 && typeof console !== 'undefined') console.error('account error', e);
    return fail(status >= 500 ? 'Сервис аккаунтов временно недоступен' : (e && e.message) || 'Ошибка запроса', status);
  }
}
