import assert from 'node:assert/strict';
import { handle, __test__ } from '../worker/core.js';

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
  // version/flags = 0 at bytes 0..3
  dv.setUint32(4, 1); // reference_ID
  dv.setUint32(8, timescale);
  dv.setUint32(12, 0); // earliest_presentation_time
  dv.setUint32(16, 0); // first_offset
  dv.setUint16(20, 0); // reserved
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

const ID = 'zYxWvUtSrQp';
const ftyp = box('ftyp', new Uint8Array([0x64, 0x61, 0x73, 0x68, 0, 0, 0, 0, 0x69, 0x73, 0x6f, 0x36, 0x6d, 0x70, 0x34, 0x31]));
const moov = box('moov', new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
const sidx = sidxBox(44100, [
  { size: 1000, ticks: 441000 },
  { size: 900, ticks: 441000 },
]);
const fragments = new Uint8Array(1900 + 16);
const sample = concat(ftyp, moov, sidx, fragments);
const initLength = ftyp.length + moov.length;

async function withFetchMock(mock, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = mock;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

await withFetchMock(
  async (url, opts) => {
    const u = String(url);
    if (u === 'https://www.youtube.com/') {
      return new Response('<html>"visitorData":"vd-hls"</html>', { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (u === 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false') {
      return jsonResponse({
        playabilityStatus: { status: 'OK' },
        streamingData: {
          adaptiveFormats: [
            {
              itag: 140,
              mimeType: 'audio/mp4; codecs="mp4a.40.2"',
              bitrate: 128000,
              contentLength: String(sample.length),
              url: 'https://rr1.googlevideo.com/videoplayback?expire=4102444800&x=hls',
            },
          ],
        },
      });
    }
    if (u.startsWith('https://rr1.googlevideo.com/videoplayback')) {
      const range = String((opts && opts.headers && opts.headers.range) || 'bytes=0-');
      const m = /^bytes=(\d+)-(\d*)$/.exec(range);
      const start = m ? Number(m[1]) : 0;
      const end = m && m[2] !== '' ? Number(m[2]) : sample.length - 1;
      const slice = sample.slice(start, Math.min(end + 1, sample.length));
      return new Response(slice, {
        status: start === 0 && slice.length === sample.length ? 200 : 206,
        headers: {
          'content-type': 'audio/mp4',
          'content-range': `bytes ${start}-${start + slice.length - 1}/${sample.length}`,
          'content-length': String(slice.length),
        },
      });
    }
    throw new Error('unexpected fetch ' + u);
  },
  async () => {
    const res = await handle(new Request(`https://proxy.test/yt/hls?id=${ID}`));
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /application\/vnd\.apple\.mpegurl/);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    const playlist = await res.text();
    const lines = playlist.trim().split('\n');
    assert.equal(lines[0], '#EXTM3U');
    assert.equal(lines[1], '#EXT-X-VERSION:7');
    assert.equal(lines[2], '#EXT-X-TARGETDURATION:10');
    const mapLine = lines.find((l) => l.startsWith('#EXT-X-MAP:'));
    assert.match(mapLine, /\/yt\/hls-init\?id=zYxWvUtSrQp&n=40/);
    const infLines = lines.filter((l) => l.startsWith('#EXTINF:'));
    assert.equal(infLines.length, 2);
    assert.equal(infLines[0], '#EXTINF:10.000000,');
    // Per-segment URLs, no EXT-X-BYTERANGE: one URL per fragment matches the
    // SoundCloud HLS shape so AVPlayer keeps fetching while iOS is locked.
    assert.equal(lines.filter((l) => l.startsWith('#EXT-X-BYTERANGE:')).length, 0);
    const firstOffset = initLength + sidx.length;
    const uris = lines.filter((l) => l.startsWith('https://proxy.test/yt/seg?id='));
    assert.equal(uris.length, 2);
    const tokenMatch = mapLine.match(/[?&]t=([A-Za-z0-9_.-]+)/);
    assert.ok(tokenMatch, 'playlist URLs carry a signed stream token');
    const token = tokenMatch[1];
    const seg0 = `https://proxy.test/yt/seg?id=${ID}&n=0&o=${firstOffset}&l=1000&t=${token}`;
    const seg1 = `https://proxy.test/yt/seg?id=${ID}&n=1&o=${firstOffset + 1000}&l=900&t=${token}`;
    assert.deepEqual(uris, [seg0, seg1]);

    const initRes = await handle(new Request(`https://proxy.test/yt/hls-init?id=${ID}&n=${initLength}`));
    assert.equal(initRes.status, 200);
    assert.equal(initRes.headers.get('content-type'), 'audio/mp4');
    const initBytes = new Uint8Array(await initRes.arrayBuffer());
    assert.equal(initBytes.length, initLength);
    assert.deepEqual(initBytes, sample.slice(0, initLength));

    // Tokenized init/segment requests must work on a cold isolate with no
    // resolved entry in memory and without re-running YouTube extraction.
    __test__.ytAudioCache.delete(ID);
    const tokenInit = await handle(
      new Request(`https://proxy.test/yt/hls-init?id=${ID}&n=${initLength}&t=${token}`)
    );
    assert.equal(tokenInit.status, 200);
    assert.deepEqual(new Uint8Array(await tokenInit.arrayBuffer()), sample.slice(0, initLength));

    // A segment URL answers a plain 200 with the whole fragment, no Range
    // negotiation and no content-range header.
    const tokenSeg = await handle(new Request(seg0));
    assert.equal(tokenSeg.status, 200);
    assert.equal(tokenSeg.headers.get('content-type'), 'audio/mp4');
    assert.equal(tokenSeg.headers.get('content-range'), null);
    assert.equal(tokenSeg.headers.get('content-length'), '1000');
    assert.deepEqual(
      new Uint8Array(await tokenSeg.arrayBuffer()),
      sample.slice(firstOffset, firstOffset + 1000)
    );
    const tokenSeg1 = await handle(new Request(seg1));
    assert.equal(tokenSeg1.status, 200);
    assert.deepEqual(
      new Uint8Array(await tokenSeg1.arrayBuffer()),
      sample.slice(firstOffset + 1000, firstOffset + 1900)
    );
    // HEAD returns headers only with the same length.
    const segHead = await handle(new Request(seg0, { method: 'HEAD' }));
    assert.equal(segHead.status, 200);
    assert.equal(segHead.headers.get('content-length'), '1000');
    assert.equal(await segHead.text(), '');

    // A forged token or a range past the signed stream length fails closed.
    const forgedSeg = await handle(new Request(`https://proxy.test/yt/seg?id=${ID}&n=0&o=0&l=10&t=bad`));
    assert.equal(forgedSeg.status, 403);
    const pastEnd = await handle(
      new Request(`https://proxy.test/yt/seg?id=${ID}&n=0&o=${sample.length - 5}&l=100&t=${token}`)
    );
    assert.equal(pastEnd.status, 416);
    const badSeg = await handle(new Request(`https://proxy.test/yt/seg?id=${ID}&n=0&o=0&l=0&t=${token}`));
    assert.equal(badSeg.status, 400);

    // The old /yt/stream range endpoint still serves tokenized range requests.
    const streamUri = `https://proxy.test/yt/stream?id=${ID}&t=${token}`;
    const tokenSegRange = await handle(
      new Request(streamUri, { headers: { range: `bytes=${firstOffset}-${firstOffset + 999}` } })
    );
    assert.equal(tokenSegRange.status, 206);
    assert.deepEqual(
      new Uint8Array(await tokenSegRange.arrayBuffer()),
      sample.slice(firstOffset, firstOffset + 1000)
    );
    const forged = await handle(new Request(`https://proxy.test/yt/stream?id=${ID}&t=bad`));
    assert.equal(forged.status, 403);

    const bad = await handle(new Request('https://proxy.test/yt/hls?id=bad'));
    assert.equal(bad.status, 400);
    const badInit = await handle(new Request('https://proxy.test/yt/hls-init?id=bad'));
    assert.equal(badInit.status, 400);
    const head = await handle(new Request(`https://proxy.test/yt/hls?id=${ID}`, { method: 'HEAD' }));
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
  }
);

console.log('yt-proxy-hls.test.mjs: PASS');

