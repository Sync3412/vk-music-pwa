import assert from 'node:assert/strict';
import { detectBrowser, detectDevice, applyDeviceProfile, watchDeviceProfile } from '../js/device.js';

// iPhone Safari: phone, iOS, WebKit, native HLS path, coarse touch input.
{
  const ua =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
  const p = detectDevice({ userAgent: ua, innerWidth: 390, innerHeight: 844, devicePixelRatio: 3 });
  assert.equal(p.platform, 'ios');
  assert.equal(p.device, 'phone');
  assert.equal(p.isPhone, true);
  assert.equal(p.isMobile, true);
  assert.equal(p.isDesktop, false);
  assert.equal(p.browser, 'safari');
  assert.equal(p.browserVersion, 17);
  assert.equal(p.engine, 'webkit');
  assert.equal(p.nativeHls, true);
  assert.equal(p.viewport.orientation, 'portrait');
  assert.equal(p.viewport.size, 'sm');
  assert.equal(p.prefetchAhead, 2);
  assert.equal(p.probeTimeoutMs, 4000);
}

// Android Chrome phone: version parsed from Android UA, mobile flag from UA.
{
  const ua =
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';
  const p = detectDevice({ userAgent: ua, innerWidth: 412, innerHeight: 915, devicePixelRatio: 2.6 });
  assert.equal(p.platform, 'android');
  assert.equal(p.device, 'phone');
  assert.equal(p.osVersion, 14);
  assert.equal(p.browser, 'chrome');
  assert.equal(p.browserVersion, 126);
  assert.equal(p.engine, 'blink');
  assert.equal(p.touch, true);
}

// iPadOS reports a Macintosh UA; touch points expose it as a tablet.
{
  const ua =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15';
  const p = detectDevice({ userAgent: ua, platform: 'MacIntel', maxTouchPoints: 5, innerWidth: 1024, innerHeight: 1366 });
  assert.equal(p.platform, 'ios');
  assert.equal(p.device, 'tablet');
  assert.equal(p.isTablet, true);
  assert.equal(p.isIOS, true);
  assert.equal(p.browser, 'safari');
}

// Android tablet: no Mobile token and no phone-size viewport.
{
  const ua =
    'Mozilla/5.0 (Linux; Android 13; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
  const p = detectDevice({ userAgent: ua, innerWidth: 800, innerHeight: 1280, devicePixelRatio: 2 });
  assert.equal(p.platform, 'android');
  assert.equal(p.device, 'tablet');
  assert.equal(p.viewport.size, 'md');
  assert.equal(p.viewport.orientation, 'portrait');
}

// Desktop Windows Chrome: max prefetch, desktop width, fine pointer.
{
  const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
  const p = detectDevice({
    userAgent: ua,
    platform: 'Win32',
    innerWidth: 1440,
    innerHeight: 900,
    devicePixelRatio: 1,
    maxTouchPoints: 0,
    saveData: false,
    reducedMotion: false,
  });
  assert.equal(p.platform, 'windows');
  assert.equal(p.device, 'desktop');
  assert.equal(p.isDesktop, true);
  assert.equal(p.isMobile, false);
  assert.equal(p.browser, 'chrome');
  assert.equal(p.engine, 'blink');
  assert.equal(p.touch, false);
  assert.equal(p.viewport.orientation, 'landscape');
  assert.equal(p.viewport.size, 'lg');
  assert.equal(p.prefetchAhead, 3);
  assert.equal(p.probeConcurrency, 16);
  assert.equal(p.hedgeDelayMs, 180);
}

// Browsers: Yandex, Edge, Firefox, Opera, Samsung, VK.
assert.deepEqual(detectBrowser('Mozilla/5.0 YaBrowser/24.7.0.0 Safari/537.36').browser, 'yandex');
assert.equal(detectBrowser('Mozilla/5.0 Chrome/126.0.0.0 Safari/537.36 Edg/126.0.0.0').browser, 'edge');
assert.equal(detectBrowser('Mozilla/5.0 Gecko/20100101 Firefox/128.0').engine, 'gecko');
assert.equal(detectBrowser('Mozilla/5.0 OPR/111.0.0.0 Chrome/125.0.0.0').browser, 'opera');
assert.equal(detectBrowser('Mozilla/5.0 SamsungBrowser/25.0 Chrome/121.0.0.0').browser, 'samsung');
assert.equal(detectBrowser('Mozilla/5.0 VKAndroidApp/8.20-12345 (Android 14)').browser, 'vk');

// Profile flags: standalone PWA, save-data 2G, reduced motion, low-end hints.
{
  const ua =
    'Mozilla/5.0 (Linux; Android 12; SM-A125F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/110.0.0.0 Mobile Safari/537.36';
  const p = detectDevice({
    userAgent: ua,
    innerWidth: 360,
    innerHeight: 800,
    standalone: true,
    saveData: true,
    effectiveType: '2g',
    reducedMotion: true,
    hardwareConcurrency: 2,
    deviceMemory: 2,
  });
  assert.equal(p.standalone, true);
  assert.equal(p.displayMode, 'standalone');
  assert.equal(p.saveData, true);
  assert.equal(p.effectiveType, '2g');
  assert.equal(p.reducedMotion, true);
  assert.equal(p.lowEnd, true);
  assert.equal(p.prefetchAhead, 1);
  assert.equal(p.probeTimeoutMs, 3500);
  assert.equal(p.deepTimeoutMs, 5000);
  assert.equal(p.hedgeDelayMs, 450);
  assert.ok(p.label.includes('android 12'));
  assert.ok(p.label.includes('pwa'));
}

// applyDeviceProfile publishes data-* attributes and CSS vars; tolerant of junk.
{
  const values = {};
  const root = {
    dataset: {},
    style: { setProperty: (k, v) => { values[k] = v; } },
  };
  const p = detectDevice({
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
    innerWidth: 390,
    innerHeight: 844,
    devicePixelRatio: 3,
    standalone: true,
    reducedMotion: true,
  });
  assert.equal(applyDeviceProfile(p, root), root);
  assert.equal(root.dataset.device, 'phone');
  assert.equal(root.dataset.platform, 'ios');
  assert.equal(root.dataset.browser, 'safari');
  assert.equal(root.dataset.pointer, 'fine');
  assert.equal(root.dataset.touch, 'true');
  assert.equal(root.dataset.standalone, 'true');
  assert.equal(root.dataset.reducedMotion, 'true');
  assert.equal(root.dataset.saveData, 'false');
  assert.equal(root.dataset.orientation, 'portrait');
  assert.equal(root.dataset.viewport, 'sm');
  assert.equal(values['--app-vh'], '844px');
  assert.equal(values['--app-dpr'], '3');
  assert.equal(applyDeviceProfile(null, root), null);
  assert.equal(applyDeviceProfile(p, null), null);
  assert.equal(typeof watchDeviceProfile(() => {}), 'function');
}

// Node default environment stays safe and complete.
{
  const p = detectDevice({ innerWidth: 0, innerHeight: 0 });
  assert.ok(['desktop', 'phone', 'tablet'].includes(p.device));
  assert.ok(p.platform);
  assert.ok(p.viewport.width > 0 && p.viewport.height > 0);
  assert.ok(p.diag && p.diag.platform === p.platform);
  assert.equal(typeof p.nativeHls, 'boolean');
}

console.log('device.test.mjs: PASS');
