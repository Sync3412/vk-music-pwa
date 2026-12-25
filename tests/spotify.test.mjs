import assert from 'node:assert/strict';
import {
  spotifyTrackId,
  trackFromSpotify,
  mergeSpotifyMeta,
  fetchSpotifyMeta,
} from '../js/spotify.js';
import { __test__ as worker } from '../worker/core.js';

// Link / URI / bare id parsing.
assert.equal(
  spotifyTrackId('https://open.spotify.com/track/0VjIjW4GlUZAMYd2vXMi3b?si=abcdef'),
  '0VjIjW4GlUZAMYd2vXMi3b'
);
assert.equal(
  spotifyTrackId('https://open.spotify.com/intl-ru/track/7qiZfU4dY1lWllzX7mPBI3'),
  '7qiZfU4dY1lWllzX7mPBI3'
);
assert.equal(spotifyTrackId('spotify:track:3n3Ppam7vgaVa1iaRUc9Lp'), '3n3Ppam7vgaVa1iaRUc9Lp');
assert.equal(spotifyTrackId('4cOdK2wGLETKBW3PvgPWqT'), '4cOdK2wGLETKBW3PvgPWqT');
assert.equal(spotifyTrackId('https://youtube.com/watch?v=abc'), '');
assert.equal(spotifyTrackId(''), '');
assert.equal(worker.extractSpotifyTrackId('https://open.spotify.com/track/0VjIjW4GlUZAMYd2vXMi3b'), '0VjIjW4GlUZAMYd2vXMi3b');

// Track shape fits the catalog/resolver contract.
const track = trackFromSpotify({
  providerId: '0VjIjW4GlUZAMYd2vXMi3b',
  title: 'Blinding Lights',
  artist: 'The Weeknd',
  album: 'After Hours',
  durationMs: 200040,
  cover: 'https://i.scdn.co/image/abc',
});
assert.equal(track.id, 'spotify:0VjIjW4GlUZAMYd2vXMi3b');
assert.equal(track.source, 'spotify');
assert.equal(track.sourceKey, '0VjIjW4GlUZAMYd2vXMi3b');
assert.equal(track.title, 'Blinding Lights');
assert.equal(track.artist, 'The Weeknd');
assert.equal(track.durationMs, 200040);
assert.equal(track.preview, false);
assert.match(track.permalink, /open\.spotify\.com\/track\/0VjIjW4GlUZAMYd2vXMi3b/);

// Merge: worker data wins over client fallbacks field by field.
const merged = mergeSpotifyMeta(
  { title: 'Song', artist: '', durationMs: 0, cover: '' },
  { title: 'Ignored Title', artist: 'Fallback Artist', durationMs: 180000, cover: 'cover.jpg', album: 'LP' },
  '4cOdK2wGLETKBW3PvgPWqT'
);
assert.equal(merged.title, 'Song');
assert.equal(merged.artist, 'Fallback Artist');
assert.equal(merged.durationMs, 180000);
assert.equal(merged.cover, 'cover.jpg');
assert.equal(merged.album, 'LP');
assert.equal(merged.permalink, 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT');
assert.equal(merged.provider, 'spotify');

// Worker embed parser: __NEXT_DATA__ deep entity with largest cover source.
const embedId = '0VjIjW4GlUZAMYd2vXMi3b';
const embedHtml = `<html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
  props: {
    pageProps: {
      state: {
        data: {
          entity: {
            type: 'track',
            id: embedId,
            uri: `spotify:track:${embedId}`,
            name: 'Blinding Lights',
            artists: [{ name: 'The Weeknd' }, { name: 'Guest' }],
            duration: 200040,
            coverArt: {
              sources: [
                { url: 'https://img/small.jpg', width: 64 },
                { url: 'https://img/big.jpg', width: 640 },
              ],
            },
            album: { name: 'After Hours' },
          },
        },
      },
    },
  },
})}</script></body></html>`;
const embed = worker.parseSpotifyEmbed(embedHtml, embedId);
assert.equal(embed.title, 'Blinding Lights');
assert.equal(embed.artist, 'The Weeknd, Guest');
assert.equal(embed.album, 'After Hours');
assert.equal(embed.durationMs, 200040);
assert.equal(embed.cover, 'https://img/big.jpg');
assert.equal(worker.parseSpotifyEmbed('<html>no data</html>', embedId), null);

// Real Spotify embed payloads put the cover in visualIdentity.image (no coverArt).
const viHtml = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
  props: {
    pageProps: {
      state: {
        data: {
          entity: {
            type: 'track',
            id: embedId,
            name: 'Shape of You',
            artists: [{ name: 'Ed Sheeran' }],
            duration: 233712,
            visualIdentity: {
              image: [
                { url: 'https://img/300.jpg', maxHeight: 300, maxWidth: 300 },
                { url: 'https://img/640.jpg', maxHeight: 640, maxWidth: 640 },
              ],
            },
          },
        },
      },
    },
  },
})}</script>`;
const viEmbed = worker.parseSpotifyEmbed(viHtml, embedId);
assert.equal(viEmbed.artist, 'Ed Sheeran');
assert.equal(viEmbed.cover, 'https://img/640.jpg');

// Client fallback: worker route unavailable -> oEmbed + iTunes Search.
const realFetch = globalThis.fetch;
try {
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.includes('open.spotify.com/oembed')) {
      return new Response(
        JSON.stringify({
          title: 'Blinding Lights',
          thumbnail_url: 'https://oembed.example/cover.jpg',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    if (target.includes('itunes.apple.com/search')) {
      return new Response(
        JSON.stringify({
          resultCount: 2,
          results: [
            {
              trackName: 'Blinding Lights (Remix)',
              artistName: 'Remixer',
              collectionName: 'Remix - Single',
              trackTimeMillis: 199000,
              artworkUrl100: 'https://is1.example/100x100bb.jpg',
            },
            {
              trackName: 'Blinding Lights',
              artistName: 'The Weeknd',
              collectionName: 'After Hours',
              trackTimeMillis: 200040,
              artworkUrl100: 'https://is1.example/100x100bb.jpg',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    throw new Error('unexpected fetch ' + target);
  };
  const meta = await fetchSpotifyMeta('https://open.spotify.com/track/0VjIjW4GlUZAMYd2vXMi3b', {
    api: {
      spotifyTrack: async () => {
        throw new Error('old proxy: not found');
      },
    },
  });
  assert.equal(meta.title, 'Blinding Lights');
  assert.equal(meta.artist, 'The Weeknd');
  assert.equal(meta.album, 'After Hours');
  assert.equal(meta.durationMs, 200040);
  assert.equal(meta.cover, 'https://is1.example/600x600bb.jpg');
} finally {
  globalThis.fetch = realFetch;
}

await assert.rejects(() => fetchSpotifyMeta('https://example.com/nope', {}), /Spotify/);
console.log('spotify.test.mjs: PASS');
