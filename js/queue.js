// Pure playback-queue helpers. Runtime queue shape:
// { tracks: Track[], index: number, kind: string, unshuffled?: Track[] }
// `unshuffled` keeps the pre-shuffle order of a finite queue so turning
// shuffle off restores the list around the current track.

export const REPEAT_MODES = ['off', 'all', 'one'];

export function normalizeRepeat(value) {
  return value === 'all' || value === 'one' ? value : 'off';
}

export function nextRepeatMode(value) {
  const cur = normalizeRepeat(value);
  return cur === 'off' ? 'all' : cur === 'all' ? 'one' : 'off';
}

export function repeatModeLabel(value) {
  const mode = normalizeRepeat(value);
  if (mode === 'all') return 'Повтор: очередь';
  if (mode === 'one') return 'Повтор: трек';
  return 'Повтор: выкл';
}

export function repeatModeTitle(value) {
  const mode = normalizeRepeat(value);
  if (mode === 'all') return 'Повтор всей очереди';
  if (mode === 'one') return 'Повтор одного трека';
  return 'Повтор выключен';
}

export function shuffleArray(items, random = Math.random) {
  const out = Array.isArray(items) ? items.slice() : [];
  for (let i = out.length - 1; i > 0; i--) {
    const r = Number(random());
    const j = Math.max(0, Math.min(i, Math.floor((Number.isFinite(r) ? r : 0) * (i + 1))));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** Shuffle only the tracks after `index`; the current head keeps its order. */
export function shuffleUpcoming(tracks, index, random = Math.random) {
  const list = Array.isArray(tracks) ? tracks.slice() : [];
  const cur = Number(index);
  const headEnd = Math.max(0, Math.min(list.length, Number.isFinite(cur) ? cur + 1 : 0));
  return list.slice(0, headEnd).concat(shuffleArray(list.slice(headEnd), random));
}

function trackAt(queue, index) {
  if (!queue || !Array.isArray(queue.tracks)) return null;
  const idx = Number(index);
  return Number.isInteger(idx) && idx >= 0 && idx < queue.tracks.length ? queue.tracks[idx] : null;
}

function currentTrackOf(queue) {
  return queue ? trackAt(queue, queue.index) : null;
}

/**
 * Turn shuffle on for a queue.
 * Finite queues put the current track first and shuffle every other track;
 * the original order is saved in `unshuffled`. Wave queues keep their head
 * (rebalance/extension rely on `index`) and shuffle only the upcoming tail.
 */
export function enableShuffle(queue, random = Math.random) {
  if (!queue || !Array.isArray(queue.tracks) || queue.tracks.length < 2) return queue;
  if (queue.kind === 'wave') {
    return { ...queue, tracks: shuffleUpcoming(queue.tracks, queue.index, random) };
  }
  if (Array.isArray(queue.unshuffled) && queue.unshuffled.length) return { ...queue };
  const current = currentTrackOf(queue);
  const snapshot = queue.tracks.slice();
  if (!current) {
    return { ...queue, tracks: shuffleArray(queue.tracks, random), unshuffled: snapshot };
  }
  const rest = queue.tracks.filter((t) => t && t.id !== current.id);
  return {
    ...queue,
    tracks: [current, ...shuffleArray(rest, random)],
    index: 0,
    unshuffled: snapshot,
  };
}

/** Turn shuffle off: restore the saved order and point at the current track. */
export function disableShuffle(queue) {
  if (!queue || !Array.isArray(queue.tracks)) return queue;
  if (!Array.isArray(queue.unshuffled) || !queue.unshuffled.length) {
    return { ...queue, unshuffled: null };
  }
  const snapshot = queue.unshuffled;
  const current = currentTrackOf(queue);
  const currentId = current ? current.id : '';
  const present = new Set(queue.tracks.map((t) => t && t.id).filter(Boolean));
  const restored = snapshot.filter((t) => t && present.has(t.id));
  const seen = new Set(restored.map((t) => t.id));
  for (const t of queue.tracks) {
    if (t && t.id && !seen.has(t.id)) {
      restored.push(t);
      seen.add(t.id);
    }
  }
  let index = -1;
  if (currentId) {
    index = restored.findIndex((t) => t.id === currentId);
    if (index < 0) {
      const fallback = Number(queue.index);
      index = restored.length ? Math.max(0, Math.min(restored.length - 1, Number.isFinite(fallback) ? fallback : 0)) : -1;
    }
  } else {
    const fallback = Number(queue.index);
    index = restored.length && Number.isFinite(fallback) && fallback >= 0 ? Math.min(restored.length - 1, fallback) : -1;
  }
  return { ...queue, tracks: restored, index, unshuffled: null };
}

/**
 * Remove a queue entry. Removing the current track leaves queue.index one
 * slot before the next track so advance(+1) lands on it; the player itself
 * keeps playing the current stream until it ends.
 */
export function queueRemoveAt(queue, index) {
  if (!queue || !Array.isArray(queue.tracks)) return queue;
  const idx = Number(index);
  if (!Number.isInteger(idx) || idx < 0 || idx >= queue.tracks.length) return queue;
  const removed = queue.tracks[idx];
  const tracks = queue.tracks.slice();
  tracks.splice(idx, 1);
  let queueIndex = Number(queue.index);
  if (!Number.isInteger(queueIndex)) queueIndex = -1;
  if (idx < queueIndex) queueIndex--;
  else if (idx === queueIndex) queueIndex = idx - 1;
  if (!tracks.length) queueIndex = -1;
  const unshuffled = Array.isArray(queue.unshuffled)
    ? queue.unshuffled.filter((t) => !t || !removed || t.id !== removed.id)
    : queue.unshuffled;
  return { ...queue, tracks, index: queueIndex, unshuffled };
}

function placeAfter(list, track, currentId, fallbackIndex) {
  const existing = list.find((t) => t && t.id === track.id) || track;
  const rest = (Array.isArray(list) ? list : []).filter((t) => !t || t.id !== track.id);
  const cur = currentId ? rest.findIndex((t) => t && t.id === currentId) : -1;
  const at = cur >= 0 ? cur + 1 : Math.max(0, Math.min(rest.length, (Number.isFinite(fallbackIndex) ? fallbackIndex : -1) + 1));
  rest.splice(at, 0, existing);
  return rest;
}

/**
 * Insert a track right after the current one (or move it there when it is
 * already in the queue). The current track itself is a no-op. The shuffle
 * snapshot is updated the same way so disabling shuffle keeps the request.
 */
export function queuePlayNext(queue, track) {
  if (!track || !track.id) return queue;
  const base = queue && Array.isArray(queue.tracks) ? queue : { tracks: [], index: -1 };
  const current = currentTrackOf(base);
  if (current && current.id === track.id) return base;
  const currentId = current ? current.id : '';
  const fallback = Number.isInteger(Number(base.index)) ? Number(base.index) : -1;
  const tracks = placeAfter(base.tracks, track, currentId, fallback);
  const index = currentId
    ? tracks.findIndex((t) => t && t.id === currentId)
    : Math.max(-1, Math.min(tracks.length - 1, fallback));
  const unshuffled = Array.isArray(base.unshuffled)
    ? placeAfter(base.unshuffled, track, currentId, fallback)
    : base.unshuffled;
  return { ...base, tracks, index, unshuffled };
}

/**
 * Next queue index for a step of `delta`. Returns -1 when playback should
 * stop (delta > 0 past the end with repeat off) or restart the current track
 * (delta < 0 at the start with repeat off); repeat 'all' wraps both edges.
 */
export function stepQueueIndex({ index, length, delta = 1, repeat = 'off' } = {}) {
  const len = Math.max(0, Math.floor(Number(length) || 0));
  if (!len) return -1;
  const rawIndex = Number(index);
  const cur = Number.isFinite(rawIndex) ? Math.floor(rawIndex) : -1;
  const step = Number.isFinite(Number(delta)) ? Math.floor(Number(delta)) : 1;
  const next = cur + step;
  const mode = normalizeRepeat(repeat);
  if (next >= len) return mode === 'all' ? 0 : -1;
  if (next < 0) return mode === 'all' ? len - 1 : -1;
  return next;
}
