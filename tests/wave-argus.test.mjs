import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  buildWave,
  scoreTracks,
  normalizeWaveSeed,
  waveSeedLabel,
  waveSeedScore,
  isWaveSeedRelated,
  trackSocialSignals,
  daypartForHour,
  normalizeWaveContext,
  WAVE_ENGINE_VERSION,
  WAVE_SIGNAL_WEIGHTS,
} from '../js/wave.js';
import * as Store from '../js/store.js';
import * as Vk from '../js/vk.js';

const NOW = 1_800_000_000_000;

function rngFor(seed) {
  let x = (Math.imul(seed + 1, 2654435761)) >>> 0;
  return () => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    return x / 2 ** 32;
  };
}

/* ------------------------------------------------------------------ */
/*  Signal model identity + context                                    */
/* ------------------------------------------------------------------ */
assert.equal(WAVE_ENGINE_VERSION, 'argus-hybrid-2');
assert.ok(WAVE_SIGNAL_WEIGHTS.seedTrackBoost > 0);
assert.ok(WAVE_SIGNAL_WEIGHTS.socialArtist > 0);

assert.equal(daypartForHour(23), 'night');
assert.equal(daypartForHour(3), 'night');
assert.equal(daypartForHour(7), 'morning');
assert.equal(daypartForHour(13), 'day');
assert.equal(daypartForHour(19), 'evening');
assert.equal(daypartForHour(undefined), '');
assert.equal(daypartForHour(''), '');
assert.equal(normalizeWaveContext({ hour: 23 }).daypart, 'night');
assert.equal(normalizeWaveContext({}).daypart, '');
assert.equal(normalizeWaveContext({ skipStreak: 3, recentCompletions: 4 }).trend, 'stabilize');
assert.equal(normalizeWaveContext({ skipStreak: 0, recentCompletions: 2 }).trend, 'explore');
assert.equal(normalizeWaveContext({ skipStreak: 1, recentCompletions: 1 }).trend, 'neutral');
{
  const c = normalizeWaveContext({ hour: 31, weekday: 6, isWeekend: true, lastArtist: '  Alpha ', recentArtists: ['Alpha'] });
  assert.equal(c.hour, 7);
  assert.equal(c.daypart, 'morning');
  assert.equal(c.lastArtist, 'alpha');
  assert.equal(c.weekday, 6);
  assert.equal(c.isWeekend, true);
}

/* ------------------------------------------------------------------ */
/*  Seed normalization + labels                                        */
/* ------------------------------------------------------------------ */
const catalog = {
  s: { id: 's', title: 'Seed Song', artist: 'Alpha', album: 'First', source: 'vk', metrics: { genre: 'rock', vkArtistId: '11', yandexAlbumId: '77' } },
  a1: { id: 'a1', title: 'Alpha Two', artist: 'Alpha', album: 'Second', metrics: { genre: 'rock' } },
  a2: { id: 'a2', title: 'Alpha Three', artist: 'Alpha', album: 'Third', metrics: { genre: 'rock' } },
  a3: { id: 'a3', title: 'Alpha Four', artist: 'Alpha', album: 'Fourth', metrics: { genre: 'rock' } },
  al1: { id: 'al1', title: 'Same Album 1', artist: 'Beta', album: 'First', metrics: { genre: 'rock' } },
  al2: { id: 'al2', title: 'Same Album 2', artist: 'Beta', album: 'First', metrics: { genre: 'rock' } },
  g1: { id: 'g1', title: 'Rock One', artist: 'Gamma', album: 'G', metrics: { genre: 'rock' } },
  g2: { id: 'g2', title: 'Rock Two', artist: 'Delta', album: 'D', metrics: { genre: 'rock' } },
};
for (let i = 0; i < 20; i++) {
  catalog[`o${i}`] = {
    id: `o${i}`,
    title: `Other ${i}`,
    artist: `Other${i}`,
    album: `Album${i}`,
    metrics: { genre: i % 2 ? 'jazz' : 'pop' },
  };
}
const baseData = { tracks: catalog, favorites: [], wavePool: {}, waveStats: {}, playlists: [] };

assert.equal(normalizeWaveSeed('s', baseData).artist, 'Alpha');
assert.equal(normalizeWaveSeed('s', baseData).album, 'First');
assert.equal(normalizeWaveSeed('s', baseData).albumId, '77');
assert.equal(normalizeWaveSeed('s', baseData).artistId, '11');
assert.equal(normalizeWaveSeed({ kind: 'artist', artist: ' Alpha ' }, baseData).kind, 'artist');
assert.equal(normalizeWaveSeed({ kind: 'album', album: 'First', artist: 'Beta' }, baseData).artist, 'Beta');
assert.equal(normalizeWaveSeed({ playlistId: 'pl1', title: 'Road' }, baseData).kind, 'playlist');
assert.equal(normalizeWaveSeed({ kind: 'artist' }, baseData), null);
assert.equal(normalizeWaveSeed('', baseData), null);
assert.equal(normalizeWaveSeed(null, baseData), null);

assert.equal(waveSeedLabel({ kind: 'track', trackId: 's' }, baseData), 'Волна от трека: Seed Song — Alpha');
assert.equal(waveSeedLabel({ kind: 'artist', artist: 'Alpha' }, baseData), 'Волна от артиста: Alpha');
assert.equal(waveSeedLabel({ kind: 'album', album: 'First', artist: 'Beta' }, baseData), 'Волна от альбома: First — Beta');
assert.equal(waveSeedLabel({ kind: 'playlist', playlistId: 'p', title: 'Road' }, baseData), 'Волна от плейлиста: Road');

/* ------------------------------------------------------------------ */
/*  Seed relevance: track / artist / album / playlist                 */
/* ------------------------------------------------------------------ */
assert.ok(waveSeedScore(catalog.a1, { kind: 'track', trackId: 's' }, baseData) > waveSeedScore(catalog.o0, { kind: 'track', trackId: 's' }, baseData));
assert.ok(waveSeedScore(catalog.al1, { kind: 'track', trackId: 's' }, baseData) > waveSeedScore(catalog.o0, { kind: 'track', trackId: 's' }, baseData));
assert.ok(waveSeedScore(catalog.g1, { kind: 'track', trackId: 's' }, baseData) > waveSeedScore(catalog.o0, { kind: 'track', trackId: 's' }, baseData));
assert.equal(isWaveSeedRelated(catalog.a1, { kind: 'track', trackId: 's' }, baseData), true);
assert.equal(isWaveSeedRelated(catalog.o0, { kind: 'track', trackId: 's' }, baseData), false);
assert.equal(isWaveSeedRelated(catalog.a1, { kind: 'artist', artist: 'Alpha' }, baseData), true);
assert.equal(isWaveSeedRelated(catalog.o0, { kind: 'artist', artist: 'Alpha' }, baseData), false);
assert.equal(isWaveSeedRelated(catalog.al1, { kind: 'album', album: 'First', artist: 'Alpha' }, baseData), true);
assert.equal(isWaveSeedRelated(catalog.a1, { kind: 'album', album: 'First', artist: 'Alpha' }, baseData), true);
assert.equal(isWaveSeedRelated(catalog.o0, { kind: 'album', album: 'First', artist: 'Alpha' }, baseData), false);

{
  const playlistData = {
    ...baseData,
    playlists: [{ id: 'pl1', title: 'Road', trackIds: ['s', 'a1', 'o0'] }],
  };
  assert.equal(isWaveSeedRelated(catalog.a1, { kind: 'playlist', playlistId: 'pl1' }, playlistData), true);
  assert.equal(isWaveSeedRelated(catalog.o0, { kind: 'playlist', playlistId: 'pl1' }, playlistData), true);
  assert.equal(isWaveSeedRelated(catalog.a2, { kind: 'playlist', playlistId: 'pl1' }, playlistData), true, 'same artist as playlist material');
  assert.ok(waveSeedScore(catalog.o0, { kind: 'playlist', playlistId: 'pl1' }, playlistData) > waveSeedScore(catalog.o5, { kind: 'playlist', playlistId: 'pl1' }, playlistData));
}

/* ------------------------------------------------------------------ */
/*  Seed weights lift related candidates; seed track is not resurfaced */
/* ------------------------------------------------------------------ */
{
  const plain = scoreTracks(baseData, { now: NOW });
  const seeded = scoreTracks(baseData, { now: NOW, seed: { kind: 'track', trackId: 's' } });
  assert.equal(plain.a1, plain.o0, 'without a seed, equal tracks have equal scores');
  assert.ok(seeded.a1 > seeded.o0, `track seed lifts same-artist track: ${seeded.a1} vs ${seeded.o0}`);
  assert.ok(seeded.al1 > seeded.o0, 'track seed lifts same-album track');
  assert.ok(seeded.g1 > seeded.o0, 'track seed lifts same-genre track');

  for (let r = 0; r < 10; r++) {
    const picked = buildWave(baseData, {
      count: 12,
      mode: 'balanced',
      now: NOW,
      random: rngFor(r),
      seed: { kind: 'track', trackId: 's' },
    });
    assert.equal(picked.length, 12);
    assert.equal(new Set(picked).size, 12);
    assert.ok(!picked.includes('s'), 'seed track is excluded by default');
    const related = picked.filter((id) => ['a1', 'a2', 'a3', 'al1', 'al2', 'g1', 'g2'].includes(id)).length;
    assert.ok(related >= 7, `seeded queue is mostly seed-related: ${related}/12`);
  }

  const allIds = buildWave(baseData, {
    count: Object.keys(catalog).length,
    mode: 'balanced',
    now: NOW,
    random: rngFor(1),
    seed: { kind: 'track', trackId: 's' },
    includeSeed: true,
  });
  assert.ok(allIds.includes('s'), 'includeSeed lets the seed track appear');
  const noSeed = buildWave(baseData, {
    count: Object.keys(catalog).length,
    mode: 'balanced',
    now: NOW,
    random: rngFor(1),
    seed: { kind: 'track', trackId: 's' },
  });
  assert.ok(!noSeed.includes('s'), 'seed track stays out without includeSeed');
}

/* ------------------------------------------------------------------ */
/*  Seed quota outranks the familiar/new mode quota                    */
/* ------------------------------------------------------------------ */
{
  const tracks = {};
  const waveStats = {};
  for (let i = 0; i < 12; i++) {
    tracks[`fresh${i}`] = { id: `fresh${i}`, title: `Fresh ${i}`, artist: 'Alpha', metrics: { genre: 'rock' } };
  }
  for (let i = 0; i < 20; i++) {
    tracks[`fam${i}`] = { id: `fam${i}`, title: `Fam ${i}`, artist: `Fam${i}`, metrics: { genre: 'jazz' } };
    waveStats[`fam${i}`] = { plays: 4, completions: 3, skips: 0, lastPlayedAt: NOW - 86_400_000 };
  }
  const data = { tracks, waveStats, favorites: [], wavePool: {} };
  let seededFresh = 0;
  let plainFresh = 0;
  for (let r = 0; r < 10; r++) {
    const seeded = buildWave(data, {
      count: 20,
      mode: 'familiar',
      now: NOW,
      random: rngFor(r),
      seed: { kind: 'artist', artist: 'Alpha' },
    });
    seededFresh += seeded.filter((id) => id.startsWith('fresh')).length;
    const plain = buildWave(data, { count: 20, mode: 'familiar', now: NOW, random: rngFor(r) });
    plainFresh += plain.filter((id) => id.startsWith('fresh')).length;
  }
  assert.ok(plainFresh / 10 <= 4, `familiar mode keeps new share low: ${plainFresh / 10}`);
  assert.ok(seededFresh / 10 >= 9, `artist seed overrides the familiar quota: ${seededFresh / 10}`);
}

/* ------------------------------------------------------------------ */
/*  Skip depth, like/unlike decay                                      */
/* ------------------------------------------------------------------ */
{
  const tracks = {};
  for (let i = 0; i < 12; i++) {
    tracks[`t${i}`] = { id: `t${i}`, title: `T${i}`, artist: `Artist${i}`, metrics: { genre: 'pop' } };
  }
  const base = { tracks, favorites: [], wavePool: {} };
  const make = (stats) => scoreTracks({ ...base, waveStats: { t0: stats } }, { now: NOW });
  const early = make({ plays: 5, completions: 4, skips: 1, skipWeight: 1.5, lastSkippedAt: NOW - 3600_000, lastSkipRatio: 0.05 });
  const late = make({ plays: 5, completions: 4, skips: 1, skipWeight: 0.5, lastSkippedAt: NOW - 3600_000, lastSkipRatio: 0.8 });
  assert.ok(early.t0 < late.t0, `early skip is a stronger rejection: ${early.t0} vs ${late.t0}`);

  const liked = make({ plays: 1, completions: 0, skips: 0, lastLikedAt: NOW - 3600_000 });
  const unliked = make({ plays: 1, completions: 0, skips: 0, lastUnlikedAt: NOW - 3600_000 });
  const neutral = make({ plays: 1, completions: 0, skips: 0 });
  assert.ok(neutral.t0 < liked.t0, 'fresh like lifts the weight');
  assert.ok(unliked.t0 < neutral.t0, 'fresh unlike lowers the weight');
}

/* ------------------------------------------------------------------ */
/*  VK social signals: friends / community / artist core               */
/* ------------------------------------------------------------------ */
{
  const a = trackSocialSignals({
    metrics: {
      friendListeners: 12,
      friendLikes: 8,
      communityPlays: 40_000,
      communityFollowers: 90_000,
      artistListeners: 400_000,
      artistCore: 0.9,
    },
  });
  assert.equal(a.friendListeners, 12);
  assert.equal(a.artistCore, 0.9);
  assert.ok(a.score > 2.5 && a.score <= 4.5, `rich social signal: ${a.score}`);
  const b = trackSocialSignals({ metrics: { likesCount: 500, listens: 10_000 } });
  assert.ok(b.score > 0, 'generic VK likes/listens still register');
  assert.equal(trackSocialSignals({}).score, 0);

  const tracks = {
    hot: { id: 'hot', title: 'Hot', artist: 'A', metrics: { genre: 'pop', friendListeners: 20, friendLikes: 15, communityPlays: 50_000, communityFollowers: 80_000, artistListeners: 300_000, artistCore: 1 } },
    cold: { id: 'cold', title: 'Cold', artist: 'B', metrics: { genre: 'pop' } },
  };
  const scores = scoreTracks({ tracks, favorites: [], wavePool: {}, waveStats: {} }, { now: NOW });
  assert.ok(scores.hot > scores.cold, `social track outranks a cold one: ${scores.hot} vs ${scores.cold}`);

  // Genre-level and artist-level social lift: another track by the hot
  // artist/genre benefits even without its own metrics.
  const tracks2 = {
    hot: tracks.hot,
    sameArtist: { id: 'sameArtist', title: 'B-side', artist: 'A', metrics: { genre: 'jazz' } },
    sameGenre: { id: 'sameGenre', title: 'Genre', artist: 'C', metrics: { genre: 'pop' } },
    cold: tracks.cold,
    neutral: { id: 'neutral', title: 'Neutral', artist: 'D', metrics: { genre: 'folk' } },
  };
  const scores2 = scoreTracks({ tracks: tracks2, favorites: [], wavePool: {}, waveStats: {} }, { now: NOW });
  assert.ok(scores2.sameArtist > scores2.neutral, 'artist social layer lifts neighbours');
  assert.ok(scores2.sameGenre > scores2.neutral, 'genre social layer lifts neighbours');
}

/* ------------------------------------------------------------------ */
/*  Store: waveSeed is a persisted, synced-schema-safe field           */
/* ------------------------------------------------------------------ */
{
  const st = Store.defaultState();
  assert.equal(st.waveSeed, null);
  assert.ok('waveStats' in st && 'wavePool' in st);
  const snap = Store.buildSyncData(st);
  assert.equal('waveSeed' in snap, false, 'active seed stays local, not in account sync snapshot');
}

/* ------------------------------------------------------------------ */
/*  VK parseAudio metrics + fetchMix fallback                          */
/* ------------------------------------------------------------------ */
{
  const t = Vk.parseAudio({
    id: 5,
    owner_id: -7,
    title: 'Track',
    artist: 'Band',
    main_artists: [{ id: 99, name: 'Band' }],
    album: { id: 44, title: 'LP' },
    likes: { count: 1200, user_likes: 1 },
    listens: 50_000,
    friendListeners: 14,
    communityPlays: 9000,
  });
  assert.equal(t.metrics.likesCount, 1200);
  assert.equal(t.metrics.listens, 50_000);
  assert.equal(t.metrics.vkArtistId, '99');
  assert.equal(t.metrics.vkAlbumId, '44');
  assert.equal(t.metrics.friendListeners, 14);
  assert.equal(t.metrics.communityPlays, 9000);
  assert.equal(t.metrics.sourceLiked, undefined, 'likes.count alone does not fake a personal like');

  const calls = [];
  const item = { id: 10, owner_id: 20, title: 'Mix Track', artist: 'Mix Band', duration: 200 };
  const mixApi = {
    async vkCall(token, method, params) {
      calls.push({ method, params });
      if (method === 'audio.getMix') return { items: [{ audio: item }] };
      if (method === 'audio.getRecommendations') return { items: [{ ...item, id: 11 }] };
      throw new Error('unexpected method');
    },
    async vkLegacyCall() {
      throw new Error('legacy unavailable');
    },
  };
  const mix = await Vk.fetchMix(mixApi, 'web-cookies', '20', { count: 10, targetAudio: '20_10', mixId: 'mix-1' });
  assert.equal(mix.length, 1);
  assert.equal(mix[0].id, 'vk:20:10');
  assert.equal(mix[0].metrics.recommended, 'vk-mix');
  assert.equal(calls[0].method, 'audio.getMix');
  assert.equal(calls[0].params.target_audio, '20_10');
  assert.equal(calls[0].params.mix_id, 'mix-1');

  const fallbackCalls = [];
  const fallbackApi = {
    async vkCall(token, method, params) {
      fallbackCalls.push(method);
      if (method === 'audio.getMix') throw new Error('method not found');
      if (method === 'audio.getRecommendations') return { items: [{ ...item, id: 12 }] };
      throw new Error('unexpected method');
    },
    async vkLegacyCall() {
      throw new Error('legacy unavailable');
    },
  };
  const fallback = await Vk.fetchMix(fallbackApi, 'web-cookies', '20', { count: 5 });
  assert.equal(fallback.length, 1);
  assert.equal(fallback[0].id, 'vk:20:12');
  assert.equal(fallback[0].metrics.recommended, 'vk');
  assert.deepEqual(fallbackCalls, ['audio.getMix', 'audio.getRecommendations']);
}

/* ------------------------------------------------------------------ */
/*  UI wiring: seed bar, seed row action, player actions               */
/* ------------------------------------------------------------------ */
{
  const read = (file) => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const app = read('js/app.js');
  const html = read('index.html');
  const css = read('css/styles.css');
  assert.ok(app.includes('function startWaveFromSeed'));
  assert.ok(app.includes('function clearWaveSeed'));
  assert.ok(app.includes('function renderWaveSeedBar'));
  assert.ok(app.includes('function startWaveFromCurrent'));
  assert.ok(app.includes("data-act=\"waveSeed\""));
  assert.ok(app.includes('lastSkipRatio'));
  assert.ok(app.includes('lastLikedAt'));
  assert.ok(app.includes('lastUnlikedAt'));
  assert.ok(app.includes('waveSeedClear'));
  assert.ok(html.includes('id="waveSeedBar"'));
  assert.ok(html.includes('id="waveSeedLabel"'));
  assert.ok(html.includes('id="waveSeedClear"'));
  assert.ok(html.includes('id="npWave"'));
  assert.ok(html.includes('id="npWaveArtist"'));
  assert.ok(html.includes('id="npWaveAlbum"'));
  assert.ok(css.includes('.wave-seed-bar'));
  assert.ok(css.includes('.wave-seed-clear'));
  assert.ok(css.includes('.icon-btn.wave-seed-btn'));
}

console.log('wave-argus.test.mjs: PASS');
