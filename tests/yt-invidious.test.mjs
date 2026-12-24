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
      const ranges = lines.filter((l) => l.startsWith('#EXT-X-BYTERANGE:'));
      assert.deepEqual(ranges, [
        `#EXT-X-BYTERANGE:30000@${firstOffset}`,
        `#EXT-X-BYTERANGE:40000@${firstOffset + 30000}`,
      ]);
      assert.equal(lines.filter((l) => l.startsWith('https://proxy.test/yt/stream?id=')).length, 2);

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
  assert.equal(formatUrlCalls, 3, 'probe 403 + probe 206 + one stream range fetch');
  const playerCalls = calls.filter((c) => c.url.includes('/youtubei/v1/player'));
  assert.equal(playerCalls.length, 4, 'InnerTube profiles still raced once');
  const formatProbeCalls = calls.filter((c) => c.url === formatUrl && c.opts.headers && c.opts.headers.range === 'bytes=0-65535');
  assert.equal(formatProbeCalls.length, 2, '403 probe retried once with a 64 KiB range');
  const streamCalls = calls.filter((c) => c.url === formatUrl && c.opts.headers && c.opts.headers.range !== 'bytes=0-65535');
  assert.equal(streamCalls.length, 1);
  assert.ok(
    calls.some((c) => c.url.includes('invidious.darkness.services') && c.url.includes(INVIDIOUS_API)),
    'parallel host race attempted the down instance'
  );
}

// A host whose API format URL rejects twice falls through to its
// latest_version endpoint on the same host and still yields playable HLS.
{
  const id = 'ltstVid0001';
  const calls = [];
  const ytBase = youtubeFailMock(calls);
  const formatUrl = `https://invi.susurrando.com/videoplayback?expire=4102444800&itag=140&local=true`;
  const latestUrl = `https://invi.susurrando.com/latest_version?id=${id}&itag=140&local=true`;
  let formatCalls = 0;
  let latestCalls = 0;
  await withFetchMock(
    async (url, opts = {}) => {
      const u = String(url);
      const yt = await ytBase(url, opts);
      if (yt) return yt;
      calls.push({ url: u, opts });
      if (u.startsWith('https://invi.susurrando.com' + INVIDIOUS_API)) {
        return jsonResponse({
          title: 'Song',
          adaptiveFormats: [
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
      if (u.startsWith('https://invi.susurrando.com/latest_version')) {
        latestCalls++;
        const range = opts.headers && (opts.headers.range || opts.headers.Range);
        return sliceResponse(sample, range);
      }
      if (u === formatUrl) {
        formatCalls++;
        return new Response('forbidden', { status: 403 });
      }
      if (u.startsWith('https://invidious.darkness.services') || u.startsWith('https://y.com.sb') || u.startsWith('https://echostreamz.com')) {
        return jsonResponse({ error: 'Video unavailable' }, 404);
      }
      throw new Error('unexpected fetch ' + u);
    },
    async () => {
      const res = await handle(new Request(`https://proxy.test/yt/hls?id=${id}`));
      assert.equal(res.status, 200);
      const playlist = await res.text();
      assert.match(playlist, /#EXT-X-BYTERANGE:30000@96/);
    }
  );
  assert.equal(formatCalls, 2, 'API format 403 retried once before moving on');
  assert.equal(latestCalls, 1, 'latest_version candidate validated and cached');
  assert.ok(calls.some((c) => c.url === latestUrl));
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
    assert.equal(store.has('https://yt-audio.vkmu.internal/v1/expiredVid1'), false);
  } finally {
    if (saved) Object.defineProperty(globalThis, 'caches', saved);
    else delete globalThis.caches;
  }
}

// Client-side resolver: a Worker JSON error on the first proxy origin means
// all YouTube sources failed, so the backup origin is not probed again and
// the resolver goes straight to SoundCloud instead of waiting twice.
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
      throw new Error('legacy Invidious host must not be used');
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
  assert.deepEqual(probed, ['https://proxy-a.test/yt/hls?id=kJQP7kiw5Fk']);
  assert.equal(res.stream.embed, true, 'SoundCloud had no match, embed is the last resort');
  assert.deepEqual(calls, []);
}

console.log('yt-invidious.test.mjs: PASS');
