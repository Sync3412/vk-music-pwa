import assert from 'node:assert/strict';
import {
  MIN_WAVE_DURATION_MS,
  isPreviewTrack,
  matchesWaveFilters,
  buildWave,
  pickDiscoverySeeds,
} from '../js/wave.js';
import { pickBest } from '../js/score.js';
import { __test__ } from '../worker/core.js';
import * as Vk from '../js/vk.js';
import { trackBadges, badgeText } from '../js/source.js';

// Preview detection: explicit flag, duration mismatch, short clip. Unknown duration stays usable.
assert.equal(MIN_WAVE_DURATION_MS, 45_000);
assert.equal(isPreviewTrack({ durationMs: 30_000 }), true);
assert.equal(isPreviewTrack({ durationMs: 44_999 }), true);
assert.equal(isPreviewTrack({ durationMs: 45_000 }), false);
assert.equal(isPreviewTrack({ durationMs: 200_000 }), false);
assert.equal(isPreviewTrack({ durationMs: 0 }), false);
assert.equal(isPreviewTrack({ durationMs: 30_000, preview: true }), true);
assert.equal(isPreviewTrack({ metrics: { preview: true }, durationMs: 200_000 }), true);
assert.equal(isPreviewTrack({ durationMs: 30_000, fullDurationMs: 216_921 }), true);
assert.equal(isPreviewTrack({ durationMs: 200_000, fullDurationMs: 200_500 }), false);

// Wave filter drops 30-second SoundCloud SNIP previews and VK snippets by default.
const scSnip = {
  id: 'online:soundcloud:219074813',
  source: 'soundcloud',
  sourceKey: '219074813',
  title: 'In the End',
  artist: 'Linkin Park',
  durationMs: 30_000,
  fullDurationMs: 216_921,
  preview: true,
};
const vkClip = { id: 'vk:1:2', source: 'vk', title: 'Clip', artist: 'Artist', durationMs: 30_000 };
const fullTrack = { id: 'vk:1:3', source: 'vk', title: 'Full', artist: 'Artist', durationMs: 200_000 };
assert.equal(matchesWaveFilters(scSnip, {}), false);
assert.equal(matchesWaveFilters(vkClip, {}), false);
assert.equal(matchesWaveFilters(fullTrack, {}), true);
assert.equal(matchesWaveFilters({ ...fullTrack, preview: true }, {}), false);

// Even a favorited, recommended preview never enters the wave or seeds discovery.
const data = {
  tracks: {
    snip: { ...scSnip, id: 'snip' },
    clip: { ...vkClip, id: 'clip' },
    full: { ...fullTrack, id: 'full' },
  },
  favorites: ['snip', 'clip', 'full'],
  playlists: [{ id: 'p', trackIds: ['snip', 'clip', 'full'] }],
  waveStats: { clip: { plays: 4, completions: 3 } },
  wavePool: {
    snip: { source: 'vk', addedAt: 1 },
    clip: { source: 'vk', addedAt: 2 },
  },
};
const wave = buildWave(data, { count: 5, random: () => 0.42, discoveryShare: 0.85 });
assert.deepEqual(wave, ['full']);
const seeds = pickDiscoverySeeds(data, { count: 5, random: () => 0.01 });
assert.deepEqual(seeds.map((t) => t.id), ['full']);

// SoundCloud preview candidate is rejected even when the catalog duration is unknown.
{
  const track = { title: 'In the End', artist: 'Linkin Park', durationMs: 0 };
  const preview = {
    providerId: 'snip1',
    title: 'In the End',
    artist: 'Linkin Park',
    durationSec: 30,
    preview: true,
  };
  const rejected = pickBest(track, [preview], 0.72);
  assert.equal(rejected.best, null);
  assert.equal(rejected.rejected.preview, 1);
  const matched = pickBest(track, [{ ...preview, providerId: 'full1', durationSec: 217, preview: false }], 0.72);
  assert.equal(matched.best && matched.best.providerId, 'full1');
}

// Worker normalization flags SoundCloud SNIP rows and keeps the full length for the UI.
{
  const { normalizeScCollection, scSnippetInfo, pickTranscoding } = __test__;
  const snipRaw = {
    id: 219074813,
    title: 'In the End',
    duration: 30_000,
    full_duration: 216_921,
    policy: 'SNIP',
    streamable: true,
    user: { username: 'Linkin Park' },
    media: {
      transcodings: [
        {
          snipped: true,
          url: 'https://api-v2.soundcloud.com/media/snip',
          quality: 'sq',
          format: { protocol: 'progressive', mime_type: 'audio/mpeg' },
        },
      ],
    },
  };
  const fullRaw = {
    id: 42,
    title: 'Full',
    duration: 200_000,
    full_duration: 200_000,
    policy: 'ALLOW',
    streamable: true,
    user: { username: 'Artist' },
    media: {
      transcodings: [
        {
          url: 'https://api-v2.soundcloud.com/media/full',
          quality: 'sq',
          format: { protocol: 'progressive', mime_type: 'audio/mpeg' },
        },
      ],
    },
  };
  const col = normalizeScCollection([snipRaw, fullRaw], 10);
  assert.equal(col.length, 2);
  assert.equal(col[0].providerId, '219074813');
  assert.equal(col[0].durationSec, 30);
  assert.equal(col[0].preview, true);
  assert.equal(col[0].fullDurationSec, 217);
  assert.equal(col[1].preview, false);
  assert.equal(col[1].fullDurationSec, undefined);
  assert.equal(scSnippetInfo({ full_duration: 200_000 }, 30_000).preview, true);
  assert.equal(scSnippetInfo({ full_duration: 200_000 }, 200_000).preview, false);

  // A full transcoding wins over a snipped one even with a lower base rank.
  const mixed = {
    media: {
      transcodings: [
        {
          url: 'https://api-v2.soundcloud.com/media/snip',
          snipped: true,
          quality: 'sq',
          format: { protocol: 'progressive', mime_type: 'audio/mpeg' },
        },
        {
          url: 'https://api-v2.soundcloud.com/media/full',
          quality: 'sq',
          format: { protocol: 'hls', mime_type: 'audio/mp4' },
        },
      ],
    },
  };
  const chosen = pickTranscoding(mixed);
  assert.equal(chosen && chosen.url, 'https://api-v2.soundcloud.com/media/full');
  assert.equal(pickTranscoding(snipRaw) && pickTranscoding(snipRaw).url, 'https://api-v2.soundcloud.com/media/snip');
}

// VK 30-second rows parse to a 30 s duration and are treated as previews.
{
  const parsed = Vk.parseAudio({ id: 9, owner_id: 1, title: 'Preview', artist: 'X', duration: 30 });
  assert.equal(parsed.durationMs, 30_000);
  assert.equal(isPreviewTrack(parsed), true);
}

// Search rows with preview flag carry a visible badge.
{
  const badges = trackBadges({ ...scSnip, id: 'online:soundcloud:219074813' }).map(badgeText);
  assert.deepEqual(badges, ['SoundCloud', 'превью']);
  assert.deepEqual(trackBadges(fullTrack).map(badgeText), ['VK']);
}

console.log('wave-preview.test.mjs: PASS');
