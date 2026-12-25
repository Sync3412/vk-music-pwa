import assert from 'node:assert/strict';
import {
  normalizeRepeat,
  nextRepeatMode,
  repeatModeLabel,
  repeatModeTitle,
  shuffleArray,
  shuffleUpcoming,
  enableShuffle,
  disableShuffle,
  queueRemoveAt,
  queuePlayNext,
  stepQueueIndex,
} from '../js/queue.js';

const t = (id) => ({ id, title: id, artist: 'A' });
const ids = (list) => list.map((x) => (x && x.id) || x);

// Repeat modes: unknown -> off, cycle off -> all -> one -> off.
assert.equal(normalizeRepeat('bogus'), 'off');
assert.equal(normalizeRepeat(undefined), 'off');
assert.equal(normalizeRepeat('all'), 'all');
assert.equal(normalizeRepeat('one'), 'one');
assert.equal(nextRepeatMode('off'), 'all');
assert.equal(nextRepeatMode('all'), 'one');
assert.equal(nextRepeatMode('one'), 'off');
assert.equal(nextRepeatMode('bogus'), 'all');
assert.equal(repeatModeLabel('off'), 'Повтор: выкл');
assert.equal(repeatModeLabel('all'), 'Повтор: очередь');
assert.equal(repeatModeLabel('one'), 'Повтор: трек');
assert.equal(repeatModeTitle('one'), 'Повтор одного трека');

// Deterministic shuffle: random() = 0 always swaps with index 0.
{
  const list = ['a', 'b', 'c', 'd'];
  assert.deepEqual(ids(shuffleArray(list, () => 0)), ['b', 'c', 'd', 'a']);
  assert.deepEqual(ids(shuffleArray(list, () => 0.999)), ['a', 'b', 'c', 'd']);
  assert.deepEqual(list, ['a', 'b', 'c', 'd'], 'input is not mutated');
  assert.deepEqual(ids(shuffleUpcoming(['a', 'b', 'c', 'd'], 1, () => 0)), ['a', 'b', 'd', 'c']);
  assert.deepEqual(ids(shuffleUpcoming(['a', 'b', 'c', 'd'], -1, () => 0)), ['b', 'c', 'd', 'a']);
  assert.deepEqual(ids(shuffleArray([], () => 0)), []);
  assert.deepEqual(ids(shuffleArray(['a'], () => 0)), ['a']);
}

// Finite queue: shuffle keeps current first, saves snapshot; disable restores
// original order with index pointing at the same current track.
{
  const original = [t('a'), t('b'), t('c'), t('d'), t('e')];
  const q = { tracks: original.slice(), index: 2, kind: 'playlist' };
  const shuffled = enableShuffle(q, () => 0);
  assert.equal(shuffled.index, 0);
  assert.equal(shuffled.tracks[0].id, 'c', 'current track leads the shuffled queue');
  assert.deepEqual(ids(shuffled.tracks).sort(), ['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual(ids(shuffled.unshuffled), ['a', 'b', 'c', 'd', 'e']);

  // Enabling again while already shuffled keeps the same order/snapshot.
  const again = enableShuffle(shuffled, () => 0.5);
  assert.deepEqual(ids(again.tracks), ids(shuffled.tracks));

  const restored = disableShuffle(shuffled);
  assert.deepEqual(ids(restored.tracks), ['a', 'b', 'c', 'd', 'e']);
  assert.equal(restored.index, 2, 'current track returns to its original slot');
  assert.equal(restored.tracks[restored.index].id, 'c');
  assert.equal(restored.unshuffled, null);
}

// Disable after removing a track and inserting another keeps the current
// anchor, drops the removed track and keeps the newly inserted one.
{
  const base = { tracks: [t('a'), t('b'), t('c'), t('d')], index: 1, kind: 'playlist' };
  let q = enableShuffle(base, () => 0);
  assert.equal(q.tracks[0].id, 'b');
  q = queueRemoveAt(q, q.tracks.findIndex((x) => x.id === 'd'));
  q = queuePlayNext(q, t('x'));
  assert.equal(q.tracks[1].id, 'x');
  const restored = disableShuffle(q);
  assert.ok(!restored.tracks.some((x) => x.id === 'd'), 'removed track stays gone');
  assert.ok(restored.tracks.some((x) => x.id === 'x'), 'inserted track survives restore');
  assert.equal(restored.tracks[restored.index].id, 'b');
}

// Wave queue: only the tail is shuffled; index and head stay intact.
{
  const q = { tracks: [t('a'), t('b'), t('c'), t('d')], index: 1, kind: 'wave' };
  const out = enableShuffle(q, () => 0);
  assert.deepEqual(ids(out.tracks), ['a', 'b', 'd', 'c']);
  assert.equal(out.index, 1);
  assert.equal(out.unshuffled, undefined, 'wave queues have no restore snapshot');
  assert.deepEqual(ids(disableShuffle(out).tracks), ['a', 'b', 'd', 'c']);
}

// Queue with no current track shuffles everything and restores index -1.
{
  const q = { tracks: [t('a'), t('b'), t('c')], index: -1, kind: 'search' };
  const out = enableShuffle(q, () => 0);
  assert.deepEqual(ids(out.tracks), ['b', 'c', 'a']);
  assert.equal(out.index, -1);
  const back = disableShuffle(out);
  assert.deepEqual(ids(back.tracks), ['a', 'b', 'c']);
  assert.equal(back.index, -1);
}

// queueRemoveAt adjusts index for removals before, after and at current.
{
  const q = { tracks: [t('a'), t('b'), t('c'), t('d')], index: 2, kind: 'playlist' };
  const before = queueRemoveAt(q, 0);
  assert.deepEqual(ids(before.tracks), ['b', 'c', 'd']);
  assert.equal(before.index, 1);
  assert.equal(before.tracks[before.index].id, 'c');

  const after = queueRemoveAt(q, 3);
  assert.deepEqual(ids(after.tracks), ['a', 'b', 'c']);
  assert.equal(after.index, 2);

  const current = queueRemoveAt(q, 2);
  assert.deepEqual(ids(current.tracks), ['a', 'b', 'd']);
  assert.equal(current.index, 1, 'current removal sits before the next track');
  assert.equal(current.tracks[current.index + 1].id, 'd');

  const first = queueRemoveAt({ tracks: [t('a'), t('b')], index: 0, kind: 'playlist' }, 0);
  assert.equal(first.index, -1);
  assert.equal(first.tracks[0].id, 'b');

  const last = queueRemoveAt({ tracks: [t('a'), t('b')], index: 1, kind: 'playlist' }, 1);
  assert.equal(last.index, 0);
  assert.deepEqual(ids(last.tracks), ['a']);

  const empty = queueRemoveAt({ tracks: [t('a')], index: 0, kind: 'playlist' }, 0);
  assert.deepEqual(empty.tracks, []);
  assert.equal(empty.index, -1);

  // Invalid indices and shuffle snapshot cleanup.
  const shuffled = { tracks: [t('a'), t('b'), t('c')], index: 1, kind: 'playlist', unshuffled: [t('c'), t('a'), t('b')] };
  const removed = queueRemoveAt(shuffled, 0);
  assert.deepEqual(ids(removed.unshuffled), ['c', 'b']);
  assert.equal(queueRemoveAt(q, 9), q);
  assert.equal(queueRemoveAt(q, -1), q);
}

// queuePlayNext inserts after current, moves existing tracks, updates snapshot.
{
  const q = { tracks: [t('a'), t('b'), t('c'), t('d')], index: 1, kind: 'playlist' };
  const inserted = queuePlayNext(q, t('x'));
  assert.deepEqual(ids(inserted.tracks), ['a', 'b', 'x', 'c', 'd']);
  assert.equal(inserted.index, 1);

  const movedLater = queuePlayNext(q, t('d'));
  assert.deepEqual(ids(movedLater.tracks), ['a', 'b', 'd', 'c']);
  assert.equal(movedLater.index, 1);

  const movedEarlier = queuePlayNext({ tracks: [t('a'), t('b'), t('c'), t('d')], index: 2, kind: 'playlist' }, t('a'));
  assert.deepEqual(ids(movedEarlier.tracks), ['b', 'c', 'a', 'd']);
  assert.equal(movedEarlier.index, 1);
  assert.equal(movedEarlier.tracks[movedEarlier.index].id, 'c');

  const current = queuePlayNext(q, t('b'));
  assert.deepEqual(ids(current.tracks), ['a', 'b', 'c', 'd']);

  const noCurrent = queuePlayNext({ tracks: [t('a'), t('b')], index: -1, kind: 'search' }, t('x'));
  assert.deepEqual(ids(noCurrent.tracks), ['x', 'a', 'b']);
  assert.equal(noCurrent.index, -1);

  const empty = queuePlayNext({ tracks: [], index: -1, kind: 'search' }, t('x'));
  assert.deepEqual(ids(empty.tracks), ['x']);

  // Snapshot follows the same insertion so disabling shuffle keeps the request.
  const shuffled = { tracks: [t('b'), t('a'), t('c')], index: 0, kind: 'playlist', unshuffled: [t('a'), t('b'), t('c')] };
  const withNext = queuePlayNext(shuffled, t('c'));
  assert.deepEqual(ids(withNext.tracks), ['b', 'c', 'a']);
  assert.deepEqual(ids(withNext.unshuffled), ['a', 'b', 'c']);
  assert.deepEqual(ids(disableShuffle(withNext).tracks), ['a', 'b', 'c']);
}

// stepQueueIndex: repeat off stops at end / restarts at start; all wraps; one
// wraps like off at the queue level (single-track repeat is handled on ended).
{
  assert.equal(stepQueueIndex({ index: 1, length: 3, delta: 1, repeat: 'off' }), 2);
  assert.equal(stepQueueIndex({ index: 2, length: 3, delta: 1, repeat: 'off' }), -1);
  assert.equal(stepQueueIndex({ index: 2, length: 3, delta: 1, repeat: 'all' }), 0);
  assert.equal(stepQueueIndex({ index: 0, length: 3, delta: -1, repeat: 'off' }), -1);
  assert.equal(stepQueueIndex({ index: 0, length: 3, delta: -1, repeat: 'all' }), 2);
  assert.equal(stepQueueIndex({ index: 1, length: 3, delta: -1, repeat: 'one' }), 0);
  assert.equal(stepQueueIndex({ index: 2, length: 3, delta: 1, repeat: 'one' }), -1);
  assert.equal(stepQueueIndex({ index: 1, length: 0, delta: 1, repeat: 'all' }), -1);
  assert.equal(stepQueueIndex({ index: -1, length: 3, delta: 1, repeat: 'off' }), 0);
}

console.log('queue.test.mjs: PASS');
