// Static shell caching only. API calls and audio streams always go to the
// network: SoundCloud/YouTube stream URLs expire within minutes.
//
// Strategy is network-first so a deploy is picked up on the next load instead
// of being pinned behind a stale cache-first shell (that is how old app.js
// versions kept running for days). The cache is the offline fallback.
const CACHE = 'vkmu-pwa-v19';
const PRECACHE = [
  './',
  './index.html',
  './css/styles.css',
  './js/app.js',
  './js/api.js',
  './js/config.js',
  './js/log.js',
  './js/player.js',
  './js/resolver.js',
  './js/score.js',
  './js/source.js',
  './js/store.js',
  './js/wave.js',
  './js/yandex.js',
  './js/vk.js',
  './vendor/hls.min.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) =>
        Promise.all(
          PRECACHE.map((url) =>
            fetch(new Request(url, { cache: 'reload' }))
              .then((res) => {
                if (res && res.ok) return cache.put(url, res);
                return null;
              })
              .catch(() => null)
          )
        )
      )
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function cachePut(request, res) {
  if (!res || !res.ok || res.status === 206) return;
  const copy = res.clone();
  caches.open(CACHE).then((cache) => cache.put(request, copy)).catch(() => {});
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return; // API / CDN / covers: network only
  if (url.pathname.includes('/api/')) return;
  if (request.headers.has('range')) return; // audio byte ranges bypass the cache

  // Network first, cache as offline fallback. A 3.5s stall falls back to the
  // cached shell while the network request keeps filling the cache.
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE);
      const network = fetch(request, { cache: 'no-cache' })
        .then((res) => {
          if (res && res.ok) {
            cache.put(request, res.clone()).catch(() => {});
          }
          return res;
        })
        .catch(() => null);

      const timeout = new Promise((resolve) => setTimeout(() => resolve(null), 3500));
      const fresh = await Promise.race([network, timeout]);
      if (fresh) return fresh;

      const hit = await cache.match(request);
      if (hit) return hit;
      // Navigation offline: serve the shell; other assets: wait for network.
      if (request.mode === 'navigate') {
        const shell = (await cache.match('./index.html')) || (await cache.match('./'));
        if (shell) return shell;
      }
      const late = await network;
      if (late) return late;
      return new Response('offline', { status: 503, statusText: 'Offline' });
    })()
  );
});
