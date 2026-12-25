import assert from 'node:assert/strict';
import {
  defaultState,
  loadState,
  addCatalogTrack,
  toggleFavorite,
  pushHistory,
  historyTracks,
  deleteTrack,
} from '../js/store.js';

// Defaults carry repeat/shuffle and an empty history list.
{
  const s = defaultState();
  assert.deepEqual(s.history, []);
  assert.equal(s.config.repeat, 'off');
  assert.equal(s.config.shuffle, false);
}

// pushHistory puts the newest first, dedupes by id and caps the list at 80.
{
  const s = defaultState();
  pushHistory(s, { id: 'vk:1', source: 'vk', title: 'One', artist: 'A', cover: 'c1' }, 1000);
  pushHistory(s, { id: 'vk:2', source: 'vk', title: 'Two', artist: 'B' }, 2000);
  pushHistory(s, { id: 'vk:1', source: 'vk', title: 'One (remaster)', artist: 'A', cover: 'c1b' }, 3000);
  assert.deepEqual(s.history.map((e) => e.id), ['vk:1', 'vk:2']);
  assert.equal(s.history[0].playedAt, 3000);
  assert.equal(s.history[0].track.title, 'One (remaster)');
  assert.deepEqual(Object.keys(s.history[0].track).sort(), ['artist', 'cover', 'id', 'source', 'title']);

  for (let i = 0; i < 85; i++) pushHistory(s, { id: `bulk:${i}`, title: `T${i}` }, 4000 + i);
  assert.equal(s.history.length, 80);
  assert.equal(s.history[0].id, 'bulk:84');
  assert.ok(!s.history.some((e) => e.id === 'bulk:0'));

  // Invalid input is ignored.
  const before = JSON.stringify(s.history);
  pushHistory(s, null, 1);
  pushHistory(s, { title: 'no id' }, 1);
  assert.equal(JSON.stringify(s.history), before);
}

// historyTracks prefers the live catalog record and keeps online snapshots
// playable even when they are not in onlineFavorites.
{
  const s = defaultState();
  addCatalogTrack(s, { id: 'vk:1', title: 'Old title', artist: 'A', source: 'vk' });
  pushHistory(s, { id: 'vk:1', title: 'Old title', artist: 'A' }, 1000);
  pushHistory(
    s,
    { id: 'online:soundcloud:42', source: 'soundcloud', sourceKey: '42', title: 'SC track', artist: 'SC artist', durationMs: 185000 },
    2000
  );
  addCatalogTrack(s, { id: 'vk:1', title: 'New title', artist: 'A', source: 'vk' });
  const list = historyTracks(s);
  assert.deepEqual(list.map((t) => t.id), ['online:soundcloud:42', 'vk:1']);
  assert.equal(list[1].title, 'New title', 'live catalog wins over the snapshot');
  assert.equal(list[0].sourceKey, '42');
  assert.equal(list[0].durationMs, 185000);
  assert.equal(historyTracks(s, 1).length, 1);
  assert.equal(historyTracks(s, 1)[0].id, 'online:soundcloud:42');
  assert.deepEqual(historyTracks(defaultState()), []);
}

// Deleting a track removes it from history too (catalog and online branches).
{
  const s = defaultState();
  addCatalogTrack(s, { id: 'vk:1', title: 'One', source: 'vk' });
  addCatalogTrack(s, { id: 'vk:2', title: 'Two', source: 'vk' });
  toggleFavorite(s, { id: 'online:youtube:abc', source: 'youtube', sourceKey: 'abc', title: 'YT' });
  pushHistory(s, s.catalog['vk:1'], 1000);
  pushHistory(s, s.catalog['vk:2'], 2000);
  pushHistory(s, s.onlineFavorites[0], 3000);
  assert.equal(historyTracks(s).length, 3);
  deleteTrack(s, 'vk:1');
  deleteTrack(s, 'online:youtube:abc');
  assert.deepEqual(historyTracks(s).map((t) => t.id), ['vk:2']);
}

// loadState sanitizes persisted repeat/shuffle and drops malformed history.
{
  const stored = {
    config: { repeat: 'weird', shuffle: 1, volume: 0.5 },
    history: [
      { id: 'a', track: { id: 'a', title: 'A' } },
      { id: 'b' },
      null,
      { id: 'c', track: 'nope' },
    ],
  };
  globalThis.localStorage = {
    getItem: () => JSON.stringify(stored),
    setItem: () => {},
  };
  try {
    const s = loadState();
    assert.equal(s.config.repeat, 'off');
    assert.equal(s.config.shuffle, true);
    assert.equal(s.config.volume, 0.5);
    assert.deepEqual(s.history.map((e) => e.id), ['a']);

    stored.config.repeat = 'one';
    stored.config.shuffle = 0;
    assert.equal(loadState().config.repeat, 'one');
    assert.equal(loadState().config.shuffle, false);

    stored.config.repeat = 'all';
    stored.config.shuffle = 'yes';
    assert.equal(loadState().config.repeat, 'all');
    assert.equal(loadState().config.shuffle, true);
  } finally {
    delete globalThis.localStorage;
  }
}

console.log('history.test.mjs: PASS');
