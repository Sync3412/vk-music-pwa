import assert from 'node:assert/strict';
import { buildWave, pickDiscoverySeeds, scoreTracks, moodForHour } from '../js/wave.js';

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

// Adaptive scoring signals: completion ratio, recent skip decay, hour mood,
// session skip streak and recent completions.
{
  const NOW = 1_800_000_000_000;
  const tracks = {
    done: { id: 'done', title: 'Done', artist: 'A1' },
    skip: { id: 'skip', title: 'Skip', artist: 'A2' },
    fresh: { id: 'fresh', title: 'Fresh', artist: 'A3' },
    night: { id: 'night', title: 'Night Drive', artist: 'A4' },
    plain: { id: 'plain', title: 'Ordinary', artist: 'A5' },
  };
  const adaptive = scoreTracks(
    {
      tracks,
      waveStats: {
        done: { plays: 4, completions: 4, lastCompletedAt: NOW - 3600_000 },
        skip: { plays: 4, completions: 0, skips: 4, lastSkippedAt: NOW - 3600_000 },
      },
    },
    { now: NOW }
  );
  assert.ok(adaptive.done > adaptive.skip * 2, 'completed track outranks recently skipped track');

  const oneTrack = { tracks: { done: tracks.done } };
  const freshSkip = scoreTracks(
    {
      ...oneTrack,
      waveStats: { done: { plays: 8, completions: 6, skips: 1, lastSkippedAt: NOW - 3600_000 } },
    },
    { now: NOW }
  ).done;
  const oldSkip = scoreTracks(
    {
      ...oneTrack,
      waveStats: { done: { plays: 8, completions: 6, skips: 1, lastSkippedAt: NOW - 30 * 86_400_000 } },
    },
    { now: NOW }
  ).done;
  assert.ok(freshSkip < oldSkip, 'a fresh skip decays harder than one from a month ago');

  assert.equal(moodForHour(23), 'night');
  assert.equal(moodForHour(8), 'energetic');
  assert.equal(moodForHour(13), 'happy');
  assert.equal(moodForHour(18), 'calm');
  assert.equal(moodForHour(21), 'romantic');

  const moodTracks = { tracks: { night: tracks.night, plain: tracks.plain } };
  const noCtx = scoreTracks(moodTracks, { now: NOW });
  const nightCtx = scoreTracks(moodTracks, { now: NOW, context: { hour: 23 } });
  const hourCtx = scoreTracks(moodTracks, { now: NOW, context: { hour: 13 } });
  assert.ok(nightCtx.night > noCtx.night, 'night hour boosts a night-mood track');
  assert.equal(hourCtx.night, noCtx.night);
  assert.equal(nightCtx.plain, noCtx.plain);

  const plainScores = scoreTracks({ tracks }, { now: NOW });
  const streakScores = scoreTracks({ tracks }, { now: NOW, context: { skipStreak: 5 } });
  assert.ok(streakScores.fresh < plainScores.fresh, 'skip streak damps unfamiliar tracks');
  const favoriteCtx = scoreTracks({ tracks, favorites: ['done'] }, { now: NOW, context: { skipStreak: 5 } }).done;
  assert.equal(favoriteCtx, scoreTracks({ tracks, favorites: ['done'] }, { now: NOW }).done, 'skip streak leaves favorites alone');
  const completionCtx = scoreTracks({ tracks }, { now: NOW, context: { recentCompletions: 3 } });
  assert.ok(completionCtx.fresh > plainScores.fresh, 'recent completions lift unfamiliar tracks');

  // Discovery pool share shrinks during a skip streak.
  const poolTracks = {};
  const wavePool = {};
  for (let i = 0; i < 6; i++) {
    poolTracks[`p${i}`] = { id: `p${i}`, title: `P${i}`, artist: `PA${i}` };
    wavePool[`p${i}`] = { source: 'vk', addedAt: NOW };
    poolTracks[`r${i}`] = { id: `r${i}`, title: `R${i}`, artist: `RA${i}` };
  }
  const poolData = { tracks: poolTracks, wavePool };
  const qPool = buildWave(poolData, { count: 10, random: rng, discoveryShare: 0.6, now: NOW });
  const qPoolSkip = buildWave(poolData, {
    count: 10,
    random: rng,
    discoveryShare: 0.6,
    now: NOW,
    context: { skipStreak: 10 },
  });
  assert.equal(qPool.filter((id) => id.startsWith('p')).length, 6);
  assert.equal(qPoolSkip.filter((id) => id.startsWith('p')).length, 4);
}

// Discovery seeds drop tracks skipped in the last 12 hours and lead with a
// recently completed artist.
{
  const NOW = 1_800_000_000_000;
  const seedData = {
    tracks: {
      freshSkip: { id: 'freshSkip', title: 'S1', artist: 'A1', metrics: { sourceLiked: true } },
      done: { id: 'done', title: 'D1', artist: 'A2', metrics: { sourceLiked: true } },
      other: { id: 'other', title: 'O1', artist: 'A3', metrics: { sourceLiked: true } },
    },
    waveStats: {
      freshSkip: { plays: 2, skips: 1, lastSkippedAt: NOW - 3600_000 },
      done: { plays: 2, completions: 2, lastCompletedAt: NOW - 3600_000 },
    },
  };
  const picked = pickDiscoverySeeds(seedData, { count: 2, now: NOW, random: () => 0.01 });
  assert.ok(!picked.some((t) => t.id === 'freshSkip'), 'recently skipped track is not a seed');
  assert.ok(picked.some((t) => t.id === 'done'), 'recently completed track seeds discovery');
  const top = pickDiscoverySeeds(seedData, { count: 1, now: NOW, random: () => 0.01 });
  assert.equal(top[0].id, 'done');
}

console.log('wave.test.mjs: PASS');
