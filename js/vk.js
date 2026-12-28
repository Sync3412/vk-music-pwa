// VK import: playlists and likes metadata only; VK stream URLs are discarded.
// The browser cannot read VK session cookies, so the token comes from the OAuth
// implicit flow of the Kate Mobile app (client 2685278). Implicit tokens of the
// web app 6287487 are rejected by VK (invalid access_token), while Kate Mobile
// tokens still unlock audio/catalog methods. The API side is adaptated in the
// proxy: it retries /vkkate/* and /vk/* with the matching User-Agent and
// version. parseVkTokenInput() accepts the full URL, a raw token or a web_token.

export const VK_CLIENT_ID = '2685278'; // Kate Mobile
export const VK_REDIRECT_URI = 'https://oauth.vk.com/blank.html';
export const VK_SCOPE = 'audio,offline';
export const VK_API_VERSION = '5.131';

/**
 * Accept two pasted cookie values (p and remixsid), with or without their
 * "name=" prefix, or one whole "p=...; remixsid=..." Cookie header in either box.
 * @returns {{p:string, remixsid:string, remixnsid:string}}
 */
export function normalizeVkCookies(pRaw, remixRaw, nsidRaw = '') {
  const all = [pRaw, remixRaw, nsidRaw].map((x) => String(x ?? '').trim()).join('; ');
  const grab = (name) => {
    const m = all.match(new RegExp(`(?:^|[;\\s])${name}=([^;\\s]+)`));
    return m ? m[1] : '';
  };
  const clean = (raw, name) => {
    const s = String(raw ?? '').trim().replace(/^["']|["']$/g, '');
    if (!s) return grab(name);
    if (new RegExp(`(?:^|[;\\s])${name}=`).test(s)) return grab(name);
    if (/^[a-zA-Z0-9_]+=/.test(s) || s.includes(';')) {
      const only = s.split(';')[0].trim();
      return only.startsWith(`${name}=`) ? only.slice(name.length + 1) : '';
    }
    return s;
  };
  return {
    p: clean(pRaw, 'p'),
    remixsid: clean(remixRaw, 'remixsid'),
    remixnsid: clean(nsidRaw, 'remixnsid') || grab('remixnsid'),
  };
}

export function vkAuthUrl() {
  const qs = new URLSearchParams({
    client_id: VK_CLIENT_ID,
    scope: VK_SCOPE,
    redirect_uri: VK_REDIRECT_URI,
    response_type: 'token',
    display: 'page',
    revoke: '1',
    v: VK_API_VERSION,
  });
  return `https://oauth.vk.com/authorize?${qs.toString()}`;
}

/** Extract token/expiry/user from a pasted blank.html URL or raw token. Returns null if nothing plausible. */
export function parseVkTokenInput(input) {
  const raw = String(input ?? '').trim();
  if (!raw) return null;
  const m = raw.match(/access_token=([^&#\s]+)/);
  if (m) {
    let token = m[1];
    try {
      token = decodeURIComponent(token);
    } catch {
      // keep raw percent-encoded form; VK tokens are URL-safe anyway
    }
    if (token.length < 10) return null;
    const exp = raw.match(/expires_in=(\d+)/);
    const uid = raw.match(/user_id=(\d+)/);
    return {
      token,
      expiresIn: exp ? Number(exp[1]) : 0,
      userId: uid ? uid[1] : '',
    };
  }
  if (!/\s/.test(raw) && raw.length >= 20) return { token: raw, expiresIn: 0, userId: '' };
  return null;
}

export class VkError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'VkError';
    this.code = code;
  }
}

function pickCover(obj) {
  if (!obj) return '';
  const candidates = [
    obj.thumb && obj.thumb.photo_600, obj.thumb && obj.thumb.photo_300,
    obj.album && obj.album.thumb && obj.album.thumb.photo_600,
    obj.album && obj.album.thumb && obj.album.thumb.photo_300,
    obj.album && obj.album.thumb && obj.album.thumb.photo_1200,
    obj.photo && obj.photo.photo_600, obj.photo && obj.photo.photo_300,
    Array.isArray(obj.thumbs) && obj.thumbs[0] && obj.thumbs[0].photo_600,
    Array.isArray(obj.thumbs) && obj.thumbs[0] && obj.thumbs[0].photo_300,
    obj.photo_600, obj.photo_300,
  ];
  const found = candidates.find((u) => typeof u === 'string' && u.length > 10);
  return found ? found.replace(/^http:\/\//, 'https://') : '';
}

export function parseAudio(a) {
  if (!a || typeof a !== 'object') return null;
  const ownerId = a.owner_id ?? a.ownerId ?? 0;
  const id = a.id ?? a.audio_id;
  if (id === undefined || id === null) return null;
  const title = String(a.title || a.name || '').trim();
  if (!title) return null;
  let artist = '';
  if (Array.isArray(a.main_artists) && a.main_artists.length) {
    artist = a.main_artists.map((x) => x && x.name).filter(Boolean).join(', ');
  }
  if (!artist) artist = String(a.artist || a.performer || '').trim();
  const album = (a.album && (a.album.title || a.album.name)) || '';
  const metrics = {};
  if (a.like) metrics.sourceLiked = true;
  if (Number(a.date)) metrics.date = Number(a.date);
  if (a.genre_id !== undefined && a.genre_id !== null) metrics.genreId = Number(a.genre_id) || 0;
  if (a.is_explicit) metrics.explicit = true;
  // Social / popularity signals for the wave's VK social layer. Every field is
  // optional: absent fields simply leave the metric unset.
  const metricNumber = (raw) => {
    const n = Number(raw && typeof raw === 'object' ? raw.count ?? raw.value : raw);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const likesCount = metricNumber(a.likes);
  if (likesCount > 0) metrics.likesCount = likesCount;
  const listens = metricNumber(a.listens ?? a.plays);
  if (listens > 0) metrics.listens = listens;
  const reposts = metricNumber(a.reposts ?? a.shares ?? a.reposts_count);
  if (reposts > 0) metrics.reposts = reposts;
  const comments = metricNumber(a.comments ?? a.comments_count);
  if (comments > 0) metrics.comments = comments;
  const firstArtist = Array.isArray(a.main_artists) && a.main_artists[0];
  if (firstArtist && firstArtist.id !== undefined && firstArtist.id !== null) metrics.vkArtistId = String(firstArtist.id);
  if (firstArtist) {
    const artistListeners = metricNumber(firstArtist.listeners ?? firstArtist.followers ?? firstArtist.listens);
    if (artistListeners > 0) metrics.artistListeners = artistListeners;
    const artistCore = Number(firstArtist.core_listeners ?? firstArtist.coreListeners ?? firstArtist.core);
    if (Number.isFinite(artistCore) && artistCore > 0) metrics.artistCore = Math.min(1, artistCore);
  }
  const albumId = a.album && typeof a.album === 'object' ? a.album.id : a.album_id;
  if (albumId !== undefined && albumId !== null && albumId !== '') metrics.vkAlbumId = String(albumId);
  const albumYear = Number(a.album && typeof a.album === 'object' ? a.album.year : a.year);
  if (Number.isFinite(albumYear) && albumYear > 1900) metrics.year = albumYear;
  for (const key of ['friendListeners', 'friendLikes', 'communityPlays', 'communityFollowers', 'artistListeners', 'artistCore']) {
    const n = Number(a[key]);
    if (Number.isFinite(n) && n > 0) metrics[key] = key === 'artistCore' ? Math.min(1, n) : n;
  }
  for (const key of ['chartPosition', 'chartListeners', 'playlistPlays', 'playlistFollowers', 'playlistLikes']) {
    const n = metricNumber(a[key]);
    if (n > 0) metrics[key] = n;
  }
  if (a.has_lyrics === true || a.hasLyrics === true || a.lyrics === true) metrics.hasLyrics = true;
  if (a.is_hq === true || a.hq === true || a.isHq === true) metrics.hq = true;
  return {
    id: `vk:${ownerId}:${id}`,
    source: 'vk',
    sourceKey: `${ownerId}_${id}`,
    title,
    artist: artist || 'Неизвестный исполнитель',
    album: String(album || ''),
    durationMs: Math.max(0, Number(a.duration) || 0) * 1000,
    cover: pickCover(a),
    availableInSource: !!a.url,
    metrics,
  };
}

function parseAudioItems(items) {
  const out = [];
  const seen = new Set();
  for (const item of items || []) {
    const t = parseAudio(item);
    if (!t || seen.has(t.id)) continue;
    seen.add(t.id);
    out.push(t);
  }
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchAudios(api, token, params, { pageSize = 200, maxItems = 6000 } = {}) {
  const all = [];
  const seen = new Set();
  let offset = 0;
  for (let page = 0; page < 200 && offset < maxItems; page++) {
    const pageParams = { ...params, count: pageSize, offset };
    let resp;
    try {
      resp = await api.vkCall(token, 'audio.get', pageParams);
    } catch (primaryError) {
      try {
        resp = await api.vkLegacyCall('audio.get', token, pageParams);
      } catch {
        if (offset === 0) throw primaryError;
        break;
      }
    }
    const items = Array.isArray(resp) ? resp : (resp && resp.items) || [];
    let added = 0;
    for (const item of items) {
      const t = parseAudio(item);
      if (!t || seen.has(t.id)) continue;
      seen.add(t.id);
      all.push(t);
      added++;
    }
    const total = resp && typeof resp.count === 'number' ? resp.count : null;
    if (!items.length || added === 0 || all.length >= maxItems) break;
    if (total !== null && all.length >= total) break;
    offset += items.length;
    await sleep(80);
  }
  return all;
}

async function fetchUserPlaylists(api, token, uid) {
  const all = [];
  const seen = new Set();
  let offset = 0;
  for (let page = 0; page < 5 && offset < 200; page++) {
    const resp = await api.vkCall(token, 'audio.getPlaylists', { owner_id: uid, count: 100, offset });
    const items = Array.isArray(resp) ? resp : (resp && resp.items) || [];
    if (!items.length) break;
    for (const p of items) {
      if (!p || p.id === undefined || p.owner_id === undefined) continue;
      const key = `${p.owner_id}:${p.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      all.push(p);
    }
    const total = resp && typeof resp.count === 'number' ? resp.count : null;
    if (all.length >= 200 || items.length < 100 || (total !== null && all.length >= total)) break;
    offset += items.length;
    await sleep(80);
  }
  return all;
}

async function fetchPlaylistAudios(api, token, playlist) {
  const base = { owner_id: playlist.owner_id, access_key: playlist.access_key || '' };
  const variants = [
    { ...base, playlist_id: playlist.id },
    { ...base, album_id: playlist.id },
  ];
  let lastError = null;
  for (const params of variants) {
    try {
      const tracks = await fetchAudios(api, token, params, { pageSize: 200, maxItems: 2000 });
      if (tracks.length) return tracks;
    } catch (e) {
      lastError = e;
    }
  }
  if (lastError) throw lastError;
  return [];
}

/**
 * VK "Моя волна": recommended tracks (metadata only; VK stream URLs are
 * dropped). The caller feeds the result into the wavePool. Works with cookies
 * (web_token via /vkweb) and with a legacy token (Kate/legacy profiles).
 */
export async function fetchRecommendations(api, token, userId, { count = 50, offset = 0, targetAudio = '' } = {}) {
  const params = {
    count: Math.max(1, Math.min(300, Number(count) || 50)),
    offset: Math.max(0, Number(offset) || 0),
  };
  if (userId !== undefined && userId !== null && userId !== '') params.user_id = userId;
  // VK Wave seeds recommendations with the track the listener is on or just
  // finished (`owner_id_audio_id`); without it VK falls back to generic recs.
  const seed = targetAudio && typeof targetAudio === 'object' ? targetAudio.sourceKey : targetAudio;
  const seedStr = String(seed || '').trim();
  if (/^-?\d+_\d+$/.test(seedStr)) params.target_audio = seedStr;
  let resp;
  try {
    resp = await api.vkCall(token, 'audio.getRecommendations', params);
  } catch (primaryError) {
    try {
      resp = await api.vkLegacyCall('audio.getRecommendations', token, params);
    } catch {
      throw primaryError;
    }
  }
  const items = Array.isArray(resp) ? resp : (resp && (resp.items || resp.audios)) || [];
  return parseAudioItems(items).map((t) => ({
    ...t,
    metrics: { ...(t.metrics || {}), recommended: 'vk' },
  }));
}

function extractMixItems(resp, depth = 0) {
  if (!resp || depth > 2) return [];
  if (Array.isArray(resp)) return resp;
  if (Array.isArray(resp.items)) return resp.items;
  if (Array.isArray(resp.audios)) return resp.audios;
  if (Array.isArray(resp.tracks)) return resp.tracks;
  if (resp.audio && typeof resp.audio === 'object') return [resp.audio];
  if (resp.track && typeof resp.track === 'object') return [resp.track];
  if (resp.mix) return extractMixItems(resp.mix, depth + 1);
  if (resp.catalog) return extractMixItems(resp.catalog, depth + 1);
  return [];
}

function unwrapMixItem(item) {
  if (!item || typeof item !== 'object') return null;
  if (item.id !== undefined && item.id !== null) return item;
  if (item.audio && typeof item.audio === 'object') return item.audio;
  if (item.track && typeof item.track === 'object') return item.track;
  return item;
}

/**
 * VK Mix ("Микс"): newer web clients expose audio.getMix, older or legacy
 * credentials may not. Any failure (unknown method, empty payload, network)
 * silently falls through to audio.getRecommendations, so callers get a usable
 * list or the same error fetchRecommendations would raise.
 */
export async function fetchMix(api, token, userId, { count = 50, offset = 0, targetAudio = '', mixId = '' } = {}) {
  const seed = targetAudio && typeof targetAudio === 'object' ? targetAudio.sourceKey : targetAudio;
  const seedStr = String(seed || '').trim();
  const params = {
    count: Math.max(1, Math.min(300, Number(count) || 50)),
    offset: Math.max(0, Number(offset) || 0),
  };
  if (userId !== undefined && userId !== null && userId !== '') params.user_id = userId;
  if (/^-?\d+_\d+$/.test(seedStr)) params.target_audio = seedStr;
  if (mixId) params.mix_id = String(mixId);
  try {
    let resp;
    try {
      resp = await api.vkCall(token, 'audio.getMix', params);
    } catch (primaryError) {
      resp = await api.vkLegacyCall('audio.getMix', token, params);
    }
    const items = extractMixItems(resp).map(unwrapMixItem).filter(Boolean);
    const tracks = parseAudioItems(items);
    if (tracks.length) {
      return tracks.map((t) => ({
        ...t,
        metrics: { ...(t.metrics || {}), recommended: 'vk-mix' },
      }));
    }
  } catch {
    // Fall through to recommendations; the caller never sees the mix failure.
  }
  return fetchRecommendations(api, token, userId, { count, offset, targetAudio });
}

export async function importVk(api, token, log = () => {}) {
  const users = await api.vkCall(token, 'users.get', { fields: 'photo_100' });
  const user = Array.isArray(users) ? users[0] : users;
  if (!user || !user.id) throw new VkError('VK не вернул профиль');
  const uid = user.id;
  const profileName = [user.first_name, user.last_name].filter(Boolean).join(' ') || `id${uid}`;

  const trackMap = new Map();
  const playlists = [];
  const addPlaylist = (id, title, tracks, cover = '', plMetrics = {}) => {
    if (!tracks.length) return;
    const merged = tracks.map((t) => {
      const prev = trackMap.get(t.id);
      const m = { ...((prev && prev.metrics) || {}), ...((t && t.metrics) || {}) };
      if (plMetrics.plays) m.playlistPlays = Math.max(Number(m.playlistPlays) || 0, Number(plMetrics.plays) || 0);
      if (plMetrics.followers) m.playlistFollowers = Math.max(Number(m.playlistFollowers) || 0, Number(plMetrics.followers) || 0);
      if (plMetrics.likes) m.playlistLikes = Math.max(Number(m.playlistLikes) || 0, Number(plMetrics.likes) || 0);
      return { ...(prev || {}), ...t, metrics: m };
    });
    for (const t of merged) trackMap.set(t.id, t);
    playlists.push({ id, source: 'vk', sourceId: id, title, cover, trackIds: merged.map((t) => t.id) });
  };

  let catalogResp = null;
  let catalogPlaylistsAdded = 0;
  try {
    const tCat = Date.now();
    catalogResp = await api.vkCall(token, 'catalog.getAudio', { need_blocks: '1' });
    log(`VK catalog.getAudio: ${Date.now() - tCat} мс`);
  } catch (e) {
    log(`VK catalog.getAudio: ${e.message}`);
  }

  if (catalogResp) {
    const recent = parseAudioItems(catalogResp.audios || []);
    addPlaylist(`vk:recent:${uid}`, 'VK — Недавние', recent, pickCover(recent[0] || {}));
    const meta = Array.isArray(catalogResp.playlists) ? catalogResp.playlists : [];
    log(`VK: ${recent.length} недавних, ${meta.length} плейлистов в каталоге`);
    let processed = 0;
    for (const p of meta) {
      if (processed >= 60) break;
      if (!p || p.id === undefined || p.owner_id === undefined) continue;
      const trackCount = Number(p.count || 0);
      if (trackCount === 0) continue;
      const tPl = Date.now();
      try {
        const tracks = await fetchPlaylistAudios(api, token, p);
        if (!tracks.length) continue;
        processed++;
        catalogPlaylistsAdded++;
        log(`VK плейлист «${p.title || p.id}»: ${tracks.length} треков за ${Date.now() - tPl} мс`);
        const cover = pickCover(p) || tracks.find((t) => t.cover)?.cover || '';
        addPlaylist(`vk:pl:${p.owner_id}:${p.id}`, `VK — ${p.title || 'Плейлист'}`, tracks, cover, {
          plays: Number(p.plays) || 0,
          followers: Number(p.followers) || 0,
          likes: Number(p.likes) || 0,
        });
      } catch (e) {
        log(`VK плейлист «${p.title || p.id}»: ${e.message} (${Date.now() - tPl} мс)`);
      }
    }
  }

  if (!catalogPlaylistsAdded) {
    // New music catalog is unavailable or returned no playlists for this token/profile —
    // pull the user's playlists directly via the classic audio method.
    try {
      const tPl = Date.now();
      const ownPlaylists = await fetchUserPlaylists(api, token, uid);
      log(`VK audio.getPlaylists: ${ownPlaylists.length} плейлистов за ${Date.now() - tPl} мс`);
      let processed = 0;
      for (const p of ownPlaylists) {
        if (processed >= 60) break;
        if (Number(p.id) === 0 || Number(p.count || 0) === 0) continue;
        const tOne = Date.now();
        try {
          const tracks = await fetchPlaylistAudios(api, token, p);
          if (!tracks.length) continue;
          processed++;
          const cover = pickCover(p) || tracks.find((t) => t.cover)?.cover || '';
          addPlaylist(`vk:pl:${p.owner_id}:${p.id}`, `VK — ${p.title || 'Плейлист'}`, tracks, cover, {
            plays: Number(p.plays) || 0,
            followers: Number(p.followers) || 0,
            likes: Number(p.likes) || 0,
          });
          log(`VK плейлист «${p.title || p.id}»: ${tracks.length} треков за ${Date.now() - tOne} мс`);
        } catch (e) {
          log(`VK плейлист «${p.title || p.id}»: ${e.message} (${Date.now() - tOne} мс)`);
        }
      }
    } catch (e) {
      log(`VK audio.getPlaylists: ${e.message}`);
    }
  }

  try {
    const tOwn = Date.now();
    const own = await fetchAudios(api, token, { owner_id: uid }, { pageSize: 200, maxItems: 6000 });
    log(`VK: моя музыка — ${own.length} треков за ${Date.now() - tOwn} мс`);
    addPlaylist(`vk:my:${uid}`, 'VK — Моя музыка', own, own.find((t) => t.cover)?.cover || '');
  } catch (e) {
    log(`VK audio.get: ${e.message}`);
  }

  if (!playlists.length) {
    throw new VkError('VK не вернул ни одного трека. Проверьте, что токен рабочий и в аккаунте есть музыка.');
  }
  return { profile: { id: uid, name: profileName, photo: user.photo_100 || '' }, playlists, tracks: [...trackMap.values()] };
}
