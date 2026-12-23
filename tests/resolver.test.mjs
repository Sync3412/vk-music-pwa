import assert from 'node:assert/strict';
import {
  createInternetSearch,
  resolveTrackStream,
  resolveCatalogTrack,
  isOnlineTrack,
  SC_THRESHOLD,
  YT_THRESHOLD,
} from '../js/resolver.js';

function fakeApi(overrides = {}) {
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

assert.equal(SC_THRESHOLD, 0.72);
assert.equal(YT_THRESHOLD, 0.7);

// Parallel search combines both providers, normalizes query and caches for 2 minutes
{
  let clock = 1000;
  const scTrack = { provider: 'soundcloud', providerId: '101', title: 'Track', artist: 'Artist', durationSec: 180 };
  const ytTrack = { provider: 'youtube', providerId: 'dQw4w9WgXcQ', title: 'Track YT', artist: 'Artist', durationSec: 200 };
  const { api, calls } = fakeApi({
    scSearch: async (q, limit) => {
      calls.push({ fn: 'scSearch', q, limit });
      return [scTrack];
    },
    ytSearch: async (q, limit) => {
      calls.push({ fn: 'ytSearch', q, limit });
      return [ytTrack];
    },
  });
  const search = createInternetSearch(api, { now: () => clock });
  const first = await search('  Rick   Astley ');
  assert.equal(first.query, 'Rick Astley');
  assert.equal(first.soundcloud.length, 1);
  assert.equal(first.youtube.length, 1);
  assert.deepEqual(first.errors, {});
  assert.equal(first.cached, false);
  assert.deepEqual(
    calls.map((c) => c.fn),
    ['scSearch', 'ytSearch']
  );
  assert.equal(calls[0].limit, 20);
  assert.equal(calls[0].q, 'Rick Astley');

  clock += 60000;
  const cached = await search('rick astley');
  assert.equal(cached.cached, true);
  assert.equal(cached.ms, 0);
  assert.equal(calls.length, 2);

  clock += 61000;
  await search('rick astley');
  assert.equal(calls.length, 4);
}

// One provider failing still returns the other and records the error
{
  const { api } = fakeApi({
    scSearch: async () => {
      throw new Error('SC down');
    },
    ytSearch: async () => [{ provider: 'youtube', providerId: 'abc', title: 'T', artist: 'A', durationSec: 10 }],
  });
  const search = createInternetSearch(api);
  const res = await search('query');
  assert.equal(res.soundcloud.length, 0);
  assert.equal(res.youtube.length, 1);
  assert.equal(res.errors.soundcloud, 'SC down');
  assert.equal(res.errors.youtube, undefined);
}

// Short query performs no requests
{
  const { api, calls } = fakeApi();
  const search = createInternetSearch(api);
  const res = await search('a');
  assert.equal(res.soundcloud.length, 0);
  assert.equal(res.youtube.length, 0);
  assert.equal(calls.length, 0);
}

// Online search tracks stream directly without any search
{
  const { api, calls } = fakeApi();
  const yt = { id: 'yt:dQw4w9WgXcQ', source: 'youtube', sourceKey: 'dQw4w9WgXcQ', title: 'T', artist: 'A' };
  assert.equal(isOnlineTrack(yt), true);
  const res = await resolveTrackStream(api, yt);
  assert.equal(res.provider, 'youtube');
  assert.equal(res.providerId, 'dQw4w9WgXcQ');
  assert.match(res.stream.url, /\/yt\/stream\?id=dQw4w9WgXcQ$/);
  assert.deepEqual(
    calls.map((c) => c.fn),
    ['ytStream']
  );

  const sc = { id: 'sc:42', source: 'soundcloud', sourceKey: '42', title: 'T', artist: 'A' };
  const scRes = await resolveTrackStream(api, sc);
  assert.equal(scRes.provider, 'soundcloud');
  assert.equal(scRes.stream.url, 'https://sc.test/42');
}

// Catalog track: cached sourceMap entry is tried first, wrong cached provider falls through
{
  const { api, calls } = fakeApi();
  const track = { id: 'vk:1', source: 'vk', title: 'Актриса', artist: 'Платина', durationMs: 148000 };
  const res = await resolveTrackStream(api, track, {
    sourceMap: {
      'vk:1': { provider: 'youtube', providerId: 'dQw4w9WgXcQ', score: 0.9, matchTitle: 'Актриса', matchArtist: 'Платина' },
    },
  });
  assert.equal(res.provider, 'youtube');
  assert.equal(res.fromSourceMap, true);
  assert.equal(res.score, 0.9);
  assert.deepEqual(
    calls.map((c) => c.fn),
    ['ytStream']
  );
}

// Catalog track with no cache: SoundCloud match wins over YouTube
{
  const scCand = {
    provider: 'soundcloud',
    providerId: '777',
    title: 'Актриса',
    artist: 'Платина',
    durationSec: 148,
  };
  const { api, calls } = fakeApi({
    scSearch: async (q, limit) => {
      calls.push({ fn: 'scSearch', q, limit });
      return [scCand];
    },
    ytSearch: async (q, limit) => {
      calls.push({ fn: 'ytSearch', q, limit });
      return [{ provider: 'youtube', providerId: 'dQw4w9WgXcQ', title: 'Актриса', artist: 'Платина', durationSec: 148 }];
    },
  });
  const track = { id: 'vk:2', source: 'vk', title: 'Актриса', artist: 'Платина', durationMs: 148000 };
  const res = await resolveCatalogTrack(api, track);
  assert.equal(res.provider, 'soundcloud');
  assert.equal(res.providerId, '777');
  assert.equal(res.fromSourceMap, false);
  assert.deepEqual(
    calls.map((c) => c.fn),
    ['scSearch', 'scStream']
  );
}

// Forced source preference skips the other provider and records errors
{
  const ytCand = {
    provider: 'youtube',
    providerId: 'dQw4w9WgXcQ',
    title: 'Актриса',
    artist: 'Платина',
    durationSec: 148,
  };
  const { api, calls } = fakeApi({
    scSearch: async () => {
      calls.push({ fn: 'scSearch' });
      return [];
    },
    ytSearch: async () => {
      calls.push({ fn: 'ytSearch' });
      return [ytCand];
    },
  });
  const track = { id: 'vk:3', source: 'vk', title: 'Актриса', artist: 'Платина', durationMs: 148000 };
  const res = await resolveCatalogTrack(api, track, { preferredSource: 'youtube' });
  assert.equal(res.provider, 'youtube');
  assert.deepEqual(
    calls.map((c) => c.fn),
    ['ytSearch', 'ytStream']
  );

  await assert.rejects(
    () => resolveCatalogTrack(api, track, { preferredSource: 'youtube', skip: ['youtube'] }),
    /Трек не найден в выбранном источнике YouTube/
  );
}

// Skip SoundCloud -> falls back to YouTube
{
  const ytCand = {
    provider: 'youtube',
    providerId: 'dQw4w9WgXcQ',
    title: 'Актриса',
    artist: 'Платина',
    durationSec: 148,
  };
  const { api, calls } = fakeApi({
    scSearch: async () => {
      calls.push({ fn: 'scSearch' });
      return [{ provider: 'soundcloud', providerId: '1', title: 'Актриса', artist: 'Платина', durationSec: 148 }];
    },
    ytSearch: async () => {
      calls.push({ fn: 'ytSearch' });
      return [ytCand];
    },
  });
  const track = { id: 'vk:4', source: 'vk', title: 'Актриса', artist: 'Платина', durationMs: 148000 };
  const res = await resolveCatalogTrack(api, track, { skip: ['soundcloud'] });
  assert.equal(res.provider, 'youtube');
  assert.deepEqual(
    calls.map((c) => c.fn),
    ['ytSearch', 'ytStream']
  );
}

// Cached stream failure falls through to search; all sources failing throws with provider errors
{
  const { api, calls } = fakeApi({
    scStream: async (id) => {
      calls.push({ fn: 'scStream', id });
      throw new Error('403');
    },
    scSearch: async () => {
      calls.push({ fn: 'scSearch' });
      return [];
    },
    ytSearch: async () => {
      calls.push({ fn: 'ytSearch' });
      return [];
    },
  });
  const track = { id: 'vk:5', source: 'vk', title: 'Track', artist: 'Artist', durationMs: 120000 };
  await assert.rejects(
    () =>
      resolveCatalogTrack(api, track, {
        sourceMap: { 'vk:5': { provider: 'soundcloud', providerId: '42', score: 0.9 } },
      }),
    (e) => {
      assert.match(e.message, /Трек не найден в SoundCloud и YouTube/);
      assert.match(e.message, /soundcloud: 403/);
      assert.match(e.message, /soundcloud: нет совпадения/);
      assert.match(e.message, /youtube: нет совпадения/);
      assert.ok(e.providerErrors.length >= 3);
      return true;
    }
  );
  assert.deepEqual(
    calls.map((c) => c.fn),
    ['scStream', 'scSearch', 'ytSearch']
  );
}

console.log('resolver.test.mjs: PASS');
