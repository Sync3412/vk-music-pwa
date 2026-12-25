// Build-time defaults. PROXY_URL is the deployed Cloudflare Pages proxy; the
// Worker and alternate Pages/Worker projects form a fleet the app health-checks
// in the background and ranks by measured latency and stream readiness. The
// first two entries are kept stable for automatic fallback; the rest widen the
// reachable set when an ISP blocks a specific hostname or Cloudflare colo. The
// user can override the primary in Settings → Прокси.
export const PROXY_URL = 'https://vkmu-proxy.pages.dev';
export const PROXY_URLS = [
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
export const PROXY_FLEET = PROXY_URLS.slice();
export const PROXY_STATS_KEY = 'vkmu_proxy_stats_v1';
export const APP_VERSION = '0.2.6';
