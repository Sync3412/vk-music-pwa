import assert from 'node:assert/strict';
import {
  buildWave,
  pickDiscoverySeeds,
  trackLanguage,
  trackGenres,
  trackMoods,
  trackYear,
  isInstrumentalTrack,
  normalizeWaveFilters,
  matchesWaveFilters,
  waveFilterTiers,
  pickWaveFilterTier,
} from '../js/wave.js';
import * as Store from '../js/store.js';

// Script detection: Cyrillic -> ru, Latin -> en, everything else -> other.
assert.equal(trackLanguage({ title: 'Ночная волна', artist: 'Кирилл' }), 'ru');
assert.equal(trackLanguage({ title: 'Midnight City', artist: 'M83' }), 'en');
assert.equal(trackLanguage({ title: '夜に駆ける', artist: 'YOASOBI' }), 'other');
assert.equal(trackLanguage({ title: '봄날', artist: '방탄소년단' }), 'other');
assert.equal(trackLanguage({ title: 'Dynamite', artist: '방탄소년단' }), 'en');
assert.equal(trackLanguage({ title: '123 !!!', artist: '' }), 'other');
assert.equal(trackLanguage({ title: 'Песня (Explicit)', artist: 'Рэпер' }), 'ru', 'tech tags do not count as language');
assert.equal(trackLanguage({ title: 'Песня (Remix)', artist: 'Рэпер' }), 'ru');
assert.equal(trackLanguage({ title: 'Song', artist: 'Исполнитель', metrics: { lang: 'ru' } }), 'ru');
assert.equal(trackLanguage({ title: 'Песня', artist: '', language: 'en-US' }), 'en');
assert.equal(trackLanguage({ title: 'Песня', artist: '', language: 'de' }), 'other');

// Filter normalization keeps only known languages/genres/moods/eras/sources and sane durations.
assert.deepEqual(normalizeWaveFilters(null), {
  language: 'any',
  genres: [],
  moods: [],
  eras: [],
  hideExplicit: false,
  hideRemixes: false,
  maxDurationMin: 0,
  sources: [],
});
const normalized = normalizeWaveFilters({
  language: 'RU',
  genres: ['rock', 'bogus', 'ROCK', 'indie'],
  moods: ['energetic', 'unknown'],
  eras: ['2020s', 'fresh', '1900s'],
  hideExplicit: 1,
  hideRemixes: true,
  maxDurationMin: 10,
  sources: ['vk', 'vk', 'bogus', 'yandex'],
});
assert.deepEqual(normalized, {
  language: 'ru',
  genres: ['rock', 'indie'],
  moods: ['energetic'],
  eras: ['2020s', 'fresh'],
  hideExplicit: true,
  hideRemixes: true,
  maxDurationMin: 10,
  sources: ['vk', 'yandex'],
});
assert.equal(normalizeWaveFilters({ language: 'xx', maxDurationMin: -5 }).language, 'any');
assert.equal(normalizeWaveFilters({ language: 'xx', maxDurationMin: -5 }).maxDurationMin, 0);
assert.equal(normalizeWaveFilters({ language: 'none' }).language, 'none');

// Track-level filter checks.
const ruTrack = { id: 'ru', title: 'Песня', artist: 'Артист', source: 'vk', durationMs: 180000 };
const enTrack = { id: 'en', title: 'Song', artist: 'Artist', source: 'yandex', durationMs: 240000 };
const explicitTrack = {
  id: 'ex',
  title: 'Песня (Explicit)',
  artist: 'Артист',
  source: 'vk',
  metrics: { explicit: true },
};
const remixTrack = { id: 'rmx', title: 'Song (Slowed + Reverb)', artist: 'Artist', source: 'soundcloud' };
const longTrack = { id: 'long', title: 'Mix', artist: 'DJ', source: 'youtube', durationMs: 15 * 60_000 };

assert.equal(matchesWaveFilters(ruTrack, {}), true);
assert.equal(matchesWaveFilters(ruTrack, { language: 'ru' }), true);
assert.equal(matchesWaveFilters(ruTrack, { language: 'en' }), false);
assert.equal(matchesWaveFilters(enTrack, { language: 'en' }), true);
assert.equal(matchesWaveFilters(explicitTrack, { hideExplicit: true }), false);
assert.equal(
  matchesWaveFilters({ id: 'x', title: 'Song', artist: 'A', metrics: { explicit: true } }, { hideExplicit: true }),
  false
);
assert.equal(matchesWaveFilters(remixTrack, { hideRemixes: true }), false);
assert.equal(matchesWaveFilters(ruTrack, { hideRemixes: true }), true);
assert.equal(matchesWaveFilters(longTrack, { maxDurationMin: 10 }), false);
assert.equal(matchesWaveFilters({ id: 'u', title: 'Unknown duration', artist: 'A' }, { maxDurationMin: 10 }), true);
assert.equal(matchesWaveFilters(ruTrack, { sources: ['vk'] }), true);
assert.equal(matchesWaveFilters(enTrack, { sources: ['vk'] }), false);
assert.equal(matchesWaveFilters(enTrack, { sources: [] }), true);

// VK/Yandex-style genre, mood, era and instrumental filters.
assert.deepEqual(trackGenres({ title: 'X', metrics: { genreId: 4 } }), ['rock']);
assert.deepEqual(trackGenres({ title: 'X', metrics: { genreId: 1 } }), ['pop']);
assert.deepEqual(trackGenres({ title: 'X', genre: 'Indie Rock' }).sort(), ['indie', 'rock']);
assert.deepEqual(trackGenres({ title: 'Night Phonk' }), ['phonk']);
assert.deepEqual(trackGenres({ title: 'X', metrics: { genreId: 38 } }), ['ambient']);

assert.equal(isInstrumentalTrack({ title: 'Prelude (Instrumental)' }), true);
assert.equal(isInstrumentalTrack({ title: 'Песня (минус)' }), true);
assert.equal(isInstrumentalTrack({ title: 'Track', metrics: { genreId: 54 } }), true);
assert.equal(isInstrumentalTrack({ title: 'Track', metrics: { instrumental: true } }), true);
assert.equal(isInstrumentalTrack({ title: 'Normal Song' }), false);

assert.ok(trackMoods({ title: 'X', metrics: { genreId: 4 } }).includes('energetic'));
assert.ok(trackMoods({ title: 'X', metrics: { genreId: 38 } }).includes('calm'));
assert.ok(trackMoods({ title: 'X', metrics: { genreId: 38 } }).includes('focus'));
assert.ok(trackMoods({ title: 'X', metrics: { genreId: 38 } }).includes('night'));
assert.ok(trackMoods({ title: 'X', metrics: { genreId: 1 } }).includes('happy'));
assert.ok(trackMoods({ title: 'Sad Love Song' }).includes('sad'));
assert.ok(trackMoods({ title: 'Sad Love Song' }).includes('romantic'));
assert.ok(trackMoods({ title: 'X', metrics: { mood: 'весёлое' } }).includes('happy'));

assert.equal(trackYear({ metrics: { date: Date.UTC(2023, 5, 1) / 1000 } }), 2023);
assert.equal(trackYear({ metrics: { date: Date.UTC(2015, 0, 1) } }), 2015);
assert.equal(trackYear({ metrics: { year: 1998 } }), 1998);
assert.equal(trackYear({ title: 'No date' }), 0);

const rng = () => 0.42;
const nowMs = Date.UTC(2026, 0, 1);
const datedTrack = {
  id: 'dated',
  title: 'Song',
  artist: 'Artist',
  source: 'vk',
  durationMs: 190_000,
  metrics: { genreId: 4, date: Date.UTC(2025, 5, 1) / 1000 },
};
const popOldTrack = {
  id: 'popOld',
  title: 'Sunny Day',
  artist: 'Band',
  source: 'vk',
  durationMs: 200_000,
  metrics: { genreId: 1, date: Date.UTC(1998, 2, 1) / 1000 },
};
assert.equal(matchesWaveFilters(datedTrack, { genres: ['rock'] }, { now: nowMs }), true);
assert.equal(matchesWaveFilters(datedTrack, { genres: ['pop'] }, { now: nowMs }), false);
assert.equal(matchesWaveFilters(datedTrack, { moods: ['energetic'] }, { now: nowMs }), true);
assert.equal(matchesWaveFilters(datedTrack, { moods: ['calm'] }, { now: nowMs }), false);
assert.equal(matchesWaveFilters(datedTrack, { eras: ['2020s'] }, { now: nowMs }), true);
assert.equal(matchesWaveFilters(datedTrack, { eras: ['fresh'] }, { now: nowMs }), true);
assert.equal(matchesWaveFilters(datedTrack, { eras: ['90s'] }, { now: nowMs }), false);
assert.equal(matchesWaveFilters(popOldTrack, { eras: ['90s'] }, { now: nowMs }), true);
assert.equal(matchesWaveFilters(popOldTrack, { eras: ['fresh'] }, { now: nowMs }), false);
assert.equal(matchesWaveFilters({ id: 'i', title: 'X (Instrumental)' }, { language: 'none' }), true);
assert.equal(matchesWaveFilters({ id: 'i', title: 'X (Instrumental)', artist: 'Артист' }, { language: 'ru' }), false);
assert.equal(matchesWaveFilters({ id: 'i', title: 'X (Instrumental)' }, { language: 'any' }), true);

const moodData = {
  tracks: {
    rock2025: {
      id: 'rock2025', title: 'Loud', artist: 'Band A', source: 'vk', durationMs: 190_000,
      metrics: { genreId: 4, date: Date.UTC(2025, 5, 1) / 1000 },
    },
    pop1998: {
      id: 'pop1998', title: 'Sunny', artist: 'Band B', source: 'vk', durationMs: 200_000,
      metrics: { genreId: 1, date: Date.UTC(1998, 2, 1) / 1000 },
    },
    ambient2021: {
      id: 'ambient2021', title: 'Calm Waves', artist: 'Band C', source: 'yandex', durationMs: 240_000,
      metrics: { genreId: 38, date: Date.UTC(2021, 4, 1) / 1000 },
    },
    instr: {
      id: 'instr', title: 'Prelude', artist: 'Band D', source: 'yandex', durationMs: 210_000,
      metrics: { genreId: 54, date: Date.UTC(2018, 0, 1) / 1000 },
    },
  },
  favorites: ['ambient2021'],
  playlists: [],
  waveStats: {},
  wavePool: {},
};
assert.deepEqual(
  buildWave(moodData, { count: 10, random: rng, now: nowMs, filters: { genres: ['rock'] } }),
  ['rock2025']
);
assert.deepEqual(
  buildWave(moodData, { count: 10, random: rng, now: nowMs, filters: { moods: ['calm'] } }).sort(),
  ['ambient2021', 'instr'].sort()
);
assert.deepEqual(
  buildWave(moodData, { count: 10, random: rng, now: nowMs, filters: { eras: ['90s'] } }),
  ['pop1998']
);
assert.deepEqual(
  buildWave(moodData, { count: 10, random: rng, now: nowMs, filters: { eras: ['fresh'] } }),
  ['rock2025']
);
assert.deepEqual(
  buildWave(moodData, { count: 10, random: rng, now: nowMs, filters: { language: 'none' } }),
  ['instr']
);
assert.deepEqual(
  buildWave(moodData, { count: 10, random: rng, now: nowMs, filters: { genres: ['rock', 'pop'], eras: ['90s'] } }),
  ['pop1998']
);
assert.deepEqual(
  buildWave(moodData, { count: 10, random: rng, now: nowMs, filters: { genres: ['jazz'] } }),
  [],
  'filters never leak non-matching tracks'
);

const data = {
  tracks: {
    ruFav: { id: 'ruFav', title: 'Любимая', artist: 'Русский Артист', source: 'vk', durationMs: 200000 },
    ruPlain: { id: 'ruPlain', title: 'Обычная', artist: 'Другой Артист', source: 'vk', durationMs: 210000 },
    enFav: { id: 'enFav', title: 'Favorite', artist: 'English Artist', source: 'yandex', durationMs: 190000 },
    enExplicit: {
      id: 'enExplicit',
      title: 'Explicit Song',
      artist: 'Rapper',
      source: 'soundcloud',
      durationMs: 180000,
      metrics: { explicit: true },
    },
    ruRemix: { id: 'ruRemix', title: 'Песня (Remix)', artist: 'Русский Артист', source: 'vk', durationMs: 200000 },
    ruLong: { id: 'ruLong', title: 'Длинный микс', artist: 'DJ', source: 'yandex', durationMs: 14 * 60_000 },
    jp: { id: 'jp', title: '夜に駆ける', artist: 'YOASOBI', source: 'youtube', durationMs: 260000 },
    noSource: { id: 'noSource', title: 'Без источника', artist: 'Кто-то', durationMs: 170000 },
  },
  favorites: ['ruFav', 'enFav'],
  playlists: [{ id: 'p', trackIds: ['ruFav', 'enFav'] }],
  waveStats: {},
  wavePool: {},
};

// Language filter restricts buildWave output and favorites do not leak across languages.
const ruWave = buildWave(data, { count: 10, random: rng, filters: { language: 'ru' } });
assert.deepEqual(ruWave.sort(), ['noSource', 'ruFav', 'ruLong', 'ruPlain', 'ruRemix'].sort());
const enWave = buildWave(data, { count: 10, random: rng, filters: { language: 'en' } });
assert.deepEqual(enWave.sort(), ['enExplicit', 'enFav'].sort());
const otherWave = buildWave(data, { count: 10, random: rng, filters: { language: 'other' } });
assert.deepEqual(otherWave, ['jp']);

// Extra filters compose with language and source selection.
const cleanRu = buildWave(data, {
  count: 10,
  random: rng,
  filters: { language: 'ru', hideExplicit: true, hideRemixes: true, maxDurationMin: 10 },
});
assert.deepEqual(cleanRu.sort(), ['noSource', 'ruFav', 'ruPlain'].sort());
const vkOnly = buildWave(data, { count: 10, random: rng, filters: { sources: ['vk'] } });
assert.deepEqual(vkOnly.sort(), ['ruFav', 'ruPlain', 'ruRemix'].sort());
const yandexNoLong = buildWave(data, {
  count: 10,
  random: rng,
  filters: { sources: ['yandex'], maxDurationMin: 10 },
});
assert.deepEqual(yandexNoLong, ['enFav']);
const soundcloudExplicitHidden = buildWave(data, {
  count: 10,
  random: rng,
  filters: { sources: ['soundcloud'], hideExplicit: true },
});
assert.deepEqual(soundcloudExplicitHidden, [], 'filters never fall back to excluded tracks');

// Disliking every matching track relaxes only the dislike floor, never the filter.
const allEnDisliked = buildWave(
  { ...data, dislikes: ['enFav', 'enExplicit'] },
  { count: 10, random: rng, filters: { language: 'en' } }
);
assert.deepEqual(allEnDisliked.sort(), ['enExplicit', 'enFav'].sort());
assert.ok(allEnDisliked.every((id) => id !== 'ruFav' && id !== 'jp'));

// Discovery seeds respect language/source filters.
const seeds = pickDiscoverySeeds(data, {
  count: 10,
  random: () => 0.01,
  filters: { language: 'ru', sources: ['vk'], hideRemixes: true },
});
assert.deepEqual(seeds.map((t) => t.id).sort(), ['ruFav', 'ruPlain'].sort());
const enSeeds = pickDiscoverySeeds(data, {
  count: 10,
  random: () => 0.01,
  filters: { language: 'en' },
});
assert.equal(enSeeds.length, 2);
assert.ok(enSeeds.every((t) => trackLanguage(t) === 'en'));

// Progressive fallback: an impossible combo (Russian rap + calm) yields [] in
// strict mode; fallback fills from the nearest relaxed tier so the wave never
// dead-ends while the selected chips stay untouched.
{
  const strictData = {
    tracks: {
      ruRap: {
        id: 'ruRap', title: 'Рэп', artist: 'Рэпер', source: 'vk', durationMs: 190_000,
        metrics: { genreId: 2 },
      },
      ruRock: {
        id: 'ruRock', title: 'Рок', artist: 'Рокер', source: 'vk', durationMs: 200_000,
        metrics: { genreId: 4 },
      },
      enCalm: {
        id: 'enCalm', title: 'Calm Night', artist: 'Calm Band', source: 'yandex', durationMs: 210_000,
        metrics: { genreId: 38 },
      },
    },
    favorites: [],
    playlists: [],
    waveStats: {},
    wavePool: {},
  };
  const combo = { language: 'ru', genres: ['rap'], moods: ['calm'], hideRemixes: true };
  assert.deepEqual(buildWave(strictData, { count: 10, random: rng, filters: combo }), []);
  assert.deepEqual(
    buildWave(strictData, { count: 1, random: rng, filters: combo, fallback: true }),
    ['ruRap'],
    'fallback drops the impossible mood first and keeps language + genre'
  );
  const filled = buildWave(strictData, { count: 5, random: rng, filters: combo, fallback: true });
  assert.equal(filled.length, 3, 'fallback fills from progressively softened tiers');
  assert.ok(filled.includes('ruRap') && filled.includes('ruRock') && filled.includes('enCalm'));

  const tiers = waveFilterTiers(combo);
  assert.deepEqual(
    tiers.map((t) => t.dropped),
    [
      [],
      ['moods'],
      ['moods', 'genres'],
      ['moods', 'genres', 'language'],
      ['moods', 'genres', 'language', 'hideRemixes'],
    ]
  );
  assert.equal(tiers[1].filter.moods.length, 0);
  assert.deepEqual(tiers[1].filter.genres, ['rap']);
  assert.equal(tiers[1].filter.language, 'ru');
  assert.equal(tiers[1].filter.hideRemixes, true);

  // Strict matches win the batch even when relaxed tiers have many more tracks.
  const big = { ...strictData, tracks: { ...strictData.tracks } };
  big.tracks.ruRap = { ...big.tracks.ruRap, metrics: { genreId: 2 }, title: 'Спокойный рэп', durationMs: 190_000 };
  for (let i = 0; i < 30; i++) {
    big.tracks[`ruRap${i}`] = {
      id: `ruRap${i}`, title: `Рэп ${i}`, artist: `Рэпер ${i}`, source: 'vk', durationMs: 180_000,
      metrics: { genreId: 2 },
    };
  }
  const calmCombo = { language: 'ru', genres: ['rap'], moods: ['calm'], hideRemixes: true };
  // ruRap carries an explicit calm mood on top of the rap genre signal; the
  // other 30 tracks are rap-only and fill only after the strict match.
  big.tracks.ruRap.moods = ['calm'];
  const prioritized = buildWave(big, { count: 2, random: rng, filters: calmCombo, fallback: true });
  assert.equal(prioritized.length, 2);
  assert.ok(prioritized.includes('ruRap'), 'strict match must be picked before relaxed tracks');

  // Tier selection skips a strictly matching track that is disliked when a
  // relaxed tier has a playable one, and returns the strict tier when empty.
  const picked = pickWaveFilterTier(strictData.tracks, combo, { dislikes: ['ruRap'] });
  assert.deepEqual(picked.dropped, ['moods', 'genres']);
  assert.equal(picked.filter.language, 'ru');
  assert.deepEqual(pickWaveFilterTier({}, combo).dropped, []);
  assert.equal(waveFilterTiers({}).length, 1);
}

// Store defaults + migration expose the wave filter config.
const defaults = Store.defaultState();
assert.equal(defaults.config.waveLang, 'any');
assert.deepEqual(defaults.config.waveGenres, []);
assert.deepEqual(defaults.config.waveMoods, []);
assert.deepEqual(defaults.config.waveEras, []);
assert.equal(defaults.config.waveHideExplicit, false);
assert.equal(defaults.config.waveHideRemixes, false);
assert.equal(defaults.config.waveMaxDuration, false);
assert.deepEqual(defaults.config.waveSources, []);

const saved = new Map();
globalThis.localStorage = {
  getItem: (key) => (saved.has(key) ? saved.get(key) : null),
  setItem: (key, value) => saved.set(key, String(value)),
  removeItem: (key) => saved.delete(key),
};
saved.set(
  'vkmu_pwa_v1',
  JSON.stringify({
    config: {
      waveMode: 'fresh',
      waveLang: 'ru',
      waveGenres: ['rock', 'indie'],
      waveMoods: ['energetic'],
      waveEras: ['fresh'],
      waveHideExplicit: true,
      waveSources: ['vk'],
    },
  })
);
const loaded = Store.loadState();
assert.equal(loaded.config.waveMode, 'fresh');
assert.equal(loaded.config.waveLang, 'ru');
assert.deepEqual(loaded.config.waveGenres, ['rock', 'indie']);
assert.deepEqual(loaded.config.waveMoods, ['energetic']);
assert.deepEqual(loaded.config.waveEras, ['fresh']);
assert.equal(loaded.config.waveHideExplicit, true);
assert.equal(loaded.config.waveHideRemixes, false);
assert.deepEqual(loaded.config.waveSources, ['vk']);

saved.set('vkmu_pwa_v1', JSON.stringify({ config: { waveSources: 'vk', waveGenres: 'rock', waveMoods: [1], waveEras: null } }));
const repaired = Store.loadState();
assert.deepEqual(repaired.config.waveSources, [], 'invalid sources value is repaired to []');
assert.deepEqual(repaired.config.waveGenres, [], 'invalid genres value is repaired to []');
assert.deepEqual(repaired.config.waveMoods, []);
assert.deepEqual(repaired.config.waveEras, []);
assert.equal(repaired.config.waveLang, 'any');

console.log('wave-filters.test.mjs: PASS');
