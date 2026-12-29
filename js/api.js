import { PROXY_URL, PROXY_URLS, PROXY_FLEET, PROXY_STATS_KEY, PROXY_NET_KEY } from './config.js?v=85';

const PROXY_PROBE_TIMEOUT_MS = 4500;
const PROXY_DEEP_TIMEOUT_MS = 8000;
const PROXY_PROBE_INTERVAL_MS = 180000;
const PROXY_STATS_TTL_MS = 12 * 60 * 60 * 1000;
const PROXY_HEDGE_DELAY_MS = 220;
const PROXY_MAX_HEDGE = 3;
const PROXY_DEEP_TOP = 3;
const PROXY_DEEP_MAX = 5;
const PROXY_DEEP_YT_ID = 'kJQP7kiw5Fk';
const PROXY_DEEP_SC_ID = '337832878';
const PROXY_HEALTH_ERR_MAX = 60;
// Mobile links should not sweep every deployed origin on each background
// check: cellular carriers filter hostnames independently and a full 100+
// request sweep saturates the radio for tens of seconds. Non-fast profiles
// test a bounded, family-diverse subset and remember the winner.
const PROXY_MOBILE_SWEEP_LIMIT = 24;
// Keep the startup health race bounded too: a wide race fires dozens of
// parallel TLS handshakes on a slow radio when the carrier blackholes hosts.
const PROXY_HEALTH_RACE_MAX = 36;

function clampNumber(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, n));
}

function isHttpBase(value) {
  return /^https?:\/\//i.test(String(value || ''));
}

function loadProxyStats() {
  try {
    if (typeof localStorage === 'undefined' || !localStorage) return {};
    const raw = JSON.parse(localStorage.getItem(PROXY_STATS_KEY) || '{}');
    if (!raw || typeof raw !== 'object') return {};
    const now = Date.now();
    const out = {};
    for (const [base, stat] of Object.entries(raw)) {
      if (!isHttpBase(base) || !stat || typeof stat !== 'object') continue;
      const at = Number(stat.at) || 0;
      if (!at || now - at > PROXY_STATS_TTL_MS) continue;
      out[base] = {
        healthOk: stat.healthOk === true ? true : stat.healthOk === false ? false : null,
        healthMs: stat.healthMs != null ? clampNumber(stat.healthMs, 0, 15000) : null,
        healthErr: typeof stat.healthErr === 'string' && stat.healthErr ? stat.healthErr.slice(0, PROXY_HEALTH_ERR_MAX) : '',
        healthFailMs: stat.healthFailMs != null ? clampNumber(stat.healthFailMs, 0, 15000) : null,
        reqMs: clampNumber(stat.reqMs, 0, 15000),
        fails: Math.max(0, Math.round(Number(stat.fails) || 0)),
        at,
        ytOk: stat.ytOk === false ? false : stat.ytOk === true ? true : null,
        scOk: stat.scOk === false ? false : stat.scOk === true ? true : null,
        deepMs: stat.deepMs != null ? clampNumber(stat.deepMs, 0, 15000) : null,
      };
    }
    return out;
  } catch {
    return {};
  }
}

// Per-network-class best origin memory: a host that works on Wi-Fi at home may
// be filtered on a carrier, and vice versa. Classes: fast, cellular, slow, save.
function loadNetMemory() {
  try {
    if (typeof localStorage === 'undefined' || !localStorage) return {};
    const raw = JSON.parse(localStorage.getItem(PROXY_NET_KEY) || '{}');
    if (!raw || typeof raw !== 'object') return {};
    const out = {};
    for (const cls of ['fast', 'cellular', 'slow', 'save']) {
      if (isHttpBase(raw[cls])) out[cls] = String(raw[cls]).replace(/\/+$/, '');
    }
    return out;
  } catch {
    return {};
  }
}

function baseFamily(base) {
  const host = String(base || '').replace(/^https?:\/\//i, '').split('/')[0].toLowerCase();
  if (host.endsWith('.pages.dev')) return 'pages';
  if (host.endsWith('.workers.dev')) return 'workers';
  return 'other';
}

// Keep the top two ranked origins in order, then round-robin the families for
// the hedge slots so a carrier blocking one domain family hits a different
// family next without displacing the primary fallback.
function diversifyBases(list) {
  if (!Array.isArray(list) || list.length < 4) return list.slice();
  const head = list.slice(0, 2);
  const rest = list.slice(2);
  const buckets = new Map();
  for (const base of rest) {
    const family = baseFamily(base);
    if (!buckets.has(family)) buckets.set(family, []);
    buckets.get(family).push(base);
  }
  const queues = [...buckets.values()];
  const out = head.slice();
  let added = true;
  while (added) {
    added = false;
    for (const queue of queues) {
      if (queue.length) {
        out.push(queue.shift());
        added = true;
      }
    }
  }
  return out;
}

function proxyScore(base, stat, configured, index) {
  if (!stat) return 900 + index * 7;
  const deepOk = stat.scOk === true || stat.ytOk === true;
  const deepFail = stat.scOk === false || stat.ytOk === false;
  const healthMs = stat.healthMs != null ? stat.healthMs : stat.reqMs || 800;
  // A blocked /health on a slow carrier does not prove the proxy is dead: when
  // a real stream probe (deepOk) succeeded, trust that over the health check.
  // When only health failed, keep the origin suspicious but still reachable
  // by hedged requests instead of burying it behind a 5 s penalty.
  let healthPenalty;
  if (deepOk) healthPenalty = Math.min(healthMs, 5000);
  else if (stat.healthOk === false) healthPenalty = deepFail ? 5000 : 1400;
  else healthPenalty = Math.min(healthMs, 5000);
  let score = healthPenalty + Math.min(stat.fails || 0, 10) * (deepOk ? 120 : 500);
  if (stat.ytOk === false) score += 1600;
  if (stat.scOk === false) score += 700;
  if (configured && base === configured) score -= 70;
  return score;
}

// Direct client-side fallback for YouTube tracks the Cloudflare proxy cannot
// extract (YouTube bot-checks datacenter egress). The public Invidious API
// answers from the listener's own network and returns a native audio URL, so
// playback stays in the HTMLAudioElement and continues in the background on iOS.
const YT_ALT_HOSTS = [
  'https://invi.susurrando.com',
  'https://invidious.darkness.services',
  'https://yt.chocolatemoo53.com',
  'https://y.com.sb',
  'https://invidious.protokolla.fi',
  'https://inv.riverside.rocks',
];
const YT_ALT_HOST = YT_ALT_HOSTS[0];
// HLS masters come from the same public Invidious instances; race every host
// in parallel so one blocked or slow instance never serialises the fallback.
const YT_HLS_HOSTS = YT_ALT_HOSTS.slice();
const YT_HLS_HOST = YT_HLS_HOSTS[0];
const YT_ALT_TIMEOUT_MS = 6000;
const YT_HLS_TIMEOUT_MS = 8000;
// How long the Worker /yt/search may hold the query before the Invidious
// search race is started alongside it. A fast proxy answer never touches the
// public mirrors; a bot-checked or slow Worker is hedged instead of waited out.
const YT_SEARCH_ALT_HEDGE_MS = 450;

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

// SoundCloud SNIP previews are 30 s clips. An older proxy build did not send
// the `preview` flag, so the client marks anything at or below this ceiling
// itself; the updated worker rejects snipped streams at /sc/stream as well.
export const SC_PREVIEW_MAX_SEC = 35;

/** Return collection items with `preview` forced on for short SoundCloud clips. */
export function normalizeScCollection(list) {
  if (!Array.isArray(list)) return [];
  return list.map((item) => {
    if (!item || typeof item !== 'object') return item;
    const dur = Number(item.durationSec) || 0;
    const short = dur > 0 && dur <= SC_PREVIEW_MAX_SEC;
    const preview = item.preview === true || short;
    if (preview === item.preview) return item;
    return { ...item, preview };
  });
}

export class Api {
  /**
   * @param {() => string} getConfiguredProxy
   * @param {(event: string, data?: object) => void} [onLog]
   */
  constructor(getConfiguredProxy, onLog = null) {
    this.getConfiguredProxy = getConfiguredProxy;
    this.onLog = typeof onLog === 'function' ? onLog : null;
    // Direct mode: search and playback run from the listener's own network
    // (phone VPN) instead of the relay fleet. Metadata import and cloud
    // account routes still use the configured server origin via _serverRequest.
    this.direct = false;
    this.vkCookies = null;
    this.vkIdToken = null;
    this.vkTokenProfile = '';
    this.activeBase = '';
    this._pendingHealth = null;
    this.proxyStats = loadProxyStats();
    this.proxySummary = null;
    this.hedgeDelayMs = PROXY_HEDGE_DELAY_MS;
    this.probeTimeoutMs = PROXY_PROBE_TIMEOUT_MS;
    this.deepTimeoutMs = PROXY_DEEP_TIMEOUT_MS;
    this.probeConcurrency = 12;
    this.maxHedge = PROXY_MAX_HEDGE;
    this.networkClass = 'fast';
    this.sweepLimit = 0;
    this.netMemory = loadNetMemory();
    this._probePromise = null;
    this._watchTimer = null;
    this._watchIntervalMs = PROXY_PROBE_INTERVAL_MS;
    this._watchOnUpdate = null;
    this._watchShouldRun = null;
    this._lastProbeAt = 0;
    this._statsSaveTimer = null;
  }

  _log(event, data) {
    if (!this.onLog) return;
    try {
      this.onLog(event, data);
    } catch {
      // logging must never break networking
    }
  }

  /** Switch between the relay fleet and direct client-side music traffic. */
  setDirectMode(enabled) {
    const next = !!enabled;
    if (this.direct === next) return;
    this.direct = next;
    this.activeBase = '';
    this._pendingHealth = null;
    this.stopProxyWatch();
  }

  isDirect() {
    return this.direct === true;
  }

  _directError(message = 'Прокси выключен — напрямую') {
    const err = new Error(message);
    err.code = 'direct';
    return err;
  }

  _emptyProbeSummary() {
    return {
      tested: 0,
      alive: 0,
      aliveHealth: 0,
      best: '',
      deepTested: 0,
      deepOk: 0,
      ms: 0,
      at: Date.now(),
      results: [],
    };
  }

  // Metadata/import/auth endpoints still belong on the configured server even
  // when music traffic runs directly from the listener's network (direct mode).
  _serverRequest(path, options = {}) {
    return this.request(path, { ...options, force: true });
  }

  setVkCookies(cookies) {
    this.vkCookies =
      cookies && cookies.p && (cookies.remixsid || cookies.remixsid6) ? { ...cookies } : null;
  }

  setVkIdToken(token) {
    const s = String(token || '').trim();
    this.vkIdToken = s || null;
  }

  // Pasted vk.com web tokens are bound to the web client (6287487), so route
  // them through the legacy-first proxy prefix that keeps client_id=6287487.
  setVkTokenProfile(profile) {
    this.vkTokenProfile = profile === 'web' ? 'web' : '';
  }

  /**
   * Apply the device profile's network/device heuristics to the proxy layer:
   * faster race and wider sweep on desktop Wi-Fi, fewer concurrent probes and
   * a longer hedge delay on low-end / slow mobile links.
   */
  applyProfile(profile) {
    if (!profile || typeof profile !== 'object') return;
    if (Number.isFinite(Number(profile.hedgeDelayMs))) {
      this.hedgeDelayMs = clampNumber(profile.hedgeDelayMs, 40, 2000);
    }
    if (Number.isFinite(Number(profile.probeTimeoutMs))) {
      this.probeTimeoutMs = clampNumber(profile.probeTimeoutMs, 1500, 10000);
    }
    if (Number.isFinite(Number(profile.deepTimeoutMs))) {
      this.deepTimeoutMs = clampNumber(profile.deepTimeoutMs, 2000, 12000);
    }
    if (Number.isFinite(Number(profile.probeConcurrency))) {
      this.probeConcurrency = Math.round(clampNumber(profile.probeConcurrency, 2, 24));
    }
    if (Number.isFinite(Number(profile.maxHedge))) {
      this.maxHedge = Math.round(clampNumber(profile.maxHedge, 1, 4));
    }
    const effectiveType = String(profile.effectiveType || '').toLowerCase();
    this.networkClass = profile.saveData
      ? 'save'
      : effectiveType && effectiveType !== '4g'
        ? 'slow'
        : profile.isMobile
          ? 'cellular'
          : 'fast';
    this.sweepLimit =
      Number.isFinite(Number(profile.sweepLimit)) && Number(profile.sweepLimit) > 0
        ? Math.round(clampNumber(profile.sweepLimit, 4, 128))
        : this.networkClass === 'fast'
          ? 0
          : PROXY_MOBILE_SWEEP_LIMIT;
  }

  _rememberNetBase(base) {
    if (!isHttpBase(base) || !this.networkClass) return;
    if (this.netMemory[this.networkClass] === base) return;
    this.netMemory[this.networkClass] = base;
    try {
      if (typeof localStorage !== 'undefined' && localStorage) {
        localStorage.setItem(PROXY_NET_KEY, JSON.stringify(this.netMemory));
      }
    } catch {
      // storage may be unavailable (private mode / tests)
    }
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
    const originBase = this.sameOriginProxyOrigin();
    if (originBase) add(originBase);
    // On path-mounted relays (e.g. the VPS serving both the PWA and /api) the
    // relative fallback resolves to the same base already in the list. Skip it
    // so a non-hedged POST is not replayed against the same server twice.
    let relativeIsSame = false;
    if (
      typeof location !== 'undefined' &&
      location &&
      location.origin &&
      /^https?:$/.test(location.protocol || '')
    ) {
      try {
        const pageUrl = location.href || `${location.origin}/`;
        const resolved = new URL('./api', pageUrl).href.replace(/\/+$/, '');
        relativeIsSame = list.includes(resolved);
      } catch {
        // malformed location: fall back to the plain relative candidate
      }
    }
    if (!relativeIsSame) add('./api');
    return list;
  }

  configuredBase() {
    return String(this.getConfiguredProxy() || '').trim().replace(/\/+$/, '');
  }

  /**
   * The page origin is only a proxy base when the deployment serves the relay
   * routes at the root. When the proxy is mounted under a path (e.g. /api),
   * the bare origin answers /yt/* and /health with the SPA HTML page.
   */
  sameOriginProxyOrigin() {
    if (
      typeof location === 'undefined' ||
      !location ||
      !/^https?:$/.test(location.protocol || '') ||
      !location.origin
    ) {
      return '';
    }
    const configured = [];
    try {
      configured.push(this.getConfiguredProxy());
    } catch {
      // ignore missing config accessor
    }
    configured.push(PROXY_URL);
    for (const candidate of configured) {
      if (!candidate) continue;
      try {
        const parsed = new URL(String(candidate), location.href || location.origin);
        if (parsed.origin === location.origin && parsed.pathname && parsed.pathname !== '/') return '';
      } catch {
        // ignore malformed config entries
      }
    }
    return location.origin;
  }

  /**
   * HTTP proxy origins (fleet + user override + same-origin) sorted by measured
   * health/latency and stream readiness. Unknown origins keep fleet order so the
   * first request works before the background sweep has any data. On mobile
   * links pages.dev and workers.dev are filtered independently by carriers, so
   * cellular profiles prefer the worker family and demote a family whose recent
   * health probes all failed (external evidence says workers.dev survives some
   * RU carriers that drop pages.dev).
   */
  rankedBases() {
    const configured = this.configuredBase();
    const seen = new Set();
    const list = [];
    const add = (value) => {
      const base = String(value || '').trim().replace(/\/+$/, '');
      if (!isHttpBase(base) || seen.has(base)) return;
      seen.add(base);
      list.push(base);
    };
    add(configured);
    for (const url of PROXY_FLEET) add(url);
    for (const url of PROXY_URLS) add(url);
    add(PROXY_URL);
    for (const url of this.httpCandidates()) add(url);
    const netBest = this.netMemory && this.netMemory[this.networkClass];
    const cellular = this.networkClass !== 'fast';
    const families = {};
    for (const base of list) {
      const stat = this.proxyStats[base];
      if (!stat) continue;
      const family = baseFamily(base);
      const row = (families[family] = families[family] || { ok: 0, fail: 0, deepOk: 0 });
      if (stat.healthOk === true) row.ok++;
      else if (stat.healthOk === false) row.fail++;
      if (stat.scOk === true || stat.ytOk === true) row.deepOk++;
    }
    return list
      .map((base, index) => {
        const family = baseFamily(base);
        let score = proxyScore(base, this.proxyStats[base], configured, index);
        if (base === netBest) score -= 160;
        const userConfigured = !!configured && base === configured;
        if (userConfigured) score -= 140;
        if (cellular && !userConfigured) {
          if (family === 'workers') score -= 120;
          else if (family === 'pages') score += 120;
        }
        const row = families[family];
        if (row && row.fail >= 3 && row.ok === 0 && row.deepOk === 0) score += 4500;
        return { base, index, score };
      })
      .sort((a, b) => a.score - b.score || a.index - b.index)
      .map((entry) => entry.base);
  }

  httpCandidates() {
    return this.candidates().filter(isHttpBase);
  }

  /** Origins the autonomous tester sweeps (override + deployed fleet, no asset host). */
  probeBases() {
    const seen = new Set();
    const list = [];
    const add = (value) => {
      const base = String(value || '').trim().replace(/\/+$/, '');
      if (!isHttpBase(base) || seen.has(base)) return;
      seen.add(base);
      list.push(base);
    };
    add(this.getConfiguredProxy());
    for (const url of PROXY_FLEET) add(url);
    add(PROXY_URL);
    // The PWA origin itself relays proxy routes when deployed with the worker
    // script at the root, so a carrier that blocks every dedicated proxy
    // hostname can still reach the app's own origin for search, streams and
    // health. Path-mounted relays (e.g. /api) are already in the fleet above.
    const originBase = this.sameOriginProxyOrigin();
    if (originBase) add(originBase);
    return list;
  }

  /**
   * Bounded set of origins for one automatic sweep. Fast desktop profiles
   * test the whole fleet; cellular/slow/save-data profiles test a curated,
   * family-diverse subset (remembered winner, active, primary, then ranked
   * round-robin across pages/workers families). Keeps mobile data bounded
   * while still covering both Cloudflare hostname families a carrier may
   * filter differently.
   */
  sweepBases(allBases = this.probeBases()) {
    const all = Array.isArray(allBases) ? allBases : [];
    const limit = Math.max(0, Math.floor(Number(this.sweepLimit) || 0));
    if (!limit || all.length <= limit) return all.slice();
    const allowed = new Set(all);
    const picked = [];
    const add = (value) => {
      const base = String(value || '').trim().replace(/\/+$/, '');
      if (!base || picked.length >= limit) return;
      if (!allowed.has(base) || picked.includes(base)) return;
      picked.push(base);
    };
    add(this.netMemory && this.netMemory[this.networkClass]);
    add(this.activeBase);
    add(this.configuredBase());
    for (const base of diversifyBases(this.rankedBases())) add(base);
    for (const base of all) add(base);
    return picked;
  }

  /**
   * Bounded, family-diverse candidates for the startup health race. Racing the
   * whole 114-host fleet at once saturates a mobile radio when the carrier
   * blackholes one hostname family; the remembered/active origin still goes
   * first, then the diversified ranked list (workers before pages on cellular).
   */
  raceBases(allBases = this.rankedBases()) {
    const all = Array.isArray(allBases) ? allBases : [];
    const limit =
      this.networkClass === 'fast'
        ? PROXY_HEALTH_RACE_MAX
        : Math.min(this.sweepLimit || PROXY_MOBILE_SWEEP_LIMIT, PROXY_HEALTH_RACE_MAX);
    if (!limit || all.length <= limit) return all.slice();
    const allowed = new Set(all);
    const picked = [];
    const add = (value) => {
      const base = String(value || '').trim().replace(/\/+$/, '');
      if (!base || picked.length >= limit) return;
      if (!allowed.has(base) || picked.includes(base)) return;
      picked.push(base);
    };
    add(this.activeBase);
    add(this.netMemory && this.netMemory[this.networkClass]);
    add(this.configuredBase());
    for (const base of diversifyBases(all)) add(base);
    for (const base of all) add(base);
    return picked;
  }

  _saveStats() {
    try {
      if (typeof localStorage === 'undefined' || !localStorage) return;
      const now = Date.now();
      const out = {};
      for (const [base, stat] of Object.entries(this.proxyStats)) {
        if (!stat || !stat.at || now - stat.at > PROXY_STATS_TTL_MS) continue;
        out[base] = stat;
      }
      localStorage.setItem(PROXY_STATS_KEY, JSON.stringify(out));
    } catch {
      // storage may be unavailable (private mode / tests)
    }
  }

  _emptyStat(prev = {}) {
    return {
      healthOk: prev.healthOk === true ? true : prev.healthOk === false ? false : null,
      healthMs: prev.healthMs != null ? clampNumber(prev.healthMs, 0, 15000) : null,
      healthErr: typeof prev.healthErr === 'string' && prev.healthErr ? prev.healthErr.slice(0, PROXY_HEALTH_ERR_MAX) : '',
      healthFailMs: prev.healthFailMs != null ? clampNumber(prev.healthFailMs, 0, 15000) : null,
      reqMs: clampNumber(prev.reqMs || 0, 0, 15000),
      fails: Math.max(0, Math.round(Number(prev.fails) || 0)),
      at: Number(prev.at) || 0,
      ytOk: prev.ytOk === true ? true : prev.ytOk === false ? false : null,
      scOk: prev.scOk === true ? true : prev.scOk === false ? false : null,
      deepMs: prev.deepMs != null ? clampNumber(prev.deepMs, 0, 15000) : null,
    };
  }

  _recordSuccess(base, ms, kind = 'request') {
    if (!isHttpBase(base)) return;
    const prev = this._emptyStat(this.proxyStats[base] || {});
    const value = clampNumber(ms, 0, 15000);
    const next = {
      ...prev,
      reqMs: prev.reqMs ? Math.round(prev.reqMs * 0.6 + value * 0.4) : Math.round(value),
      fails: 0,
      at: Date.now(),
    };
    if (kind === 'health') {
      next.healthOk = true;
      next.healthMs = prev.healthMs != null ? Math.round(prev.healthMs * 0.45 + value * 0.55) : Math.round(value);
    } else if (kind === 'request') {
      this._rememberNetBase(base);
    }
    this.proxyStats[base] = next;
    this._saveStats();
  }

  _recordFailure(base) {
    if (!isHttpBase(base)) return;
    const prev = this._emptyStat(this.proxyStats[base] || {});
    this.proxyStats[base] = {
      ...prev,
      fails: Math.min(20, prev.fails + 1),
      at: Date.now(),
    };
    this._saveStats();
  }

  _recordHealth(base, ok, ms, err = '') {
    if (!isHttpBase(base)) return;
    const prev = this._emptyStat(this.proxyStats[base] || {});
    const value = clampNumber(ms, 0, 15000);
    const next = {
      ...prev,
      healthOk: !!ok,
      healthMs: ok ? (prev.healthMs != null ? Math.round(prev.healthMs * 0.45 + value * 0.55) : Math.round(value)) : prev.healthMs,
      healthErr: ok ? '' : String(err || 'fail').slice(0, PROXY_HEALTH_ERR_MAX),
      healthFailMs: ok ? null : Math.round(value),
      fails: ok ? 0 : Math.min(20, prev.fails + 1),
      at: Date.now(),
    };
    this.proxyStats[base] = next;
    this._saveStats();
  }

  _recordDeep(base, scOk, ytOk, deepMs) {
    if (!isHttpBase(base)) return;
    const prev = this._emptyStat(this.proxyStats[base] || {});
    this.proxyStats[base] = {
      ...prev,
      scOk: !!scOk,
      ytOk: !!ytOk,
      deepMs: clampNumber(deepMs, 0, 15000),
      at: Date.now(),
    };
    this._saveStats();
  }

  /** Sorted fleet snapshot for Settings and diagnostics. */
  fleetStatus() {
    if (this.direct) return [];
    const configured = this.configuredBase();
    return this.probeBases().map((base, index) => {
      const stat = this.proxyStats[base];
      return {
        base,
        index,
        configured: base === configured,
        healthOk: stat ? stat.healthOk : null,
        healthMs: stat ? stat.healthMs : null,
        healthErr: stat ? stat.healthErr || '' : '',
        healthFailMs: stat ? stat.healthFailMs : null,
        alive: !!(stat && (stat.healthOk === true || stat.scOk === true || stat.ytOk === true)),
        ytOk: stat ? stat.ytOk : null,
        scOk: stat ? stat.scOk : null,
        deepMs: stat ? stat.deepMs : null,
        fails: stat ? stat.fails : 0,
        score: proxyScore(base, stat, configured, 0),
        at: stat ? stat.at : 0,
      };
    }).sort((a, b) => a.score - b.score || a.index - b.index);
  }

  /**
   * Autonomous fleet test: health-probe every origin, then run real SoundCloud
   * stream + YouTube HLS readiness checks on the top candidates. Never throws;
   * persists scores and updates activeBase so playback starts from the winner.
   */
  async probeFleet() {
    if (this.direct) return this._emptyProbeSummary();
    if (this._probePromise) return this._probePromise;
    this._probePromise = this._probeFleetInner().finally(() => {
      this._probePromise = null;
    });
    return this._probePromise;
  }

  async _probeFleetInner() {
    // Fast desktops sweep the whole fleet; mobile/slow profiles sweep a bounded
    // family-diverse subset so a blocked pages.dev/workers.dev family cannot
    // turn one background probe into 100+ radio-waking timeouts.
    const bases = this.sweepBases();
    if (!bases.length) return this._emptyProbeSummary();
    const startedAt = Date.now();
    const probeHealth = async (base, timeoutMs = this.probeTimeoutMs) => {
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
      const t0 = Date.now();
      let err = '';
      let ok = false;
      try {
        const res = await fetch(`${base}/health`, {
          method: 'GET',
          cache: 'no-store',
          signal: controller ? controller.signal : undefined,
        });
        const ct = String((res.headers && res.headers.get && res.headers.get('content-type')) || '');
        const text = await res.text();
        let data = null;
        try {
          data = JSON.parse(text);
        } catch {
          data = null;
        }
        if (!res.ok) {
          err = `http ${res.status}${/html/i.test(ct) || /^\s*</.test(text) ? ' html' : ''}`;
        } else if (!data || typeof data !== 'object') {
          err = /^\s*</.test(text) || /html/i.test(ct) ? 'html' : 'bad json';
        } else if (data.ok !== true) {
          err = 'ok=false';
        } else {
          ok = true;
        }
      } catch (e) {
        const aborted = !!(controller && controller.signal && controller.signal.aborted);
        if (aborted || (e && e.name === 'AbortError')) err = `timeout ${(timeoutMs / 1000).toFixed(1)}s`;
        else err = `net ${e && e.name ? e.name : 'error'}`;
      } finally {
        if (timer) clearTimeout(timer);
      }
      const ms = Date.now() - t0;
      this._recordHealth(base, ok, ms, err);
      return {
        base,
        ok,
        ms: ok ? ms : null,
        failMs: ok ? null : ms,
        err: ok ? '' : err || 'fail',
        scOk: null,
        ytOk: null,
        deepMs: null,
        alive: ok,
      };
    };

    const results = [];
    let cursor = 0;
    const worker = async () => {
      for (;;) {
        const index = cursor++;
        if (index >= bases.length) return;
        results.push(await probeHealth(bases[index]));
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(Math.max(2, Number(this.probeConcurrency) || 12), bases.length) }, () => worker())
    );
    results.sort((a, b) => bases.indexOf(a.base) - bases.indexOf(b.base));

    let aliveHealth = results.filter((r) => r.ok).length;
    // Fast carrier, dead route: one quick retry on a few network/timeout
    // failures before declaring the whole fleet dark. Transient mobile radio
    // wakeups and DNS hiccups recover within a couple of seconds.
    if (aliveHealth === 0) {
      const retry = results
        .filter((r) => /^(timeout|net)/.test(r.err))
        .slice(0, 4);
      if (retry.length) {
        await new Promise((resolve) => setTimeout(resolve, 900));
        const again = await Promise.all(retry.map((r) => probeHealth(r.base, Math.min(this.probeTimeoutMs, 4000))));
        for (const item of again) {
          const index = results.findIndex((r) => r.base === item.base);
          if (index >= 0) results[index] = item;
        }
        aliveHealth = results.filter((r) => r.ok).length;
      }
    }

    // Deep stream readiness: always probe the best-ranked origins; if health
    // itself is blocked or flaky, probe more of the origins that answered at
    // all so a working stream path can still be found without /health.
    const ranked = this.rankedBases().filter((base) => bases.includes(base));
    const byBase = new Map(results.map((r) => [r.base, r]));
    const deepList = [];
    const addDeep = (base) => {
      if (deepList.length < PROXY_DEEP_MAX && base && !deepList.includes(base)) deepList.push(base);
    };
    // Single-origin deployment (e.g. the self-hosted /api relay): /health is
    // enough for the background watch. Deep stream probes would only re-run
    // two expensive upstream resolves against the one origin every interval.
    if (bases.length > 1) {
      for (const base of ranked) {
        if (deepList.length >= PROXY_DEEP_TOP) break;
        if (byBase.get(base)?.ok) addDeep(base);
      }
      if (deepList.length < PROXY_DEEP_TOP) {
        for (const base of ranked) {
          if (deepList.length >= PROXY_DEEP_MAX) break;
          addDeep(base);
        }
      }
    }

    let deepTested = 0;
    let deepOk = 0;
    const deepResults = await Promise.all(
      deepList.map(async (base) => {
        const deepStarted = Date.now();
        const fetchProbe = async (url, validate) => {
          const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
          const timer = controller ? setTimeout(() => controller.abort(), this.deepTimeoutMs) : null;
          try {
            const res = await fetch(url, {
              method: 'GET',
              cache: 'no-store',
              headers: { range: 'bytes=0-1' },
              signal: controller ? controller.signal : undefined,
            });
            const ok = await validate(res);
            if (res && res.body && typeof res.body.cancel === 'function' && !ok) res.body.cancel().catch(() => {});
            return !!ok;
          } catch {
            return false;
          } finally {
            if (timer) clearTimeout(timer);
          }
        };
        const [scOk, ytOk] = await Promise.all([
          fetchProbe(`${base}/sc/stream?id=${PROXY_DEEP_SC_ID}`, async (res) => {
            if (!res.ok) return false;
            const data = await res.json().catch(() => null);
            return !!(data && typeof data.url === 'string' && data.url);
          }),
          fetchProbe(`${base}/yt/hls.m3u8?id=${PROXY_DEEP_YT_ID}`, async (res) => {
            if (!res.ok) return false;
            const text = await res.text();
            return text.startsWith('#EXTM3U');
          }),
        ]);
        const deepMs = Date.now() - deepStarted;
        this._recordDeep(base, scOk, ytOk, deepMs);
        return { base, scOk, ytOk, deepMs };
      })
    );
    for (const item of deepResults) {
      const target = byBase.get(item.base);
      if (target) {
        target.scOk = item.scOk;
        target.ytOk = item.ytOk;
        target.deepMs = item.deepMs;
        // A real stream answer proves the origin works even when /health was
        // eaten by a carrier filter, redirect or broken health route.
        target.alive = !!(target.ok || item.scOk || item.ytOk);
      }
      deepTested++;
      if (item.scOk && item.ytOk) deepOk++;
    }
    for (const r of results) {
      if (r.alive == null) r.alive = !!r.ok;
    }

    const alive = results.filter((r) => r.alive).length;
    const rankedAfter = this.rankedBases();
    const winner =
      rankedAfter.find((base) => {
        const r = byBase.get(base);
        return r && r.alive;
      }) || '';
    if (winner) {
      this.activeBase = winner;
      this._rememberNetBase(winner);
    } else if (this.activeBase) {
      const current = byBase.get(this.activeBase);
      if (current && !current.alive) this.activeBase = '';
    }
    const summary = {
      tested: results.length,
      alive,
      aliveHealth,
      best: winner,
      deepTested,
      deepOk,
      bestSc: byBase.get(winner)?.scOk ?? null,
      bestYt: byBase.get(winner)?.ytOk ?? null,
      ms: Date.now() - startedAt,
      at: Date.now(),
      results,
    };
    this.proxySummary = summary;
    this._lastProbeAt = summary.at;
    this._log('proxy:probe', {
      tested: summary.tested,
      alive: summary.alive,
      aliveHealth: summary.aliveHealth,
      best: summary.best,
      deepOk: summary.deepOk,
      deepTested: summary.deepTested,
      ms: summary.ms,
    });
    return summary;
  }

  /** Multi-line copyable diagnostic report for the Settings card. */
  fleetReport() {
    const lines = [`proxy report ${new Date().toISOString()}`];
    try {
      if (typeof location !== 'undefined' && location && location.href) lines.push(`page ${location.href}`);
    } catch {
      // location unavailable
    }
    try {
      if (typeof navigator !== 'undefined' && navigator && navigator.userAgent) lines.push(`ua ${navigator.userAgent}`);
    } catch {
      // navigator unavailable
    }
    const s = this.proxySummary;
    lines.push(`net ${this.networkClass}${this.netMemory && this.netMemory[this.networkClass] ? ' best=' + this.netMemory[this.networkClass].replace(/^https?:\/\//, '') : ''}`);
    if (s) {
      lines.push(
        `sweep tested=${s.tested} alive=${s.alive} health=${s.aliveHealth ?? '-'} deep=${s.deepOk}/${s.deepTested} best=${s.best || '-'} ms=${s.ms}`
      );
    } else {
      lines.push('sweep none');
    }
    for (const item of this.fleetStatus()) {
      const host = item.base.replace(/^https?:\/\//, '');
      const t = item.healthMs != null ? `${Math.round(item.healthMs)}ms` : item.healthFailMs != null ? `fail ${Math.round(item.healthFailMs)}ms` : '-';
      const deep = item.scOk == null && item.ytOk == null ? '' : ` sc=${item.scOk} yt=${item.ytOk} ${item.deepMs != null ? Math.round(item.deepMs) + 'ms' : ''} `;
      lines.push(`${host} health=${item.healthOk} ${t} ${item.healthErr ? '[' + item.healthErr + '] ' : ''}${deep}score=${Math.round(item.score)}`);
    }
    return lines.join('\n');
  }

  /** True when the last sweep is older than maxAgeMs. */
  probeStale(maxAgeMs = 60000) {
    if (this.direct) return false;
    return !this._lastProbeAt || Date.now() - this._lastProbeAt > maxAgeMs;
  }

  /** Auto-running background tester. Returns a stop function. */
  startProxyWatch({ intervalMs = PROXY_PROBE_INTERVAL_MS, onUpdate = null, initialDelayMs = 400 } = {}) {
    this.stopProxyWatch();
    if (this.direct) return () => this.stopProxyWatch();
    const generation = (this._watchGen = (this._watchGen || 0) + 1);
    this._watchIntervalMs = Math.max(30000, Number(intervalMs) || PROXY_PROBE_INTERVAL_MS);
    this._watchOnUpdate = typeof onUpdate === 'function' ? onUpdate : null;
    const schedule = (delay) => {
      if (this._watchGen !== generation) return;
      if (this._watchTimer) clearTimeout(this._watchTimer);
      this._watchTimer = setTimeout(async () => {
        this._watchTimer = null;
        if (this._watchGen !== generation) return;
        // Background tabs and suspended iOS pages should not wake the radio
        // for a health sweep; resume on the next visible interval instead.
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
          schedule(this._watchIntervalMs);
          return;
        }
        let summary = null;
        try {
          summary = await this.probeFleet();
          if (this._watchGen === generation && this._watchOnUpdate) this._watchOnUpdate(summary);
        } catch {
          // a failed sweep must never kill the autopilot
        }
        if (this._watchGen === generation) schedule(this._watchIntervalMs);
      }, Math.max(0, delay));
    };
    schedule(initialDelayMs);
    return () => this.stopProxyWatch();
  }

  stopProxyWatch() {
    this._watchGen = (this._watchGen || 0) + 1;
    if (this._watchTimer) clearTimeout(this._watchTimer);
    this._watchTimer = null;
    this._watchOnUpdate = null;
  }

  base() {
    if (this.activeBase) return this.activeBase;
    const ranked = this.rankedBases();
    if (ranked.length) return ranked[0];
    const configured = this.configuredBase();
    const base = configured || PROXY_URL || './api';
    return base.replace(/\/+$/, '');
  }

  clearActive() {
    this.activeBase = '';
    this._pendingHealth = null;
  }

  async _raceHealth(timeoutMs = 4000) {
    const bases = this.raceBases();
    if (!bases.length) throw new Error('список прокси пуст');
    const startedAt = Date.now();
    const controllers = [];
    const startTimers = [];
    let done = false;
    const probe = (base, index) =>
      new Promise((resolve, reject) => {
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        if (controller) controllers.push(controller);
        let timer = null;
        let settled = false;
        const finish = (fn, value) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          fn(value);
        };
        const start = () => {
          if (done || settled) return;
          const t0 = Date.now();
          timer = setTimeout(() => {
            if (controller) {
              try {
                controller.abort();
              } catch {
                // already aborted
              }
            }
            finish(reject, new Error(`health timeout ${timeoutMs}ms`));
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
              if (done || settled) return;
              const ms = Date.now() - t0;
              this._recordSuccess(base, ms, 'health');
              finish(resolve, { base, data, ms });
            })
            .catch((e) => finish(reject, e));
        };
        // Tight stagger keeps the best-ranked candidate ahead when several
        // proxies are healthy while still reaching a backup within ~350 ms.
        // The stagger grows with the index instead of bunching the whole fleet
        // onto one timer tick when the first few hosts are blackholed.
        const delay = index === 0 ? 0 : Math.min(1500, index * 35);
        if (delay === 0) start();
        else startTimers.push(setTimeout(start, delay));
      });
    try {
      const winner = await Promise.any(bases.map((base, i) => probe(base, i)));
      done = true;
      this.activeBase = winner.base;
      this._rememberNetBase(winner.base);
      this._log('health:ok', { base: winner.base, ms: Date.now() - startedAt });
      return winner;
    } catch {
      done = true;
      this.activeBase = '';
      this._log('health:fail', { bases: bases.length, ms: Date.now() - startedAt });
      throw new Error(`прокси не ответил (проверено адресов: ${bases.length})`);
    } finally {
      done = true;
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
    if (this.direct) return { ok: true, direct: true, ts: Date.now() };
    const timeoutMs =
      this.networkClass === 'fast'
        ? 4000
        : Math.min(4000, Math.max(1800, Number(this.probeTimeoutMs) || 4000));
    const pending = this._raceHealth(timeoutMs);
    this._pendingHealth = pending;
    try {
      const winner = await pending;
      return winner.data;
    } finally {
      if (this._pendingHealth === pending) this._pendingHealth = null;
    }
  }

  /**
   * Request with fast failover: the best-ranked proxy runs first; if it is slow
   * or fails, another ranked origin is started immediately (hedged GET) so a
   * blocked hostname adds ~650 ms instead of waiting out a full timeout.
   */
  async request(
    path,
    {
      method = 'GET',
      body,
      headers = {},
      allowError = false,
      timeoutMs = 20000,
      hedge = true,
      attemptTimeoutMs = 0,
      force = false,
    } = {}
  ) {
    if (this.direct && !force) throw this._directError();
    if (!this.activeBase && this._pendingHealth) {
      try {
        await this._pendingHealth;
      } catch {
        // health race failed; request() still walks every candidate below.
      }
    }
    const bases = [];
    if (this.activeBase) bases.push(this.activeBase);
    for (const b of this.rankedBases()) if (!bases.includes(b)) bases.push(b);
    for (const b of this.candidates()) if (!bases.includes(b)) bases.push(b);
    // The VPS relay keeps its own account/auth KV store, so login flows that
    // depend on shared Cloudflare KV state must never race it. QR routes are
    // exempt: Cloudflare relays them to the VPS anyway, so both paths share
    // the same flow store there.
    const stateful = /^\/vklogin\/(?:web|token|captcha)/.test(String(path));
    const raceBases = diversifyBases(stateful ? bases.filter((b) => !/sslip\.io/i.test(b)) : bases);
    const route = String(path).split('?')[0];
    const canHedge = hedge && (method === 'GET' || method === 'HEAD') && raceBases.length > 1;
    const maxActive = canHedge ? Math.min(Math.max(1, Number(this.maxHedge) || PROXY_MAX_HEDGE), raceBases.length) : 1;
    let attemptTimeout = canHedge ? Math.min(timeoutMs, 6000) : timeoutMs;
    if (attemptTimeoutMs > 0) attemptTimeout = Math.min(timeoutMs, attemptTimeoutMs);
    const globalTimeout = timeoutMs > 0 ? timeoutMs : 0;
    return new Promise((resolve, reject) => {
      let nextIndex = 0;
      let active = 0;
      let failed = 0;
      let settled = false;
      let lastError = null;
      let hedgeTimer = null;
      let deadlineTimer = null;
      const controllers = new Set();
      const clearHedge = () => {
        if (hedgeTimer) {
          clearTimeout(hedgeTimer);
          hedgeTimer = null;
        }
      };
      const cleanup = () => {
        clearHedge();
        if (deadlineTimer) {
          clearTimeout(deadlineTimer);
          deadlineTimer = null;
        }
        for (const c of controllers) {
          try {
            c.abort();
          } catch {
            // already aborted
          }
        }
        controllers.clear();
      };
      const finishResolve = (data) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(data);
      };
      const finishReject = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };
      const scheduleHedge = () => {
        clearHedge();
        if (!canHedge || settled || nextIndex >= raceBases.length || active >= maxActive) return;
        hedgeTimer = setTimeout(() => {
          hedgeTimer = null;
          launch();
        }, this.hedgeDelayMs);
      };
      const startOne = (base) => {
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        if (controller) controllers.add(controller);
        active++;
        const startedAt = Date.now();
        this._requestBase(base, path, {
          method,
          body,
          headers,
          allowError,
          timeoutMs: attemptTimeout,
          controller,
        }).then(
          (data) => {
            active--;
            if (controller) controllers.delete(controller);
            if (settled) return;
            this._recordSuccess(base, Date.now() - startedAt, 'request');
            this.activeBase = base;
            finishResolve(data);
          },
          (e) => {
            active--;
            if (controller) controllers.delete(controller);
            if (settled) return;
            failed++;
            lastError = e;
            const next = nextIndex < raceBases.length && e && e.retryable;
            this._log('request:fail', {
              base,
              route,
              error: e && e.message ? String(e.message).slice(0, 220) : String(e),
              status: e && e.status,
              next: !!next,
            });
            if (this.activeBase === base && e && e.retryable) this.activeBase = '';
            if (e && e.retryable) this._recordFailure(base);
            if (!e || !e.retryable) {
              finishReject(e || new Error('прокси недоступен'));
              return;
            }
            if (nextIndex < raceBases.length && active < maxActive) {
              launch();
              return;
            }
            if (nextIndex >= raceBases.length && active === 0) {
              finishReject(lastError || new Error('прокси недоступен'));
            }
          }
        );
      };
      const launch = () => {
        if (settled) return;
        if (trackedNeeded()) {
          const base = raceBases[nextIndex++];
          startOne(base);
        }
        if (settled) return;
        if (nextIndex >= raceBases.length && active === 0) {
          finishReject(lastError || new Error('прокси недоступен'));
          return;
        }
        scheduleHedge();
      };
      const trackedNeeded = () => active < maxActive && nextIndex < raceBases.length;
      if (globalTimeout > 0) {
        deadlineTimer = setTimeout(() => {
          const err = new Error(`прокси не ответил за ${Math.round(globalTimeout / 1000)} с`);
          err.retryable = true;
          finishReject(lastError || err);
        }, globalTimeout);
      }
      launch();
    });
  }

  async _requestBase(base, path, { method, body, headers, allowError, timeoutMs, controller: providedController = null }) {
    const opts = { method, headers: { ...headers } };
    if (body !== undefined && body !== null) {
      if (typeof body === 'string' || body instanceof URLSearchParams || body instanceof FormData) {
        opts.body = body;
      } else {
        opts.headers['content-type'] = 'application/json';
        opts.body = JSON.stringify(body);
      }
    }
    const controller =
      providedController || (typeof AbortController !== 'undefined' ? new AbortController() : null);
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

  /**
   * One-call playback resolver. provider+id resolves a known SoundCloud track;
   * title+artist+dur lets the server search and rank a SoundCloud match and
   * return a ready stream (verified: true skips the client probe).
   */
  async trackPlay({ provider = '', id = '', title = '', artist = '', durationMs = 0 } = {}) {
    if (this.direct) throw this._directError('прокси выключен');
    const qs = new URLSearchParams();
    if (provider) qs.set('provider', String(provider));
    if (id) qs.set('id', String(id));
    if (title) qs.set('title', String(title));
    if (artist) qs.set('artist', String(artist));
    if (durationMs) qs.set('dur', String(Math.round(Number(durationMs) || 0)));
    const data = await this.request(`/track/play?${qs.toString()}`, {
      allowError: true,
      hedge: true,
      timeoutMs: 8000,
      attemptTimeoutMs: 6000,
    });
    return data && typeof data === 'object' ? data : { ok: false, error: 'пустой ответ' };
  }

  async scSearch(query, limit = 20) {
    // SoundCloud API has no CORS for this origin; direct mode degrades to
    // YouTube-only search instead of silently hitting the relay.
    if (this.direct) return [];
    const data = await this.request(`/sc/search?q=${encodeURIComponent(query)}&limit=${limit}`);
    return normalizeScCollection(data.collection);
  }

  async scRelated(providerId, limit = 20) {
    if (this.direct) return [];
    const data = await this.request(`/sc/related?id=${encodeURIComponent(providerId)}&limit=${limit}`);
    return normalizeScCollection(data.collection);
  }

  async scStream(providerId, { progressive = false } = {}) {
    if (this.direct) throw this._directError('SoundCloud недоступен напрямую (нужен прокси)');
    const suffix = progressive ? '&progressive=1' : '';
    return this.request(`/sc/stream?id=${encodeURIComponent(providerId)}${suffix}`);
  }

  /** Track metadata from a Spotify link via the worker's /sp/track route. */
  async spotifyTrack(trackId) {
    return this._serverRequest(`/sp/track?id=${encodeURIComponent(trackId)}`);
  }

  /**
   * Tokenless Spotify link resolver: track, playlist, album or artist link
   * (or spotify: URI) -> { kind, id, name, cover, total, items }.
   */
  async spotifyLink(url) {
    return this._serverRequest(`/sp/link?url=${encodeURIComponent(String(url || '').trim())}`, {
      hedge: false,
      timeoutMs: 30000,
      attemptTimeoutMs: 20000,
    });
  }

  /** Page of a public Spotify playlist (full-length import past 100 tracks). */
  async spotifyPlaylistPage(id, offset = 0, limit = 100) {
    const off = Math.max(0, Math.floor(Number(offset) || 0));
    const rawLimit = Number(limit);
    const lim = Math.max(1, Math.min(343, Math.floor(Number.isFinite(rawLimit) ? rawLimit : 100)));
    const pid = String(id || '').trim().replace(/^spotify:playlist:/, '');
    return this._serverRequest(`/sp/playlist?id=${encodeURIComponent(pid)}&offset=${off}&limit=${lim}`, {
      hedge: false,
      timeoutMs: 25000,
      attemptTimeoutMs: 15000,
    });
  }

  async ytSearch(query, limit = 20) {
    const q = String(query || '').trim();
    if (this.direct) return this.ytAltSearch(q, limit);
    const worker = this.request(`/yt/search?q=${encodeURIComponent(q)}&limit=${limit}`).then((data) => {
      const list = Array.isArray(data && data.collection) ? data.collection : [];
      if (!list.length) {
        // A 200 with an empty collection can be a bot-checked InnerTube/HTML
        // pair that returned nothing; let the Invidious hedge try as well.
        const err = new Error('YouTube: пустой список');
        err.empty = true;
        throw err;
      }
      return list;
    });
    // Never leave a rejection unhandled while the other side is still racing.
    worker.catch(() => {});
    let altStarted = false;
    let altResolve = null;
    let altReject = null;
    const altDeferred = new Promise((resolve, reject) => {
      altResolve = resolve;
      altReject = reject;
    });
    altDeferred.catch(() => {});
    const startAlt = () => {
      if (altStarted) return;
      altStarted = true;
      if (altTimer) {
        clearTimeout(altTimer);
        altTimer = null;
      }
      this.ytAltSearch(q, limit).then(altResolve, altReject);
    };
    let altTimer = setTimeout(startAlt, YT_SEARCH_ALT_HEDGE_MS);
    // A fast Worker rejection (502 bot check, network error) starts the public
    // Invidious race immediately instead of waiting out the hedge delay.
    worker.catch(() => startAlt());
    try {
      return await Promise.any([worker, altDeferred]);
    } catch (agg) {
      const errors = agg && Array.isArray(agg.errors) ? agg.errors : [agg];
      if (errors.length && errors.every((e) => e && e.empty)) return [];
      const proxyError = errors[0];
      const altError = errors[1];
      if (!altError || (altError && altError.empty)) {
        throw proxyError || new Error('YouTube (поиск): недоступен');
      }
      const err = new Error(
        `${proxyError && proxyError.message ? proxyError.message : proxyError}; ` +
          `YouTube (поиск): ${altError && altError.message ? altError.message : altError}`
      );
      err.providerErrors = [proxyError, altError];
      throw err;
    } finally {
      if (altTimer) {
        clearTimeout(altTimer);
        altTimer = null;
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
    if (this.direct) throw this._directError('YouTube-прокси выключен — напрямую');
    return {
      url: `${this.base()}/yt/stream?id=${encodeURIComponent(videoId)}`,
      protocol: 'http',
    };
  }

  /**
   * Ranked Worker audio-stream URLs for parallel probing. The resolver races
   * the first few so a single blocked hostname or bot-checked colo adds no
   * wait before the next proxy answers.
   */
  ytStreamCandidates(videoId, limit = 3) {
    const id = String(videoId || '').trim();
    if (!/^[A-Za-z0-9_-]{11}$/.test(id)) throw new Error('некорректный YouTube id');
    if (this.direct) return [];
    const bases = [];
    const add = (value) => {
      const base = String(value || '').trim().replace(/\/+$/, '');
      if (!isHttpBase(base) || bases.includes(base)) return;
      bases.push(base);
    };
    add(this.activeBase);
    for (const base of this.rankedBases()) add(base);
    return bases.slice(0, Math.max(1, limit)).map((base) => ({
      url: `${base}/yt/stream?id=${encodeURIComponent(id)}`,
      protocol: 'http',
      alt: 'proxy-stream',
      ytKind: 'worker',
    }));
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
    if (this.direct) throw this._directError('YouTube-прокси выключен — напрямую');
    return {
      url: `${this.base()}/yt/hls.m3u8?id=${encodeURIComponent(id)}`,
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
    if (this.direct) return [];
    const bases = [];
    const add = (value) => {
      const base = String(value || '').trim().replace(/\/+$/, '');
      if (!isHttpBase(base) || bases.includes(base)) return;
      bases.push(base);
    };
    add(this.activeBase);
    for (const base of this.rankedBases()) add(base);
    // The self-hosted VPS is one box on its own release cycle; when it runs an
    // older relay build it can win the race with the previous byte-range-only
    // HLS playlist, which stalls on iOS lock screen. Keep Cloudflare origins
    // first and leave the VPS as a last-resort candidate.
    const ordered = [
      ...bases.filter((base) => !/sslip\.io/i.test(base)),
      ...bases.filter((base) => /sslip\.io/i.test(base)),
    ];
    return ordered.map((base) => ({
      url: `${base}/yt/hls.m3u8?id=${encodeURIComponent(id)}`,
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
    const fromHost = async (host) => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const startedAt = Date.now();
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer = controller ? setTimeout(() => controller.abort(), YT_HLS_TIMEOUT_MS) : null;
        try {
          let res;
          try {
            res = await fetch(
              `${host}/api/v1/videos/${encodeURIComponent(id)}?fields=title,lengthSeconds,hlsUrl&local=true`,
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
    };
    // Race every public Invidious HLS host at once: mobile carriers block
    // instances independently, and a single-host sequential walk paid the
    // full timeout per dead mirror on the way to the first working one.
    try {
      return await Promise.any(YT_HLS_HOSTS.map((host) => fromHost(host)));
    } catch (agg) {
      const errors = agg && Array.isArray(agg.errors) ? agg.errors : [agg];
      const noHls = errors.find((e) => e && /нет HLS-потока/.test(String(e.message || '')));
      throw noHls || errors[0] || new Error('YouTube (HLS): недоступен');
    }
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
    // Race every public mirror at once: mobile carriers block individual
    // Invidious hostnames, and the first host that returns a playable audio
    // format wins without waiting out a blackholed one.
    try {
      return await Promise.any(YT_ALT_HOSTS.map((host) => fromHost(host)));
    } catch (agg) {
      const errors = agg && Array.isArray(agg.errors) ? agg.errors : [agg];
      throw errors[0] || new Error('YouTube (резерв): недоступен');
    }
  }

  async ymDevice() {
    return this._serverRequest('/ym/device', { method: 'POST', body: '' });
  }

  async ymToken(deviceCode) {
    // OAuth returns {"error":"authorization_pending"} while the user has not
    // confirmed yet — that is a normal poll state, not a thrown failure.
    return this._serverRequest('/ym/token', {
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
    const data = await this._serverRequest(`/ym/api${path}`, { method, headers, body: payload });
    // Yandex wraps responses in { result: ... }; mirror desktop ymRequest().
    if (data && typeof data === 'object' && data.result !== undefined) return data.result;
    return data;
  }

  async vkIdExchange(payload = {}) {
    const data = await this._serverRequest('/vkid/exchange', {
      method: 'POST',
      body: {
        code: String(payload.code || ''),
        device_id: String(payload.device_id || ''),
        state: String(payload.state || ''),
        code_verifier: String(payload.code_verifier || ''),
      },
      allowError: true,
      hedge: false,
      timeoutMs: 30000,
    });
    return data && typeof data === 'object' ? data : { ok: false, error: 'пустой ответ VK ID' };
  }

  async vkWebCall(cookies, method, params = {}, version = '5.282') {
    const data = await this._serverRequest(`/vkweb/${encodeURIComponent(method)}`, {
      method: 'POST',
      body: {
        p: cookies.p,
        remixsid: cookies.remixsid || '',
        remixsid6: cookies.remixsid6 || '',
        remixnsid: cookies.remixnsid || '',
        params,
        v: version,
      },
    });
    return data ? data.response : null;
  }

  async vkCall(token, method, params = {}, version = '5.131') {
    if (this.vkCookies) return this.vkWebCall(this.vkCookies, method, params, '5.282');
    if (this.vkIdToken) return this._vkId(method, params, version);
    const prefix = this.vkTokenProfile === 'web' ? 'vklegacy' : 'vkkate';
    return this._vk(prefix, token, method, params, version);
  }

  async vkLegacyCall(method, token, params = {}, version = '5.131') {
    if (this.vkCookies) return this.vkWebCall(this.vkCookies, method, params, '5.282');
    if (this.vkIdToken) return this._vkId(method, params, version);
    return this._vk('vklegacy', token, method, params, version);
  }

  // VK ID access token: api.vk.com requires it in the Authorization header,
  // never in the query string. Routed through the Worker /vkid/* endpoint.
  async _vkId(method, params = {}, version = '5.131') {
    const qs = new URLSearchParams();
    qs.set('v', version);
    qs.set('lang', 'ru');
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    }
    const data = await this._serverRequest(`/vkid/${encodeURIComponent(method)}?${qs.toString()}`, {
      headers: { authorization: `Bearer ${this.vkIdToken}` },
      hedge: false,
    });
    if (data && data.error) {
      const err = new Error(`VK ${method}: ${data.error.error_msg || 'ошибка'}`);
      err.code = data.error.error_code;
      throw err;
    }
    return data ? data.response : null;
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
    const data = await this._serverRequest(`/${prefix}/${method}?${qs.toString()}`);
    if (data && data.error) {
      const err = new Error(`VK ${method}: ${data.error.error_msg || 'ошибка'}`);
      err.code = data.error.error_code;
      throw err;
    }
    return data ? data.response : null;
  }

  /**
   * Normal VK login: the server exchanges login/password (and 2FA code or
   * captcha when VK asks) for an access token. Credentials stay in memory and
   * are never persisted by the client.
   */
  async vkLogin({ login = '', password = '', code = '', validationSid = '', captchaSid = '', captchaKey = '' } = {}) {
    const payload = {
      login: String(login || ''),
      password: String(password || ''),
    };
    if (code) payload.code = String(code);
    if (validationSid) payload.validation_sid = String(validationSid);
    if (captchaSid) payload.captcha_sid = String(captchaSid);
    if (captchaKey) payload.captcha_key = String(captchaKey);
    const data = await this._serverRequest('/vklogin/token', {
      method: 'POST',
      body: payload,
      allowError: true,
      hedge: false,
      timeoutMs: 25000,
    });
    return data && typeof data === 'object' ? data : { ok: false, error: 'пустой ответ VK' };
  }

  // VK ID QR login: the server mints an anonymous QR (qr.vk.ru/ca?q=...),
  // the app polls until the VK app confirms, then the server finishes the web
  // session itself and returns p/remixsid like vkWebLoginComplete.
  async vkLoginQrStart() {
    const data = await this._serverRequest('/vklogin/qr/start', {
      method: 'POST',
      body: {},
      allowError: true,
      hedge: false,
      timeoutMs: 35000,
    });
    return data && typeof data === 'object' ? data : { ok: false, error: 'пустой ответ VK' };
  }

  async vkLoginQrPoll({ flowId = '' } = {}) {
    const data = await this._serverRequest('/vklogin/qr/poll', {
      method: 'POST',
      body: { flowId: String(flowId || '') },
      allowError: true,
      hedge: false,
      // Approval spends connect_code_auth + redirect hops + cookie settle +
      // web_token + users.get on the server before replying.
      timeoutMs: 100000,
    });
    return data && typeof data === 'object' ? data : { ok: false, state: 'error', error: 'пустой ответ VK' };
  }

  async vkLoginQrValidate({ flowId = '', code = '' } = {}) {
    const data = await this._serverRequest('/vklogin/qr/validate', {
      method: 'POST',
      body: { flowId: String(flowId || ''), code: String(code || '') },
      allowError: true,
      hedge: false,
      timeoutMs: 35000,
    });
    return data && typeof data === 'object' ? data : { ok: false, state: 'error', error: 'пустой ответ VK' };
  }

  // VK ID web login: start with login only (server gets m.vk.ru csrfHash,
  // sign_in_sat, id.vk.ru window.init and validateAccount). Password travels
  // only in the complete call and is never stored client-side.
  async vkWebLoginStart({ login = '' } = {}) {
    const data = await this._serverRequest('/vklogin/web/start', {
      method: 'POST',
      body: { login: String(login || '') },
      allowError: true,
      hedge: false,
      timeoutMs: 35000,
    });
    return data && typeof data === 'object' ? data : { ok: false, error: 'пустой ответ VK' };
  }

  async vkWebLoginContinue({ flowId = '' } = {}) {
    const data = await this._serverRequest('/vklogin/web/continue', {
      method: 'POST',
      body: { flowId: String(flowId || '') },
      allowError: true,
      hedge: false,
      timeoutMs: 30000,
    });
    return data && typeof data === 'object' ? data : { ok: false, error: 'пустой ответ VK' };
  }

  async vkWebLoginOtp({ flowId = '', method = '' } = {}) {
    const body = { flowId: String(flowId || '') };
    if (method) body.method = String(method);
    const data = await this._serverRequest('/vklogin/web/otp', {
      method: 'POST',
      body,
      allowError: true,
      hedge: false,
      timeoutMs: 35000,
    });
    return data && typeof data === 'object' ? data : { ok: false, error: 'пустой ответ VK' };
  }

  async vkWebLoginComplete({ flowId = '', password = '', code = '', captchaKey = '' } = {}) {
    const body = {
      flowId: String(flowId || ''),
      password: String(password || ''),
    };
    if (code) body.code = String(code);
    if (captchaKey) body.captchaKey = String(captchaKey);
    const data = await this._serverRequest('/vklogin/web/complete', {
      method: 'POST',
      body,
      allowError: true,
      hedge: false,
      // Server may spend up to ~20 s on connect_authorize, up to 10 s settling
      // VK login cookies and then exchange them for web_token + users.get.
      timeoutMs: 65000,
    });
    return data && typeof data === 'object' ? data : { ok: false, error: 'пустой ответ VK' };
  }
}
