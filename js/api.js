import { PROXY_URL, PROXY_URLS } from './config.js';

// Direct client-side fallback for YouTube tracks the Cloudflare proxy cannot
// extract (YouTube bot-checks datacenter egress). The public Invidious API
// answers from the listener's own network and returns a native audio URL, so
// playback stays in the HTMLAudioElement and continues in the background on iOS.
const YT_ALT_HOSTS = [
  'https://y.com.sb',
  'https://invi.susurrando.com',
  'https://yt.chocolatemoo53.com',
];
const YT_ALT_HOST = YT_ALT_HOSTS[0];
const YT_HLS_HOST = 'https://yt.chocolatemoo53.com';
const YT_ALT_TIMEOUT_MS = 6000;
const YT_HLS_TIMEOUT_MS = 8000;

/**
 * Pick the best audio-only media playlist out of an Invidious/YouTube HLS
 * master. The master lists audio renditions as #EXT-X-MEDIA TYPE=AUDIO and
 * muxed video variants as #EXT-X-STREAM-INF; audio-only playback uses the
 * rendition with the highest bandwidth group (itag 234 = 128k AAC) so iOS
 * AVPlayer never downloads video segments into an <audio> element.
 */
function pickHlsAudioUrl(masterText, masterUrl) {
  const lines = String(masterText || '').split(/\r?\n/);
  const audio = new Map();
  let bestGroup = '';
  let bestBandwidth = -1;
  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith('#EXT-X-MEDIA:')) {
      if (!/TYPE=AUDIO/i.test(line)) continue;
      const uri = (line.match(/URI="([^"]+)"/) || [])[1];
      const group = (line.match(/GROUP-ID="([^"]+)"/) || [])[1] || '';
      if (uri && !audio.has(group)) audio.set(group, uri);
    } else if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const bandwidth = Number((line.match(/BANDWIDTH=(\d+)/) || [])[1]) || 0;
      const group = (line.match(/AUDIO="([^"]+)"/) || [])[1] || '';
      if (audio.has(group) && bandwidth > bestBandwidth) {
        bestBandwidth = bandwidth;
        bestGroup = group;
      }
    }
  }
  let uri = bestGroup ? audio.get(bestGroup) : '';
  if (!uri && audio.size) {
    // Rendition order is arbitrary; itag 234 is the 128k AAC rendition and
    // itag 233 the 64k one. Prefer the higher container tag.
    let bestRank = -1;
    for (const candidate of audio.values()) {
      const rank = Number((candidate.match(/\/itag\/(\d+)/) || [])[1]) || 0;
      if (rank > bestRank) {
        bestRank = rank;
        uri = candidate;
      }
    }
  }
  if (!uri) return '';
  try {
    return new URL(uri, masterUrl).toString();
  } catch {
    return '';
  }
}

/**
 * Route native HLS through the service worker when a relay-capable worker is
 * controlling this page: AVPlayer sends Range on segments and the Invidious
 * companion returns an empty 200 for them. The worker relays playlist +
 * segments from the listener's own IP and answers Range with 206 slices.
 * During an app update an older shell-only worker can still be in control for
 * a moment, so ping the controller and wait briefly for the new worker to
 * claim the page before falling back to the direct playlist.
 */
function swAnswersYtHls(worker, timeoutMs = 300) {
  return new Promise((resolve) => {
    try {
      const channel = new MessageChannel();
      const timer = setTimeout(() => resolve(false), timeoutMs);
      channel.port1.onmessage = (ev) => {
        clearTimeout(timer);
        resolve(!!(ev.data && ev.data.ythls));
      };
      worker.postMessage({ type: 'ythls-ping' }, [channel.port2]);
    } catch {
      resolve(false);
    }
  });
}

async function ytHlsRelayUrl(upstream) {
  try {
    if (
      typeof location !== 'undefined' &&
      /^https?:$/.test(location.protocol) &&
      typeof navigator !== 'undefined' &&
      navigator.serviceWorker
    ) {
      const sw = navigator.serviceWorker;
      const deadline = Date.now() + 4000;
      for (;;) {
        const controller = sw.controller;
        if (controller && (await swAnswersYtHls(controller, 300))) {
          return new URL('./ythls.m3u8?u=' + encodeURIComponent(upstream), location.href).toString();
        }
        if (Date.now() >= deadline) break;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
  } catch {
    // fall through to the direct playlist
  }
  return upstream;
}

async function parseResponse(res, { allowError = false } = {}) {
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  if (!res.ok) {
    if (allowError && data) return data;
    const msg =
      (data && (data.error_description || (typeof data.error === 'string' && data.error) || data.error?.message)) ||
      `HTTP ${res.status}`;
    const err = new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
    err.status = res.status;
    // A JSON error body is the proxy speaking (e.g. SoundCloud track not found);
    // a non-JSON 403/404/408/429 is usually an asset host or an edge page and
    // must not abort the candidate walk. 5xx is always worth trying elsewhere.
    if (res.status >= 500 || !data) err.retryable = true;
    throw err;
  }
  if (data && data.error && !allowError) {
    const msg =
      typeof data.error === 'string'
        ? data.error
        : data.error.error_msg || data.error.message || JSON.stringify(data.error);
    const err = new Error(msg);
    if (data.error && typeof data.error === 'object' && data.error.error_code !== undefined) {
      err.code = Number(data.error.error_code);
    }
    throw err;
  }
  return data;
}

export class Api {
  /**
   * @param {() => string} getConfiguredProxy
   * @param {(event: string, data?: object) => void} [onLog]
   */
  constructor(getConfiguredProxy, onLog = null) {
    this.getConfiguredProxy = getConfiguredProxy;
    this.onLog = typeof onLog === 'function' ? onLog : null;
    this.vkCookies = null;
    this.activeBase = '';
    this._pendingHealth = null;
  }

  _log(event, data) {
    if (!this.onLog) return;
    try {
      this.onLog(event, data);
    } catch {
      // logging must never break networking
    }
  }

  setVkCookies(cookies) {
    this.vkCookies = cookies && cookies.p && cookies.remixsid ? { ...cookies } : null;
  }

  /** Candidate proxy bases in preference order (configured, defaults, same-origin, dev). */
  candidates() {
    const list = [];
    const add = (value) => {
      const base = String(value || '').trim().replace(/\/+$/, '');
      if (base && !list.includes(base)) list.push(base);
    };
    add(this.getConfiguredProxy());
    for (const url of PROXY_URLS) add(url);
    add(PROXY_URL);
    // Combined Worker/Pages deployments answer on the app's own origin. Put it
    // after the known proxies so a static host (GitHub Pages, asset Worker)
    // never wins a request race with a 404 HTML page.
    if (
      typeof location !== 'undefined' &&
      location &&
      /^https?:$/.test(location.protocol || '') &&
      location.origin
    ) {
      add(location.origin);
    }
    add('./api');
    return list;
  }

  base() {
    if (this.activeBase) return this.activeBase;
    const configured = String(this.getConfiguredProxy() || '').trim().replace(/\/+$/, '');
    const base = configured || PROXY_URL || './api';
    return base.replace(/\/+$/, '');
  }

  clearActive() {
    this.activeBase = '';
    this._pendingHealth = null;
  }

  async _raceHealth(timeoutMs = 4000) {
    const bases = this.candidates();
    if (!bases.length) throw new Error('список прокси пуст');
    const startedAt = Date.now();
    const controllers = [];
    const startTimers = [];
    const probe = (base, index) =>
      new Promise((resolve, reject) => {
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        if (controller) controllers.push(controller);
        let timer = null;
        const start = () => {
          timer = setTimeout(() => {
            if (controller) {
              try {
                controller.abort();
              } catch {
                // already aborted
              }
            }
            reject(new Error(`health timeout ${timeoutMs}ms`));
          }, timeoutMs);
          fetch(`${base}/health`, {
            method: 'GET',
            cache: 'no-store',
            signal: controller ? controller.signal : undefined,
          })
            .then(async (res) => {
              if (!res.ok) throw new Error(`HTTP ${res.status}`);
              const data = await res.json();
              if (!data || data.ok !== true) throw new Error('bad health response');
              clearTimeout(timer);
              resolve({ base, data });
            })
            .catch((e) => {
              clearTimeout(timer);
              reject(e);
            });
        };
        // Small stagger keeps the preferred candidate ahead when several
        // proxies are healthy while still reaching a backup fast when it is dark.
        const delay = index === 0 ? 0 : Math.min(600, index * 120);
        if (delay === 0) start();
        else startTimers.push(setTimeout(start, delay));
      });
    try {
      const winner = await Promise.any(bases.map((base, i) => probe(base, i)));
      this.activeBase = winner.base;
      this._log('health:ok', { base: winner.base, ms: Date.now() - startedAt });
      return winner;
    } catch {
      this.activeBase = '';
      this._log('health:fail', { bases: bases.length, ms: Date.now() - startedAt });
      throw new Error(`прокси не ответил (проверено адресов: ${bases.length})`);
    } finally {
      for (const t of startTimers) clearTimeout(t);
      for (const c of controllers) {
        try {
          c.abort();
        } catch {
          // already settled
        }
      }
    }
  }

  async health() {
    const pending = this._raceHealth();
    this._pendingHealth = pending;
    try {
      const winner = await pending;
      return winner.data;
    } finally {
      if (this._pendingHealth === pending) this._pendingHealth = null;
    }
  }

  async request(path, { method = 'GET', body, headers = {}, allowError = false, timeoutMs = 20000 } = {}) {
    if (!this.activeBase && this._pendingHealth) {
      try {
        await this._pendingHealth;
      } catch {
        // health race failed; request() still walks every candidate below.
      }
    }
    const bases = [];
    if (this.activeBase) bases.push(this.activeBase);
    for (const b of this.candidates()) if (!bases.includes(b)) bases.push(b);
    const route = String(path).split('?')[0];
    let lastError = null;
    for (let i = 0; i < bases.length; i++) {
      const base = bases[i];
      // Keep every candidate attempt bounded: a blackholed active proxy must
      // not hold a request for 20 s before the backup gets a chance.
      const attemptTimeout = bases.length > 1 ? Math.min(timeoutMs, 6000) : timeoutMs;
      try {
        const data = await this._requestBase(base, path, {
          method,
          body,
          headers,
          allowError,
          timeoutMs: attemptTimeout,
        });
        this.activeBase = base;
        return data;
      } catch (e) {
        lastError = e;
        const next = i < bases.length - 1 && e && e.retryable;
        this._log('request:fail', {
          base,
          route,
          error: e && e.message ? String(e.message).slice(0, 220) : String(e),
          status: e && e.status,
          next: !!next,
        });
        if (this.activeBase === base && e && e.retryable) this.activeBase = '';
        if (!e || !e.retryable || i === bases.length - 1) throw e;
      }
    }
    throw lastError || new Error('прокси недоступен');
  }

  async _requestBase(base, path, { method, body, headers, allowError, timeoutMs }) {
    const opts = { method, headers: { ...headers } };
    if (body !== undefined && body !== null) {
      if (typeof body === 'string' || body instanceof URLSearchParams || body instanceof FormData) {
        opts.body = body;
      } else {
        opts.headers['content-type'] = 'application/json';
        opts.body = JSON.stringify(body);
      }
    }
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    let timer = null;
    if (controller && timeoutMs > 0) {
      opts.signal = controller.signal;
      timer = setTimeout(() => controller.abort(), timeoutMs);
    }
    let res;
    try {
      try {
        res = await fetch(base + path, opts);
      } catch (e) {
        const err =
          e && e.name === 'AbortError'
            ? new Error(`прокси не ответил за ${Math.round(timeoutMs / 1000)} с`)
            : new Error(`сеть/прокси недоступны (${e && e.message ? e.message : e})`);
        err.retryable = true;
        throw err;
      }
      return await parseResponse(res, { allowError });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async scSearch(query, limit = 20) {
    const data = await this.request(`/sc/search?q=${encodeURIComponent(query)}&limit=${limit}`);
    return Array.isArray(data.collection) ? data.collection : [];
  }

  async scRelated(providerId, limit = 20) {
    const data = await this.request(`/sc/related?id=${encodeURIComponent(providerId)}&limit=${limit}`);
    return Array.isArray(data.collection) ? data.collection : [];
  }

  async scStream(providerId) {
    return this.request(`/sc/stream?id=${encodeURIComponent(providerId)}`);
  }

  async ytSearch(query, limit = 20) {
    try {
      const data = await this.request(`/yt/search?q=${encodeURIComponent(query)}&limit=${limit}`);
      return Array.isArray(data.collection) ? data.collection : [];
    } catch (proxyError) {
      // YouTube bot-checks Cloudflare egress so /yt/search intermittently
      // fails with 502. Search from the listener's own network via the
      // Invidious API (CORS enabled on the public instance) before giving up.
      try {
        return await this.ytAltSearch(query, limit);
      } catch (altError) {
        const err = new Error(
          `${proxyError && proxyError.message ? proxyError.message : proxyError}; ` +
            `YouTube (поиск): ${altError && altError.message ? altError.message : altError}`
        );
        err.providerErrors = [proxyError, altError];
        throw err;
      }
    }
  }

  async ytAltSearch(query, limit = 20) {
    const q = String(query || '').trim();
    if (q.length < 2) return [];
    const lim = Math.min(50, Math.max(1, Number(limit) || 20));
    const searchHost = async (host) => {
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), YT_ALT_TIMEOUT_MS) : null;
      try {
        let res;
        try {
          res = await fetch(
            `${host}/api/v1/search?q=${encodeURIComponent(q)}&type=video&local=true`,
            { method: 'GET', cache: 'no-store', signal: controller ? controller.signal : undefined }
          );
        } catch (e) {
          throw new Error(
            e && e.name === 'AbortError'
              ? `таймаут ${Math.round(YT_ALT_TIMEOUT_MS / 1000)} с`
              : `сеть недоступна (${e && e.message ? e.message : e})`
          );
        }
        if (!res.ok) {
          if (res.body && typeof res.body.cancel === 'function') res.body.cancel().catch(() => {});
          throw new Error(`HTTP ${res.status}`);
        }
        const data = await res.json().catch(() => null);
        if (!Array.isArray(data)) throw new Error('некорректный ответ');
        const out = [];
        const seen = new Set();
        for (const item of data) {
          if (!item || typeof item !== 'object') continue;
          if (item.type && item.type !== 'video') continue;
          const id = String(item.videoId || '').trim();
          if (!/^[A-Za-z0-9_-]{6,20}$/.test(id) || seen.has(id)) continue;
          const title = String(item.title || '').trim();
          if (!title) continue;
          seen.add(id);
          const thumbs = Array.isArray(item.videoThumbnails) ? item.videoThumbnails : [];
          const lastThumb = thumbs.length ? thumbs[thumbs.length - 1] : null;
          const cover = (
            lastThumb && lastThumb.url ? String(lastThumb.url) : `https://i.ytimg.com/vi/${id}/hqdefault.jpg`
          ).replace(/^http:\/\//, 'https://');
          out.push({
            provider: 'youtube',
            providerId: id,
            title,
            artist: String(item.author || 'YouTube'),
            durationSec: Number(item.lengthSeconds) || 0,
            cover,
            permalink: `https://www.youtube.com/watch?v=${id}`,
            streamable: true,
          });
          if (out.length >= lim) break;
        }
        if (!out.length) {
          // A 200 with an empty list can be an instance-side breakage (or a
          // silent login wall). Let Promise.any keep racing so a slower mirror
          // with real results wins; only a unanimous empty answer means "none".
          const emptyErr = new Error('пустой список');
          emptyErr.empty = true;
          throw emptyErr;
        }
        return out;
      } finally {
        if (timer) clearTimeout(timer);
      }
    };
    try {
      return await Promise.any(YT_ALT_HOSTS.map((host) => searchHost(host)));
    } catch (agg) {
      const errors = agg && Array.isArray(agg.errors) ? agg.errors : [agg];
      if (errors.length && errors.every((e) => e && e.empty)) return [];
      throw errors.find((e) => !(e && e.empty)) || errors[0] || new Error('YouTube (поиск): недоступен');
    }
  }

  ytStream(videoId) {
    return {
      url: `${this.base()}/yt/stream?id=${encodeURIComponent(videoId)}`,
      protocol: 'http',
    };
  }

  /**
   * HLS audio generated by the proxy Worker from YouTube's fMP4 DASH stream.
   * The Worker parses the stream's sidx index and serves each moof/mdat
   * fragment as an HLS byte-range segment, so iOS AVPlayer can play YouTube
   * natively through the same Cloudflare endpoint the app already uses. This
   * avoids both raw DASH fMP4 (which AVPlayer stalls on) and third-party
   * Invidious hosts (which are blocked or throttled without VPN).
   */
  ytProxyHls(videoId) {
    const id = String(videoId || '').trim();
    if (!/^[A-Za-z0-9_-]{11}$/.test(id)) throw new Error('некорректный YouTube id');
    return {
      url: `${this.base()}/yt/hls?id=${encodeURIComponent(id)}`,
      protocol: 'hls',
      mimeType: 'application/vnd.apple.mpegurl',
      alt: 'proxy-hls',
      ytKind: 'proxy-hls',
    };
  }

  /**
   * Candidate proxy HLS streams across every configured proxy origin. The
   * YouTube extractor runs on Cloudflare egress, where one endpoint/colo can
   * be bot-checked while another serves the same video, so the resolver probes
   * these in order before falling back to SoundCloud.
   */
  ytProxyHlsCandidates(videoId) {
    const id = String(videoId || '').trim();
    if (!/^[A-Za-z0-9_-]{11}$/.test(id)) throw new Error('некорректный YouTube id');
    const bases = [];
    const add = (value) => {
      const base = String(value || '').trim().replace(/\/+$/, '');
      if (!/^https?:\/\//i.test(base)) return;
      if (!bases.includes(base)) bases.push(base);
    };
    add(this.activeBase);
    add(this.getConfiguredProxy());
    for (const url of PROXY_URLS) add(url);
    add(PROXY_URL);
    return bases.map((base) => ({
      url: `${base}/yt/hls?id=${encodeURIComponent(id)}`,
      protocol: 'hls',
      mimeType: 'application/vnd.apple.mpegurl',
      alt: 'proxy-hls',
      ytKind: 'proxy-hls',
    }));
  }

  /**
   * HLS audio for iOS Safari / WebKit. iOS AVPlayer cannot play the fragmented
   * DASH MP4 (`ftypdash`) returned by latest_version/adaptiveFormats as a plain
   * <audio> source (Invidious issue #2236/#5754) — it stalls forever. The
   * Invidious companion exposes audio-only HLS renditions (MPEG-TS AAC) under
   * the local=true master; picking the audio media playlist gives native
   * playback, background audio and lock-screen controls without any MSE.
   */
  async ytAltHls(videoId) {
    const id = String(videoId || '').trim();
    if (!/^[A-Za-z0-9_-]{6,20}$/.test(id)) throw new Error('некорректный YouTube id');
    for (let attempt = 0; attempt < 2; attempt++) {
      const startedAt = Date.now();
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), YT_HLS_TIMEOUT_MS) : null;
      try {
        let res;
        try {
          res = await fetch(
            `${YT_HLS_HOST}/api/v1/videos/${encodeURIComponent(id)}?fields=title,lengthSeconds,hlsUrl&local=true`,
            { method: 'GET', cache: 'no-store', signal: controller ? controller.signal : undefined }
          );
        } catch (e) {
          const err =
            e && e.name === 'AbortError'
              ? new Error(`YouTube (HLS): таймаут ${Math.round(YT_HLS_TIMEOUT_MS / 1000)} с`)
              : new Error(`YouTube (HLS): сеть недоступна (${e && e.message ? e.message : e})`);
          err.retryable = true;
          throw err;
        }
        if (!res.ok) throw new Error(`YouTube (HLS): HTTP ${res.status}`);
        const data = await res.json().catch(() => null);
        if (!data || typeof data !== 'object') throw new Error('YouTube (HLS): некорректный ответ');
        if (data.error) throw new Error(`YouTube (HLS): ${typeof data.error === 'string' ? data.error : 'ошибка'}`);
        const hlsUrl = typeof data.hlsUrl === 'string' ? data.hlsUrl.trim() : '';
        if (!/^https:\/\//i.test(hlsUrl)) {
          const err = new Error('YouTube (HLS): нет HLS-потока');
          err.noRetry = true;
          throw err;
        }
        let masterUrl;
        try {
          const parsed = new URL(hlsUrl);
          parsed.searchParams.set('local', 'true');
          masterUrl = parsed.toString();
        } catch {
          throw new Error('YouTube (HLS): некорректная ссылка');
        }
        let masterRes;
        try {
          masterRes = await fetch(masterUrl, {
            method: 'GET',
            cache: 'no-store',
            signal: controller ? controller.signal : undefined,
          });
        } catch (e) {
          const err =
            e && e.name === 'AbortError'
              ? new Error('YouTube (HLS): таймаут плейлиста')
              : new Error(`YouTube (HLS): сеть недоступна (${e && e.message ? e.message : e})`);
          err.retryable = true;
          throw err;
        }
        if (!masterRes.ok) throw new Error(`YouTube (HLS): плейлист HTTP ${masterRes.status}`);
        const masterText = await masterRes.text();
        const audioUrl = pickHlsAudioUrl(masterText, masterUrl);
        if (!audioUrl) {
          const err = new Error('YouTube (HLS): нет аудиодорожки');
          err.noRetry = true;
          throw err;
        }
        return {
          url: await ytHlsRelayUrl(audioUrl),
          protocol: 'hls',
          mimeType: 'application/vnd.apple.mpegurl',
          alt: 'invidious',
          ytKind: 'alt-hls',
        };
      } catch (e) {
        const fastFail = Date.now() - startedAt < 2500;
        if (
          attempt === 0 &&
          fastFail &&
          !e.noRetry &&
          e &&
          e.name !== 'AbortError' &&
          !/таймаут/.test(String(e.message || ''))
        ) {
          continue;
        }
        throw e;
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    throw new Error('YouTube (HLS): недоступен');
  }

  /**
   * Instant YouTube audio URL for the native <audio> element. Invidious'
   * latest_version redirector answers 302 -> companion -> 206 audio/mp4
   * (itag 140, AAC) straight from the listener's own IP, so no JSON metadata
   * call and no CORS round-trip is needed before playback starts inside the
   * tap gesture on iOS. Synthetic: no network here; a dead URL surfaces as a
   * MediaError and advances the resolver to the next native candidate.
   */
  ytAltDirect(videoId) {
    const list = this.ytAltDirectCandidates(videoId);
    return list[0];
  }

  /**
   * Every public Invidious endpoint that can serve latest_version directly
   * from the listener's IP. Mobile networks block hosts independently, so the
   * resolver probes the set in parallel instead of betting on a single domain.
   */
  ytAltDirectCandidates(videoId) {
    const id = String(videoId || '').trim();
    if (!/^[A-Za-z0-9_-]{6,20}$/.test(id)) throw new Error('некорректный YouTube id');
    return YT_ALT_HOSTS.map((host) => ({
      url: `${host}/latest_version?id=${encodeURIComponent(id)}&itag=140&local=true`,
      protocol: 'http',
      mimeType: 'audio/mp4; codecs="mp4a.40.2"',
      alt: 'invidious',
      ytKind: 'direct',
      stallMs: 4500,
    }));
  }

  async ytAltStream(videoId) {
    const id = String(videoId || '').trim();
    if (!/^[A-Za-z0-9_-]{6,20}$/.test(id)) throw new Error('некорректный YouTube id');
    const fromHost = async (host) => {
      // The public Invidious API is occasionally flaky (500 / empty formats) but
      // usually answers in ~1.5 s; a fast failure is retried once, a timeout is
      // already expensive enough to move to the next mirror.
      for (let attempt = 0; attempt < 2; attempt++) {
        const startedAt = Date.now();
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        let timer = null;
        if (controller) timer = setTimeout(() => controller.abort(), YT_ALT_TIMEOUT_MS);
        try {
          let res;
          try {
            res = await fetch(
              `${host}/api/v1/videos/${encodeURIComponent(id)}?fields=title,author,lengthSeconds,adaptiveFormats&local=true`,
              { method: 'GET', cache: 'no-store', signal: controller ? controller.signal : undefined }
            );
          } catch (e) {
            const err =
              e && e.name === 'AbortError'
                ? new Error(`YouTube (резерв): таймаут ${Math.round(YT_ALT_TIMEOUT_MS / 1000)} с`)
                : new Error(`YouTube (резерв): сеть недоступна (${e && e.message ? e.message : e})`);
            err.retryable = true;
            throw err;
          }
          if (!res.ok) throw new Error(`YouTube (резерв): HTTP ${res.status}`);
          const data = await res.json().catch(() => null);
          if (!data || typeof data !== 'object') throw new Error('YouTube (резерв): некорректный ответ');
          if (data.error) throw new Error(`YouTube (резерв): ${typeof data.error === 'string' ? data.error : 'ошибка'}`);
          const formats = Array.isArray(data.adaptiveFormats) ? data.adaptiveFormats : [];
          const audio = formats.filter(
            (f) =>
              f &&
              typeof f.url === 'string' &&
              /^https:\/\//i.test(f.url) &&
              String(f.type || '').startsWith('audio/')
          );
          if (!audio.length) throw new Error('YouTube (резерв): нет аудио-потока');
          const rank = (f) => {
            const type = String(f.type || '').toLowerCase();
            // AAC (audio/mp4) plays natively on iOS Safari and keeps playing in
            // the background; WebM/Opus is only a fallback for other browsers.
            let value = type.startsWith('audio/mp4') ? 100 : 0;
            if (type.includes('mp4a.40.2')) value += 20;
            return value + Math.min(59, Math.round((Number(f.bitrate) || 0) / 2000));
          };
          audio.sort((a, b) => rank(b) - rank(a));
          const best = audio[0];
          return {
            url: String(best.url),
            protocol: 'http',
            mimeType: String(best.type || 'audio/mp4'),
            alt: 'invidious',
          };
        } catch (e) {
          const fastFail = Date.now() - startedAt < 2500;
          if (attempt === 0 && fastFail && e && e.name !== 'AbortError' && !/таймаут/.test(String(e.message || ''))) {
            continue;
          }
          throw e;
        } finally {
          if (timer) clearTimeout(timer);
        }
      }
      throw new Error('YouTube (резерв): недоступен');
    };
    let last = null;
    for (const host of YT_ALT_HOSTS) {
      try {
        return await fromHost(host);
      } catch (e) {
        last = e;
      }
    }
    throw last || new Error('YouTube (резерв): недоступен');
  }

  async ymDevice() {
    return this.request('/ym/device', { method: 'POST', body: '' });
  }

  async ymToken(deviceCode) {
    // OAuth returns {"error":"authorization_pending"} while the user has not
    // confirmed yet — that is a normal poll state, not a thrown failure.
    return this.request('/ym/token', {
      method: 'POST',
      body: { device_code: deviceCode },
      allowError: true,
    });
  }

  async ymApi(token, path, { method = 'GET', body, form } = {}) {
    const headers = { 'x-ym-token': token };
    let payload;
    if (form) {
      headers['content-type'] = 'application/x-www-form-urlencoded';
      payload = form;
    } else if (body !== undefined) {
      payload = body;
    }
    const data = await this.request(`/ym/api${path}`, { method, headers, body: payload });
    // Yandex wraps responses in { result: ... }; mirror desktop ymRequest().
    if (data && typeof data === 'object' && data.result !== undefined) return data.result;
    return data;
  }

  async vkWebCall(cookies, method, params = {}, version = '5.282') {
    const data = await this.request(`/vkweb/${encodeURIComponent(method)}`, {
      method: 'POST',
      body: {
        p: cookies.p,
        remixsid: cookies.remixsid,
        remixnsid: cookies.remixnsid || '',
        params,
        v: version,
      },
    });
    return data ? data.response : null;
  }

  async vkCall(token, method, params = {}, version = '5.131') {
    if (this.vkCookies) return this.vkWebCall(this.vkCookies, method, params, '5.282');
    return this._vk('vkkate', token, method, params, version);
  }

  async vkLegacyCall(method, token, params = {}, version = '5.131') {
    if (this.vkCookies) return this.vkWebCall(this.vkCookies, method, params, '5.282');
    return this._vk('vklegacy', token, method, params, version);
  }

  async _vk(prefix, token, method, params, version) {
    const qs = new URLSearchParams();
    qs.set('v', version);
    qs.set('access_token', token);
    qs.set('client_id', prefix === 'vklegacy' ? '6287487' : '2685278');
    qs.set('lang', 'ru');
    qs.set('https', '1');
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    }
    const data = await this.request(`/${prefix}/${method}?${qs.toString()}`);
    if (data && data.error) {
      const err = new Error(`VK ${method}: ${data.error.error_msg || 'ошибка'}`);
      err.code = data.error.error_code;
      throw err;
    }
    return data ? data.response : null;
  }
}
