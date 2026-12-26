// Custom user playlists: create, rename, add/remove tracks and cloud snapshot.
import assert from 'node:assert/strict';
import {
  defaultState,
  createPlaylist,
  renamePlaylist,
  addTrackToPlaylist,
  removeTrackFromPlaylist,
  deletePlaylist,
  getTrackById,
  addCatalogTrack,
  upsertPlaylist,
  buildSyncData,
  applySyncData,
} from '../js/store.js';
import { sanitizeLibrary, mergeLibrary } from '../worker/accounts.js';

// Create trims/limits the title, rejects empty, and generates unique ids.
{
  const state = defaultState();
  assert.equal(createPlaylist(state, '   '), null);
  assert.equal(createPlaylist(state, ''), null);
  const a = createPlaylist(state, '  Дорога  ');
  const b = createPlaylist(state, 'Ночь');
  assert.ok(a && b);
  assert.equal(a.title, 'Дорога');
  assert.equal(a.source, 'custom');
  assert.deepEqual(a.trackIds, []);
  assert.notEqual(a.id, b.id);
  assert.equal(state.playlists[0].id, b.id);
  const long = createPlaylist(state, 'x'.repeat(200));
  assert.equal(long.title.length, 100);
}

// Rename only works on custom playlists and non-empty names.
{
  const state = defaultState();
  const custom = createPlaylist(state, 'Old');
  upsertPlaylist(state, { id: 'vk:1', title: 'VK Mix', source: 'vk', trackIds: [] });
  assert.equal(renamePlaylist(state, custom.id, ' New name '), true);
  assert.equal(custom.title, 'New name');
  assert.equal(renamePlaylist(state, custom.id, '   '), false);
  assert.equal(renamePlaylist(state, 'vk:1', 'Nope'), false);
  assert.equal(renamePlaylist(state, 'missing', 'Nope'), false);
}

// Adding an online track writes it into catalog and de-duplicates.
{
  const state = defaultState();
  const pl = createPlaylist(state, 'Mix');
  const track = {
    id: 'online:youtube:abc123',
    source: 'youtube',
    sourceKey: 'abc123',
    title: 'Online Track',
    artist: 'Somebody',
    cover: 'https://img.example/x.jpg',
  };
  assert.equal(addTrackToPlaylist(state, pl.id, track), true);
  assert.deepEqual(pl.trackIds, [track.id]);
  assert.ok(getTrackById(state, track.id), 'online track persisted in catalog');
  assert.equal(getTrackById(state, track.id).title, 'Online Track');
  assert.equal(addTrackToPlaylist(state, pl.id, track), false, 'duplicate ignored');
  assert.equal(addTrackToPlaylist(state, '_fav', track), false);
  assert.equal(addTrackToPlaylist(state, 'missing', track), false);
  assert.equal(addTrackToPlaylist(state, pl.id, null), false);
}

// Removing from a playlist prunes an unreferenced catalog copy but keeps one
// referenced by another playlist or by favorites.
{
  const state = defaultState();
  const plA = createPlaylist(state, 'A');
  const plB = createPlaylist(state, 'B');
  addCatalogTrack(state, { id: 't1', title: 'One', artist: 'X' });
  addCatalogTrack(state, { id: 't2', title: 'Two', artist: 'Y' });
  addCatalogTrack(state, { id: 't3', title: 'Three', artist: 'Z' });
  addTrackToPlaylist(state, plA.id, state.catalog.t1);
  addTrackToPlaylist(state, plA.id, state.catalog.t2);
  addTrackToPlaylist(state, plA.id, state.catalog.t3);
  addTrackToPlaylist(state, plB.id, state.catalog.t2);
  state.favorites.push('t3');

  const r1 = removeTrackFromPlaylist(state, plA.id, 't1');
  assert.equal(r1.removed, true);
  assert.deepEqual(r1.removedTrackIds, ['t1']);
  assert.equal(state.catalog.t1, undefined);

  const r2 = removeTrackFromPlaylist(state, plA.id, 't2');
  assert.equal(r2.removed, true);
  assert.deepEqual(r2.removedTrackIds, []);
  assert.ok(state.catalog.t2, 'still referenced by playlist B');

  const r3 = removeTrackFromPlaylist(state, plA.id, 't3');
  assert.equal(r3.removed, true);
  assert.deepEqual(r3.removedTrackIds, []);
  assert.ok(state.catalog.t3, 'still favorited');

  assert.equal(removeTrackFromPlaylist(state, plA.id, 'nope').removed, false);
  assert.equal(removeTrackFromPlaylist(state, '_fav', 't3').removed, false);
}

// Deleting a custom playlist prunes only its orphaned tracks.
{
  const state = defaultState();
  const plA = createPlaylist(state, 'A');
  const plB = createPlaylist(state, 'B');
  addCatalogTrack(state, { id: 'x1', title: 'X1', artist: 'A' });
  addCatalogTrack(state, { id: 'x2', title: 'X2', artist: 'B' });
  addCatalogTrack(state, { id: 'x3', title: 'X3', artist: 'C' });
  addTrackToPlaylist(state, plA.id, state.catalog.x1);
  addTrackToPlaylist(state, plA.id, state.catalog.x2);
  addTrackToPlaylist(state, plB.id, state.catalog.x2);
  state.favorites.push('x3');
  addTrackToPlaylist(state, plA.id, state.catalog.x3);

  const res = deletePlaylist(state, plA.id);
  assert.equal(res.removed, true);
  assert.deepEqual(res.removedTrackIds, ['x1']);
  assert.equal(state.catalog.x1, undefined);
  assert.ok(state.catalog.x2);
  assert.ok(state.catalog.x3);
  assert.equal(state.playlists.length, 1);
  assert.equal(state.playlists[0].id, plB.id);
}

// Custom playlists round-trip through cloud sync snapshot, sanitize and merge.
{
  const state = defaultState();
  const pl = createPlaylist(state, 'Мой плейлист');
  const track = { id: 'online:soundcloud:777', source: 'soundcloud', sourceKey: '777', title: 'SC', artist: 'A' };
  addTrackToPlaylist(state, pl.id, track);
  const snap = buildSyncData(state);
  const sanitized = sanitizeLibrary(snap);
  assert.equal(sanitized.playlists.length, 1);
  assert.equal(sanitized.playlists[0].id, pl.id);
  assert.equal(sanitized.playlists[0].source, 'custom');
  assert.deepEqual(sanitized.playlists[0].trackIds, [track.id]);
  assert.ok(sanitized.catalog[track.id]);

  const target = defaultState();
  applySyncData(target, sanitized);
  assert.equal(target.playlists[0].title, 'Мой плейлист');
  assert.equal(getTrackById(target, track.id).sourceKey, '777');
  assert.equal(target.playlists[0].trackIds.length, 1);
}

// Merge keeps the client playlist's title/source and unions track ids.
{
  const server = {
    playlists: [{ id: 'custom:1', title: 'Server', source: 'custom', sourceId: '', cover: '', trackIds: ['a'] }],
    catalog: { a: { id: 'a', title: 'A' } },
  };
  const client = {
    playlists: [{ id: 'custom:1', title: 'Client', source: 'custom', sourceId: '', cover: '', trackIds: ['b'] }],
    catalog: { b: { id: 'b', title: 'B' } },
  };
  const merged = mergeLibrary(server, client);
  const pl = merged.playlists.find((p) => p.id === 'custom:1');
  assert.equal(pl.title, 'Client');
  assert.equal(pl.source, 'custom');
  assert.deepEqual(pl.trackIds.sort(), ['a', 'b']);
}

console.log('custom-playlists.test.mjs: PASS');
