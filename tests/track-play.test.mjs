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

const PLAYLIST_URL =
  'https://playback.media-streaming.soundcloud.cloud/abc/aac_160k/777/playlist.m3u8?expires=4102444800&Signature=pl';

const scTrack = (id, title, user, durationMs, { snipped = false } = {}) => ({
  id: Number(id),
  title,
  user: { username: user },
  duration: durationMs,
  full_duration: durationMs,
  policy: 'ALLOW',
  streamable: true,
  permalink_url: `https://soundcloud.com/${user}/${id}`,
  artwork_url: 'https://i1.sndcdn.com/artworks-x-large.jpg',
  media: {
    transcodings: [
      {
        quality: 'sq',
        snipped,
        format: { protocol: 'hls', mime_type: 'audio/mp4' },
        url: `https://api-v2.soundcloud.com/media/soundcloud:tracks:${id}/stream/hls`,
      },
    ],
  },
});

const GOOD_ID = '777001';
const DECOY_ID = '777002';

const fetchMock = async (url) => {
  const u = String(url);
  if (u === 'https://soundcloud.com/') {
    return new Response('<script src="https://a-v2.sndcdn.com/assets/app-555.js"></script>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    });
  }
  if (u === 'https://a-v2.sndcdn.com/assets/app-555.js') {
    return new Response('client_id:"abcdefghijklmnopqrstuvwxyz012345"', { status: 200 });
  }
  if (u.startsWith('https://api-v2.soundcloud.com/search/tracks?')) {
    const q = new URL(u).searchParams.get('q') || '';
    if (/nomatch/i.test(q)) return jsonResponse({ collection: [] });
    return jsonResponse({
      collection: [
        // A 30-second SNIP preview: must be rejected even though the title matches.
        scTrack('777003', 'Небо и Земля', 'Radio', 30_000, { snipped: true }),
        // Wrong song: title does not match.
        scTrack(DECOY_ID, 'Совсем другая песня', 'Radio', 210_000),
        // The real match.
        scTrack(GOOD_ID, 'Небо и Земля', 'Radio Record', 212_000),
      ],
    });
  }
  if (u.startsWith('https://api-v2.soundcloud.com/tracks/')) {
    const id = u.match(/tracks\/(\d+)/)[1];
    if (id === '404404') return new Response('not found', { status: 404 });
    return jsonResponse(scTrack(id, 'Небо и Земля', 'Radio Record', 212_000));
  }
  if (u.startsWith('https://api-v2.soundcloud.com/media/soundcloud:tracks:')) {
    return jsonResponse({ url: PLAYLIST_URL });
  }
  throw new Error('unexpected fetch ' + u);
};

await withFetchMock(fetchMock, async () => {
  // 1) Known SoundCloud id: one call returns a ready verified stream URL.
  {
    const res = await handle(new Request(`https://proxy.test/track/play?provider=soundcloud&id=${GOOD_ID}`));
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.providerId, GOOD_ID);
    assert.equal(data.stream.protocol, 'hls');
    assert.equal(data.stream.verified, true);
    assert.equal(data.stream.url, `https://proxy.test/sc/hls.m3u8?id=${GOOD_ID}`);
  }

  // 2) Catalog track by title/artist/duration: server searches, rejects the
  //    preview/wrong candidates and resolves the real match in the same call.
  {
    const qs = new URLSearchParams({
      title: 'Небо и Земля',
      artist: 'Radio Record',
      dur: '212000',
    });
    const res = await handle(new Request(`https://proxy.test/track/play?${qs}`));
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.provider, 'soundcloud');
    assert.equal(data.providerId, GOOD_ID);
    assert.ok(data.score >= 2, 'match score stays above the acceptance floor');
    assert.equal(data.stream.protocol, 'hls');
    assert.equal(data.stream.verified, true);
    assert.equal(data.stream.url, `https://proxy.test/sc/hls.m3u8?id=${GOOD_ID}`);
  }

  // 3) No matching candidate: ok:false with a clear error, never a throw.
  {
    const qs = new URLSearchParams({ title: 'nomatch', artist: 'nothing' });
    const res = await handle(new Request(`https://proxy.test/track/play?${qs}`));
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, false);
    assert.match(String(data.error), /SoundCloud/);
  }

  // 4) Dead SoundCloud id resolves to ok:false rather than a 500.
  {
    const res = await handle(new Request('https://proxy.test/track/play?provider=soundcloud&id=404404'));
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, false);
  }

  // 5) Missing inputs are rejected; non-GET is rejected.
  {
    const empty = await handle(new Request('https://proxy.test/track/play'));
    assert.equal(empty.status, 400);
    const post = await handle(new Request('https://proxy.test/track/play?title=x', { method: 'POST' }));
    assert.equal(post.status, 405);
  }
});

// Exported matcher: title/artist coverage and duration drive the score.
{
  const wanted = { title: 'Небо и Земля', artist: 'Radio Record', durationMs: 212_000 };
  const good = __test__.scMatchScore(wanted, {
    title: 'Небо и Земля',
    artist: 'Radio Record',
    durationSec: 212,
    preview: false,
  });
  const wrong = __test__.scMatchScore(wanted, {
    title: 'Совсем другая песня',
    artist: 'Radio Record',
    durationSec: 212,
    preview: false,
  });
  const remix = __test__.scMatchScore(wanted, {
    title: 'Небо и Земля (Remix)',
    artist: 'Radio Record',
    durationSec: 212,
    preview: false,
  });
  assert.ok(good > 2, 'exact match passes the floor');
  assert.equal(wrong, -1, 'unrelated title is rejected');
  assert.ok(remix < good, 'an unwanted remix loses to the original');
  assert.equal(__test__.normTrackText('Track (Official Video) [HD]'), 'track');
}

console.log('track-play.test.mjs: PASS');
