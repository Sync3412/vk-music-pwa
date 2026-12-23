// "Моя волна" selection engine. Ported from the desktop app; pure functions.

const MAX_WEIGHT = 60;

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

function logNorm(value, scale) {
  const v = Number(value) || 0;
  if (v <= 0) return 0;
  const s = Math.max(2, Number(scale) || 2);
  return clamp(Math.log10(1 + v) / Math.log10(1 + s), 0, 1);
}

function artistKey(track) {
  return String((track && track.artist) || '').trim().toLowerCase();
}

function genreKey(track) {
  const g = track && track.metrics && track.metrics.genreId;
  return g === undefined || g === null || g === '' ? '' : String(g);
}

function playlistTrackIds(playlist) {
  return Array.isArray(playlist && playlist.trackIds) ? playlist.trackIds : [];
}

function buildAffinity(data) {
  const tracks = (data && data.tracks) || {};
  const playlists = (data && data.playlists) || [];
  const favorites = new Set((data && data.favorites) || []);
  const wavePool = (data && data.wavePool) || {};
  const stats = (data && data.waveStats) || {};

  const artistRaw = new Map();
  const genreRaw = new Map();
  const add = (map, key, value) => {
    if (!key || !value) return;
    map.set(key, (map.get(key) || 0) + value);
  };

  const seedIds = new Set(favorites);
  for (const [id, t] of Object.entries(tracks)) {
    if (!t) continue;
    const m = t.metrics || {};
    const st = stats[id] || {};
    const a = artistKey(t);
    const g = genreKey(t);
    let seed = 0;
    if (favorites.has(id)) seed += 4;
    if (m.sourceLiked) {
      seed += 2.5;
      seedIds.add(id);
    }
    if (m.chartPosition) seed += clamp(1 - (Number(m.chartPosition) || 100) / 100, 0, 1) * 1.2;
    if (st.completions) seed += Math.min(2, Math.log2(1 + st.completions) * 0.8);
    if (st.plays) seed += Math.min(1, Math.log2(1 + st.plays) * 0.35);
    if (wavePool[id]) seed += 0.4;
    if (st.skips) seed -= Math.min(2, st.skips * 0.9);
    add(artistRaw, a, seed);
    add(genreRaw, g, seed * 0.6);
  }

  const artist = new Map();
  for (const [key, raw] of artistRaw) artist.set(key, clamp(raw * 0.4, -1.5, 4));
  const genre = new Map();
  for (const [key, raw] of genreRaw) genre.set(key, clamp(raw * 0.3, -1, 1.6));

  const coocRaw = new Map();
  for (const p of playlists) {
    const ids = playlistTrackIds(p).filter((id) => tracks[id]);
    if (!ids.length) continue;
    const seedsInPlaylist = ids.filter((id) => seedIds.has(id) || favorites.has(id)).length;
    if (!seedsInPlaylist) continue;
    const quality = 0.5 + Math.min(1, Math.log2(1 + seedsInPlaylist) * 0.35);
    for (const id of ids) coocRaw.set(id, (coocRaw.get(id) || 0) + quality);
  }
  const cooccurrence = new Map();
  for (const [id, raw] of coocRaw) cooccurrence.set(id, clamp(raw * 0.55, 0, 2.6));

  return { artist, genre, cooccurrence };
}

function trackWeight(track, data, affinity, nowMs) {
  if (!track) return 0;
  const id = track.id;
  const m = track.metrics || {};
  const st = ((data && data.waveStats) || {})[id] || {};
  const favorites = new Set((data && data.favorites) || []);
  const wavePool = (data && data.wavePool) || {};
  const nowSec = Math.floor(nowMs / 1000);

  let w = 1;
  if (favorites.has(id)) w += 12;
  if (m.sourceLiked || m.vkLike) w += 5;

  if (m.chartPosition) {
    const pos = Number(m.chartPosition) || 0;
    if (pos > 0) w += Math.max(0, 3 * (1 - Math.min(pos, 100) / 100));
  }
  if (m.chartListeners) w += logNorm(m.chartListeners, 5_000_000) * 1.5;
  if (m.playlistPlays) w += logNorm(m.playlistPlays, 1_000_000) * 2;
  if (m.playlistFollowers) w += logNorm(m.playlistFollowers, 100_000) * 1.5;
  if (m.playlistLikes) w += logNorm(m.playlistLikes, 50_000) * 1.5;
  if (m.date) {
    const ageDays = (nowSec - Number(m.date)) / 86400;
    if (ageDays >= 0 && ageDays < 730) w += 1.2 * (1 - ageDays / 730);
    else if (ageDays > 3650) w -= 0.15;
  }
  if (m.recommended) w += 2.5;
  if (wavePool[id]) w += 1;

  w += affinity.artist.get(artistKey(track)) || 0;
  w += affinity.genre.get(genreKey(track)) || 0;
  w += affinity.cooccurrence.get(id) || 0;

  if (st.plays) w += Math.min(1.5, Math.log2(1 + st.plays) * 0.35);
  if (st.completions) w += Math.min(2, Math.log2(1 + st.completions) * 0.7);
  if (st.skips) w -= Math.min(3, st.skips * 1.2);

  if (st.lastPlayedAt) {
    const hours = (nowMs - st.lastPlayedAt) / 3600_000;
    if (hours >= 0 && hours < 2) w *= 0.35;
    else if (hours < 6) w *= 0.6;
    else if (hours < 24) w *= 0.8;
  }

  return clamp(w, 0.15, MAX_WEIGHT);
}

export function scoreTracks(data, { now = Date.now() } = {}) {
  const tracks = (data && data.tracks) || {};
  const affinity = buildAffinity(data || {});
  const scores = {};
  for (const [id, t] of Object.entries(tracks)) {
    if (t) scores[id] = trackWeight({ ...t, id: t.id || id }, data, affinity, now);
  }
  return scores;
}

export function buildWave(data, {
  count = 20,
  exclude = [],
  avoid = null,
  random = Math.random,
  now = Date.now(),
  discoveryShare = 0.6,
} = {}) {
  const tracks = (data && data.tracks) || {};
  const poolIds = new Set(Object.keys((data && data.wavePool) || {}));
  const all = Object.entries(tracks)
    .filter(([, t]) => t && typeof t === 'object')
    .map(([id, t]) => ({ ...t, id: t.id || id }));
  if (!all.length || count <= 0) return [];

  const excluded = new Set((exclude || []).map(String));
  let candidates = all.filter((t) => !excluded.has(t.id));
  if (!candidates.length) {
    candidates = all.filter((t) => t.id !== avoid);
    if (!candidates.length) candidates = all;
  }

  const affinity = buildAffinity(data || {});
  const weighted = candidates
    .map((t) => ({ id: t.id, artist: artistKey(t), weight: trackWeight(t, data, affinity, now) }))
    .sort((a, b) => b.weight - a.weight || String(a.id).localeCompare(String(b.id)));

  const artistCap = Math.max(2, Math.ceil(count / 4));
  const artistCounts = new Map();
  const picked = [];
  let lastArtist = null;

  const sampleInto = (list, limit) => {
    const local = [];
    while (local.length < limit && list.length) {
      let total = 0;
      const effective = new Array(list.length);
      for (let i = 0; i < list.length; i++) {
        const c = list[i];
        let w = c.weight;
        if (lastArtist && c.artist === lastArtist) w *= 0.08;
        if ((artistCounts.get(c.artist) || 0) >= artistCap) w *= 0.05;
        w = Math.max(0.005, w);
        effective[i] = w;
        total += w;
      }
      let roll = clamp(Number(random()), 0, 0.999999999) * total;
      let idx = 0;
      for (; idx < list.length - 1; idx++) {
        roll -= effective[idx];
        if (roll < 0) break;
      }
      const chosen = list.splice(idx, 1)[0];
      local.push(chosen);
      artistCounts.set(chosen.artist, (artistCounts.get(chosen.artist) || 0) + 1);
      lastArtist = chosen.artist;
    }
    return local;
  };

  const poolWeighted = weighted.filter((c) => poolIds.has(c.id));
  const restWeighted = weighted.filter((c) => !poolIds.has(c.id));

  if (discoveryShare > 0 && poolWeighted.length && restWeighted.length) {
    const poolQuota = Math.min(poolWeighted.length, Math.max(1, Math.round(count * clamp(discoveryShare, 0, 1))));
    const poolPicks = sampleInto(poolWeighted, poolQuota);
    const restPicks = sampleInto(restWeighted, count - poolPicks.length);
    picked.push(...poolPicks, ...restPicks);
    if (picked.length < count && poolWeighted.length) {
      picked.push(...sampleInto(poolWeighted, count - picked.length));
    }
    if (picked.length < count && restWeighted.length) {
      picked.push(...sampleInto(restWeighted, count - picked.length));
    }
    for (let i = picked.length - 1; i > 0; i--) {
      const j = Math.floor(clamp(Number(random()), 0, 0.999999999) * (i + 1));
      [picked[i], picked[j]] = [picked[j], picked[i]];
    }
  } else {
    picked.push(...sampleInto(weighted, count));
  }
  return picked.map((c) => c.id);
}

export { trackWeight, buildAffinity, logNorm, MAX_WEIGHT };
