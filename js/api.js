import { PROXY_URL } from './config.js';

async function parseResponse(res) {
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  if (!res.ok) {
    const msg =
      (data && (data.error_description || (typeof data.error === 'string' && data.error) || data.error?.message)) ||
      `HTTP ${res.status}`;
    const err = new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
    err.status = res.status;
    throw err;
  }
  if (data && data.error) {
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
  /** @param {() => string} getConfiguredProxy */
  constructor(getConfiguredProxy) {
    this.getConfiguredProxy = getConfiguredProxy;
    this.vkCookies = null;
  }

  setVkCookies(cookies) {
    this.vkCookies = cookies && cookies.p && cookies.remixsid ? { ...cookies } : null;
  }

  base() {
    const configured = String(this.getConfiguredProxy() || '').trim();
    const base = configured || PROXY_URL || './api';
    return base.replace(/\/+$/, '');
  }

  async request(path, { method = 'GET', body, headers = {} } = {}) {
    const opts = { method, headers: { ...headers } };
    if (body !== undefined && body !== null) {
      if (typeof body === 'string' || body instanceof URLSearchParams || body instanceof FormData) {
        opts.body = body;
      } else {
        opts.headers['content-type'] = 'application/json';
        opts.body = JSON.stringify(body);
      }
    }
    let res;
    try {
      res = await fetch(this.base() + path, opts);
    } catch (e) {
      throw new Error(`сеть/прокси недоступны (${e.message})`);
    }
    return parseResponse(res);
  }

  async health() {
    return this.request('/health');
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

  async ymDevice() {
    return this.request('/ym/device', { method: 'POST', body: '' });
  }

  async ymToken(deviceCode) {
    return this.request('/ym/token', { method: 'POST', body: { device_code: deviceCode } });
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
