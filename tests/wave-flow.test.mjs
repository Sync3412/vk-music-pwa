import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  WAVE_ENGINE_VERSION,
  trackTransitionScore,
  smoothWaveSequence,
  trackEmbedding,
  cosineSimilarity,
} from '../js/wave.js';

/* ------------------------------------------------------------------ */
/*  Transition score: embedding similarity + explicit radio rules      */
/* ------------------------------------------------------------------ */
assert.equal(WAVE_ENGINE_VERSION, 'argus-hybrid-5');

const rockA = {
  id: 'rock-a',
  title: 'Thunder Road',
  artist: 'Iron Owls',
  durationMs: 210_000,
  metrics: { genre: 'rock', mood: 'energetic', year: 2024, chartPosition: 4, likesCount: 50_000, listens: 400_000 },
};
const rockB = {
  id: 'rock-b',
  title: 'Thunder Road II',
  artist: 'Steel Foxes',
  durationMs: 205_000,
  metrics: { genre: 'rock', mood: 'energetic', year: 2023, chartPosition: 8, likesCount: 40_000, listens: 300_000 },
};
const rockASameArtist = {
  id: 'rock-a2',
  title: 'Thunder Road Live',
  artist: 'Iron Owls',
  durationMs: 230_000,
  metrics: { genre: 'rock', mood: 'energetic', year: 2024, chartPosition: 4, likesCount: 50_000, listens: 400_000 },
};
const jazzCalm = {
  id: 'jazz-x',
  title: 'Midnight Blue',
  artist: 'Quiet Trio',
  durationMs: 240_000,
  metrics: { genre: 'jazz', mood: 'calm', year: 1998 },
};

{
  assert.equal(trackTransitionScore(rockA, { ...rockA }), 0, 'same track id has no transition');
  const similar = trackTransitionScore(rockA, rockB);
  const far = trackTransitionScore(rockA, jazzCalm);
  assert.ok(similar > far + 0.08, `similar rock tracks flow better than jazz: ${similar} vs ${far}`);
  const sameArtist = trackTransitionScore(rockA, rockASameArtist);
  assert.ok(sameArtist < similar, 'immediate same-artist repeat is penalised');
  assert.ok(similar > 0 && similar <= 1);
  assert.equal(trackTransitionScore(null, rockA), 0.5);

  // The embedding itself stays the dominant term.
  const embSim = cosineSimilarity(trackEmbedding(rockA), trackEmbedding(rockB));
  const embFar = cosineSimilarity(trackEmbedding(rockA), trackEmbedding(jazzCalm));
  assert.ok(embSim > embFar, 'embedding similarity drives the transition base');
}

/* ------------------------------------------------------------------ */
/*  smoothWaveSequence: smooth handoff, artist spacing, no data loss   */
/* ------------------------------------------------------------------ */
{
  // Anchor flow: the rock track follows a rock anchor, jazz moves back.
  const anchor = rockA;
  const batch = [
    { ...jazzCalm },
    { ...rockB },
  ];
  const ordered = smoothWaveSequence(batch, { anchor, lookahead: 6 });
  assert.equal(ordered.length, 2);
  assert.equal(ordered[0].id, 'rock-b', 'smooth transition to the anchor picks the related track first');
  assert.deepEqual(new Set(ordered.map((t) => t.id)), new Set(['jazz-x', 'rock-b']));
}

{
  // Artist spacing at the batch boundary and inside the batch.
  const anchor = { ...rockA };
  const sameArtistNext = { ...rockASameArtist };
  const batch = [
    sameArtistNext,
    { ...jazzCalm },
    { ...rockB },
  ];
  const ordered = smoothWaveSequence(batch, { anchor, lookahead: 6 });
  assert.equal(ordered.length, 3);
  assert.notEqual(ordered[0].artist, anchor.artist, 'same-artist row is pulled away from the boundary');
  for (let i = 1; i < ordered.length; i++) {
    assert.notEqual(
      ordered[i].artist,
      ordered[i - 1].artist,
      `adjacent artists must alternate: ${ordered.map((t) => t.artist).join(' -> ')}`
    );
  }
  assert.deepEqual(
    new Set(ordered.map((t) => t.id)),
    new Set(['rock-a2', 'jazz-x', 'rock-b'])
  );
  assert.equal(batch[0].id, 'rock-a2', 'input array is not mutated in place');
}

{
  // No anchor: internal same-artist adjacency is broken when possible.
  const list = [
    { id: 'a1', title: 'One', artist: 'Alpha', metrics: { genre: 'pop', mood: 'happy' } },
    { id: 'a2', title: 'Two', artist: 'Alpha', metrics: { genre: 'pop', mood: 'happy' } },
    { id: 'b1', title: 'Three', artist: 'Beta', metrics: { genre: 'pop', mood: 'happy' } },
  ];
  const out = smoothWaveSequence(list, { lookahead: 6 });
  assert.equal(out.length, 3);
  assert.equal(out[0].id, 'a1', 'without an anchor the head stays put');
  assert.notEqual(out[1].artist, out[0].artist, 'repeat artist is swapped out');
  assert.equal(out[1].id, 'b1');
  assert.equal(out[2].id, 'a2');
}

{
  // Idempotent, bounded lookahead, edge cases.
  const batch = [
    { ...jazzCalm },
    { ...rockB },
    { ...rockASameArtist },
    rockA && { ...rockA, id: 'rock-c', artist: 'Another Band' },
  ];
  const once = smoothWaveSequence(batch, { anchor: rockA, lookahead: 6 });
  const twice = smoothWaveSequence(once, { anchor: rockA, lookahead: 6 });
  assert.deepEqual(twice.map((t) => t.id), once.map((t) => t.id), 'second pass is stable');

  const narrow = smoothWaveSequence(batch.slice(), { anchor: rockA, lookahead: 1 });
  assert.equal(narrow.length, batch.length);

  const single = [{ ...rockA }];
  const copy = smoothWaveSequence(single, { anchor: rockB });
  assert.deepEqual(copy.map((t) => t.id), ['rock-a']);
  assert.notEqual(copy, single, 'returns a fresh array');
  assert.deepEqual(smoothWaveSequence([], { anchor: rockA }), []);
  assert.deepEqual(smoothWaveSequence(null), []);
}

/* ------------------------------------------------------------------ */
/*  App wiring: preview prewarm, resolver hedge, flow pass, YT search  */
/* ------------------------------------------------------------------ */
{
  const app = fs.readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
  assert.ok(app.includes('smoothWaveSequence, pickDiscoverySeeds'), 'smooth helper imported');
  assert.ok(app.includes('smoothWaveSequence(batch, { anchor, lookahead: 6 })'), 'newWaveBatch flow pass');
  assert.ok(app.includes('smoothWaveSequence(segment, { anchor: anchorTrack, lookahead: 6 })'), 'append tail flow pass');
  assert.ok(app.includes('smoothWaveSequence(fresh, { anchor, lookahead: 6 })'), 'rebalance flow pass');
  assert.ok(app.includes('smoothWaveSequence(picked, { anchor: anchorTrack, lookahead: 4 })'), 'discovery ordering');
  assert.ok(app.includes('smoothWaveSequence(fresh, { anchor, lookahead: 6 })'), 'filter-change flow pass');

  // Preview prewarm: first rows resolve before the tap.
  assert.ok(app.includes('const WAVE_PREWARM_COUNT = 3;'));
  assert.ok(app.includes('const WAVE_PREWARM_SAVE_DATA_COUNT = 1;'));
  assert.ok(app.includes('function previewUpcoming()'));
  assert.ok(app.includes('function prewarmWavePreviewSoon('));
  assert.ok(app.includes("deviceProfile && deviceProfile.saveData ? WAVE_PREWARM_SAVE_DATA_COUNT : WAVE_PREWARM_COUNT"));
  assert.ok(app.includes('function prefetchTargets()'));
  assert.ok(app.includes('prewarmWavePreviewSoon(200)'), 'preview rebuild warms streams');
  assert.ok(app.includes('prewarmWavePreviewSoon(500)'), 'boot warmup');
  assert.ok(app.includes('prewarmWavePreviewSoon(150)'), 'mode/filter/seed rebuild warmup');
  const waveTab = app.slice(app.indexOf("if (name === 'wave') {"), app.indexOf("if (name === 'favorites')"));
  assert.ok(waveTab.includes('prefetchNext()'), 'wave tab opens warm first rows');
  assert.ok(
    app.includes("const iosExtra = player.isIOS ? 1 : 0;") &&
      app.includes("Math.min(5, prefetchAhead + iosExtra)"),
    'iOS prefetches one extra row ahead for background transitions'
  );
  assert.ok(
    app.includes("const ahead = queue.kind === 'wave' ? Math.min(5, prefetchAhead + 1)"),
    'wave prefetches one extra row ahead'
  );

  // Stream resolver hedge: server fast path races the local resolver.
  assert.ok(app.includes('const FAST_STREAM_HEDGE_MS = 650;'));
  assert.ok(app.includes('const runFastPath = () =>'));
  assert.ok(app.includes('const runLocalPath = () =>'));
  assert.ok(app.includes("const hedgeTimer = setTimeout(() => releaseLocal('hedge'), FAST_STREAM_HEDGE_MS);"));
  assert.ok(app.includes('return await Promise.any([fastPromise, localPromise]);'));
  assert.ok(app.includes("releaseLocal('fast-miss')"));
  assert.ok(app.includes("releaseLocal('fast-error')"));
  assert.ok(app.includes('const persistSourceMap = ('));
  assert.ok(!/await\s+serverFastStream\(/.test(app), 'server fast path no longer blocks serial resolution');

  // Discovery: YouTube fallback searches both the seed artist and genre.
  assert.ok(app.includes('const ytJobs = [];'));
  assert.ok(app.includes('api.ytSearch(job.query, 12)'));
  assert.ok(app.includes("provider: 'youtube-search'") === false, 'source label unchanged');
  assert.ok(app.includes("waveCandidateFromSearch(r, 'youtube-search', 1.0)"));
}

console.log('wave-flow.test.mjs: PASS');
