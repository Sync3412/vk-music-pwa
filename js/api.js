import { PROXY_URL, PROXY_URLS } from './config.js';

// Direct client-side fallback for YouTube tracks the Cloudflare proxy cannot
// extract (YouTube bot-checks datacenter egress). The public Invidious API
// answers from the listener's own network and returns a native audio URL, so
// playback stays in the HTMLAudioElement and continues in the background on iOS.
const YT_ALT_HOST = 'https://yt.chocolatemoo53.com';
const YT_ALT_TIMEOUT_MS = 6000;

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
    if (res.status >= 500) err.retryable = true;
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

  /** Candidate proxy bases in preference order (configured, same-origin, defaults). */
  candidates() {
    const list = [];
    const add = (value) => {
      const base = String(value || '').trim().replace(/\/+$/, '');
      if (base && !list.includes(base)) list.push(base);
    };
    add(this.getConfiguredProxy());
    // When the app is served by the combined Worker, its own origin is a proxy
    // too; the /health race below only selects it if it actually answers.
    if (
      typeof location !== 'undefined' &&
      location &&
      /^https?:$/.test(location.protocol || '') &&
      location.origin
    ) {
      add(location.origin);
    }
    for (const url of PROXY_URLS) add(url);
    add(PROXY_URL);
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
      // Walking multiple candidates before a winner is known: keep each
      // attempt bounded so a blocked domain does not stall a search for 20 s.
      const attemptTimeout = bases.length > 1 && !this.activeBase ? Math.min(timeoutMs, 6000) : timeoutMs;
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

  async scStream(providerId) {
    return this.request(`/sc/stream?id=${encodeURIComponent(providerId)}`);
  }

  async ytSearch(query, limit = 20) {
    const data = await this.request(`/yt/search?q=${encodeURIComponent(query)}&limit=${limit}`);
    return Array.isArray(data.collection) ? data.collection : [];
  }

  ytStream(videoId) {
    return {
      url: `${this.base()}/yt/stream?id=${encodeURIComponent(videoId)}`,
      protocol: 'http',
    };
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
    const id = String(videoId || '').trim();
    if (!/^[A-Za-z0-9_-]{6,20}$/.test(id)) throw new Error('некорректный YouTube id');
    return {
      url: `${YT_ALT_HOST}/latest_version?id=${encodeURIComponent(id)}&itag=140&local=true`,
      protocol: 'http',
      mimeType: 'audio/mp4; codecs="mp4a.40.2"',
      alt: 'invidious',
      ytKind: 'direct',
    };
  }

  async ytAltStream(videoId) {
    const id = String(videoId || '').trim();
    if (!/^[A-Za-z0-9_-]{6,20}$/.test(id)) throw new Error('некорректный YouTube id');
    // The public Invidious API is occasionally flaky (500 / empty formats) but
    // usually answers in ~1.5 s; a fast failure is retried once, a timeout is
    // already expensive enough to return to the resolver.
    for (let attempt = 0; attempt < 2; attempt++) {
      const startedAt = Date.now();
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      let timer = null;
      if (controller) timer = setTimeout(() => controller.abort(), YT_ALT_TIMEOUT_MS);
      try {
        let res;
        try {
          res = await fetch(
            `${YT_ALT_HOST}/api/v1/videos/${encodeURIComponent(id)}?fields=title,author,lengthSeconds,adaptiveFormats&local=true`,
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
