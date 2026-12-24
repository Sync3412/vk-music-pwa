import assert from 'node:assert/strict';
import { pickBest, isBadVersion, durationFits, titleScore, artistScore } from '../js/score.js';

// Exact match wins
{
  const track = { title: 'Актриса', artist: 'Платина', durationMs: 148000 };
  const cands = [
    { providerId: '1', title: 'Актриса (remix)', artist: 'Платина', durationSec: 148 },
    { providerId: '2', title: 'Актриса', artist: 'Платина', durationSec: 149 },
    { providerId: '3', title: 'Другой трек', artist: 'Кто-то', durationSec: 148 },
  ];
  const { best, score } = pickBest(track, cands, 0.72);
  assert.equal(best && best.providerId, '2');
  assert.ok(score >= 0.72);
}

// 15-second snippet rejected by duration
{
  const track = { title: 'Kizaru Делаю всё что хочу', artist: 'Kizaru', durationMs: 200000 };
  const cands = [{ providerId: '1', title: 'Kizaru - Делаю всё что хочу', artist: 'Kizaru', durationSec: 15 }];
  const { best } = pickBest(track, cands, 0.72);
  assert.equal(best, null);
}

// 30-minute compilation rejected
{
  const track = { title: 'Bohemian Rhapsody', artist: 'Queen', durationMs: 355000 };
  const cands = [{ providerId: '1', title: 'Queen - Bohemian Rhapsody', artist: 'Queen', durationSec: 1800 }];
  const { best } = pickBest(track, cands, 0.72);
  assert.equal(best, null);
}

// Wanted remix is allowed to match a remix
assert.equal(isBadVersion('Song (Remix)', 'Song remix'), false);
assert.equal(isBadVersion('Song', 'Song remix'), true);

// Duration tolerance ±10s
assert.equal(durationFits(200000, 209), true);
assert.equal(durationFits(200000, 211), false);

// Title is the anchor
assert.ok(titleScore('Устрой дестрой', 'Устрой дестрой') > 0.9);
assert.ok(artistScore('Noize MC', 'Noize MC') > 0.9);

// Cross-provider match: artist is only in the uploader's title, not in the
// uploader field; the artistInTitle option recovers the match.
{
  const track = { title: 'Song A B', artist: 'X Y', durationMs: 200000 };
  const cand = { providerId: 'c1', title: 'X Y Song A', artist: 'uploader', durationSec: 200 };
  assert.equal(pickBest(track, [cand], 0.72).best, null);
  const cross = pickBest(track, [cand], 0.72, { artistInTitle: true });
  assert.equal(cross.best && cross.best.providerId, 'c1');
  assert.ok(cross.score >= 0.72);
}

// feat / ft normalize to the same token
assert.equal(titleScore('Song ft. Guest', 'Song feat Guest'), 1);

console.log('score.test.mjs: PASS');
