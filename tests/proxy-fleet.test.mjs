import assert from 'node:assert/strict';
import { Api } from '../js/api.js';
import { PROXY_URL, PROXY_URLS, PROXY_FLEET, PROXY_STATS_KEY, PROXY_NET_KEY } from '../js/config.js';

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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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

// Fleet config: many distinct HTTPS origins, primary and backup stay first.
{
  assert.ok(PROXY_FLEET.length >= 20, 'fleet should expose at least 20 proxies');
  const unique = new Set(PROXY_FLEET);
  assert.equal(unique.size, PROXY_FLEET.length, 'fleet origins must be unique');
  for (const base of PROXY_FLEET) assert.match(base, /^https:\/\//);
  assert.equal(PROXY_URLS[0], PROXY_URL);
  assert.notEqual(PROXY_URLS[1], PROXY_URL);
  assert.ok(PROXY_URLS.includes('https://vkmu-proxy-ru1.vkmu-proxy-ru1.workers.dev'));
  assert.ok(PROXY_FLEET.includes('https://vkmu-proxy-alt12.vkmu-proxy-ru1.workers.dev'));
  assert.ok(PROXY_FLEET.includes('https://wk01.vkmu-proxy-ru1.workers.dev'));
  assert.ok(PROXY_FLEET.includes('https://wk20.vkmu-proxy-ru1.workers.dev'));
  assert.ok(PROXY_FLEET.includes('https://wk28.vkmu-proxy-ru1.workers.dev'));
  assert.ok(PROXY_FLEET.includes('https://wk30.vkmu-proxy-ru1.workers.dev'));
  assert.ok(PROXY_FLEET.includes('https://wk53.vkmu-proxy-ru1.workers.dev'));
  assert.ok(PROXY_FLEET.includes('https://wk54.vkmu-proxy-ru1.workers.dev'));
  assert.ok(PROXY_FLEET.includes('https://wk81.vkmu-proxy-ru1.workers.dev'));
  assert.ok(PROXY_FLEET.includes('https://m1x7q.pages.dev'));
  assert.ok(PROXY_FLEET.includes('https://n6x4k.pages.dev'));
  assert.ok(PROXY_FLEET.includes('https://45.87.245.127.sslip.io/api'), 'own VPS relay is part of the fleet');
  assert.equal(PROXY_FLEET.length, 115);
  const neutral = PROXY_FLEET.filter((b) => !/proxy/i.test(b));
  assert.ok(neutral.length >= 12, 'at least 12 fleet hosts avoid the word proxy');
}

// Background probeFleet: health sweep all origins, deep-test top candidates,
// rank fastest reachable proxy and persist scores.
{
  const restoreStorage = installMemoryStorage();
  const originalFetch = globalThis.fetch;
  const calls = [];
  const fast = PROXY_URLS[1];
  const medium = PROXY_URLS[2];
  const dead = PROXY_URLS[3];
  const deepCalls = [];
  try {
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      calls.push(u);
      const base = PROXY_FLEET.find((b) => u.startsWith(b + '/')) || '';
      if (u.endsWith('/health')) {
        if (base === dead) return fakeJson({ ok: false }, 503);
        const delay = base === fast ? 0 : base === medium ? 45 : base === PROXY_URL ? 90 : 160;
        if (delay > 0) await sleep(delay);
        return fakeJson({ ok: true, ts: 1, colo: 'TST' });
      }
      if (u.includes('/sc/stream?')) {
        deepCalls.push({ url: u, base });
        return fakeJson({ url: `${base}/sc/audio?id=337832878`, protocol: 'progressive' });
      }
      if (u.includes('/yt/hls.m3u8?')) {
        deepCalls.push({ url: u, base });
        return fakeText('#EXTM3U\n#EXT-X-VERSION:7\n');
      }
      throw new TypeError('unexpected fetch ' + u);
    };
    const api = new Api(() => '');
    api.probeTimeoutMs = 500;
    api.deepTimeoutMs = 500;
    const summary = await api.probeFleet();
    assert.equal(summary.tested, PROXY_FLEET.length);
    assert.equal(summary.alive, PROXY_FLEET.length - 1);
    assert.equal(summary.best, fast);
    assert.equal(summary.deepTested, 3);
    assert.equal(summary.deepOk, 3);
    assert.equal(api.base(), fast);
    assert.ok(calls.some((u) => u === `${dead}/health`));
    assert.ok(deepCalls.some((c) => c.base === fast && c.url.includes('/sc/stream?id=337832878')));
    assert.ok(deepCalls.some((c) => c.base === fast && c.url.includes('/yt/hls.m3u8?id=kJQP7kiw5Fk')));
    assert.ok(deepCalls.length <= 6, 'deep readiness probe should only test top candidates');
    const saved = JSON.parse(globalThis.localStorage.getItem(PROXY_STATS_KEY));
    assert.equal(saved[fast].healthOk, true);
    assert.equal(saved[fast].ytOk, true);
    assert.equal(saved[fast].scOk, true);
    assert.equal(saved[dead].healthOk, false);
    assert.equal(api.probeStale(60000), false);

    // A new Api instance on the next launch starts from persisted ranking.
    const restored = new Api(() => '');
    assert.equal(restored.rankedBases()[0], fast);
    assert.equal(restored.base(), fast);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
}

// Deep failures demote a proxy: top candidate that cannot stream loses rank.
{
  const restoreStorage = installMemoryStorage();
  const originalFetch = globalThis.fetch;
  const bad = PROXY_URLS[1];
  const good = PROXY_URLS[2];
  try {
    globalThis.fetch = async (url) => {
      const u = String(url);
      const base = PROXY_FLEET.find((b) => u.startsWith(b + '/')) || '';
      if (u.endsWith('/health')) {
        if (base === bad) return fakeJson({ ok: true, ts: 1 });
        await sleep(base === good ? 70 : 150);
        return fakeJson({ ok: true, ts: 1 });
      }
      if (base === bad) {
        return fakeJson({ error: 'YouTube stream: bot check' }, 502);
      }
      if (u.includes('/sc/stream?')) return fakeJson({ url: `${base}/sc/audio?id=1`, protocol: 'progressive' });
      if (u.includes('/yt/hls.m3u8?')) return fakeText('#EXTM3U\n');
      throw new TypeError('unexpected fetch ' + u);
    };
    const api = new Api(() => '');
    api.probeTimeoutMs = 500;
    api.deepTimeoutMs = 500;
    const summary = await api.probeFleet();
    assert.equal(summary.deepOk, 2, 'only two of the top three can serve both streams');
    assert.notEqual(summary.best, bad, 'proxy with failed deep stream probe must not rank first');
    assert.equal(api.base(), good);
    const status = api.fleetStatus();
    assert.ok(status.findIndex((x) => x.base === good) < status.findIndex((x) => x.base === bad));
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
}

// Hedged request: a blackholed first proxy cannot hold the request for the
// full timeout; the second ranked proxy starts after hedgeDelayMs and wins.
{
  const originalFetch = globalThis.fetch;
  const calls = [];
  let aborted = false;
  try {
    globalThis.fetch = (url, opts = {}) => {
      const u = String(url);
      calls.push(u);
      if (u.startsWith('https://blackhole.test/')) {
        return new Promise((_resolve, reject) => {
          if (opts.signal) {
            opts.signal.addEventListener('abort', () => {
              aborted = true;
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            });
          }
        });
      }
      if (u.startsWith(`${PROXY_URL}/sc/search`)) {
        return Promise.resolve(jsonResponse({ collection: [{ providerId: '7', title: 'Winner' }] }));
      }
      return Promise.reject(new TypeError('unexpected ' + u));
    };
    const api = new Api(() => 'https://blackhole.test');
    api.hedgeDelayMs = 15;
    const t0 = Date.now();
    const list = await api.scSearch('hedge', 5);
    const elapsed = Date.now() - t0;
    assert.equal(list[0].title, 'Winner');
    assert.equal(api.base(), PROXY_URL);
    assert.ok(elapsed < 300, `hedged request took ${elapsed}ms`);
    assert.ok(calls.some((u) => u.startsWith('https://blackhole.test/sc/search')));
    assert.ok(calls.some((u) => u.startsWith(`${PROXY_URL}/sc/search`)));
    assert.equal(aborted, true, 'losing hedge request should be aborted');
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// Ranked YouTube stream candidates give the resolver multiple proxy origins.
{
  const api = new Api(() => '');
  const streams = api.ytStreamCandidates('kJQP7kiw5Fk');
  assert.equal(streams.length, 3);
  assert.ok(streams.every((s) => s.url.endsWith('/yt/stream?id=kJQP7kiw5Fk')));
  assert.equal(new Set(streams.map((s) => new URL(s.url).origin)).size, 3);
  const hls = api.ytProxyHlsCandidates('kJQP7kiw5Fk');
  assert.ok(hls.length >= PROXY_FLEET.length);
  assert.ok(hls.every((s) => s.protocol === 'hls' && s.ytKind === 'proxy-hls'));
}

// Blocked /health (carrier HTML stub or timeout) must not bury a proxy that
// still streams: deep probe tests the origins even when health is 0, picks the
// working one, and records the failure reason for the Settings diagnostic.
{
  const restoreStorage = installMemoryStorage();
  const originalFetch = globalThis.fetch;
  const htmlStub = () =>
    new Response('<!doctype html><html><body>blocked</body></html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    });
  const winnerBase = PROXY_FLEET[2];
  const timeoutBase = PROXY_FLEET[1];
  let abortedTimeouts = 0;
  try {
    globalThis.fetch = (url, opts = {}) => {
      const u = String(url);
      const base = PROXY_FLEET.find((b) => u.startsWith(b + '/')) || '';
      if (u.endsWith('/health')) {
        if (base === timeoutBase) {
          return new Promise((_resolve, reject) => {
            if (opts.signal) {
              opts.signal.addEventListener('abort', () => {
                abortedTimeouts++;
                const err = new Error('aborted');
                err.name = 'AbortError';
                reject(err);
              });
            }
          });
        }
        return Promise.resolve(htmlStub());
      }
      if (base === winnerBase && u.includes('/sc/stream?')) {
        return Promise.resolve(fakeJson({ url: `${base}/sc/audio?id=1`, protocol: 'progressive' }));
      }
      if (base === winnerBase && u.includes('/yt/hls.m3u8?')) {
        return Promise.resolve(fakeText('#EXTM3U\n'));
      }
      return Promise.resolve(fakeJson({ error: 'nope' }, 404));
    };
    const api = new Api(() => '');
    api.probeTimeoutMs = 120;
    api.deepTimeoutMs = 300;
    const summary = await api.probeFleet();
    assert.equal(summary.aliveHealth, 0, 'no proxy passed the health endpoint');
    assert.equal(summary.deepTested, 5, 'deep probe falls back to five candidates when health is dead');
    assert.equal(summary.deepOk, 1);
    assert.equal(summary.alive, 1);
    assert.equal(summary.best, winnerBase);
    assert.equal(api.base(), winnerBase, 'a streaming proxy is selected even with blocked /health');
    assert.ok(abortedTimeouts >= 1, 'timeout proxy must be aborted, not hang the sweep');
    const status = api.fleetStatus();
    assert.equal(status[0].base, winnerBase, 'deep-ok proxy ranks first');
    assert.equal(status.find((x) => x.base === timeoutBase).healthErr.startsWith('timeout'), true);
    assert.equal(status.find((x) => x.base === PROXY_FLEET[0]).healthErr, 'html');
    const report = api.fleetReport();
    assert.match(report, /alive=1/);
    assert.match(report, /health=false/);
    assert.match(report, /\[timeout/);
  } finally {
    globalThis.fetch = originalFetch;
    restoreStorage();
  }
}

// Device profile tuning drives probe concurrency/hedging and per-network-class
// origin memory: the best origin on cellular does not override Wi-Fi ranking.
{
  const restoreStorage = installMemoryStorage();
  try {
    const api = new Api(() => '');
    api.applyProfile({
      effectiveType: '4g',
      saveData: false,
      isMobile: true,
      hedgeDelayMs: 280,
      probeTimeoutMs: 4000,
      deepTimeoutMs: 6000,
      probeConcurrency: 10,
      maxHedge: 3,
    });
    assert.equal(api.networkClass, 'cellular');
    assert.equal(api.hedgeDelayMs, 280);
    assert.equal(api.probeTimeoutMs, 4000);
    assert.equal(api.deepTimeoutMs, 6000);
    assert.equal(api.probeConcurrency, 10);
    assert.equal(api.maxHedge, 3);

    const cellularBest = PROXY_URLS.find((b) => b.includes('wk01'));
    assert.ok(cellularBest);
    api._rememberNetBase(cellularBest);
    const stored = JSON.parse(globalThis.localStorage.getItem(PROXY_NET_KEY));
    assert.equal(stored.cellular, cellularBest);

    const restored = new Api(() => '');
    restored.applyProfile({ effectiveType: '4g', saveData: false, isMobile: true });
    assert.equal(restored.rankedBases()[0], cellularBest, 'remembered cellular origin ranks first');

    restored.applyProfile({ effectiveType: '4g', saveData: false, isMobile: false });
    assert.equal(restored.networkClass, 'fast');
    assert.equal(restored.rankedBases()[0], PROXY_URL, 'another network class keeps its own ranking');

    restored.applyProfile({ saveData: true, effectiveType: '4g', isMobile: true });
    assert.equal(restored.networkClass, 'save');
    restored.applyProfile({ saveData: false, effectiveType: '3g', isMobile: false });
    assert.equal(restored.networkClass, 'slow');
    restored.applyProfile({
      effectiveType: '2g',
      saveData: false,
      isMobile: false,
      probeConcurrency: 200,
      maxHedge: 99,
    });
    assert.equal(restored.probeConcurrency, 24);
    assert.equal(restored.maxHedge, 4);
  } finally {
    restoreStorage();
  }
}

console.log('proxy-fleet.test.mjs: PASS');
