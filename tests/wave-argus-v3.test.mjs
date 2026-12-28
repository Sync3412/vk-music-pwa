import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  buildWave,
  scoreTracks,
  explainTrack,
  trackFeatureVector,
  trackEmbedding,
  cosineSimilarity,
  defaultWaveModel,
  normalizeWaveModel,
  learnWaveFeedback,
  waveModelPredict,
  waveModelContribution,
  trackWeight,
  buildAffinity,
  WAVE_ENGINE_VERSION,
  WAVE_MODEL_VERSION,
} from '../js/wave.js';
import * as Store from '../js/store.js';

const NOW = 1_800_000_000_000;

function rngFor(seed) {
  let x = (Math.imul(seed + 1, 2654435761)) >>> 0;
  return () => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    return x / 2 ** 32;
  };
}

const rockTrack = {
  id: 'rock',
  title: 'Rock Anthem',
  artist: 'Alpha',
  album: 'Loud',
  durationMs: 210_000,
  metrics: { genre: 'rock', mood: 'energetic', bpm: 140, energy: 0.9, year: 2024 },
};
const ambientTrack = {
  id: 'ambient',
  title: 'Calm Rain',
  artist: 'Beta',
  album: 'Quiet',
  durationMs: 240_000,
  metrics: { genre: 'ambient', mood: 'calm', bpm: 70, energy: 0.2, year: 2012 },
};

/* ------------------------------------------------------------------ */
/*  Vector features: tempo, energy, genre, mood, era, embedding        */
/* ------------------------------------------------------------------ */
assert.equal(WAVE_ENGINE_VERSION, 'argus-hybrid-3');
assert.equal(WAVE_MODEL_VERSION, 1);

{
  const f = trackFeatureVector(rockTrack);
  assert.equal(f['genre:rock'], 1);
  assert.ok(f['mood:energetic'] > 0);
  assert.equal(f['era:fresh'], 0.5);
  assert.equal(f['energy:high'], 1);
  assert.equal(f['tempo:fast'], 1);
  assert.ok(Math.abs(f.tempo - 80 / 120) < 1e-3);
  assert.ok(Math.abs(f.energy - 0.9) < 1e-9);
  assert.equal(f['lang:en'], 0.4);

  const g = trackFeatureVector(ambientTrack);
  assert.equal(g['genre:ambient'], 1);
  assert.equal(g['energy:low'], 1);
  assert.equal(g['tempo:slow'], 1);
  assert.ok(!g['tempo:fast']);
  assert.equal(g['era:2010s'], 0.5);
  assert.ok(g.tempo < f.tempo && g.energy < f.energy);

  const noMeta = trackFeatureVector({ id: 'x', title: 'X', artist: 'Y' });
  assert.ok(noMeta.energy > 0 && noMeta.tempo > 0, 'tempo/energy always defined');
  assert.equal(trackFeatureVector(null) && Object.keys(trackFeatureVector(null)).length, 0);

  const v1 = trackEmbedding(rockTrack);
  const v2 = trackEmbedding(rockTrack);
  assert.equal(v1.length, 32);
  assert.deepEqual(v1, v2, 'embedding is deterministic');
  assert.ok(Math.abs(cosineSimilarity(v1, v1) - 1) < 1e-6);
  const similar = trackEmbedding({ ...rockTrack, id: 'rock2', title: 'Rock Anthem 2' });
  const unrelated = trackEmbedding({ id: 'jazz', title: 'Blue Moon', artist: 'Gamma', metrics: { genre: 'jazz', mood: 'calm' } });
  assert.ok(cosineSimilarity(v1, similar) > cosineSimilarity(v1, unrelated), 'near tracks are closer in cosine space');
  assert.equal(cosineSimilarity([], v1), 0);
  assert.equal(cosineSimilarity(null, v1), 0);
}

/* ------------------------------------------------------------------ */
/*  No-repeat rotation: top-ups never reuse queued/recent tracks       */
/* ------------------------------------------------------------------ */
{
  const tracks = {};
  for (let i = 0; i < 12; i++) {
    tracks[`fav${i}`] = {
      id: `fav${i}`,
      title: `Fav ${i}`,
      artist: `Star ${i}`,
      album: 'Hits',
      metrics: { genre: 'pop', mood: 'happy' },
    };
  }
  for (let i = 0; i < 68; i++) {
    tracks[`lib${i}`] = {
      id: `lib${i}`,
      title: `Lib ${i}`,
      artist: `Art ${i % 17}`,
      album: `Alb ${i}`,
      metrics: { genre: i % 3 === 0 ? 'rock' : i % 3 === 1 ? 'jazz' : 'electronic', mood: 'calm' },
    };
  }
  const data = {
    tracks,
    favorites: Object.keys(tracks).slice(0, 12),
    playlists: [],
    waveStats: {},
    wavePool: {},
  };
  const seen = new Set();
  const first = buildWave(data, { count: 20, mode: 'balanced', now: NOW, random: rngFor(1) });
  assert.equal(first.length, 20);
  assert.equal(new Set(first).size, 20);
  for (const id of first) seen.add(id);

  let total = first.length;
  for (let round = 0; round < 4; round++) {
    const next = buildWave(data, {
      count: 12,
      mode: 'balanced',
      now: NOW,
      random: rngFor(round + 2),
      exclude: [...seen],
    });
    assert.equal(next.length, 12, `top-up ${round + 1} fills 12 slots`);
    assert.equal(new Set(next).size, 12, `top-up ${round + 1} has no internal duplicates`);
    for (const id of next) {
      assert.ok(!seen.has(id), `top-up ${round + 1} repeats ${id}`);
    }
    for (const id of next) seen.add(id);
    total += next.length;
  }
  assert.equal(total, 68);
  assert.equal(seen.size, 68, '68 queued picks across 5 batches are all unique');
}

{
  // Small catalog: fresh candidates always go first, excluded tracks only
  // fill the remaining slots (second pass) and never duplicate inside a batch.
  const tracks = {};
  for (let i = 0; i < 10; i++) {
    tracks[`s${i}`] = { id: `s${i}`, title: `S${i}`, artist: `A${i}`, metrics: { genre: 'pop' } };
  }
  const small = { tracks, favorites: [], waveStats: {}, wavePool: {} };
  const excl = ['s0', 's1', 's2', 's3', 's4', 's5', 's6', 's7'];
  const out = buildWave(small, { count: 5, exclude: excl, now: NOW, random: rngFor(3) });
  assert.equal(out.length, 5);
  assert.equal(new Set(out).size, 5);
  assert.ok(out.includes('s8') && out.includes('s9'), 'fresh tracks rank before excluded ones');
  assert.equal(out.filter((id) => excl.includes(id)).length, 3, 'excluded pool only tops up leftover slots');
}

{
  // Whole catalog excluded: start a new pass but never return the seed track.
  const tracks = {};
  for (let i = 0; i < 6; i++) {
    tracks[`t${i}`] = { id: `t${i}`, title: `T${i}`, artist: `A${i}`, album: 'Al', metrics: { genre: 'rock' } };
  }
  const data = { tracks, favorites: [], waveStats: {}, wavePool: {} };
  const out = buildWave(data, {
    count: 10,
    exclude: ['t0', 't1', 't2', 't3', 't4'],
    seed: { kind: 'track', trackId: 't5' },
    now: NOW,
    random: rngFor(4),
  });
  assert.ok(!out.includes('t5'), 'seed track stays out even on a reset pass');
  assert.equal(new Set(out).size, out.length);
}

{
  // Rotation memory: recently shown tracks are damped, older ones win.
  const tracks = {
    fresh: { id: 'fresh', title: 'Fresh', artist: 'A', metrics: { genre: 'pop' } },
    stale: { id: 'stale', title: 'Stale', artist: 'B', metrics: { genre: 'pop' } },
  };
  const base = { tracks, favorites: ['fresh', 'stale'], wavePool: {} };
  const nowShown = { ...base, waveStats: { fresh: { lastWaveAt: NOW - 3600_000 } } };
  const oldShown = { ...base, waveStats: { fresh: { lastWaveAt: NOW - 48 * 3600_000 }, stale: { lastWaveAt: NOW - 96 * 3600_000 } } };
  const scNow = scoreTracks(nowShown, { now: NOW });
  const scOld = scoreTracks(oldShown, { now: NOW });
  assert.ok(scNow.stale > scNow.fresh, 'recently shown favourite is damped');
  assert.ok(scOld.stale > scOld.fresh, 'less recently shown track wins after a couple of days');

  const without = scoreTracks({ ...base, waveStats: { fresh: { lastWaveAt: 0 } } }, { now: NOW });
  assert.ok(scoreTracks(nowShown, { now: NOW }).fresh < without.fresh);
}

/* ------------------------------------------------------------------ */
/*  Online learning: gradient updates from reactions                   */
/* ------------------------------------------------------------------ */
{
  const empty = defaultWaveModel();
  assert.deepEqual(empty, { v: 1, weights: {}, bias: 0, updates: 0, updatedAt: 0 });
  assert.equal(waveModelContribution(empty, rockTrack), 0);
  assert.equal(waveModelPredict(empty, rockTrack).probability, 0.5);
  assert.equal(waveModelPredict(empty, rockTrack).trained, false);

  let model = empty;
  for (let i = 0; i < 8; i++) model = learnWaveFeedback(model, rockTrack, 'like', { now: NOW + i });
  assert.equal(empty.updates, 0, 'learning is pure, previous model untouched');
  assert.equal(model.updates, 8);
  assert.ok(model.weights['genre:rock'] > 0);
  assert.ok(model.weights['mood:energetic'] > 0);
  assert.ok(model.weights['energy:high'] > 0);
  assert.ok(model.bias > 0);
  assert.ok(waveModelContribution(model, rockTrack) > 0.1);

  const probRock = waveModelPredict(model, rockTrack).probability;
  const probAmbient = waveModelPredict(model, ambientTrack).probability;
  assert.ok(probRock > 0.7, `liked feature cluster predicts high: ${probRock}`);
  assert.ok(probRock > probAmbient, 'liked track outscores unrelated track');

  const tracks = { rock: rockTrack, ambient: ambientTrack };
  const plain = scoreTracks({ tracks, favorites: [], waveStats: {}, wavePool: {} }, { now: NOW });
  const learned = scoreTracks({ tracks, favorites: [], waveStats: {}, wavePool: {}, waveModel: model }, { now: NOW });
  assert.equal(plain.rock, plain.ambient, 'neutral model treats strangers equally');
  assert.ok(learned.rock > plain.rock, 'learned model lifts liked cluster');
  assert.ok(learned.ambient < learned.rock, 'learned model ranks liked cluster higher');

  // Early skips are stronger negative feedback than late skips.
  const early = learnWaveFeedback(empty, ambientTrack, 'skip', { ratio: 0.05, now: NOW });
  const late = learnWaveFeedback(empty, ambientTrack, 'skip', { ratio: 0.8, now: NOW });
  const earlySkip = learnWaveFeedback(empty, ambientTrack, 'earlySkip', { now: NOW });
  assert.ok(early.weights['genre:ambient'] < 0);
  assert.ok(Math.abs(early.weights['genre:ambient']) > Math.abs(late.weights['genre:ambient']));
  assert.ok(Math.abs(earlySkip.weights['genre:ambient']) >= Math.abs(early.weights['genre:ambient']));
  assert.ok(waveModelContribution(early, ambientTrack) < 0);

  // Unlike and dislike push down; completion pushes up.
  const unliked = learnWaveFeedback(empty, rockTrack, 'unlike', { now: NOW });
  const disliked = learnWaveFeedback(empty, rockTrack, 'dislike', { now: NOW });
  const completed = learnWaveFeedback(empty, rockTrack, 'completion', { now: NOW });
  assert.ok(unliked.weights['genre:rock'] < 0);
  assert.ok(disliked.weights['genre:rock'] < unliked.weights['genre:rock'], 'dislike is a harder negative than unlike');
  assert.ok(completed.weights['genre:rock'] > 0);

  // Unknown events and bad input are no-ops.
  assert.equal(learnWaveFeedback(model, rockTrack, 'wat').updates, 8);
  assert.equal(learnWaveFeedback(model, null, 'like').updates, 8);

  const sanitized = normalizeWaveModel({ weights: { 'genre:rock': 99, 'genre:jazz': -99, junk: 'x' }, bias: 50, updates: -5 });
  assert.equal(sanitized.weights['genre:rock'], 4);
  assert.equal(sanitized.weights['genre:jazz'], -4);
  assert.equal('junk' in sanitized.weights, false);
  assert.equal(sanitized.bias, 4);
  assert.equal(sanitized.updates, 0);
  assert.deepEqual(normalizeWaveModel(null), defaultWaveModel());
}

/* ------------------------------------------------------------------ */
/*  Explainability: "why this track"                                   */
/* ------------------------------------------------------------------ */
{
  const tracks = {
    s: { id: 's', title: 'Seed Song', artist: 'Alpha', album: 'First', metrics: { genre: 'rock', mood: 'energetic' } },
    a1: { id: 'a1', title: 'Alpha Two', artist: 'Alpha', album: 'Second', metrics: { genre: 'rock', mood: 'energetic' } },
    other: { id: 'other', title: 'Other', artist: 'Omega', album: 'Far', metrics: { genre: 'jazz', mood: 'calm' } },
  };
  const data = { tracks, favorites: ['a1'], waveStats: {}, wavePool: {}, playlists: [] };
  const fav = explainTrack(tracks.a1, data, { now: NOW });
  const favReason = fav.reasons.find((r) => r.key === 'favorite');
  assert.ok(favReason, 'favourite reason present');
  assert.equal(favReason.delta, 12);
  assert.match(fav.summary, /избранном/);
  assert.equal(fav.id, 'a1');
  assert.ok(fav.score > 0);
  assert.equal(fav.score, Math.round(trackWeight({ ...tracks.a1 }, data, buildAffinity(data, NOW), NOW) * 100) / 100);

  const seeded = explainTrack(tracks.a1, data, { now: NOW, seed: { kind: 'track', trackId: 's' } });
  assert.ok(seeded.reasons.some((r) => r.key === 'seed' && r.delta > 0), 'seed reason present');
  const seedItself = explainTrack(tracks.s, data, { now: NOW, seed: { kind: 'track', trackId: 's' } });
  assert.ok(seedItself.reasons.some((r) => r.key === 'seed' && r.label === 'Трек-семя волны'));

  let model = defaultWaveModel();
  for (let i = 0; i < 6; i++) model = learnWaveFeedback(model, tracks.a1, 'like', { now: NOW });
  const learnedData = { ...data, waveModel: model };
  const learned = explainTrack(tracks.a1, learnedData, { now: NOW });
  const learnedReason = learned.reasons.find((r) => r.key === 'learned');
  assert.ok(learnedReason && learnedReason.delta > 0, 'learned model reason present');
  assert.ok(learned.score > fav.score, 'trained model raises the score');

  const disliked = explainTrack(tracks.other, { ...data, dislikes: ['other'] }, { now: NOW });
  assert.ok(disliked.reasons.some((r) => r.key === 'dislike' && r.delta < 0));

  const nightData = {
    ...data,
    tracks: { ...tracks, night: { id: 'night', title: 'Midnight', artist: 'Nyx', metrics: { genre: 'electronic', mood: 'night' } } },
  };
  const atNight = explainTrack(nightData.tracks.night, nightData, { now: NOW, context: { hour: 23 } });
  assert.ok(atNight.reasons.some((r) => r.key === 'daypart' && r.delta > 0), 'daypart mood reason present');

  const rotatedData = { ...data, waveStats: { other: { lastWaveAt: NOW - 3600_000 } } };
  const rotated = explainTrack(tracks.other, rotatedData, { now: NOW });
  assert.ok(rotated.reasons.some((r) => r.key === 'rotation' && r.delta < 0), 'rotation damping is explained');
  const inQueue = explainTrack(tracks.other, rotatedData, { now: NOW, ignoreRotation: true });
  assert.ok(!inQueue.reasons.some((r) => r.key === 'rotation'), 'in-queue explanation hides the just-stamped rotation penalty');
  assert.ok(inQueue.score > rotated.score);

  const quiet = explainTrack(tracks.other, { ...data, favorites: ['a1'] }, { now: NOW });
  assert.ok(Array.isArray(quiet.reasons));
  assert.equal(typeof quiet.summary, 'string');
  assert.ok(quiet.summary.length > 0);
  assert.deepEqual(explainTrack(null, data).reasons, []);
}

/* ------------------------------------------------------------------ */
/*  Store: waveModel is persisted locally, not uploaded in sync        */
/* ------------------------------------------------------------------ */
{
  const st = Store.defaultState();
  assert.deepEqual(st.waveModel, { v: 1, weights: {}, bias: 0, updates: 0, updatedAt: 0 });
  st.waveModel = { v: 1, weights: { 'genre:rock': 1.2 }, bias: 0.3, updates: 4, updatedAt: NOW };
  const snap = Store.buildSyncData(st);
  assert.equal('waveModel' in snap, false, 'personal learned model stays device-local');
  assert.equal('waveSeed' in snap, false);
  const live = Store.applySyncData(Store.defaultState(), snap);
  assert.ok(live !== false);
}

/* ------------------------------------------------------------------ */
/*  UI wiring: why button/panel, rotation and online feedback hooks    */
/* ------------------------------------------------------------------ */
{
  const read = (file) => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const app = read('js/app.js');
  const html = read('index.html');
  const css = read('css/styles.css');
  assert.ok(app.includes('function showWaveWhy'));
  assert.ok(app.includes('explainTrack(track, waveData()'));
  assert.ok(app.includes('ignoreRotation: true'));
  assert.ok(app.includes('function noteWaveModelFeedback'));
  assert.ok(app.includes('learnWaveFeedback'));
  assert.ok(app.includes("'earlySkip'"));
  assert.ok(app.includes('function waveRecentShownIds'));
  assert.ok(app.includes('function noteWaveShown'));
  assert.ok(app.includes('noteWaveShown(batch)'));
  assert.ok(app.includes('lastWaveAt'));
  assert.ok(app.includes("data-act=\"waveWhy\""));
  assert.ok(app.includes('waveModel: state.waveModel'));
  assert.ok(app.includes('queue.tracks.map((t) => t && t.id).filter(Boolean)'), 'queue-wide exclusion in top-up/rebalance');
  assert.ok(!app.includes('queue.tracks.slice(Math.max(0, queue.index - 12)).map((t) => t.id)'), 'old recent-window-only exclusion removed');
  assert.ok(html.includes('id=\"waveWhy\"'));
  assert.ok(css.includes('.wave-why'));
  assert.ok(css.includes('.wave-why-delta'));
  assert.ok(css.includes('.icon-btn.wave-why-btn'));
}

console.log('wave-argus-v3.test.mjs: PASS');
