import assert from 'node:assert/strict';
import { handle, __test__ } from '../worker/core.js';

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

const TRACK_ID = '987654321';
const PLAYLIST_URL =
  'https://playback.media-streaming.soundcloud.cloud/abc/aac_160k/123/playlist.m3u8?expires=4102444800&Signature=pl';
const INIT_URL =
  'https://playback.media-streaming.soundcloud.cloud/abc/aac_160k/123/init.mp4?expires=4102444800&Signature=init';
const SEG_URL =
  'https://playback.media-streaming.soundcloud.cloud/abc/aac_160k/123/data000.m4s?expires=4102444800&Signature=seg';

const calls = [];
const mockFetch = async (url, opts = {}) => {
  const u = String(url);
  calls.push({ url: u, opts });
  if (u === 'https://soundcloud.com/') {
    return new Response('<script src="https://a-v2.sndcdn.com/assets/app-123.js"></script>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    });
  }
  if (u === 'https://a-v2.sndcdn.com/assets/app-123.js') {
    return new Response('client_id:"abcdefghijklmnopqrstuvwxyz012345"', { status: 200 });
  }
  if (u.startsWith(`https://api-v2.soundcloud.com/tracks/${TRACK_ID}?`)) {
    return jsonResponse({
      id: Number(TRACK_ID),
      policy: 'ALLOW',
      media: {
        transcodings: [
          {
            quality: 'sq',
            format: { protocol: 'hls', mime_type: 'audio/mp4; codecs="mp4a.40.2"' },
            url: `https://api-v2.soundcloud.com/media/soundcloud:tracks:${TRACK_ID}/stream/hls`,
          },
        ],
      },
    });
  }
  if (u.startsWith('https://api-v2.soundcloud.com/media/soundcloud:tracks:')) {
    return jsonResponse({ url: PLAYLIST_URL });
  }
  if (u === PLAYLIST_URL) {
    return new Response(
      [
        '#EXTM3U',
        '#EXT-X-VERSION:7',
        `#EXT-X-MAP:URI="${INIT_URL}"`,
        '#EXTINF:10.0,',
        SEG_URL,
        '#EXT-X-ENDLIST',
      ].join('\n'),
      { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } }
    );
  }
  if (u === INIT_URL || u === SEG_URL) {
    const body = new Uint8Array([1, 2, 3, 4]);
    return new Response(body, {
      status: 206,
      headers: {
        'content-type': 'audio/mp4',
        'content-range': 'bytes 0-3/4',
        'content-length': '4',
      },
    });
  }
  throw new Error('unexpected fetch ' + u);
};

await withFetchMock(mockFetch, async () => {
  // /sc/stream hands back a Worker URL, never the raw SoundCloud CDN URL.
  const sres = await handle(new Request(`https://proxy.test/sc/stream?id=${TRACK_ID}`));
  const stream = await sres.json();
  assert.equal(sres.status, 200);
  assert.equal(stream.protocol, 'hls');
  assert.equal(stream.url, `https://proxy.test/sc/hls.m3u8?id=${TRACK_ID}`);

  // /sc/hls.m3u8 (Safari native HLS prefers a manifest extension) rewrites the
  // playlist: every media URI points back at /sc/seg.
  const hres = await handle(new Request(`https://proxy.test/sc/hls.m3u8?id=${TRACK_ID}`));
  const playlist = await hres.text();
  assert.equal(hres.status, 200);
  assert.match(hres.headers.get('content-type'), /mpegurl/);
  assert.ok(!playlist.includes('playback.media-streaming.soundcloud.cloud'), 'raw CDN URL leaked');
  assert.match(playlist, /#EXT-X-MAP:URI="https:\/\/proxy\.test\/sc\/seg\?u=/);
  const mediaLines = playlist.split('\n').filter((l) => l && !l.startsWith('#'));
  assert.equal(mediaLines.length, 1);
  assert.match(mediaLines[0], /^https:\/\/proxy\.test\/sc\/seg\?u=/);

  // /sc/hls (legacy alias) stays supported for already-cached clients.
  const legacy = await handle(new Request(`https://proxy.test/sc/hls?id=${TRACK_ID}`));
  assert.equal(legacy.status, 200);
  assert.match(await legacy.text(), /#EXT-X-MAP/);

  const segPath = new URL(mediaLines[0]);
  const sgres = await handle(new Request(segPath.href, { headers: { range: 'bytes=0-3' } }));
  assert.equal(sgres.status, 206);
  assert.equal(sgres.headers.get('content-type'), 'audio/mp4');
  assert.equal(sgres.headers.get('content-range'), 'bytes 0-3/4');
  assert.equal(sgres.headers.get('access-control-allow-origin'), '*');
  assert.equal((await sgres.arrayBuffer()).byteLength, 4);
  const segCall = calls.find((c) => c.url === SEG_URL);
  assert.ok(segCall, 'segment was not fetched upstream');
  assert.equal(segCall.opts.headers.range, 'bytes=0-3');

  // /sc/seg refuses hosts outside SoundCloud's CDNs and never calls them.
  const before = calls.length;
  const evil = __test__.base64UrlEncode('https://evil.example/seg.mp4');
  const bad = await handle(new Request(`https://proxy.test/sc/seg?u=${evil}`));
  assert.equal(bad.status, 403);
  assert.equal(calls.length, before, 'forbidden host was fetched');
});

// Playlist rewriting leaves comments intact and resolves relative URIs.
{
  const out = __test__.rewriteScPlaylist(
    ['#EXTM3U', '#EXT-X-TARGETDURATION:10', '#EXTINF:9.5,', 'seg-1.m4s'].join('\n'),
    'https://playback.media-streaming.soundcloud.cloud/a/b/playlist.m3u8',
    'https://proxy.test'
  );
  const lines = out.split('\n');
  assert.equal(lines[0], '#EXTM3U');
  assert.equal(lines[1], '#EXT-X-TARGETDURATION:10');
  assert.equal(lines[2], '#EXTINF:9.5,');
  const encoded = new URL(lines[3]).searchParams.get('u');
  assert.equal(
    __test__.base64UrlDecode(encoded),
    'https://playback.media-streaming.soundcloud.cloud/a/b/seg-1.m4s'
  );
}

// A transient 503/429 on the playlist or segment gets one short retry, and an
// expired signed playlist URL (403) drops the cached entry and re-resolves a
// fresh URL before giving up.
{
  const id = '555000111';
  const playlistA = 'https://playback.media-streaming.soundcloud.cloud/aac/old/playlist.m3u8?expires=4102444800&sig=a';
  const playlistB = 'https://playback.media-streaming.soundcloud.cloud/aac/new/playlist.m3u8?expires=4102444800&sig=b';
  const seg = 'https://playback.media-streaming.soundcloud.cloud/aac/new/seg0.m4s?expires=4102444800&sig=s';
  let resolveCalls = 0;
  let playlistAFetches = 0;
  let playlistBFetches = 0;
  let segFetches = 0;
  const fetchMock = async (url) => {
    const u = String(url);
    if (u === 'https://soundcloud.com/') {
      return new Response('<script src="https://a-v2.sndcdn.com/assets/app-999.js"></script>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }
    if (u === 'https://a-v2.sndcdn.com/assets/app-999.js') {
      return new Response('client_id:"zyxwvutsrqponmlkjihgfedcba987654"', { status: 200 });
    }
    if (u.startsWith(`https://api-v2.soundcloud.com/tracks/${id}?`)) {
      return jsonResponse({
        id: Number(id),
        policy: 'ALLOW',
        media: {
          transcodings: [
            {
              quality: 'sq',
              format: { protocol: 'hls', mime_type: 'audio/mp4' },
              url: `https://api-v2.soundcloud.com/media/soundcloud:tracks:${id}/stream/hls`,
            },
          ],
        },
      });
    }
    if (u.startsWith('https://api-v2.soundcloud.com/media/soundcloud:tracks:')) {
      resolveCalls++;
      return jsonResponse({ url: resolveCalls === 1 ? playlistA : playlistB });
    }
    if (u === playlistA) {
      playlistAFetches++;
      if (playlistAFetches === 1) {
        return new Response(
          ['#EXTM3U', '#EXT-X-TARGETDURATION:10', '#EXTINF:10,', seg, '#EXT-X-ENDLIST'].join('\n'),
          { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } }
        );
      }
      if (playlistAFetches === 2) return new Response('rate limited', { status: 429 });
      return new Response('expired', { status: 403 });
    }
    if (u === playlistB) {
      playlistBFetches++;
      return new Response(
        ['#EXTM3U', '#EXT-X-TARGETDURATION:10', '#EXTINF:10,', seg, '#EXT-X-ENDLIST'].join('\n'),
        { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } }
      );
    }
    if (u === seg) {
      segFetches++;
      if (segFetches === 1) return new Response('busy', { status: 503 });
      return new Response(new Uint8Array([9, 8, 7, 6]), {
        status: 200,
        headers: { 'content-type': 'audio/mp4', 'content-length': '4' },
      });
    }
    throw new Error('unexpected fetch ' + u);
  };
  await withFetchMock(fetchMock, async () => {
    // Seed the cache with playlistA.
    const seed = await handle(new Request(`https://proxy.test/sc/hls.m3u8?id=${id}`));
    assert.equal(seed.status, 200);

    // 429 retries once; 403 drops the cached entry and re-resolves playlistB.
    const list = await handle(new Request(`https://proxy.test/sc/hls.m3u8?id=${id}`));
    assert.equal(list.status, 200);
    const text = await list.text();
    assert.match(text, /\/sc\/seg\?u=/);
    assert.equal(resolveCalls, 2);
    assert.equal(playlistAFetches, 3, 'seed 200 -> 429 retry -> 403 refresh');
    assert.equal(playlistBFetches, 1);

    // Extract the rewritten segment URL and exercise one transient 503 retry.
    const segHref = text.split('\n').find((l) => l.startsWith('https://proxy.test/sc/seg?'));
    assert.ok(segHref);
    const segRes = await handle(new Request(segHref));
    assert.equal(segRes.status, 200);
    assert.deepEqual(new Uint8Array(await segRes.arrayBuffer()), new Uint8Array([9, 8, 7, 6]));
    assert.equal(segFetches, 2);
  });
}

console.log('sc-hls.test.mjs: PASS');
