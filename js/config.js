// Build-time defaults. PROXY_URL is the deployed Cloudflare Pages proxy; the
// Worker proxy is kept as an automatic fallback. The user can override the
// primary in Settings → Прокси.
export const PROXY_URL = 'https://vkmu-proxy.pages.dev';
export const PROXY_URLS = [
  PROXY_URL,
  'https://vkmu-proxy-ru1.vkmu-proxy-ru1.workers.dev',
];
export const APP_VERSION = '0.1.2';
