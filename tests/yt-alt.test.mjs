import assert from 'node:assert/strict';
import { Api } from '../js/api.js';
import { resolveTrackStream, resolveCatalogTrack } from '../js/resolver.js';

const jsonResponse = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

function fakeApi(overrides = {}) {
  return {
    scSearch: async () => [],
    ytSearch: async () => [],
    scStream: async (id) => ({ url: `https://sc.test/${id}`, protocol: 'hls' }),
    ytStream: (id) => ({ url: `https://proxy.test/yt/stream?id=${id}`, protocol: 'http' }),
    ...overrides,
  };
}

// Api.ytAltStream parses Invidious formats, prefers AAC/mp4, and builds a
// native progressive audio stream URL.
{
  const api = new Api(() => 'https://proxy.test');
  let seenUrl = '';
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    seenUrl = String(url);
    return jsonResponse({
      title: 'Song',
      adaptiveFormats: [
        { itag: 251, type: 'audio/webm; codecs="opus"', bitrate: 150000, url: 'https://yt.example/videoplayback?itag=251' },
        { itag: 139, type: 'audio/mp4; codecs="mp4a.40.5"', bitrate: 48000, url: 'https://yt.example/videoplayback?itag=139' },
        { itag: 140, type: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 130000, url: 'https://yt.example/videoplayback?itag=140' },
        { itag: 137, type: 'video/mp4; codecs="avc1"', bitrate: 4000000, url: 'https://yt.example/videoplayback?itag=137' },
      ],
    });
  };
  try {
    const stream = await api.ytAltStream('kJQP7kiw5Fk');
    assert.equal(stream.url, 'https://yt.example/videoplayback?itag=140');
    assert.equal(stream.protocol, 'http');
    assert.equal(stream.mimeType, 'audio/mp4; codecs="mp4a.40.2"');
    assert.match(seenUrl, /\/api\/v1\/videos\/kJQP7kiw5Fk\?/);
    assert.match(seenUrl, /local=true/);
  } finally {
    globalThis.fetch = original;
  }
  await assert.rejects(() => api.ytAltStream('bad id!'), /YouTube/);
}

// Invidious error/empty payloads fail closed.
{
  const api = new Api(() => 'https://proxy.test');
  const original = globalThis.fetch;
  globalThis.fetch = async () => jsonResponse({ error: 'This helps protect our community' });
  try {
    await assert.rejects(() => api.ytAltStream('kJQP7kiw5Fk'), /YouTube/);
  } finally {
    globalThis.fetch = original;
  }
  globalThis.fetch = async () => jsonResponse({ adaptiveFormats: [] });
  try {
    await assert.rejects(() => api.ytAltStream('kJQP7kiw5Fk'), /YouTube/);
  } finally {
    globalThis.fetch = original;
  }
}

// Online YouTube track: bot-checked proxy probe and pending SoundCloud search
// lose to the direct native audio fallback.
{
  const scPending = new Promise(() => {});
  let altCalls = 0;
  const api = fakeApi({
    scSearch: () => scPending,
    ytAltStream: async (id) => {
      altCalls++;
      assert.equal(id, 'kJQP7kiw5Fk');
      return { url: 'https://yt.example/audio?id=1', protocol: 'http' };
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
  const res = await resolveTrackStream(api, track, {
    probe: async (stream) => {
      if (stream.url.includes('/yt/stream')) throw new Error('YouTube stream HTTP 502');
      return stream;
    },
  });
  assert.equal(altCalls, 1);
  assert.equal(res.provider, 'youtube');
  assert.equal(res.providerId, 'kJQP7kiw5Fk');
  assert.equal(res.stream.embed, undefined);
  assert.equal(res.stream.url, 'https://yt.example/audio?id=1');
  assert.equal(res.fromAlt, true);
}

// Online YouTube track: when the direct fallback also fails, the embed result
// carries the fallback error alongside the proxy/SoundCloud errors.
{
  const api = fakeApi({
    scSearch: async () => [],
    ytAltStream: async () => {
      throw new Error('YouTube (резерв): HTTP 503');
    },
  });
  const track = {
    id: 'online:youtube:badVidId11',
    source: 'youtube',
    sourceKey: 'badVidId11',
    title: 'Track',
    artist: 'Artist',
  };
  const res = await resolveTrackStream(api, track, {
    probe: async (stream) => {
      if (stream.url.includes('/yt/stream')) throw new Error('YouTube stream HTTP 502');
      return stream;
    },
  });
  assert.equal(res.provider, 'youtube');
  assert.equal(res.stream.embed, true);
  assert.ok(res.providerErrors.some((line) => String(line).includes('резерв')));
}

// Catalog track: YouTube search match whose proxy stream is bot-checked gets
// native audio from the direct fallback instead of the iframe embed.
{
  let altCalls = 0;
  const ytCand = {
    provider: 'youtube',
    providerId: 'kJQP7kiw5Fk',
    title: 'Song A',
    artist: 'Artist',
    durationSec: 148,
  };
  const api = fakeApi({
    ytSearch: async () => [ytCand],
    ytAltStream: async (id) => {
      altCalls++;
      assert.equal(id, 'kJQP7kiw5Fk');
      return { url: 'https://yt.example/audio?id=2', protocol: 'http' };
    },
  });
  const track = { id: 'vk:7', source: 'vk', title: 'Song A', artist: 'Artist', durationMs: 148000 };
  const res = await resolveCatalogTrack(api, track, {
    probe: async (stream) => {
      if (stream.url.includes('/yt/stream')) throw new Error('YouTube stream HTTP 502');
      return stream;
    },
  });
  assert.equal(altCalls, 1);
  assert.equal(res.provider, 'youtube');
  assert.equal(res.providerId, 'kJQP7kiw5Fk');
  assert.equal(res.stream.embed, undefined);
  assert.equal(res.stream.url, 'https://yt.example/audio?id=2');
  assert.equal(res.fromAlt, true);
}

// Catalog track with a cached YouTube sourceMap entry still gets native audio
// when the proxy stream fails, without dropping the cache metadata.
{
  const api = fakeApi({
    ytStream: () => {
      throw new Error('YouTube stream HTTP 502');
    },
    ytAltStream: async () => ({ url: 'https://yt.example/audio?id=3', protocol: 'http' }),
  });
  const track = { id: 'vk:8', source: 'vk', title: 'T', artist: 'A', durationMs: 120000 };
  const res = await resolveCatalogTrack(api, track, {
    sourceMap: {
      'vk:8': {
        provider: 'youtube',
        providerId: 'kJQP7kiw5Fk',
        score: 0.9,
        matchTitle: 'T',
        matchArtist: 'A',
      },
    },
    probe: async (stream) => stream,
  });
  assert.equal(res.provider, 'youtube');
  assert.equal(res.providerId, 'kJQP7kiw5Fk');
  assert.equal(res.fromSourceMap, true);
  assert.equal(res.fromAlt, true);
  assert.equal(res.stream.url, 'https://yt.example/audio?id=3');
  assert.equal(res.stream.embed, undefined);
}

console.log('yt-alt.test.mjs: PASS');
