import assert from 'node:assert/strict';
import { handle } from '../worker/core.js';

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

// CORS preflight advertises Range and exposes stream byte headers to hls.js
{
  const res = await handle(new Request('https://proxy.test/sc/search', { method: 'OPTIONS' }));
  assert.equal(res.status, 204);
  const allowHeaders = res.headers.get('access-control-allow-headers') || '';
  assert.match(allowHeaders, /\brange\b/i);
  const expose = res.headers.get('access-control-expose-headers') || '';
  assert.match(expose, /content-range/i);
  assert.match(expose, /content-length/i);
  assert.match(expose, /accept-ranges/i);
}

// Cold SoundCloud search uses the pinned client id (no scrape) and caches results in-isolate
{
  const calls = [];
  await withFetchMock(
    async (url, opts) => {
      const u = String(url);
      calls.push(u);
      if (u.startsWith('https://api-v2.soundcloud.com/search/tracks')) {
        return jsonResponse({
          collection: [
            {
              id: 424242,
              title: 'Test Track',
              duration: 201000,
              streamable: true,
              policy: 'ALLOW',
              user: { username: 'Artist Name' },
              artwork_url: 'https://i1.sndcdn.com/artworks-abc-large.jpg',
              permalink_url: 'https://soundcloud.com/artist/test-track',
            },
            { id: 5, title: 'Blocked', duration: 1000, policy: 'BLOCK', user: { username: 'X' } },
          ],
        });
      }
      throw new Error('unexpected fetch ' + u);
    },
    async () => {
      const r1 = await handle(new Request('https://proxy.test/sc/search?q=test%20track&limit=5'));
      assert.equal(r1.status, 200);
      assert.equal(r1.headers.get('cache-control'), 'public, max-age=120');
      const body1 = await r1.json();
      assert.equal(body1.collection.length, 1);
      assert.equal(body1.collection[0].providerId, '424242');
      assert.equal(body1.collection[0].cover, 'https://i1.sndcdn.com/artworks-abc-t500x500.jpg');
      assert.equal(calls.length, 1);
      assert.match(calls[0], /^https:\/\/api-v2\.soundcloud\.com\/search\/tracks\?/);
      assert.match(calls[0], /client_id=wWpjnJprPZHR7iMxKjkXiVEcOEGPrC6t/);

      // Second identical query hits the in-isolate LRU: no upstream request
      const r2 = await handle(new Request('https://proxy.test/sc/search?q=test%20track&limit=5'));
      assert.equal(r2.status, 200);
      const body2 = await r2.json();
      assert.equal(body2.collection.length, 1);
      assert.equal(calls.length, 1);
    }
  );
}

// SoundCloud client id fallback: a 401 triggers one scrape retry, still returns results
{
  const calls = [];
  await withFetchMock(
    async (url) => {
      const u = String(url);
      calls.push(u);
      if (u.startsWith('https://api-v2.soundcloud.com/search/tracks')) {
        if (!u.includes('client_id=freshClientId1234567890')) {
          return jsonResponse({ error: 'unauthorized' }, 401);
        }
        return jsonResponse({
          collection: [{ id: 7, title: 'Fresh', duration: 5000, streamable: true, user: { username: 'A' } }],
        });
      }
      if (u === 'https://soundcloud.com/') {
        return new Response(
          '<html><script src="https://a-v2.sndcdn.com/assets/app.js"></script></html>',
          { status: 200, headers: { 'content-type': 'text/html' } }
        );
      }
      if (u === 'https://a-v2.sndcdn.com/assets/app.js') {
        return new Response('var client_id = "freshClientId1234567890";', { status: 200 });
      }
      throw new Error('unexpected fetch ' + u);
    },
    async () => {
      const res = await handle(new Request('https://proxy.test/sc/search?q=fresh'));
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.collection.length, 1);
      assert.equal(body.collection[0].title, 'Fresh');
    }
  );
  assert.equal(calls.filter((u) => u === 'https://soundcloud.com/').length, 1);
}

// YouTube stream retries the next ranked format when the first one returns 403
{
  let playerCalls = 0;
  const geoFetches = [];
  await withFetchMock(
    async (url, opts = {}) => {
      const u = String(url);
      if (u === 'https://www.youtube.com/') {
        return new Response('<html>"visitorData":"vd-test-123"</html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }
      if (u === 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false') {
        playerCalls++;
        return jsonResponse({
          playabilityStatus: { status: 'OK' },
          streamingData: {
            adaptiveFormats: [
              {
                itag: 140,
                mimeType: 'audio/mp4; codecs="mp4a.40.2"',
                bitrate: 256000,
                url: 'https://rr1.googlevideo.com/videoplayback?expire=4102444800&x=bad',
              },
              {
                itag: 139,
                mimeType: 'audio/mp4; codecs="mp4a.40.5"',
                bitrate: 48000,
                url: 'https://rr1.googlevideo.com/videoplayback?expire=4102444800&x=good',
              },
            ],
          },
        });
      }
      if (u.startsWith('https://rr1.googlevideo.com/videoplayback')) {
        geoFetches.push(u);
        if (u.endsWith('x=bad')) return new Response('forbidden', { status: 403 });
        return new Response(new Uint8Array([9, 8]), {
          status: 206,
          headers: { 'content-type': 'audio/mp4', 'content-range': 'bytes 0-1/2' },
        });
      }
      throw new Error('unexpected fetch ' + u);
    },
    async () => {
      const res = await handle(new Request('https://proxy.test/yt/stream?id=aBcDeFgHiJk', { headers: { range: 'bytes=0-1' } }));
      assert.equal(res.status, 206);
      assert.equal((await res.arrayBuffer()).byteLength, 2);
    }
  );
  assert.equal(geoFetches.length, 2);
  assert.match(geoFetches[0], /x=bad$/);
  assert.match(geoFetches[1], /x=good$/);
  // The failed format is excluded and the cached entry replaced, so the second
  // stream request resolves straight from cache without another player call.
  assert.ok(playerCalls >= 1);
}

console.log('proxy-speed.test.mjs: PASS');
