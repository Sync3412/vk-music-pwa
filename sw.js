// Static shell caching only. API calls and audio streams always go to the
// network: SoundCloud/YouTube stream URLs expire within minutes.
//
// Strategy is network-first so a deploy is picked up on the next load instead
// of being pinned behind a stale cache-first shell (that is how old app.js
// versions kept running for days). The cache is the offline fallback.
const CACHE = 'vkmu-pwa-v83';
// Evaluated while the previous worker is still active, so an update (unlike a
// first install) can refresh open pages once it takes over. iOS standalone
// PWAs stay resident for days and never navigate on their own.
const SW_REPLACED_OLD_WORKER = !!(self.registration && self.registration.active);
const PRECACHE = [
  './',
  './index.html',
  './css/styles.css?v=83',
  './js/account.js?v=83',
  './js/app.js?v=83',
  './js/api.js?v=83',
  './js/artists.js?v=83',
  './js/config.js?v=83',
  './js/device.js?v=83',
  './js/download.js?v=83',
  './js/log.js?v=83',
  './js/offline.js?v=83',
  './js/player.js?v=83',
  './js/queue.js?v=83',
  './js/resolver.js?v=83',
  './js/score.js?v=83',
  './js/source.js?v=83',
  './js/spotify.js?v=83',
  './js/store.js?v=83',
  './js/wave.js?v=83',
  './js/yandex.js?v=83',
  './js/vk.js?v=83',
  './js/watchdog.js?v=83',
  './vendor/hls.min.js',
  './vendor/qrcode.js',
  './vendor/vkid-sdk.js',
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
            // Conditional revalidation (ETag/304) reuses the HTTP cache for
            // unchanged files instead of forcing ~1 MiB to re-download on
            // every service-worker version bump.
            fetch(new Request(url, { cache: 'no-cache' }))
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

function reloadStaleClients() {
  // After skipWaiting + claim the old shell page is still running in memory.
  // Navigate every open window onto the fresh shell so a deploy lands without
  // a manual restart (iOS home-screen apps otherwise keep old JS/CSS alive).
  // Never await navigation here: a hidden/deferred tab can hold navigate()
  // pending and block worker activation, freezing every fetch behind it.
  self.clients
    .matchAll({ type: 'window', includeUncontrolled: true })
    .then((list) => {
      for (const client of list) {
        try {
          client.postMessage({ type: 'sw-takeover' });
        } catch {
          // postMessage unavailable on this client
        }
        if (typeof client.navigate === 'function') {
          try {
            client.navigate(client.url).catch(() => null);
          } catch {
            // navigation refused for this client
          }
        }
      }
    })
    .catch(() => {
      // clients API unavailable: the app-side controllerchange handler covers it
    });
}

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
      .then(() => {
        if (SW_REPLACED_OLD_WORKER) reloadStaleClients();
      })
  );
});

// Lets the page tell a relay-capable worker (this version or newer) from an
// older shell-only worker that may still control the page during an update.
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'ythls-ping') {
    const port = event.ports && event.ports[0];
    if (port) port.postMessage({ ythls: true });
  }
  // A waiting worker can be promoted from the page instead of waiting for
  // every tab of the old shell to close (never happens in an installed PWA).
  if (event.data && event.data.type === 'skip-waiting') {
    self.skipWaiting();
  }
});

function cachePut(request, res) {
  if (!res || !res.ok || res.status === 206) return;
  const copy = res.clone();
  caches.open(CACHE).then((cache) => cache.put(request, copy)).catch(() => {});
}

/* --- iOS YouTube HLS relay ------------------------------------------------
   iOS AVPlayer sends HTTP Range requests for HLS segments. The Invidious
   companion answers a Range request on /videoplayback with an empty 200
   text/plain, which aborts native playback. These two same-origin routes
   stay inside the listener's own network: the playlist is rewritten so its
   segments point here, and segments are fetched whole without Range and
   served back with proper 206 slices. */

function ytHlsProxyUrl(target) {
  return new URL('ythls-seg?u=' + encodeURIComponent(target), self.registration.scope).toString();
}

// The public companion load-balances across several backends and its
// googlevideo URLs are IP-bound, so a single backend can answer 403/5xx for a
// moment. Re-issuing the request usually lands on a backend that serves it.
function ytHlsSegmentCandidates(upstream) {
  const urls = [upstream];
  try {
    const u = new URL(upstream);
    // Invidious companion hands out signed URLs on either the front door
    // (yt.chocolatemoo53.com) or a concrete backend (yt-comp6.chocolatemoo53.com).
    // Try the front door plus a few backends: one backend's googlevideo token
    // can be temporarily rejected while another serves the same range.
    if (/(^|\.)chocolatemoo53\.com$/i.test(u.hostname) && u.pathname.includes('videoplayback')) {
      for (const host of ['yt.chocolatemoo53.com', 'yt-comp1.chocolatemoo53.com', 'yt-comp2.chocolatemoo53.com', 'yt-comp3.chocolatemoo53.com']) {
        if (host === u.hostname) continue;
        const alt = new URL(upstream);
        alt.hostname = host;
        const href = alt.toString();
        if (!urls.includes(href)) urls.push(href);
      }
    }
  } catch {
    // keep original only
  }
  return urls;
}

async function fetchYtHlsUpstream(upstream, { segment = false } = {}) {
  const list = segment ? ytHlsSegmentCandidates(upstream) : [upstream, upstream];
  let last = null;
  for (let i = 0; i < list.length; i++) {
    if (i > 0) await new Promise((resolve) => setTimeout(resolve, 120));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    try {
      const res = await fetch(list[i], {
        cache: 'no-store',
        referrer: self.location.origin + '/',
        signal: controller.signal,
      });
      if (res.ok) return res;
      last = res;
      // Only a transient auth/backend failure is worth another backend;
      // a real 4xx means this segment is gone and should fail closed fast.
      if (res.status !== 403 && res.status !== 429 && res.status < 500) return res;
      if (res.body && typeof res.body.cancel === 'function') res.body.cancel().catch(() => {});
    } catch (err) {
      last = err;
    } finally {
      clearTimeout(timer);
    }
  }
  return last;
}

async function handleYtHlsPlaylist(request, url) {
  const upstream = url.searchParams.get('u') || '';
  if (!/^https:\/\//i.test(upstream)) return new Response('bad upstream', { status: 400 });
  const res = await fetchYtHlsUpstream(upstream);
  if (!res || res instanceof Error) return new Response('playlist unreachable', { status: 502 });

  if (!res.ok) return new Response('playlist ' + res.status, { status: 502 });
  const text = await res.text();
  let base;
  try {
    base = new URL(upstream);
  } catch {
    return new Response('bad upstream', { status: 400 });
  }
  const proxied = (raw) => {
    try {
      return ytHlsProxyUrl(new URL(raw, base).toString());
    } catch {
      return raw;
    }
  };
  const lines = String(text).split(/\r?\n/).map((line) => {
    const trimmed = line.trim();
    if (!trimmed) return line;
    if (trimmed.startsWith('#')) {
      return line.replace(/URI="([^"]+)"/g, (m, raw) => 'URI="' + proxied(raw) + '"');
    }
    return proxied(trimmed);
  });
  const body = new TextEncoder().encode(lines.join('\n'));
  const headers = {
    'content-type': 'application/vnd.apple.mpegurl',
    'accept-ranges': 'bytes',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
  };
  return rangeResponse(request, body, headers);
}

function rangeResponse(request, buf, headers) {
  const total = buf.byteLength;
  const range = request.headers.get('range');
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/i.exec(range.trim());
    if (m) {
      let start = m[1] === '' ? null : Number(m[1]);
      let end = m[2] === '' ? null : Number(m[2]);
      if (start === null && end !== null) {
        start = Math.max(0, total - end);
        end = total - 1;
      } else {
        if (start === null) start = 0;
        if (end === null || end >= total) end = total - 1;
      }
      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
        return new Response(null, {
          status: 416,
          headers: { ...headers, 'content-range': `bytes */${total}` },
        });
      }
      const slice = buf.slice(start, end + 1);
      return new Response(request.method === 'HEAD' ? null : slice, {
        status: 206,
        headers: {
          ...headers,
          'content-range': `bytes ${start}-${end}/${total}`,
          'content-length': String(slice.byteLength),
        },
      });
    }
  }
  return new Response(request.method === 'HEAD' ? null : buf, {
    status: 200,
    headers: { ...headers, 'content-length': String(total) },
  });
}

async function handleYtHlsSegment(request, url) {
  const upstream = url.searchParams.get('u') || '';
  if (!/^https:\/\//i.test(upstream)) return new Response('bad upstream', { status: 400 });
  const res = await fetchYtHlsUpstream(upstream, { segment: true });
  if (!res || res instanceof Error) return new Response('segment unreachable', { status: 502 });
  if (!res.ok) {
    return new Response(await res.text().catch(() => ''), {
      status: res.status,
      headers: { 'content-type': 'text/plain', 'cache-control': 'no-store' },
    });
  }
  const buf = await res.arrayBuffer();
  const headers = {
    'content-type': 'video/mp2t',
    'accept-ranges': 'bytes',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
  };
  return rangeResponse(request, buf, headers);
}

async function networkFirstNavigation(event, request) {
  const cache = await caches.open(CACHE);
  const network = fetch(request, { cache: 'no-cache' })
    .then((res) => {
      if (res && res.ok) cache.put(request, res.clone()).catch(() => {});
      return res;
    })
    .catch(() => null);
  const timeout = new Promise((resolve) => setTimeout(() => resolve(null), 3000));
  const fresh = await Promise.race([network, timeout]);
  if (fresh) return fresh;
  // Offline / high-latency fallback: the cached shell responds immediately
  // while the network request keeps running in the background.
  const hit =
    (await cache.match(request)) ||
    (await cache.match('./index.html')) ||
    (await cache.match('./'));
  if (hit) return hit;
  const late = await network;
  if (late) return late;
  return new Response('offline', { status: 503, statusText: 'Offline' });
}

async function staleWhileRevalidate(event, request) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(request);
  const network = fetch(request, { cache: 'no-cache' })
    .then((res) => {
      if (res && res.ok && res.status !== 206) cache.put(request, res.clone()).catch(() => {});
      return res;
    })
    .catch(() => null);
  if (hit) {
    // Return cached subresource instantly; revalidate in the background so
    // a deploy (which bumps CACHE and repopulates it) is still picked up.
    event.waitUntil(network);
    return hit;
  }
  const fresh = await network;
  if (fresh) return fresh;
  return new Response('offline', { status: 503, statusText: 'Offline' });
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (url.origin === self.location.origin) {
    if (url.pathname.endsWith('/ythls.m3u8') && (request.method === 'GET' || request.method === 'HEAD')) {
      event.respondWith(handleYtHlsPlaylist(request, url));
      return;
    }
    if (url.pathname.endsWith('/ythls-seg') && (request.method === 'GET' || request.method === 'HEAD')) {
      event.respondWith(handleYtHlsSegment(request, url));
      return;
    }
  }
  if (request.method !== 'GET') return;
  if (url.origin !== self.location.origin) return; // API / CDN / covers: network only
  if (url.pathname.includes('/api/')) return;
  if (request.headers.has('range')) return; // audio byte ranges bypass the cache

  // Navigations stay network-first so a deploy lands on the next load with a
  // fast cached-shell fallback. Versioned static assets are stale-while-
  // revalidated: instant cache hit, one conditional ETag revalidation in the
  // background, and the CACHE bump on deploy replaces them wholesale.
  if (request.mode === 'navigate') {
    event.respondWith(networkFirstNavigation(event, request));
    return;
  }
  event.respondWith(staleWhileRevalidate(event, request));
});
