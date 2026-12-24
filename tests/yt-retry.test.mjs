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

// First full profile round is rejected by YouTube's bot check; the next round
// a beat later succeeds and the stream is proxied with Range intact.
{
  let playerCalls = 0;
  const calls = [];
  await withFetchMock(
    async (url, opts = {}) => {
      const u = String(url);
      calls.push(u);
      if (u === 'https://www.youtube.com/') {
        return new Response('<html>"visitorData":"vd-test-123"</html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }
      if (u === 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false') {
        playerCalls++;
        if (playerCalls <= 4) {
          return jsonResponse({
            playabilityStatus: {
              status: 'LOGIN_REQUIRED',
              reason: "Sign in to confirm you’re not a bot",
            },
          });
        }
        return jsonResponse({
          playabilityStatus: { status: 'OK' },
          streamingData: {
            adaptiveFormats: [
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
        return new Response(new Uint8Array([1, 2]), {
          status: 206,
          headers: { 'content-type': 'audio/mp4', 'content-range': 'bytes 0-1/2' },
        });
      }
      throw new Error('unexpected fetch ' + u);
    },
    async () => {
      const res = await handle(
        new Request('https://proxy.test/yt/stream?id=aBcDeFgHiJk', { headers: { range: 'bytes=0-1' } })
      );
      assert.equal(res.status, 206);
      assert.equal(res.headers.get('content-type'), 'audio/mp4');
      assert.equal((await res.arrayBuffer()).byteLength, 2);
    }
  );
  assert.equal(playerCalls, 5, 'expected one retry round after the first four profiles');
  assert.equal(calls.filter((u) => u.startsWith('https://rr1.googlevideo.com')).length, 1);
}

// When every InnerTube profile is bot-checked, the watch page's
// ytInitialPlayerResponse provides a direct audio format as the final fallback.
{
  let playerCalls = 0;
  let watchCalls = 0;
  await withFetchMock(
    async (url) => {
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
          playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm you’re not a bot' },
        });
      }
      if (u.startsWith('https://www.youtube.com/watch?v=HtMlFbVid01')) {
        watchCalls++;
        const initial = {
          playabilityStatus: { status: 'OK' },
          streamingData: {
            adaptiveFormats: [
              {
                itag: 140,
                mimeType: 'audio/mp4; codecs="mp4a.40.2"',
                bitrate: 128000,
                url: 'https://rr1.googlevideo.com/videoplayback?expire=4102444800&html=good',
              },
            ],
          },
        };
        return new Response(`<html><script>var ytInitialPlayerResponse = ${JSON.stringify(initial)};var meta = 1;</script></html>`, {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }
      if (u.startsWith('https://rr1.googlevideo.com/videoplayback')) {
        return new Response(new Uint8Array([4, 5]), {
          status: 206,
          headers: { 'content-type': 'audio/mp4', 'content-range': 'bytes 0-1/2' },
        });
      }
      throw new Error('unexpected fetch ' + u);
    },
    async () => {
      const res = await handle(
        new Request('https://proxy.test/yt/stream?id=HtMlFbVid01', { headers: { range: 'bytes=0-1' } })
      );
      assert.equal(res.status, 206);
      assert.equal((await res.arrayBuffer()).byteLength, 2);
    }
  );
  assert.equal(playerCalls, 8, 'two InnerTube rounds should run before HTML fallback');
  assert.equal(watchCalls, 1);
}

// A video that is genuinely unavailable stops after a single round instead of
// burning all retries.
{
  let playerCalls = 0;
  await withFetchMock(
    async (url) => {
      if (String(url) === 'https://www.youtube.com/') {
        return new Response('<html>"visitorData":"vd-test-123"</html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }
      if (String(url) === 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false') {
        playerCalls++;
        return jsonResponse({ playabilityStatus: { status: 'UNPLAYABLE', reason: 'Видео недоступно' } });
      }
      throw new Error('unexpected fetch ' + url);
    },
    async () => {
      const res = await handle(new Request('https://proxy.test/yt/stream?id=zYxWvUtSrQp'));
      assert.equal(res.status, 502);
      const body = await res.json();
      assert.match(body.error, /YouTube: не удалось получить аудио/);
    }
  );
  assert.equal(playerCalls, 4, 'unplayable video should not retry rounds');
}

console.log('yt-retry.test.mjs: PASS');
