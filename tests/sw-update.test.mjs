import assert from 'node:assert/strict';

// Load sw.js twice as isolated module instances: once as an update taking over
// from an older active worker and once as a first install.
function shimWorker({ update, keys }) {
  const listeners = {};
  const deleted = [];
  const navigated = [];
  const notified = [];
  const claimed = [];
  let skipWaitingCalls = 0;
  globalThis.self = {
    location: { origin: 'https://app.test', href: 'https://app.test/' },
    registration: { scope: 'https://app.test/', active: update ? { state: 'activated' } : null },
    addEventListener(type, fn) {
      (listeners[type] || (listeners[type] = [])).push(fn);
    },
    skipWaiting() {
      skipWaitingCalls++;
      return Promise.resolve();
    },
    clients: {
      claim() {
        claimed.push(true);
        return Promise.resolve();
      },
      matchAll(opts) {
        assert.equal(opts.type, 'window');
        assert.equal(opts.includeUncontrolled, true);
        return Promise.resolve([
          {
            url: 'https://app.test/',
            postMessage(msg) {
              notified.push(msg);
            },
            navigate(url) {
              navigated.push(url);
              return Promise.resolve(null);
            },
          },
          {
            url: 'https://app.test/?from=pwa',
            postMessage(msg) {
              notified.push(msg);
            },
            navigate(url) {
              navigated.push(url);
              return Promise.resolve(null);
            },
          },
          { url: 'https://app.test/no-navigate', postMessage(msg) { notified.push(msg); } },
        ]);
      },
    },
  };
  globalThis.caches = {
    keys: async () => keys,
    delete: async (key) => {
      deleted.push(key);
      return true;
    },
    open: async () => ({ put: async () => {}, match: async () => null }),
  };
  return {
    listeners,
    deleted,
    navigated,
    notified,
    claimed,
    skipWaitingCalls: () => skipWaitingCalls,
  };
}

async function runActivate(listeners) {
  let waited = null;
  listeners.activate[0]({
    waitUntil(promise) {
      waited = promise;
    },
  });
  assert.ok(waited, 'activate must call waitUntil');
  await waited;
}

// Update takeover: old caches purged, clients claimed, every open window
// navigated onto the fresh shell (iOS home-screen PWAs otherwise stay stale).
{
  const w = shimWorker({ update: true, keys: ['vkmu-pwa-v83', 'vkmu-pwa-v85'] });
  await import('../sw.js?case=update');
  await runActivate(w.listeners);
  // Client refresh is fire-and-forget: activation must not wait on navigate().
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(w.deleted, ['vkmu-pwa-v83']);
  assert.equal(w.claimed.length, 1);
  assert.equal(w.notified.length, 3);
  assert.deepEqual(w.notified[0], { type: 'sw-takeover' });
  assert.deepEqual(w.navigated, ['https://app.test/', 'https://app.test/?from=pwa']);

  // A waiting worker can be promoted by the page.
  w.listeners.message[0]({ data: { type: 'skip-waiting' } });
  assert.equal(w.skipWaitingCalls(), 1);
  // Relay ping still answers on its port.
  let pong = null;
  w.listeners.message[0]({
    data: { type: 'ythls-ping' },
    ports: [{ postMessage: (msg) => (pong = msg) }],
  });
  assert.deepEqual(pong, { ythls: true });
}

// First install: claim the page but never force a reload/navigation.
{
  const w = shimWorker({ update: false, keys: ['vkmu-pwa-v85'] });
  await import('../sw.js?case=first-install');
  await runActivate(w.listeners);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(w.deleted, []);
  assert.equal(w.claimed.length, 1);
  assert.deepEqual(w.notified, []);
  assert.deepEqual(w.navigated, []);
}

console.log('sw-update.test.mjs: PASS');
