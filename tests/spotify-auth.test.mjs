// Spotify account import: OAuth Authorization Code + PKCE, token refresh,
// paged liked tracks + playlists, Web API track mapping.
import assert from 'node:assert/strict';
import {
  SPOTIFY_AUTH_URL,
  SPOTIFY_TOKEN_URL,
  SPOTIFY_API_BASE,
  SPOTIFY_SCOPES,
  SPOTIFY_PENDING_KEY,
  SPOTIFY_PENDING_TTL_MS,
  pkceChallenge,
  spotifyRedirectUri,
  buildSpotifyAuthUrl,
  startSpotifyAuth,
  loadSpotifyPending,
  clearSpotifyPending,
  parseSpotifyCallbackInput,
  completeSpotifyAuth,
  refreshSpotifyToken,
  trackFromSpotifyApi,
  trackFromSpotifyPlaylistEntry,
  importSpotifyAccount,
} from '../js/spotify.js';
import * as Store from '../js/store.js';

const ID = (ch) => ch.repeat(22);
const A = ID('A');
const B = ID('B');
const C = ID('C');
const D = ID('D');
const LOCAL = ID('L');
const EPISODE = ID('E');

const coverOf = (id) => `https://img/${id}-640.jpg`;
const rawTrack = (id, name, extra = {}) => ({
  id,
  name,
  type: 'track',
  duration_ms: 180000,
  explicit: false,
  artists: [{ name: 'Artist A' }, { name: 'Artist B' }],
  album: {
    name: 'Album',
    images: [
      { url: `https://img/${id}-64.jpg`, width: 64, height: 64 },
      { url: `https://img/${id}-640.jpg`, width: 640, height: 640 },
    ],
  },
  external_urls: { spotify: `https://open.spotify.com/track/${id}` },
  ...extra,
});

function memStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

function jsonResponse(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

/* ------------------------------------------------------------------ */
/*  PKCE + redirect URI + auth URL                                     */
/* ------------------------------------------------------------------ */
{
  // RFC 7636 Appendix B test vector.
  assert.equal(
    await pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'),
    'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'
  );

  assert.equal(
    spotifyRedirectUri({ origin: 'https://sync3412.github.io', pathname: '/vk-music-pwa/' }),
    'https://sync3412.github.io/vk-music-pwa/'
  );
  assert.equal(spotifyRedirectUri({ origin: 'http://localhost:8080', pathname: '/' }), 'http://localhost:8080/');
  assert.equal(spotifyRedirectUri({ origin: 'null', pathname: '/' }), '');
  assert.equal(spotifyRedirectUri(null), '');

  const url = new URL(
    await buildSpotifyAuthUrl({
      clientId: 'client-123',
      redirectUri: 'https://sync3412.github.io/vk-music-pwa/',
      state: 'state-xyz',
      verifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk',
    })
  );
  assert.equal(url.origin + url.pathname, SPOTIFY_AUTH_URL);
  assert.equal(url.searchParams.get('client_id'), 'client-123');
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('redirect_uri'), 'https://sync3412.github.io/vk-music-pwa/');
  assert.equal(url.searchParams.get('state'), 'state-xyz');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('code_challenge'), 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  assert.equal(url.searchParams.get('scope'), SPOTIFY_SCOPES);
  assert.ok(!url.href.includes('client_secret'));
  const scopes = url.searchParams.get('scope').split(' ');
  for (const s of ['user-library-read', 'playlist-read-private', 'playlist-read-collaborative', 'user-read-private']) {
    assert.ok(scopes.includes(s), `missing scope ${s}`);
  }

  await assert.rejects(
    () => buildSpotifyAuthUrl({ clientId: '', redirectUri: 'https://x.test/', state: 's', verifier: 'v' }),
    /Client ID/
  );
  await assert.rejects(
    () => buildSpotifyAuthUrl({ clientId: 'c', redirectUri: '', state: 's', verifier: 'v' }),
    /redirect URI/
  );
  await assert.rejects(
    () => buildSpotifyAuthUrl({ clientId: 'c', redirectUri: 'https://x.test/', state: '', verifier: 'v' }),
    /state/
  );
  await assert.rejects(
    () => buildSpotifyAuthUrl({ clientId: 'c', redirectUri: 'https://x.test/', state: 's', verifier: '' }),
    /code_verifier/
  );
}

/* ------------------------------------------------------------------ */
/*  Callback parsing                                                   */
/* ------------------------------------------------------------------ */
{
  const full = parseSpotifyCallbackInput(
    'https://sync3412.github.io/vk-music-pwa/?code=abc123&state=st1&extra=1#frag'
  );
  assert.deepEqual(full, { code: 'abc123', state: 'st1', error: '', errorDescription: '' });

  const bare = parseSpotifyCallbackInput('code=xyz&state=q');
  assert.equal(bare.code, 'xyz');
  assert.equal(bare.state, 'q');

  const hash = parseSpotifyCallbackInput('https://sync3412.github.io/vk-music-pwa/#code=h1&state=h2');
  assert.equal(hash.code, 'h1');
  assert.equal(hash.state, 'h2');

  const err = parseSpotifyCallbackInput(
    'https://sync3412.github.io/vk-music-pwa/?error=access_denied&error_description=Denied%20by%20user&state=x'
  );
  assert.equal(err.error, 'access_denied');
  assert.equal(err.errorDescription, 'Denied by user');

  assert.deepEqual(parseSpotifyCallbackInput(''), { code: '', state: '', error: '', errorDescription: '' });
}

/* ------------------------------------------------------------------ */
/*  startSpotifyAuth: pending state stored in localStorage              */
/* ------------------------------------------------------------------ */
const storage = memStorage();
let pending;
{
  const url = new URL(
    await startSpotifyAuth({
      clientId: 'client-123',
      redirectUri: 'https://sync3412.github.io/vk-music-pwa/',
      storage,
      now: () => 1000,
    })
  );
  pending = loadSpotifyPending(storage);
  assert.ok(pending, 'pending PKCE record stored');
  assert.equal(pending.clientId, 'client-123');
  assert.equal(pending.redirectUri, 'https://sync3412.github.io/vk-music-pwa/');
  assert.equal(pending.createdAt, 1000);
  assert.match(pending.verifier, /^[A-Za-z0-9_-]{43}$/);
  assert.match(pending.state, /^[A-Za-z0-9_-]{22}$/);
  assert.equal(url.searchParams.get('state'), pending.state);
  assert.equal(url.searchParams.get('code_challenge'), await pkceChallenge(pending.verifier));
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.ok(storage.getItem(SPOTIFY_PENDING_KEY));

  // A fresh call rotates state + verifier.
  await startSpotifyAuth({
    clientId: 'client-123',
    redirectUri: 'https://sync3412.github.io/vk-music-pwa/',
    storage,
    now: () => 1000,
  });
  const second = loadSpotifyPending(storage);
  assert.notEqual(second.state, pending.state);
  assert.notEqual(second.verifier, pending.verifier);

  await assert.rejects(() => startSpotifyAuth({ clientId: '', redirectUri: 'https://x.test/', storage }), /Client ID/);
  await assert.rejects(() => startSpotifyAuth({ clientId: 'c', redirectUri: '', storage }), /redirect URI/);
  await assert.rejects(() => startSpotifyAuth({ clientId: 'c', redirectUri: 'https://x.test/', storage: null }), /localStorage/);
}

/* ------------------------------------------------------------------ */
/*  completeSpotifyAuth: code exchange, state checks, error paths       */
/* ------------------------------------------------------------------ */
{
  const s = memStorage();
  await startSpotifyAuth({
    clientId: 'client-123',
    redirectUri: 'https://sync3412.github.io/vk-music-pwa/',
    storage: s,
    now: () => 5000,
  });
  const p = loadSpotifyPending(s);
  const calls = [];
  const fetchMock = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return jsonResponse({
      access_token: 'at-1',
      token_type: 'Bearer',
      expires_in: 3600,
      refresh_token: 'rt-1',
      scope: 'user-library-read playlist-read-private',
    });
  };
  const tokens = await completeSpotifyAuth({
    input: `https://sync3412.github.io/vk-music-pwa/?code=the-code&state=${p.state}`,
    storage: s,
    fetchImpl: fetchMock,
    now: () => 5000,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, SPOTIFY_TOKEN_URL);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers['content-type'], 'application/x-www-form-urlencoded');
  const body = new URLSearchParams(calls[0].init.body);
  assert.equal(body.get('grant_type'), 'authorization_code');
  assert.equal(body.get('code'), 'the-code');
  assert.equal(body.get('redirect_uri'), 'https://sync3412.github.io/vk-music-pwa/');
  assert.equal(body.get('client_id'), 'client-123');
  assert.equal(body.get('code_verifier'), p.verifier);
  assert.equal(body.get('client_secret'), null);
  assert.equal(tokens.accessToken, 'at-1');
  assert.equal(tokens.refreshToken, 'rt-1');
  assert.equal(tokens.expiresAt, 5000 + 3600 * 1000);
  assert.equal(tokens.scope, 'user-library-read playlist-read-private');
  assert.equal(loadSpotifyPending(s), null, 'pending state consumed after exchange');
}

{
  // state mismatch clears pending and refuses to exchange.
  const s = memStorage();
  await startSpotifyAuth({ clientId: 'c', redirectUri: 'https://x.test/', storage: s, now: () => 1 });
  let called = false;
  await assert.rejects(
    () =>
      completeSpotifyAuth({
        input: 'https://x.test/?code=abc&state=wrong-state',
        storage: s,
        fetchImpl: async () => {
          called = true;
          return jsonResponse({});
        },
        now: () => 2,
      }),
    /state/
  );
  assert.equal(called, false);
  assert.equal(loadSpotifyPending(s), null);
}

{
  // expired pending state (10 minutes).
  const s = memStorage();
  await startSpotifyAuth({ clientId: 'c', redirectUri: 'https://x.test/', storage: s, now: () => 100 });
  const p = loadSpotifyPending(s);
  await assert.rejects(
    () =>
      completeSpotifyAuth({
        input: `https://x.test/?code=abc&state=${p.state}`,
        storage: s,
        fetchImpl: async () => jsonResponse({ access_token: 'never' }),
        now: () => 100 + SPOTIFY_PENDING_TTL_MS + 1,
      }),
    /истекла/
  );
  assert.equal(loadSpotifyPending(s), null);
}

{
  // callback error from Spotify (user denied).
  const s = memStorage();
  await startSpotifyAuth({ clientId: 'c', redirectUri: 'https://x.test/', storage: s });
  await assert.rejects(
    () =>
      completeSpotifyAuth({
        input: 'https://x.test/?error=access_denied&error_description=User%20denied&state=x',
        storage: s,
      }),
    /доступ отклонён/
  );
  assert.equal(loadSpotifyPending(s), null);
}

{
  // token endpoint rejects the code: pending cleared, status surfaced.
  const s = memStorage();
  await startSpotifyAuth({ clientId: 'c', redirectUri: 'https://x.test/', storage: s, now: () => 1 });
  const p = loadSpotifyPending(s);
  await assert.rejects(
    () =>
      completeSpotifyAuth({
        input: `https://x.test/?code=bad&state=${p.state}`,
        storage: s,
        fetchImpl: async () => jsonResponse({ error: 'invalid_grant', error_description: 'Invalid authorization code' }, 400),
        now: () => 2,
      }),
    (e) => e.status === 400 && /Invalid authorization code/.test(e.message)
  );
  assert.equal(loadSpotifyPending(s), null);
  await assert.rejects(() => completeSpotifyAuth({ input: '', storage: s }), /code\/state/);
}

/* ------------------------------------------------------------------ */
/*  refreshSpotifyToken                                                */
/* ------------------------------------------------------------------ */
{
  let seen = null;
  const fresh = await refreshSpotifyToken({
    clientId: 'client-123',
    refreshToken: 'rt-old',
    now: () => 10000,
    fetchImpl: async (url, init) => {
      seen = { url: String(url), init };
      return jsonResponse({ access_token: 'at-new', expires_in: 3600 });
    },
  });
  assert.equal(seen.url, SPOTIFY_TOKEN_URL);
  const body = new URLSearchParams(seen.init.body);
  assert.equal(body.get('grant_type'), 'refresh_token');
  assert.equal(body.get('refresh_token'), 'rt-old');
  assert.equal(body.get('client_id'), 'client-123');
  assert.equal(fresh.accessToken, 'at-new');
  assert.equal(fresh.refreshToken, 'rt-old', 'keeps old refresh token when Spotify does not rotate');
  assert.equal(fresh.expiresAt, 10000 + 3600 * 1000);

  const rotated = await refreshSpotifyToken({
    clientId: 'client-123',
    refreshToken: 'rt-old',
    now: () => 10000,
    fetchImpl: async () => jsonResponse({ access_token: 'at-2', refresh_token: 'rt-new', expires_in: 1800 }),
  });
  assert.equal(rotated.refreshToken, 'rt-new');
  assert.equal(rotated.expiresAt, 10000 + 1800 * 1000);

  await assert.rejects(() => refreshSpotifyToken({ clientId: '', refreshToken: 'rt' }), /Client ID/);
  await assert.rejects(
    () => refreshSpotifyToken({ clientId: 'c', refreshToken: '' }),
    (e) => e.status === 401 && /истекла/.test(e.message)
  );
  await assert.rejects(
    () =>
      refreshSpotifyToken({
        clientId: 'c',
        refreshToken: 'rt',
        fetchImpl: async () => jsonResponse({ error: 'invalid_grant', error_description: 'Refresh token revoked' }, 400),
      }),
    (e) => e.status === 400 && /Refresh token revoked/.test(e.message)
  );
}

/* ------------------------------------------------------------------ */
/*  Web API track mapping                                              */
/* ------------------------------------------------------------------ */
{
  const t = trackFromSpotifyApi(rawTrack(A, 'Alpha', { explicit: true }));
  assert.equal(t.id, `spotify:${A}`);
  assert.equal(t.source, 'spotify');
  assert.equal(t.sourceKey, A);
  assert.equal(t.providerId, A);
  assert.equal(t.title, 'Alpha');
  assert.equal(t.artist, 'Artist A, Artist B');
  assert.equal(t.album, 'Album');
  assert.equal(t.durationMs, 180000);
  assert.equal(t.cover, coverOf(A));
  assert.equal(t.permalink, `https://open.spotify.com/track/${A}`);
  assert.equal(t.preview, false);
  assert.equal(t.metrics.explicit, true);

  const plain = trackFromSpotifyApi({ ...rawTrack(B, 'Beta'), explicit: false, artists: [], album: {}, external_urls: {} });
  assert.equal(plain.artist, 'Spotify');
  assert.equal(plain.album, '');
  assert.equal(plain.cover, '');
  assert.equal(plain.permalink, `https://open.spotify.com/track/${B}`);
  assert.equal(plain.metrics, undefined);

  assert.equal(trackFromSpotifyApi(null), null);
  assert.equal(trackFromSpotifyApi({ ...rawTrack(A, ''), name: '' }), null);
  assert.equal(trackFromSpotifyApi({ ...rawTrack(A, 'X'), id: 'too-short' }), null);
  assert.equal(trackFromSpotifyApi({ ...rawTrack(LOCAL, 'Local'), is_local: true }), null);
  assert.equal(trackFromSpotifyApi({ ...rawTrack(EPISODE, 'Episode'), type: 'episode' }), null);

  assert.equal(trackFromSpotifyPlaylistEntry({ item: rawTrack(A, 'Alpha') }).id, `spotify:${A}`);
  assert.equal(trackFromSpotifyPlaylistEntry({ track: rawTrack(B, 'Beta') }).id, `spotify:${B}`);
  assert.equal(trackFromSpotifyPlaylistEntry({ item: { ...rawTrack(LOCAL, 'Local'), is_local: true } }), null);
  assert.equal(trackFromSpotifyPlaylistEntry({ item: { ...rawTrack(EPISODE, 'Ep'), type: 'episode' } }), null);
  assert.equal(trackFromSpotifyPlaylistEntry({ item: null }), null);
  assert.equal(trackFromSpotifyPlaylistEntry(null), null);
}

/* ------------------------------------------------------------------ */
/*  importSpotifyAccount: profile + liked tracks + playlists           */
/* ------------------------------------------------------------------ */
{
  const calls = [];
  const logs = [];
  const fetchMock = async (url, init = {}) => {
    const u = new URL(String(url));
    const rec = { url: String(url), path: u.pathname, method: init.method || 'GET', init };
    calls.push(rec);
    if (u.pathname === '/v1/me') return jsonResponse({ id: 'u1', display_name: 'Tester' });

    if (u.pathname === '/v1/me/tracks') {
      const offset = Number(u.searchParams.get('offset'));
      assert.equal(u.searchParams.get('limit'), '50');
      if (offset === 0) {
        return jsonResponse({
          items: [
            { added_at: 't', track: rawTrack(A, 'Alpha') },
            { added_at: 't', track: { ...rawTrack(LOCAL, 'Local File'), is_local: true } },
            { added_at: 't', track: rawTrack(B, 'Beta') },
          ],
          total: 4,
          next: `${SPOTIFY_API_BASE}/me/tracks?offset=3&limit=50`,
        });
      }
      if (offset === 3) {
        return jsonResponse({
          items: [
            { added_at: 't', track: rawTrack(C, 'Gamma') },
            { added_at: 't', track: rawTrack(A, 'Alpha') },
          ],
          total: 4,
          next: null,
        });
      }
      throw new Error('unexpected tracks offset ' + offset);
    }

    if (u.pathname === '/v1/me/playlists') {
      assert.equal(u.searchParams.get('limit'), '50');
      return jsonResponse({
        items: [
          { id: 'p1', name: 'Chill', images: [{ url: 'https://pl/1-640.jpg', width: 640, height: 640 }] },
          { id: 'p2', name: 'Broken', images: [] },
          { id: 'p3', name: 'Empty', images: [] },
        ],
        total: 3,
        next: null,
      });
    }

    if (u.pathname === '/v1/playlists/p1/items') {
      assert.equal(u.searchParams.get('limit'), '100');
      return jsonResponse({
        items: [
          { item: rawTrack(B, 'Beta') },
          { item: rawTrack(D, 'Delta', { explicit: true }) },
          { item: { ...rawTrack(LOCAL, 'Local File'), is_local: true } },
          { item: { ...rawTrack(EPISODE, 'Episode'), type: 'episode' } },
        ],
        total: 4,
        next: null,
      });
    }

    if (u.pathname === '/v1/playlists/p2/items') {
      return jsonResponse({ error: { status: 403, message: 'Forbidden' } }, 403);
    }

    if (u.pathname === '/v1/playlists/p2/tracks') {
      return jsonResponse({
        items: [
          { track: rawTrack(C, 'Gamma') },
          { track: { ...rawTrack(LOCAL, 'Local File'), is_local: true } },
        ],
        total: 2,
        next: null,
      });
    }

    if (u.pathname === '/v1/playlists/p3/items') {
      return jsonResponse({ items: [], total: 0, next: null });
    }

    throw new Error('unexpected fetch ' + url);
  };

  const result = await importSpotifyAccount({
    clientId: 'client-123',
    accessToken: 'at-1',
    refreshToken: 'rt-1',
    expiresAt: Date.now() + 3600000,
    fetchImpl: fetchMock,
    log: (line) => logs.push(String(line)),
  });

  // Every API call carries the bearer token.
  for (const c of calls) assert.equal(c.init.headers.authorization, 'Bearer at-1');
  assert.equal(calls[0].path, '/v1/me');
  assert.ok(calls.some((c) => c.path === '/v1/playlists/p2/tracks'), 'falls back to legacy /tracks on 403');
  assert.ok(!calls.some((c) => c.path.includes('/v1/me/player')), 'no player/playback scopes needed');

  assert.deepEqual(result.profile, { id: 'u1', name: 'Tester', login: 'Tester' });

  // Liked = [A, B] page 0 + [C, dup A] page 1; local skipped.
  const liked = result.playlists.find((p) => p.id === 'sp:liked:u1');
  assert.ok(liked);
  assert.equal(liked.source, 'spotify');
  assert.equal(liked.sourceId, 'liked:u1');
  assert.equal(liked.title, 'Spotify — Мне нравится');
  assert.equal(liked.cover, coverOf(A));
  assert.deepEqual(liked.trackIds, [`spotify:${A}`, `spotify:${B}`, `spotify:${C}`]);

  const p1 = result.playlists.find((p) => p.id === 'sp:u1:p1');
  assert.ok(p1);
  assert.equal(p1.source, 'spotify');
  assert.equal(p1.sourceId, 'p1');
  assert.equal(p1.title, 'Spotify — Chill');
  assert.equal(p1.cover, 'https://pl/1-640.jpg');
  assert.deepEqual(p1.trackIds, [`spotify:${B}`, `spotify:${D}`]);

  const p2 = result.playlists.find((p) => p.id === 'sp:u1:p2');
  assert.ok(p2);
  assert.equal(p2.title, 'Spotify — Broken');
  assert.equal(p2.cover, coverOf(C), 'falls back to first track cover when playlist has no image');
  assert.deepEqual(p2.trackIds, [`spotify:${C}`]);

  assert.ok(!result.playlists.some((p) => p.id === 'sp:u1:p3'), 'empty playlist skipped');
  assert.equal(result.playlists.length, 3);

  // Unique catalog tracks across liked + playlists (B deduped; C kept from liked).
  assert.deepEqual(
    result.tracks.map((t) => t.id).sort(),
    [`spotify:${A}`, `spotify:${B}`, `spotify:${C}`, `spotify:${D}`].sort()
  );
  const d = result.tracks.find((t) => t.id === `spotify:${D}`);
  assert.equal(d.title, 'Delta');
  assert.equal(d.metrics.explicit, true);
  const b = result.tracks.find((t) => t.id === `spotify:${B}`);
  assert.equal(b.metrics.sourceLiked, true);
  assert.equal(d.metrics.sourceLiked, undefined);

  // Logs record progress and the skipped legacy playlist fallback path.
  assert.ok(logs.some((l) => /профиль Tester/.test(l)));
  assert.ok(logs.some((l) => /«Мне нравится»/.test(l)));
  assert.ok(logs.some((l) => /итого 4 уникальных треков, 3 плейлистов/.test(l)));

  // Merge into state: catalog tracks + playlists land; re-import is idempotent.
  const st = Store.defaultState();
  Store.mergeImport(st, result);
  assert.equal(Object.keys(st.catalog).length, 4);
  assert.ok(st.catalog[`spotify:${D}`]);
  assert.equal(st.playlists.length, 3);
  Store.mergeImport(st, result);
  assert.equal(st.playlists.length, 3, 'playlists upsert by id');
  assert.equal(st.playlists.find((p) => p.id === 'sp:u1:p1').trackIds.length, 2);
}

/* ------------------------------------------------------------------ */
/*  importSpotifyAccount: expiry refresh + 401 refresh + onToken       */
/* ------------------------------------------------------------------ */
{
  // Expired token is refreshed before the first API call.
  const calls = [];
  let nowMs = 1_000_000;
  const persisted = [];
  const result = await importSpotifyAccount({
    clientId: 'client-123',
    accessToken: 'stale',
    refreshToken: 'rt-old',
    expiresAt: nowMs - 1,
    now: () => nowMs,
    onToken: (t) => persisted.push(t),
    fetchImpl: async (url, init = {}) => {
      const u = new URL(String(url));
      calls.push({ url: String(url), path: u.pathname, init });
      if (String(url) === SPOTIFY_TOKEN_URL) {
        return jsonResponse({ access_token: 'fresh', refresh_token: 'rt-new', expires_in: 3600 });
      }
      if (u.pathname === '/v1/me') return jsonResponse({ id: 'u2', display_name: 'Refresh User' });
      if (u.pathname === '/v1/me/tracks') {
        return jsonResponse({ items: [{ track: rawTrack(A, 'Alpha') }], total: 1, next: null });
      }
      if (u.pathname === '/v1/me/playlists') return jsonResponse({ items: [], total: 0, next: null });
      throw new Error('unexpected ' + url);
    },
  });
  assert.equal(calls[0].url, SPOTIFY_TOKEN_URL);
  assert.equal(calls[0].init.method, 'POST');
  const tokenBody = new URLSearchParams(calls[0].init.body);
  assert.equal(tokenBody.get('grant_type'), 'refresh_token');
  assert.equal(tokenBody.get('refresh_token'), 'rt-old');
  assert.equal(tokenBody.get('client_id'), 'client-123');
  assert.equal(calls[1].path, '/v1/me');
  assert.equal(calls[1].init.headers.authorization, 'Bearer fresh');
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].accessToken, 'fresh');
  assert.equal(persisted[0].refreshToken, 'rt-new');
  assert.equal(persisted[0].expiresAt, nowMs + 3600 * 1000);
  assert.equal(result.profile.id, 'u2');
  assert.equal(result.playlists[0].id, 'sp:liked:u2');
}

{
  // Server-side 401 on the first call triggers one refresh and a retry.
  const calls = [];
  const persisted = [];
  let meHits = 0;
  const result = await importSpotifyAccount({
    clientId: 'client-123',
    accessToken: 'old-at',
    refreshToken: 'rt-old',
    expiresAt: Date.now() + 3600000 * 10,
    now: () => 1_000_000,
    onToken: (t) => persisted.push(t),
    fetchImpl: async (url, init = {}) => {
      const u = new URL(String(url));
      calls.push({ url: String(url), init });
      if (String(url) === SPOTIFY_TOKEN_URL) {
        return jsonResponse({ access_token: 'new-at', expires_in: 3600 });
      }
      if (u.pathname === '/v1/me') {
        meHits++;
        if (meHits === 1) return jsonResponse({ error: { status: 401, message: 'The access token expired' } }, 401);
        return jsonResponse({ id: 'u3', display_name: 'Retry User' });
      }
      if (u.pathname === '/v1/me/tracks') return jsonResponse({ items: [{ track: rawTrack(B, 'Beta') }], total: 1, next: null });
      if (u.pathname === '/v1/me/playlists') return jsonResponse({ items: [], total: 0, next: null });
      throw new Error('unexpected ' + url);
    },
  });
  assert.equal(meHits, 2);
  assert.equal(calls[0].init.headers.authorization, 'Bearer old-at');
  assert.equal(calls[1].url, SPOTIFY_TOKEN_URL);
  assert.equal(calls[2].url, `${SPOTIFY_API_BASE}/me`);
  assert.equal(calls[2].init.headers.authorization, 'Bearer new-at');
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].accessToken, 'new-at');
  assert.equal(persisted[0].refreshToken, 'rt-old', 'refresh token kept when not rotated');
  assert.equal(result.profile.id, 'u3');
}

{
  // Refresh failure (revoked refresh token) surfaces as 401 session expiry.
  await assert.rejects(
    () =>
      importSpotifyAccount({
        clientId: 'client-123',
        accessToken: 'old-at',
        refreshToken: 'rt-bad',
        expiresAt: 0,
        fetchImpl: async (url) => {
          if (String(url) === SPOTIFY_TOKEN_URL) {
            return jsonResponse({ error: 'invalid_grant', error_description: 'Refresh token revoked' }, 400);
          }
          return jsonResponse({ error: { status: 401 } }, 401);
        },
      }),
    (e) => e.status === 401 && /Сессия Spotify истекла/.test(e.message)
  );
}

/* ------------------------------------------------------------------ */
/*  importSpotifyAccount: 429 Retry-After, falling back, error paths   */
/* ------------------------------------------------------------------ */
{
  // 429 with Retry-After waits and retries the same page.
  const sleeps = [];
  const logs = [];
  let tracksHits = 0;
  const result = await importSpotifyAccount({
    clientId: 'cid',
    accessToken: 'at',
    expiresAt: Date.now() + 3600000,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    log: (l) => logs.push(String(l)),
    fetchImpl: async (url) => {
      const u = new URL(String(url));
      if (u.pathname === '/v1/me') return jsonResponse({ id: 'u4' });
      if (u.pathname === '/v1/me/tracks') {
        tracksHits++;
        if (tracksHits === 1) {
          return jsonResponse({ error: { status: 429, message: 'Rate limit exceeded' } }, 429, { 'retry-after': '2' });
        }
        return jsonResponse({ items: [{ track: rawTrack(A, 'Alpha') }], total: 1, next: null });
      }
      if (u.pathname === '/v1/me/playlists') return jsonResponse({ items: [], total: 0, next: null });
      throw new Error('unexpected ' + url);
    },
  });
  assert.deepEqual(sleeps, [2000]);
  assert.equal(tracksHits, 2);
  assert.ok(logs.some((l) => /лимит запросов/.test(l)));
  assert.equal(result.profile.id, 'u4');
  assert.equal(result.profile.name, 'u4', 'falls back to user id when display_name missing');
  assert.equal(result.tracks.length, 1);
}

{
  // /me/playlists failure does not lose liked tracks.
  const logs = [];
  const result = await importSpotifyAccount({
    clientId: 'cid',
    accessToken: 'at',
    expiresAt: Date.now() + 3600000,
    log: (l) => logs.push(String(l)),
    fetchImpl: async (url) => {
      const u = new URL(String(url));
      if (u.pathname === '/v1/me') return jsonResponse({ id: 'u5', display_name: 'Five' });
      if (u.pathname === '/v1/me/tracks') return jsonResponse({ items: [{ track: rawTrack(A, 'Alpha') }], total: 1, next: null });
      if (u.pathname === '/v1/me/playlists') return jsonResponse({ error: { status: 500, message: 'boom' } }, 500);
      throw new Error('unexpected ' + url);
    },
  });
  assert.equal(result.playlists.length, 1);
  assert.equal(result.playlists[0].id, 'sp:liked:u5');
  assert.ok(logs.some((l) => /\/me\/playlists: Spotify API 500/.test(l)));
}

{
  // Persistent 429 gives up after 6 attempts (5 sleeps).
  let hits = 0;
  const sleeps = [];
  await assert.rejects(
    () =>
      importSpotifyAccount({
        clientId: 'cid',
        accessToken: 'at',
        expiresAt: Date.now() + 3600000,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        fetchImpl: async () => {
          hits++;
          return jsonResponse({ error: { status: 429 } }, 429);
        },
      }),
    (e) => e.status === 429 && /после повторов/.test(e.message)
  );
  assert.equal(hits, 6);
  assert.equal(sleeps.length, 5);
}

{
  // No tokens / no Client ID / empty library fail cleanly.
  await assert.rejects(
    () => importSpotifyAccount({ clientId: 'cid' }),
    (e) => e.status === 401 && /Нет токена Spotify/.test(e.message)
  );
  await assert.rejects(
    () => importSpotifyAccount({ clientId: '', accessToken: 'at' }),
    /Client ID/
  );
  await assert.rejects(
    () =>
      importSpotifyAccount({
        clientId: 'cid',
        accessToken: 'at',
        expiresAt: Date.now() + 3600000,
        fetchImpl: async (url) => {
          const u = new URL(String(url));
          if (u.pathname === '/v1/me') return jsonResponse({ id: 'u6' });
          if (u.pathname === '/v1/me/tracks') return jsonResponse({ items: [], total: 0, next: null });
          if (u.pathname === '/v1/me/playlists') return jsonResponse({ items: [], total: 0, next: null });
          throw new Error('unexpected ' + url);
        },
      }),
    /ни одного трека/
  );
  await assert.rejects(
    () =>
      importSpotifyAccount({
        clientId: 'cid',
        accessToken: 'at',
        expiresAt: Date.now() + 3600000,
        fetchImpl: async () => jsonResponse({ id: '' }),
      }),
    /профиль/
  );
  await assert.rejects(
    () =>
      importSpotifyAccount({
        clientId: 'cid',
        accessToken: 'at',
        expiresAt: Date.now() + 3600000,
        fetchImpl: async () => jsonResponse({ error: { status: 500, message: 'Server error' } }, 500),
      }),
    (e) => e.status === 500 && /Spotify API 500: Server error/.test(e.message)
  );
}

/* ------------------------------------------------------------------ */
/*  No Spotify secrets leak into the account sync snapshot             */
/* ------------------------------------------------------------------ */
{
  const st = Store.defaultState();
  st.config.spotifyClientId = 'cid';
  st.config.spotifyToken = 'at-secret';
  st.config.spotifyRefresh = 'rt-secret';
  st.config.spotifyExpiresAt = 123;
  st.config.spotifyUid = 'u1';
  st.config.spotifyName = 'Name';
  const snap = Store.buildSyncData(st);
  const raw = JSON.stringify(snap);
  for (const needle of ['at-secret', 'rt-secret', 'cid', 'spotifyToken', 'spotifyRefresh', 'spotifyClientId']) {
    assert.ok(!raw.includes(needle), `sync snapshot leaked ${needle}`);
  }
}

console.log('spotify-auth.test.mjs: PASS');
