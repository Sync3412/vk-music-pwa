// Device / platform / network profile. Pure detection so tests can pass a fake
// environment; applyDeviceProfile() publishes the result on <html> data-*
// attributes that adaptive CSS and startup heuristics read. No dependencies.

function readNavigator() {
  return typeof navigator !== 'undefined' && navigator ? navigator : {};
}

function readWindow() {
  return typeof window !== 'undefined' && window ? window : {};
}

function mediaQuery(input, query) {
  if (typeof input.matchMedia === 'function') {
    try {
      return input.matchMedia(query);
    } catch {
      return null;
    }
  }
  if (typeof matchMedia === 'function') {
    try {
      return matchMedia(query);
    } catch {
      return null;
    }
  }
  return null;
}

function mediaMatches(input, query) {
  const mq = mediaQuery(input, query);
  return !!(mq && mq.matches);
}

function versionOf(text, re) {
  const m = String(text || '').match(re);
  return m ? Number(m[1]) || 0 : 0;
}

export function detectBrowser(userAgent = '', uaData = null) {
  const ua = String(userAgent || '');
  const brands = uaData && Array.isArray(uaData.brands)
    ? uaData.brands.map((b) => `${b && b.brand ? b.brand : ''} ${b && b.version ? b.version : ''}`).join(' ')
    : '';
  const probe = brands || ua;
  let browser = 'other';
  if (/YaBrowser|Yandex/i.test(probe)) browser = 'yandex';
  else if (/VKAndroidApp|VKapp|VKClient|VK\.com|vk\.com/i.test(probe)) browser = 'vk';
  else if (/SamsungBrowser/i.test(probe)) browser = 'samsung';
  else if (/OPR\/|Opera|Opera Mini/i.test(probe)) browser = 'opera';
  else if (/Edg\/|EdgA|EdgiOS|Edge\//i.test(probe)) browser = 'edge';
  else if (/Firefox\/|FxiOS/i.test(probe)) browser = 'firefox';
  else if (/CriOS|Chrome\/|Chromium/i.test(probe)) browser = 'chrome';
  else if (/Safari/i.test(probe)) browser = 'safari';
  let engine = 'other';
  if (/Gecko\/|Firefox\/|FxiOS/i.test(ua)) engine = 'gecko';
  else if (/CriOS|Chrome\/|Chromium|Edg\/|EdgA|OPR\/|SamsungBrowser|YaBrowser/i.test(ua)) engine = 'blink';
  else if (/AppleWebKit|Safari|Version\//i.test(ua)) engine = 'webkit';
  const browserVersion =
    browser === 'yandex' ? versionOf(ua, /YaBrowser\/(\d+)/i)
    : browser === 'samsung' ? versionOf(ua, /SamsungBrowser\/(\d+)/i)
    : browser === 'opera' ? versionOf(ua, /(?:OPR|Opera)\/(\d+)/i)
    : browser === 'edge' ? versionOf(ua, /(?:Edg|EdgA|EdgiOS)\/(\d+)/i)
    : browser === 'firefox' ? versionOf(ua, /(?:Firefox|FxiOS)\/(\d+)/i)
    : browser === 'chrome' ? versionOf(ua, /(?:CriOS|Chrome)\/(\d+)/i)
    : browser === 'safari' ? versionOf(ua, /Version\/(\d+)/i)
    : 0;
  return { browser, browserVersion, engine };
}

/**
 * @param {object} [input] optional overrides (tests / explicit environments):
 *   userAgent, uaData, platform, maxTouchPoints, innerWidth, innerHeight,
 *   devicePixelRatio, screenWidth, screenHeight, standalone, matchMedia,
 *   touch, coarsePointer, reducedMotion, saveData, effectiveType, downlink,
 *   hardwareConcurrency, deviceMemory, canPlayHls, language.
 */
export function detectDevice(input = {}) {
  const nav = readNavigator();
  const win = readWindow();
  const ua = String(input.userAgent ?? nav.userAgent ?? '');
  const uaData = input.uaData !== undefined ? input.uaData : (nav.userAgentData || null);
  const platformRaw = String(input.platform ?? nav.platform ?? (uaData && uaData.platform) ?? '');
  const maxTouchPoints = Number(input.maxTouchPoints ?? nav.maxTouchPoints ?? 0) || 0;
  const viewportWidth = Number(input.innerWidth ?? win.innerWidth ?? 0) || 0;
  const viewportHeight = Number(input.innerHeight ?? win.innerHeight ?? 0) || 0;
  const screenWidth = Number(input.screenWidth ?? (typeof screen !== 'undefined' && screen ? screen.width : 0) ?? viewportWidth) || viewportWidth;
  const screenHeight = Number(input.screenHeight ?? (typeof screen !== 'undefined' && screen ? screen.height : 0) ?? viewportHeight) || viewportHeight;
  const dpr = Number(input.devicePixelRatio ?? win.devicePixelRatio ?? 1) || 1;

  const iPadDesktop = /Mac/i.test(platformRaw) && maxTouchPoints > 1;
  const isIOS = /iP(hone|ad|od)/i.test(ua) || iPadDesktop;
  const isAndroid = /Android/i.test(ua);
  const isWindows = /Windows/i.test(platformRaw) || /Windows NT/i.test(ua);
  const isMac = !iPadDesktop && (/Mac/i.test(platformRaw) || /Macintosh/i.test(ua));
  const isChromeOS = /CrOS/i.test(ua);
  const isLinux = !isAndroid && !isChromeOS && (/Linux/i.test(platformRaw) || /Linux/i.test(ua));
  const platform = isIOS ? 'ios'
    : isAndroid ? 'android'
    : isChromeOS ? 'chromeos'
    : isWindows ? 'windows'
    : isMac ? 'macos'
    : isLinux ? 'linux'
    : 'other';

  const uaMobile = /Mobi|iPhone|iPod|Windows Phone|IEMobile|Opera Mini|Android.*Mobile/i.test(ua);
  const uaTablet = /iPad/i.test(ua) || iPadDesktop || (/Android/i.test(ua) && !/Mobile/i.test(ua)) || /Tablet|PlayBook|Silk/i.test(ua);
  const coarseInput = typeof input.coarsePointer === 'boolean' ? input.coarsePointer : null;
  const coarse = coarseInput !== null ? coarseInput : mediaMatches(input, '(pointer: coarse)');
  const touchInput = typeof input.touch === 'boolean' ? input.touch : null;
  const touch = touchInput !== null
    ? touchInput
    : maxTouchPoints > 0 || uaMobile || uaTablet || (typeof win !== 'undefined' && 'ontouchstart' in win);
  const uaDataMobile = uaData && typeof uaData.mobile === 'boolean' ? uaData.mobile : null;

  let device = 'desktop';
  if (uaTablet) device = 'tablet';
  else if (isIOS) device = 'phone';
  else if (isAndroid) device = uaMobile ? 'phone' : 'tablet';
  else if (uaMobile || uaDataMobile === true) device = 'phone';
  else if ((coarse || touch) && viewportWidth > 0 && viewportWidth < 700 && maxTouchPoints > 0) device = 'phone';
  else if ((coarse || uaDataMobile === true) && viewportWidth > 0 && viewportWidth < 1024 && maxTouchPoints > 1) device = 'tablet';

  const { browser, browserVersion, engine } = detectBrowser(ua, uaData);
  const osVersion = isIOS
    ? versionOf(ua, /(?:OS|Version)\/(\d+(?:[._]\d+)?)/i) || (iPadDesktop ? versionOf(platformRaw, /(\d+)/) : 0)
    : isAndroid ? versionOf(ua, /Android\s+(\d+(?:\.\d+)?)/i) : 0;

  const width = viewportWidth || screenWidth || 1024;
  const height = viewportHeight || screenHeight || 768;
  const orientation = width > height ? 'landscape' : 'portrait';
  const size = width < 380 ? 'xs' : width < 640 ? 'sm' : width < 900 ? 'md' : 'lg';

  const conn = nav.connection || nav.mozConnection || nav.webkitConnection || null;
  const saveData = typeof input.saveData === 'boolean' ? input.saveData : !!(conn && conn.saveData === true);
  const effectiveType = String(input.effectiveType ?? (conn && conn.effectiveType) ?? '').toLowerCase();
  const downlink = Number(input.downlink ?? (conn && conn.downlink) ?? 0) || 0;
  const hardwareConcurrency = Number(input.hardwareConcurrency ?? nav.hardwareConcurrency ?? 0) || 0;
  const deviceMemory = Number(input.deviceMemory ?? nav.deviceMemory ?? 0) || 0;

  const slowNetwork = effectiveType === 'slow-2g' || effectiveType === '2g';
  const lowEnd = saveData || slowNetwork || (deviceMemory > 0 && deviceMemory <= 2) || (hardwareConcurrency > 0 && hardwareConcurrency <= 2);

  const standalone = typeof input.standalone === 'boolean'
    ? input.standalone
    : (mediaMatches(input, '(display-mode: standalone)') || nav.standalone === true);
  const reducedMotion = typeof input.reducedMotion === 'boolean'
    ? input.reducedMotion
    : mediaMatches(input, '(prefers-reduced-motion: reduce)');
  const language = String(input.language ?? nav.language ?? 'ru');

  // Player/platform capability hints. iOS WebKit only plays native HLS; other
  // engines need hls.js/MSE or the native audio path.
  const nativeHls = typeof input.canPlayHls === 'boolean'
    ? input.canPlayHls
    : !!(isIOS || (browser === 'safari' && engine === 'webkit'));

  // Startup heuristics: faster connections/devices can afford deeper prefetch
  // and a wider race; slow/data-saver profiles keep traffic bounded.
  const prefetchAhead = lowEnd || (effectiveType && effectiveType !== '4g') ? 1 : device === 'desktop' ? 3 : 2;
  const probeConcurrency = lowEnd ? 6 : device === 'desktop' ? 16 : device === 'tablet' ? 12 : 10;
  const probeTimeoutMs = lowEnd ? 3500 : device === 'desktop' ? 3200 : 4000;
  const deepTimeoutMs = lowEnd ? 5000 : 6000;
  const hedgeDelayMs = lowEnd || slowNetwork ? 450 : device === 'desktop' ? 180 : 280;

  // Explicit layout mode per device family: a wide desktop gets a left side
  // navigation column, tablet stays a centered wide column with bottom tabs,
  // phone keeps the bottom tab bar. Layout is driven by the physical device
  // (not only viewport width) so an iPad in split view still lays out as tablet.
  const wide = width >= 1024;
  const navMode = device === 'desktop' && wide ? 'side' : 'bottom';
  const layout =
    device === 'desktop'
      ? navMode === 'side'
        ? 'desktop-side'
        : 'desktop'
      : device === 'tablet'
        ? orientation === 'landscape'
          ? 'tablet-landscape'
          : 'tablet'
        : orientation === 'landscape'
          ? 'phone-landscape'
          : 'phone';
  const contentMaxWidth =
    device === 'desktop' ? (navMode === 'side' ? 1240 : 960) : device === 'tablet' ? 900 : 600;
  const touchTarget = device === 'phone' ? (isIOS ? 44 : isAndroid ? 48 : 44) : device === 'tablet' ? 44 : 36;
  const searchDebounceMs = lowEnd ? 280 : device === 'desktop' ? 140 : device === 'tablet' ? 180 : 220;
  // Stream-resolution watchdog budget. A track with no audio URL after this
  // much foreground time is auto-skipped; once a stream URL exists, slow
  // audio buffering is never treated as a skipped track. The stall hints stay
  // in the profile for diagnostics/older clients.
  const stallLoadMs = lowEnd ? 11000 : device === 'desktop' ? 8000 : 9000;
  const stallMidMs = lowEnd ? 9000 : device === 'desktop' ? 6500 : 7000;
  const loadTimeoutMs = lowEnd ? 14000 : device === 'desktop' ? 9000 : device === 'tablet' ? 10500 : 11500;
  const maxHedge = lowEnd || slowNetwork ? 2 : 3;

  const profile = {
    userAgent: ua,
    platform,
    osVersion,
    device,
    isPhone: device === 'phone',
    isTablet: device === 'tablet',
    isDesktop: device === 'desktop',
    isMobile: device !== 'desktop',
    isIOS,
    isAndroid,
    isWindows,
    isMac,
    isLinux,
    touch: !!touch,
    coarsePointer: !!coarse,
    pointer: coarse ? 'coarse' : 'fine',
    browser,
    browserVersion,
    engine: isIOS ? 'webkit' : engine,
    standalone,
    displayMode: standalone ? 'standalone' : 'browser',
    nativeHls,
    viewport: { width, height, screenWidth, screenHeight, dpr, orientation, size },
    layout,
    nav: navMode,
    wide,
    contentMaxWidth,
    touchTarget,
    reducedMotion,
    saveData,
    effectiveType,
    downlink,
    lowEnd,
    hardwareConcurrency,
    deviceMemory,
    language,
    prefetchAhead,
    probeConcurrency,
    probeTimeoutMs,
    deepTimeoutMs,
    hedgeDelayMs,
    maxHedge,
    searchDebounceMs,
    stallLoadMs,
    stallMidMs,
    loadTimeoutMs,
  };
  const version = osVersion ? ` ${osVersion}` : '';
  profile.label = `${platform}${version} · ${device} · ${browser}${browserVersion ? ' ' + browserVersion : ''} · ${width}×${height}@${dpr}${standalone ? ' · pwa' : ''}`;
  profile.diag = {
    platform,
    osVersion,
    device,
    browser,
    browserVersion,
    engine: profile.engine,
    touch: profile.touch,
    pointer: profile.pointer,
    standalone,
    nativeHls,
    viewport: profile.viewport,
    layout,
    nav: navMode,
    contentMaxWidth,
    touchTarget,
    reducedMotion,
    saveData,
    effectiveType: effectiveType || 'unknown',
    lowEnd,
    prefetchAhead,
    probeConcurrency,
    probeTimeoutMs,
    deepTimeoutMs,
    hedgeDelayMs,
    maxHedge,
    searchDebounceMs,
    stallLoadMs,
    stallMidMs,
    loadTimeoutMs,
  };
  return profile;
}

/** Publish the profile as html[data-*] attributes for CSS and diagnostics. */
export function applyDeviceProfile(profile, root = null) {
  const target = root || (typeof document !== 'undefined' && document && document.documentElement ? document.documentElement : null);
  if (!target || !profile) return null;
  const dataset = target.dataset || (target.dataset = {});
  dataset.device = profile.device;
  dataset.platform = profile.platform;
  dataset.browser = profile.browser;
  dataset.engine = profile.engine || '';
  dataset.pointer = profile.pointer;
  dataset.touch = profile.touch ? 'true' : 'false';
  dataset.standalone = profile.standalone ? 'true' : 'false';
  dataset.reducedMotion = profile.reducedMotion ? 'true' : 'false';
  dataset.saveData = profile.saveData ? 'true' : 'false';
  dataset.lowEnd = profile.lowEnd ? 'true' : 'false';
  dataset.orientation = profile.viewport ? profile.viewport.orientation : 'portrait';
  dataset.viewport = profile.viewport ? profile.viewport.size : 'sm';
  dataset.network = profile.effectiveType || 'unknown';
  dataset.layout = profile.layout || (profile.device === 'desktop' ? 'desktop' : profile.device === 'tablet' ? 'tablet' : 'phone');
  dataset.nav = profile.nav || 'bottom';
  dataset.landscape = profile.viewport && profile.viewport.orientation === 'landscape' ? 'true' : 'false';
  if (target.style && typeof target.style.setProperty === 'function' && profile.viewport) {
    target.style.setProperty('--app-vh', `${profile.viewport.height}px`);
    target.style.setProperty('--app-dpr', String(profile.viewport.dpr || 1));
    if (profile.contentMaxWidth) target.style.setProperty('--app-maxw', `${profile.contentMaxWidth}px`);
    if (profile.touchTarget) target.style.setProperty('--touch-target', `${profile.touchTarget}px`);
  }
  return target;
}

/** Re-run detection on resize/orientation/media/network changes. */
export function watchDeviceProfile(onChange) {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return () => {};
  let timer = null;
  const handler = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      try {
        if (typeof onChange === 'function') onChange(detectDevice());
      } catch {
        // profile refresh must never break the app
      }
    }, 120);
  };
  window.addEventListener('resize', handler, { passive: true });
  window.addEventListener('orientationchange', handler, { passive: true });
  window.addEventListener('pageshow', handler, { passive: true });
  if (window.visualViewport && typeof window.visualViewport.addEventListener === 'function') {
    try {
      window.visualViewport.addEventListener('resize', handler, { passive: true });
    } catch {
      // visualViewport unavailable
    }
  }
  if (typeof matchMedia === 'function') {
    try {
      const mq = matchMedia('(prefers-reduced-motion: reduce)');
      if (mq && typeof mq.addEventListener === 'function') mq.addEventListener('change', handler);
    } catch {
      // older Safari lacks MediaQueryList events
    }
    try {
      const displayMq = matchMedia('(display-mode: standalone)');
      if (displayMq && typeof displayMq.addEventListener === 'function') displayMq.addEventListener('change', handler);
    } catch {
      // display-mode media query unavailable
    }
  }
  try {
    const conn = readNavigator().connection;
    if (conn && typeof conn.addEventListener === 'function') conn.addEventListener('change', handler);
  } catch {
    // NetworkInformation unavailable
  }
  return () => {
    if (timer) clearTimeout(timer);
    window.removeEventListener('resize', handler);
    window.removeEventListener('orientationchange', handler);
    window.removeEventListener('pageshow', handler);
    if (window.visualViewport && typeof window.visualViewport.removeEventListener === 'function') {
      try {
        window.visualViewport.removeEventListener('resize', handler);
      } catch {
        // ignore
      }
    }
  };
}
