import assert from 'node:assert/strict';
import * as Offline from '../js/offline.js';
import { providerKind, providerLabel, trackBadges } from '../js/source.js';

const meta = Offline.buildOfflineMeta(
  {
    id: 12345,
    title: 'Группа крови',
    artist: 'Кино',
    album: 'Группа крови',
    durationMs: 287000,
    cover: 'https://example.test/cover.jpg',
    source: 'vk',
    sourceKey: '',
    providerId: 'ignored',
    extra: 'drop me',
  },
  {
    filename: 'Кино - Группа крови.mp3',
    mime: 'audio/mpeg',
    size: 5_000_000,
    provider: 'soundcloud',
    quality: 'hq',
    downloadedAt: 1700000000000,
  }
);
assert.equal(meta.id, '12345');
assert.deepEqual(meta.track, {
  id: '12345',
  title: 'Группа крови',
  artist: 'Кино',
  album: 'Группа крови',
  durationMs: 287000,
  cover: 'https://example.test/cover.jpg',
  source: 'vk',
  sourceKey: '',
  permalink: '',
});
assert.equal(meta.filename, 'Кино - Группа крови.mp3');
assert.equal(meta.mime, 'audio/mpeg');
assert.equal(meta.size, 5_000_000);
assert.equal(meta.provider, 'soundcloud');
assert.equal(meta.quality, 'hq');
assert.equal(meta.downloadedAt, 1700000000000);
assert.throws(() => Offline.buildOfflineMeta({ title: 'no id' }), /без id/);

// Online tracks keep source + sourceKey so isOnlineTrack() still recognizes them.
const online = Offline.buildOfflineMeta(
  { id: 'online:youtube:dQw4w9WgXcQ', title: 'Video', artist: 'YT', source: 'youtube', providerId: 'dQw4w9WgXcQ' },
  { downloadedAt: 10 }
);
assert.equal(online.track.source, 'youtube');
assert.equal(online.track.sourceKey, 'dQw4w9WgXcQ');
assert.equal(online.id, 'online:youtube:dQw4w9WgXcQ');

const sorted = Offline.sortDownloadMetas([
  { id: 'a', track: { id: 'a' }, downloadedAt: 100, size: 1000 },
  { id: 'b', track: { id: 'b' }, downloadedAt: 300, size: 2000 },
  { id: 'c', track: { id: 'c' }, downloadedAt: 200, size: 500 },
  null,
  { id: 'no-track' },
]);
assert.deepEqual(
  sorted.map((m) => m.id),
  ['b', 'c', 'a']
);
assert.equal(Offline.downloadsTotalSize(sorted), 3500);
assert.equal(Offline.downloadsTotalSize(null), 0);

// Offline badge replaces provider badges for downloaded tracks, in lists and now playing.
assert.equal(providerLabel('offline'), 'Скачано');
assert.equal(providerKind('offline'), 'off');
assert.deepEqual(trackBadges({ id: 'x', source: 'vk' }, { offline: true }), [
  { provider: 'offline', kind: 'off', prefix: '', label: 'Скачано' },
]);
assert.deepEqual(
  trackBadges({ id: 'online:soundcloud:1', source: 'soundcloud', sourceKey: '1' }, { offline: true }),
  [{ provider: 'offline', kind: 'off', prefix: '', label: 'Скачано' }]
);
assert.equal(trackBadges({ id: 'online:soundcloud:1', source: 'soundcloud', sourceKey: '1' }, { offline: false })[0].kind, 'sc');

if (!Offline.offlineSupported()) {
  await assert.rejects(() => Offline.listDownloads(), /IndexedDB/);
}

console.log('offline.test.mjs: PASS');
