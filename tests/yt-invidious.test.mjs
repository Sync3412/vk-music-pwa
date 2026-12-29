import assert from 'node:assert/strict';
import { handle, __test__ } from '../worker/core.js';
import { resolveTrackStream } from '../js/resolver.js';

const jsonResponse = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

function concat(...parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function box(type, payload) {
  const out = new Uint8Array(8 + payload.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, out.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(payload, 8);
  return out;
}

function sidxBox(timescale, refs) {
  const payload = new Uint8Array(24 + refs.length * 12);
  const dv = new DataView(payload.buffer);
  dv.setUint32(4, 1);
  dv.setUint32(8, timescale);
  dv.setUint32(12, 0);
  dv.setUint32(16, 0);
  dv.setUint16(20, 0);
  dv.setUint16(22, refs.length);
  let p = 24;
  for (const ref of refs) {
    dv.setUint32(p, ref.size);
    dv.setUint32(p + 4, ref.ticks);
    dv.setUint32(p + 8, 0x90000000);
    p += 12;
  }
  return box('sidx', payload);
}

const ftyp = box('ftyp', new Uint8Array([0x64, 0x61, 0x73, 0x68, 0, 0, 0, 0, 0x69, 0x73, 0x6f, 0x36, 0x6d, 0x70, 0x34, 0x31]));
const moov = box('moov', new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
const sidx = sidxBox(44100, [
  { size: 30000, ticks: 441000 },
  { size: 40000, ticks: 441000 },
]);
const fragments = new Uint8Array(70000);
for (let i = 0; i < fragments.length; i++) fragments[i] = i & 0xff;
const sample = concat(ftyp, moov, sidx, fragments);
const initLength = ftyp.length + moov.length;
const firstOffset = initLength + sidx.length;

const INVIDIOUS_API = '/api/v1/videos/';

function sliceResponse(buf, range, contentType = 'audio/mp4') {
  const m = /^bytes=(\d+)-(\d+)$/.exec(String(range || ''));
  const start = m ? Number(m[1]) : 0;
  const requestedEnd = m ? Number(m[2]) : buf.length - 1;
  const end = Math.min(requestedEnd, buf.length - 1);
  if (start >= buf.length) {
    return new Response(null, {
      status: 416,
      headers: { 'content-range': `bytes */${buf.length}`, 'content-type': 'text/plain' },
    });
  }
  const slice = buf.slice(start, end + 1);
  return new Response(slice, {
    status: 206,
    headers: {
      'content-type': contentType,
      'content-range': `bytes ${start}-${end}/${buf.length}`,
      'content-length': String(slice.length),
      'accept-ranges': 'bytes',
    },
  });
}

async function withFetchMock(mock, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = mock;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

function youtubeFailMock(calls) {
  return async (url, opts = {}) => {
    const u = String(url);
    calls.push({ url: u, opts });
    if (u === 'https://www.youtube.com/') {
      return new Response('<html>"visitorData":"vd-inv"</html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }
    if (u === 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false') {
      return jsonResponse({ playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot check' } });
    }
    if (u.startsWith('https://www.youtube.com/watch?')) {
      return new Response(
        '<html><script>var ytInitialPlayerResponse = {"playabilityStatus":{"status":"LOGIN_REQUIRED"}};</script></html>',
        { status: 200, headers: { 'content-type': 'text/html' } }
      );
    }
    return null;
  };
}

// Invidious audio source: InnerTube/HTML are bot-checked, one host is down,
// one host answers after a 403 retry and serves the range-validated fMP4.
// /yt/hls builds the byte-range playlist from it and the cached first bytes
// serve /yt/hls-init and /yt/stream without another metadata round-trip.
{
  const id = 'invVid00001';
  const calls = [];
  const ytBase = youtubeFailMock(calls);
  let formatUrlCalls = 0;
  const formatUrl = `https://invi.susurrando.com/videoplayback?expire=4102444800&itag=140&local=true`;
  await withFetchMock(
    async (url, opts = {}) => {
      const u = String(url);
      const yt = await ytBase(url, opts);
      if (yt) return yt;
      if (u.startsWith('https://invidious.darkness.services' + INVIDIOUS_API)) {
        return jsonResponse({ error: 'backend down' }, 503);
      }
      if (u.startsWith('https://invi.susurrando.com' + INVIDIOUS_API)) {
        return jsonResponse({
          title: 'Song',
          lengthSeconds: 200,
          adaptiveFormats: [
            {
              itag: 251,
              type: 'audio/webm; codecs="opus"',
              bitrate: '160000',
              url: 'https://invi.susurrando.com/videoplayback?itag=251&local=true',
            },
            {
              itag: 140,
              type: 'audio/mp4; codecs="mp4a.40.2"',
              bitrate: '130000',
              clen: String(sample.length),
              url: formatUrl,
            },
          ],
        });
      }
      if (u.startsWith('https://y.com.sb' + INVIDIOUS_API) || u.startsWith('https://echostreamz.com' + INVIDIOUS_API)) {
        return jsonResponse({ error: 'Video unavailable' }, 404);
      }
      if (u === formatUrl) {
        formatUrlCalls++;
        if (formatUrlCalls === 1) {
          return new Response('forbidden', { status: 403, headers: { 'content-type': 'text/plain' } });
        }
        const range = opts.headers && (opts.headers.range || opts.headers.Range);
        return sliceResponse(sample, range);
      }
      throw new Error('unexpected fetch ' + u);
    },
    async () => {
      const res = await handle(new Request(`https://proxy.test/yt/hls?id=${id}`));
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type'), /application\/vnd\.apple\.mpegurl/);
      const playlist = await res.text();
      const lines = playlist.trim().split('\n');
      assert.equal(lines[0], '#EXTM3U');
      assert.equal(lines[1], '#EXT-X-VERSION:7');
      assert.equal(lines[2], '#EXT-X-TARGETDURATION:10');
      const mapLine = lines.find((l) => l.startsWith('#EXT-X-MAP:'));
      assert.ok(mapLine.includes(`/yt/hls-init?id=${id}&n=${initLength}`));
      assert.equal(lines.filter((l) => l.startsWith('#EXT-X-BYTERANGE:')).length, 0);
      const segUris = lines.filter((l) => l.startsWith(`https://proxy.test/yt/seg?id=${id}&`));
      assert.equal(segUris.length, 2);
      assert.match(segUris[0], new RegExp(`&n=0&o=${firstOffset}&l=30000&t=`));
      assert.match(segUris[1], new RegExp(`&n=1&o=${firstOffset + 30000}&l=40000&t=`));
      // The first segment URL serves its fragment as a plain 200 response.
      const segFirst = await handle(new Request(segUris[0]));
      assert.equal(segFirst.status, 200);
      assert.equal(segFirst.headers.get('content-length'), '30000');
      assert.deepEqual(
        new Uint8Array(await segFirst.arrayBuffer()),
        sample.slice(firstOffset, firstOffset + 30000)
      );

      const initRes = await handle(new Request(`https://proxy.test/yt/hls-init?id=${id}&n=${initLength}`));
      assert.equal(initRes.status, 200);
      assert.equal(initRes.headers.get('content-type'), 'audio/mp4');
      assert.deepEqual(new Uint8Array(await initRes.arrayBuffer()), sample.slice(0, initLength));

      const start = firstOffset + 100;
      const end = start + 99;
      const segRes = await handle(
        new Request(`https://proxy.test/yt/stream?id=${id}`, {
          headers: { range: `bytes=${start}-${end}` },
        })
      );
      assert.equal(segRes.status, 206);
      assert.equal(segRes.headers.get('content-type'), 'audio/mp4');
      assert.equal(segRes.headers.get('content-range'), `bytes ${start}-${end}/${sample.length}`);
      assert.deepEqual(new Uint8Array(await segRes.arrayBuffer()), sample.slice(start, end + 1));
    }
  );
  assert.equal(formatUrlCalls, 3, 'probe 403 + probe 206 + one segment range fetch');
  const playerCalls = calls.filter((c) => c.url.includes('/youtubei/v1/player'));
  assert.equal(playerCalls.length, 4, 'InnerTube profiles still raced once');
  const formatProbeCalls = calls.filter((c) => c.url === formatUrl && c.opts.headers && c.opts.headers.range === 'bytes=0-16383');
  assert.equal(formatProbeCalls.length, 2, '403 probe retried once with a 16 KiB range');
  const streamCalls = calls.filter((c) => c.url === formatUrl && c.opts.headers && c.opts.headers.range !== 'bytes=0-16383');
  assert.equal(streamCalls.length, 1, 'one segment fetch for the standalone /yt/seg request');
  assert.equal(streamCalls[0].opts.headers.range, `bytes=${firstOffset}-${firstOffset + 29999}`);
  assert.ok(
    calls.some((c) => c.url.includes('invidious.darkness.services') && c.url.includes(INVIDIOUS_API)),
    'parallel host race attempted the down instance'
  );
}

// A host whose latest_version serves the stream wins with one 16 KiB probe:
// the API is not called, the cached prefix builds HLS/init with no extra
// upstream fetch, and the redirected companion URL serves stream segments.
{
  const id = 'ltstVid0001';
  const calls = [];
  const ytBase = youtubeFailMock(calls);
  const latestUrl = `https://invi.susurrando.com/latest_version?id=${id}&itag=140&local=true`;
  const finalUrl = 'https://invi.susurrando.com/companion/videoplayback?expire=4102444800&itag=140';
  let latestCalls = 0;
  await withFetchMock(
    async (url, opts = {}) => {
      const u = String(url);
      const yt = await ytBase(url, opts);
      if (yt) return yt;
      if (u.startsWith('https://invi.susurrando.com' + INVIDIOUS_API)) {
        return jsonResponse({
          title: 'Song',
          adaptiveFormats: [
            {
              itag: 140,
              type: 'audio/mp4; codecs="mp4a.40.2"',
              bitrate: '130000',
              clen: String(sample.length),
              url: 'https://invi.susurrando.com/videoplayback?itag=140',
            },
          ],
        });
      }
      if (u === latestUrl) {
        latestCalls++;
        const range = opts.headers && (opts.headers.range || opts.headers.Range);
        const res = sliceResponse(sample, range);
        Object.defineProperty(res, 'url', { value: finalUrl, configurable: true });
        return res;
      }
      if (u === finalUrl) {
        const range = opts.headers && (opts.headers.range || opts.headers.Range);
        return sliceResponse(sample, range);
      }
      if (u.startsWith('https://invidious.darkness.services') || u.startsWith('https://y.com.sb')) {
        return jsonResponse({ error: 'Video unavailable' }, 404);
      }
      throw new Error('unexpected fetch ' + u);
    },
    async () => {
      const res = await handle(new Request(`https://proxy.test/yt/hls?id=${id}`));
      assert.equal(res.status, 200);
      const playlist = await res.text();
      assert.match(playlist, /\/yt\/seg\?id=ltstVid0001&n=0&o=96&l=30000&t=/);
      assert.ok(!playlist.includes('#EXT-X-BYTERANGE'));
      assert.equal(latestCalls, 1);
      assert.equal(
        calls.filter((c) => c.url === latestUrl && c.opts.headers && c.opts.headers.range === 'bytes=0-16383').length,
        1,
        'latest_version validated with one 16 KiB range probe'
      );
      assert.ok(
        !calls.some((c) => c.url.includes('invi.susurrando.com' + INVIDIOUS_API)),
        'API not fetched when latest_version fast path wins'
      );

      const beforeInit = calls.length;
      const initRes = await handle(new Request(`https://proxy.test/yt/hls-init?id=${id}&n=${initLength}`));
      assert.equal(initRes.status, 200);
      assert.deepEqual(new Uint8Array(await initRes.arrayBuffer()), sample.slice(0, initLength));
      assert.equal(calls.length, beforeInit, 'init served from cached 16 KiB prefix without upstream fetch');

      const start = 20000;
      const end = start + 99;
      const segRes = await handle(
        new Request(`https://proxy.test/yt/stream?id=${id}`, {
          headers: { range: `bytes=${start}-${end}` },
        })
      );
      assert.equal(segRes.status, 206);
      assert.deepEqual(new Uint8Array(await segRes.arrayBuffer()), sample.slice(start, end + 1));
      assert.equal(calls.filter((c) => c.url === finalUrl).length, 1, 'segment fetch uses redirected companion URL');

      // A closed Range inside the 16 KiB validated prefix is answered from the
      // cached prefix with no additional upstream segment fetch.
      const cachedStart = firstOffset + 100;
      const cachedEnd = cachedStart + 99;
      const beforeCached = calls.filter((c) => c.url === finalUrl).length;
      const cachedRes = await handle(
        new Request(`https://proxy.test/yt/stream?id=${id}`, {
          headers: { range: `bytes=${cachedStart}-${cachedEnd}` },
        })
      );
      assert.equal(cachedRes.status, 206);
      assert.equal(cachedRes.headers.get('content-range'), `bytes ${cachedStart}-${cachedEnd}/${sample.length}`);
      assert.deepEqual(new Uint8Array(await cachedRes.arrayBuffer()), sample.slice(cachedStart, cachedEnd + 1));
      assert.equal(calls.filter((c) => c.url === finalUrl).length, beforeCached, 'cached prefix served without upstream fetch');
    }
  );
}

// A transient 5xx on a segment rotates to the next host instead of failing
// the player's stream request.
{
  const id = 'ret503Vid01';
  const calls = [];
  const ytBase = youtubeFailMock(calls);
  const latestSuru = `https://invi.susurrando.com/latest_version?id=${id}&itag=140&local=true`;
  const finalSuru = 'https://invi.susurrando.com/companion/videoplayback?expire=4102444800&suru=1';
  const latestYcom = `https://y.com.sb/latest_version?id=${id}&itag=140&local=true`;
  const finalYcom = 'https://y.com.sb/companion/videoplayback?expire=4102444800&ycom=1';
  let suruSegCalls = 0;
  let ycomLatestCalls = 0;
  await withFetchMock(
    async (url, opts = {}) => {
      const u = String(url);
      const yt = await ytBase(url, opts);
      if (yt) return yt;
      const range = opts.headers && (opts.headers.range || opts.headers.Range);
      if (u === latestSuru) {
        const res = sliceResponse(sample, range);
        Object.defineProperty(res, 'url', { value: finalSuru, configurable: true });
        return res;
      }
      if (u === latestYcom) {
        ycomLatestCalls++;
        if (ycomLatestCalls === 1) await new Promise((resolve) => setTimeout(resolve, 25));
        const res = sliceResponse(sample, range);
        Object.defineProperty(res, 'url', { value: finalYcom, configurable: true });
        return res;
      }
      if (u.startsWith('https://invidious.darkness.services' + INVIDIOUS_API)) {
        return jsonResponse({ error: 'Video unavailable' }, 404);
      }
      if (u === finalSuru) {
        const isSegment = !/^bytes=0-16383$/.test(String(range || ''));
        if (isSegment) {
          suruSegCalls++;
          return new Response('upstream unavailable', { status: 503 });
        }
        return sliceResponse(sample, range);
      }
      if (u === finalYcom) {
        const isSegment = !/^bytes=0-16383$/.test(String(range || ''));
        if (isSegment) return sliceResponse(sample, range);
        return sliceResponse(sample, range);
      }
      throw new Error('unexpected fetch ' + u);
    },
    async () => {
      const res = await handle(
        new Request(`https://proxy.test/yt/stream?id=${id}`, {
          headers: { range: 'bytes=20000-20099' },
        })
      );
      assert.equal(res.status, 206);
      assert.deepEqual(new Uint8Array(await res.arrayBuffer()), sample.slice(20000, 20100));
      assert.equal(suruSegCalls, 1, 'failing host segment requested once');
      assert.equal(
        calls.filter((c) => c.url === finalYcom).length,
        1,
        'retry re-resolved to the next host and fetched the segment there'
      );
    }
  );
}

// Every source rejects the video: a 502 with the collected reasons and a
// short negative cache so an immediate repeat does not hammer the hosts.
{
  const id = 'failVid0001';
  const calls = [];
  const ytBase = youtubeFailMock(calls);
  let failFetch;
  await withFetchMock(
    async (url, opts = {}) => {
      const u = String(url);
      const yt = await ytBase(url, opts);
      if (yt) return yt;
      if (failFetch) calls.push({ url: u, opts });
      if (u.includes(INVIDIOUS_API)) return jsonResponse({ error: 'Video unavailable' }, 404);
      throw new Error('unexpected fetch ' + u);
    },
    async () => {
      failFetch = true;
      const res = await handle(new Request(`https://proxy.test/yt/hls?id=${id}`));
      assert.equal(res.status, 502);
      const body = await res.json();
      assert.match(body.error, /YouTube: не удалось получить аудио/);
      assert.match(body.error, /Video unavailable/);
      assert.match(body.error, /LOGIN_REQUIRED/);
      const before = calls.length;
      const again = await handle(new Request(`https://proxy.test/yt/hls?id=${id}`));
      assert.equal(again.status, 502);
      assert.equal(calls.length, before, 'negative cache answered without upstream calls');
    }
  );
}

// Candidate ordering and edge-cache round trip (used across isolates for HLS
// init/segment requests).
{
  const data = {
    adaptiveFormats: [
      { itag: 251, type: 'audio/webm; codecs="opus"', bitrate: '160000', url: 'https://h.example/videoplayback?itag=251' },
      { itag: 139, type: 'audio/mp4; codecs="mp4a.40.5"', bitrate: '48000', clen: '1700000', url: '/videoplayback?itag=139' },
      { itag: 140, type: 'audio/mp4; codecs="mp4a.40.2"', bitrate: '130000', clen: '4557665', url: 'https://h.example/videoplayback?itag=140' },
    ],
  };
  const candidates = __test__.ytInvidiousCandidates('https://h.example', data, 'kJQP7kiw5Fk');
  assert.deepEqual(
    candidates.map((c) => `${c.itag}:${c.url.includes('latest_version') ? 'latest' : 'api'}`),
    ['140:api', '140:latest', '139:api', '139:latest']
  );
  assert.equal(candidates[0].url, 'https://h.example/videoplayback?itag=140');
  assert.equal(candidates[1].url, 'https://h.example/latest_version?id=kJQP7kiw5Fk&itag=140&local=true');
  assert.ok(candidates.every((c) => /^https:\/\//.test(c.url)));

  const store = new Map();
  const fakeCache = {
    async match(request) {
      const hit = store.get(String(request.url));
      return hit ? hit.clone() : undefined;
    },
    async put(request, response) {
      store.set(String(request.url), response.clone());
    },
  };
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  Object.defineProperty(globalThis, 'caches', {
    value: { default: fakeCache },
    configurable: true,
    writable: true,
  });
  try {
    const entry = {
      url: 'https://invi.susurrando.com/videoplayback?expire=4102444800&itag=140&local=true',
      mimeType: 'audio/mp4',
      ua: 'UA',
      profile: 'INVIDIOUS',
      itag: '140',
      contentLength: sample.length,
      expiresAt: Date.now() + 10 * 60 * 1000,
      host: 'https://invi.susurrando.com',
      firstBytes: sample.slice(0, 65536),
      firstEnd: 65535,
      initEnd: initLength,
    };
    await __test__.ytStoreEdgeEntry('edgeVid0001', entry);
    assert.equal(store.size, 1);
    const loaded = await __test__.ytLoadEdgeEntry('edgeVid0001');
    assert.ok(loaded);
    assert.equal(loaded.url, entry.url);
    assert.equal(loaded.profile, 'INVIDIOUS');
    assert.equal(loaded.firstEnd, 65535);
    assert.equal(loaded.firstBytesB64, undefined);
    assert.deepEqual(loaded.firstBytes, entry.firstBytes);

    await __test__.ytStoreEdgeEntry('expiredVid1', { ...entry, expiresAt: Date.now() + 30000 });
    assert.equal(store.has('https://yt-audio.vkmu.internal/v2/expiredVid1'), false);
  } finally {
    if (saved) Object.defineProperty(globalThis, 'caches', saved);
    else delete globalThis.caches;
  }
}

// Client-side resolver: a Worker JSON error on the first proxy origin stops
// the backup proxy probe immediately, but iOS still tries the hedged public
// Invidious HLS fallback before giving up on YouTube.
{
  const calls = [];
  const api = {
    scSearch: async () => [],
    ytSearch: async () => [],
    scStream: async () => ({ url: 'https://sc.test/1', protocol: 'hls' }),
    ytStream: () => ({ url: 'https://proxy.test/yt/stream?id=x', protocol: 'http' }),
    ytProxyHlsCandidates: (id) => [
      { url: `https://proxy-a.test/yt/hls?id=${id}`, protocol: 'hls', ytKind: 'hls' },
      { url: `https://proxy-b.test/yt/hls?id=${id}`, protocol: 'hls', ytKind: 'hls' },
    ],
    ytAltHls: async () => {
      calls.push('ytAltHls');
      throw new Error('YouTube (HLS): fallback host unavailable');
    },
  };
  const probed = [];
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
      const err = new Error('YouTube HLS: YouTube: не удалось получить аудио (LOGIN_REQUIRED)');
      err.status = 502;
      err.workerError = true;
      throw err;
    },
  });
  assert.deepEqual(probed, [
    'https://proxy-a.test/yt/hls?id=kJQP7kiw5Fk',
    'https://proxy-b.test/yt/hls?id=kJQP7kiw5Fk',
  ]);
  assert.deepEqual(calls, ['ytAltHls']);
  assert.equal(res.stream.embed, true, 'SoundCloud had no match, embed is the last resort');
}

// Cached firstBytes prefix serves an open-ended /yt/stream response from memory
// and only fetches the remainder from upstream starting at the prefix end.
{
  const id = 'prefVid0001';
  const total = 1000;
  const full = new Uint8Array(total);
  for (let i = 0; i < total; i++) full[i] = i & 0xff;
  const prefix = full.slice(0, 16);
  const upstreamRanges = [];
  __test__.ytAudioCache.set(id, {
    url: 'https://rr1.googlevideo.com/videoplayback?expire=4102444800&x=prefixed',
    profile: 'IOS',
    ua: 'test-ua',
    mimeType: 'audio/mp4',
    contentLength: total,
    expiresAt: Date.now() + 3600_000,
    firstBytes: prefix,
    firstEnd: prefix.length - 1,
  });
  try {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      assert.ok(u.startsWith('https://rr1.googlevideo.com/videoplayback'), `unexpected upstream ${u}`);
      const range = opts.headers && (opts.headers.range || opts.headers.Range);
      upstreamRanges.push(range);
      const m = /^bytes=(\d+)-(\d+)$/.exec(String(range || ''));
      assert.ok(m, 'upstream remainder must be a bounded range');
      const start = Number(m[1]);
      const end = Number(m[2]);
      return new Response(full.slice(start, end + 1), {
        status: 206,
        headers: {
          'content-type': 'audio/mp4',
          'content-range': `bytes ${start}-${end}/${total}`,
          'content-length': String(end - start + 1),
        },
      });
    };
    try {
      const res = await handle(new Request(`https://proxy.test/yt/stream?id=${id}`, { headers: { range: 'bytes=0-' } }));
      assert.equal(res.status, 206);
      assert.equal(res.headers.get('content-range'), `bytes 0-${total - 1}/${total}`);
      assert.deepEqual(new Uint8Array(await res.arrayBuffer()), full);
    } finally {
      globalThis.fetch = originalFetch;
    }
    assert.deepEqual(upstreamRanges, [`bytes=${prefix.length}-${total - 1}`]);
  } finally {
    __test__.ytAudioCache.delete(id);
  }
}

// InnerTube winners are also persisted to the colo edge cache: a fresh
// isolate serving /yt/hls reuses the resolved URL instead of re-extracting
// YouTube on another egress IP, and the signed stream token serves init and
// byte-range segments even when both memory and edge caches are gone.
{
  const id = 'edgeInt0001';
  const upstreamUrl = 'https://rr1.googlevideo.com/videoplayback?expire=4102444800&x=edge';
  const store = new Map();
  const fakeCache = {
    async match(request) {
      const hit = store.get(String(request.url));
      return hit ? hit.clone() : undefined;
    },
    async put(request, response) {
      store.set(String(request.url), response.clone());
    },
  };
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  Object.defineProperty(globalThis, 'caches', {
    value: { default: fakeCache },
    configurable: true,
    writable: true,
  });
  const calls = { player: 0, upstream: 0 };
  try {
    const mock = async (url, opts = {}) => {
      const u = String(url);
      if (u === 'https://www.youtube.com/') {
        return new Response('<html>"visitorData":"vd-edge"</html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }
      if (u === 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false') {
        calls.player++;
        return jsonResponse({
          playabilityStatus: { status: 'OK' },
          streamingData: {
            adaptiveFormats: [
              {
                itag: 140,
                mimeType: 'audio/mp4; codecs="mp4a.40.2"',
                bitrate: 128000,
                contentLength: sample.length,
                url: upstreamUrl,
              },
            ],
          },
        });
      }
      if (u.startsWith(upstreamUrl)) {
        calls.upstream++;
        const range = opts.headers && (opts.headers.range || opts.headers.Range);
        return sliceResponse(sample, range);
      }
      if (u.startsWith('https://www.youtube.com/watch?')) {
        return new Response('<html>LOGIN_REQUIRED</html>', { status: 200, headers: { 'content-type': 'text/html' } });
      }
      if (u.includes(INVIDIOUS_API) || u.includes('/latest_version')) {
        return jsonResponse({ error: 'unavailable' }, 404);
      }
      throw new Error('unexpected fetch ' + u);
    };
    await withFetchMock(mock, async () => {
      const first = await handle(new Request(`https://proxy.test/yt/hls?id=${id}`));
      assert.equal(first.status, 200);
      const firstPlaylist = await first.text();
      assert.ok(store.has(`https://yt-audio.vkmu.internal/v2/${id}`), 'InnerTube entry stored in edge cache');
      await new Promise((resolve) => setTimeout(resolve, 20));

      const playerBefore = calls.player;
      __test__.ytAudioCache.delete(id);
      const second = await handle(new Request(`https://proxy.test/yt/hls?id=${id}`));
      assert.equal(second.status, 200);
      const playlist = await second.text();
      assert.ok(playlist.includes('&t='), 'edge-cached playlist carries signed stream URLs');
      assert.equal(calls.player, playerBefore, 'edge-cached playlist reuses the resolved URL without extraction');

      const token = (playlist.match(/\/yt\/hls-init\?id=[^"&]+&n=\d+&t=([A-Za-z0-9_.-]+)/) || [])[1];
      assert.ok(token, 'init URL has a stream token');
      const firstSeg = playlist.match(/(https:\/\/proxy\.test\/yt\/seg\?id=[^&\n]+&n=0&o=(\d+)&l=(\d+)&t=[A-Za-z0-9_.-]+)/);
      assert.ok(firstSeg, 'playlist lists per-segment URLs');
      const segStart = Number(firstSeg[2]);
      const segLength = Number(firstSeg[3]);
      const segEnd = segStart + segLength - 1;

      // Cold isolate with no memory cache and no edge cache: token URLs must
      // open upstream directly without touching YouTube extraction.
      __test__.ytAudioCache.delete(id);
      store.clear();
      const playerBeforeToken = calls.player;
      const initRes = await handle(
        new Request(`https://proxy.test/yt/hls-init?id=${id}&n=${initLength}&t=${token}`)
      );
      assert.equal(initRes.status, 200);
      assert.deepEqual(new Uint8Array(await initRes.arrayBuffer()), sample.slice(0, initLength));
      const segRes = await handle(new Request(firstSeg[1]));
      assert.equal(segRes.status, 200);
      assert.equal(segRes.headers.get('content-length'), String(segLength));
      assert.deepEqual(new Uint8Array(await segRes.arrayBuffer()), sample.slice(segStart, segEnd + 1));
      assert.equal(calls.player, playerBeforeToken, 'tokenized init/segment never re-resolve YouTube');
      assert.ok(firstPlaylist.includes('&t='));
    });
    assert.ok(calls.upstream > 0, 'upstream stream was fetched');
  } finally {
    __test__.ytAudioCache.delete(id);
    if (saved) Object.defineProperty(globalThis, 'caches', saved);
    else delete globalThis.caches;
  }
}

console.log('yt-invidious.test.mjs: PASS');
