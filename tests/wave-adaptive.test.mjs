import assert from 'node:assert/strict';
import { buildWave, waveProfile, scoreTracks } from '../js/wave.js';

const NOW = 1_800_000_000_000;

// Adaptive taste profile: favorites/completions build genre, mood and artist
// affinity maps from track metadata, not only from VK genreId.
{
  const tracks = {
    rock1: { id: 'rock1', title: 'Rock One', artist: 'Band A', metrics: { genre: 'rock', mood: 'energetic' } },
    rock2: { id: 'rock2', title: 'Rock Two', artist: 'Band B', metrics: { genre: 'rock', mood: 'energetic' } },
    rock3: { id: 'rock3', title: 'Rock Three', artist: 'Band C', metrics: { genre: 'rock', mood: 'energetic' } },
    calm1: { id: 'calm1', title: 'Sampling Rain', artist: 'Band D', metrics: { genre: 'ambient', mood: 'calm' } },
    calm2: { id: 'calm2', title: 'Sleep Ocean', artist: 'Band E', metrics: { genre: 'ambient', mood: 'calm' } },
    pop1: { id: 'pop1', title: 'Summer Pop', artist: 'Band F', metrics: { genre: 'pop', mood: 'happy' } },
  };
  const data = {
    tracks,
    favorites: ['rock1', 'rock3'],
    waveStats: {
      rock1: { plays: 6, completions: 6, lastCompletedAt: NOW - 3600_000 },
      rock3: { plays: 4, completions: 4, lastCompletedAt: NOW - 7200_000 },
      calm1: { plays: 5, completions: 5, lastCompletedAt: NOW - 3600_000 },
      calm2: { plays: 5, completions: 5, lastCompletedAt: NOW - 3600_000 },
      pop1: { plays: 4, skips: 4, lastSkippedAt: NOW - 3600_000 },
    },
    wavePool: {},
  };
  const profile = waveProfile(data, { now: NOW, context: { hour: 6, skipStreak: 2, recentCompletions: 1 } });
  assert.equal(profile.hourMood, 'energetic');
  assert.ok(profile.topGenres.some((g) => g.key === 'rock'), 'rock affinity is learned from genre names');
  assert.ok(profile.topGenres.some((g) => g.key === 'ambient'));
  assert.ok(!profile.topGenres.some((g) => g.key === 'pop'), 'skipped pop never enters the positive profile');
  assert.ok(profile.topMoods.some((m) => m.key === 'energetic'));
  assert.ok(profile.topMoods.some((m) => m.key === 'calm'));
  assert.equal(profile.skipStreak, 2);
  assert.ok(profile.completionRate > 0.5);

  const scores = scoreTracks(data, { now: NOW });
  assert.ok(scores.rock2 > scores.pop1, 'loved genre outranks skipped genre');
  assert.ok(scores.calm2 > scores.pop1, 'completed genre lifts its neighbours');
}

// Sequence builder: steps away from the same artist/genre when alternatives
// exist and honours the "last artist" context damping.
{
  const tracks = {};
  const favorites = [];
  for (let i = 0; i < 12; i++) {
    const id = `t${i}`;
    const artist = i < 6 ? 'Artist X' : `Artist ${i}`;
    tracks[id] = {
      id,
      title: `Song ${i}`,
      artist,
      durationMs: 200_000,
      metrics: { genre: i < 6 ? 'pop' : 'rock' },
    };
    if (i % 2 === 0) favorites.push(id);
  }
  const data = { tracks, favorites, wavePool: {}, waveStats: {} };
  const seq = buildWave(data, { count: 10, random: () => 0.37, now: NOW, diversity: 0.8 });
  assert.equal(seq.length, 10);
  assert.equal(new Set(seq).size, 10);
  let adjacentSameArtist = 0;
  for (let i = 1; i < seq.length; i++) {
    if (tracks[seq[i]].artist === tracks[seq[i - 1]].artist) adjacentSameArtist++;
  }
  assert.ok(adjacentSameArtist <= 2, `same artist should not chain: ${seq.join(',')}`);

  // Session context: a track by the artist that just played is damped.
  const plain = scoreTracks(data, { now: NOW });
  const ctx = scoreTracks(data, { now: NOW, context: { lastArtist: 'artist x', recentArtists: ['artist x'] } });
  assert.ok(ctx.t1 < plain.t1, 'last artist context lowers the same artist');
  assert.equal(ctx.t10, plain.t10, 'unrelated artist is untouched');
}

// Pool rotation: discovery tracks interleave into the sequence instead of
// landing as one contiguous block.
{
  const tracks = {};
  const wavePool = {};
  for (let i = 0; i < 8; i++) {
    tracks[`lib${i}`] = { id: `lib${i}`, title: `L${i}`, artist: `LA${i}`, metrics: { genre: 'pop' } };
    tracks[`pool${i}`] = { id: `pool${i}`, title: `P${i}`, artist: `PA${i}`, metrics: { genre: 'electronic' } };
    wavePool[`pool${i}`] = { source: 'vk', addedAt: NOW };
  }
  const seq = buildWave({ tracks, wavePool, favorites: [], waveStats: {} }, {
    count: 12,
    random: () => 0.41,
    now: NOW,
    discoveryShare: 0.5,
  });
  assert.equal(seq.length, 12);
  const poolPicked = seq.filter((id) => id.startsWith('pool'));
  assert.equal(poolPicked.length, 6, 'half of the wave comes from the recommendation pool');
  let switches = 0;
  for (let i = 1; i < seq.length; i++) {
    if (seq[i].startsWith('pool') !== seq[i - 1].startsWith('pool')) switches++;
  }
  assert.ok(switches >= 4, `pool and library interleave: ${seq.join(',')}`);
}

console.log('wave-adaptive.test.mjs: PASS');
