import assert from 'node:assert/strict';
import { Api } from '../js/api.js';
import { PROXY_URL, PROXY_FLEET, PROXY_STATS_KEY } from '../js/config.js';

const jsonResponse = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

const fakeJson = (data, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => data,
  text: async () => JSON.stringify(data),
});

const fakeText = (text, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => null,
  text: async () => text,
});

const MOBILE_PROFILE = {
  effectiveType: '4g',
  saveData: false,
  isMobile: true,
  hedgeDelayMs: 280,
  probeTimeoutMs: 4000,
  deepTimeoutMs: 6000,
  probeConcurrency: 10,
  maxHedge: 3,
};

function installMemoryStorage() {
  const previous = globalThis.localStorage;
  const map = new Map();
  globalThis.localStorage = {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
    clear: () => map.clear(),
  };
  return () => {
    if (previous === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previous;
  };
}

async function withFetchMock(mock, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = mock;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

// Cellular ranking: workers.dev is preferred over pages.dev because some RU
// carriers drop pages.dev while workers.dev stays reachable. An explicit user
// override still ranks first, and desktop Wi-Fi keeps PROXY_URL first.
{
  const restore = installMemoryStorage();
  try {
    const api = new Api(() => '');
    api.applyProfile(MOBILE_PROFILE);
    assert.equal(api.networkClass, 'cellular');
    assert.equal(api.sweepLimit, 24);
    const ranked = api.rankedBases();
    assert.match(ranked[0], /\.workers\.dev$/);
    assert.ok(ranked.slice(0, 5).every((base) => base.endsWith('.workers.dev')));

    const custom = new Api(() => 'https://my-proxy.example');
    custom.applyProfile(MOBILE_PROFILE);
    assert.equal(custom.rankedBases()[0], 'https://my-proxy.example');

    const desktop = new Api(() => '');
    assert.equal(desktop.networkClass, 'fast');
    assert.equal(desktop.sweepLimit, 0);
    assert.equal(desktop.rankedBases()[0], PROXY_URL);
  } finally {
    restore();
  }
}

// Learned blocked family: several pages.dev health failures with no stream
// success demote the entire pages family below workers even on fast profiles.
{
  const restore = installMemoryStorage();
  try {
    const api = new Api(() => '');
    const pages = PROXY_FLEET.filter((base) => base.endsWith('.pages.dev')).slice(0, 3);
    for (const base of pages) api._recordHealth(base, false, 4000, 'timeout 4.0s');
    api.applyProfile(MOBILE_PROFILE);
    const ranked = api.rankedBases();
    assert.match(ranked[0], /\.workers\.dev$/);
    assert.ok(ranked.indexOf(pages[0]) > 10, 'blocked pages family is demoted');
  } finally {
    restore();
  }
}

// Automatic sweep on cellular is bounded and family-diverse, keeping the
// remembered cellular winner first; desktop fast profiles still sweep all.
{
  const restore = installMemoryStorage();
  try {
    const api = new Api(() => '');
    api.applyProfile(MOBILE_PROFILE);
    const sweep = api.sweepBases();
    assert.ok(sweep.length > 0 && sweep.length <= 24);
    assert.ok(sweep.some((base) => base.endsWith('.pages.dev')));
    assert.ok(sweep.some((base) => base.endsWith('.workers.dev')));
    const wk = PROXY_FLEET.find((base) => base.includes('wk01.'));
    api._rememberNetBase(wk);
    assert.equal(api.sweepBases()[0], wk);

    const desktop = new Api(() => '');
    assert.equal(desktop.sweepBases().length, PROXY_FLEET.length);
  } finally {
    restore();
  }
}

// Startup health race on cellular is bounded: scanning a dead network probes
// only the 24-host sweep instead of firing 114 TLS handshakes.
{
  const restore = installMemoryStorage();
  try {
    const api = new Api(() => '');
    api.applyProfile({ ...MOBILE_PROFILE, probeTimeoutMs: 120 });
    const calls = [];
    await withFetchMock(
      async (url) => {
        calls.push(String(url));
        throw new TypeError('Failed to fetch');
      },
      async () => {
        await assert.rejects(() => api.health(), /прокси не ответил/);
      }
    );
    assert.equal(calls.length, 24);
  } finally {
    restore();
  }
}

// Startup health on cellular picks a reachable worker even when every
// pages.dev host is blackholed.
{
  const restore = installMemoryStorage();
  try {
    const api = new Api(() => '');
    api.applyProfile(MOBILE_PROFILE);
    const calls = [];
    let winner = '';
    await withFetchMock(
      async (url) => {
        const u = String(url);
        calls.push(u);
        if (/\.pages\.dev\//.test(u)) throw new TypeError('blocked pages.dev');
        if (u.endsWith('/health')) {
          winner = u.replace(/\/health$/, '');
          return jsonResponse({ ok: true, ts: 1 });
        }
        throw new TypeError('unexpected ' + u);
      },
      async () => {
        const data = await api.health();
        assert.equal(data.ok, true);
      }
    );
    assert.match(winner, /\.workers\.dev$/);
    assert.equal(api.base(), winner);
    assert.equal(calls[0], `${winner}/health`);
  } finally {
    restore();
  }
}

// Background probeFleet on cellular sweeps only its bounded subset, tolerates
// blocked pages.dev, and selects a worker that serves both deep probes.
{
  const restore = installMemoryStorage();
  try {
    const api = new Api(() => '');
    api.applyProfile({ ...MOBILE_PROFILE, probeTimeoutMs: 200, deepTimeoutMs: 200 });
    const calls = [];
    await withFetchMock(
      async (url) => {
        const u = String(url);
        calls.push(u);
        if (/\.pages\.dev\//.test(u)) throw new TypeError('blocked pages.dev');
        const base = PROXY_FLEET.find((b) => u.startsWith(b + '/')) || '';
        if (u.endsWith('/health')) return fakeJson({ ok: true, ts: 1 });
        if (u.includes('/sc/stream?')) {
          return fakeJson({ url: `${base}/sc/audio?id=337832878`, protocol: 'progressive' });
        }
        if (u.includes('/yt/hls.m3u8?')) return fakeText('#EXTM3U\n#EXT-X-VERSION:7\n');
        throw new TypeError('unexpected ' + u);
      },
      async () => {
        const summary = await api.probeFleet();
        assert.ok(summary.tested > 0 && summary.tested <= 24);
        assert.match(summary.best, /\.workers\.dev$/);
        assert.equal(api.base(), summary.best);
        assert.equal(summary.bestSc, true);
        assert.equal(summary.bestYt, true);
        const healthUrls = calls.filter((u) => u.endsWith('/health'));
        assert.ok(healthUrls.some((u) => /\.pages\.dev\//.test(u)), 'sweep still covers both families');
        assert.ok(healthUrls.some((u) => /\.workers\.dev\//.test(u)));
        assert.equal(healthUrls.length, summary.tested);
      }
    );
    const saved = JSON.parse(globalThis.localStorage.getItem(PROXY_STATS_KEY) || '{}');
    assert.ok(Object.keys(saved).some((base) => base.endsWith('.workers.dev')));
  } finally {
    restore();
  }
}

// A request stuck on a dead pages.dev active base on cellular fails over
// immediately to the ranked workers.dev origins.
{
  const restore = installMemoryStorage();
  try {
    const api = new Api(() => '');
    api.applyProfile(MOBILE_PROFILE);
    api.hedgeDelayMs = 5;
    api.activeBase = PROXY_URL;
    const calls = [];
    await withFetchMock(
      async (url) => {
        const u = String(url);
        calls.push(u);
        if (u.startsWith(`${PROXY_URL}/`)) throw new TypeError('blocked pages.dev');
        if (/\.workers\.dev\//.test(u) && u.includes('/sc/search')) {
          return jsonResponse({ collection: [{ providerId: '7', title: 'Winner' }] });
        }
        throw new TypeError('unexpected ' + u);
      },
      async () => {
        const list = await api.scSearch('query', 5);
        assert.equal(list[0].title, 'Winner');
      }
    );
    assert.match(api.base(), /\.workers\.dev$/);
    assert.ok(calls.some((u) => u.startsWith(`${PROXY_URL}/`)));
  } finally {
    restore();
  }
}

console.log('mobile-proxy.test.mjs: PASS');
