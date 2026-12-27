import { handle as proxyHandle } from './core.js';

// Routes implemented by the proxy core. The PWA host answers these on its own
// origin so playback and search work even when every dedicated proxy hostname
// is blocked by the carrier; everything else is served from the static assets.
const PROXY_PREFIXES = ['/sc', '/track', '/yt', '/vk', '/vklegacy', '/vkkate', '/vkweb', '/vklogin', '/ym', '/sp'];

function isProxyRoute(pathname) {
  if (pathname === '/health') return true;
  return PROXY_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(prefix + '/'));
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (isProxyRoute(url.pathname)) {
      return proxyHandle(request, env, ctx);
    }
    return env.ASSETS.fetch(request);
  },
};
