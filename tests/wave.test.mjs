import assert from 'node:assert/strict';
import { buildWave, pickDiscoverySeeds, scoreTracks } from '../js/wave.js';

const data = {
  tracks: {
    a: { id: 'a', title: 'A', artist: 'Artist1' },
    b: { id: 'b', title: 'B', artist: 'Artist2' },
    c: { id: 'c', title: 'C', artist: 'Artist1' },
    d: { id: 'd', title: 'D', artist: 'Artist3' },
  },
  favorites: ['a'],
  playlists: [{ id: 'p', trackIds: ['a', 'b', 'c'] }],
  waveStats: { c: { plays: 3, completions: 2 } },
  wavePool: {},
};

// deterministic RNG for test
const rng = () => 0.42;

const scores = scoreTracks(data, { now: 1_800_000_000_000 });
assert.ok(scores.a > scores.d, 'favorite track should outweigh non-favorite');

const q1 = buildWave(data, { count: 4, random: rng });
assert.equal(q1.length, 4);
assert.equal(new Set(q1).size, 4, 'no duplicates');
assert.ok(q1.includes('a'), 'favorite should be in the wave');

// Excluded ids are not repeated until catalog is exhausted
const q2 = buildWave(data, { count: 2, exclude: ['a', 'b'], random: rng });
assert.ok(!q2.includes('a') && !q2.includes('b'));

// Wave is random-ish: different RNG gives a different order
const q3 = buildWave(data, { count: 4, random: () => 0.9 });
assert.equal(q3.length, 4);
assert.notDeepEqual(q1, q3);

// Disliked tracks never come back (even when they are favorites) and lose affinity.
const dislikedScores = scoreTracks({ ...data, dislikes: ['a', 'b'] }, { now: 1_800_000_000_000 });
assert.ok(dislikedScores.a <= 0.15 && dislikedScores.b <= 0.15, 'disliked tracks are floored');
const q4 = buildWave({ ...data, dislikes: ['a', 'b'] }, { count: 2, random: rng });
assert.deepEqual(q4.sort(), ['c', 'd'], 'dislikes are excluded while usable tracks remain');
const likeAfterDislike = scoreTracks(
  {
    tracks: {
      ...data.tracks,
      e: { id: 'e', title: 'E', artist: 'Artist2' },
    },
    dislikes: ['b'],
  },
  { now: 1_800_000_000_000 }
);
const plainScores = scoreTracks(
  {
    tracks: {
      ...data.tracks,
      e: { id: 'e', title: 'E', artist: 'Artist2' },
    },
  },
  { now: 1_800_000_000_000 }
);
assert.ok(likeAfterDislike.e < plainScores.e, 'dislike lowers the artist affinity for neighbours');

// Every track disliked: wave still returns tracks rather than going empty.
const qAll = buildWave({ ...data, dislikes: ['a', 'b', 'c', 'd'] }, { count: 2, random: rng });
assert.equal(qAll.length, 2);

// Discovery seeds: favorites/likes rank first, dislikes and excluded artists drop out.
const seedData = {
  tracks: {
    fav: { id: 'fav', title: 'Fav', artist: 'Favorite Artist', metrics: { sourceLiked: true } },
    online: {
      id: 'online:soundcloud:123',
      title: 'Online',
      artist: 'Online Artist',
      source: 'soundcloud',
      sourceKey: '123',
    },
    liked: { id: 'liked', title: 'Liked', artist: 'Liked Artist', metrics: { sourceLiked: true } },
    skipped: { id: 'skipped', title: 'Skip', artist: 'Skipped Artist' },
    banned: { id: 'banned', title: 'Ban', artist: 'Banned Artist' },
    plain: { id: 'plain', title: 'Plain', artist: 'Plain Artist' },
  },
  favorites: ['fav', 'online:soundcloud:123'],
  waveStats: {
    skipped: { plays: 4, skips: 6, lastPlayedAt: 1_799_999_000_000 },
    banned: { plays: 2, dislikes: 1 },
  },
  dislikes: ['banned'],
};
const seeds = pickDiscoverySeeds(seedData, {
  count: 3,
  random: () => 0.01,
  now: 1_800_000_000_000,
});
assert.equal(seeds.length, 3);
assert.equal(new Set(seeds.map((t) => t.id)).size, 3, 'one seed per artist');
assert.ok(seeds.some((t) => t.id === 'fav' || t.id === 'online:soundcloud:123'), 'favorite/liked seeds lead');
assert.ok(!seeds.some((t) => t.id === 'banned'), 'disliked tracks never seed discovery');
assert.ok(!seeds.some((t) => t.id === 'skipped'), 'heavily skipped tracks drop out');
const limited = pickDiscoverySeeds(seedData, { count: 3, random: () => 0.01, excludeArtists: ['Favorite Artist'] });
assert.ok(!limited.some((t) => t.artist === 'Favorite Artist'));

console.log('wave.test.mjs: PASS');
