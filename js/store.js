import { normalizeRepeat } from './queue.js?v=84';
import { normalizeWaveModel } from './wave.js?v=84';

const KEY = 'vkmu_pwa_v1';
const HISTORY_MAX = 80;

const DEFAULTS = {
  v: 1,
  catalog: {}, // id -> track (VK / Yandex catalog tracks)
  playlists: [], // { id, title, source, cover, trackIds: [] }
  favorites: [], // catalog track ids
  onlineFavorites: [], // online:provider:providerId -> track objects (SoundCloud / YouTube search results)
  sourceMap: {}, // trackId -> { provider, providerId, score, matchTitle, matchArtist, at }
  sourcePrefs: {}, // trackId -> 'soundcloud' | 'youtube' (catalog tracks only)
  waveStats: {}, // trackId -> { plays, completions, skips, dislikes, lastPlayedAt }
  wavePool: {}, // trackId -> { source, addedAt } — VK/Yandex recommendations fed into the wave
  waveDisliked: [], // track ids explicitly banned from the wave ("не нравится")
  waveSeed: null, // active seed-wave intent: { kind, trackId, artist, album, title, ... } | null
  waveModel: { v: 1, weights: {}, bias: 0, updates: 0, updatedAt: 0 }, // online-learned linear taste model over ARGUS features
  history: [], // { id, playedAt, track } newest first; drives Home "continue / recent"
  config: {
    proxy: '',
    proxyEnabled: true, // device-local: false = music traffic direct via phone VPN
    volume: 1,
    repeat: 'off', // off | all | one
    shuffle: false,
    waveMode: 'balanced', // familiar | balanced | fresh
    waveLang: 'any', // any | ru | en | other | none (instrumental)
    waveGenres: [], // canonical VK/Yandex genre keys (pop, rock, ...)
    waveMoods: [], // energetic | calm | happy | sad | romantic | focus | night
    waveEras: [], // fresh | 2020s | 2010s | 2000s | 90s
    waveHideExplicit: false,
    waveHideRemixes: false,
    waveMaxDuration: false, // hide tracks longer than 10 minutes
    waveSources: [], // [] = any; else subset of vk | yandex | soundcloud | youtube
    yandexToken: '',
    yandexRefresh: '',
    yandexUid: '',
    yandexName: '',
    vkToken: '',
    vkTokenKind: '',
    vkP: '',
    vkRemixsid: '',
    vkRemixsid6: '',
    vkRemixnsid: '',
    vkUid: '',
    vkName: '',
    vkExpiresAt: 0,
  },
};

export function defaultState() {
  return JSON.parse(JSON.stringify(DEFAULTS));
}

/** online:soundcloud:123 / online:youtube:dQw4w9WgXcQ, or '' for catalog tracks. */
export function onlineTrackId(track) {
  if (!track) return '';
  const provider = track.source === 'youtube' ? 'youtube' : track.source === 'soundcloud' ? 'soundcloud' : '';
  const key = String(track.sourceKey || track.providerId || '');
  if (!provider || !key) return '';
  return `online:${provider}:${key}`;
}

// Online tracks added to a playlist live in catalog too so they survive
// reloads and sync (onlineFavorites only holds explicitly favorited ones).
function migrateLegacyOnline(state) {
  const catalog = state.catalog && typeof state.catalog === 'object' ? state.catalog : {};
  const online = Array.isArray(state.onlineFavorites) ? state.onlineFavorites.filter((t) => t && t.id) : [];
  const onlineIds = new Set(online.map((t) => String(t.id)));
  const playlistIds = new Set();
  for (const pl of Array.isArray(state.playlists) ? state.playlists : []) {
    for (const id of (pl && Array.isArray(pl.trackIds) && pl.trackIds) || []) playlistIds.add(String(id));
  }
  const migrated = {};
  let changed = false;
  for (const [id, t] of Object.entries(catalog)) {
    if (!t || typeof t !== 'object') continue;
    const onlineId = onlineTrackId(t);
    if (!onlineId) {
      migrated[id] = t;
      continue;
    }
    changed = true;
    const wasFav = state.favorites.includes(id) || state.favorites.includes(onlineId);
    if (wasFav && !onlineIds.has(onlineId)) {
      online.unshift({ ...t, id: onlineId, sourceKey: String(t.sourceKey || t.providerId) });
      onlineIds.add(onlineId);
    }
    if (playlistIds.has(String(id))) {
      migrated[id] = t;
    }
  }
  if (changed) state.catalog = migrated;
  state.onlineFavorites = online;
  const seenFav = new Set();
  state.favorites = state.favorites.filter((id) => {
    if (!migrated[id] || seenFav.has(id)) return false;
    seenFav.add(id);
    return true;
  });
}

export function loadState() {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return defaultState();
    const parsed = JSON.parse(raw);
    const base = defaultState();
    const state = {
      ...base,
      ...parsed,
      catalog: parsed.catalog && typeof parsed.catalog === 'object' ? parsed.catalog : {},
      playlists: Array.isArray(parsed.playlists) ? parsed.playlists : [],
      favorites: Array.isArray(parsed.favorites) ? parsed.favorites.slice() : [],
      onlineFavorites: Array.isArray(parsed.onlineFavorites) ? parsed.onlineFavorites.filter((t) => t && t.id) : [],
      sourceMap: parsed.sourceMap && typeof parsed.sourceMap === 'object' ? parsed.sourceMap : {},
      sourcePrefs: parsed.sourcePrefs && typeof parsed.sourcePrefs === 'object' ? parsed.sourcePrefs : {},
      waveStats: parsed.waveStats && typeof parsed.waveStats === 'object' ? parsed.waveStats : {},
      wavePool: parsed.wavePool && typeof parsed.wavePool === 'object' ? parsed.wavePool : {},
      waveDisliked: Array.isArray(parsed.waveDisliked) ? parsed.waveDisliked.filter(Boolean).map(String) : [],
      waveSeed: parsed.waveSeed && typeof parsed.waveSeed === 'object' ? parsed.waveSeed : null,
      waveModel: normalizeWaveModel(parsed.waveModel),
      history: Array.isArray(parsed.history)
        ? parsed.history.filter((e) => e && e.id && e.track && typeof e.track === 'object').slice(0, HISTORY_MAX)
        : [],
      config: {
        ...base.config,
        ...(parsed.config || {}),
        repeat: normalizeRepeat(parsed.config && parsed.config.repeat),
        shuffle: !!(parsed.config && parsed.config.shuffle),
        proxyEnabled: !(parsed.config && parsed.config.proxyEnabled === false),
        waveSources: Array.isArray(parsed.config && parsed.config.waveSources)
          ? parsed.config.waveSources.filter((s) => typeof s === 'string')
          : [],
        waveGenres: Array.isArray(parsed.config && parsed.config.waveGenres)
          ? parsed.config.waveGenres.filter((s) => typeof s === 'string')
          : [],
        waveMoods: Array.isArray(parsed.config && parsed.config.waveMoods)
          ? parsed.config.waveMoods.filter((s) => typeof s === 'string')
          : [],
        waveEras: Array.isArray(parsed.config && parsed.config.waveEras)
          ? parsed.config.waveEras.filter((s) => typeof s === 'string')
          : [],
      },
    };
    // Old Spotify OAuth/cookie fields are gone; drop them from local state.
    for (const legacy of [
      'spotifyToken',
      'spotifyRefresh',
      'spotifyExpiresAt',
      'spotifyClientId',
      'spotifyCookie',
      'spotifyUid',
      'spotifyName',
    ]) {
      delete state.config[legacy];
    }
    migrateLegacyOnline(state);
    return state;
  } catch {
    return defaultState();
  }
}

export function saveState(state) {
  try {
    localStorage.setItem(KEY, JSON.stringify(state));
    return true;
  } catch {
    return false;
  }
}

export function addCatalogTrack(state, track) {
  if (!track || !track.id) return;
  const prev = state.catalog[track.id] || {};
  state.catalog[track.id] = { ...prev, ...track };
}

export function upsertPlaylist(state, playlist) {
  if (!playlist || !playlist.id) return;
  const idx = state.playlists.findIndex((p) => p.id === playlist.id);
  if (idx >= 0) state.playlists[idx] = { ...state.playlists[idx], ...playlist };
  else state.playlists.push(playlist);
}

/** Create an empty user-curated playlist. Returns the new playlist or null. */
export function createPlaylist(state, title) {
  if (!state || typeof state !== 'object') return null;
  const name = String(title ?? '').replace(/\s+/g, ' ').trim().slice(0, 100);
  if (!name) return null;
  if (!Array.isArray(state.playlists)) state.playlists = [];
  const base = `custom:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 8)}`;
  let id = base;
  let n = 1;
  while (state.playlists.some((p) => p && p.id === id)) id = `${base}-${n++}`;
  const pl = { id, title: name, source: 'custom', sourceId: '', cover: '', trackIds: [] };
  state.playlists.unshift(pl);
  if (state.playlists.length > 300) state.playlists.length = 300;
  return pl;
}

/** Rename a custom playlist. Imported playlists keep their source title. */
export function renamePlaylist(state, playlistId, title) {
  if (!state || !playlistId) return false;
  const pl = (state.playlists || []).find((p) => p && p.id === playlistId);
  if (!pl || (pl.source && pl.source !== 'custom')) return false;
  const name = String(title ?? '').replace(/\s+/g, ' ').trim().slice(0, 100);
  if (!name) return false;
  pl.title = name;
  return true;
}

/**
 * Add a track to a playlist. The track object is written to catalog even when
 * it came from online search, so the playlist can play it after reload/sync.
 */
export function addTrackToPlaylist(state, playlistId, track) {
  if (!state || !playlistId || !track || !track.id) return false;
  const pl = (state.playlists || []).find((p) => p && p.id === playlistId);
  if (!pl || playlistId === '_fav') return false;
  if (!Array.isArray(pl.trackIds)) pl.trackIds = [];
  const id = String(track.id);
  if (pl.trackIds.includes(id)) return false;
  if (pl.trackIds.length >= 5000) return false;
  addCatalogTrack(state, track);
  pl.trackIds.push(id);
  return true;
}

/** Remove one track from one playlist, pruning an unreferenced catalog copy. */
export function removeTrackFromPlaylist(state, playlistId, trackId, { removeOrphans = true } = {}) {
  const empty = { removed: false, removedTrackIds: [] };
  if (!state || !playlistId || !trackId || playlistId === '_fav') return empty;
  const pl = (state.playlists || []).find((p) => p && p.id === playlistId);
  if (!pl || !Array.isArray(pl.trackIds)) return empty;
  const id = String(trackId);
  const before = pl.trackIds.length;
  pl.trackIds = pl.trackIds.filter((x) => String(x) !== id);
  if (pl.trackIds.length === before) return empty;
  const removedTrackIds = [];
  if (removeOrphans) {
    const referenced = new Set();
    for (const p of state.playlists || []) {
      for (const tid of (p && p.trackIds) || []) referenced.add(String(tid));
    }
    for (const tid of state.favorites || []) referenced.add(String(tid));
    for (const t of state.onlineFavorites || []) if (t && t.id) referenced.add(String(t.id));
    if (!referenced.has(id) && state.catalog && state.catalog[id]) {
      deleteTrack(state, id);
      removedTrackIds.push(id);
    }
  }
  return { removed: true, removedTrackIds };
}

/** Merge an import result: tracks + playlists replace same-source entries. */
export function mergeImport(state, { tracks = [], playlists = [] } = {}) {
  for (const t of tracks) addCatalogTrack(state, t);
  for (const p of playlists) upsertPlaylist(state, p);
  // Drop tracks that disappeared from a re-imported playlist? Keep local catalog
  // intact: favorites and other playlists may still reference them.
}

export function toggleFavorite(state, track) {
  if (!track || !track.id) return false;
  if (!Array.isArray(state.onlineFavorites)) state.onlineFavorites = [];
  const onlineId = onlineTrackId(track);
  if (onlineId) {
    // Online search results never enter the local catalog / wave pool; they
    // live in onlineFavorites with their provider id intact.
    const i = state.onlineFavorites.findIndex((t) => t && t.id === onlineId);
    if (i >= 0) {
      state.onlineFavorites.splice(i, 1);
      return false;
    }
    state.onlineFavorites.unshift({
      ...track,
      id: onlineId,
      sourceKey: String(track.sourceKey || track.providerId),
    });
    return true;
  }
  addCatalogTrack(state, track);
  const i = state.favorites.indexOf(track.id);
  if (i >= 0) {
    state.favorites.splice(i, 1);
    return false;
  }
  state.favorites.unshift(track.id);
  return true;
}

export function isFavorite(state, id) {
  if (!id) return false;
  if (Array.isArray(state.favorites) && state.favorites.includes(id)) return true;
  return Array.isArray(state.onlineFavorites) && state.onlineFavorites.some((t) => t && t.id === id);
}

/** Mixed favorites list: catalog favorites in order, then online favorites. */
export function favoriteTracks(state) {
  const out = [];
  const seen = new Set();
  for (const id of state.favorites || []) {
    const t = state.catalog && state.catalog[id];
    if (t && !seen.has(t.id || id)) {
      out.push(t);
      seen.add(t.id || id);
    }
  }
  for (const t of state.onlineFavorites || []) {
    if (t && t.id && !seen.has(t.id)) {
      out.push(t);
      seen.add(t.id);
    }
  }
  return out;
}

export function getTrackById(state, id) {
  if (!id) return null;
  if (state.catalog && state.catalog[id]) return state.catalog[id];
  return (state.onlineFavorites || []).find((t) => t && t.id === id) || null;
}

export function getSourcePref(state, id) {
  const pref = state.sourcePrefs && state.sourcePrefs[id];
  return pref === 'soundcloud' || pref === 'youtube' ? pref : '';
}

export function setSourcePref(state, id, provider) {
  if (!state.sourcePrefs || typeof state.sourcePrefs !== 'object') state.sourcePrefs = {};
  if (provider === 'soundcloud' || provider === 'youtube') state.sourcePrefs[id] = provider;
  else delete state.sourcePrefs[id];
  // Mirror Windows CatalogStore.setSourcePref: changing the preference drops
  // the cached match so the next resolve starts from the chosen source.
  delete state.sourceMap[id];
}

const HISTORY_TRACK_FIELDS = [
  'source',
  'sourceKey',
  'providerId',
  'title',
  'artist',
  'album',
  'durationMs',
  'cover',
  'permalink',
];

function compactHistoryTrack(track) {
  if (!track || !track.id) return null;
  const out = { id: String(track.id) };
  for (const key of HISTORY_TRACK_FIELDS) {
    if (track[key] !== undefined && track[key] !== null && track[key] !== '') out[key] = track[key];
  }
  return out;
}

/** Record a started track at the top of listening history (deduped by id). */
export function pushHistory(state, track, now = Date.now()) {
  if (!state || !track || !track.id) return;
  const snapshot = compactHistoryTrack(track);
  if (!snapshot) return;
  if (!Array.isArray(state.history)) state.history = [];
  const id = snapshot.id;
  state.history = state.history.filter((e) => e && e.id !== id);
  state.history.unshift({ id, playedAt: Number(now) || Date.now(), track: snapshot });
  if (state.history.length > HISTORY_MAX) state.history.length = HISTORY_MAX;
}

/**
 * Newest-first listening history resolved against the live catalog so edits
 * (title/cover/source preference) show up; online history entries fall back to
 * their stored snapshot and remain playable.
 */
export function historyTracks(state, limit = 50) {
  const max = Math.max(0, Math.min(HISTORY_MAX, Number(limit) || HISTORY_MAX));
  const out = [];
  const seen = new Set();
  const list = state && Array.isArray(state.history) ? state.history : [];
  for (const entry of list) {
    if (!entry || !entry.id || seen.has(entry.id)) continue;
    const id = String(entry.id);
    const live = getTrackById(state, id);
    const snap = entry.track && entry.track.id ? entry.track : null;
    const track = live || snap;
    if (!track) continue;
    seen.add(id);
    out.push(track);
    if (out.length >= max) break;
  }
  return out;
}

function dropHistory(state, id) {
  if (!state || !Array.isArray(state.history)) return;
  state.history = state.history.filter((e) => !e || e.id !== id);
}

export function bumpStats(state, id, field, delta = 1) {
  if (!id) return;
  const st = state.waveStats[id] || { plays: 0, completions: 0, skips: 0, dislikes: 0, lastPlayedAt: 0 };
  st[field] = (Number(st[field]) || 0) + delta;
  state.waveStats[id] = st;
}

/**
 * Merge externally recommended tracks (VK audio.getRecommendations / Yandex
 * rotor wave) into the catalog and mark them as wavePool entries. Metadata
 * only — playback still resolves through SoundCloud/YouTube like any catalog
 * track. Old pool entries are pruned so localStorage stays bounded.
 */
export function addWavePoolTracks(state, tracks = [], source = 'wave') {
  if (!state || typeof state !== 'object') return { added: 0, existing: 0 };
  if (!state.catalog || typeof state.catalog !== 'object') state.catalog = {};
  if (!state.wavePool || typeof state.wavePool !== 'object') state.wavePool = {};
  const now = Date.now();
  let added = 0;
  let existing = 0;
  for (const t of tracks || []) {
    if (!t || !t.id) continue;
    const id = String(t.id);
    const prev = state.catalog[id];
    if (prev) {
      existing++;
      state.catalog[id] = {
        ...prev,
        ...t,
        id,
        metrics: { ...((prev && prev.metrics) || {}), ...((t && t.metrics) || {}) },
      };
    } else {
      added++;
      state.catalog[id] = { ...t, id, importedAt: t.importedAt || now };
    }
    state.wavePool[id] = {
      source: (t.metrics && t.metrics.recommended) || source,
      addedAt: (state.wavePool[id] && state.wavePool[id].addedAt) || now,
    };
  }
  const MAX_POOL = 600;
  const poolIds = Object.keys(state.wavePool);
  if (poolIds.length > MAX_POOL) {
    poolIds.sort((a, b) => ((state.wavePool[a] && state.wavePool[a].addedAt) || 0) - ((state.wavePool[b] && state.wavePool[b].addedAt) || 0));
    for (const id of poolIds.slice(0, poolIds.length - MAX_POOL)) {
      delete state.wavePool[id];
      const referenced =
        (state.favorites || []).includes(id) ||
        (state.playlists || []).some((p) => p && Array.isArray(p.trackIds) && p.trackIds.includes(id));
      if (!referenced) {
        delete state.catalog[id];
        if (state.waveStats) delete state.waveStats[id];
        if (state.sourceMap) delete state.sourceMap[id];
      }
    }
  }
  return { added, existing };
}

/**
 * Remove a track everywhere: catalog, favorites, every playlist, cached
 * matches, source preference and wave stats. Online favorites are removed by
 * id as well so the same call handles search results if needed.
 */
export function deleteTrack(state, trackId) {
  if (!state || !trackId) return false;
  const id = String(trackId);
  let existed = false;
  const online = Array.isArray(state.onlineFavorites) ? state.onlineFavorites : [];
  const onlineIdx = online.findIndex((t) => t && t.id === id);
  if (onlineIdx >= 0) {
    online.splice(onlineIdx, 1);
    existed = true;
  }
  if (state.catalog && state.catalog[id]) {
    delete state.catalog[id];
    existed = true;
  }
  if (Array.isArray(state.favorites)) state.favorites = state.favorites.filter((x) => x !== id);
  if (Array.isArray(state.playlists)) {
    for (const pl of state.playlists) {
      if (pl && Array.isArray(pl.trackIds)) {
        pl.trackIds = pl.trackIds.filter((x) => x !== id);
      }
    }
  }
  if (state.sourceMap) delete state.sourceMap[id];
  if (state.sourcePrefs) delete state.sourcePrefs[id];
  if (state.waveStats) delete state.waveStats[id];
  if (state.wavePool) delete state.wavePool[id];
  if (Array.isArray(state.waveDisliked)) state.waveDisliked = state.waveDisliked.filter((x) => x !== id);
  dropHistory(state, id);
  return existed;
}

/**
 * Delete an imported playlist. Tracks that no longer belong to any other
 * playlist and are not in favorites are removed from the catalog too.
 * Returns the removed track ids so the UI can drop them from the queue.
 */
export function deletePlaylist(state, playlistId, { removeOrphans = true } = {}) {
  const empty = { removed: false, removedTrackIds: [] };
  if (!state || !playlistId || playlistId === '_fav') return empty;
  const list = Array.isArray(state.playlists) ? state.playlists : [];
  const idx = list.findIndex((p) => p && p.id === playlistId);
  if (idx < 0) return empty;
  const pl = list[idx];
  const ids = Array.isArray(pl.trackIds) ? pl.trackIds.slice() : [];
  list.splice(idx, 1);
  const removedTrackIds = [];
  if (removeOrphans) {
    const referenced = new Set();
    for (const p of list) {
      for (const id of (p && p.trackIds) || []) referenced.add(id);
    }
    for (const id of state.favorites || []) referenced.add(id);
    for (const t of state.onlineFavorites || []) if (t && t.id) referenced.add(t.id);
    for (const id of ids) {
      if (!referenced.has(id) && state.catalog && state.catalog[id]) {
        deleteTrack(state, id);
        removedTrackIds.push(id);
      }
    }
  }
  return { removed: true, removedTrackIds };
}

/** Drop catalog tracks that are not referenced by a playlist or favorites. */
export function pruneUnreferencedTracks(state) {
  const removed = [];
  const referenced = new Set();
  for (const p of state.playlists || []) {
    for (const id of (p && p.trackIds) || []) referenced.add(id);
  }
  for (const id of state.favorites || []) referenced.add(id);
  for (const t of state.onlineFavorites || []) if (t && t.id) referenced.add(t.id);
  for (const id of Object.keys(state.catalog || {})) {
    if (!referenced.has(id)) {
      deleteTrack(state, id);
      removed.push(id);
    }
  }
  return removed;
}

/* ------------------------------------------------------------------ */
/*  Cloud account sync snapshot (js/account.js + worker/accounts.js)   */
/* ------------------------------------------------------------------ */

// Device-local settings (proxy URL) and auth secrets (VK cookies/tokens,
// Yandex tokens) are intentionally absent from this list and never leave
// localStorage.
export const SYNC_CONFIG_KEYS = [
  'volume',
  'repeat',
  'shuffle',
  'waveMode',
  'waveLang',
  'waveGenres',
  'waveMoods',
  'waveEras',
  'waveHideExplicit',
  'waveHideRemixes',
  'waveMaxDuration',
  'waveSources',
];

/** Build the library snapshot uploaded to the account worker. */
export function buildSyncData(state) {
  const s = state || {};
  const config = {};
  if (s.config && typeof s.config === 'object') {
    for (const key of SYNC_CONFIG_KEYS) {
      if (s.config[key] !== undefined) config[key] = s.config[key];
    }
  }
  return {
    v: 1,
    catalog: s.catalog && typeof s.catalog === 'object' ? s.catalog : {},
    playlists: Array.isArray(s.playlists) ? s.playlists : [],
    favorites: Array.isArray(s.favorites) ? s.favorites : [],
    onlineFavorites: Array.isArray(s.onlineFavorites) ? s.onlineFavorites : [],
    sourceMap: s.sourceMap && typeof s.sourceMap === 'object' ? s.sourceMap : {},
    sourcePrefs: s.sourcePrefs && typeof s.sourcePrefs === 'object' ? s.sourcePrefs : {},
    waveStats: s.waveStats && typeof s.waveStats === 'object' ? s.waveStats : {},
    wavePool: s.wavePool && typeof s.wavePool === 'object' ? s.wavePool : {},
    waveDisliked: Array.isArray(s.waveDisliked) ? s.waveDisliked : [],
    history: Array.isArray(s.history) ? s.history : [],
    config,
  };
}

/**
 * Apply a merged library snapshot from the account worker into local state,
 * preserving device-local config (proxy, VK/Yandex tokens).
 */
export function applySyncData(state, data) {
  if (!state || !data || typeof data !== 'object') return false;
  state.catalog = data.catalog && typeof data.catalog === 'object' ? data.catalog : {};
  state.playlists = Array.isArray(data.playlists) ? data.playlists : [];
  state.favorites = Array.isArray(data.favorites)
    ? data.favorites.filter((id) => typeof id === 'string')
    : [];
  state.onlineFavorites = Array.isArray(data.onlineFavorites)
    ? data.onlineFavorites.filter((t) => t && t.id)
    : [];
  state.sourceMap = data.sourceMap && typeof data.sourceMap === 'object' ? data.sourceMap : {};
  state.sourcePrefs = data.sourcePrefs && typeof data.sourcePrefs === 'object' ? data.sourcePrefs : {};
  state.waveStats = data.waveStats && typeof data.waveStats === 'object' ? data.waveStats : {};
  state.wavePool = data.wavePool && typeof data.wavePool === 'object' ? data.wavePool : {};
  state.waveDisliked = Array.isArray(data.waveDisliked)
    ? data.waveDisliked.filter((id) => typeof id === 'string')
    : [];
  state.history = Array.isArray(data.history)
    ? data.history.filter((e) => e && e.id && e.track && typeof e.track === 'object').slice(0, HISTORY_MAX)
    : [];
  const syncConfig = data.config && typeof data.config === 'object' ? data.config : {};
  const nextConfig = { ...(state.config || {}) };
  for (const key of SYNC_CONFIG_KEYS) {
    if (syncConfig[key] !== undefined) nextConfig[key] = syncConfig[key];
  }
  nextConfig.repeat = normalizeRepeat(nextConfig.repeat);
  nextConfig.shuffle = !!nextConfig.shuffle;
  for (const key of ['waveGenres', 'waveMoods', 'waveEras', 'waveSources']) {
    nextConfig[key] = Array.isArray(nextConfig[key]) ? nextConfig[key].filter((s) => typeof s === 'string') : [];
  }
  state.config = nextConfig;
  return true;
}
