import assert from 'node:assert/strict';
import {
  buildWave,
  pickDiscoverySeeds,
  trackLanguage,
  normalizeWaveFilters,
  matchesWaveFilters,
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

// Filter normalization keeps only known languages/sources and sane durations.
assert.deepEqual(normalizeWaveFilters(null), {
  language: 'any',
  hideExplicit: false,
  hideRemixes: false,
  maxDurationMin: 0,
  sources: [],
});
const normalized = normalizeWaveFilters({
  language: 'RU',
  hideExplicit: 1,
  hideRemixes: true,
  maxDurationMin: 10,
  sources: ['vk', 'vk', 'bogus', 'yandex'],
});
assert.deepEqual(normalized, {
  language: 'ru',
  hideExplicit: true,
  hideRemixes: true,
  maxDurationMin: 10,
  sources: ['vk', 'yandex'],
});
assert.equal(normalizeWaveFilters({ language: 'xx', maxDurationMin: -5 }).language, 'any');
assert.equal(normalizeWaveFilters({ language: 'xx', maxDurationMin: -5 }).maxDurationMin, 0);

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
const rng = () => 0.42;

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

// Store defaults + migration expose the wave filter config.
const defaults = Store.defaultState();
assert.equal(defaults.config.waveLang, 'any');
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
  JSON.stringify({ config: { waveMode: 'fresh', waveLang: 'ru', waveHideExplicit: true, waveSources: ['vk'] } })
);
const loaded = Store.loadState();
assert.equal(loaded.config.waveMode, 'fresh');
assert.equal(loaded.config.waveLang, 'ru');
assert.equal(loaded.config.waveHideExplicit, true);
assert.equal(loaded.config.waveHideRemixes, false);
assert.deepEqual(loaded.config.waveSources, ['vk']);

saved.set('vkmu_pwa_v1', JSON.stringify({ config: { waveSources: 'vk' } }));
const repaired = Store.loadState();
assert.deepEqual(repaired.config.waveSources, [], 'invalid sources value is repaired to []');
assert.equal(repaired.config.waveLang, 'any');

console.log('wave-filters.test.mjs: PASS');
