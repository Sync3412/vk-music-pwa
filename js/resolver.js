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

/** Interleave SoundCloud and YouTube results the way the Windows list does. */
export function interleaveResults(soundcloud = [], youtube = []) {
  const sc = Array.isArray(soundcloud) ? soundcloud : [];
  const yt = Array.isArray(youtube) ? youtube : [];
  const out = [];
  const count = Math.max(sc.length, yt.length);
  for (let i = 0; i < count; i++) {
    if (i < sc.length) out.push(sc[i]);
    if (i < yt.length) out.push(yt[i]);
  }
  return out;
}

export function createInternetSearch(
  api,
  { now = () => Date.now(), ttlMs = SEARCH_CACHE_TTL_MS, max = 60 } = {}
) {
  const cache = new Map();
  return async function searchInternet(query, { limit = SEARCH_LIMIT, onPartial = null } = {}) {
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
    const state = { soundcloud: [], youtube: [] };
    const snapshot = (partial) => ({
      query: q,
      soundcloud: state.soundcloud,
      youtube: state.youtube,
      errors: { ...errors },
      ms: Math.max(0, now() - started),
      cached: false,
      partial,
    });
    // Render the first provider that answers instead of blocking the list on
    // the slower one. A throwing UI callback must never break the search.
    const emitPartial = () => {
      if (typeof onPartial !== 'function') return;
      try {
        onPartial(snapshot(true));
      } catch {
        // ignored
      }
    };

    let scPromise;
    try {
      scPromise = Promise.resolve(api.scSearch(q, limit));
    } catch (e) {
      scPromise = Promise.reject(e);
    }
    let ytPromise;
    try {
      ytPromise = Promise.resolve(api.ytSearch(q, limit));
    } catch (e) {
      ytPromise = Promise.reject(e);
    }

    const scDone = scPromise.then(
      (value) => {
        state.soundcloud = Array.isArray(value) ? value : [];
        emitPartial();
        return state.soundcloud;
      },
      (error) => {
        errors.soundcloud = errorText(error);
        emitPartial();
        return [];
      }
    );
    const ytDone = ytPromise.then(
      (value) => {
        state.youtube = Array.isArray(value) ? value : [];
        emitPartial();
        return state.youtube;
      },
      (error) => {
        errors.youtube = errorText(error);
        emitPartial();
        return [];
      }
    );
    await Promise.all([scDone, ytDone]);

    const result = {
      query: q,
      soundcloud: state.soundcloud,
      youtube: state.youtube,
      errors,
      ms: Math.max(0, now() - started),
      cached: false,
    };
    if (result.soundcloud.length || result.youtube.length) {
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

function youtubeEmbedResult(track, providerId, extra = {}) {
  const id = String(providerId);
  return {
    provider: 'youtube',
    providerId: id,
    score: extra.score !== undefined ? extra.score : 1,
    matchTitle: extra.matchTitle !== undefined ? extra.matchTitle : track.title || '',
    matchArtist: extra.matchArtist !== undefined ? extra.matchArtist : track.artist || '',
    stream: { url: '', embed: true, videoId: id, provider: 'youtube', providerId: id },
    fromSourceMap: false,
  };
}

function stripPromoForQuery(value) {
  return String(value || '')
    .replace(
      /[\(\[\{][^\)\]\}]*?(?:official|video|audio|lyric|visualizer|hd|hq|4k|remaster|m\/v|clip|premiere|explicit|clean|color coded|sub|субтитр)[^\)\]\}]*[\)\]\}]/gi,
      ' '
    )
    .replace(/\s+/g, ' ')
    .trim();
}

/** Artist name stripped of channel noise ("- Topic", "Official", "VEVO"). */
function cleanArtistName(value) {
  return String(value || '')
    .replace(/\s*-\s*topic\s*$/i, '')
    .replace(/\b(?:official|vevo|topic)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegExp(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Queries tried against SoundCloud for a track, cleaned of promo noise.
 * When the title already carries the artist ("Artist - Song"), the title
 * itself is the primary query and the bare song name is the backup; otherwise
 * "artist title" goes first with the title alone behind it.
 */
export function soundcloudQueries(track) {
  const title = stripPromoForQuery(track && track.title);
  const rawTitle = String((track && track.title) || '').replace(/\s+/g, ' ').trim();
  const artist = cleanArtistName(track && track.artist);
  const rawArtist = String((track && track.artist) || '').replace(/\s+/g, ' ').trim();
  const artistTokens = artist.toLowerCase().split(/\s+/).filter(Boolean);
  const titleLower = title.toLowerCase();
  const titleHasArtist = artistTokens.length > 0 && artistTokens.every((tok) => titleLower.includes(tok));
  const out = [];
  const add = (value) => {
    const q = String(value || '').replace(/\s+/g, ' ').trim();
    if (q.length < 2) return;
    if (out.some((x) => x.toLowerCase() === q.toLowerCase())) return;
    out.push(q);
  };
  if (titleHasArtist) {
    add(title);
    const bare = title.replace(new RegExp(`^\\s*${escapeRegExp(artist)}\\s*[-–—:|]\\s*`, 'i'), '').trim();
    add(bare.length >= 2 ? bare : `${artist} ${title}`);
  } else {
    add(`${artist} ${title}`);
    add(title);
    add(`${rawArtist} ${rawTitle}`);
  }
  return out.slice(0, 2);
}

async function soundcloudCandidates(api, track, failedScId) {
  const queries = soundcloudQueries(track);
  if (!queries.length) return [];
  const settled = await Promise.allSettled(queries.map((q) => api.scSearch(q, SEARCH_LIMIT)));
  const merged = [];
  const seen = new Set();
  let firstError = null;
  let fulfilled = 0;
  for (const s of settled) {
    if (s.status !== 'fulfilled') {
      if (!firstError) firstError = s.reason;
      continue;
    }
    fulfilled++;
    const list = Array.isArray(s.value) ? s.value : [];
    for (const cand of list) {
      if (!cand) continue;
      const id = String(cand.providerId || '');
      if (failedScId && id === failedScId) continue;
      if (id && seen.has(id)) continue;
      if (id) seen.add(id);
      merged.push(cand);
    }
  }
  if (!fulfilled && firstError) throw firstError;
  return merged;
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
 * Direct client-side YouTube audio fallback (Invidious API). Returns a full
 * resolver result whose stream is a progressive audio URL the native <audio>
 * element can play and keep playing in the background. Null when the API
 * object has no alt resolver (tests / older proxy-only setups).
 */
function altYoutubeAttempt(api, providerId, meta = {}) {
  if (!api || typeof api.ytAltStream !== 'function') return null;
  return (async () => {
    const raw = await api.ytAltStream(providerId);
    const id = String(providerId);
    const stream = { ...raw, provider: 'youtube', providerId: id };
    return {
      provider: 'youtube',
      providerId: id,
      score: meta.score !== undefined ? meta.score : 1,
      matchTitle: meta.matchTitle || '',
      matchArtist: meta.matchArtist || '',
      stream,
      fromSourceMap: !!meta.fromSourceMap,
      fromAlt: true,
    };
  })();
}

/**
 * Verify a stream URL before handing it to <audio>. /yt/stream and /sc/hls are
 * same-proxy URLs; a 502 bot-check or dead SoundCloud match must trigger the
 * resolver's provider fallback immediately, not a MediaError 4 after the player
 * already switched tracks.
 */
export async function probeStream(stream, { timeoutMs = 8000, fetchImpl = null } = {}) {
  const url = String((stream && stream.url) || '');
  if (!url) throw new Error('пустой URL потока');
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') return stream;
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await doFetch(url, {
      method: 'GET',
      headers: { range: 'bytes=0-1' },
      cache: 'no-store',
      signal: controller ? controller.signal : undefined,
    });
    if (res && (res.status === 200 || res.status === 206)) {
      if (res.body && typeof res.body.cancel === 'function') {
        try {
          await res.body.cancel();
        } catch {
          // streaming body already consumed / locked
        }
      } else if (typeof res.arrayBuffer === 'function') {
        res.arrayBuffer().catch(() => {});
      }
      return stream;
    }
    let message = `HTTP ${res ? res.status : '??'}`;
    try {
      const text = res && typeof res.text === 'function' ? await res.text() : '';
      if (text) {
        try {
          const data = JSON.parse(text);
          if (data && data.error) message = String(data.error);
        } catch {
          // non-JSON error page: keep HTTP status
        }
      }
    } catch {
      // ignore body read errors
    }
    throw new Error(message);
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error('поток не ответил вовремя');
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Resolve a playable stream for either an online search result (direct) or a
 * catalog track (sourceMap -> SoundCloud -> YouTube, honouring sourcePrefs and
 * skipping providers that just failed).
 */
export async function resolveTrackStream(
  api,
  track,
  { sourceMap = {}, preferredSource = '', skip = [], probe = null } = {}
) {
  if (isOnlineTrack(track)) {
    const skipped = skip instanceof Set ? skip : new Set(skip || []);
    const provider = track.source === 'youtube' ? 'youtube' : 'soundcloud';
    const providerId = String(track.sourceKey || track.providerId);
    if (!skipped.has(provider)) {
      if (provider === 'youtube' && typeof probe === 'function' && !skipped.has('soundcloud')) {
        // YouTube's native stream is bot-checked on the proxy for most music
        // videos; race the native probe against a SoundCloud match so a tap
        // either starts the exact YouTube audio or the same song as native
        // SoundCloud audio (keeps playing in the background on iPhone)
        // without paying for both waits in sequence.
        const ytAttempt = (async () => {
          const stream = await probe(await streamFor(api, 'youtube', providerId));
          return {
            provider: 'youtube',
            providerId,
            score: 1,
            matchTitle: track.title || '',
            matchArtist: track.artist || '',
            stream,
            fromSourceMap: false,
          };
        })();
        const scAttempt = resolveCatalogTrack(api, track, {
          sourceMap,
          preferredSource: '',
          skip: new Set([...skipped, 'youtube']),
          probe,
        });
        const altAttempt = altYoutubeAttempt(api, providerId, {
          score: 1,
          matchTitle: track.title || '',
          matchArtist: track.artist || '',
        });
        const attempts = altAttempt ? [ytAttempt, scAttempt, altAttempt] : [ytAttempt, scAttempt];
        try {
          return await Promise.any(attempts);
        } catch (agg) {
          const errs = agg && Array.isArray(agg.errors) ? agg.errors : [agg];
          const ytError = errs[0] || new Error('YouTube не ответил');
          const scError = errs[1] || new Error('SoundCloud: нет совпадения');
          const altError = altAttempt ? errs[2] : null;
          const scErrors = scError && Array.isArray(scError.providerErrors) ? scError.providerErrors : [scError];
          const embed = youtubeEmbedResult(track, providerId, { score: 1 });
          embed.providerErrors = [ytError, ...scErrors, ...(altError ? [altError] : [])];
          return embed;
        }
      }
      try {
        let stream = await streamFor(api, provider, providerId);
        if (typeof probe === 'function') stream = await probe(stream);
        return {
          provider,
          providerId,
          score: 1,
          matchTitle: track.title || '',
          matchArtist: track.artist || '',
          stream,
          fromSourceMap: false,
        };
      } catch (directError) {
        // The chosen provider is dead (bot-checked YouTube, blocked SoundCloud
        // track): search the other provider by title/artist before giving up.
        try {
          const res = await resolveCatalogTrack(api, track, {
            sourceMap,
            preferredSource: '',
            skip: new Set([...skipped, provider]),
            probe,
          });
          res.providerErrors = [directError, ...(res.providerErrors || [])];
          return res;
        } catch (fallbackError) {
          // YouTube rejects datacenter IPs with LOGIN_REQUIRED; the client can
          // still play the exact video through the embed iframe on its own IP.
          if (provider === 'youtube' && !skipped.has('youtube')) {
            return youtubeEmbedResult(track, providerId, { score: 1 });
          }
          const errors = [directError, ...(fallbackError.providerErrors || [])];
          const err = new Error(fallbackError.message || String(fallbackError));
          err.providerErrors = errors;
          throw err;
        }
      }
    }
    return resolveCatalogTrack(api, track, {
      sourceMap,
      preferredSource: '',
      skip: new Set([...skipped, provider]),
      probe,
    });
  }

  return resolveCatalogTrack(api, track, { sourceMap, preferredSource, skip, probe });
}

export async function resolveCatalogTrack(
  api,
  track,
  { sourceMap = {}, preferredSource = '', skip = [], probe = null } = {}
) {
  const skipped = skip instanceof Set ? skip : new Set(skip || []);
  const forced = forcedSource(preferredSource);
  const errors = [];
  const cached = sourceMap[track.id];
  const verify = async (stream) => {
    if (typeof probe === 'function') return await probe(stream);
    return stream;
  };

  if (forced && skipped.has(forced)) {
    errors.push(`${forced}: ${sourceLabel(forced)} не сработал`);
  }

  let failedScId = '';
  let failedYtId = '';
  let cachedYtCandidate = null;
  let ytEmbedCandidate = null;
  let altTriedYtId = '';

  if (cached && cached.providerId) {
    const cachedProvider =
      cached.provider === 'youtube' ? 'youtube' : cached.provider === 'soundcloud' ? 'soundcloud' : 'soundcloud';
    const cachedId = String(cached.providerId);
    const cachedMeta = {
      score: Number(cached.score) || 1,
      matchTitle: String(cached.matchTitle || ''),
      matchArtist: String(cached.matchArtist || ''),
    };
    if (cachedProvider === 'youtube') cachedYtCandidate = { providerId: cachedId, ...cachedMeta };
    if (!skipped.has(cachedProvider) && (!forced || cachedProvider === forced)) {
      try {
        const rawStream = await streamFor(api, cachedProvider, cachedId);
        const stream = await verify(rawStream);
        return {
          provider: cachedProvider,
          providerId: cachedId,
          ...cachedMeta,
          stream,
          fromSourceMap: true,
        };
      } catch (e) {
        errors.push(`${cachedProvider}: ${errorText(e)}`);
        if (cachedProvider === 'youtube') {
          failedYtId = cachedId;
          const alt = altYoutubeAttempt(api, cachedId, { ...cachedMeta, fromSourceMap: true });
          if (alt) {
            altTriedYtId = cachedId;
            try {
              return await alt;
            } catch (altErr) {
              errors.push(`youtube: ${errorText(altErr)}`);
            }
          }
        } else failedScId = cachedId;
      }
    }
  }

  const q = `${track.artist || ''} ${track.title || ''}`.trim();
  if (q.length < 2) throw new Error('пустое название трека');

  if ((!forced || forced === 'soundcloud') && !skipped.has('soundcloud')) {
    try {
      const candidates = await soundcloudCandidates(api, track, failedScId);
      const cleanTrack =
        cleanArtistName(track && track.artist) && cleanArtistName(track && track.artist) !== track.artist
          ? { ...track, artist: cleanArtistName(track.artist) }
          : track;
      const { best, score } = pickBest(cleanTrack, candidates, SC_THRESHOLD, { artistInTitle: true });
      if (best) {
        const providerId = String(best.providerId);
        try {
          const rawStream = await streamFor(api, 'soundcloud', providerId);
          const stream = await verify(rawStream);
          return {
            provider: 'soundcloud',
            providerId,
            score,
            matchTitle: best.title || '',
            matchArtist: best.artist || '',
            stream,
            fromSourceMap: false,
          };
        } catch (e) {
          errors.push(`soundcloud: ${errorText(e)}`);
        }
      } else {
        errors.push('soundcloud: нет совпадения');
      }
    } catch (e) {
      errors.push(`soundcloud: ${errorText(e)}`);
    }
  }

  if ((!forced || forced === 'youtube') && !skipped.has('youtube')) {
    try {
      const results = await api.ytSearch(q, SEARCH_LIMIT);
      const list = Array.isArray(results) ? results : [];
      const candidates = failedYtId ? list.filter((c) => String((c && c.providerId) || '') !== failedYtId) : list;
      const { best, score } = pickBest(track, candidates, YT_THRESHOLD);
      if (best) {
        const providerId = String(best.providerId);
        const meta = {
          score,
          matchTitle: best.title || '',
          matchArtist: best.artist || '',
        };
        const rawAttempt = (async () => {
          const rawStream = await streamFor(api, 'youtube', providerId);
          const stream = await verify(rawStream);
          return {
            provider: 'youtube',
            providerId,
            ...meta,
            stream,
            fromSourceMap: false,
          };
        })();
        const altAttempt = altYoutubeAttempt(api, providerId, meta);
        if (altAttempt) altTriedYtId = providerId;
        try {
          if (altAttempt) return await Promise.any([rawAttempt, altAttempt]);
          return await rawAttempt;
        } catch (e) {
          const detail =
            e && Array.isArray(e.errors) ? e.errors.map(errorText).join('; ') : errorText(e);
          errors.push(`youtube: ${detail}`);
          // Matched the right video but the proxy could not extract a stream
          // (YouTube bot-checks datacenter IPs). Play it through the embed on
          // the client's own connection instead of failing the track.
          ytEmbedCandidate = { providerId, ...meta };
        }
      } else {
        errors.push('youtube: нет совпадения');
      }
    } catch (e) {
      errors.push(`youtube: ${errorText(e)}`);
    }
  }

  const embedFallback = ytEmbedCandidate || cachedYtCandidate;
  if (embedFallback && (!forced || forced === 'youtube') && !skipped.has('youtube')) {
    const embedId = String(embedFallback.providerId);
    if (embedId && altTriedYtId !== embedId) {
      const alt = altYoutubeAttempt(api, embedId, embedFallback);
      if (alt) {
        altTriedYtId = embedId;
        try {
          return await alt;
        } catch (e) {
          errors.push(`youtube: ${errorText(e)}`);
        }
      }
    }
    const res = youtubeEmbedResult(track, embedFallback.providerId, embedFallback);
    res.providerErrors = errors;
    return res;
  }

  const message = forced
    ? `Трек не найден в выбранном источнике ${sourceLabel(forced)}${errors.length ? ` (${errors.join('; ')})` : ''}`
    : `Трек не найден в SoundCloud и YouTube${errors.length ? ` (${errors.join('; ')})` : ''}`;
  const err = new Error(message);
  err.providerErrors = errors;
  throw err;
}
