import assert from 'node:assert/strict';
import { normalizeScCollection, SC_PREVIEW_MAX_SEC } from '../js/api.js';
import { pickBest } from '../js/score.js';
import { __test__ as worker } from '../worker/core.js';

// Old proxies emit no preview flag for 30 s SoundCloud SNIP clips; the client
// marks anything <= SC_PREVIEW_MAX_SEC as preview itself.
assert.equal(SC_PREVIEW_MAX_SEC, 35);
const items = normalizeScCollection([
  { providerId: '1', durationSec: 30, title: 'Short', artist: 'A' },
  { providerId: '2', durationSec: 201, title: 'Full', artist: 'A', preview: false },
  { providerId: '3', durationSec: 35, title: 'Edge', artist: 'A' },
  { providerId: '4', durationSec: 36, title: 'Over', artist: 'A' },
]);
assert.equal(items[0].preview, true);
assert.equal(items[1].preview, false);
assert.equal(items[2].preview, true);
assert.equal(items[3].preview, false);
assert.deepEqual(normalizeScCollection(null), []);

// Resolver scoring rejects a 30-second candidate even without the preview flag
// (unknown catalog duration is the dangerous case: durationFits cannot help).
const rejected = pickBest(
  { title: 'Song', artist: 'Artist', durationMs: 0 },
  [{ providerId: 'x', title: 'Song', artist: 'Artist', durationSec: 30 }],
  0.7
);
assert.equal(rejected.best, null);
assert.equal(rejected.rejected.preview, 1);

const accepted = pickBest(
  { title: 'Song', artist: 'Artist', durationMs: 200000 },
  [{ providerId: 'y', title: 'Song', artist: 'Artist', durationSec: 200 }],
  0.7
);
assert.ok(accepted.best);
assert.equal(accepted.rejected.preview, 0);

// Worker refuses to resolve a stream for SNIP-only / mismatched-duration tracks.
assert.equal(
  worker.scTrackIsPreview({
    duration: 30000,
    full_duration: 30000,
    policy: 'SNIP',
    media: { transcodings: [{ snipped: true }] },
  }),
  true
);
assert.equal(
  worker.scTrackIsPreview({
    duration: 30000,
    full_duration: 210000,
    media: { transcodings: [{ snipped: false }] },
  }),
  true
);
assert.equal(
  worker.scTrackIsPreview({
    duration: 30000,
    full_duration: 30000,
    media: { transcodings: [{ snipped: true }] },
  }),
  true
);
assert.equal(
  worker.scTrackIsPreview({
    duration: 210000,
    full_duration: 210000,
    policy: 'ALLOW',
    media: { transcodings: [{ snipped: false }] },
  }),
  false
);
console.log('preview-guard.test.mjs: PASS');
