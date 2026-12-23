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

// Stream resolves audio via InnerTube, probes the URL, then proxies Range bytes
{
  const calls = [];
  const cachedId = 'dQw4w9WgXcQ';
  await withFetchMock(
    async (url, opts) => {
      const u = String(url);
      calls.push({ url: u, opts });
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
        const range = opts.headers.range;
        if (range === 'bytes=0-1') {
          return new Response(new Uint8Array([1, 2]), {
            status: 206,
            headers: { 'content-type': 'audio/mp4', 'content-range': 'bytes 0-1/3449447' },
          });
        }
        return new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 206,
          headers: {
            'content-type': 'audio/mp4',
            'content-range': 'bytes 0-4095/3449447',
            'content-length': '4096',
            'accept-ranges': 'bytes',
          },
        });
      }
      throw new Error('unexpected fetch ' + u);
    },
    async () => {
      const res = await handle(
        new Request(`https://proxy.test/yt/stream?id=${cachedId}`, {
          headers: { range: 'bytes=0-4095' },
        })
      );
      assert.equal(res.status, 206);
      assert.equal(res.headers.get('content-type'), 'audio/mp4');
      assert.equal(res.headers.get('content-range'), 'bytes 0-4095/3449447');
      assert.equal(res.headers.get('accept-ranges'), 'bytes');
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
      assert.equal((await res.arrayBuffer()).byteLength, 4);
    }
  );
  assert.equal(calls.length, 3);
  assert.equal(calls[0].url, 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false');
  const playerBody = JSON.parse(calls[0].opts.body);
  assert.equal(playerBody.context.client.clientName, 'VISIONOS');
  assert.equal(playerBody.videoId, cachedId);
  assert.equal(calls[0].opts.headers['x-youtube-client-name'], '101');
  // Highest bitrate audio/mp4 ranked above webm and chosen first
  assert.match(calls[1].url, /x=mp4$/);
  assert.equal(calls[1].opts.headers.range, 'bytes=0-1');
  assert.match(calls[2].url, /x=mp4$/);
  assert.equal(calls[2].opts.headers.range, 'bytes=0-4095');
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
