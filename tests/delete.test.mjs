import assert from 'node:assert/strict';
import { defaultState, addCatalogTrack, upsertPlaylist, toggleFavorite, deleteTrack, deletePlaylist, pruneUnreferencedTracks, favoriteTracks } from '../js/store.js';

function seed() {
  const s = defaultState();
  addCatalogTrack(s, { id: 'vk:1', title: 'One', artist: 'A' });
  addCatalogTrack(s, { id: 'vk:2', title: 'Two', artist: 'B' });
  addCatalogTrack(s, { id: 'vk:3', title: 'Three', artist: 'C' });
  addCatalogTrack(s, { id: 'vk:4', title: 'Four', artist: 'D' });
  upsertPlaylist(s, { id: 'vk:pl:1', title: 'P1', source: 'vk', trackIds: ['vk:1', 'vk:2', 'vk:3'] });
  upsertPlaylist(s, { id: 'vk:pl:2', title: 'P2', source: 'vk', trackIds: ['vk:2', 'vk:4'] });
  s.favorites = ['vk:3'];
  s.onlineFavorites = [{ id: 'online:youtube:abc', source: 'youtube', sourceKey: 'abc', title: 'YT' }];
  s.sourceMap = { 'vk:1': { provider: 'youtube', providerId: 'abc' } };
  s.sourcePrefs = { 'vk:1': 'youtube' };
  s.waveStats = { 'vk:1': { plays: 3 } };
  return s;
}

// deleteTrack removes catalog entry, playlist references, favorite, cached
// match, source pref and stats in one call.
{
  const s = seed();
  assert.equal(deleteTrack(s, 'vk:1'), true);
  assert.equal(s.catalog['vk:1'], undefined);
  assert.deepEqual(s.playlists[0].trackIds, ['vk:2', 'vk:3']);
  assert.equal(s.sourceMap['vk:1'], undefined);
  assert.equal(s.sourcePrefs['vk:1'], undefined);
  assert.equal(s.waveStats['vk:1'], undefined);
  assert.equal(deleteTrack(s, 'vk:missing'), false);

  // A favorite track deleted from a playlist is also dropped from favorites.
  assert.equal(deleteTrack(s, 'vk:3'), true);
  assert.deepEqual(s.favorites, []);
  assert.deepEqual(s.playlists[0].trackIds, ['vk:2']);
}

// Online favorites are removed by id and no catalog entry is touched.
{
  const s = seed();
  assert.equal(deleteTrack(s, 'online:youtube:abc'), true);
  assert.deepEqual(s.onlineFavorites, []);
  assert.ok(s.catalog['vk:1']);
  assert.equal(deleteTrack(s, 'online:youtube:abc'), false);
}

// deletePlaylist drops the playlist and only the tracks that no other
// playlist or favorite references. Shared tracks stay.
{
  const s = seed();
  const res = deletePlaylist(s, 'vk:pl:1');
  assert.equal(res.removed, true);
  assert.deepEqual(res.removedTrackIds, ['vk:1']);
  assert.equal(s.playlists.length, 1);
  assert.equal(s.playlists[0].id, 'vk:pl:2');
  assert.ok(s.catalog['vk:2']);
  assert.ok(s.catalog['vk:3'], 'favorite track stays');
  assert.equal(s.catalog['vk:1'], undefined, 'orphan removed');
}

// Deleting P2 removes vk:4 (orphan) but keeps vk:2 because P1 still uses it.
{
  const s = seed();
  const res = deletePlaylist(s, 'vk:pl:2');
  assert.deepEqual(res.removedTrackIds, ['vk:4']);
  assert.ok(s.catalog['vk:1']);
  assert.ok(s.catalog['vk:2']);
  assert.ok(s.catalog['vk:3']);
  assert.equal(s.catalog['vk:4'], undefined);
}

// _fav is synthetic and cannot be deleted; unknown id is a no-op.
{
  const s = seed();
  assert.deepEqual(deletePlaylist(s, '_fav'), { removed: false, removedTrackIds: [] });
  assert.deepEqual(deletePlaylist(s, 'missing'), { removed: false, removedTrackIds: [] });
  assert.equal(s.playlists.length, 2);
}

// removeOrphans:false keeps catalog tracks even when unreferenced.
{
  const s = seed();
  const res = deletePlaylist(s, 'vk:pl:2', { removeOrphans: false });
  assert.equal(res.removed, true);
  assert.deepEqual(res.removedTrackIds, []);
  assert.ok(s.catalog['vk:2']);
  assert.ok(s.catalog['vk:4']);
}

// pruneUnreferencedTracks removes everything not in a playlist or favorite.
{
  const s = seed();
  addCatalogTrack(s, { id: 'vk:orphan', title: 'Orphan' });
  assert.deepEqual(pruneUnreferencedTracks(s), ['vk:orphan']);
  assert.equal(s.catalog['vk:orphan'], undefined);
}

// Mixed favorites still list online favorites after catalog cleanup.
{
  const s = seed();
  deletePlaylist(s, 'vk:pl:1');
  deletePlaylist(s, 'vk:pl:2');
  const favs = favoriteTracks(s);
  assert.deepEqual(
    favs.map((t) => t.id),
    ['vk:3', 'online:youtube:abc']
  );
}

console.log('delete.test.mjs: PASS');
