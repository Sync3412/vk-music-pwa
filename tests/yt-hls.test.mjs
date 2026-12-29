import assert from 'node:assert/strict';
import { Api } from '../js/api.js';
import { resolveTrackStream, resolveCatalogTrack, ytKindSkipToken } from '../js/resolver.js';

const jsonResponse = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
const textResponse = (text, status = 200, type = 'application/x-mpegURL') =>
  new Response(text, { status, headers: { 'content-type': type } });

const HLS_MASTER = [
  '#EXTM3U',
  '#EXT-X-INDEPENDENT-SEGMENTS',
  '#EXT-X-MEDIA:URI="https://yt.example/api/manifest/hls_playlist/itag/233/audio.m3u8",TYPE=AUDIO,GROUP-ID="233",NAME="Default"',
  '#EXT-X-MEDIA:URI="https://yt.example/api/manifest/hls_playlist/itag/234/audio.m3u8",TYPE=AUDIO,GROUP-ID="234",NAME="Default"',
  '#EXT-X-STREAM-INF:BANDWIDTH=172703,CODECS="avc1.4D400C",AUDIO="233"',
  'https://yt.example/api/manifest/hls_playlist/itag/269/video.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=5845523,CODECS="vp09.00.40.08",AUDIO="234"',
  'https://yt.example/api/manifest/hls_playlist/itag/616/video.m3u8',
].join('\n');

function fakeApi(overrides = {}) {
  const calls = [];
  const api = {
    calls,
    scSearch: async (q, limit) => {
      calls.push({ fn: 'scSearch', q, limit });
      return [];
    },
    ytSearch: async (q, limit) => {
      calls.push({ fn: 'ytSearch', q, limit });
      return [];
    },
    scStream: async (id) => {
      calls.push({ fn: 'scStream', id });
      return { url: `https://sc.test/${id}`, protocol: 'hls' };
    },
    ytStream: (id) => {
      calls.push({ fn: 'ytStream', id });
      return { url: `https://proxy.test/yt/stream?id=${id}`, protocol: 'http' };
    },
    ...overrides,
  };
  return api;
}

// Api.ytAltHls fetches the Invidious HLS master with local=true and returns the
// highest-bandwidth audio-only media playlist as a native HLS stream.
{
  const api = new Api(() => 'https://proxy.test');
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes('/api/v1/videos/')) {
      return jsonResponse({ title: 'Song', lengthSeconds: 200, hlsUrl: 'https://yt.example/api/manifest/hls_variant/abc/file/index.m3u8' });
    }
    if (String(url).includes('hls_variant')) return textResponse(HLS_MASTER);
    throw new Error('unexpected fetch ' + url);
  };
  try {
    const stream = await api.ytAltHls('kJQP7kiw5Fk');
    assert.equal(stream.url, 'https://yt.example/api/manifest/hls_playlist/itag/234/audio.m3u8');
    assert.equal(stream.protocol, 'hls');
    assert.equal(stream.mimeType, 'application/vnd.apple.mpegurl');
    assert.equal(stream.ytKind, 'alt-hls');
    // Every Invidious host is raced at once; each successful host makes the
    // API call and then the master playlist call.
    const apiCalls = calls.filter((u) => u.includes('/api/v1/videos/kJQP7kiw5Fk'));
    assert.ok(apiCalls.length >= 1);
    assert.match(apiCalls[0], /\/api\/v1\/videos\/kJQP7kiw5Fk\?fields=title,lengthSeconds,hlsUrl&local=true/);
    assert.ok(calls.some((u) => /hls_variant\/abc\/file\/index\.m3u8\?local=true/.test(u)));
  } finally {
    globalThis.fetch = original;
  }
  await assert.rejects(() => api.ytAltHls('bad id!'), /YouTube id/);
}

// A video without an hlsUrl fails closed without a retry (the API already
// answered; repeating the call only delays the SoundCloud fallback).
{
  const api = new Api(() => 'https://proxy.test');
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return jsonResponse({ title: 'Go', lengthSeconds: 0, hlsUrl: '' });
  };
  try {
    await assert.rejects(() => api.ytAltHls('I7z0gg-3YoI'), /нет HLS-потока/);
    // One attempt per raced host, no per-host retry on a clean "no stream" answer.
    const hosts = new Set(calls.map((u) => new URL(u).origin));
    assert.equal(calls.length, hosts.size);
    assert.ok(hosts.size >= 2, 'more than one Invidious host should be raced');
  } finally {
    globalThis.fetch = original;
  }
}

// Transient API failure retries once, then succeeds.
{
  const api = new Api(() => 'https://proxy.test');
  let calls = 0;
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    calls++;
    if (calls === 1) return jsonResponse({ error: 'temporary' }, 500);
    if (String(url).includes('/api/v1/videos/')) {
      return jsonResponse({ hlsUrl: 'https://yt.example/api/manifest/hls_variant/abc/file/index.m3u8' });
    }
    return textResponse(HLS_MASTER);
  };
  try {
    const stream = await api.ytAltHls('kJQP7kiw5Fk');
    assert.equal(stream.protocol, 'hls');
    assert.ok(calls >= 3);
  } finally {
    globalThis.fetch = original;
  }
}

// Api.ytAltSearch: an instance that answers 200 [] must not beat a mirror
// with real results; [] is returned only when every mirror answers empty.
{
  const original = globalThis.fetch;
  const seen = [];
  try {
    globalThis.fetch = async (url) => {
      const u = String(url);
      seen.push(u);
      if (u.startsWith('https://invi.susurrando.com/api/v1/search')) {
        return jsonResponse([
          {
            type: 'video',
            videoId: 'P5ywbAeWsGs',
            title: 'Track',
            author: 'A',
            lengthSeconds: 60,
          },
        ]);
      }
      return jsonResponse([]);
    };
    const api = new Api(() => 'https://proxy.test');
    const items = await api.ytAltSearch('track', 5);
    assert.equal(items.length, 1);
    assert.equal(items[0].providerId, 'P5ywbAeWsGs');
    assert.ok(seen.some((u) => u.startsWith('https://y.com.sb/')));
    assert.ok(seen.some((u) => u.startsWith('https://invi.susurrando.com/')));

    globalThis.fetch = async () => jsonResponse([]);
    const none = await api.ytAltSearch('nothing', 5);
    assert.deepEqual(none, []);
  } finally {
    globalThis.fetch = original;
  }
}

// Api.ytSearch falls back to the Invidious search API when the Cloudflare
// proxy /yt/search is bot-checked (502), mapping results like the worker does.
{
  const api = new Api(() => 'https://proxy.test');
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    calls.push(u);
    if (u.includes('/yt/search')) return jsonResponse({ error: 'YouTube search: HTML: нет ytInitialData' }, 502);
    if (u.includes('/api/v1/search')) {
      return jsonResponse([
        {
          type: 'video',
          videoId: 't1H5PuxdGrw',
          title: 'Шумовой десант',
          author: 'Ка тет',
          lengthSeconds: 182,
          videoThumbnails: [{ url: 'https://i.ytimg.com/vi/t1H5PuxdGrw/hqdefault.jpg' }],
        },
        { type: 'channel', author: 'skip me' },
      ]);
    }
    throw new Error('unexpected fetch ' + u);
  };
  try {
    const items = await api.ytSearch('Шумовой десант Ка тет', 5);
    assert.equal(items.length, 1);
    assert.equal(items[0].provider, 'youtube');
    assert.equal(items[0].providerId, 't1H5PuxdGrw');
    assert.equal(items[0].title, 'Шумовой десант');
    assert.equal(items[0].artist, 'Ка тет');
    assert.equal(items[0].durationSec, 182);
    assert.ok(calls.some((u) => u.includes('/api/v1/search?q=')));
  } finally {
    globalThis.fetch = original;
  }
}

// Online YouTube track on iOS (preferHls): audio HLS wins first; no direct
// DASH URL, no API format pick, no proxy stream and no SoundCloud search run.
{
  const api = fakeApi({
    ytAltHls: async (id) => {
      api.calls.push({ fn: 'ytAltHls', id });
      return { url: 'https://yt.example/hls/audio.m3u8', protocol: 'hls', ytKind: 'hls' };
    },
    ytAltDirect: (id) => {
      api.calls.push({ fn: 'ytAltDirect', id });
      return { url: 'https://yt.example/direct', protocol: 'http', ytKind: 'direct' };
    },
    ytAltStream: async (id) => {
      api.calls.push({ fn: 'ytAltStream', id });
      return { url: 'https://yt.example/dash', protocol: 'http' };
    },
  });
  const track = {
    id: 'online:youtube:kJQP7kiw5Fk',
    source: 'youtube',
    sourceKey: 'kJQP7kiw5Fk',
    title: 'Despacito',
    artist: 'Luis Fonsi',
  };
  const res = await resolveTrackStream(api, track, { preferHls: true });
  assert.equal(res.provider, 'youtube');
  assert.equal(res.providerId, 'kJQP7kiw5Fk');
  assert.equal(res.stream.url, 'https://yt.example/hls/audio.m3u8');
  assert.equal(res.stream.protocol, 'hls');
  assert.equal(res.stream.ytKind, 'alt-hls');
  assert.equal(res.fromAlt, true);
  assert.deepEqual(
    api.calls.map((c) => c.fn),
    ['ytAltHls']
  );
}

// Online YouTube on iOS where HLS is unavailable: SoundCloud match plays
// natively instead of a DASH fMP4 that iOS AVPlayer cannot decode.
{
  const scCand = { provider: 'soundcloud', providerId: '909', title: 'Song A B', artist: 'X Y', durationSec: 200 };
  const api = fakeApi({
    ytAltHls: async () => {
      api.calls.push({ fn: 'ytAltHls' });
      throw new Error('YouTube (HLS): нет HLS-потока');
    },
    ytAltDirect: () => {
      api.calls.push({ fn: 'ytAltDirect' });
      return { url: 'https://yt.example/direct', protocol: 'http' };
    },
    scSearch: async (q, limit) => {
      api.calls.push({ fn: 'scSearch', q, limit });
      return [scCand];
    },
  });
  const track = {
    id: 'online:youtube:SongAB12345',
    source: 'youtube',
    sourceKey: 'SongAB12345',
    title: 'Song A B (Official Video)',
    artist: 'X Y',
    durationMs: 200000,
  };
  const res = await resolveTrackStream(api, track, { preferHls: true });
  assert.equal(res.provider, 'soundcloud');
  assert.equal(res.providerId, '909');
  assert.equal(res.stream.protocol, 'hls');
  assert.ok(!api.calls.some((c) => c.fn === 'ytAltDirect'));
}

// Online YouTube on iOS after the HLS candidate was already marked failed:
// resolver goes straight to SoundCloud without calling ytAltHls again.
{
  const scCand = { provider: 'soundcloud', providerId: '777', title: 'Song', artist: 'Artist', durationSec: 180 };
  const api = fakeApi({
    ytAltHls: async () => {
      api.calls.push({ fn: 'ytAltHls' });
      return { url: 'https://yt.example/hls/audio.m3u8', protocol: 'hls' };
    },
    scSearch: async (q, limit) => {
      api.calls.push({ fn: 'scSearch', q, limit });
      return [scCand];
    },
  });
  const track = {
    id: 'online:youtube:mkVid123456',
    source: 'youtube',
    sourceKey: 'mkVid123456',
    title: 'Song',
    artist: 'Artist',
  };
  const res = await resolveTrackStream(api, track, { preferHls: true, skip: ['yt-hls'] });
  assert.equal(res.provider, 'soundcloud');
  assert.ok(!api.calls.some((c) => c.fn === 'ytAltHls'));
}

// Catalog track with a cached YouTube sourceMap entry on iOS: HLS rendition
// is returned from cache metadata without touching the proxy stream endpoint.
{
  const api = fakeApi({
    ytAltHls: async (id) => {
      api.calls.push({ fn: 'ytAltHls', id });
      return { url: 'https://yt.example/hls/audio.m3u8', protocol: 'hls', ytKind: 'hls' };
    },
  });
  const track = { id: 'vk:8', source: 'vk', title: 'T', artist: 'A', durationMs: 120000 };
  const res = await resolveCatalogTrack(api, track, {
    preferHls: true,
    sourceMap: { 'vk:8': { provider: 'youtube', providerId: 'kJQP7kiw5Fk', score: 0.9, matchTitle: 'T', matchArtist: 'A' } },
  });
  assert.equal(res.provider, 'youtube');
  assert.equal(res.providerId, 'kJQP7kiw5Fk');
  assert.equal(res.fromSourceMap, true);
  assert.equal(res.fromAlt, true);
  assert.equal(res.stream.protocol, 'hls');
  assert.equal(res.stream.ytKind, 'alt-hls');
  assert.ok(!api.calls.some((c) => c.fn === 'ytStream'));
}

// Catalog track matched through YouTube search on iOS: HLS audio is returned.
{
  const ytCand = { provider: 'youtube', providerId: 'kJQP7kiw5Fk', title: 'Song A', artist: 'Artist', durationSec: 148 };
  const api = fakeApi({
    ytSearch: async (q, limit) => {
      api.calls.push({ fn: 'ytSearch', q, limit });
      return [ytCand];
    },
    ytAltHls: async (id) => {
      api.calls.push({ fn: 'ytAltHls', id });
      return { url: 'https://yt.example/hls/audio.m3u8', protocol: 'hls', ytKind: 'hls' };
    },
  });
  const track = { id: 'vk:7', source: 'vk', title: 'Song A', artist: 'Artist', durationMs: 148000 };
  const res = await resolveCatalogTrack(api, track, { preferHls: true });
  assert.equal(res.provider, 'youtube');
  assert.equal(res.providerId, 'kJQP7kiw5Fk');
  assert.equal(res.stream.protocol, 'hls');
  assert.equal(res.stream.ytKind, 'alt-hls');
  assert.ok(!api.calls.some((c) => c.fn === 'ytStream'));
}

// Api.ytProxyHls returns the proxy Worker's own HLS endpoint, which iOS
// AVPlayer can reach on the same Cloudflare domain as the rest of the app.
{
  const api = new Api(() => 'https://proxy.test');
  const stream = api.ytProxyHls('kJQP7kiw5Fk');
  assert.equal(stream.url, 'https://proxy.test/yt/hls.m3u8?id=kJQP7kiw5Fk');
  assert.equal(stream.protocol, 'hls');
  assert.equal(stream.ytKind, 'proxy-hls');
  assert.throws(() => api.ytProxyHls('bad id!'), /YouTube id/);
}

// Online YouTube on iOS prefers our proxy-generated HLS over the public
// Invidious host and probes it before handing it to the player.
{
  const probed = [];
  const api = fakeApi({
    ytProxyHls: (id) => {
      api.calls.push({ fn: 'ytProxyHls', id });
      return { url: `https://proxy.test/yt/hls?id=${id}`, protocol: 'hls', ytKind: 'hls' };
    },
    ytAltHls: async () => {
      api.calls.push({ fn: 'ytAltHls' });
      throw new Error('should not call public Invidious');
    },
  });
  const track = {
    id: 'online:youtube:kJQP7kiw5Fk',
    source: 'youtube',
    sourceKey: 'kJQP7kiw5Fk',
    title: 'Despacito',
    artist: 'Luis Fonsi',
  };
  const res = await resolveTrackStream(api, track, {
    preferHls: true,
    probe: async (stream) => {
      probed.push(stream.url);
      return stream;
    },
  });
  assert.equal(res.provider, 'youtube');
  assert.equal(res.stream.url, 'https://proxy.test/yt/hls?id=kJQP7kiw5Fk');
  assert.equal(res.stream.protocol, 'hls');
  assert.equal(res.stream.ytKind, 'proxy-hls');
  assert.deepEqual(probed, ['https://proxy.test/yt/hls?id=kJQP7kiw5Fk']);
  assert.deepEqual(
    api.calls.map((c) => c.fn),
    ['ytProxyHls']
  );
}

// If proxy HLS cannot be probed, iOS falls back to the public Invidious HLS
// rendition instead of SoundCloud or raw DASH.
{
  const scCand = { provider: 'soundcloud', providerId: '555', title: 'Song', artist: 'Artist', durationSec: 180 };
  const probed = [];
  const api = fakeApi({
    ytProxyHls: (id) => {
      api.calls.push({ fn: 'ytProxyHls', id });
      return { url: `https://proxy.test/yt/hls?id=${id}`, protocol: 'hls', ytKind: 'hls' };
    },
    ytAltHls: async (id) => {
      api.calls.push({ fn: 'ytAltHls', id });
      return { url: 'https://yt.example/hls/audio.m3u8', protocol: 'hls', ytKind: 'hls' };
    },
    scSearch: async (q, limit) => {
      api.calls.push({ fn: 'scSearch', q, limit });
      return [scCand];
    },
  });
  const track = {
    id: 'online:youtube:SongAB12345',
    source: 'youtube',
    sourceKey: 'SongAB12345',
    title: 'Song',
    artist: 'Artist',
    durationMs: 180000,
  };
  const res = await resolveTrackStream(api, track, {
    preferHls: true,
    probe: async (stream) => {
      probed.push(String(stream && stream.url));
      if (/\/yt\/hls/.test(String(stream && stream.url))) {
        throw new Error('YouTube HLS: HTTP 502');
      }
      return stream;
    },
  });
  assert.equal(res.provider, 'youtube');
  assert.equal(res.providerId, 'SongAB12345');
  assert.equal(res.stream.url, 'https://yt.example/hls/audio.m3u8');
  assert.equal(res.stream.protocol, 'hls');
  assert.equal(res.stream.ytKind, 'alt-hls');
  assert.deepEqual(probed, ['https://proxy.test/yt/hls?id=SongAB12345']);
  assert.deepEqual(
    api.calls.filter((c) => c.fn === 'ytAltHls').map((c) => c.id),
    ['SongAB12345']
  );
  assert.ok(!api.calls.some((c) => c.fn === 'scSearch'));
}

// When both proxy HLS and the public Invidious HLS fallback fail, iOS falls
// through to SoundCloud instead of raw DASH.
{
  const scCand = { provider: 'soundcloud', providerId: '556', title: 'Song', artist: 'Artist', durationSec: 180 };
  const api = fakeApi({
    ytProxyHls: (id) => {
      api.calls.push({ fn: 'ytProxyHls', id });
      return { url: `https://proxy.test/yt/hls?id=${id}`, protocol: 'hls', ytKind: 'hls' };
    },
    ytAltHls: async () => {
      api.calls.push({ fn: 'ytAltHls' });
      throw new Error('YouTube (HLS): нет HLS-потока');
    },
    scSearch: async (q, limit) => {
      api.calls.push({ fn: 'scSearch', q, limit });
      return [scCand];
    },
  });
  const track = {
    id: 'online:youtube:SongAB12346',
    source: 'youtube',
    sourceKey: 'SongAB12346',
    title: 'Song',
    artist: 'Artist',
    durationMs: 180000,
  };
  const res = await resolveTrackStream(api, track, {
    preferHls: true,
    probe: async (stream) => {
      if (/\/yt\/hls/.test(String(stream && stream.url))) {
        throw new Error('YouTube HLS: HTTP 502');
      }
      return stream;
    },
  });
  assert.equal(res.provider, 'soundcloud');
  assert.equal(res.providerId, '556');
  assert.ok(api.calls.some((c) => c.fn === 'ytAltHls'));
}

// Once yt-hls has failed, proxy HLS is skipped together with the legacy
// Invidious HLS candidate.
{
  const scCand = { provider: 'soundcloud', providerId: '333', title: 'Song', artist: 'Artist', durationSec: 180 };
  const api = fakeApi({
    ytProxyHls: () => {
      api.calls.push({ fn: 'ytProxyHls' });
      return { url: 'https://proxy.test/yt/hls?id=mkVid123456', protocol: 'hls' };
    },
    scSearch: async (q, limit) => {
      api.calls.push({ fn: 'scSearch', q, limit });
      return [scCand];
    },
  });
  const track = {
    id: 'online:youtube:mkVid123456',
    source: 'youtube',
    sourceKey: 'mkVid123456',
    title: 'Song',
    artist: 'Artist',
  };
  const res = await resolveTrackStream(api, track, { preferHls: true, skip: ['yt-hls'] });
  assert.equal(res.provider, 'soundcloud');
  assert.ok(!api.calls.some((c) => c.fn === 'ytProxyHls'));
}

// If one proxy origin is bot-checked by YouTube, the next configured proxy
// origin is probed and used for HLS.
{
  const probed = [];
  const api = fakeApi({
    ytProxyHlsCandidates: (id) => [
      { url: `https://proxy-a.test/yt/hls?id=${id}`, protocol: 'hls', ytKind: 'hls' },
      { url: `https://proxy-b.test/yt/hls?id=${id}`, protocol: 'hls', ytKind: 'hls' },
    ],
  });
  const track = {
    id: 'online:youtube:kJQP7kiw5Fk',
    source: 'youtube',
    sourceKey: 'kJQP7kiw5Fk',
    title: 'Despacito',
    artist: 'Luis Fonsi',
  };
  const res = await resolveTrackStream(api, track, {
    preferHls: true,
    probe: async (stream) => {
      probed.push(stream.url);
      if (stream.url.includes('proxy-a.test')) throw new Error('YouTube HLS: HTTP 502');
      return stream;
    },
  });
  assert.equal(res.provider, 'youtube');
  assert.equal(res.stream.url, 'https://proxy-b.test/yt/hls?id=kJQP7kiw5Fk');
  assert.deepEqual(probed, [
    'https://proxy-a.test/yt/hls?id=kJQP7kiw5Fk',
    'https://proxy-b.test/yt/hls?id=kJQP7kiw5Fk',
  ]);
}

// Distinct HLS skip tokens: a failed public alt HLS must not disable the
// proxy HLS candidate (and vice versa).
{
  const api = fakeApi({
    ytProxyHls: (id) => {
      api.calls.push({ fn: 'ytProxyHls', id });
      return { url: `https://proxy.test/yt/hls?id=${id}`, protocol: 'hls', ytKind: 'proxy-hls' };
    },
    ytAltHls: async (id) => {
      api.calls.push({ fn: 'ytAltHls', id });
      return { url: 'https://yt.example/hls/alt.m3u8', protocol: 'hls', ytKind: 'alt-hls' };
    },
  });
  const track = {
    id: 'online:youtube:kJQP7kiw5Fk',
    source: 'youtube',
    sourceKey: 'kJQP7kiw5Fk',
    title: 'Despacito',
    artist: 'Luis Fonsi',
  };
  const alt = await resolveTrackStream(api, track, {
    preferHls: true,
    skip: ['yt-proxy-hls'],
    probe: async (stream) => stream,
  });
  assert.equal(alt.stream.ytKind, 'alt-hls');
  assert.ok(!api.calls.some((c) => c.fn === 'ytProxyHls'));

  api.calls.length = 0;
  const proxy = await resolveTrackStream(api, track, {
    preferHls: true,
    skip: ['yt-alt-hls'],
    probe: async (stream) => stream,
  });
  assert.equal(proxy.stream.ytKind, 'proxy-hls');
  assert.ok(!api.calls.some((c) => c.fn === 'ytAltHls'));
}

// Mobile YouTube: the synchronous unverified direct URL is not returned
// inside the tap; every direct mirror is probed in parallel with the Worker
// and API candidates, and the first playable one wins with its own stall cap.
{
  const probed = [];
  const api = fakeApi({
    ytAltDirect: (id) => ({
      url: `https://sync-direct.test/${id}`,
      protocol: 'http',
      ytKind: 'direct',
    }),
    ytAltDirectCandidates: (id) =>
      ['a', 'b', 'c'].map((host) => ({
        url: `https://${host}.test/latest_version?id=${id}&itag=140`,
        protocol: 'http',
        ytKind: 'direct',
        stallMs: 4500,
      })),
  });
  const track = {
    id: 'online:youtube:kJQP7kiw5Fk',
    source: 'youtube',
    sourceKey: 'kJQP7kiw5Fk',
    title: 'Despacito',
    artist: 'Luis Fonsi',
  };
  const res = await resolveTrackStream(api, track, {
    mobile: true,
    skip: ['yt-alt', 'yt-worker'],
    probe: async (stream) => {
      probed.push(stream.url);
      if (stream.url.includes('//a.test/')) throw new Error('blackholed');
      return stream;
    },
  });
  assert.equal(res.provider, 'youtube');
  assert.equal(res.stream.url, 'https://b.test/latest_version?id=kJQP7kiw5Fk&itag=140');
  assert.equal(res.stream.ytKind, 'direct');
  assert.equal(res.stream.stallMs, 4500);
  assert.ok(!probed.includes('https://sync-direct.test/kJQP7kiw5Fk'));
  assert.deepEqual(
    probed.filter((u) => u.includes('.test/latest_version')).sort(),
    [
      'https://a.test/latest_version?id=kJQP7kiw5Fk&itag=140',
      'https://b.test/latest_version?id=kJQP7kiw5Fk&itag=140',
      'https://c.test/latest_version?id=kJQP7kiw5Fk&itag=140',
    ]
  );
  assert.ok(!api.calls.some((c) => c.fn === 'scSearch' || c.fn === 'ytStream'));
}

assert.equal(ytKindSkipToken('hls'), 'yt-hls');
assert.equal(ytKindSkipToken('proxy-hls'), 'yt-proxy-hls');
assert.equal(ytKindSkipToken('alt-hls'), 'yt-alt-hls');
assert.equal(ytKindSkipToken('direct'), 'yt-direct');
assert.equal(ytKindSkipToken('api'), 'yt-alt');
assert.equal(ytKindSkipToken('worker'), 'yt-worker');

// Background-safe HLS preference: the public companion relay is not even
// launched while the Worker /yt/hls probe can still answer, because iOS
// suspends the service worker relay when the screen locks while the Worker
// playlist/segments keep playing in AVPlayer.
{
  const scCand = { provider: 'soundcloud', providerId: '777', title: 'Song', artist: 'Artist', durationSec: 180 };
  const api = fakeApi({
    ytProxyHls: (id) => {
      api.calls.push({ fn: 'ytProxyHls', id });
      return { url: `https://proxy.test/yt/hls?id=${id}`, protocol: 'hls', ytKind: 'proxy-hls' };
    },
    ytAltHls: async (id) => {
      api.calls.push({ fn: 'ytAltHls', id });
      return { url: 'https://yt.example/hls/audio.m3u8', protocol: 'hls', ytKind: 'alt-hls' };
    },
    scSearch: async (q, limit) => {
      api.calls.push({ fn: 'scSearch', q, limit });
      return [scCand];
    },
  });
  const track = {
    id: 'online:youtube:kJQP7kiw5Fk',
    source: 'youtube',
    sourceKey: 'kJQP7kiw5Fk',
    title: 'Despacito',
    artist: 'Luis Fonsi',
  };
  const res = await resolveTrackStream(api, track, {
    preferHls: true,
    // Cold Worker extraction takes longer than the old hedge timer; it still wins.
    probe: async (stream) => {
      if (String(stream.url).includes('/yt/hls')) await new Promise((r) => setTimeout(r, 1120));
      return stream;
    },
  });
  assert.equal(res.provider, 'youtube');
  assert.equal(res.stream.ytKind, 'proxy-hls');
  assert.equal(res.stream.url, 'https://proxy.test/yt/hls?id=kJQP7kiw5Fk');
  assert.ok(!api.calls.some((c) => c.fn === 'ytAltHls'), 'public relay never launched');
  assert.ok(!api.calls.some((c) => c.fn === 'scSearch'), 'no SoundCloud fallback needed');
}

// A slow Worker answer (well past the hedge timer) still wins over the public
// companion relay: the relay goes through the service worker that iOS stops
// once the app is hidden, which breaks lock-screen playback of YouTube tracks.
{
  const api = fakeApi({
    ytProxyHls: (id) => {
      api.calls.push({ fn: 'ytProxyHls', id });
      return { url: `https://proxy.test/yt/hls?id=${id}`, protocol: 'hls', ytKind: 'proxy-hls' };
    },
    ytAltHls: async (id) => {
      api.calls.push({ fn: 'ytAltHls', id });
      return { url: 'https://yt.example/hls/audio.m3u8', protocol: 'hls', ytKind: 'alt-hls' };
    },
  });
  const track = {
    id: 'online:youtube:slowHLS1234',
    source: 'youtube',
    sourceKey: 'slowHLS1234',
    title: 'Song',
    artist: 'Artist',
  };
  const res = await resolveTrackStream(api, track, {
    preferHls: true,
    // Worker extraction takes 2.6 s; the public fallback is already resolved.
    probe: async (stream) => {
      if (String(stream.url).includes('/yt/hls')) await new Promise((r) => setTimeout(r, 2600));
      return stream;
    },
  });
  assert.equal(res.provider, 'youtube');
  assert.equal(res.stream.ytKind, 'proxy-hls');
  assert.equal(res.stream.url, 'https://proxy.test/yt/hls?id=slowHLS1234');
}

// The self-hosted VPS stays a last-resort HLS candidate: Cloudflare origins
// answer the new per-segment playlist first even when the VPS is cached as the
// fastest active base with an older relay build.
{
  const api = new Api(() => 'https://45.87.245.127.sslip.io/api');
  api.activeBase = 'https://45.87.245.127.sslip.io/api';
  api.proxyStats = {};
  const cands = api.ytProxyHlsCandidates('kJQP7kiw5Fk');
  assert.ok(cands.length >= 4);
  assert.ok(cands.slice(0, 3).every((s) => !/sslip\.io/i.test(s.url)));
  assert.match(cands[cands.length - 1].url, /sslip\.io/i);
  assert.match(cands[cands.length - 1].url, /\/yt\/hls\.m3u8\?id=kJQP7kiw5Fk$/);
}

console.log('yt-hls.test.mjs: PASS');
