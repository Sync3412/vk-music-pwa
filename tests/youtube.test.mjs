import assert from 'node:assert/strict';
import { handle } from '../worker/core.js';
import { Api } from '../js/api.js';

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

// InnerTube search is blocked from the Worker IP, HTML results are parsed as fallback
{
  const calls = [];
  const html = `<html><script>var ytInitialData = ${JSON.stringify({
    contents: {
      twoColumnSearchResultsRenderer: {
        primaryContents: {
          sectionListRenderer: {
            contents: [
              {
                itemSectionRenderer: {
                  contents: [
                    {
                      videoRenderer: {
                        videoId: 'dQw4w9WgXcQ',
                        title: { runs: [{ text: 'Rick Astley - Never Gonna Give You Up' }] },
                        ownerText: { runs: [{ text: 'Rick Astley' }] },
                        lengthText: { simpleText: '3:33' },
                        thumbnail: { thumbnails: [{ url: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hq720.jpg' }] },
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
      },
    },
  })}; var other = 1;</script></html>`;
  await withFetchMock(
    async (url, opts) => {
      calls.push({ url: String(url), opts });
      if (String(url).includes('/youtubei/v1/search')) {
        return jsonResponse({ error: 'blocked' }, 403);
      }
      if (String(url).startsWith('https://www.youtube.com/results?')) {
        return new Response(html, { status: 200, headers: { 'content-type': 'text/html' } });
      }
      throw new Error('unexpected fetch ' + url);
    },
    async () => {
      const res = await handle(
        new Request('https://proxy.test/yt/search?q=rick%20astley&limit=3')
      );
      const body = await res.json();
      assert.equal(res.status, 200);
      assert.equal(body.collection.length, 1);
      assert.deepEqual(body.collection[0], {
        provider: 'youtube',
        providerId: 'dQw4w9WgXcQ',
        title: 'Rick Astley - Never Gonna Give You Up',
        artist: 'Rick Astley',
        durationSec: 213,
        cover: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hq720.jpg',
        permalink: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        streamable: true,
      });
    }
  );
  assert.equal(calls.length, 2);
  assert.match(calls[0].url, /youtubei\/v1\/search/);
  assert.match(calls[1].url, /^https:\/\/www\.youtube\.com\/results\?search_query=rick%20astley/);
}

// Stream resolves audio via InnerTube, then proxies Range bytes in one fetch
{
  const calls = [];
  const cachedId = 'dQw4w9WgXcQ';
  await withFetchMock(
    async (url, opts) => {
      const u = String(url);
      calls.push({ url: u, opts });
      if (u === 'https://www.youtube.com/') {
        return new Response('<html>"visitorData":"vd-test-123"</html>', {
          status: 200,
          headers: { 'content-type': 'text/html', 'set-cookie': 'VISITOR_INFO1_LIVE=vd-cookie; Path=/' },
        });
      }
      if (u === 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false') {
        return jsonResponse({
          playabilityStatus: { status: 'OK' },
          streamingData: {
            adaptiveFormats: [
              {
                itag: 251,
                mimeType: 'audio/webm; codecs="opus"',
                bitrate: 160000,
                url: 'https://rr1.googlevideo.com/videoplayback?expire=4102444800&x=webm',
              },
              {
                itag: 140,
                mimeType: 'audio/mp4; codecs="mp4a.40.2"',
                bitrate: 128000,
                url: 'https://rr1.googlevideo.com/videoplayback?expire=4102444800&x=mp4',
              },
            ],
          },
        });
      }
      if (u.startsWith('https://rr1.googlevideo.com/videoplayback')) {
        return new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 206,
          headers: {
            'content-type': 'audio/mp4',
            'content-range': 'bytes 0-3/3449447',
            'content-length': '4',
            'accept-ranges': 'bytes',
          },
        });
      }
      throw new Error('unexpected fetch ' + u);
    },
    async () => {
      const res = await handle(
        new Request(`https://proxy.test/yt/stream?id=${cachedId}`, {
          headers: { range: 'bytes=0-3' },
        })
      );
      assert.equal(res.status, 206);
      assert.equal(res.headers.get('content-type'), 'audio/mp4');
      assert.equal(res.headers.get('content-range'), 'bytes 0-3/3449447');
      assert.equal(res.headers.get('content-length'), '4');
      assert.equal(res.headers.get('accept-ranges'), 'bytes');
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
      assert.equal((await res.arrayBuffer()).byteLength, 4);
    }
  );
  const visitorCall = calls.find((c) => c.url === 'https://www.youtube.com/');
  assert.ok(visitorCall, 'fetches YouTube visitorData once per session');
  const playerCalls = calls.filter((c) => c.url === 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false');
  const googlevideoCalls = calls.filter((c) => c.url.startsWith('https://rr1.googlevideo.com/'));
  // All client profiles (and the HTML page) race in parallel; the first OK
  // entry wins without waiting for slower/challenged clients.
  assert.equal(playerCalls.length, 4);
  assert.equal(googlevideoCalls.length, 1);
  const playerCall = playerCalls[0];
  const playerBody = JSON.parse(playerCall.opts.body);
  assert.equal(playerBody.context.client.clientName, 'VISIONOS');
  assert.equal(playerBody.context.client.visitorData, 'vd-test-123');
  assert.equal(playerBody.videoId, cachedId);
  assert.equal(playerCall.opts.headers['x-youtube-client-name'], '101');
  assert.equal(playerCall.opts.headers['x-goog-visitor-id'], 'vd-test-123');
  assert.match(playerCall.opts.headers.cookie, /VISITOR_INFO1_LIVE=vd-cookie/);
  // Highest bitrate audio/mp4 ranked above webm and fetched directly with the
  // caller's Range: no extra server-side probe round trip.
  assert.match(googlevideoCalls[0].url, /x=mp4$/);
  assert.equal(googlevideoCalls[0].opts.headers.range, 'bytes=0-3');
}

// Open-ended client range is pumped as bounded 1 MiB upstream chunks under a
// single 206 so googlevideo does not throttle the whole-file request.
{
  const id = 'pumpVid0001';
  const total = 2 * 1024 * 1024;
  const upstreamRanges = [];
  await withFetchMock(
    async (url, opts = {}) => {
      const u = String(url);
      if (u === 'https://www.youtube.com/') {
        return new Response('<html>"visitorData":"vd-pump"</html>', { status: 200 });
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
                contentLength: String(total),
                url: 'https://rr1.googlevideo.com/videoplayback?expire=4102444800&x=pump',
              },
            ],
          },
        });
      }
      if (u.startsWith('https://rr1.googlevideo.com/videoplayback')) {
        const range = opts.headers.range;
        upstreamRanges.push(range);
        const m = /^bytes=(\d+)-(\d+)$/.exec(range);
        assert.ok(m, 'upstream range must be bounded');
        const start = Number(m[1]);
        const end = Number(m[2]);
        const size = end - start + 1;
        return new Response(new Uint8Array(size).fill(7), {
          status: 206,
          headers: {
            'content-type': 'audio/mp4',
            'content-range': `bytes ${start}-${end}/${total}`,
            'content-length': String(size),
          },
        });
      }
      throw new Error('unexpected fetch ' + u);
    },
    async () => {
      const res = await handle(new Request(`https://proxy.test/yt/stream?id=${id}`, { headers: { range: 'bytes=0-' } }));
      assert.equal(res.status, 206);
      assert.equal(res.headers.get('content-range'), `bytes 0-${total - 1}/${total}`);
      assert.equal(res.headers.get('content-length'), String(total));
      const body = new Uint8Array(await res.arrayBuffer());
      assert.equal(body.length, total);
    }
  );
  // Startup pulls a short first slice so audio can start while the rest
  // streams; subsequent slices use the full 1 MiB chunk.
  assert.deepEqual(upstreamRanges, [
    `bytes=0-${256 * 1024 - 1}`,
    `bytes=${256 * 1024}-${256 * 1024 + 1024 * 1024 - 1}`,
    `bytes=${256 * 1024 + 1024 * 1024}-${total - 1}`,
  ]);

  // Out-of-range request returns 416 with the actual total, not a 502.
  await withFetchMock(
    async (url) => {
      const u = String(url);
      if (u === 'https://www.youtube.com/') return new Response('<html>"visitorData":"vd-pump"</html>');
      if (u === 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false') {
        return jsonResponse({
          playabilityStatus: { status: 'OK' },
          streamingData: {
            adaptiveFormats: [
              {
                itag: 140,
                mimeType: 'audio/mp4',
                bitrate: 128000,
                contentLength: String(total),
                url: 'https://rr1.googlevideo.com/videoplayback?expire=4102444800&x=oob',
              },
            ],
          },
        });
      }
      throw new Error('should not fetch upstream media: ' + u);
    },
    async () => {
      const res = await handle(
        new Request(`https://proxy.test/yt/stream?id=${id}`, { headers: { range: `bytes=${total}-${total + 1}` } })
      );
      assert.equal(res.status, 416);
      assert.equal(res.headers.get('content-range'), `bytes */${total}`);
    }
  );
}

// A gated profile URL answers 206 to tiny probes but 403 past ~1 MiB; the
// stream handler must skip that client and resolve through the next profile.
{
  const calls = [];
  const id = 'fbVid000001';
  await withFetchMock(
    async (url, opts = {}) => {
      const u = String(url);
      calls.push({ url: u, opts });
      if (u === 'https://www.youtube.com/') {
        return new Response('<html>"visitorData":"vd-fb"</html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }
      if (u === 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false') {
        const body = JSON.parse(opts.body);
        const client = body.context.client.clientName;
        const gate = client === 'VISIONOS' ? 'gated' : client === 'IOS' ? 'ungated' : '';
        if (!gate) return jsonResponse({ playabilityStatus: { status: 'LOGIN_REQUIRED' } });
        return jsonResponse({
          playabilityStatus: { status: 'OK' },
          streamingData: {
            adaptiveFormats: [
              {
                itag: 140,
                mimeType: 'audio/mp4; codecs="mp4a.40.2"',
                bitrate: 128000,
                url: `https://rr1.googlevideo.com/videoplayback?expire=4102444800&g=${gate}`,
              },
            ],
          },
        });
      }
      if (u.startsWith('https://rr1.googlevideo.com/videoplayback')) {
        if (u.includes('g=gated')) return new Response('', { status: 403 });
        return new Response(new Uint8Array([9, 9]), {
          status: 206,
          headers: {
            'content-type': 'audio/mp4',
            'content-range': 'bytes 2000000-2000001/9000000',
            'content-length': '2',
          },
        });
      }
      throw new Error('unexpected fetch ' + u);
    },
    async () => {
      const res = await handle(
        new Request(`https://proxy.test/yt/stream?id=${id}`, {
          headers: { range: 'bytes=2000000-2000001' },
        })
      );
      assert.equal(res.status, 206);
      assert.equal(res.headers.get('content-range'), 'bytes 2000000-2000001/9000000');
      assert.equal((await res.arrayBuffer()).byteLength, 2);
    }
  );
  const playerClients = calls
    .filter((c) => c.url.includes('/youtubei/v1/player'))
    .map((c) => JSON.parse(c.opts.body).context.client.clientName);
  assert.equal(playerClients[0], 'VISIONOS');
  assert.ok(playerClients.includes('IOS'));
  const gvUrls = calls.filter((c) => c.url.startsWith('https://rr1.googlevideo.com/'));
  assert.ok(gvUrls.some((c) => c.url.includes('g=gated')));
  assert.equal(gvUrls[gvUrls.length - 1].url.includes('g=ungated'), true);
}

// Bad video id rejected before any upstream call
{
  const res = await handle(new Request('https://proxy.test/yt/stream?id=bad'));
  assert.equal(res.status, 400);
}

// Api client routes YouTube search and builds proxy stream URL
{
  const calls = [];
  const api = new Api(() => 'https://proxy.test/');
  await withFetchMock(
    async (url, opts) => {
      calls.push(String(url));
      return jsonResponse({ collection: [{ providerId: 'abc', title: 'T' }] });
    },
    async () => {
      const items = await api.ytSearch('test query', 5);
      assert.equal(items.length, 1);
    }
  );
  assert.equal(calls[0], 'https://proxy.test/yt/search?q=test%20query&limit=5');
  assert.deepEqual(api.ytStream('dQw4w9WgXcQ'), {
    url: 'https://proxy.test/yt/stream?id=dQw4w9WgXcQ',
    protocol: 'http',
  });
}

console.log('youtube.test.mjs: PASS');
