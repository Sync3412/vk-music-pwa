// Account API (worker/accounts.js) + client helpers (js/account.js) + sync snapshot (js/store.js).
import assert from 'node:assert/strict';
import {
  handleAccount,
  sanitizeLibrary,
  mergeLibrary,
  validateLogin,
  validatePassword,
  normalizeLoginKey,
  isAdminLogin,
  ADMIN_LOGINS,
  LIMITS,
  SYNC_CONFIG_KEYS,
} from '../worker/accounts.js';
import { handle as coreHandle } from '../worker/core.js';
import * as Client from '../js/account.js';
import * as Store from '../js/store.js';

function makeKv() {
  const map = new Map();
  const stats = { reads: 0, writes: 0, deletes: 0 };
  return {
    map,
    stats,
    async get(key) {
      stats.reads++;
      const entry = map.get(key);
      return entry ? entry.value : null;
    },
    async put(key, value, opts = {}) {
      stats.writes++;
      map.set(key, { value: String(value), opts });
    },
    async delete(key) {
      stats.deletes++;
      map.delete(key);
    },
  };
}

async function call(env, method, path, { token, body } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const request = new Request(`https://accounts.test${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const res = await handleAccount(request, new URL(request.url), env);
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  return { status: res.status, data, headers: res.headers };
}

const track = (id, extra = {}) => ({
  id,
  title: `Track ${id}`,
  artist: 'Artist',
  source: 'vk',
  durationMs: 180000,
  cover: `https://example.test/${id}.jpg`,
  ...extra,
});

/* ------------------------------------------------------------------ */
/*  Validation helpers                                                 */
/* ------------------------------------------------------------------ */
assert.ok(validateLogin('ab'));
assert.ok(validateLogin('bad login'));
assert.ok(validateLogin(''));
assert.equal(validateLogin('killywilly'), '');
assert.equal(validateLogin('Иван_01'), '');
assert.equal(normalizeLoginKey('  KillyWilly '), 'killywilly');
assert.ok(validatePassword('12345'));
assert.ok(validatePassword('      '));
assert.ok(validatePassword('x'.repeat(129)));
assert.equal(validatePassword('secret123'), '');

// Sanitizer drops secrets/local config and dedupes lists.
{
  const cleaned = sanitizeLibrary({
    favorites: ['a', 'a', '', 42, 'b'],
    history: Array.from({ length: 90 }, (_, i) => ({ id: `h${i}`, playedAt: i, track: track(`h${i}`) })),
    config: {
      volume: 7,
      repeat: 'weird',
      shuffle: 1,
      waveMode: 'fresh',
      waveGenres: ['rap', 'rap', 5],
      waveHideExplicit: true,
      proxy: 'https://proxy.secret',
      vkToken: 'vk-secret',
      vkP: 'p-secret',
      yandexToken: 'ya-secret',
      spotifyCookie: 'sp_dc=sp-cookie-secret-0123456789',
      spotifyUid: 'sp-uid',
      spotifyName: 'sp-name',
    },
  });
  assert.deepEqual(cleaned.favorites, ['a', 'b']);
  assert.equal(cleaned.history.length, LIMITS.history);
  assert.equal(cleaned.config.volume, 1);
  assert.equal(cleaned.config.repeat, undefined);
  assert.equal(cleaned.config.shuffle, true);
  assert.equal(cleaned.config.waveMode, 'fresh');
  assert.deepEqual(cleaned.config.waveGenres, ['rap']);
  assert.equal(cleaned.config.proxy, undefined);
  assert.equal(cleaned.config.vkToken, undefined);
  assert.equal(cleaned.config.vkP, undefined);
  assert.equal(cleaned.config.yandexToken, undefined);
  for (const key of ['spotifyCookie', 'spotifyUid', 'spotifyName']) {
    assert.equal(cleaned.config[key], undefined, `sanitizer must drop config.${key}`);
  }
  const json = JSON.stringify(cleaned);
  for (const secret of [
    'proxy.secret',
    'vk-secret',
    'p-secret',
    'ya-secret',
    'sp-cookie-secret',
    'sp-uid',
    'sp-name',
  ]) {
    assert.ok(!json.includes(secret));
  }
}

// mergeLibrary unions saved music/history and keeps the newer stats/sourceMap.
{
  const server = {
    catalog: { a: track('a'), b: track('b') },
    favorites: ['a', 'b'],
    playlists: [{ id: 'vk1', title: 'Mix', source: 'vk', sourceId: '1', cover: '', trackIds: ['a'] }],
    history: [{ id: 'a', playedAt: 100, track: track('a') }],
    waveStats: { a: { plays: 3, lastPlayedAt: 100 } },
    wavePool: { a: { source: 'vk', addedAt: 100 } },
    sourceMap: { a: { provider: 'soundcloud', providerId: 'old', score: 0.5, at: 100 } },
    sourcePrefs: { a: 'soundcloud' },
    waveDisliked: ['x'],
    onlineFavorites: [{ id: 'online:soundcloud:1', source: 'soundcloud', sourceKey: '1', title: 'SC' }],
    config: { volume: 0.7, waveMode: 'fresh', repeat: 'all' },
  };
  const client = {
    catalog: { b: track('b', { title: 'Updated B' }), c: track('c') },
    favorites: ['c'],
    playlists: [{ id: 'vk1', title: '', source: 'vk', cover: 'cov', trackIds: ['c'] }, { id: 'p2', title: 'P2', source: 'local', cover: '', trackIds: ['b'] }],
    history: [{ id: 'c', playedAt: 200, track: track('c') }, { id: 'a', playedAt: 50, track: track('a') }],
    waveStats: { a: { plays: 5, lastPlayedAt: 50 }, c: { plays: 1 } },
    wavePool: { a: { source: 'vk', addedAt: 300 }, c: { source: 'yandex', addedAt: 50 } },
    sourceMap: { a: { provider: 'youtube', providerId: 'new', score: 0.8, at: 200 } },
    sourcePrefs: { b: 'youtube' },
    waveDisliked: ['y'],
    onlineFavorites: [],
    config: { waveMode: 'familiar' },
  };
  const merged = mergeLibrary(server, client);
  assert.ok(merged.catalog.a && merged.catalog.b && merged.catalog.c);
  assert.equal(merged.catalog.b.title, 'Updated B');
  assert.deepEqual(merged.favorites, ['c', 'a', 'b']);
  const vk1 = merged.playlists.find((p) => p.id === 'vk1');
  assert.deepEqual(vk1.trackIds, ['c', 'a']);
  assert.equal(vk1.title, 'Mix');
  assert.equal(vk1.cover, 'cov');
  assert.ok(merged.playlists.some((p) => p.id === 'p2'));
  assert.deepEqual(merged.history.map((h) => h.id), ['c', 'a']);
  assert.equal(merged.waveStats.a.plays, 5);
  assert.equal(merged.waveStats.a.lastPlayedAt, 100);
  assert.equal(merged.wavePool.a.addedAt, 300);
  assert.equal(merged.sourceMap.a.provider, 'youtube');
  assert.equal(merged.sourcePrefs.a, 'soundcloud');
  assert.equal(merged.sourcePrefs.b, 'youtube');
  assert.deepEqual(merged.waveDisliked, ['y', 'x']);
  assert.equal(merged.onlineFavorites.length, 1);
  assert.equal(merged.config.waveMode, 'familiar');
  assert.equal(merged.config.volume, 0.7);
  assert.equal(merged.config.repeat, 'all');
}

/* ------------------------------------------------------------------ */
/*  Account lifecycle over HTTP handler                                */
/* ------------------------------------------------------------------ */
const kv = makeKv();
const env = { ACCOUNTS: kv };

// Core router wires /account/* through the shared handler, including CORS.
{
  const preflight = await coreHandle(new Request('https://proxy.test/account/login', { method: 'OPTIONS' }), env, null);
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
  const noKv = await coreHandle(new Request('https://proxy.test/account/me'), {}, null);
  assert.equal(noKv.status, 503);
  const unauth = await coreHandle(new Request('https://proxy.test/account/me'), env, null);
  assert.equal(unauth.status, 401);
  assert.equal(unauth.headers.get('access-control-allow-origin'), '*');
  assert.equal(unauth.headers.get('cache-control'), 'no-store');
  const unknown = await call(env, 'GET', '/account/nope');
  assert.equal(unknown.status, 404);
}

// Register: validation, duplicate (case-insensitive), hashed password.
{
  const badLogin = await call(env, 'POST', '/account/register', { body: { login: 'x', password: 'secret123' } });
  assert.equal(badLogin.status, 400);
  const badPass = await call(env, 'POST', '/account/register', { body: { login: 'killywilly', password: '123' } });
  assert.equal(badPass.status, 400);
}

const reg = await call(env, 'POST', '/account/register', {
  body: {
    login: 'KillyWilly',
    password: 'secret123',
    device: { platform: 'windows', label: 'windows · desktop', browser: 'chrome', standalone: false },
  },
});
assert.equal(reg.status, 200);
assert.ok(reg.data.token && reg.data.token.length >= 40);
assert.equal(reg.data.user.login, 'KillyWilly');
assert.equal(reg.data.user.hash, undefined);
assert.equal(reg.data.user.salt, undefined);
assert.equal(reg.data.user.admin, false);
assert.equal(reg.data.library.rev, 0);
const tokenA = reg.data.token;
const uid = reg.data.user.uid;
assert.ok(kv.map.has(`user:${uid}`));
// Raw KV never contains the plaintext password.
assert.ok(![...kv.map.values()].some((e) => e.value.includes('secret123')));

{
  const dup = await call(env, 'POST', '/account/register', { body: { login: 'killywilly', password: 'otherpass' } });
  assert.equal(dup.status, 409);
  assert.match(dup.data.error, /занят/i);
}

// Login: wrong password / unknown login both 401; case-insensitive login works.
{
  const wrong = await call(env, 'POST', '/account/login', { body: { login: 'killywilly', password: 'wrongpass' } });
  assert.equal(wrong.status, 401);
  const unknown = await call(env, 'POST', '/account/login', { body: { login: 'no-such-user', password: 'secret123' } });
  assert.equal(unknown.status, 401);
  const ok = await call(env, 'POST', '/account/login', {
    body: { login: 'killywilly', password: 'secret123', device: { platform: 'ios', label: 'ios · phone' } },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.user.login, 'KillyWilly');
  assert.equal(ok.data.user.admin, false);
  assert.ok(ok.data.token);
}

const loginB = await call(env, 'POST', '/account/login', { body: { login: 'KILLYWILLY', password: 'secret123' } });
const tokenB = loginB.data.token;

{
  const me = await call(env, 'GET', '/account/me', { token: tokenA });
  assert.equal(me.status, 200);
  assert.equal(me.data.user.login, 'KillyWilly');
  assert.equal(me.data.user.admin, false);
  const noAuth = await call(env, 'GET', '/account/me');
  assert.equal(noAuth.status, 401);
  const badAuth = await call(env, 'GET', '/account/me', { token: 'deadbeef'.repeat(8) });
  assert.equal(badAuth.status, 401);
}

// Admin flag is granted only to the owner login in ADMIN_LOGINS; the
// ordinary account above stays non-admin on register/login/me.
{
  assert.deepEqual(ADMIN_LOGINS, ['89996441786']);
  assert.equal(isAdminLogin('89996441786'), true);
  assert.equal(isAdminLogin(' 89996441786 '), true);
  assert.equal(isAdminLogin('KillyWilly'), false);
  assert.equal(isAdminLogin(''), false);

  const adminReg = await call(env, 'POST', '/account/register', {
    body: { login: '89996441786', password: 'adminpass123' },
  });
  assert.equal(adminReg.status, 200);
  assert.equal(adminReg.data.user.login, '89996441786');
  assert.equal(adminReg.data.user.admin, true);
  assert.equal(adminReg.data.user.hash, undefined);
  assert.equal(adminReg.data.user.salt, undefined);

  const adminLogin = await call(env, 'POST', '/account/login', {
    body: { login: ' 89996441786 ', password: 'adminpass123' },
  });
  assert.equal(adminLogin.status, 200);
  assert.equal(adminLogin.data.user.admin, true);

  const adminMe = await call(env, 'GET', '/account/me', { token: adminLogin.data.token });
  assert.equal(adminMe.status, 200);
  assert.equal(adminMe.data.user.admin, true);

  const nonAdminMe = await call(env, 'GET', '/account/me', { token: tokenA });
  assert.equal(nonAdminMe.status, 200);
  assert.equal(nonAdminMe.data.user.admin, false);
}

// Logout revokes only that session.
{
  const out = await call(env, 'POST', '/account/logout', { token: tokenB, body: {} });
  assert.equal(out.status, 200);
  assert.equal((await call(env, 'GET', '/account/me', { token: tokenB })).status, 401);
  assert.equal((await call(env, 'GET', '/account/me', { token: tokenA })).status, 200);
}

// Empty library for a new account.
{
  const lib = await call(env, 'GET', '/account/library', { token: tokenA });
  assert.equal(lib.status, 200);
  assert.equal(lib.data.rev, 0);
  assert.deepEqual(lib.data.data.favorites, []);
}

// Sync device A: snapshot stored, secrets stripped.
const dataA = {
  v: 1,
  catalog: { t1: track('t1'), t2: track('t2') },
  playlists: [{ id: 'vk1', title: 'VK Mix', source: 'vk', sourceId: '1', cover: 'cov', trackIds: ['t1'], extra: 'dropped' }],
  favorites: ['t1'],
  onlineFavorites: [{ id: 'online:soundcloud:42', title: 'SC', source: 'soundcloud', sourceKey: '42' }],
  sourceMap: { t1: { provider: 'soundcloud', providerId: 'sc1', score: 0.9, matchTitle: 'a', matchArtist: 'b', at: 1000 } },
  sourcePrefs: { t1: 'soundcloud', t2: 'deezer' },
  waveStats: { t1: { plays: 3, completions: 1, lastPlayedAt: 1000 } },
  wavePool: { t2: { source: 'vk', addedAt: 1000 } },
  waveDisliked: ['bad1'],
  history: [{ id: 't1', playedAt: 1000, track: track('t1') }],
  config: {
    volume: 0.7,
    repeat: 'all',
    shuffle: true,
    waveMode: 'fresh',
    waveLang: 'ru',
    waveGenres: ['rap'],
    waveMoods: ['calm'],
    waveEras: ['2020s'],
    waveHideExplicit: true,
    waveHideRemixes: true,
    waveMaxDuration: false,
    waveSources: ['vk', 'yandex'],
    proxy: 'https://evil-proxy.test',
    vkToken: 'vk-secret',
    vkP: 'cookie-p-secret',
    vkRemixsid: 'remix-secret',
    vkRemixnsid: 'nsid-secret',
    yandexToken: 'ya-secret',
    yandexRefresh: 'ya-refresh-secret',
  },
  extra: 'drop-me',
};

let rev = 0;
{
  const sync = await call(env, 'POST', '/account/sync', {
    token: tokenA,
    body: { data: dataA, baseRev: 0, device: { platform: 'windows' } },
  });
  assert.equal(sync.status, 200);
  assert.equal(sync.data.rev, 1);
  rev = sync.data.rev;
  const lib = sync.data.data;
  assert.equal(lib.extra, undefined);
  assert.equal(lib.playlists[0].extra, undefined);
  assert.equal(lib.playlists[0].sourceId, '1');
  assert.deepEqual(lib.sourcePrefs, { t1: 'soundcloud' });
  assert.equal(lib.config.volume, 0.7);
  assert.equal(lib.config.waveMode, 'fresh');
  for (const key of ['proxy', 'vkToken', 'vkP', 'vkRemixsid', 'vkRemixnsid', 'yandexToken', 'yandexRefresh']) {
    assert.equal(lib.config[key], undefined, `${key} must never sync`);
  }
  const json = JSON.stringify(lib);
  for (const secret of ['evil-proxy', 'vk-secret', 'cookie-p-secret', 'remix-secret', 'nsid-secret', 'ya-secret', 'ya-refresh-secret']) {
    assert.ok(!json.includes(secret), `secret leaked: ${secret}`);
  }
}

// Identical snapshot with matching baseRev is a no-op (no KV write).
{
  const writesBefore = kv.stats.writes;
  const again = await call(env, 'POST', '/account/sync', { token: tokenA, body: { data: dataA, baseRev: rev } });
  assert.equal(again.status, 200);
  assert.equal(again.data.rev, rev);
  assert.equal(again.data.unchanged, true);
  assert.equal(kv.stats.writes, writesBefore);
}

// Same baseRev replaces the doc, so deletions propagate.
{
  const trimmed = {
    ...dataA,
    favorites: [],
    playlists: [],
    catalog: { t2: track('t2') },
    history: [],
  };
  const res = await call(env, 'POST', '/account/sync', { token: tokenA, body: { data: trimmed, baseRev: rev } });
  assert.equal(res.status, 200);
  assert.equal(res.data.rev, rev + 1);
  rev = res.data.rev;
  assert.deepEqual(res.data.data.favorites, []);
  assert.deepEqual(res.data.data.playlists, []);
  assert.ok(!res.data.data.catalog.t1);
  assert.ok(res.data.data.catalog.t2);
}

// Multi-device merge: stale baseRev unions with server data instead of wiping it.
{
  const restored = {
    ...dataA,
    favorites: ['t1', 't3'],
    catalog: { t1: track('t1'), t2: track('t2'), t3: track('t3') },
    playlists: [{ id: 'vk1', title: 'VK Mix', source: 'vk', sourceId: '1', cover: 'cov', trackIds: ['t1'] }],
    history: [{ id: 't1', playedAt: 1000, track: track('t1') }],
    waveStats: { t1: { plays: 3, lastPlayedAt: 1000 } },
    config: { ...dataA.config, volume: 0.7, waveMode: 'fresh' },
  };
  const resA = await call(env, 'POST', '/account/sync', { token: tokenA, body: { data: restored, baseRev: rev } });
  assert.equal(resA.status, 200);
  rev = resA.data.rev;

  const deviceB = {
    catalog: { t4: track('t4') },
    favorites: ['t4'],
    playlists: [
      { id: 'vk1', title: '', source: 'vk', cover: '', trackIds: ['t4'] },
      { id: 'local2', title: 'Local 2', source: 'local', cover: '', trackIds: ['t4'] },
    ],
    history: [{ id: 't4', playedAt: 2000, track: track('t4') }],
    waveStats: { t1: { plays: 5, lastPlayedAt: 1500 } },
    config: { waveMode: 'familiar' },
  };
  // Stale rev from another device (or null on first login) -> merge, not replace.
  const mergedRes = await call(env, 'POST', '/account/sync', { token: tokenA, body: { data: deviceB, baseRev: 0 } });
  assert.equal(mergedRes.status, 200);
  assert.equal(mergedRes.data.rev, rev + 1);
  rev = mergedRes.data.rev;
  const lib = mergedRes.data.data;
  assert.deepEqual(lib.favorites, ['t4', 't1', 't3']);
  for (const id of ['t1', 't2', 't3', 't4']) assert.ok(lib.catalog[id], `catalog keeps ${id}`);
  const vk1 = lib.playlists.find((p) => p.id === 'vk1');
  assert.deepEqual(vk1.trackIds, ['t4', 't1']);
  assert.equal(vk1.title, 'VK Mix');
  assert.ok(lib.playlists.some((p) => p.id === 'local2'));
  assert.deepEqual(lib.history.map((h) => h.id), ['t4', 't1']);
  assert.equal(lib.waveStats.t1.plays, 5);
  assert.equal(lib.waveStats.t1.lastPlayedAt, 1500);
  assert.equal(lib.config.waveMode, 'familiar');
  assert.equal(lib.config.volume, 0.7);

  // Null baseRev always merges as well.
  const nullMerge = await call(env, 'POST', '/account/sync', {
    token: tokenA,
    body: { data: { favorites: ['t5'], catalog: { t5: track('t5') } }, baseRev: null },
  });
  assert.equal(nullMerge.status, 200);
  rev = nullMerge.data.rev;
  assert.ok(nullMerge.data.data.favorites.includes('t5'));
  assert.ok(nullMerge.data.data.favorites.includes('t4'));
}

// Bad sync payloads fail closed.
{
  const noData = await call(env, 'POST', '/account/sync', { token: tokenA, body: { baseRev: rev } });
  assert.equal(noData.status, 400);
  const badJson = await handleAccount(
    new Request('https://accounts.test/account/sync', {
      method: 'POST',
      headers: { authorization: `Bearer ${tokenA}`, 'content-type': 'application/json' },
      body: '{not-json',
    }),
    new URL('https://accounts.test/account/sync'),
    env
  );
  assert.equal(badJson.status, 400);
}

// Password change keeps the current session, invalidates other sessions.
{
  const loginC = await call(env, 'POST', '/account/login', { body: { login: 'killywilly', password: 'secret123' } });
  assert.equal(loginC.status, 200);
  const tokenC = loginC.data.token;

  const wrong = await call(env, 'POST', '/account/password', {
    token: tokenC,
    body: { current: 'wrong-pass', next: 'newsecret456' },
  });
  assert.equal(wrong.status, 401);
  assert.equal((await call(env, 'GET', '/account/me', { token: tokenC })).status, 200, 'wrong attempt must not kill session');

  const same = await call(env, 'POST', '/account/password', {
    token: tokenC,
    body: { current: 'secret123', next: 'secret123' },
  });
  assert.equal(same.status, 400);

  const changed = await call(env, 'POST', '/account/password', {
    token: tokenA,
    body: { current: 'secret123', next: 'newsecret456' },
  });
  assert.equal(changed.status, 200);

  assert.equal((await call(env, 'GET', '/account/me', { token: tokenA })).status, 200, 'current session survives');
  assert.equal((await call(env, 'GET', '/account/me', { token: tokenC })).status, 401, 'other sessions expire');

  const oldPass = await call(env, 'POST', '/account/login', { body: { login: 'killywilly', password: 'secret123' } });
  assert.equal(oldPass.status, 401);
  const newPass = await call(env, 'POST', '/account/login', { body: { login: 'killywilly', password: 'newsecret456' } });
  assert.equal(newPass.status, 200);
}

// Account deletion removes user + library and revokes the session.
{
  const unauth = await call(env, 'POST', '/account/delete', { body: { password: 'newsecret456' } });
  assert.equal(unauth.status, 401);
  const wrong = await call(env, 'POST', '/account/delete', { token: tokenA, body: { password: 'nope' } });
  assert.equal(wrong.status, 401);
  const ok = await call(env, 'POST', '/account/delete', { token: tokenA, body: { password: 'newsecret456' } });
  assert.equal(ok.status, 200);
  assert.equal((await call(env, 'GET', '/account/me', { token: tokenA })).status, 401);
  assert.ok(!kv.map.has(`user:${uid}`));
  assert.ok(!kv.map.has(`lib:${uid}`));
  assert.equal((await call(env, 'POST', '/account/login', { body: { login: 'killywilly', password: 'newsecret456' } })).status, 401);
  const rereg = await call(env, 'POST', '/account/register', { body: { login: 'killywilly', password: 'freshpass789' } });
  assert.equal(rereg.status, 200);
  assert.equal(rereg.data.library.rev, 0);
  assert.deepEqual(rereg.data.library.data.favorites, []);
}

/* ------------------------------------------------------------------ */
/*  Client helpers (js/account.js)                                     */
/* ------------------------------------------------------------------ */
{
  assert.ok(Client.validateLogin('x'));
  assert.equal(Client.validateLogin('killywilly'), '');
  assert.ok(Client.validatePassword('12345'));
  assert.equal(Client.validatePassword('123456'), '');

  const pages = { protocol: 'https:', hostname: 'sync3412.github.io', host: 'sync3412.github.io', origin: 'https://sync3412.github.io' };
  const local = { protocol: 'http:', hostname: 'localhost', host: 'localhost:8080', origin: 'http://localhost:8080' };
  const lan = { protocol: 'http:', hostname: '192.168.1.42', host: '192.168.1.42:8080', origin: 'http://192.168.1.42:8080' };
  const file = { protocol: 'file:', hostname: '', host: '', origin: 'null' };
  assert.equal(Client.accountBaseUrl(pages), 'https://vkmu-accounts.vkmu-proxy-ru1.workers.dev');
  assert.equal(Client.accountBaseUrl(local), 'http://localhost:8080/api');
  assert.equal(Client.accountBaseUrl(lan), 'http://192.168.1.42:8080/api');
  assert.equal(Client.accountBaseUrl(file), 'https://vkmu-accounts.vkmu-proxy-ru1.workers.dev');
  assert.equal(Client.accountBaseUrl(pages, 'https://custom.example/'), 'https://custom.example');

  const mem = (() => {
    const m = new Map();
    return {
      getItem: (k) => (m.has(k) ? m.get(k) : null),
      setItem: (k, v) => m.set(k, String(v)),
      removeItem: (k) => m.delete(k),
    };
  })();
  const session = {
    token: 'tok-12345678901234567890',
    login: 'killywilly',
    uid: 'abc',
    expiresAt: Date.now() + 60000,
    rev: 7,
    dirty: true,
    lastSyncAt: 1234,
    admin: false,
  };
  assert.equal(Client.loadAccountSession(mem), null);
  assert.equal(Client.saveAccountSession(session, mem), true);
  const loaded = Client.loadAccountSession(mem);
  assert.deepEqual(loaded, session);
  assert.equal(Client.loadAccountSession(mem).dirty, true);
  assert.equal(loaded.admin, false);

  const adminSession = { ...session, admin: true };
  assert.equal(Client.saveAccountSession(adminSession, mem), true);
  assert.equal(Client.loadAccountSession(mem).admin, true);
  Client.saveAccountSession(session, mem);

  mem.setItem(Client.ACCOUNT_SESSION_KEY, JSON.stringify({ ...session, expiresAt: Date.now() - 1000 }));
  assert.equal(Client.loadAccountSession(mem), null, 'expired session ignored');

  Client.saveAccountSession(session, mem);
  Client.saveAccountSession(null, mem);
  assert.equal(mem.getItem(Client.ACCOUNT_SESSION_KEY), null);
}

// Client fetch wrapper carries bearer token and surfaces server errors.
{
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    if (String(url).endsWith('/account/login')) {
      return new Response(JSON.stringify({ error: 'Неверный логин или пароль' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ ok: true, rev: 3, data: sanitizeLibrary({}) }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  try {
    await assert.rejects(
      () => Client.loginAccount('https://acc.test/', { login: 'a', password: 'b' }),
      (e) => e.status === 401 && /Неверный логин/.test(e.message)
    );
    const pulled = await Client.pullAccountLibrary('https://acc.test/', 'tok-abc');
    assert.equal(pulled.rev, 3);
    assert.equal(calls[1].url, 'https://acc.test/account/library');
    assert.equal(calls[1].init.headers.authorization, 'Bearer tok-abc');
    const pushed = await Client.syncAccountLibrary('https://acc.test/', 'tok-abc', {
      data: { favorites: ['a'] },
      baseRev: null,
      device: { platform: 'windows' },
    });
    assert.equal(pushed.rev, 3);
    assert.equal(calls[2].init.method, 'POST');
    assert.deepEqual(JSON.parse(calls[2].init.body), {
      data: { favorites: ['a'] },
      baseRev: null,
      device: { platform: 'windows' },
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
}

/* ------------------------------------------------------------------ */
/*  Store sync snapshot (js/store.js)                                  */
/* ------------------------------------------------------------------ */
{
  const st = Store.defaultState();
  st.catalog = { t1: track('t1') };
  st.favorites = ['t1'];
  st.history = [{ id: 't1', playedAt: 1, track: track('t1') }];
  st.config.proxy = 'https://my-proxy.test';
  st.config.vkToken = 'vk-secret';
  st.config.vkP = 'p-secret';
  st.config.vkRemixsid = 'remix-secret';
  st.config.vkRemixnsid = 'nsid-secret';
  st.config.yandexToken = 'ya-secret';
  st.config.yandexRefresh = 'ya-refresh';
  st.config.spotifyCookie = 'sp_dc=sp-cookie-secret-0123456789';
  st.config.spotifyUid = 'sp-uid';
  st.config.spotifyName = 'sp-name';
  st.config.waveMode = 'fresh';
  st.config.volume = 0.5;
  st.config.waveGenres = ['rap'];

  const snap = Store.buildSyncData(st);
  assert.equal(snap.catalog.t1.id, 't1');
  assert.deepEqual(snap.favorites, ['t1']);
  assert.equal(snap.config.waveMode, 'fresh');
  assert.equal(snap.config.volume, 0.5);
  assert.deepEqual(snap.config.waveGenres, ['rap']);
  assert.deepEqual(Object.keys(snap.config).sort(), [...Store.SYNC_CONFIG_KEYS].sort());
  assert.deepEqual([...Store.SYNC_CONFIG_KEYS].sort(), [...SYNC_CONFIG_KEYS].sort());
  const snapJson = JSON.stringify(snap);
  for (const secret of [
    'my-proxy',
    'vk-secret',
    'p-secret',
    'remix-secret',
    'nsid-secret',
    'ya-secret',
    'ya-refresh',
    'sp-cookie-secret',
    'sp-uid',
    'sp-name',
  ]) {
    assert.ok(!snapJson.includes(secret), `snapshot must not contain ${secret}`);
  }

  const remote = {
    ...snap,
    catalog: { t2: track('t2') },
    favorites: ['t2'],
    history: [],
    config: { volume: 0.25, waveMode: 'balanced', waveGenres: ['rock'], repeat: 'one', shuffle: true },
  };
  Store.applySyncData(st, remote);
  assert.equal(st.catalog.t2.id, 't2');
  assert.ok(!st.catalog.t1, 'remote catalog replaces local');
  assert.deepEqual(st.favorites, ['t2']);
  assert.equal(st.config.volume, 0.25);
  assert.equal(st.config.waveMode, 'balanced');
  assert.deepEqual(st.config.waveGenres, ['rock']);
  assert.equal(st.config.repeat, 'one');
  assert.equal(st.config.shuffle, true);
  // Device-local config and auth secrets survive a remote library apply.
  assert.equal(st.config.proxy, 'https://my-proxy.test');
  assert.equal(st.config.vkToken, 'vk-secret');
  assert.equal(st.config.vkP, 'p-secret');
  assert.equal(st.config.vkRemixsid, 'remix-secret');
  assert.equal(st.config.yandexToken, 'ya-secret');
  assert.equal(st.config.yandexRefresh, 'ya-refresh');

  const defaults = Store.defaultState();
  for (const key of ['spotifyCookie', 'spotifyUid', 'spotifyName', 'spotifyToken']) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(defaults.config, key),
      false,
      `default config must not define legacy ${key}`
    );
  }
}

// Prototype-polluting keys from persisted/synced JSON are dropped, not copied.
{
  const raw = JSON.parse(
    '{"catalog":{"__proto__":{"id":"__proto__","title":"evil"},"ok":{"id":"ok","title":"Good"}},' +
      '"sourcePrefs":{"__proto__":"youtube","ok":"soundcloud"},' +
      '"waveStats":{"__proto__":{"plays":5}}}'
  );
  const clean = sanitizeLibrary(raw);
  assert.equal(Object.prototype.hasOwnProperty.call(clean.catalog, '__proto__'), false);
  assert.equal(clean.catalog.ok.title, 'Good');
  assert.equal(Object.prototype.hasOwnProperty.call(clean.sourcePrefs, '__proto__'), false);
  assert.equal(clean.sourcePrefs.ok, 'soundcloud');
  assert.equal(Object.prototype.hasOwnProperty.call(clean.waveStats, '__proto__'), false);
  assert.equal({}.title, undefined);
  assert.equal({}.plays, undefined);
}

// Body limits are UTF-8 bytes, not UTF-16 character counts: 9000 Cyrillic
// characters are ~18 KB on the wire and must be rejected as too large.
{
  const byteKv = makeKv();
  const payload = JSON.stringify({ login: 'я'.repeat(9000), password: 'secret123' });
  assert.ok(payload.length < 16 * 1024 && new TextEncoder().encode(payload).length > 16 * 1024);
  const req = new Request('https://accounts.test/account/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.88' },
    body: payload,
  });
  const res = await handleAccount(req, new URL(req.url), { ACCOUNTS: byteKv });
  assert.equal(res.status, 413);
  assert.equal(byteKv.stats.writes, 0);
}

// Credential endpoints throttle repeated attempts from one IP with 429.
{
  const rlKv = makeKv();
  const rlEnv = { ACCOUNTS: rlKv };
  let last = null;
  for (let i = 0; i < 21; i++) {
    const req = new Request('https://accounts.test/account/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.77' },
      body: JSON.stringify({ login: 'x', password: 'secret123' }),
    });
    last = await handleAccount(req, new URL(req.url), rlEnv);
  }
  assert.equal(last.status, 429);
  assert.ok(Number(last.headers.get('retry-after')) >= 1);
  assert.match((await last.json()).error, /Слишком много попыток/);
  assert.equal(rlKv.stats.writes, 0);
}

console.log('account.test.mjs: PASS');
