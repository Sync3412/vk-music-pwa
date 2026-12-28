// Build-time defaults. PROXY_URL is the deployed Cloudflare Pages proxy; the
// Worker and alternate Pages/Worker projects form a fleet the app health-checks
// in the background and ranks by measured latency and stream readiness. The
// first two entries are kept stable for automatic fallback; the rest widen the
// reachable set when an ISP blocks a specific hostname or Cloudflare colo. The
// user can override the primary in Settings → Прокси.
//
// Names deliberately mix three families:
//   - vkmu-proxy-alt*  original Pages/Worker projects (first 21 entries)
//   - wk01..wk81        Workers on the same account, neutral hostnames
//   - short Pages names  neutral hostnames that do not contain
//                                   "proxy", for carriers filtering by keyword
export const PROXY_URL = 'https://vkmu-proxy.pages.dev';

const LEGACY = [
  PROXY_URL,
  'https://vkmu-proxy-ru1.vkmu-proxy-ru1.workers.dev',
  'https://vkmu-proxy-alt1.pages.dev',
  'https://vkmu-proxy-alt1.vkmu-proxy-ru1.workers.dev',
  'https://vkmu-proxy-alt2.pages.dev',
  'https://vkmu-proxy-alt2.vkmu-proxy-ru1.workers.dev',
  'https://vkmu-proxy-alt3.pages.dev',
  'https://vkmu-proxy-alt3.vkmu-proxy-ru1.workers.dev',
  'https://vkmu-proxy-alt4.pages.dev',
  'https://vkmu-proxy-alt4.vkmu-proxy-ru1.workers.dev',
  'https://vkmu-proxy-alt5.pages.dev',
  'https://vkmu-proxy-alt5.vkmu-proxy-ru1.workers.dev',
  'https://vkmu-proxy-alt6.pages.dev',
  'https://vkmu-proxy-alt6.vkmu-proxy-ru1.workers.dev',
  'https://vkmu-proxy-alt7.pages.dev',
  'https://vkmu-proxy-alt7.vkmu-proxy-ru1.workers.dev',
  'https://vkmu-proxy-alt8.vkmu-proxy-ru1.workers.dev',
  'https://vkmu-proxy-alt9.vkmu-proxy-ru1.workers.dev',
  'https://vkmu-proxy-alt10.vkmu-proxy-ru1.workers.dev',
  'https://vkmu-proxy-alt11.vkmu-proxy-ru1.workers.dev',
  'https://vkmu-proxy-alt12.vkmu-proxy-ru1.workers.dev',
  // Own VPS relay (Node + nginx, same worker/core.js). Datacenter egress with
  // fast international link: measured 2-3x faster than Cloudflare workers for
  // SoundCloud resolve/HLS control requests, so the fleet ranker lifts it to
  // the top once its health probe reports the lower latency.
  'https://45.87.245.127.sslip.io/api',
];

const WK_WORKERS = Array.from({ length: 81 }, (_, i) => {
  const n = String(i + 1).padStart(2, '0');
  return `https://wk${n}.vkmu-proxy-ru1.workers.dev`;
});

// Account limit: 20 Pages projects total. 8 legacy + these 12 neutral names
// use every slot; new hosts must go on Workers.
export const PAGES_NEUTRAL = [
  'm1x7q',
  's4k9d',
  't2p8w',
  'r6n3z',
  'k5v2c',
  'b9h4j',
  'd3w8y',
  'f7q2m',
  'g4z9t',
  'j8c3n',
  'l2r7p',
  'n6x4k',
].map((name) => `https://${name}.pages.dev`);

export const PROXY_URLS = [...LEGACY, ...WK_WORKERS, ...PAGES_NEUTRAL];
export const PROXY_FLEET = PROXY_URLS.slice();
export const PROXY_STATS_KEY = 'vkmu_proxy_stats_v1';
// Per-network-class best origin memory (Wi-Fi vs cellular vs save-data).
export const PROXY_NET_KEY = 'vkmu_proxy_net_v1';
// Accounts + cloud library Worker (worker/wrangler.toml, KV binding ACCOUNTS).
// A future Windows port talks to this same base URL; see docs/ACCOUNT_API.md.
export const ACCOUNT_URL = 'https://vkmu-accounts.vkmu-proxy-ru1.workers.dev';
export const APP_VERSION = '0.9.17';
