// Build-time defaults. PROXY_URL is the deployed Cloudflare Pages proxy; the
// Worker and alternate Pages/Worker projects form a fleet the app health-checks
// in the background and ranks by measured latency and stream readiness. The
// first two entries are kept stable for automatic fallback; the rest widen the
// reachable set when an ISP blocks a specific hostname or Cloudflare colo. The
// user can override the primary in Settings → Прокси.
//
// Names deliberately mix three families:
//   - vkmu-proxy-alt*  original Pages/Worker projects (first 21 entries)
//   - wk01..wk28        Workers on the same account, neutral hostnames
//   - short Pages names + vkmu-app  neutral hostnames that do not contain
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
];

const WK_WORKERS = Array.from({ length: 28 }, (_, i) => {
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
// Accounts + cloud library Worker (worker/wrangler.toml, KV binding ACCOUNTS).
// A future Windows port talks to this same base URL; see docs/ACCOUNT_API.md.
export const ACCOUNT_URL = 'https://vkmu-accounts.vkmu-proxy-ru1.workers.dev';
// Optional default Spotify app Client ID (Authorization Code + PKCE public
// client, no secret). Can also be entered in Settings → Spotify: stored in
// localStorage on that device only and never synced to the cloud account.
export const SPOTIFY_CLIENT_ID = '';
export const APP_VERSION = '0.9.1';
