import assert from 'node:assert/strict';
import * as Store from '../js/store.js';
import * as Vk from '../js/vk.js';
import * as Yandex from '../js/yandex.js';

// Default state includes the wave fields used by the app.
const s = Store.defaultState();
assert.deepEqual(s.wavePool, {});
assert.deepEqual(s.waveDisliked, []);
assert.equal(s.config.waveMode, 'balanced');

// addWavePoolTracks stores metadata, merges existing tracks and marks the pool.
const added = Store.addWavePoolTracks(
  s,
  [
    { id: 'vk:1:2', source: 'vk', title: 'A', artist: 'Artist', metrics: { recommended: 'vk', date: 100 } },
    { id: 'ym:9', source: 'yandex', title: 'B', artist: 'Artist', metrics: { recommended: 'yandex-wave' } },
  ],
  'wave'
);
assert.deepEqual(added, { added: 2, existing: 0 });
assert.equal(s.catalog['vk:1:2'].metrics.recommended, 'vk');
assert.equal(s.wavePool['vk:1:2'].source, 'vk');
assert.equal(s.wavePool['ym:9'].source, 'yandex-wave');
assert.deepEqual(Store.addWavePoolTracks(s, [{ id: 'vk:1:2', title: 'A2', metrics: { chartPosition: 3 } }]), {
  added: 0,
  existing: 1,
});
assert.equal(s.catalog['vk:1:2'].title, 'A2');
assert.equal(s.catalog['vk:1:2'].metrics.recommended, 'vk', 'existing metrics are preserved on merge');
assert.equal(s.catalog['vk:1:2'].metrics.chartPosition, 3);

// Dislikes are tracked and cleaned by deleteTrack together with the wavePool mark.
Store.bumpStats(s, 'vk:1:2', 'dislikes');
assert.equal(s.waveStats['vk:1:2'].dislikes, 1);
s.waveDisliked.push('vk:1:2');
Store.deleteTrack(s, 'vk:1:2');
assert.equal(s.catalog['vk:1:2'], undefined);
assert.equal(s.wavePool['vk:1:2'], undefined);
assert.equal(s.waveStats['vk:1:2'], undefined);
assert.ok(!s.waveDisliked.includes('vk:1:2'));

// Pool is bounded; oldest unreferenced entries are pruned, favorites stay in catalog.
const big = Store.defaultState();
const tracks = [];
for (let i = 0; i < 605; i++) {
  tracks.push({ id: `ym:${i}`, source: 'yandex', title: `T${i}`, artist: 'A' });
}
tracks[0].id = 'ym:fav';
big.favorites.push('ym:fav');
Store.addWavePoolTracks(big, tracks, 'wave');
assert.equal(Object.keys(big.wavePool).length, 600, 'pool is capped at 600 entries');
assert.equal(big.wavePool['ym:fav'], undefined, 'oldest pool mark is pruned');
assert.ok(big.catalog['ym:fav'], 'favorite catalog track survives pruning');
assert.equal(big.catalog['ym:1'], undefined, 'oldest unreferenced track is removed');
assert.ok(big.catalog['ym:604'], 'newest track stays');

// VK audio.getRecommendations parsing + legacy fallback.
const vkItem = { id: 7, owner_id: 42, title: 'Track', artist: 'Band', duration: 200, url: 'https://x' };
const vkCalls = [];
const vkApi = {
  async vkCall(token, method, params) {
    vkCalls.push({ token, method, params });
    if (params.offset === 100) throw new Error('primary failed');
    return { count: 1, items: [vkItem] };
  },
  async vkLegacyCall(method, token, params) {
    vkCalls.push({ legacy: true, method, params });
    return { items: [{ ...vkItem, id: 8 }] };
  },
};
const recs = await Vk.fetchRecommendations(vkApi, 'web-cookies', '42', { count: 10, offset: 0 });
assert.equal(recs.length, 1);
assert.equal(recs[0].id, 'vk:42:7');
assert.equal(recs[0].metrics.recommended, 'vk');
assert.equal(vkCalls[0].method, 'audio.getRecommendations');
assert.equal(vkCalls[0].params.user_id, '42');
const recsFallback = await Vk.fetchRecommendations(vkApi, 'web-cookies', null, { count: 5, offset: 100 });
assert.equal(recsFallback.length, 1);
assert.equal(recsFallback[0].id, 'vk:42:8');
assert.ok(vkCalls.some((c) => c.legacy && c.method === 'audio.getRecommendations'));

// Yandex rotor wave parsing + station fallback.
const ymCalls = [];
const ymApi = {
  async ymApi(token, path, opts) {
    ymCalls.push({ path, opts });
    if (path === '/rotor/session/new') {
      return {
        sequence: [
          {
            type: 'track',
            track: {
              id: '123',
              title: 'Wave Track',
              artists: [{ name: 'Ya Band' }],
              duration_ms: 180000,
              albums: [{ title: 'Album', cover_uri: 'avatars.mds.yandex.net/x/%%' }],
            },
          },
          { type: 'track', track: { id: '456', album_id: 9 } },
        ],
      };
    }
    if (path === '/tracks') return [];
    return {};
  },
};
const ymTracks = await Yandex.fetchWaveTracks(ymApi, 'ym-token', { limit: 10 });
assert.equal(ymTracks.length, 1);
assert.equal(ymTracks[0].id, 'ym:123');
assert.equal(ymTracks[0].artist, 'Ya Band');
assert.equal(ymTracks[0].metrics.recommended, 'yandex-wave');
assert.equal(ymCalls[0].path, '/rotor/session/new');
assert.equal(ymCalls[0].opts.method, 'POST');
assert.equal(ymCalls[0].opts.body.seeds[0], 'user:onyourwave');

console.log('wave-pool.test.mjs: PASS');
