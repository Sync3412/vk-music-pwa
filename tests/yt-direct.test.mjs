import assert from 'node:assert/strict';
import { Api } from '../js/api.js';
import { resolveTrackStream, resolveCatalogTrack, ytKindSkipToken } from '../js/resolver.js';

const jsonResponse = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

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

// Api.ytAltDirect is a synthetic URL builder: one latest_version redirect hop
// to a signed AAC stream, no metadata request, no CORS.
{
  const api = new Api(() => 'https://proxy.test');
  const stream = api.ytAltDirect('kJQP7kiw5Fk');
  assert.equal(
    stream.url,
    'https://invi.susurrando.com/latest_version?id=kJQP7kiw5Fk&itag=140&local=true'
  );
  assert.equal(stream.protocol, 'http');
  assert.equal(stream.mimeType, 'audio/mp4; codecs="mp4a.40.2"');
  assert.equal(stream.alt, 'invidious');
  assert.equal(stream.ytKind, 'direct');
  assert.throws(() => api.ytAltDirect('bad id!'), /YouTube id/);
}

// Api.ytAltStream races the public mirrors and retries a mirror that fails
// fast (a 500 or an empty formats list is common) so the first healthy answer
// wins without waiting on a blocked host.
{
  const api = new Api(() => 'https://proxy.test');
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    if (calls === 1) return jsonResponse({ error: 'temporary' }, 500);
    return jsonResponse({
      adaptiveFormats: [
        { itag: 140, type: 'audio/mp4; codecs="mp4a.40.2"', bitrate: '130000', url: 'https://yt.example/videoplayback?itag=140' },
      ],
    });
  };
  try {
    const stream = await api.ytAltStream('kJQP7kiw5Fk');
    assert.equal(stream.url, 'https://yt.example/videoplayback?itag=140');
    assert.ok(calls >= 2, 'the failed mirror is retried / other mirrors are raced');
  } finally {
    globalThis.fetch = original;
  }
}

// Online YouTube track on desktop without VPN: the unverified direct mirror
// is probed instead of returned instantly. When that public host is blocked,
// the Worker /yt/stream (or Invidious API) wins the race and playback works.
{
  const api = fakeApi({
    ytAltDirect: (id) => ({ url: `https://direct.test/latest_version?id=${id}&itag=140`, protocol: 'http', alt: 'invidious', ytKind: 'direct' }),
    ytAltStream: async () => {
      api.calls.push({ fn: 'ytAltStream' });
      throw new Error('YouTube (резерв): сеть недоступна');
    },
  });
  const track = {
    id: 'online:youtube:kJQP7kiw5Fk',
    source: 'youtube',
    sourceKey: 'kJQP7kiw5Fk',
    title: 'Despacito',
    artist: 'Luis Fonsi',
    durationMs: 282000,
  };
  const probed = [];
  const res = await resolveTrackStream(api, track, {
    probe: async (stream) => {
      probed.push(stream.url);
      if (stream.url.startsWith('https://direct.test/')) throw new Error('public mirror blocked');
      return stream;
    },
  });
  assert.equal(res.provider, 'youtube');
  assert.equal(res.providerId, 'kJQP7kiw5Fk');
  assert.equal(res.stream.url, 'https://proxy.test/yt/stream?id=kJQP7kiw5Fk');
  assert.equal(res.stream.ytKind, 'worker');
  assert.equal(res.stream.embed, undefined);
  assert.ok(probed.includes('https://direct.test/latest_version?id=kJQP7kiw5Fk&itag=140'));
  assert.ok(probed.includes('https://proxy.test/yt/stream?id=kJQP7kiw5Fk'));
  assert.ok(api.calls.some((c) => c.fn === 'ytAltStream'));
  assert.ok(!api.calls.some((c) => c.fn === 'scSearch'));
}

// Online YouTube track: a reachable public Invidious API can return a blocked
// googlevideo URL. The API result is probed too, so it cannot win the race with
// a dead audio URL while the Worker stream is healthy.
{
  const api = fakeApi({
    ytAltDirect: (id) => ({ url: `https://direct.test/${id}`, protocol: 'http', ytKind: 'direct' }),
    ytAltStream: async () => {
      api.calls.push({ fn: 'ytAltStream' });
      return { url: 'https://api-audio.test/dead', protocol: 'http' };
    },
  });
  const track = {
    id: 'online:youtube:kJQP7kiw5Fk',
    source: 'youtube',
    sourceKey: 'kJQP7kiw5Fk',
    title: 'Despacito',
    artist: 'Luis Fonsi',
  };
  const probed = [];
  const res = await resolveTrackStream(api, track, {
    probe: async (stream) => {
      probed.push(stream.url);
      if (stream.url.includes('direct.test') || stream.url.includes('api-audio.test')) {
        throw new Error('public mirror blocked');
      }
      return stream;
    },
  });
  assert.equal(res.provider, 'youtube');
  assert.equal(res.stream.url, 'https://proxy.test/yt/stream?id=kJQP7kiw5Fk');
  assert.equal(res.stream.ytKind, 'worker');
  assert.ok(probed.includes('https://direct.test/kJQP7kiw5Fk'));
  assert.ok(probed.includes('https://api-audio.test/dead'));
  assert.ok(probed.includes('https://proxy.test/yt/stream?id=kJQP7kiw5Fk'));
}

// Online YouTube track: a reachable direct mirror still plays natively after
// passing the probe, even while the other native candidates race beside it.
{
  const api = fakeApi({
    ytAltDirect: (id) => ({ url: `https://direct.test/latest_version?id=${id}&itag=140`, protocol: 'http', alt: 'invidious', ytKind: 'direct' }),
    ytAltStream: async () => {
      api.calls.push({ fn: 'ytAltStream' });
      throw new Error('YouTube (резерв): HTTP 503');
    },
  });
  const track = {
    id: 'online:youtube:kJQP7kiw5Fk',
    source: 'youtube',
    sourceKey: 'kJQP7kiw5Fk',
    title: 'Despacito',
    artist: 'Luis Fonsi',
  };
  const probed = [];
  const res = await resolveTrackStream(api, track, {
    probe: async (stream) => {
      probed.push(stream.url);
      if (stream.url.includes('/yt/stream')) throw new Error('worker bot-checked');
      return stream;
    },
  });
  assert.equal(res.provider, 'youtube');
  assert.equal(res.providerId, 'kJQP7kiw5Fk');
  assert.equal(res.stream.url, 'https://direct.test/latest_version?id=kJQP7kiw5Fk&itag=140');
  assert.equal(res.stream.ytKind, 'direct');
  assert.equal(res.fromAlt, true);
  assert.equal(res.stream.embed, undefined);
  assert.ok(probed.includes('https://direct.test/latest_version?id=kJQP7kiw5Fk&itag=140'));
}

// Online YouTube track retry: when the direct candidate is already marked
// failed, the Invidious API pick races the probed proxy stream and wins.
{
  const api = fakeApi({
    ytAltDirect: (id) => ({ url: `https://direct.test/${id}`, protocol: 'http', ytKind: 'direct' }),
    ytAltStream: async (id) => {
      api.calls.push({ fn: 'ytAltStream', id });
      return { url: `https://alt.test/${id}`, protocol: 'http' };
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
    skip: ['yt-direct'],
    probe: async (stream) => {
      if (stream.url.includes('/yt/stream')) throw new Error('YouTube stream HTTP 502');
      return stream;
    },
  });
  assert.equal(res.provider, 'youtube');
  assert.equal(res.stream.url, 'https://alt.test/kJQP7kiw5Fk');
  assert.equal(res.stream.ytKind, 'api');
  assert.equal(res.fromAlt, true);
  assert.ok(api.calls.some((c) => c.fn === 'ytAltStream'));
  assert.ok(api.calls.some((c) => c.fn === 'ytStream'));
  assert.ok(!api.calls.some((c) => c.fn === 'scSearch'));
}

// Online YouTube track retry: with direct and API picks skipped, a healthy
// proxy stream still plays the real YouTube audio.
{
  const api = fakeApi({
    ytAltDirect: (id) => ({ url: `https://direct.test/${id}`, protocol: 'http', ytKind: 'direct' }),
    ytAltStream: async () => {
      throw new Error('YouTube (резерв): HTTP 503');
    },
  });
  const track = {
    id: 'online:youtube:goodVidId1',
    source: 'youtube',
    sourceKey: 'goodVidId1',
    title: 'Song',
    artist: 'Artist',
  };
  const res = await resolveTrackStream(api, track, {
    skip: ['yt-direct', 'yt-alt'],
    probe: async (stream) => stream,
  });
  assert.equal(res.provider, 'youtube');
  assert.equal(res.stream.url, 'https://proxy.test/yt/stream?id=goodVidId1');
  assert.equal(res.stream.ytKind, 'worker');
  assert.equal(res.stream.embed, undefined);
  assert.ok(!api.calls.some((c) => c.fn === 'scSearch'));
}

// Online YouTube track retry: once every native YouTube candidate is skipped,
// the resolver falls back to the SoundCloud cover match.
{
  const scCand = { provider: 'soundcloud', providerId: '909', title: 'Song A B', artist: 'X Y', durationSec: 200 };
  const api = fakeApi({
    ytAltDirect: (id) => ({ url: `https://direct.test/${id}`, protocol: 'http', ytKind: 'direct' }),
    ytAltStream: async () => ({ url: 'https://alt.test/audio', protocol: 'http' }),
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
  const res = await resolveTrackStream(api, track, {
    skip: ['yt-direct', 'yt-alt', 'yt-worker'],
    probe: async (stream) => stream,
  });
  assert.equal(res.provider, 'soundcloud');
  assert.equal(res.providerId, '909');
  assert.equal(res.stream.url, 'https://sc.test/909');
  assert.ok(!api.calls.some((c) => c.fn === 'ytStream'));
}

// Catalog track matched on YouTube: a blocked direct mirror now falls through
// to the probed proxy stream instead of handing <audio> a dead public URL.
{
  const ytCand = { provider: 'youtube', providerId: 'kJQP7kiw5Fk', title: 'Song A', artist: 'Artist', durationSec: 148 };
  const api = fakeApi({
    ytSearch: async (q, limit) => {
      api.calls.push({ fn: 'ytSearch', q, limit });
      return [ytCand];
    },
    ytAltDirect: (id) => ({ url: `https://direct.test/${id}`, protocol: 'http', ytKind: 'direct' }),
  });
  const track = { id: 'vk:7', source: 'vk', title: 'Song A', artist: 'Artist', durationMs: 148000 };
  const probed = [];
  const res = await resolveCatalogTrack(api, track, {
    probe: async (stream) => {
      probed.push(stream.url);
      if (stream.url.startsWith('https://direct.test/')) throw new Error('direct blocked');
      return stream;
    },
  });
  assert.equal(res.provider, 'youtube');
  assert.equal(res.providerId, 'kJQP7kiw5Fk');
  assert.equal(res.stream.url, 'https://proxy.test/yt/stream?id=kJQP7kiw5Fk');
  assert.equal(res.stream.ytKind, 'worker');
  assert.ok(probed.includes('https://direct.test/kJQP7kiw5Fk'));
  assert.ok(probed.includes('https://proxy.test/yt/stream?id=kJQP7kiw5Fk'));
  assert.ok(api.calls.some((c) => c.fn === 'ytStream'));
}

// Catalog track with a cached YouTube sourceMap entry: the direct mirror races
// the proxy stream, passes the probe, and keeps the cache metadata.
{
  const api = fakeApi({
    ytAltDirect: (id) => ({ url: `https://direct.test/${id}`, protocol: 'http', ytKind: 'direct' }),
  });
  const track = { id: 'vk:8', source: 'vk', title: 'T', artist: 'A', durationMs: 120000 };
  const res = await resolveCatalogTrack(api, track, {
    sourceMap: { 'vk:8': { provider: 'youtube', providerId: 'kJQP7kiw5Fk', score: 0.9, matchTitle: 'T', matchArtist: 'A' } },
    probe: async (stream) => {
      if (stream.url.includes('/yt/stream')) throw new Error('worker bot-checked');
      return stream;
    },
  });
  assert.equal(res.provider, 'youtube');
  assert.equal(res.providerId, 'kJQP7kiw5Fk');
  assert.equal(res.fromSourceMap, true);
  assert.equal(res.fromAlt, true);
  assert.equal(res.stream.url, 'https://direct.test/kJQP7kiw5Fk');
  assert.equal(res.stream.ytKind, 'direct');
  assert.ok(api.calls.some((c) => c.fn === 'ytStream'));
}

assert.equal(ytKindSkipToken('direct'), 'yt-direct');
assert.equal(ytKindSkipToken('api'), 'yt-alt');
assert.equal(ytKindSkipToken('worker'), 'yt-worker');
assert.equal(ytKindSkipToken(''), '');

console.log('yt-direct.test.mjs: PASS');
