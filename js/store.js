const KEY = 'vkmu_pwa_v1';

const DEFAULTS = {
  v: 1,
  catalog: {}, // id -> track
  playlists: [], // { id, title, source, cover, trackIds: [] }
  favorites: [], // track ids
  sourceMap: {}, // trackId -> { provider, providerId, score, matchTitle, matchArtist, at }
  sourcePrefs: {}, // trackId -> 'soundcloud' | 'youtube' (catalog tracks only)
  waveStats: {}, // trackId -> { plays, completions, skips, lastPlayedAt }
  config: {
    proxy: '',
    volume: 1,
    yandexToken: '',
    yandexRefresh: '',
    yandexUid: '',
    yandexName: '',
    vkToken: '',
    vkP: '',
    vkRemixsid: '',
    vkRemixnsid: '',
    vkUid: '',
    vkName: '',
    vkExpiresAt: 0,
  },
};

export function defaultState() {
  return JSON.parse(JSON.stringify(DEFAULTS));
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
      favorites: Array.isArray(parsed.favorites) ? parsed.favorites : [],
      sourceMap: parsed.sourceMap && typeof parsed.sourceMap === 'object' ? parsed.sourceMap : {},
      sourcePrefs: parsed.sourcePrefs && typeof parsed.sourcePrefs === 'object' ? parsed.sourcePrefs : {},
      waveStats: parsed.waveStats && typeof parsed.waveStats === 'object' ? parsed.waveStats : {},
      config: { ...base.config, ...(parsed.config || {}) },
    };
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

/** Merge an import result: tracks + playlists replace same-source entries. */
export function mergeImport(state, { tracks = [], playlists = [] } = {}) {
  for (const t of tracks) addCatalogTrack(state, t);
  for (const p of playlists) upsertPlaylist(state, p);
  // Drop tracks that disappeared from a re-imported playlist? Keep local catalog
  // intact: favorites and other playlists may still reference them.
}

export function toggleFavorite(state, track) {
  if (!track || !track.id) return false;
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
  return state.favorites.includes(id);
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

export function bumpStats(state, id, field, delta = 1) {
  if (!id) return;
  const st = state.waveStats[id] || { plays: 0, completions: 0, skips: 0, lastPlayedAt: 0 };
  st[field] = (Number(st[field]) || 0) + delta;
  state.waveStats[id] = st;
}
