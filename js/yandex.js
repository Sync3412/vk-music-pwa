// Yandex Music is used strictly as a catalog/metadata source: playlists and likes
// are imported, stream URLs are never requested. Ported from the desktop app.

export class YandexError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'YandexError';
    this.status = status;
  }
}

export async function startDeviceAuth(api) {
  const data = await api.ymDevice();
  if (!data || !data.device_code) {
    throw new YandexError(`Яндекс OAuth: ${(data && (data.error_description || data.error)) || 'нет device_code'}`);
  }
  return {
    deviceCode: data.device_code,
    userCode: data.user_code,
    verificationUrl: data.verification_url || 'https://ya.ru/device',
    interval: Number(data.interval) || 5,
    expiresIn: Number(data.expires_in) || 300,
  };
}

export async function pollDeviceAuth(api, deviceCode) {
  let data = null;
  let fetchError = '';
  try {
    data = await api.ymToken(deviceCode);
  } catch (e) {
    fetchError = e && e.message ? e.message : String(e);
    data = null;
  }
  if (data && data.access_token) {
    return {
      pending: false,
      token: data.access_token,
      refreshToken: data.refresh_token || '',
      expiresIn: Number(data.expires_in) || 0,
    };
  }
  if (data && data.error === 'authorization_pending') return { pending: true };
  if (data && data.error === 'slow_down') return { pending: true, slowDown: true };
  const msg = (data && (data.error_description || (typeof data.error === 'string' && data.error))) || 'ошибка OAuth';
  throw new YandexError(`Яндекс OAuth: ${msg}${fetchError ? ` (${fetchError})` : ''}`);
}

export async function accountStatus(api, token) {
  const result = await api.ymApi(token, '/account/status');
  const acc = (result && result.account) || result || {};
  if (!acc.uid) throw new YandexError('Яндекс не вернул uid аккаунта');
  return { uid: acc.uid, name: acc.display_name || acc.login || `uid ${acc.uid}`, login: acc.login || '' };
}

export function coverUrl(uri) {
  if (!uri || typeof uri !== 'string') return '';
  let u = uri.replace('%%', '400x400');
  if (u.startsWith('//')) u = 'https:' + u;
  else if (!/^https?:\/\//.test(u)) u = 'https://' + u;
  return u;
}

export function parseTrack(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const tr = raw.track && typeof raw.track === 'object' ? raw.track : raw;
  if (tr.id === undefined || tr.id === null || !tr.title) return null;
  const artists = Array.isArray(tr.artists)
    ? tr.artists.map((a) => a && a.name).filter(Boolean).join(', ')
    : '';
  const albums = Array.isArray(tr.albums) ? tr.albums : [];
  const cover = tr.cover_uri || (albums[0] && albums[0].cover_uri) || '';
  const metrics = {};
  if (tr.chart && typeof tr.chart === 'object') {
    const pos = Number(tr.chart.position);
    if (Number.isFinite(pos) && pos > 0) metrics.chartPosition = pos;
    const listeners = Number(tr.chart.listeners);
    if (Number.isFinite(listeners) && listeners > 0) metrics.chartListeners = listeners;
  }
  if (tr.pub_date) {
    const ts = Date.parse(tr.pub_date);
    if (Number.isFinite(ts)) metrics.date = Math.floor(ts / 1000);
  }
  if (tr.explicit) metrics.explicit = true;
  const genreRaw = tr.genre || (albums[0] && albums[0].genre);
  if (typeof genreRaw === 'string' && genreRaw.trim()) metrics.genre = genreRaw.trim();
  const albumId = (albums[0] && albums[0].id) ?? tr.album_id;
  if (albumId !== undefined && albumId !== null && albumId !== '') metrics.yandexAlbumId = String(albumId);
  return {
    id: `ym:${tr.id}`,
    source: 'yandex',
    sourceKey: String(tr.id),
    title: String(tr.title).trim(),
    artist: artists || String(tr.artist || 'Неизвестный исполнитель'),
    album: (albums[0] && (albums[0].title || albums[0].name)) || '',
    durationMs: Number(tr.duration_ms) || 0,
    cover: coverUrl(cover),
    availableInSource: tr.available !== false,
    metrics,
  };
}

export async function fetchTracksByIds(api, token, ids) {
  const out = [];
  const unique = [...new Set(ids.map(String))];
  const requestBatch = async (batch) => {
    const form = new URLSearchParams();
    for (const id of batch) form.append('track-ids', id);
    const res = await api.ymApi(token, '/tracks', { method: 'POST', form });
    return Array.isArray(res) ? res : [];
  };
  for (let i = 0; i < unique.length; i += 40) {
    const chunk = unique.slice(i, i + 40);
    try {
      out.push(...(await requestBatch(chunk)));
    } catch {
      for (const id of chunk) {
        try {
          out.push(...(await requestBatch([id])));
        } catch {
          // Removed track: skip it, keep the rest of the playlist.
        }
      }
    }
  }
  return out;
}

export async function normalizeTracks(api, token, rawItems, log = () => {}) {
  const objects = [];
  const stringIds = [];
  for (const item of rawItems || []) {
    if (typeof item === 'string' || typeof item === 'number') stringIds.push(String(item));
    else if (item && typeof item === 'object') {
      const hasTrackData = item.title || (item.track && item.track.title);
      if (!hasTrackData && item.id !== undefined && item.id !== null) {
        const hasAlbum = item.album_id !== undefined && item.album_id !== null && item.album_id !== '';
        stringIds.push(hasAlbum ? `${item.id}:${item.album_id}` : String(item.id));
      } else objects.push(item);
    }
  }
  let fetched = [];
  if (stringIds.length) {
    const tFetch = Date.now();
    log(`Яндекс: ${stringIds.length} треков без метаданных, запрашиваю по id`);
    fetched = await fetchTracksByIds(api, token, stringIds);
    log(`Яндекс: метаданные по id получены за ${Date.now() - tFetch} мс (${fetched.length} из ${stringIds.length})`);
  }
  const tracks = [];
  const seen = new Set();
  for (const raw of [...objects, ...fetched]) {
    const t = parseTrack(raw);
    if (!t || seen.has(t.id)) continue;
    seen.add(t.id);
    tracks.push(t);
  }
  return tracks;
}

function extractSequence(sequence) {
  const direct = [];
  const ids = [];
  for (const item of Array.isArray(sequence) ? sequence : []) {
    if (!item || (item.type && item.type !== 'track')) continue;
    const tr = item.track;
    if (tr === undefined || tr === null) continue;
    if (typeof tr === 'string' || typeof tr === 'number') {
      ids.push(String(tr));
      continue;
    }
    if (typeof tr !== 'object') continue;
    if (tr.title) {
      direct.push(tr);
      continue;
    }
    if (tr.id !== undefined && tr.id !== null) {
      const albumId =
        tr.album_id !== undefined && tr.album_id !== null
          ? tr.album_id
          : Array.isArray(tr.albums) && tr.albums[0] && tr.albums[0].id;
      ids.push(albumId !== undefined && albumId !== null ? `${tr.id}:${albumId}` : String(tr.id));
    }
  }
  return { direct, ids };
}

const ROTOR_FEEDBACK_FROM = 'vkmu-pwa';

/** Yandex track id in Rotor's `trackId:albumId` feedback format. */
export function rotorTrackId(track) {
  if (!track) return '';
  const raw = String(track.sourceKey || '').trim() || (String(track.id || '').startsWith('ym:') ? String(track.id).slice(3) : '');
  if (!raw) return '';
  const album = String((track.metrics && track.metrics.yandexAlbumId) || '').trim();
  return album ? `${raw}:${album}` : raw;
}

function rotorSessionOf(res) {
  if (!res || typeof res !== 'object') return null;
  const sessionId = res.radioSessionId || res.sessionId || '';
  if (!sessionId) return null;
  return { sessionId: String(sessionId), batchId: String(res.batchId || '') };
}

/**
 * Yandex "Моя волна": request the user's onyourwave rotor session and take
 * track metadata only. Stream URLs are never requested. Falls back to the
 * station endpoint for API versions where /rotor/session/new is unavailable.
 * Returns the batch together with its Rotor session so the app can send
 * like/skip/finish feedback back into the station.
 */
export async function fetchWaveSession(api, token, { limit = 30 } = {}) {
  const cap = Math.max(1, Math.min(100, Number(limit) || 30));
  let sequence = null;
  let session = null;
  let lastError = null;
  const attempts = [
    () =>
      api.ymApi(token, '/rotor/session/new', {
        method: 'POST',
        body: { seeds: ['user:onyourwave'], includeTracksInResponse: true },
      }),
    () => api.ymApi(token, '/rotor/station/user:onyourwave/tracks?settings2=true'),
  ];
  for (const call of attempts) {
    try {
      const res = await call();
      if (res && Array.isArray(res.sequence) && res.sequence.length) {
        sequence = res.sequence;
        session = rotorSessionOf(res);
        break;
      }
    } catch (e) {
      lastError = e;
    }
  }
  if (!sequence) {
    if (lastError) throw lastError;
    return { tracks: [], session: null };
  }
  const { direct, ids } = extractSequence(sequence);
  const out = [];
  const seen = new Set();
  const add = (t) => {
    if (!t || seen.has(t.id)) return;
    seen.add(t.id);
    out.push({ ...t, metrics: { ...(t.metrics || {}), recommended: 'yandex-wave' } });
  };
  for (const raw of direct) add(parseTrack(raw));
  if (ids.length && out.length < cap) {
    try {
      const fetched = await fetchTracksByIds(api, token, ids.slice(0, cap));
      for (const raw of fetched) add(parseTrack(raw));
    } catch {
      // Only direct tracks made it into the response.
    }
  }
  return { tracks: out.slice(0, cap), session };
}

export async function fetchWaveTracks(api, token, opts = {}) {
  const { tracks } = await fetchWaveSession(api, token, opts);
  return tracks;
}

/**
 * Rotor feedback: trackStarted / trackFinished / skip / like / unlike.
 * Mirrors the desktop clients' `/rotor/session/{id}/feedback` payload. Errors
 * are thrown for the caller to swallow: wave playback must never depend on it.
 */
export async function sendRotorFeedback(
  api,
  token,
  session,
  { type, trackId = '', playedSeconds = 0, trackLengthSeconds = 0, timestamp = new Date().toISOString() } = {}
) {
  if (!api || !token || !session || !session.sessionId || !type) return false;
  const event = { timestamp: String(timestamp), type: String(type), from: ROTOR_FEEDBACK_FROM };
  if (trackId) event.trackId = String(trackId);
  const played = Number(playedSeconds);
  if (Number.isFinite(played) && played > 0) event.totalPlayedSeconds = Math.round(played * 1000) / 1000;
  const len = Number(trackLengthSeconds);
  if (Number.isFinite(len) && len > 0) event.trackLengthSeconds = Math.round(len * 1000) / 1000;
  const body = { from: ROTOR_FEEDBACK_FROM, batchId: String(session.batchId || ''), event };
  await api.ymApi(token, `/rotor/session/${encodeURIComponent(session.sessionId)}/feedback`, {
    method: 'POST',
    body,
  });
  return true;
}

export async function importYandex(api, token, log = () => {}) {
  const status = await accountStatus(api, token);
  const uid = status.uid;
  const trackMap = new Map();
  const playlists = [];
  const addPlaylist = (id, title, tracks, cover = '', opts = {}) => {
    if (!tracks.length) return;
    const merged = tracks.map((t) => {
      const prev = trackMap.get(t.id);
      const m = { ...((prev && prev.metrics) || {}), ...((t && t.metrics) || {}) };
      if (opts.sourceLiked) m.sourceLiked = true;
      if (opts.likes) m.playlistLikes = Math.max(Number(m.playlistLikes) || 0, Number(opts.likes) || 0);
      if (opts.plays) m.playlistPlays = Math.max(Number(m.playlistPlays) || 0, Number(opts.plays) || 0);
      return { ...(prev || {}), ...t, metrics: m };
    });
    for (const t of merged) trackMap.set(t.id, t);
    playlists.push({ id, source: 'yandex', sourceId: id, title, cover, trackIds: merged.map((t) => t.id) });
  };

  try {
    const tLikes = Date.now();
    const likes = await api.ymApi(token, `/users/${uid}/likes/tracks`);
    const raw = (likes && likes.library && likes.library.tracks) || (likes && likes.tracks) || (Array.isArray(likes) ? likes : []);
    const tracks = await normalizeTracks(api, token, raw, log);
    addPlaylist(`ym:liked:${uid}`, 'Яндекс — Мне нравится', tracks, tracks.find((t) => t.cover)?.cover || '', { sourceLiked: true });
    log(`Яндекс: ${tracks.length} треков в «Мне нравится» за ${Date.now() - tLikes} мс`);
  } catch (e) {
    log(`Яндекс likes: ${e.message}`);
  }

  let list = [];
  try {
    const tList = Date.now();
    const res = await api.ymApi(token, `/users/${uid}/playlists/list`);
    list = Array.isArray(res) ? res : (res && (res.playlists || res.items)) || [];
    log(`Яндекс: ${list.length} плейлистов за ${Date.now() - tList} мс`);
  } catch (e) {
    log(`Яндекс playlists/list: ${e.message}`);
  }

  let processed = 0;
  for (const p of list) {
    if (processed >= 80) break;
    if (!p || p.kind === undefined || p.kind === null) continue;
    const tPl = Date.now();
    try {
      const detail = await api.ymApi(token, `/users/${uid}/playlists/${encodeURIComponent(p.kind)}`);
      const rawItems = (detail && detail.tracks) || [];
      const tracks = await normalizeTracks(api, token, rawItems, log);
      if (!tracks.length) continue;
      processed++;
      log(`Яндекс плейлист «${(detail && detail.title) || p.title || p.kind}»: ${tracks.length} треков за ${Date.now() - tPl} мс`);
      const cover = coverUrl((detail && detail.cover && detail.cover.uri) || (p.cover && p.cover.uri) || '') || tracks.find((t) => t.cover)?.cover || '';
      const plays = Number((detail && detail.play_counter && detail.play_counter.value) || (p && p.play_counter && p.play_counter.value)) || 0;
      const likesCount = Number((detail && detail.likes_count) || (p && p.likes_count)) || 0;
      addPlaylist(`ym:${uid}:${p.kind}`, `Яндекс — ${(detail && detail.title) || p.title || 'Плейлист'}`, tracks, cover, { plays, likes: likesCount });
    } catch (e) {
      log(`Яндекс плейлист «${p.title || p.kind}»: ${e.message} (${Date.now() - tPl} мс)`);
    }
  }

  if (!playlists.length) {
    throw new YandexError('Яндекс не вернул ни одного трека. Проверьте, что аккаунт подтверждён и в нём есть плейлисты.');
  }
  return { profile: { id: uid, name: status.name, login: status.login }, playlists, tracks: [...trackMap.values()] };
}
