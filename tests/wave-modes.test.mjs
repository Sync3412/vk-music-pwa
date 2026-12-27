import assert from 'node:assert/strict';
import {
  buildWave,
  normalizeWaveMode,
  WAVE_MODE_KEYS,
  WAVE_MODE_PROFILES,
} from '../js/wave.js';

// Wave mode profiles: Знакомое / Баланс / Новое must produce measurably
// different queues, not just slightly different random weights.
assert.deepEqual(WAVE_MODE_KEYS, ['familiar', 'balanced', 'fresh']);
assert.equal(normalizeWaveMode('familiar'), 'familiar');
assert.equal(normalizeWaveMode('fresh'), 'fresh');
assert.equal(normalizeWaveMode('bogus'), '');
assert.ok(WAVE_MODE_PROFILES.familiar.freshShare < WAVE_MODE_PROFILES.balanced.freshShare);
assert.ok(WAVE_MODE_PROFILES.balanced.freshShare < WAVE_MODE_PROFILES.fresh.freshShare);
assert.ok(WAVE_MODE_PROFILES.familiar.discoveryShare < WAVE_MODE_PROFILES.balanced.discoveryShare);
assert.ok(WAVE_MODE_PROFILES.balanced.discoveryShare < WAVE_MODE_PROFILES.fresh.discoveryShare);

const NOW = 1_800_000_000_000;

function makeCatalog({ familiar = 40, fresh = 40, pool = 20 } = {}) {
  const tracks = {};
  const favorites = [];
  const waveStats = {};
  const wavePool = {};
  for (let i = 0; i < familiar + fresh; i++) {
    const id = `t${i}`;
    const isFamiliar = i < familiar;
    tracks[id] = {
      id,
      title: isFamiliar ? `Old ${i}` : `New ${i}`,
      artist: isFamiliar ? `OldArtist ${i % 12}` : `NewArtist ${i % 12}`,
      durationMs: 200_000,
      metrics: { genre: i % 3 === 0 ? 'rock' : i % 3 === 1 ? 'pop' : 'electronic' },
    };
    if (isFamiliar) {
      waveStats[id] = {
        plays: 3 + (i % 4),
        completions: 2 + (i % 3),
        skips: 0,
        lastPlayedAt: NOW - (i + 2) * 86_400_000,
      };
      if (i % 4 === 0) favorites.push(id);
    }
  }
  for (let i = 0; i < pool; i++) {
    const id = `pool${i}`;
    tracks[id] = {
      id,
      title: `Pool ${i}`,
      artist: `PoolArtist ${i}`,
      durationMs: 200_000,
      metrics: { genre: 'pop', recommended: 'vk' },
    };
    wavePool[id] = { source: 'vk', addedAt: NOW };
  }
  return { tracks, favorites, wavePool, waveStats };
}

function rngFor(seed) {
  let x = (Math.imul(seed + 1, 2654435761)) >>> 0;
  return () => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    return x / 2 ** 32;
  };
}

function averageRun(data, mode, opts = {}, runs = 24) {
  let freshTotal = 0;
  let poolTotal = 0;
  let adjacentSameArtist = 0;
  for (let seed = 0; seed < runs; seed++) {
    const queue = buildWave(data, { count: 20, mode, random: rngFor(seed), now: NOW, fallback: true, ...opts });
    assert.equal(queue.length, 20, `${mode}: full queue`);
    assert.equal(new Set(queue).size, 20, `${mode}: no duplicates`);
    for (const id of queue) {
      const st = data.waveStats[id];
      if (!st && !data.favorites.includes(id)) freshTotal++;
      if (data.wavePool[id]) poolTotal++;
    }
    for (let i = 1; i < queue.length; i++) {
      if (data.tracks[queue[i]].artist === data.tracks[queue[i - 1]].artist) adjacentSameArtist++;
    }
  }
  return { fresh: freshTotal / runs, pool: poolTotal / runs, adjacentSameArtist: adjacentSameArtist / runs };
}

// 1) Each mode enforces its own familiar/new share even with an equal catalog
// and a recommendation pool that is entirely unseen by the listener.
{
  const data = makeCatalog();
  const familiar = averageRun(data, 'familiar');
  const balanced = averageRun(data, 'balanced');
  const fresh = averageRun(data, 'fresh');
  assert.ok(familiar.fresh <= 4, `familiar stays near 16% new: ${familiar.fresh}`);
  assert.ok(balanced.fresh >= 9 && balanced.fresh <= 11, `balanced is near half new: ${balanced.fresh}`);
  assert.ok(fresh.fresh >= 16, `fresh is mostly new: ${fresh.fresh}`);
  assert.ok(familiar.fresh < balanced.fresh && balanced.fresh < fresh.fresh);
  // Pool recommendations are unseen tracks; Знакомое must not let the pool
  // quota override its own low-new budget.
  assert.ok(familiar.pool < balanced.pool && balanced.pool < fresh.pool, 'pool share follows mode');
  assert.ok(familiar.pool <= 3, `familiar does not flood the queue with pool: ${familiar.pool}`);
  // Fresh mode is also stricter about spacing the same artist.
  assert.ok(familiar.adjacentSameArtist <= balanced.adjacentSameArtist + 0.2);
}

// 2) Session feedback shifts the quota: a skip streak pulls back toward
// familiar material, completions reopen discovery.
{
  const data = makeCatalog();
  const calm = averageRun(data, 'balanced', { context: { skipStreak: 0, recentCompletions: 0 } });
  const afterSkips = averageRun(data, 'balanced', { context: { skipStreak: 6, recentCompletions: 0 } });
  const afterDone = averageRun(data, 'balanced', { context: { skipStreak: 0, recentCompletions: 3 } });
  assert.ok(afterSkips.fresh < calm.fresh - 1.5, `skip streak lowers new share: ${afterSkips.fresh} vs ${calm.fresh}`);
  assert.ok(afterSkips.fresh <= 8, `skip streak caps new share: ${afterSkips.fresh}`);
  assert.ok(afterDone.fresh >= calm.fresh, `completions do not reduce new share: ${afterDone.fresh}`);
}

// 3) Small library: when a mode's preferred bucket runs dry, the queue still
// fills with the remaining stock without duplicates.
{
  const data = makeCatalog({ familiar: 40, fresh: 8, pool: 0 });
  const familiar = averageRun(data, 'familiar', {}, 12);
  const fresh = averageRun(data, 'fresh', {}, 12);
  assert.ok(familiar.fresh <= 4, `familiar stays low with only 8 new tracks: ${familiar.fresh}`);
  assert.equal(fresh.fresh, 8, 'fresh plays all available new tracks before falling back');
}

// 4) Filters stay hard in every mode, including fallback tiers.
{
  const data = makeCatalog({ familiar: 20, fresh: 20, pool: 0 });
  for (const [id, track] of Object.entries(data.tracks)) {
    const n = Number(id.replace(/\D/g, ''));
    if (n % 2 === 1) track.title = `Русский трек ${n}`;
    else track.title = `English song ${n}`;
  }
  for (const mode of WAVE_MODE_KEYS) {
    for (let seed = 0; seed < 6; seed++) {
      const queue = buildWave(data, {
        count: 10,
        mode,
        random: rngFor(seed),
        now: NOW,
        filters: { language: 'ru' },
        fallback: true,
      });
      assert.ok(queue.length > 0);
      for (const id of queue) {
        const title = data.tracks[id].title;
        assert.ok(/[А-Яа-я]/.test(title), `${mode} keeps the language filter: ${title}`);
      }
    }
  }
  // Impossible mode bucket (familiar wants familiar tracks, filter matches only
  // new ones) relaxes only the mode quota, never the filter.
  const onlyNew = {
    tracks: {
      n1: { id: 'n1', title: 'Русский новый', artist: 'A', durationMs: 200_000, metrics: { genre: 'rock' } },
      n2: { id: 'n2', title: 'Русский свежий', artist: 'B', durationMs: 200_000, metrics: { genre: 'rock' } },
    },
    favorites: [],
    wavePool: {},
    waveStats: {},
  };
  const queue = buildWave(onlyNew, {
    count: 2,
    mode: 'familiar',
    random: rngFor(3),
    now: NOW,
    filters: { language: 'ru' },
    fallback: true,
  });
  assert.deepEqual(queue.sort(), ['n1', 'n2']);
}

// 4b) Strict filter tier outranks the mode quota: familiar mode still plays
// the strict rock matches (even though they are new) before touching the
// fallback tier of familiar pop tracks.
{
  const tracks = {
    r1: { id: 'r1', title: 'Rock One', artist: 'A', durationMs: 200_000, metrics: { genre: 'rock' } },
    r2: { id: 'r2', title: 'Rock Two', artist: 'B', durationMs: 200_000, metrics: { genre: 'rock' } },
  };
  const waveStats = {};
  for (let i = 0; i < 8; i++) {
    tracks[`p${i}`] = { id: `p${i}`, title: `Pop ${i}`, artist: `P${i}`, durationMs: 200_000, metrics: { genre: 'pop' } };
    waveStats[`p${i}`] = { plays: 3, completions: 2, skips: 0, lastPlayedAt: NOW - 86_400_000 };
  }
  const data = { tracks, favorites: [], wavePool: {}, waveStats };
  for (let seed = 0; seed < 8; seed++) {
    const queue = buildWave(data, {
      count: 5,
      mode: 'familiar',
      random: rngFor(seed),
      now: NOW,
      filters: { genres: ['rock'] },
      fallback: true,
    });
    assert.equal(queue.length, 5);
    assert.deepEqual(queue.slice(0, 2).sort(), ['r1', 'r2'], `strict rock tier first: ${queue.join(',')}`);
    assert.ok(queue.slice(2).every((id) => id.startsWith('p')), `fallback fills only after strict tier: ${queue.join(',')}`);
  }
}

// 5) Backward compatibility: omitted mode/novelty/discoveryShare must not
// collapse to zero (regression for null numeric defaults).
{
  const data = makeCatalog();
  const queue = buildWave(data, { count: 20, random: rngFor(7), now: NOW });
  assert.equal(queue.length, 20);
  assert.equal(new Set(queue).size, 20);
  let poolPicked = 0;
  for (const id of queue) if (data.wavePool[id]) poolPicked++;
  assert.ok(poolPicked >= 9 && poolPicked <= 15, `default discovery share stays near 60%: ${poolPicked}`);
}

console.log('wave-modes.test.mjs: PASS');
