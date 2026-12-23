// Mirrors reconstructed-mobile/lib/services/resolver.dart (the Windows app's
// search and playback resolution rules): SoundCloud + YouTube searched in
// parallel with a 2-minute cache, and catalog tracks resolved through
// sourceMap -> SoundCloud (0.72) -> YouTube (0.70).
import { pickBest } from './score.js';

export const SC_THRESHOLD = 0.72;
export const YT_THRESHOLD = 0.7;
export const SEARCH_LIMIT = 20;
export const SEARCH_CACHE_TTL_MS = 120000;

export function isOnlineTrack(track) {
  return !!(
    track &&
    (track.source === 'soundcloud' || track.source === 'youtube') &&
    (track.sourceKey || track.providerId)
  );
}

export function createInternetSearch(api, { now = () => Date.now(), ttlMs = SEARCH_CACHE_TTL_MS, max = 40 } = {}) {
  const cache = new Map();
  return async function searchInternet(query, { limit = SEARCH_LIMIT } = {}) {
    const q = String(query || '')
      .replace(/\s+/g, ' ')
      .trim();
    if (q.length < 2) {
      return { query: q, soundcloud: [], youtube: [], errors: {}, ms: 0, cached: false };
    }
    const key = q.toLowerCase();
    const hit = cache.get(key);
    if (hit && now() - hit.at < ttlMs) {
      return { ...hit.data, cached: true, ms: 0 };
    }
    const started = now();
    const errors = {};
    const [scSettled, ytSettled] = await Promise.allSettled([api.scSearch(q, limit), api.ytSearch(q, limit)]);
    let soundcloud = [];
    let youtube = [];
    if (scSettled.status === 'fulfilled') {
      soundcloud = Array.isArray(scSettled.value) ? scSettled.value : [];
    } else {
      errors.soundcloud = errorText(scSettled.reason);
    }
    if (ytSettled.status === 'fulfilled') {
      youtube = Array.isArray(ytSettled.value) ? ytSettled.value : [];
    } else {
      errors.youtube = errorText(ytSettled.reason);
    }
    const result = {
      query: q,
      soundcloud,
      youtube,
      errors,
      ms: Math.max(0, now() - started),
      cached: false,
    };
    if (soundcloud.length || youtube.length) {
      cache.set(key, { data: result, at: now() });
      if (cache.size > max) cache.delete(cache.keys().next().value);
    }
    return result;
  };
}

function errorText(error) {
  if (!error) return 'неизвестная ошибка';
  return String(error.message || error);
}

function forcedSource(preferredSource) {
  return preferredSource === 'soundcloud' || preferredSource === 'youtube' ? preferredSource : '';
}

function sourceLabel(provider) {
  return provider === 'youtube' ? 'YouTube' : 'SoundCloud';
}

async function streamFor(api, provider, providerId) {
  if (provider === 'youtube') {
    return { ...api.ytStream(providerId), provider: 'youtube', providerId };
  }
  if (provider === 'soundcloud') {
    const stream = await api.scStream(providerId);
    return { ...stream, provider: 'soundcloud', providerId };
  }
  throw new Error(`неизвестный источник ${provider}`);
}

/**
 * Resolve a playable stream for either an online search result (direct) or a
 * catalog track (sourceMap -> SoundCloud -> YouTube, honouring sourcePrefs and
 * skipping providers that just failed).
 */
export async function resolveTrackStream(
  api,
  track,
  { sourceMap = {}, preferredSource = '', skip = [] } = {}
) {
  if (isOnlineTrack(track)) {
    const provider = track.source === 'youtube' ? 'youtube' : 'soundcloud';
    const providerId = String(track.sourceKey || track.providerId);
    const stream = await streamFor(api, provider, providerId);
    return {
      provider,
      providerId,
      score: 1,
      matchTitle: track.title || '',
      matchArtist: track.artist || '',
      stream,
      fromSourceMap: false,
    };
  }

  const result = await resolveCatalogTrack(api, track, { sourceMap, preferredSource, skip });
  return result;
}

export async function resolveCatalogTrack(
  api,
  track,
  { sourceMap = {}, preferredSource = '', skip = [] } = {}
) {
  const skipped = skip instanceof Set ? skip : new Set(skip || []);
  const forced = forcedSource(preferredSource);
  const errors = [];
  const cached = sourceMap[track.id];

  if (forced && skipped.has(forced)) {
    errors.push(`${forced}: ${sourceLabel(forced)} не сработал`);
  }

  if (cached && cached.providerId) {
    const cachedProvider =
      cached.provider === 'youtube' ? 'youtube' : cached.provider === 'soundcloud' ? 'soundcloud' : 'soundcloud';
    const cachedId = String(cached.providerId);
    if (!skipped.has(cachedProvider) && (!forced || cachedProvider === forced)) {
      try {
        const stream = await streamFor(api, cachedProvider, cachedId);
        return {
          provider: cachedProvider,
          providerId: cachedId,
          score: Number(cached.score) || 1,
          matchTitle: String(cached.matchTitle || ''),
          matchArtist: String(cached.matchArtist || ''),
          stream,
          fromSourceMap: true,
        };
      } catch (e) {
        errors.push(`${cachedProvider}: ${errorText(e)}`);
      }
    }
  }

  const q = `${track.artist || ''} ${track.title || ''}`.trim();
  if (q.length < 2) throw new Error('пустое название трека');

  if ((!forced || forced === 'soundcloud') && !skipped.has('soundcloud')) {
    try {
      const results = await api.scSearch(q, SEARCH_LIMIT);
      const { best, score } = pickBest(track, results, SC_THRESHOLD);
      if (best) {
        const providerId = String(best.providerId);
        const stream = await streamFor(api, 'soundcloud', providerId);
        return {
          provider: 'soundcloud',
          providerId,
          score,
          matchTitle: best.title || '',
          matchArtist: best.artist || '',
          stream,
          fromSourceMap: false,
        };
      }
      errors.push('soundcloud: нет совпадения');
    } catch (e) {
      errors.push(`soundcloud: ${errorText(e)}`);
    }
  }

  if ((!forced || forced === 'youtube') && !skipped.has('youtube')) {
    try {
      const results = await api.ytSearch(q, SEARCH_LIMIT);
      const { best, score } = pickBest(track, results, YT_THRESHOLD);
      if (best) {
        const providerId = String(best.providerId);
        const stream = await streamFor(api, 'youtube', providerId);
        return {
          provider: 'youtube',
          providerId,
          score,
          matchTitle: best.title || '',
          matchArtist: best.artist || '',
          stream,
          fromSourceMap: false,
        };
      }
      errors.push('youtube: нет совпадения');
    } catch (e) {
      errors.push(`youtube: ${errorText(e)}`);
    }
  }

  const message = forced
    ? `Трек не найден в выбранном источнике ${sourceLabel(forced)}${errors.length ? ` (${errors.join('; ')})` : ''}`
    : `Трек не найден в SoundCloud и YouTube${errors.length ? ` (${errors.join('; ')})` : ''}`;
  const err = new Error(message);
  err.providerErrors = errors;
  throw err;
}
