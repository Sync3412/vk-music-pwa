import assert from 'node:assert/strict';
import { Api } from '../js/api.js';
import {
  defaultState,
  loadState,
  buildSyncData,
  applySyncData,
  SYNC_CONFIG_KEYS,
} from '../js/store.js';
import {
  createInternetSearch,
  resolveTrackStream,
  resolveCatalogTrack,
} from '../js/resolver.js';

const jsonResponse = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

async function withFetchMock(mock, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = mock;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

function installMemoryStorage(initial = {}) {
  const previous = globalThis.localStorage;
  const map = new Map(Object.entries(initial));
  globalThis.localStorage = {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
    clear: () => map.clear(),
  };
  return () => {
    if (previous === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previous;
  };
}

// Device-local proxy toggle: default on, false survives reload, and the flag
// never travels through the cloud library snapshot.
{
  const restore = installMemoryStorage();
  try {
    const defaults = defaultState();
    assert.equal(defaults.config.proxyEnabled, true);
    assert.ok(!SYNC_CONFIG_KEYS.includes('proxyEnabled'), 'proxy toggle is device-local');

    const saved = defaultState();
    saved.config.proxyEnabled = false;
    saved.config.proxy = 'https://relay.example/api';
    globalThis.localStorage.setItem('vkmu_pwa_v1', JSON.stringify(saved));
    const loaded = loadState();
    assert.equal(loaded.config.proxyEnabled, false);
    assert.equal(loaded.config.proxy, 'https://relay.example/api');

    const snapshot = buildSyncData(loaded);
    assert.equal('proxyEnabled' in snapshot.config, false);
    assert.equal('proxy' in snapshot.config, false);

    const target = defaultState();
    target.config.proxyEnabled = true;
    applySyncData(target, { ...snapshot, config: { ...snapshot.config, proxyEnabled: false } });
    assert.equal(target.config.proxyEnabled, true, 'sync snapshot cannot overwrite local toggle');

    const legacy = defaultState();
    delete legacy.config.proxyEnabled;
    globalThis.localStorage.setItem('vkmu_pwa_v1', JSON.stringify(legacy));
    assert.equal(loadState().config.proxyEnabled, true);
  } finally {
    restore();
  }
}

// Direct mode: every media path stays off the relay; metadata/login still has
// an explicit forced-server path so VK login and imports keep working.
{
  const calls = [];
  const logs = [];
  let loginBody = null;
  const mock = async (url, opts = {}) => {
    const u = String(url);
    calls.push(u);
    if (u === 'https://relay.example/api/vklogin/token') {
      loginBody = JSON.parse(opts.body);
      return jsonResponse({ ok: true, accessToken: 'vk1.a.relay-login', userId: '42', expiresIn: 0 });
    }
    if (u.startsWith('https://relay.example/')) throw new Error('relay called in direct mode');
    if (u.startsWith('https://invi.susurrando.com/api/v1/search?')) {
      return jsonResponse([
        {
          type: 'video',
          videoId: 'kJQP7kiw5Fk',
          title: 'Despacito',
          author: 'Luis Fonsi',
          lengthSeconds: 282,
          videoThumbnails: [{ url: 'https://i.ytimg.com/vi/kJQP7kiw5Fk/hqdefault.jpg' }],
        },
      ]);
    }
    throw new TypeError('blocked host');
  };
  await withFetchMock(mock, async () => {
    const api = new Api(
      () => 'https://relay.example/api',
      (event, data) => logs.push([event, data])
    );
    api.setDirectMode(true);
    assert.equal(api.isDirect(), true);

    const health = await api.health();
    assert.equal(health.ok, true);
    assert.equal(health.direct, true);
    const summary = await api.probeFleet();
    assert.equal(summary.tested, 0);
    assert.equal(api.fleetStatus().length, 0);
    assert.equal(api.probeStale(0), false);

    const stop = api.startProxyWatch({ intervalMs: 1, initialDelayMs: 1, onUpdate: () => {} });
    await new Promise((resolve) => setTimeout(resolve, 25));
    stop();
    assert.equal(calls.length, 0, 'direct mode does not touch the network for health/probes/watch');

    await assert.rejects(() => api.request('/yt/search?q=test'), (e) => e.code === 'direct');
    assert.deepEqual(await api.scSearch('test'), []);
    assert.deepEqual(await api.scRelated('123'), []);
    await assert.rejects(() => api.scStream('123'), /SoundCloud/);
    assert.throws(() => api.ytStream('kJQP7kiw5Fk'), /прокси выключен/i);
    assert.deepEqual(api.ytStreamCandidates('kJQP7kiw5Fk'), []);
    assert.throws(() => api.ytProxyHls('kJQP7kiw5Fk'), /прокси выключен/i);
    assert.deepEqual(api.ytProxyHlsCandidates('kJQP7kiw5Fk'), []);
    assert.equal(calls.length, 0);

    const list = await api.ytSearch('despacito', 5);
    assert.equal(list.length, 1);
    assert.equal(list[0].providerId, 'kJQP7kiw5Fk');
    assert.ok(calls.length >= 1);
    assert.ok(calls.every((u) => !u.includes('relay.example')));

    // Forced server request for login/import while media stays direct.
    const out = await api.vkLogin({ login: '+79990001122', password: 'super-secret-password' });
    assert.equal(out.ok, true);
    assert.equal(out.accessToken, 'vk1.a.relay-login');
    assert.deepEqual(loginBody, { login: '+79990001122', password: 'super-secret-password' });
    assert.ok(!JSON.stringify(logs).includes('super-secret-password'), 'password never logged');
    await assert.rejects(() => api.request('/sc/search?q=test'), (e) => e.code === 'direct');

    api.setDirectMode(false);
    assert.equal(api.isDirect(), false);
    assert.ok(api.ytStreamCandidates('kJQP7kiw5Fk').length > 0);
  });
}

// Direct resolver: audio comes from Invidious/direct mirrors, never relay
// proxy-HLS or SoundCloud; SoundCloud tracks fall back to YouTube search.
{
  const calls = [];
  const mock = async (url) => {
    const u = String(url);
    calls.push(u);
    if (u.startsWith('https://relay.example/')) throw new Error('relay called in direct mode');
    if (u.includes('/api/v1/search?')) {
      if (!u.startsWith('https://invi.susurrando.com/')) throw new TypeError('blocked host');
      return jsonResponse([
        {
          type: 'video',
          videoId: 'kJQP7kiw5Fk',
          title: 'Despacito',
          author: 'Luis Fonsi',
          lengthSeconds: 282,
          videoThumbnails: [],
        },
      ]);
    }
    if (u.includes('/api/v1/videos/kJQP7kiw5Fk') && /fields=[^&]*hlsUrl/.test(u)) {
      if (!u.startsWith('https://invi.susurrando.com/')) throw new TypeError('blocked host');
      return jsonResponse({ title: 'Despacito', lengthSeconds: 282, hlsUrl: 'https://invi.susurrando.com/hls/master.m3u8' });
    }
    if (u.startsWith('https://invi.susurrando.com/hls/master.m3u8')) {
      return new Response(
        '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Audio",URI="audio.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=128000,AUDIO="aud"\nvideo.m3u8\n',
        { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } }
      );
    }
    if (u.includes('/api/v1/videos/kJQP7kiw5Fk')) {
      if (!u.startsWith('https://invi.susurrando.com/')) throw new TypeError('blocked host');
      return jsonResponse({
        title: 'Despacito',
        adaptiveFormats: [
          {
            type: 'audio/mp4; codecs="mp4a.40.2"',
            bitrate: 128000,
            url: 'https://invi.susurrando.com/companion/audio?itag=140',
          },
        ],
      });
    }
    throw new Error('unexpected ' + u);
  };
  await withFetchMock(mock, async () => {
    const api = new Api(() => 'https://relay.example/api');
    api.setDirectMode(true);
    const probe = async (stream) => stream;

    const ytTrack = {
      id: 'online:youtube:kJQP7kiw5Fk',
      source: 'youtube',
      sourceKey: 'kJQP7kiw5Fk',
      title: 'Despacito',
      artist: 'Luis Fonsi',
      durationMs: 282000,
    };
    const online = await resolveTrackStream(api, ytTrack, { probe });
    assert.equal(online.provider, 'youtube');
    assert.equal(online.providerId, 'kJQP7kiw5Fk');
    assert.equal(online.stream.embed, undefined);
    assert.ok(!String(online.stream.url).includes('relay.example'));
    assert.ok(!String(online.stream.url).includes('/yt/stream'));
    assert.ok(calls.every((u) => !u.includes('relay.example')));

    const catalogTrack = {
      id: 'vk:1',
      source: 'vk',
      title: 'Despacito',
      artist: 'Luis Fonsi',
      durationMs: 282000,
    };
    const catalog = await resolveCatalogTrack(api, catalogTrack, { probe });
    assert.equal(catalog.provider, 'youtube');
    assert.equal(catalog.providerId, 'kJQP7kiw5Fk');
    assert.equal(catalog.stream.embed, undefined);
    assert.ok(!String(catalog.stream.url).includes('relay.example'));
    assert.ok(calls.every((u) => !u.includes('/sc/') && !u.includes('/yt/')));

    const scTrack = {
      id: 'online:soundcloud:123',
      source: 'soundcloud',
      sourceKey: '123',
      title: 'Despacito',
      artist: 'Luis Fonsi',
      durationMs: 282000,
    };
    const fromSc = await resolveTrackStream(api, scTrack, { probe });
    assert.equal(fromSc.provider, 'youtube');
    assert.equal(fromSc.providerId, 'kJQP7kiw5Fk');
    assert.ok(calls.every((u) => !u.includes('relay.example') && !u.includes('/sc/')));

    calls.length = 0;
    const hls = await resolveTrackStream(api, ytTrack, { preferHls: true, probe });
    assert.equal(hls.provider, 'youtube');
    assert.equal(hls.stream.protocol, 'hls');
    assert.equal(hls.stream.ytKind, 'alt-hls');
    assert.match(String(hls.stream.url), /^https:\/\/invi\.susurrando\.com\/hls\/audio\.m3u8/);
    assert.ok(calls.every((u) => !u.includes('relay.example') && !u.includes('/yt/hls')));
  });
}

// Direct search skips SoundCloud entirely and clear() drops cached results.
{
  let scCalls = 0;
  let ytCalls = 0;
  const fake = {
    isDirect: () => true,
    scSearch: async () => {
      scCalls++;
      return [];
    },
    ytSearch: async () => {
      ytCalls++;
      return [{ provider: 'youtube', providerId: 'kJQP7kiw5Fk', title: 'Song', artist: 'Artist', durationSec: 200 }];
    },
  };
  const search = createInternetSearch(fake);
  const first = await search('song');
  assert.equal(first.youtube.length, 1);
  assert.equal(first.soundcloud.length, 0);
  assert.equal(scCalls, 0);
  assert.equal(ytCalls, 1);
  const cached = await search('song');
  assert.equal(cached.cached, true);
  assert.equal(ytCalls, 1);
  search.clear();
  await search('song');
  assert.equal(ytCalls, 2);
}

console.log('proxy-mode.test.mjs: PASS');
