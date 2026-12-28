import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  buildWave,
  buildEmergencyWave,
  scoreTracks,
  trackWeight,
  buildAffinity,
  explainTrack,
  trackMetrics,
  trackFeatureVector,
  defaultWaveModel,
  learnWaveFeedback,
  waveModelPredict,
  WAVE_ENGINE_VERSION,
} from '../js/wave.js';
import * as Vk from '../js/vk.js';

const NOW = 1_800_000_000_000;

const richTrack = {
  id: 'hot',
  title: 'Hot Single',
  artist: 'Star',
  album: 'Latest',
  durationMs: 210_000,
  source: 'vk',
  metrics: {
    genre: 'pop',
    mood: 'energetic',
    likesCount: 12_000,
    listens: 800_000,
    reposts: 550,
    comments: 130,
    friendListeners: 15,
    friendLikes: 9,
    communityPlays: 25_000,
    communityFollowers: 55_000,
    artistListeners: 220_000,
    artistCore: 0.72,
    chartPosition: 5,
    chartListeners: 1_000_000,
    date: Math.floor(NOW / 1000) - 40 * 86_400,
    hasLyrics: true,
    hq: true,
  },
};
const plainTrack = {
  id: 'cold',
  title: 'Old Demo',
  artist: 'Nobody',
  album: 'Archive',
  durationMs: 210_000,
  source: 'vk',
  metrics: { genre: 'pop', mood: 'energetic', year: 1999 },
};

/* ------------------------------------------------------------------ */
/*  VK-style metrics: every available signal is normalized            */
/* ------------------------------------------------------------------ */
assert.equal(WAVE_ENGINE_VERSION, 'argus-hybrid-4');

{
  const hot = trackMetrics(richTrack, NOW);
  assert.equal(hot.likes, 12_000);
  assert.equal(hot.listens, 800_000);
  assert.equal(hot.reposts, 550);
  assert.equal(hot.comments, 130);
  assert.equal(hot.friendListeners, 15);
  assert.equal(hot.communityPlays, 25_000);
  assert.equal(hot.artistListeners, 220_000);
  assert.equal(hot.artistCore, 0.72);
  assert.equal(hot.chartPosition, 5);
  assert.equal(hot.chartListeners, 1_000_000);
  assert.equal(hot.durationFit, 1);
  assert.ok(hot.popularity > 0.5, `popularity index: ${hot.popularity}`);
  assert.ok(hot.social > 0.3, `social index: ${hot.social}`);
  assert.ok(hot.heat > 0.4, `heat index: ${hot.heat}`);
  assert.ok(hot.fresh > 0.8, `fresh index: ${hot.fresh}`);
  assert.equal(hot.sourceLiked, false);
  assert.equal(hot.hasLyrics, true);
  assert.equal(hot.hq, true);

  const cold = trackMetrics(plainTrack, NOW);
  assert.equal(cold.popularity, 0);
  assert.equal(cold.social, 0);
  assert.equal(cold.fresh, 0);
  assert.equal(cold.durationFit, 1);

  const short = trackMetrics({ id: 's', title: 'Short', durationMs: 50_000 }, NOW);
  assert.ok(short.durationFit < 0.6);
  const long = trackMetrics({ id: 'l', title: 'Long', durationMs: 15 * 60_000 }, NOW);
  assert.ok(long.durationFit < 1 && long.durationFit >= 0.25);
  const noDuration = trackMetrics({ id: 'n', title: 'NoDur' }, NOW);
  assert.equal(noDuration.durationFit, 0.5);
  assert.equal(trackMetrics(null, NOW).popularity, 0);
}

/* ------------------------------------------------------------------ */
/*  Features + learned model see popularity/social/freshness           */
/* ------------------------------------------------------------------ */
{
  const f = trackFeatureVector(richTrack);
  assert.ok(f.popularity > 0.5);
  assert.equal(f['popularity:high'], 1);
  assert.ok(f.social > 0.3);
  assert.equal(f['social:high'], 1);
  assert.ok(f.fresh > 0.8);
  assert.equal(f['fresh:new'], 1);
  assert.equal(f.duration, 1);
  assert.equal(f['quality:hq'], 0.3);
  assert.equal(f.lyrics, 0.3);
  const coldF = trackFeatureVector(plainTrack);
  assert.equal(coldF['popularity:high'], undefined);
  assert.equal(coldF['fresh:new'], undefined);

  let model = defaultWaveModel();
  for (let i = 0; i < 10; i++) model = learnWaveFeedback(model, richTrack, 'like', { now: NOW });
  const p = waveModelPredict(model, richTrack);
  assert.equal(p.trained, true);
  assert.ok(p.logit > 0, 'rich feature cluster learned as positive');
}

/* ------------------------------------------------------------------ */
/*  Weighting: metrics lift a track without beating favorites          */
/* ------------------------------------------------------------------ */
{
  const data = { tracks: { hot: richTrack, cold: plainTrack }, favorites: [], wavePool: {}, waveStats: {} };
  const scores = scoreTracks(data, { now: NOW });
  assert.ok(scores.hot > scores.cold + 1.5, `hot track outranks a bare one: ${scores.hot} vs ${scores.cold}`);

  const favData = { ...data, favorites: ['cold'] };
  const favScores = scoreTracks(favData, { now: NOW });
  assert.ok(favScores.cold > favScores.hot, 'explicit favorite still outranks raw popularity');

  const freshDated = {
    ...plainTrack,
    id: 'freshDate',
    metrics: { ...plainTrack.metrics, date: Math.floor(NOW / 1000) - 30 * 86_400 },
  };
  const datedScores = scoreTracks(
    { tracks: { old: plainTrack, freshDate: freshDated }, favorites: [], wavePool: {}, waveStats: {} },
    { now: NOW }
  );
  assert.ok(datedScores.freshDate > datedScores.old, 'fresh release outranks an old bare track');

  const dataDisliked = {
    tracks: { richDisliked: { ...plainTrack, id: 'richDisliked' } },
    favorites: ['hot'],
    dislikes: ['richDisliked'],
    wavePool: {},
    waveStats: { richDisliked: { dislikes: 2 } },
  };
  const dislikeScore = scoreTracks(dataDisliked, { now: NOW }).richDisliked;
  assert.ok(dislikeScore < scoreTracks(data, { now: NOW }).cold, 'dislike still suppresses metrics');

  // Affinity/embedding formula stays consistent with explainTrack.
  const affinity = buildAffinity(data, NOW);
  const direct = trackWeight({ ...richTrack }, data, affinity, NOW);
  assert.equal(explainTrack(richTrack, data, { now: NOW }).score, Math.round(direct * 100) / 100);
}

/* ------------------------------------------------------------------ */
/*  Explainability names the new VK metric channels                    */
/* ------------------------------------------------------------------ */
{
  const data = { tracks: { hot: richTrack, cold: plainTrack }, favorites: [], wavePool: {}, waveStats: {} };
  const info = explainTrack(richTrack, data, { now: NOW });
  const keys = new Set(info.reasons.map((r) => r.key));
  assert.ok(keys.has('popularity'));
  assert.ok(keys.has('heat'));
  assert.ok(keys.has('socialDirect'));
  assert.ok(keys.has('freshness'));
  assert.ok(keys.has('durationFit'));
  for (const r of info.reasons) {
    if (['popularity', 'heat', 'socialDirect', 'freshness', 'durationFit'].includes(r.key)) assert.ok(r.delta > 0);
  }
  const coldInfo = explainTrack(plainTrack, data, { now: NOW });
  assert.ok(!coldInfo.reasons.some((r) => r.key === 'popularity'));
}

/* ------------------------------------------------------------------ */
/*  Emergency endless engine: never returns empty for a non-empty lib  */
/* ------------------------------------------------------------------ */
{
  const solo = {
    id: 'solo',
    title: 'Only One',
    artist: 'Solo',
    durationMs: 200_000,
    metrics: { genre: 'rock' },
  };
  const soloData = { tracks: { solo }, favorites: [], wavePool: {}, waveStats: {} };
  // Seed-only library: normal buildWave already relaxes the seed lock, and the
  // emergency engine repeats it if every exclusion would leave nothing.
  assert.deepEqual(
    buildWave(soloData, { count: 10, exclude: ['solo'], seed: { kind: 'track', trackId: 'solo' }, now: NOW }),
    ['solo']
  );
  const recovered = buildEmergencyWave(soloData, { count: 10, exclude: ['solo'], avoid: 'solo', now: NOW });
  assert.deepEqual(recovered, ['solo'], 'seed-only library reuses the seed as the last resort');

  // Every track excluded / disliked / filtered out: still yields tracks.
  const tracks = {};
  for (let i = 0; i < 6; i++) {
    tracks[`t${i}`] = {
      id: `t${i}`,
      title: `T${i}`,
      artist: `A${i}`,
      durationMs: 190_000,
      metrics: { genre: 'jazz', mood: 'calm', year: 1998 },
    };
  }
  const data = {
    tracks,
    favorites: [],
    dislikes: Object.keys(tracks),
    wavePool: {},
    waveStats: Object.fromEntries(Object.keys(tracks).map((id) => [id, { dislikes: 1, lastPlayedAt: NOW - 1000 }])),
  };
  const all = buildEmergencyWave(data, {
    count: 6,
    exclude: Object.keys(tracks),
    avoid: 't5',
    now: NOW,
  });
  assert.equal(all.length, 6);
  assert.equal(new Set(all).size, 6);
  assert.equal(all[all.length - 1], 't5', 'avoided track is picked last');

  // Least recently played comes before heavily played tracks.
  const rotationData = {
    tracks,
    favorites: [],
    wavePool: {},
    waveStats: {
      t0: { lastPlayedAt: NOW - 1000, lastWaveAt: NOW - 1000 },
      t1: { lastPlayedAt: NOW - 50 * 3600_000, lastWaveAt: NOW - 50 * 3600_000 },
      t2: { lastPlayedAt: 0 },
      t3: { lastPlayedAt: NOW - 30 * 3600_000 },
      t4: { lastPlayedAt: NOW - 90 * 3600_000 },
      t5: { lastPlayedAt: NOW - 10 * 3600_000 },
    },
  };
  const order = buildEmergencyWave(rotationData, { count: 6, exclude: ['t0'], avoid: 't1', now: NOW });
  assert.equal(order.length, 6);
  assert.equal(order[0], 't2', 'never played track comes first');
  assert.equal(order[order.length - 1], 't1', 'avoided track stays last');

  // Previews are kept only when nothing else exists.
  const previewOnly = {
    tracks: { p: { id: 'p', title: 'Snip', artist: 'X', durationMs: 20_000 } },
    favorites: [],
    wavePool: {},
    waveStats: {},
  };
  assert.deepEqual(buildEmergencyWave(previewOnly, { count: 3, now: NOW }), ['p']);
  assert.deepEqual(buildEmergencyWave({ tracks: {} }, { count: 3, now: NOW }), []);
  assert.deepEqual(buildEmergencyWave(null, { now: NOW }), []);
}

/* ------------------------------------------------------------------ */
/*  VK parseAudio: extra delivery metrics                             */
/* ------------------------------------------------------------------ */
{
  const t = Vk.parseAudio({
    id: 77,
    owner_id: -9,
    title: 'Radio Hit',
    artist: 'Band',
    main_artists: [{ id: 5, name: 'Band', listeners: 450_000 }],
    album: { id: 12, title: 'LP', year: 2024 },
    likes: { count: 900 },
    listens: 120_000,
    reposts: { count: 75 },
    comments: { count: 14 },
    is_hq: true,
    has_lyrics: true,
  });
  assert.equal(t.metrics.likesCount, 900);
  assert.equal(t.metrics.listens, 120_000);
  assert.equal(t.metrics.reposts, 75);
  assert.equal(t.metrics.comments, 14);
  assert.equal(t.metrics.artistListeners, 450_000);
  assert.equal(t.metrics.year, 2024);
  assert.equal(t.metrics.hq, true);
  assert.equal(t.metrics.hasLyrics, true);
  assert.equal(t.metrics.sourceLiked, undefined);

  const derived = trackMetrics(t, NOW);
  assert.ok(derived.popularity > 0);
  assert.ok(derived.social > 0);
}

/* ------------------------------------------------------------------ */
/*  App wiring: endless buffer, layered fallback, dual VK radio        */
/* ------------------------------------------------------------------ */
{
  const app = fs.readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
  const wave = fs.readFileSync(new URL('../js/wave.js', import.meta.url), 'utf8');
  assert.ok(wave.includes('export function buildEmergencyWave'));
  assert.ok(app.includes('buildEmergencyWave'));
  assert.ok(app.includes('const WAVE_BUFFER_TARGET = 24'));
  assert.ok(app.includes('const WAVE_EXTEND_BATCH = 24'));
  assert.ok(app.includes('const WAVE_DISCOVERY_MIN_AHEAD = 16'));
  assert.ok(app.includes('function appendWaveBatchLocally'));
  assert.ok(app.includes('function waveEmergencyTracks'));
  assert.ok(app.includes('appendWaveBatchLocally(WAVE_EXTEND_BATCH)'), 'advance has an emergency append');
  assert.ok(app.includes('if (!added) pushUnique(waveEmergencyTracks(count, exclude, avoid))'));
  assert.ok(app.includes('replay the emergency'), 'duplicate replay layer present');
  assert.ok(!app.includes('if (queue.index + delta < queue.tracks.length) {\n      extend.catch'), 'old blocking extend removed');
  assert.ok(!/await\s+topUpWaveDiscovery/.test(app), 'discovery is never awaited on the playback path');
  assert.ok(!app.includes('await topUpWaveDiscovery'), 'discovery is fire-and-forget');
  assert.ok(app.includes("kind: 'vkMix'"));
  assert.ok(app.includes("kind: 'vkRec'"));
  assert.ok(app.includes('Vk.fetchRecommendations'));
  assert.ok(app.includes('offsets.vkMix'));
  assert.ok(app.includes('offsets.vkRec'));
  assert.ok(app.includes('if (wavePoolUnseenCount() >= WAVE_POOL_MIN_UNSEEN) return;'));
  assert.ok(app.includes('const relatedSeeds.length >= 3') || app.includes('relatedSeeds.length >= 3'));
  assert.ok(app.includes('seeds.filter((t) => t && t.artist).slice(0, 3)'));
  assert.ok(app.includes('waveGenreQueries(data, 2)'));
  assert.ok(app.includes('const baseWanted = limit !== null ? limit : Math.max(4, Math.min(10'));
  assert.ok(app.includes('waveSeen.size > 1200'));
  assert.ok(!/waveExternal\.offset\b(?!s)/.test(app), 'old single VK offset replaced by per-stream cursors');
}

console.log('wave-vk-endless.test.mjs: PASS');
