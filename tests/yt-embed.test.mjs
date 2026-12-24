import assert from 'node:assert/strict';
import { resolveTrackStream, resolveCatalogTrack, probeStream } from '../js/resolver.js';

function baseApi(overrides = {}) {
  const calls = [];
  const api = {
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
  return { api, calls };
}

const botCheck = async (stream) => {
  if (stream.url.includes('/yt/stream')) {
    throw new Error('YouTube stream: YouTube: не удалось получить аудио (ANDROID: LOGIN_REQUIRED)');
  }
  return stream;
};

// Online YouTube track: the proxy's /yt/stream is bot-checked and SoundCloud
// has no match. The exact video is returned as an embed instead of throwing.
{
  const { api, calls } = baseApi();
  const probed = [];
  const probe = async (stream) => {
    probed.push(stream.url);
    return botCheck(stream);
  };
  const track = {
    id: 'online:youtube:xKpzH5bxYsk',
    source: 'youtube',
    sourceKey: 'xKpzH5bxYsk',
    title: 'Track X',
    artist: 'Artist',
    durationSec: 180,
  };
  const res = await resolveTrackStream(api, track, { probe });
  assert.equal(res.provider, 'youtube');
  assert.equal(res.providerId, 'xKpzH5bxYsk');
  assert.equal(res.stream.embed, true);
  assert.equal(res.stream.videoId, 'xKpzH5bxYsk');
  assert.equal(res.stream.url, '');
  assert.equal(res.fromSourceMap, false);
  assert.deepEqual(probed, ['https://proxy.test/yt/stream?id=xKpzH5bxYsk']);
  assert.deepEqual(
    calls.map((c) => c.fn),
    ['ytStream', 'scSearch', 'scSearch']
  );
}

// Online YouTube track: same proxy failure, but SoundCloud has a good match.
// Cross-provider fallback still wins over the embed.
{
  const scCand = { provider: 'soundcloud', providerId: '808', title: 'Track X', artist: 'Artist', durationSec: 180 };
  const { api, calls } = baseApi({
    scSearch: async () => {
      calls.push({ fn: 'scSearch' });
      return [scCand];
    },
    scStream: async (id) => {
      calls.push({ fn: 'scStream', id });
      return { url: `https://sc.test/${id}`, protocol: 'hls' };
    },
  });
  const track = { id: 'online:youtube:badVidId11', source: 'youtube', sourceKey: 'badVidId11', title: 'Track X', artist: 'Artist' };
  const res = await resolveTrackStream(api, track, { probe: botCheck });
  assert.equal(res.provider, 'soundcloud');
  assert.equal(res.providerId, '808');
  assert.equal(res.stream.embed, undefined);
  assert.equal(res.stream.url, 'https://sc.test/808');
  assert.deepEqual(
    calls.map((c) => c.fn),
    ['ytStream', 'scSearch', 'scSearch', 'scStream']
  );
}

// Catalog track with no SoundCloud match: YouTube search matches the right
// video, its direct stream fails, and the embed candidate is returned.
{
  const ytCand = { provider: 'youtube', providerId: 'dQw4w9WgXcQ', title: 'Актриса', artist: 'Платина', durationSec: 148 };
  const { api, calls } = baseApi({
    ytSearch: async () => {
      calls.push({ fn: 'ytSearch' });
      return [ytCand];
    },
  });
  const probed = [];
  const track = { id: 'vk:6', source: 'vk', title: 'Актриса', artist: 'Платина', durationMs: 148000 };
  const res = await resolveTrackStream(api, track, {
    probe: async (stream) => {
      probed.push(stream.url);
      return botCheck(stream);
    },
  });
  assert.equal(res.provider, 'youtube');
  assert.equal(res.providerId, 'dQw4w9WgXcQ');
  assert.equal(res.stream.embed, true);
  assert.equal(res.stream.videoId, 'dQw4w9WgXcQ');
  assert.ok(res.score >= 0.7);
  assert.deepEqual(probed, ['https://proxy.test/yt/stream?id=dQw4w9WgXcQ']);
  assert.deepEqual(
    calls.map((c) => c.fn),
    ['scSearch', 'scSearch', 'ytSearch', 'ytStream']
  );
  assert.ok(res.providerErrors.some((line) => line.includes('LOGIN_REQUIRED')));
}

// Explicitly forced SoundCloud preference: no YouTube embed bypass.
{
  const ytCand = { provider: 'youtube', providerId: 'dQw4w9WgXcQ', title: 'Актриса', artist: 'Платина', durationSec: 148 };
  const { api, calls } = baseApi({
    ytSearch: async () => {
      calls.push({ fn: 'ytSearch' });
      return [ytCand];
    },
  });
  const track = { id: 'vk:6', source: 'vk', title: 'Актриса', artist: 'Платина', durationMs: 148000 };
  await assert.rejects(
    () => resolveCatalogTrack(api, track, { preferredSource: 'soundcloud', probe: botCheck }),
    /выбранном источнике SoundCloud/
  );
  assert.deepEqual(
    calls.map((c) => c.fn),
    ['scSearch', 'scSearch']
  );
}

// YouTube already marked as failed/skipped: do not silently route back into
// the embed, let the resolver report failure.
{
  const ytCand = { provider: 'youtube', providerId: 'dQw4w9WgXcQ', title: 'Актриса', artist: 'Платина', durationSec: 148 };
  const { api } = baseApi({
    ytSearch: async () => [ytCand],
  });
  const track = { id: 'vk:6', source: 'vk', title: 'Актриса', artist: 'Платина', durationMs: 148000 };
  await assert.rejects(
    () => resolveTrackStream(api, track, { skip: ['youtube'], probe: botCheck }),
    /Трек не найден/
  );

  // Online YouTube with youtube skipped and no SoundCloud fallback.
  const online = { id: 'online:youtube:badVidId11', source: 'youtube', sourceKey: 'badVidId11', title: 'Track X', artist: 'Artist' };
  await assert.rejects(() => resolveTrackStream(api, online, { skip: ['youtube'], probe: botCheck }), /Трек не найден/);
}

// Cached YouTube match from sourceMap fails direct probe and the fresh
// YouTube search finds nothing: the cached video id becomes the embed.
{
  const { api, calls } = baseApi();
  const track = { id: 'vk:7', source: 'vk', title: 'Актриса', artist: 'Платина', durationMs: 148000 };
  const res = await resolveTrackStream(api, track, {
    sourceMap: { 'vk:7': { provider: 'youtube', providerId: 'cachedVid42', score: 0.91, matchTitle: 'Актриса', matchArtist: 'Платина' } },
    probe: botCheck,
  });
  assert.equal(res.provider, 'youtube');
  assert.equal(res.providerId, 'cachedVid42');
  assert.equal(res.stream.embed, true);
  assert.deepEqual(
    calls.map((c) => c.fn),
    ['ytStream', 'scSearch', 'scSearch', 'ytSearch']
  );
}

// detect bot-check text surfaced by real probeStream
{
  const failFetch = async () =>
    new Response(JSON.stringify({ error: 'YouTube: не удалось получить аудио (ANDROID: LOGIN_REQUIRED)' }), {
      status: 502,
      headers: { 'content-type': 'application/json' },
    });
  await assert.rejects(
    () => probeStream({ url: 'https://proxy.test/yt/stream?id=x' }, { fetchImpl: failFetch }),
    /LOGIN_REQUIRED/
  );
}

console.log('yt-embed.test.mjs: PASS');
