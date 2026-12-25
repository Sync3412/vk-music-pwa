import assert from 'node:assert/strict';

// Load sw.js as a plain service worker script with a minimal `self` shim.
const listeners = {};
globalThis.self = {
  location: { origin: 'https://app.test', href: 'https://app.test/' },
  registration: { scope: 'https://app.test/' },
  addEventListener(type, fn) {
    listeners[type] = fn;
  },
  skipWaiting() {},
  clients: { claim() {} },
};
await import('../sw.js');

const fetchHandler = listeners.fetch;
assert.equal(typeof fetchHandler, 'function');
const originalFetch = globalThis.fetch;

async function dispatch(request) {
  let responsePromise = null;
  fetchHandler({
    request,
    respondWith(value) {
      responsePromise = Promise.resolve(value);
    },
  });
  assert.ok(responsePromise, `no handler matched ${request.url}`);
  return responsePromise;
}

const encodeTarget = (value) => encodeURIComponent(value);

// Segment relay: a concrete companion backend (yt-comp6) rejects the signed
// URL with 403; the relay must retry on another companion host and answer 206
// with the requested range instead of failing on the first backend.
{
  const upstream = 'https://yt-comp6.chocolatemoo53.com/videoplayback?id=seg1&itag=140&expire=4102444800';
  const hosts = [];
  globalThis.fetch = async (url, opts = {}) => {
    hosts.push(new URL(String(url)).hostname);
    if (hosts.length === 1) return new Response('busy', { status: 403 });
    return new Response(new Uint8Array([1, 2, 3, 4, 5, 6]), {
      status: 200,
      headers: { 'content-type': 'audio/mp4' },
    });
  };
  try {
    const req = new Request(`https://app.test/ythls-seg?u=${encodeTarget(upstream)}`, {
      headers: { range: 'bytes=2-4' },
    });
    const res = await dispatch(req);
    assert.equal(res.status, 206);
    assert.equal(res.headers.get('content-range'), 'bytes 2-4/6');
    assert.deepEqual([...new Uint8Array(await res.arrayBuffer())], [3, 4, 5]);
    assert.ok(hosts.length >= 2, 'must retry on another companion backend');
    assert.notEqual(hosts[1], 'yt-comp6.chocolatemoo53.com');
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// Playlist relay: relative segment URLs are rewritten to same-origin
// /ythls-seg entries so AVPlayer's Range requests stay on the relay.
{
  const upstream = 'https://yt.chocolatemoo53.com/api/v1/hls/abc/master.m3u8?local=true';
  globalThis.fetch = async () =>
    new Response(
      ['#EXTM3U', '#EXT-X-TARGETDURATION:10', '#EXTINF:10,', 'seg0.m4s', '#EXT-X-ENDLIST'].join('\n'),
      { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } }
    );
  try {
    const req = new Request(`https://app.test/ythls.m3u8?u=${encodeTarget(upstream)}`);
    const res = await dispatch(req);
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(text.includes('https://app.test/ythls-seg?u='), 'segments must be rewritten');
    assert.ok(!/\nseg0\.m4s/.test(text));
  } finally {
    globalThis.fetch = originalFetch;
  }
}

console.log('sw-relay.test.mjs: PASS');
