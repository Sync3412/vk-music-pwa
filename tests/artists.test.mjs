import assert from 'node:assert/strict';
import { artistKey, buildArtistPlaylists } from '../js/artists.js';

assert.equal(artistKey('  Linkin   Park '), 'linkin park');
assert.equal(artistKey(''), '');

const now = 1_800_000_000_000;
const data = {
  tracks: {
    lp1: { id: 'lp1', title: 'In the End', artist: 'Linkin Park', durationMs: 216_000, cover: 'lp1.jpg' },
    lp2: { id: 'lp2', title: 'Numb', artist: 'linkin park', durationMs: 185_000, cover: 'lp2.jpg' },
    lp3: { id: 'lp3', title: 'Clip', artist: 'Linkin Park', durationMs: 30_000 },
    lp4: { id: 'lp4', title: 'Faint', artist: 'Linkin Park', durationMs: 160_000 },
    fav: { id: 'fav', title: 'Favorite', artist: 'Fav Artist', durationMs: 200_000, cover: 'fav.jpg' },
    hated: { id: 'hated', title: 'Hated', artist: 'Fav Artist', durationMs: 210_000 },
    one: { id: 'one', title: 'One', artist: 'Solo', durationMs: 220_000 },
    unknown: { id: 'unknown', title: 'No artist', artist: '  ', durationMs: 200_000 },
  },
  favorites: ['fav', 'lp2'],
  waveStats: { lp1: { plays: 8, completions: 5 } },
  dislikes: ['hated'],
  wavePool: {},
};

const list = buildArtistPlaylists(data, { limit: 10, now });
const fav = list.find((p) => p.artist === 'Fav Artist');
assert.ok(fav, 'favorite artist is listed');
assert.deepEqual(fav.tracks.map((t) => t.id), ['fav'], 'disliked tracks are excluded from artist playlists');
assert.equal(list[0].artist, 'Fav Artist', 'favorite artist ranks first');

const lp = list.find((p) => p.key === 'linkin park');
assert.ok(lp, 'artist names are grouped case-insensitively');
assert.ok(lp.tracks.length >= 2);
assert.ok(!lp.tracks.some((t) => t.id === 'lp3'), 'preview clips never enter artist playlists');
assert.equal(lp.tracks[0].id, 'lp2', 'favorite track leads the artist playlist');
assert.equal(lp.cover, 'lp2.jpg');
assert.equal(lp.count, lp.tracks.length);
assert.equal(lp.title, lp.artist);
assert.ok(!list.some((p) => !p.key), 'tracks without an artist are skipped');

assert.equal(buildArtistPlaylists(data, { limit: 1, now }).length, 1);
const short = buildArtistPlaylists(data, { limit: 10, now, maxTracksPerArtist: 1 });
const shortLp = short.find((p) => p.key === 'linkin park');
assert.equal(shortLp.tracks.length, 1, 'maxTracksPerArtist caps each playlist');
assert.deepEqual(buildArtistPlaylists({ tracks: {} }), []);
assert.deepEqual(buildArtistPlaylists(null), []);

console.log('artists.test.mjs: PASS');
