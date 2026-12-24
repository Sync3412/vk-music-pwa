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

console.log('proxy-fallback.test.mjs: PASS');
