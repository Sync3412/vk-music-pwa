import assert from 'node:assert/strict';
import { Api } from '../js/api.js';
import { PROXY_URL, PROXY_URLS } from '../js/config.js';

const jsonResponse = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

async function withFetchMock(mock, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = mock;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

const BACKUP = PROXY_URLS[1];
assert.ok(BACKUP && BACKUP !== PROXY_URL, 'config should expose a distinct backup proxy');

// Startup health race: dead primary is skipped and the reachable backup is cached.
{
  const calls = [];
  const api = new Api(() => 'https://dead-proxy.test');
  await withFetchMock(
    async (url) => {
      const u = String(url);
      calls.push(u);
      if (u === `${BACKUP}/health`) return jsonResponse({ ok: true, ts: 1 });
      throw new TypeError('Failed to fetch');
    },
    async () => {
      const data = await api.health();
      assert.equal(data.ok, true);
      assert.equal(api.base(), BACKUP);
    }
  );
  assert.ok(calls.includes('https://dead-proxy.test/health'));
  assert.ok(calls.includes(`${BACKUP}/health`));
}

// A request walks candidates on a network/5xx failure and remembers the winner.
{
  const calls = [];
  let pagesUp = true;
  const api = new Api(() => 'https://dead-proxy.test');
  await withFetchMock(
    async (url) => {
      const u = String(url);
      calls.push(u);
      if (u.startsWith('https://dead-proxy.test/')) throw new TypeError('Failed to fetch');
      if (u.startsWith(`${PROXY_URL}/sc/search`)) {
        if (!pagesUp) return new Response('<html>bad gateway</html>', { status: 502 });
        return jsonResponse({ collection: [{ providerId: '1', title: 'First' }] });
      }
      if (u.startsWith(`${BACKUP}/sc/search`)) {
        return jsonResponse({ collection: [{ providerId: '2', title: 'Backup' }] });
      }
      throw new TypeError('unexpected ' + u);
    },
    async () => {
      const first = await api.scSearch('test', 5);
      assert.equal(first[0].title, 'First');
      assert.equal(api.base(), PROXY_URL);

      // Active proxy dies with HTTP 502: the same request falls through to backup
      // and updates base() so stream URLs follow the working proxy.
      pagesUp = false;
      const second = await api.scSearch('test', 5);
      assert.equal(second[0].title, 'Backup');
      assert.equal(api.base(), BACKUP);
      assert.equal(api.ytStream('vid123').url, `${BACKUP}/yt/stream?id=vid123`);
    }
  );
  assert.ok(calls.filter((u) => u.startsWith('https://dead-proxy.test/')).length >= 1);
}

// A blackholed proxy is aborted by its timeout and must not win the race.
{
  const api = new Api(() => 'https://blackhole-proxy.test');
  let aborted = false;
  await withFetchMock(
    (url, opts) => {
      const u = String(url);
      if (u.startsWith('https://blackhole-proxy.test/')) {
        return new Promise((_resolve, reject) => {
          if (opts && opts.signal) {
            opts.signal.addEventListener('abort', () => {
              aborted = true;
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            });
          }
        });
      }
      if (u === `${BACKUP}/health`) return Promise.resolve(jsonResponse({ ok: true }));
      return Promise.reject(new TypeError('Failed to fetch'));
    },
    async () => {
      const winner = await api._raceHealth(40);
      assert.equal(winner.base, BACKUP);
      assert.equal(api.base(), BACKUP);
    }
  );
  assert.equal(aborted, true);
}

// A non-JSON 404/403 from an asset host is not the proxy answering: the
// candidate walk must continue to the next origin instead of aborting.
{
  const calls = [];
  const api = new Api(() => 'https://asset-host.test');
  await withFetchMock(
    async (url) => {
      const u = String(url);
      calls.push(u);
      if (u.startsWith('https://asset-host.test/')) {
        return new Response('<html>404 Not Found</html>', {
          status: 404,
          headers: { 'content-type': 'text/html' },
        });
      }
      if (u.startsWith(`${PROXY_URL}/sc/search`)) {
        return jsonResponse({ collection: [{ providerId: '3', title: 'Real' }] });
      }
      throw new TypeError('unexpected ' + u);
    },
    async () => {
      const list = await api.scSearch('q', 5);
      assert.equal(list[0].title, 'Real');
      assert.equal(api.base(), PROXY_URL);
    }
  );
  assert.ok(calls.some((u) => u.startsWith(`${PROXY_URL}/sc/search`)));
}

// A JSON {error} body is the proxy itself speaking (e.g. SoundCloud track not
// found): do not burn time replaying the same request on every backup origin.
{
  const calls = [];
  const api = new Api(() => 'https://proxy-a.test');
  await withFetchMock(
    async (url) => {
      const u = String(url);
      calls.push(u);
      if (u.startsWith('https://proxy-a.test/sc/stream')) {
        return jsonResponse({ error: 'нет доступного потока SoundCloud' }, 404);
      }
      if (u.startsWith('https://proxy-b.test/sc/stream')) {
        return jsonResponse({ url: 'https://proxy-b.test/sc/audio?id=1', protocol: 'progressive' });
      }
      throw new TypeError('unexpected ' + u);
    },
    async () => {
      await assert.rejects(() => api.scStream('1'), /нет доступного потока/);
      assert.ok(!calls.some((u) => u.startsWith('https://proxy-b.test/')));
    }
  );
}

// Candidate list: deduped, configured proxy first, known proxies before the
// page origin, and dev fallback last.
{
  globalThis.location = { protocol: 'https:', origin: 'https://sync3412.github.io' };
  try {
    const api = new Api(() => `${PROXY_URL}/`);
    const list = api.candidates();
    assert.equal(list[0], PROXY_URL);
    assert.equal(list.filter((x) => x === PROXY_URL).length, 1);
    assert.ok(list.includes(BACKUP));
    assert.ok(list.indexOf(BACKUP) < list.indexOf('https://sync3412.github.io'));
    assert.ok(list.indexOf('https://sync3412.github.io') < list.indexOf('./api'));
  } finally {
    delete globalThis.location;
  }
}

console.log('proxy-fallback.test.mjs: PASS');


// Login POSTs are multi-hop (auth page + validate + sendOtp): they must use the
// caller's attemptTimeoutMs instead of the 6s short-POST failover window, and
// keep credentials for the captcha-session cookies.
{
  const calls = [];
  const api = new Api(() => 'https://dead-proxy.test');
  const started = Date.now();
  await withFetchMock(
    async (url, opts) => {
      const u = String(url);
      calls.push({ url: u, credentials: opts && opts.credentials });
      if (u.startsWith('https://slow-login.test/')) {
        return await new Promise((resolve, reject) => {
          const sig = opts && opts.signal;
          if (sig && sig.aborted) return reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          if (sig) sig.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
        });
      }
      if (u === 'https://fast-login.test/vklogin/start') {
        return jsonResponse({ challenge: { type: 'otp', method: 'sms' } });
      }
      throw new TypeError('unexpected ' + u);
    },
    async () => {
      const res = await api.request('/vklogin/start', {
        method: 'POST',
        bases: ['https://slow-login.test', 'https://fast-login.test'],
        attemptTimeoutMs: 150,
        timeoutMs: 3000,
        credentials: 'include',
        body: { login: '79990000000', state: '' },
      });
      assert.equal(res.challenge.type, 'otp');
    }
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 100 && elapsed < 2000, 'first attempt should abort near attemptTimeoutMs, took ' + elapsed);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].credentials, 'include');
  assert.equal(calls[1].credentials, 'include');
}
