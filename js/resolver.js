// Mirrors reconstructed-mobile/lib/services/resolver.dart (the Windows app's
// search and playback resolution rules): SoundCloud + YouTube searched in
// parallel with a 2-minute cache, and catalog tracks resolved through
// sourceMap -> SoundCloud (0.72) -> YouTube (0.70).
import { pickBest, scoreCandidate, isBadVersion, durationFits } from './score.js?v=83';

export const SC_THRESHOLD = 0.72;
export const YT_THRESHOLD = 0.7;
export const SEARCH_LIMIT = 20;
export const SEARCH_CACHE_TTL_MS = 120000;
// A SoundCloud search can return more than one passing match; when the top
// candidate's stream is dead or blocked, try the next best before falling back
// to YouTube instead of paying another search round-trip there.
export const SC_STREAM_ATTEMPTS = 3;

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
  // Coalesce identical in-flight searches: typing "rick" then "rick " (or a
  // prefetch + tap) shares one pair of provider requests instead of doubling
  // load on a slow mobile link.
  const pending = new Map();

  async function searchInternet(query, { limit = SEARCH_LIMIT, onPartial = null } = {}) {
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
    if (pending.has(key)) {
      const entry = pending.get(key);
      if (typeof onPartial === 'function') entry.listeners.add(onPartial);
      const shared = await entry.promise;
      return shared;
    }
    const started = now();
    const errors = {};
    const state = { soundcloud: [], youtube: [] };
    const listeners = new Set();
    if (typeof onPartial === 'function') listeners.add(onPartial);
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
      for (const listener of listeners) {
        try {
          listener(snapshot(true));
        } catch {
          // ignored
        }
      }
    };

    let scPromise;
    if (isDirectApi(api)) {
      scPromise = Promise.resolve([]);
    } else {
      try {
        scPromise = Promise.resolve(api.scSearch(q, limit));
      } catch (e) {
        scPromise = Promise.reject(e);
      }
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
    const run = (async () => {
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
    })();
    const entry = { promise: run, listeners };
    pending.set(key, entry);
    try {
      return await run;
    } finally {
      if (pending.get(key) === entry) pending.delete(key);
    }
  }

  /** Fresh cached result for a query, or null. Used for instant render-on-type. */
  searchInternet.peek = (query) => {
    const key = String(query || '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
    if (key.length < 2) return null;
    const hit = cache.get(key);
    if (!hit || now() - hit.at >= ttlMs) return null;
    return { ...hit.data, cached: true, ms: 0 };
  };
  searchInternet.clear = () => {
    cache.clear();
    pending.clear();
  };
  return searchInternet;
}

function isDirectApi(api) {
  return !!(api && typeof api.isDirect === 'function' && api.isDirect());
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

/**
 * Rank every passing candidate by score (same filters as pickBest) so a
 * failed stream on the top match can fall through to the runner-up without a
 * second search.
 */
function rankCandidates(track, candidates, threshold, opts = {}) {
  const wantedSec = (Number(track && track.durationMs) || 0) / 1000;
  const scored = [];
  const seen = new Set();
  for (const cand of candidates || []) {
    if (!cand) continue;
    const id = String(cand.providerId || '');
    if (id && seen.has(id)) continue;
    const candSec = Number(cand.durationSec) || 0;
    const shortClip = candSec > 0 && candSec <= 35 && !(wantedSec > 0 && wantedSec <= 35);
    if (cand.preview === true || shortClip) continue;
    if (isBadVersion(track.title, cand.title || '')) continue;
    if (!durationFits(track.durationMs, cand.durationSec)) continue;
    const s = scoreCandidate(track, cand, opts);
    if (id) seen.add(id);
    if (s.score >= threshold) scored.push({ candidate: cand, score: s.score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored;
}

function startYtSearch(api, q) {
  const pending = (async () => api.ytSearch(q, SEARCH_LIMIT))();
  pending.catch(() => {});
  return pending;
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
 * Worker YouTube stream candidates ranked by the background proxy tester.
 * Real Api exposes several ranked origins; lightweight test doubles only have
 * ytStream() and keep the single-call behaviour. Each candidate is probed and
 * raced with Promise.any so one blocked hostname cannot stall the track.
 */
function ytWorkerAttempts(api, providerId, meta = {}, skipped = new Set(), probe = null, fromSourceMap = false) {
  if (!api || isDirectApi(api) || skipYtKind(skipped, 'worker')) return [];
  let candidates = [];
  try {
    if (typeof api.ytStreamCandidates === 'function') {
      candidates = api.ytStreamCandidates(String(providerId));
    } else if (typeof api.ytStream === 'function') {
      candidates = [api.ytStream(String(providerId))];
    }
  } catch (e) {
    return [Promise.reject(e)];
  }
  const id = String(providerId);
  const list = (Array.isArray(candidates) ? candidates : []).filter((s) => s && s.url).slice(0, 3);
  return list.map((raw) =>
    (async () => {
      const baseStream = { ...raw, provider: 'youtube', providerId: id };
      const stream = typeof probe === 'function' ? await probe(baseStream) : baseStream;
      return {
        provider: 'youtube',
        providerId: id,
        score: meta.score !== undefined ? meta.score : 1,
        matchTitle: meta.matchTitle || '',
        matchArtist: meta.matchArtist || '',
        stream: { ...stream, provider: 'youtube', providerId: id, ytKind: 'worker' },
        fromSourceMap: !!fromSourceMap,
      };
    })()
  );
}

// Native YouTube candidates, in the order the resolver prefers them on the
// listener's own network (no VPN, no iframe): the instant latest_version
// redirect URL, then the Invidious API format pick, then the bot-checked proxy
// stream. A failed candidate is skipped by token so the app's playback retry
// advances through the real YouTube audio before falling back to SoundCloud.
const YT_KIND_SKIP = {
  'proxy-hls': 'yt-proxy-hls',
  'alt-hls': 'yt-alt-hls',
  hls: 'yt-hls',
  direct: 'yt-direct',
  api: 'yt-alt',
  worker: 'yt-worker',
};
// How long the proxy Worker gets to answer /yt/hls before the public
// Invidious HLS fallback is started in parallel. A fast proxy answer avoids
// the extra public API round-trip; a slow or failing Worker is hedged before
// its timeout instead of serialising two multi-second waits on iOS.
const YT_HLS_ALT_HEDGE_MS = 450;
// Even when the public Invidious companion answers first, give our Worker's
// own /yt/hls a short grace window: the companion stream is relayed through
// the service worker, which iOS suspends while the app is hidden, so it can
// stall a background auto-transition that the Worker stream would have started.
const YT_HLS_PROXY_GRACE_MS = 700;

/** Skip token that disables one native YouTube candidate kind. */
export function ytKindSkipToken(kind) {
  return YT_KIND_SKIP[kind] || '';
}

function skipYtKind(skipped, kind) {
  if (skipped.has('youtube')) return true;
  if (kind === 'proxy-hls') return skipped.has('yt-proxy-hls') || skipped.has('yt-hls');
  if (kind === 'alt-hls') return skipped.has('yt-alt-hls') || skipped.has('yt-hls');
  if (kind === 'hls') {
    return skipped.has('yt-hls') || (skipped.has('yt-proxy-hls') && skipped.has('yt-alt-hls'));
  }
  const token = YT_KIND_SKIP[kind];
  return !!token && skipped.has(token);
}

function hasYoutubeAlt(api) {
  return !!(
    api &&
    (typeof api.ytAltHls === 'function' ||
      typeof api.ytProxyHls === 'function' ||
      typeof api.ytProxyHlsCandidates === 'function' ||
      typeof api.ytAltDirect === 'function' ||
      typeof api.ytAltStream === 'function')
  );
}

function youtubeAltResult(stream, providerId, meta, ytKind) {
  const id = String(providerId);
  return {
    provider: 'youtube',
    providerId: id,
    score: meta.score !== undefined ? meta.score : 1,
    matchTitle: meta.matchTitle || '',
    matchArtist: meta.matchArtist || '',
    stream: { ...stream, provider: 'youtube', providerId: id, ytKind },
    fromSourceMap: !!meta.fromSourceMap,
    fromAlt: true,
  };
}

/**
 * Instant direct YouTube audio: the latest_version redirector hands <audio> a
 * signed AAC stream from the listener's IP with no metadata round-trip, so
 * playback starts inside the tap gesture (required for iOS background audio).
 * Returns a resolver result synchronously, or null when unavailable/skipped.
 */
function ytDirectResult(api, providerId, meta = {}, skipped = new Set()) {
  if (!api || typeof api.ytAltDirect !== 'function') return null;
  if (skipYtKind(skipped, 'direct')) return null;
  let stream;
  try {
    stream = api.ytAltDirect(String(providerId));
  } catch {
    return null;
  }
  if (!stream || !stream.url) return null;
  return youtubeAltResult(stream, providerId, meta, 'direct');
}

/**
 * Verified direct latest_version candidates. The unverified redirector can
 * point at a public Invidious host or googlevideo edge that is blocked on the
 * listener's network (no-VPN desktop and Russian mobile carriers), which lets
 * a dead URL reach <audio> and fail only after the fetch does. Probing every
 * mirror in parallel lets a reachable direct URL win fast while the Worker
 * stream and API candidates race beside it.
 */
function ytDirectProbedAttempts(api, providerId, meta = {}, skipped = new Set(), probe = null) {
  if (!api || skipYtKind(skipped, 'direct')) return [];
  let list = [];
  try {
    if (typeof api.ytAltDirectCandidates === 'function') {
      list = api.ytAltDirectCandidates(String(providerId));
    } else if (typeof api.ytAltDirect === 'function') {
      list = [api.ytAltDirect(String(providerId))];
    }
  } catch {
    list = [];
  }
  const streams = (Array.isArray(list) ? list : []).filter((s) => s && s.url);
  return streams.map((raw) =>
    (async () => {
      const stream = typeof probe === 'function' ? await probe(raw) : raw;
      return youtubeAltResult(stream, providerId, meta, 'direct');
    })()
  );
}

/**
 * Invidious API format pick (itag 140/139 AAC through the public instance).
 * Covers videos without itag 140 and networks where latest_version is refused.
 * Like the direct mirrors, the returned audio URL is probed before it can win
 * the race: a reachable API host can still hand out a blocked googlevideo URL.
 */
function ytAltApiAttempt(api, providerId, meta = {}, skipped = new Set(), probe = null) {
  if (!api || typeof api.ytAltStream !== 'function') return null;
  if (skipYtKind(skipped, 'api')) return null;
  return (async () => {
    let raw = await api.ytAltStream(String(providerId));
    if (!raw || !raw.url) throw new Error('YouTube (резерв): пустой URL');
    if (typeof probe === 'function') raw = await probe(raw);
    if (!raw || !raw.url) throw new Error('YouTube (резерв): пустой URL');
    return youtubeAltResult(raw, providerId, meta, 'api');
  })();
}

/**
 * Audio-only HLS via the Invidious companion. This is the only native
 * YouTube audio format iOS Safari/AVPlayer can play reliably: the DASH fMP4
 * streams (direct/API) stall in <audio> on WebKit, while HLS is native.
 */
function ytAltHlsAttempt(api, providerId, meta = {}, skipped = new Set()) {
  if (!api || typeof api.ytAltHls !== 'function') return null;
  if (skipYtKind(skipped, 'alt-hls')) return null;
  return (async () => {
    const raw = await api.ytAltHls(String(providerId));
    if (!raw || !raw.url) throw new Error('YouTube (HLS): пустой URL');
    return youtubeAltResult(raw, providerId, meta, 'alt-hls');
  })();
}

/**
 * HLS built by our own Cloudflare proxy from YouTube's fMP4 stream. Unlike
 * the public Invidious host this endpoint is on the same reachable proxy the
 * rest of the app uses, so it also works on Russian mobile networks without
 * VPN. `probe` is used when available: it validates /yt/hls (the worker
 * resolves the stream and caches it) before the player switches to HLS.
 */
function ytProxyHlsAttempt(api, providerId, meta = {}, skipped = new Set(), probe = null) {
  if (!api || isDirectApi(api) || (typeof api.ytProxyHls !== 'function' && typeof api.ytProxyHlsCandidates !== 'function')) return null;
  if (skipYtKind(skipped, 'proxy-hls')) return null;
  return (async () => {
    const id = String(providerId);
    const candidates =
      typeof api.ytProxyHlsCandidates === 'function'
        ? api.ytProxyHlsCandidates(id)
        : [api.ytProxyHls(id)];
    const list = (Array.isArray(candidates) ? candidates : []).filter((s) => s && s.url);
    if (!list.length) throw new Error('YouTube (HLS): пустой URL');
    if (typeof probe !== 'function' || list.length === 1) {
      const raw = typeof probe === 'function' ? await probe(list[0]) : list[0];
      return youtubeAltResult(raw, providerId, meta, 'proxy-hls');
    }
    // Probe the configured proxy origins together (slight stagger keeps the
    // primary ahead). If the active origin is blackholed on mobile, the backup
    // answers in ~100 ms instead of waiting out the first 7.5 s timeout.
    const stagger = 90;
    const startTimers = [];
    const started = list.slice(0, 3).map(
      (candidate, index) =>
        new Promise((resolve, reject) => {
          const run = () => {
            Promise.resolve()
              .then(() => probe(candidate))
              .then(resolve, reject);
          };
          if (index === 0) run();
          else startTimers.push(setTimeout(run, index * stagger));
        })
    );
    let firstWorkerError = null;
    let rejectFast = null;
    let graceTimer = null;
    const fastFail = new Promise((_, reject) => {
      rejectFast = reject;
    });
    const markWorkerError = (e) => {
      if (!e || !e.workerError || firstWorkerError) return;
      firstWorkerError = e;
      // Give a parallel origin a short grace window to finish; if every origin
      // runs the same failing code, surface the Worker's JSON error quickly.
      graceTimer = setTimeout(() => rejectFast(firstWorkerError), 400);
    };
    for (const p of started) p.catch(markWorkerError);
    try {
      const raw = await Promise.race([Promise.any(started), fastFail]);
      return youtubeAltResult(raw, providerId, meta, 'proxy-hls');
    } catch (agg) {
      if (firstWorkerError) throw firstWorkerError;
      const errors = agg && Array.isArray(agg.errors) ? agg.errors : [agg];
      throw errors[0] || new Error('YouTube (HLS): недоступен');
    } finally {
      if (graceTimer) clearTimeout(graceTimer);
      for (const timer of startTimers) clearTimeout(timer);
    }
  })();
}

/**
 * Preferred HLS attempt: proxy-generated HLS with a hedged public Invidious
 * HLS fallback. If the proxy rejects immediately the fallback starts at once;
 * if the proxy is still pending after YT_HLS_ALT_HEDGE_MS the fallback starts
 * alongside it. A fast proxy answer never touches the public host. When the
 * public fallback resolves first, the proxy still gets YT_HLS_PROXY_GRACE_MS
 * to answer so the background-safe Worker stream is preferred whenever it is
 * usable at all.
 */
function ytHlsAttempt(api, providerId, meta = {}, skipped = new Set(), probe = null) {
  if (isDirectApi(api)) return ytAltHlsAttempt(api, providerId, meta, skipped);
  if (skipYtKind(skipped, 'hls')) return null;
  const canProxy = !!(
    api &&
    (typeof api.ytProxyHls === 'function' || typeof api.ytProxyHlsCandidates === 'function') &&
    !skipYtKind(skipped, 'proxy-hls')
  );
  const canAlt = !!(api && typeof api.ytAltHls === 'function' && !skipYtKind(skipped, 'alt-hls'));
  if (canProxy && !canAlt) return ytProxyHlsAttempt(api, providerId, meta, skipped, probe);
  if (!canProxy && canAlt) return ytAltHlsAttempt(api, providerId, meta, skipped);
  if (!canProxy && !canAlt) return null;
  return (async () => {
    let altTimer = null;
    let altStarted = false;
    const proxyPromise = ytProxyHlsAttempt(api, providerId, meta, skipped, probe);
    const proxySettled = proxyPromise
      ? proxyPromise.then(
          (res) => ({ source: 'proxy', ok: true, res }),
          (err) => ({ source: 'proxy', ok: false, err })
        )
      : Promise.resolve({ source: 'proxy', ok: false, err: new Error('YouTube (HLS): недоступен') });
    let settleAlt = null;
    const altSettled = new Promise((resolve) => {
      settleAlt = resolve;
    });
    const launchAlt = () => {
      if (altStarted) return;
      altStarted = true;
      if (altTimer) {
        clearTimeout(altTimer);
        altTimer = null;
      }
      const altPromise = ytAltHlsAttempt(api, providerId, meta, skipped);
      if (!altPromise) {
        settleAlt({ source: 'alt', ok: false, err: new Error('YouTube (HLS): недоступен') });
        return;
      }
      altPromise.then(
        (res) => settleAlt({ source: 'alt', ok: true, res }),
        (err) => settleAlt({ source: 'alt', ok: false, err })
      );
    };
    if (proxyPromise) {
      altTimer = setTimeout(launchAlt, YT_HLS_ALT_HEDGE_MS);
      // A fast proxy failure (e.g. the Worker's JSON 502) starts the fallback
      // without waiting for the hedge timer.
      proxySettled.then((out) => {
        if (!out.ok) launchAlt();
      });
    } else {
      launchAlt();
    }
    try {
      const first = await Promise.race([proxySettled, altSettled]);
      if (first.source === 'proxy') {
        if (first.ok) return first.res;
        const alt = await altSettled;
        if (alt.ok) return alt.res;
        throw alt.err || first.err || new Error('YouTube (HLS): недоступен');
      }
      if (!first.ok) {
        const proxy = await proxySettled;
        if (proxy.ok) return proxy.res;
        throw proxy.err || first.err || new Error('YouTube (HLS): недоступен');
      }
      if (!proxyPromise) return first.res;
      // The public companion answered first. Prefer the Worker stream if it
      // lands within the grace window; otherwise keep the public fallback.
      const grace = await Promise.race([
        proxySettled,
        new Promise((resolve) => setTimeout(() => resolve({ source: 'grace', ok: false }), YT_HLS_PROXY_GRACE_MS)),
      ]);
      if (grace.ok) return grace.res;
      return first.res;
    } catch (err) {
      throw (err && err.err) || err || new Error('YouTube (HLS): недоступен');
    } finally {
      if (altTimer) {
        clearTimeout(altTimer);
        altTimer = null;
      }
    }
  })();
}

function ytAttemptErrors(error) {
  if (error && Array.isArray(error.errors)) return error.errors;
  return [error];
}

async function awaitYtAttempts(attempts) {
  if (!attempts.length) throw new Error('все варианты потока пропущены');
  if (attempts.length === 1) return await attempts[0];
  return await Promise.any(attempts);
}

/**
 * Every native YouTube candidate for the current platform, all in flight at
 * once:
 *  - iOS/WebKit (preferHls): proxy-generated HLS raced with public Invidious
 *    HLS; DASH fMP4 stalls AVPlayer so nothing else is tried.
 *  - desktop/Android: probed direct mirrors, the Invidious API pick, the
 *    proxy Worker's /yt/stream, and (when requested) public audio HLS.
 * The old desktop shortcut returned the first unverified Invidious URL before
 * the proxy Worker was ever asked; with that public host blocked without a VPN
 * the track stalled even though the Worker stream was reachable.
 */
function ytAttemptsFor(api, providerId, meta = {}, skipped = new Set(), probe = null, opts = {}) {
  const { preferHls = false, fromSourceMap = false, includeAltHls = false } = opts;
  if (!api || skipped.has('youtube')) return [];
  if (preferHls) {
    const hlsAttempt = ytHlsAttempt(api, providerId, meta, skipped, probe);
    return hlsAttempt ? [hlsAttempt] : [];
  }
  const attempts = [];
  attempts.push(...ytDirectProbedAttempts(api, providerId, meta, skipped, probe));
  const altApi = ytAltApiAttempt(api, providerId, meta, skipped, probe);
  if (altApi) attempts.push(altApi);
  if (!isDirectApi(api)) attempts.push(...ytWorkerAttempts(api, providerId, meta, skipped, probe, fromSourceMap));
  if (includeAltHls) {
    const altHls = ytAltHlsAttempt(api, providerId, meta, skipped);
    if (altHls) attempts.push(altHls);
  }
  return attempts;
}

/** Wraps the all-failed aggregate in one readable Error with per-attempt errors. */
function ytAttemptsFailure(error) {
  const errors = ytAttemptErrors(error);
  const err = new Error(errors.map(errorText).join('; ') || 'YouTube: все варианты недоступны');
  err.errors = errors;
  return err;
}

/** Single best client-side fallback (HLS for iOS, otherwise all native paths). */
function altYoutubeAttempt(
  api,
  providerId,
  meta = {},
  { preferHls = false, skipped = new Set(), probe = null, mobile = false } = {}
) {
  if (
    preferHls &&
    (typeof api?.ytProxyHls === 'function' ||
      typeof api?.ytProxyHlsCandidates === 'function' ||
      typeof api?.ytAltHls === 'function')
  ) {
    return ytHlsAttempt(api, providerId, meta, skipped, probe);
  }
  const attempts = ytAttemptsFor(api, providerId, meta, skipped, probe, {
    preferHls: false,
    includeAltHls: true,
  });
  if (!attempts.length) return null;
  if (attempts.length === 1) return attempts[0];
  return Promise.any(attempts).catch((e) => {
    throw ytAttemptsFailure(e);
  });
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
      const contentType = String(
        (res.headers && typeof res.headers.get === 'function' && res.headers.get('content-type')) || ''
      ).toLowerCase();
      const isHls = stream.protocol === 'hls' || /\.m3u8(?:$|[?#])/i.test(url);
      if (/text\/html|application\/xhtml\+xml/.test(contentType)) {
        throw new Error('прокси вернул HTML вместо аудиопотока');
      }
      if (isHls) {
        const text = typeof res.text === 'function' ? await res.text() : '';
        if (!/^\uFEFF?\s*#EXTM3U/.test(text)) {
          throw new Error('прокси вернул не HLS-плейлист');
        }
        return stream;
      }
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
    let workerError = false;
    try {
      const text = res && typeof res.text === 'function' ? await res.text() : '';
      if (text) {
        try {
          const data = JSON.parse(text);
          if (data && data.error) {
            message = String(data.error);
            workerError = true;
          }
        } catch {
          // non-JSON error page: keep HTTP status
        }
      }
    } catch {
      // ignore body read errors
    }
    const err = new Error(message);
    if (res && Number.isFinite(res.status)) err.status = res.status;
    if (workerError) err.workerError = true;
    throw err;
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
  { sourceMap = {}, preferredSource = '', skip = [], probe = null, preferHls = false, mobile = false } = {}
) {
  if (isOnlineTrack(track)) {
    const skipped = skip instanceof Set ? skip : new Set(skip || []);
    const provider = track.source === 'youtube' ? 'youtube' : 'soundcloud';
    const providerId = String(track.sourceKey || track.providerId);
    if (provider === 'youtube' && hasYoutubeAlt(api)) {
      // Real YouTube audio comes first. On desktop/Android the direct
      // latest_version URL resolves without any network round-trip; on iOS
      // WebKit only HLS is playable, so the audio-only HLS rendition is tried
      // first and DASH fMP4 (which stalls AVPlayer) is skipped entirely. Only
      // when YouTube fails does the resolver fall back to the SoundCloud cover
      // match and finally to the embed iframe.
      const meta = { score: 1, matchTitle: track.title || '', matchArtist: track.artist || '' };
      let ytErrors = [];
      // Same race on every platform: probe direct mirrors, Invidious API and
      // the Worker /yt/stream together (HLS-only on iOS). Whichever native
      // stream validates first wins, so a blocked public mirror on a no-VPN
      // network cannot hold playback while the proxy answer is ready.
      const youtubeAttempts = ytAttemptsFor(api, providerId, meta, skipped, probe, {
        preferHls,
        fromSourceMap: false,
      });
      if (youtubeAttempts.length) {
        try {
          return await awaitYtAttempts(youtubeAttempts);
        } catch (e) {
          ytErrors = ytAttemptErrors(e);
        }
      }
      try {
        const res = await resolveCatalogTrack(api, track, {
          sourceMap,
          preferredSource: '',
          skip: new Set([...skipped, 'youtube']),
          probe,
          preferHls,
          mobile,
        });
        res.providerErrors = [...ytErrors, ...(res.providerErrors || [])];
        return res;
      } catch (fallbackError) {
        const scErrors =
          fallbackError && Array.isArray(fallbackError.providerErrors)
            ? fallbackError.providerErrors
            : [fallbackError];
        const embed = youtubeEmbedResult(track, providerId, { score: 1 });
        embed.providerErrors = [...ytErrors, ...scErrors];
        return embed;
      }
    }
    if (!skipped.has(provider) && !(provider === 'soundcloud' && isDirectApi(api))) {
      if (provider === 'youtube' && typeof probe === 'function' && !skipped.has('soundcloud')) {
        // YouTube's native stream is bot-checked on the proxy for most music
        // videos; race the native probe against a SoundCloud match so a tap
        // either starts the exact YouTube audio or the same song as native
        // SoundCloud audio (keeps playing in the background on iPhone)
        // without paying for both waits in sequence.
        const meta = { score: 1, matchTitle: track.title || '', matchArtist: track.artist || '' };
        const ytAttempt = altYoutubeAttempt(api, providerId, meta, {
          preferHls,
          skipped,
          probe,
          mobile,
        });
        const scAttempt = resolveCatalogTrack(api, track, {
          sourceMap,
          preferredSource: '',
          skip: new Set([...skipped, 'youtube']),
          probe,
          preferHls,
          mobile,
        });
        // Never leave a rejection unhandled while the other side is still racing.
        scAttempt.catch(() => {});
        const attempts = ytAttempt ? [ytAttempt, scAttempt] : [scAttempt];
        try {
          return await Promise.any(attempts);
        } catch (agg) {
          const errs = agg && Array.isArray(agg.errors) ? agg.errors : [agg];
          const ytError = ytAttempt ? errs[0] || new Error('YouTube не ответил') : new Error('все варианты потока пропущены');
          const scError = ytAttempt ? errs[1] || new Error('SoundCloud: нет совпадения') : errs[0] || new Error('SoundCloud: нет совпадения');
          const scErrors = scError && Array.isArray(scError.providerErrors) ? scError.providerErrors : [scError];
          const embed = youtubeEmbedResult(track, providerId, { score: 1 });
          embed.providerErrors = [ytError, ...scErrors];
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
            preferHls,
            mobile,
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
      preferHls,
      mobile,
    });
  }

  return resolveCatalogTrack(api, track, { sourceMap, preferredSource, skip, probe, preferHls, mobile });
}

export async function resolveCatalogTrack(
  api,
  track,
  { sourceMap = {}, preferredSource = '', skip = [], probe = null, preferHls = false, mobile = false } = {}
) {
  const skipped = skip instanceof Set ? skip : new Set(skip || []);
  const direct = isDirectApi(api);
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
    if (!skipped.has(cachedProvider) && (!direct || cachedProvider !== 'soundcloud') && (!forced || cachedProvider === forced)) {
      if (cachedProvider === 'youtube') {
        const cachedYtMeta = { ...cachedMeta, fromSourceMap: true };
        const ytAttempts = ytAttemptsFor(api, cachedId, cachedYtMeta, skipped, probe, {
          preferHls,
          fromSourceMap: true,
        });
        if (ytAttempts.length) {
          altTriedYtId = cachedId;
          try {
            return await awaitYtAttempts(ytAttempts);
          } catch (e) {
            errors.push(`youtube: ${ytAttemptErrors(e).map(errorText).join('; ')}`);
            failedYtId = cachedId;
          }
        } else if (preferHls) {
          failedYtId = cachedId;
        }
      } else {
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
          failedScId = cachedId;
        }
      }
    }
  }

  const q = `${track.artist || ''} ${track.title || ''}`.trim();
  if (q.length < 2) throw new Error('пустое название трека');

  const wantSc = !direct && (!forced || forced === 'soundcloud') && !skipped.has('soundcloud');
  const wantYt = (!forced || forced === 'youtube') && !skipped.has('youtube');
  // SoundCloud and YouTube searches start together: whichever source matches
  // is ready without waiting out a second search round-trip, and a later
  // stream failure on SoundCloud falls back to YouTube that already answered.
  let scCandidatesPromise = null;
  if (wantSc) {
    scCandidatesPromise = soundcloudCandidates(api, track, failedScId);
    scCandidatesPromise.catch(() => {});
  }
  const ytSearchPromise = wantYt ? startYtSearch(api, q) : null;

  if (scCandidatesPromise) {
    try {
      const candidates = await scCandidatesPromise;
      const cleanTrack =
        cleanArtistName(track && track.artist) && cleanArtistName(track && track.artist) !== track.artist
          ? { ...track, artist: cleanArtistName(track.artist) }
          : track;
      const ranked = rankCandidates(cleanTrack, candidates, SC_THRESHOLD, { artistInTitle: true });
      if (!ranked.length) errors.push('soundcloud: нет совпадения');
      let attempts = 0;
      for (const { candidate: best, score } of ranked) {
        if (attempts >= SC_STREAM_ATTEMPTS) break;
        attempts++;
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
      }
    } catch (e) {
      errors.push(`soundcloud: ${errorText(e)}`);
    }
  }

  if (wantYt && ytSearchPromise) {
    try {
      const results = await ytSearchPromise;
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
        const ytAttempts = ytAttemptsFor(api, providerId, meta, skipped, probe, {
          preferHls,
          fromSourceMap: false,
        });
        if (ytAttempts.length) {
          altTriedYtId = providerId;
          try {
            return await awaitYtAttempts(ytAttempts);
          } catch (e) {
            const detail = ytAttemptErrors(e).map(errorText).join('; ');
            errors.push(`youtube: ${detail}`);
            // Matched the right video but the proxy could not extract a stream
            // (YouTube bot-checks datacenter IPs). Play it through the embed on
            // the client's own connection instead of failing the track.
            ytEmbedCandidate = { providerId, ...meta };
          }
        } else {
          errors.push('youtube: все варианты потока пропущены');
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
      const alt = altYoutubeAttempt(api, embedId, embedFallback, { preferHls, skipped, probe, mobile });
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
    : direct
      ? `Трек не найден в YouTube${errors.length ? ` (${errors.join('; ')})` : ''}`
      : `Трек не найден в SoundCloud и YouTube${errors.length ? ` (${errors.join('; ')})` : ''}`;
  const err = new Error(message);
  err.providerErrors = errors;
  throw err;
}
