import assert from 'node:assert/strict';
import { buildWave, scoreTracks } from '../js/wave.js';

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

console.log('wave.test.mjs: PASS');
