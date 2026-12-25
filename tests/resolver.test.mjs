import assert from 'node:assert/strict';
import {
  createInternetSearch,
  resolveTrackStream,
  resolveCatalogTrack,
  isOnlineTrack,
  interleaveResults,
  probeStream,
  soundcloudQueries,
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
  // YouTube search is kicked off alongside SoundCloud so a SoundCloud stream
  // failure falls straight through to ready YouTube candidates.
  assert.deepEqual(
    calls.map((c) => c.fn),
    ['scSearch', 'scSearch', 'ytSearch', 'scStream']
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
    ['scStream', 'scSearch', 'scSearch', 'ytSearch']
  );
}

// Results alternate sc[0], yt[0], sc[1], yt[1] like the Windows list
{
  const sc = [{ id: 'sc:1' }, { id: 'sc:2' }, { id: 'sc:3' }];
  const yt = [{ id: 'yt:1' }, { id: 'yt:2' }];
  assert.deepEqual(
    interleaveResults(sc, yt).map((t) => t.id),
    ['sc:1', 'yt:1', 'sc:2', 'yt:2', 'sc:3']
  );
  assert.deepEqual(interleaveResults([], yt).map((t) => t.id), ['yt:1', 'yt:2']);
  assert.deepEqual(interleaveResults(null, undefined), []);
}

// Search emits partial results as soon as the first provider replies
{
  let resolveSc;
  let resolveYt;
  const { api } = fakeApi({
    scSearch: () => new Promise((resolve) => { resolveSc = resolve; }),
    ytSearch: () => new Promise((resolve) => { resolveYt = resolve; }),
  });
  const partials = [];
  const search = createInternetSearch(api);
  const pending = search('partial test', { onPartial: (p) => partials.push(p) });
  await Promise.resolve();
  await Promise.resolve();
  resolveSc([{ provider: 'soundcloud', providerId: '1', title: 'S', artist: 'A', durationSec: 1 }]);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(partials.length, 1);
  assert.equal(partials[0].partial, true);
  assert.equal(partials[0].soundcloud.length, 1);
  assert.equal(partials[0].youtube.length, 0);
  resolveYt([{ provider: 'youtube', providerId: 'dQw4w9WgXcQ', title: 'Y', artist: 'B', durationSec: 2 }]);
  const final = await pending;
  assert.equal(final.soundcloud.length, 1);
  assert.equal(final.youtube.length, 1);
  assert.ok(partials.length >= 2);
}

// Identical in-flight searches coalesce (typing or prefetch + tap shares one
// provider pair) and peek() returns fresh cached results for instant render.
{
  let resolveSc;
  let resolveYt;
  const calls = [];
  const { api } = fakeApi({
    scSearch: () => {
      calls.push('scSearch');
      return new Promise((resolve) => {
        resolveSc = resolve;
      });
    },
    ytSearch: () => {
      calls.push('ytSearch');
      return new Promise((resolve) => {
        resolveYt = resolve;
      });
    },
  });
  let clock = 5000;
  const search = createInternetSearch(api, { now: () => clock });
  const partialsA = [];
  const partialsB = [];
  const p1 = search('Shared Query', { onPartial: (p) => partialsA.push(p) });
  const p2 = search('  shared   query ', { onPartial: (p) => partialsB.push(p) });
  await Promise.resolve();
  assert.deepEqual(calls, ['scSearch', 'ytSearch'], 'one pair of provider requests for both callers');
  resolveSc([{ provider: 'soundcloud', providerId: '1', title: 'S', artist: 'A', durationSec: 100 }]);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(partialsA.length, 1);
  assert.equal(partialsB.length, 1, 'both callers receive the shared partial');
  resolveYt([{ provider: 'youtube', providerId: 'dQw4w9WgXcQ', title: 'Y', artist: 'B', durationSec: 100 }]);
  const [a, b] = await Promise.all([p1, p2]);
  assert.equal(a.soundcloud.length, 1);
  assert.equal(b.youtube.length, 1);
  assert.deepEqual(calls, ['scSearch', 'ytSearch']);
  const peeked = search.peek('shared query');
  assert.equal(peeked.cached, true);
  assert.equal(peeked.soundcloud.length, 1);
  assert.equal(search.peek('never searched'), null);
  clock += 120001;
  assert.equal(search.peek('shared query'), null, 'stale peek expires');
}

// probeStream: 206 passes, JSON proxy error rejects with the real message
{
  const urls = [];
  const okFetch = async (url, opts) => {
    urls.push({ url, opts });
    return new Response(new Uint8Array([1, 2]), { status: 206, headers: { 'content-range': 'bytes 0-1/9' } });
  };
  const stream = { url: 'https://proxy.test/yt/stream?id=x', protocol: 'http' };
  assert.equal(await probeStream(stream, { fetchImpl: okFetch }), stream);
  assert.equal(urls[0].opts.headers.range, 'bytes=0-1');
  assert.equal(urls[0].opts.cache, 'no-store');

  const failFetch = async () =>
    new Response(JSON.stringify({ error: 'YouTube: бот-проверка' }), {
      status: 502,
      headers: { 'content-type': 'application/json' },
    });
  await assert.rejects(() => probeStream(stream, { fetchImpl: failFetch }), /бот-проверка/);
  await assert.rejects(() => probeStream({ url: '' }, { fetchImpl: okFetch }), /пустой URL/);
}

// Cached sourceMap candidate fails probe -> resolver skips that id and falls back to YouTube
{
  const scCand = { provider: 'soundcloud', providerId: '555', title: 'Актриса', artist: 'Платина', durationSec: 148 };
  const ytCand = { provider: 'youtube', providerId: 'dQw4w9WgXcQ', title: 'Актриса', artist: 'Платина', durationSec: 148 };
  const { api, calls } = fakeApi({
    scSearch: async () => {
      calls.push({ fn: 'scSearch' });
      return [scCand];
    },
    ytSearch: async () => {
      calls.push({ fn: 'ytSearch' });
      return [ytCand];
    },
  });
  const probedUrls = [];
  const probe = async (stream) => {
    probedUrls.push(stream.url);
    if (stream.url === 'https://sc.test/555') throw new Error('SoundCloud HLS HTTP 404');
    return stream;
  };
  const track = { id: 'vk:6', source: 'vk', title: 'Актриса', artist: 'Платина', durationMs: 148000 };
  const res = await resolveTrackStream(api, track, {
    sourceMap: { 'vk:6': { provider: 'soundcloud', providerId: '555', score: 0.95 } },
    probe,
  });
  assert.equal(res.provider, 'youtube');
  assert.equal(res.fromSourceMap, false);
  assert.deepEqual(probedUrls, ['https://sc.test/555', 'https://proxy.test/yt/stream?id=dQw4w9WgXcQ']);
  assert.deepEqual(
    calls.map((c) => c.fn),
    ['scStream', 'scSearch', 'scSearch', 'ytSearch', 'ytStream']
  );
}

// Online track whose own provider fails its probe falls back to the other provider
{
  const scCand = { provider: 'soundcloud', providerId: '808', title: 'Track X', artist: 'Artist', durationSec: 180 };
  const { api, calls } = fakeApi({
    ytStream: (id) => {
      calls.push({ fn: 'ytStream', id });
      return { url: `https://proxy.test/yt/stream?id=${id}`, protocol: 'http' };
    },
    scSearch: async (q, limit) => {
      calls.push({ fn: 'scSearch', q, limit });
      return [scCand];
    },
    scStream: async (id) => {
      calls.push({ fn: 'scStream', id });
      return { url: `https://sc.test/${id}`, protocol: 'hls' };
    },
  });
  const ytOnline = {
    id: 'online:youtube:badVidId11',
    source: 'youtube',
    sourceKey: 'badVidId11',
    title: 'Track X',
    artist: 'Artist',
    durationSec: 180,
  };
  const probe = async (stream) => {
    if (stream.url.includes('/yt/stream')) throw new Error('YouTube stream HTTP 502');
    return stream;
  };
  const res = await resolveTrackStream(api, ytOnline, { probe });
  assert.equal(res.provider, 'soundcloud');
  assert.equal(res.providerId, '808');
  assert.equal(res.stream.url, 'https://sc.test/808');
  assert.deepEqual(
    calls.map((c) => c.fn),
    ['ytStream', 'scSearch', 'scSearch', 'scStream']
  );

  // When one provider is already marked failed, the online track goes straight
  // to the alternate search without retrying the dead source.
  const calls2 = [];
  const api2 = fakeApi({
    ytStream: (id) => {
      calls2.push({ fn: 'ytStream', id });
      return { url: `https://proxy.test/yt/stream?id=${id}`, protocol: 'http' };
    },
    scSearch: async (q, limit) => {
      calls2.push({ fn: 'scSearch' });
      return [];
    },
    ytSearch: async (q, limit) => {
      calls2.push({ fn: 'ytSearch' });
      return [{ provider: 'youtube', providerId: 'goodVidId1', title: 'Track X', artist: 'Artist', durationSec: 180 }];
    },
  }).api;
  const scOnline = { id: 'online:soundcloud:42', source: 'soundcloud', sourceKey: '42', title: 'Track X', artist: 'Artist' };
  const alt = await resolveTrackStream(api2, scOnline, { skip: ['soundcloud'] });
  assert.equal(alt.provider, 'youtube');
  assert.deepEqual(
    calls2.map((c) => c.fn),
    ['ytSearch', 'ytStream']
  );
}

// SoundCloud queries drop promo noise and the redundant artist prefix
{
  assert.deepEqual(
    soundcloudQueries({ title: 'Taylor Swift - Shake It Off (Official Video)', artist: 'Taylor Swift' }),
    ['Taylor Swift - Shake It Off', 'Shake It Off']
  );
  assert.deepEqual(
    soundcloudQueries({ title: 'Rammstein - Deutschland (Official Video)', artist: 'Rammstein Official' }),
    ['Rammstein - Deutschland', 'Deutschland']
  );
  assert.deepEqual(soundcloudQueries({ title: 'Get Lucky', artist: 'Daft Punk' }), [
    'Daft Punk Get Lucky',
    'Get Lucky',
  ]);
  assert.deepEqual(soundcloudQueries({ title: 'Track X', artist: 'Artist' }), ['Artist Track X', 'Track X']);
}

// Online YouTube: the SoundCloud fallback races the failing native probe, so
// the SoundCloud match starts without waiting for /yt/stream to time out, and
// a fan upload whose title carries the artist still matches.
{
  const scCand = {
    provider: 'soundcloud',
    providerId: '909',
    title: 'X Y Song A',
    artist: 'uploader',
    durationSec: 200,
  };
  const { api, calls } = fakeApi({
    scSearch: async (q, limit) => {
      calls.push({ fn: 'scSearch', q, limit });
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
  const started = Date.now();
  const res = await resolveTrackStream(api, track, {
    probe: async (stream) => {
      if (stream.url.includes('/yt/stream')) {
        await new Promise((r) => setTimeout(r, 400));
        throw new Error('YouTube stream HTTP 502');
      }
      return stream;
    },
  });
  const elapsed = Date.now() - started;
  assert.equal(res.provider, 'soundcloud');
  assert.equal(res.providerId, '909');
  assert.ok(elapsed < 300, `SoundCloud fallback waited for the native probe (${elapsed}ms)`);
  assert.deepEqual(
    calls.map((c) => c.fn),
    ['ytStream', 'scSearch', 'scSearch', 'scStream']
  );
}

// Online YouTube: a native stream that answers first wins the race even when
// the SoundCloud search is still pending.
{
  const { api } = fakeApi({
    scSearch: () => new Promise(() => {}),
  });
  const track = {
    id: 'online:youtube:goodVidId1',
    source: 'youtube',
    sourceKey: 'goodVidId1',
    title: 'Song A B',
    artist: 'X Y',
    durationMs: 200000,
  };
  const started = Date.now();
  const res = await resolveTrackStream(api, track, { probe: async (stream) => stream });
  assert.equal(res.provider, 'youtube');
  assert.equal(res.stream.embed, undefined);
  assert.ok(Date.now() - started < 200);
}

console.log('resolver.test.mjs: PASS');
