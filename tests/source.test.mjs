import assert from 'node:assert/strict';
import { providerLabel, providerKind, trackBadges, badgeText } from '../js/source.js';

assert.equal(providerLabel('soundcloud'), 'SoundCloud');
assert.equal(providerLabel('youtube'), 'YouTube');
assert.equal(providerLabel('vk'), 'VK');
assert.equal(providerLabel('yandex'), 'Яндекс');
assert.equal(providerLabel(''), '');
assert.equal(providerKind('soundcloud'), 'sc');
assert.equal(providerKind('youtube'), 'yt');
assert.equal(providerKind('vk'), 'vk');
assert.equal(providerKind('yandex'), 'ym');

// Online YouTube track always shows its provider badge.
{
  const yt = { id: 'online:youtube:kJQP7kiw5Fk', source: 'youtube', sourceKey: 'kJQP7kiw5Fk' };
  const b = trackBadges(yt);
  assert.deepEqual(b.map((x) => badgeText(x)), ['YouTube']);
  assert.equal(b[0].kind, 'yt');
}

// Online SoundCloud track shows SoundCloud.
{
  const sc = { id: 'online:soundcloud:777', source: 'soundcloud', sourceKey: '777' };
  assert.deepEqual(trackBadges(sc).map((x) => badgeText(x)), ['SoundCloud']);
}

// Catalog track resolved from sourceMap shows arrow badge.
{
  const t = { id: 'vk:1', source: 'vk' };
  const b = trackBadges(t, { sourceMap: { 'vk:1': { provider: 'soundcloud' } } });
  assert.deepEqual(b.map((x) => badgeText(x)), ['→ SoundCloud']);
  assert.equal(b[0].provider, 'soundcloud');
}

// Live stream provider wins over a stale sourceMap entry.
{
  const t = { id: 'vk:1', source: 'vk' };
  const b = trackBadges(t, {
    sourceMap: { 'vk:1': { provider: 'soundcloud' } },
    liveProvider: 'youtube',
  });
  assert.deepEqual(b.map((x) => badgeText(x)), ['→ YouTube']);
}

// Source preference adds a second badge; nowPlaying swaps arrows for labels.
{
  const t = { id: 'vk:2', source: 'vk' };
  const b = trackBadges(t, {
    sourceMap: { 'vk:2': { provider: 'soundcloud' } },
    sourcePrefs: { 'vk:2': 'youtube' },
    nowPlaying: true,
    score: 0.87,
    matchTitle: 'Some title',
  });
  assert.deepEqual(b.map((x) => badgeText(x)), [
    'звук: SoundCloud',
    'совпадение 87% · SoundCloud',
    'выбор: YouTube',
  ]);
}

// Unresolved catalog track still gets an origin badge so no row is unmarked.
{
  const vk = { id: 'vk:3', source: 'vk' };
  assert.deepEqual(trackBadges(vk).map((x) => badgeText(x)), ['VK']);
  const ym = { id: 'ym:3', source: 'yandex' };
  assert.deepEqual(trackBadges(ym).map((x) => badgeText(x)), ['Яндекс']);
}

// Unresolved track with preference shows preference instead of origin.
{
  const t = { id: 'vk:4', source: 'vk' };
  const b = trackBadges(t, { sourcePrefs: { 'vk:4': 'youtube' } });
  assert.deepEqual(b.map((x) => badgeText(x)), ['выбор: YouTube']);
}

// Online now-playing still shows a single provider badge (no duplicate match badge).
{
  const yt = { id: 'online:youtube:abc', source: 'youtube', sourceKey: 'abc' };
  const b = trackBadges(yt, { nowPlaying: true, score: 1, matchTitle: 'abc' });
  assert.deepEqual(b.map((x) => badgeText(x)), ['YouTube']);
}

// Unknown/empty track never throws.
{
  assert.deepEqual(trackBadges(null), []);
  assert.deepEqual(trackBadges({ id: 'x', source: '' }), []);
}

console.log('source.test.mjs: PASS');
