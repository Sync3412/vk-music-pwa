// "Моя волна" selection engine. Ported from the desktop app; pure functions.
//
// Signals, in the order they move the weight:
//  - favorites (catalog + online) and source likes;
//  - VK/Yandex recommendation pool (wavePool);
//  - chart/listener/playlist metrics and freshness;
//  - artist / genre affinity aggregated from the whole library;
//  - playlist co-occurrence with liked seeds;
//  - plays/completions/skips in the wave and explicit dislikes;
//  - recency damping so the same track does not loop back immediately;
//  - a novelty bonus for never-played tracks (tuned by the Знакомое/Новое mode).

const MAX_WEIGHT = 60;
const WAVE_FILTER_LANGS = new Set(['any', 'ru', 'en', 'other']);
const WAVE_FILTER_SOURCES = new Set(['vk', 'yandex', 'soundcloud', 'youtube']);
const REMIX_TITLE_RE = /\b(remix|rmx|mashup|slowed|sped\s*up|speed\s*up|nightcore|bass\s*boosted|8d(?:\s+audio)?|reverb|karaoke)\b/i;
// 30-second SoundCloud SNIP previews and VK/Yandex snippets are shorter than
// any real track the wave should play; discovery already uses the same floor.
export const MIN_WAVE_DURATION_MS = 45_000;

/**
 * True for preview/snippet entries: explicit preview flag, a duration that is
 * far below the full length, or a clip shorter than MIN_WAVE_DURATION_MS.
 * Unknown duration (0) stays eligible so old imported catalogs keep working.
 */
export function isPreviewTrack(track) {
  if (!track || typeof track !== 'object') return false;
  if (track.preview === true || (track.metrics && track.metrics.preview === true)) return true;
  const ms = Number(track.durationMs) || 0;
  const full = Number(track.fullDurationMs) || 0;
  if (full > 0 && ms > 0 && full - ms > 5000) return true;
  return ms > 0 && ms < MIN_WAVE_DURATION_MS;
}

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

/** Script-based language guess: ru (Cyrillic), en (Latin), other (rest). */
export function trackLanguage(track) {
  const explicit = String(
    (track && (track.language || track.lang || (track.metrics && (track.metrics.language || track.metrics.lang)))) || ''
  )
    .trim()
    .toLowerCase();
  if (explicit) {
    const head = explicit.split(/[-_]/)[0];
    if (head === 'ru' || head === 'rus' || head === 'russian' || head === 'рус' || head === 'русский') return 'ru';
    if (head === 'en' || head === 'eng' || head === 'english' || head === 'англ' || head === 'английский') return 'en';
    return 'other';
  }
  const countScript = (text) => {
    const out = { cyrillic: 0, latin: 0, other: 0 };
    for (const ch of String(text || '')) {
      const cp = ch.codePointAt(0);
      if (cp === undefined) continue;
      if ((cp >= 0x0400 && cp <= 0x052f) || (cp >= 0x2de0 && cp <= 0x2dff) || (cp >= 0xa640 && cp <= 0xa69f)) out.cyrillic++;
      else if ((cp >= 0x0041 && cp <= 0x005a) || (cp >= 0x0061 && cp <= 0x007a) || (cp >= 0x00c0 && cp <= 0x024f)) out.latin++;
      else if (
        (cp >= 0x0370 && cp <= 0x03ff) ||
        (cp >= 0x0530 && cp <= 0x058f) ||
        (cp >= 0x0590 && cp <= 0x05ff) ||
        (cp >= 0x0600 && cp <= 0x06ff) ||
        (cp >= 0x0900 && cp <= 0x097f) ||
        (cp >= 0x0e00 && cp <= 0x0e7f) ||
        (cp >= 0x10a0 && cp <= 0x10ff) ||
        (cp >= 0x3040 && cp <= 0x30ff) ||
        (cp >= 0x3400 && cp <= 0x4dbf) ||
        (cp >= 0x4e00 && cp <= 0x9fff) ||
        (cp >= 0xac00 && cp <= 0xd7af) ||
        (cp >= 0x1100 && cp <= 0x11ff)
      ) {
        out.other++;
      }
    }
    return out;
  };
  // Title carries the song's language; the artist name is often a Latin
  // transliteration (YOASOBI, Scriptonite) and only breaks ties. Technical
  // tags like "(Explicit)" or "(Remix)" are metadata, not song language.
  const titleText = String((track && track.title) || '').replace(
    /[([{][^)\]}]*(?:explicit|clean|remaster(?:ed)?|remix|rmx|cover|live|version|edit|mix|extended|radio|acoustic|instrumental|demo|bonus|deluxe|mono|stereo|slowed|sped\s*up|speed\s*up|nightcore|reverb|bass\s*boosted|official|video|audio|lyrics?|visualizer|hd|hq|4k)[^)\]}]*[)\]}]/gi,
    ' '
  );
  const titleCounts = countScript(titleText);
  const artistCounts = countScript(track && track.artist);
  const cyrillic = titleCounts.cyrillic * 3 + artistCounts.cyrillic;
  const latin = titleCounts.latin * 3 + artistCounts.latin;
  const other = titleCounts.other * 3 + artistCounts.other;
  const total = cyrillic + latin + other;
  if (!total) return 'other';
  if (cyrillic >= latin && cyrillic >= other) return 'ru';
  if (latin >= other) return 'en';
  return 'other';
}

export function normalizeWaveFilters(raw) {
  const f = raw && typeof raw === 'object' ? raw : {};
  const langRaw = String(f.language || f.lang || 'any').trim().toLowerCase();
  const language = WAVE_FILTER_LANGS.has(langRaw) ? langRaw : 'any';
  const rawSources = Array.isArray(f.sources) ? f.sources : [];
  const sources = [...new Set(rawSources.map((s) => String(s || '').trim().toLowerCase()).filter((s) => WAVE_FILTER_SOURCES.has(s)))];
  const maxRaw = Number(f.maxDurationMin);
  const maxDurationMin = Number.isFinite(maxRaw) && maxRaw > 0 ? maxRaw : 0;
  return {
    language,
    hideExplicit: !!f.hideExplicit,
    hideRemixes: !!f.hideRemixes,
    maxDurationMin,
    sources,
  };
}

function passesWaveFilters(track, filters) {
  if (!track) return false;
  if (isPreviewTrack(track)) return false;
  if (filters.language !== 'any' && trackLanguage(track) !== filters.language) return false;
  if (filters.hideExplicit) {
    const title = String(track.title || '');
    if (track.explicit === true || (track.metrics && track.metrics.explicit) || /\bexplicit\b/i.test(title)) return false;
  }
  if (filters.hideRemixes && REMIX_TITLE_RE.test(String(track.title || ''))) return false;
  if (filters.maxDurationMin > 0) {
    const ms = Number(track.durationMs) || 0;
    if (ms > 0 && ms > filters.maxDurationMin * 60_000) return false;
  }
  if (filters.sources.length) {
    const src = String(track.source || '').trim().toLowerCase();
    if (!filters.sources.includes(src)) return false;
  }
  return true;
}

export function matchesWaveFilters(track, filters) {
  return passesWaveFilters(track, normalizeWaveFilters(filters));
}

/** 0..1 logarithmic normalization; values <= 0 give 0. */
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

function collectDislikes(data) {
  const out = new Set();
  for (const id of (data && data.dislikes) || []) {
    if (id !== undefined && id !== null && id !== '') out.add(String(id));
  }
  for (const id of (data && data.waveDisliked) || []) {
    if (id !== undefined && id !== null && id !== '') out.add(String(id));
  }
  return out;
}

/**
 * Build taste profile maps from catalog signals.
 * Returns { artist, genre, cooccurrence } where values are already scaled
 * bonuses for a single track.
 */
function buildAffinity(data) {
  const tracks = (data && data.tracks) || {};
  const playlists = (data && data.playlists) || [];
  const favorites = new Set((data && data.favorites) || []);
  const wavePool = (data && data.wavePool) || {};
  const stats = (data && data.waveStats) || {};
  const disliked = collectDislikes(data);

  const artistRaw = new Map();
  const genreRaw = new Map();
  const add = (map, key, value) => {
    if (!key || !value) return;
    map.set(key, (map.get(key) || 0) + value);
  };

  const seedIds = new Set();
  for (const [id, t] of Object.entries(tracks)) {
    if (!t) continue;
    const m = t.metrics || {};
    const st = stats[id] || {};
    const a = artistKey(t);
    const g = genreKey(t);
    let seed = 0;
    const isDisliked = disliked.has(id) || (Number(st.dislikes) || 0) > 0;
    if (!isDisliked) {
      if (favorites.has(id)) {
        seed += 4;
        seedIds.add(id);
      }
      if (m.sourceLiked || m.vkLike) {
        seed += 2.5;
        seedIds.add(id);
      }
    }
    if (m.chartPosition) seed += clamp(1 - (Number(m.chartPosition) || 100) / 100, 0, 1) * 1.2;
    if (st.completions) seed += Math.min(2, Math.log2(1 + st.completions) * 0.8);
    if (st.plays) seed += Math.min(1, Math.log2(1 + st.plays) * 0.35);
    if (wavePool[id]) seed += 0.4;
    // Skips say the artist is not a good fit; keep the contribution negative so it can reduce affinity.
    if (st.skips) seed -= Math.min(2, st.skips * 0.9);
    const dislikeCount = (disliked.has(id) ? 1 : 0) + Math.max(0, Number(st.dislikes) || 0);
    if (dislikeCount) seed -= Math.min(7, dislikeCount * 3.5);
    add(artistRaw, a, seed);
    add(genreRaw, g, seed * 0.6);
  }

  const artist = new Map();
  for (const [key, raw] of artistRaw) artist.set(key, clamp(raw * 0.4, -1.8, 4));
  const genre = new Map();
  for (const [key, raw] of genreRaw) genre.set(key, clamp(raw * 0.3, -1.2, 1.6));

  // Co-occurrence: tracks sharing playlists with liked/favorite seeds get a bonus.
  const coocRaw = new Map();
  for (const p of playlists) {
    const ids = playlistTrackIds(p).filter((id) => tracks[id]);
    if (!ids.length) continue;
    const seedsInPlaylist = ids.filter((id) => (seedIds.has(id) || favorites.has(id)) && !disliked.has(id)).length;
    if (!seedsInPlaylist) continue;
    const quality = 0.5 + Math.min(1, Math.log2(1 + seedsInPlaylist) * 0.35);
    for (const id of ids) {
      if (disliked.has(id)) continue;
      coocRaw.set(id, (coocRaw.get(id) || 0) + quality);
    }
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
  const disliked = collectDislikes(data);
  const nowSec = Math.floor(nowMs / 1000);

  if (disliked.has(id)) return 0.15;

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
  if (st.dislikes) w -= Math.min(4, Number(st.dislikes) * 2.5);

  if (st.lastPlayedAt) {
    const hours = (nowMs - st.lastPlayedAt) / 3600_000;
    if (hours >= 0 && hours < 2) w *= 0.35;
    else if (hours < 6) w *= 0.6;
    else if (hours < 24) w *= 0.8;
  }

  return clamp(w, 0.15, MAX_WEIGHT);
}

/** Score every catalog track; exported for tests and debugging. */
export function scoreTracks(data, { now = Date.now() } = {}) {
  const tracks = (data && data.tracks) || {};
  const affinity = buildAffinity(data || {});
  const scores = {};
  for (const [id, t] of Object.entries(tracks)) {
    if (t) scores[id] = trackWeight({ ...t, id: t.id || id }, data, affinity, now);
  }
  return scores;
}

/**
 * Weighted random sampling without replacement, with artist/genre diversity
 * damping. When the data includes a wavePool (VK/Yandex recommendations), a
 * share of the queue is drawn from it so the wave plays fresh tracks, not only
 * the imported library. Final mixed picks are shuffled so the order stays random.
 * @returns {string[]} ordered track ids
 */
export function buildWave(data, {
  count = 20,
  exclude = [],
  avoid = null,
  random = Math.random,
  now = Date.now(),
  discoveryShare = 0.6,
  novelty = 0.5,
  diversity = null,
  dislikes = null,
  filters = null,
} = {}) {
  const tracks = (data && data.tracks) || {};
  const stats = (data && data.waveStats) || {};
  const favorites = new Set((data && data.favorites) || []);
  const poolIds = new Set(Object.keys((data && data.wavePool) || {}));
  const disliked = collectDislikes(data);
  for (const id of dislikes || []) {
    if (id !== undefined && id !== null && id !== '') disliked.add(String(id));
  }
  const filter = normalizeWaveFilters(filters);
  const all = Object.entries(tracks)
    .filter(([, t]) => t && typeof t === 'object')
    .map(([id, t]) => ({ ...t, id: t.id || id }));
  if (!all.length || count <= 0) return [];

  const filteredAll = all.filter((t) => passesWaveFilters(t, filter));
  if (!filteredAll.length) return [];
  const excluded = new Set((exclude || []).map(String));
  const usable = filteredAll.filter((t) => !disliked.has(t.id));
  let candidates = usable.filter((t) => !excluded.has(t.id));
  if (!candidates.length) {
    // The whole usable catalog is excluded (small library or recent history):
    // start a new pass, avoiding the last track and never resurfacing a dislike.
    candidates = usable.filter((t) => t.id !== avoid);
    if (!candidates.length) candidates = usable;
    // Filters stay hard even when every matching track is disliked; only the
    // dislike floor is relaxed so an all-disliked library still plays.
    if (!candidates.length) candidates = filteredAll.filter((t) => t.id !== avoid);
    if (!candidates.length) candidates = filteredAll;
  }

  const nov = clamp(Number.isFinite(Number(novelty)) ? Number(novelty) : 0.5, 0, 1);
  const div = clamp(Number.isFinite(Number(diversity)) ? Number(diversity) : nov, 0, 1);
  const affinity = buildAffinity(data || {});
  const weighted = candidates
    .map((t) => {
      let weight = trackWeight(t, data || {}, affinity, now);
      const st = stats[t.id] || {};
      const m = t.metrics || {};
      // Never-played tracks get an exploration boost; Знакомое keeps it low,
      // Новое pushes the wave toward unfamiliar corners of the library.
      if (!st.plays && !favorites.has(t.id) && !m.sourceLiked && !m.vkLike && !m.recommended) {
        weight += 0.25 + nov * 1.35;
      }
      return { id: t.id, artist: artistKey(t), genre: genreKey(t), weight };
    })
    // Descending order makes the RNG behaviour predictable for tests and tie-breaks stable.
    .sort((a, b) => b.weight - a.weight || String(a.id).localeCompare(String(b.id)));

  const artistCap = Math.max(2, Math.round(count / (3 + div * 5)));
  const genreCap = Math.max(2, Math.ceil(count / (2 + div * 3)));
  const artistCounts = new Map();
  const genreCounts = new Map();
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
        if (c.genre && (genreCounts.get(c.genre) || 0) >= genreCap) w *= 0.35;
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
      if (chosen.genre) genreCounts.set(chosen.genre, (genreCounts.get(chosen.genre) || 0) + 1);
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
    // Mix the groups randomly instead of playing all recommendations first.
    for (let i = picked.length - 1; i > 0; i--) {
      const j = Math.floor(clamp(Number(random()), 0, 0.999999999) * (i + 1));
      [picked[i], picked[j]] = [picked[j], picked[i]];
    }
  } else {
    picked.push(...sampleInto(weighted, count));
  }
  return picked.map((c) => c.id);
}

/**
 * Pick distinct seed tracks/artists for online discovery (SoundCloud related
 * chains + artist/genre searches). Favorites, source likes, completions and
 * online favorites dominate; skipped and disliked tracks drop out.
 */
export function pickDiscoverySeeds(data, {
  count = 3,
  random = Math.random,
  now = Date.now(),
  excludeArtists = [],
  filters = null,
} = {}) {
  const tracks = (data && data.tracks) || {};
  const stats = (data && data.waveStats) || {};
  const favorites = new Set((data && data.favorites) || []);
  const disliked = collectDislikes(data);
  const excluded = new Set((excludeArtists || []).map((a) => String(a || '').trim().toLowerCase()));
  const affinity = buildAffinity(data || {});
  const nowMs = Number(now) || Date.now();
  const filter = normalizeWaveFilters(filters);

  const bestByArtist = new Map();
  for (const [id, raw] of Object.entries(tracks)) {
    if (!raw || typeof raw !== 'object') continue;
    const track = { ...raw, id: raw.id || id };
    if (disliked.has(track.id)) continue;
    if (!passesWaveFilters(track, filter)) continue;
    const a = artistKey(track);
    if (!a || excluded.has(a)) continue;
    const st = stats[track.id] || {};
    if ((Number(st.dislikes) || 0) > 0) continue;
    const m = track.metrics || {};
    let score = 0.5;
    if (favorites.has(track.id)) score += 6;
    if (m.sourceLiked || m.vkLike) score += 4;
    if (m.recommended) score += 1;
    if (track.source === 'soundcloud' || track.source === 'youtube') score += 1.5;
    if (st.plays) score += Math.min(1.2, Math.log2(1 + st.plays) * 0.35);
    if (st.completions) score += Math.min(2.5, Math.log2(1 + st.completions) * 0.9);
    if (st.skips) score -= Math.min(3, st.skips * 1.5);
    if (affinity.artist.get(a)) score += Math.max(0, affinity.artist.get(a)) * 0.6;
    if (st.lastPlayedAt) {
      const hours = (nowMs - st.lastPlayedAt) / 3600_000;
      if (hours >= 0 && hours < 0.75) score *= 0.45;
    }
    if (score <= 0.05) continue;
    const prev = bestByArtist.get(a);
    if (!prev || score > prev.score || (score === prev.score && String(track.id) < String(prev.track.id))) {
      bestByArtist.set(a, { track, score });
    }
  }

  const list = [...bestByArtist.values()].sort(
    (a, b) => b.score - a.score || String(a.track.id).localeCompare(String(b.track.id))
  );
  const out = [];
  const limit = Math.max(0, Math.min(12, Number(count) || 0));
  while (out.length < limit && list.length) {
    let total = 0;
    const weights = new Array(list.length);
    for (let i = 0; i < list.length; i++) {
      const w = Math.max(0.05, list[i].score);
      weights[i] = w;
      total += w;
    }
    let roll = clamp(Number(random()), 0, 0.999999999) * total;
    let idx = 0;
    for (; idx < list.length - 1; idx++) {
      roll -= weights[idx];
      if (roll < 0) break;
    }
    const chosen = list.splice(idx, 1)[0];
    out.push(chosen.track);
  }
  return out;
}

export { trackWeight, buildAffinity, logNorm, MAX_WEIGHT };
