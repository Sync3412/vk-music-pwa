import assert from 'node:assert/strict';
import * as Store from '../js/store.js';

// Minimal localStorage stub so loadState/saveState work outside the browser.
const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: (k) => mem.delete(k),
};

// Catalog favorite stays catalog; online search result goes to onlineFavorites
{
  const state = Store.defaultState();
  const catalogTrack = { id: 'vk:1', source: 'vk', title: 'Актриса', artist: 'Платина', album: '', durationMs: 148000 };
  const ytTrack = {
    id: 'online:youtube:dQw4w9WgXcw',
    source: 'youtube',
    sourceKey: 'dQw4w9WgXcw',
    title: 'Track YT',
    artist: 'Artist',
    durationMs: 180000,
  };
  const scTrack = {
    id: 'online:soundcloud:777',
    source: 'soundcloud',
    sourceKey: '777',
    title: 'Track SC',
    artist: 'Artist',
    durationMs: 150000,
  };
  assert.equal(Store.toggleFavorite(state, catalogTrack), true);
  assert.equal(Store.toggleFavorite(state, ytTrack), true);
  assert.equal(Store.toggleFavorite(state, scTrack), true);
  assert.deepEqual(state.favorites, ['vk:1']);
  assert.ok(state.catalog['vk:1']);
  assert.equal(state.catalog['online:youtube:dQw4w9WgXcw'], undefined);
  assert.equal(state.catalog['online:soundcloud:777'], undefined);
  assert.deepEqual(
    state.onlineFavorites.map((t) => t.id),
    ['online:soundcloud:777', 'online:youtube:dQw4w9WgXcw']
  );
  assert.equal(Store.isFavorite(state, 'vk:1'), true);
  assert.equal(Store.isFavorite(state, 'online:youtube:dQw4w9WgXcw'), true);
  assert.deepEqual(
    Store.favoriteTracks(state).map((t) => t.id),
    ['vk:1', 'online:soundcloud:777', 'online:youtube:dQw4w9WgXcw']
  );
  assert.equal(Store.getTrackById(state, 'online:youtube:dQw4w9WgXcw').title, 'Track YT');
  // Toggle online off removes it from onlineFavorites only
  assert.equal(Store.toggleFavorite(state, ytTrack), false);
  assert.equal(Store.isFavorite(state, 'online:youtube:dQw4w9WgXcw'), false);
  assert.equal(Store.isFavorite(state, 'online:soundcloud:777'), true);
}

// Legacy storage with online tracks in catalog favorites migrates to onlineFavorites
{
  const legacy = {
    v: 1,
    catalog: {
      'sc:555': { id: 'sc:555', source: 'soundcloud', sourceKey: '555', title: 'Old SC', artist: 'A' },
      'vk:2': { id: 'vk:2', source: 'vk', title: 'VK track', artist: 'B' },
    },
    favorites: ['sc:555', 'vk:2'],
    playlists: [],
    sourceMap: {},
    sourcePrefs: {},
    waveStats: {},
    config: {},
  };
  mem.set('vkmu_pwa_v1', JSON.stringify(legacy));
  const state = Store.loadState();
  assert.equal(state.catalog['sc:555'], undefined);
  assert.ok(state.catalog['vk:2']);
  assert.deepEqual(state.favorites, ['vk:2']);
  assert.equal(state.onlineFavorites.length, 1);
  assert.equal(state.onlineFavorites[0].id, 'online:soundcloud:555');
  assert.equal(state.onlineFavorites[0].sourceKey, '555');
  assert.deepEqual(
    Store.favoriteTracks(state).map((t) => t.id),
    ['vk:2', 'online:soundcloud:555']
  );
  // Non-favorite legacy online catalog entries are dropped, not duplicated
  mem.set(
    'vkmu_pwa_v1',
    JSON.stringify({
      ...legacy,
      favorites: ['vk:2'],
      catalog: { 'sc:999': { id: 'sc:999', source: 'soundcloud', sourceKey: '999', title: 'Unused' } },
    })
  );
  const state2 = Store.loadState();
  assert.equal(state2.onlineFavorites.length, 0);
  assert.equal(state2.catalog['sc:999'], undefined);
}

// Source preference clears cached sourceMap entry and only accepts known providers
{
  const state = Store.defaultState();
  state.sourceMap['vk:9'] = { provider: 'soundcloud', providerId: '1', score: 0.9 };
  Store.setSourcePref(state, 'vk:9', 'youtube');
  assert.equal(Store.getSourcePref(state, 'vk:9'), 'youtube');
  assert.equal(state.sourceMap['vk:9'], undefined);
  Store.setSourcePref(state, 'vk:9', '');
  assert.equal(Store.getSourcePref(state, 'vk:9'), '');
}

console.log('online-fav.test.mjs: PASS');
