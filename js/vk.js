// VK import: playlists and likes metadata only; VK stream URLs are discarded.
// Ported from the desktop app. The browser cannot read VK session cookies, so the
// token comes from the OAuth implicit flow (client 6287487, same app the desktop API
// calls use): after "Allow" VK lands on oauth.vk.com/blank.html#access_token=... and
// the user pastes that URL back. parseVkTokenInput() accepts the full URL, a raw
// token, or the web_token string.

export const VK_CLIENT_ID = '6287487';
export const VK_REDIRECT_URI = 'https://oauth.vk.com/blank.html';
export const VK_SCOPE = 'audio,offline';

export function vkAuthUrl() {
  const qs = new URLSearchParams({
    client_id: VK_CLIENT_ID,
    scope: VK_SCOPE,
    redirect_uri: VK_REDIRECT_URI,
    response_type: 'token',
    display: 'page',
    v: '5.282',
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
