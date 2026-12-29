import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectContainer, detectDevice, applyDeviceProfile, isTextField } from '../js/device.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

// Android tablet that still reports a Mobile token: the 800 px screen wins.
{
  const ua =
    'Mozilla/5.0 (Linux; Android 13; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';
  const p = detectDevice({
    userAgent: ua,
    innerWidth: 800,
    innerHeight: 1200,
    screenWidth: 800,
    screenHeight: 1200,
    maxTouchPoints: 5,
  });
  assert.equal(p.platform, 'android');
  assert.equal(p.device, 'tablet');
  assert.equal(p.layout, 'tablet');
  assert.equal(p.nav, 'bottom');
  assert.equal(p.touchTarget, 44);
}

// Android phone stays a phone in landscape (shortest side < 600).
{
  const ua =
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';
  const p = detectDevice({
    userAgent: ua,
    innerWidth: 915,
    innerHeight: 412,
    screenWidth: 915,
    screenHeight: 412,
    maxTouchPoints: 5,
  });
  assert.equal(p.device, 'phone');
  assert.equal(p.viewport.orientation, 'landscape');
  assert.equal(p.layout, 'phone-landscape');
}

// VK Android in-app WebView: container flags, browser id and Android features.
{
  const ua =
    'Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/126.0.0.0 Mobile Safari/537.36 VKAndroidApp/8.20-12345';
  const p = detectDevice({ userAgent: ua, innerWidth: 412, innerHeight: 915, maxTouchPoints: 5, screenWidth: 412, screenHeight: 915 });
  assert.equal(p.platform, 'android');
  assert.equal(p.browser, 'vk');
  assert.equal(p.inApp, 'vk');
  assert.equal(p.webview, true);
  assert.equal(p.container, 'vk');
  assert.ok(p.label.includes('vk in-app'));
  assert.equal(p.features.hardwareBack, true);
  assert.equal(p.features.keyboardInset, true);
  assert.equal(p.features.silentUnlock, false);
  assert.equal(p.features.inApp, true);
  assert.equal(p.features.webview, true);
  assert.equal(p.diag.inApp, 'vk');
  assert.equal(p.diag.features.hardwareBack, true);
}

// Telegram Android and generic Android WebView are containers too.
{
  const tg = detectContainer(
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/126.0.0.0 Mobile Safari/537.36 TelegramAndroid'
  );
  assert.equal(tg.inApp, 'telegram');
  assert.equal(tg.webview, true);
  const wv = detectContainer(
    'Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 Version/4.0 Chrome/126.0.0.0 Mobile Safari/537.36'
  );
  assert.equal(wv.inApp, '');
  assert.equal(wv.webview, true);
}

// iOS Safari stays the system browser; iOS WKWebView (no Safari token) is detected.
{
  const ua =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
  const p = detectDevice({ userAgent: ua, innerWidth: 390, innerHeight: 844, maxTouchPoints: 5, screenWidth: 390, screenHeight: 844 });
  assert.equal(p.webview, false);
  assert.equal(p.inApp, '');
  assert.equal(p.container, 'browser');
  assert.equal(p.features.silentUnlock, true);
  assert.equal(p.features.hardwareBack, false);
  const wk = detectDevice({
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
    innerWidth: 390,
    innerHeight: 844,
    maxTouchPoints: 5,
    screenWidth: 390,
    screenHeight: 844,
  });
  assert.equal(wk.webview, true);
  assert.equal(wk.inApp, '');
  assert.equal(wk.container, 'webview');
}

// Android standalone PWA: container pwa, back/keyboard features still on.
{
  const ua =
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';
  const p = detectDevice({
    userAgent: ua,
    innerWidth: 412,
    innerHeight: 915,
    maxTouchPoints: 5,
    screenWidth: 412,
    screenHeight: 915,
    standalone: true,
    mse: true,
    mediaSession: true,
    webShare: true,
  });
  assert.equal(p.container, 'pwa');
  assert.equal(p.features.mse, true);
  assert.equal(p.features.mediaSession, true);
  assert.equal(p.features.webShare, true);
}

// Keyboard field classification.
{
  assert.equal(isTextField({ tagName: 'INPUT', type: 'text' }), true);
  assert.equal(isTextField({ tagName: 'INPUT', type: 'search' }), true);
  assert.equal(isTextField({ tagName: 'TEXTAREA' }), true);
  assert.equal(isTextField({ tagName: 'INPUT', type: 'checkbox' }), false);
  assert.equal(isTextField({ tagName: 'INPUT', type: 'range' }), false);
  assert.equal(isTextField({ tagName: 'BUTTON' }), false);
  assert.equal(isTextField({ tagName: 'DIV', isContentEditable: true }), true);
  assert.equal(isTextField(null), false);
}

// applyDeviceProfile publishes container flags and keeps keyboard state.
{
  const root = { dataset: {}, style: { setProperty() {} } };
  const p = detectDevice({
    userAgent:
      'Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/126.0.0.0 Mobile Safari/537.36 VKAndroidApp/8.20',
    innerWidth: 412,
    innerHeight: 915,
    maxTouchPoints: 5,
    screenWidth: 412,
    screenHeight: 915,
  });
  applyDeviceProfile(p, root);
  assert.equal(root.dataset.inApp, 'vk');
  assert.equal(root.dataset.webview, 'true');
  assert.equal(root.dataset.keyboard, 'false');
  root.dataset.keyboard = 'true';
  applyDeviceProfile(p, root);
  assert.equal(root.dataset.keyboard, 'true', 'resize must not clear the keyboard state');
}

// PWA manifest: vertical rotation lock breaks Android tablets and phone landscape.
{
  const manifest = JSON.parse(read('manifest.webmanifest'));
  assert.equal(manifest.orientation, 'any');
  assert.equal(manifest.display, 'standalone');
  assert.deepEqual(manifest.display_override, ['standalone', 'minimal-ui']);
  assert.equal(manifest.id, './');
  assert.equal(manifest.prefer_related_applications, false);
  assert.ok(manifest.icons.some((i) => i.sizes === '192x192'));
  assert.ok(manifest.icons.some((i) => i.sizes === '512x512'));
}

// Viewport meta asks Android Chrome to resize content for the keyboard.
{
  const html = read('index.html');
  assert.ok(/interactive-widget=resizes-content/.test(html));
  assert.ok(html.includes('css/styles.css?v=83'));
  assert.ok(html.includes('js/app.js?v=83'));
  const sw = read('sw.js');
  assert.ok(sw.includes("const CACHE = 'vkmu-pwa-v83'"));
  assert.ok(sw.includes('./js/app.js?v=83'));
  assert.ok(sw.includes('./css/styles.css?v=83'));
  assert.ok(read('js/config.js').includes("APP_VERSION = '0.9.22'"));
}

// App wiring: Android back integration, keyboard chrome hiding, SW update check.
{
  const app = read('js/app.js');
  assert.ok(app.includes('function handlePlatformPopState'));
  assert.ok(app.includes('trackOverlayHistory'));
  assert.ok(app.includes('setKeyboardOpen'));
  assert.ok(app.includes('updateViaCache: \'none\''));
  assert.ok(app.includes("deviceProfile.platform === 'android'"));
  const css = read('css/styles.css');
  assert.ok(css.includes('html[data-keyboard="true"] .tabbar'));
  assert.ok(css.includes('html[data-keyboard="true"] .player-bar'));
  assert.ok(css.includes('html[data-low-end="true"] .np-bg'));
  assert.ok(css.includes('html[data-device="phone"][data-orientation="landscape"] #app'));
  assert.ok(css.includes('overscroll-behavior-y: none;'));
  // Row actions are grouped and kept compact on touch/phone profiles so the
  // title/artist column never collapses to a couple of pixels.
  assert.ok(app.includes('<div class="row-acts">${actions}</div>'));
  assert.ok(css.includes('.row-acts {'));
  assert.ok(css.includes('html[data-pointer="coarse"] .row-acts .icon-btn {'));
  assert.ok(css.includes('html[data-device="phone"] .row-acts .icon-btn,'));
  assert.ok(css.includes('html[data-device="phone"][data-platform="android"] .row-acts .icon-btn {'));
  assert.ok(css.includes('html[data-device="phone"] .row-item .t-dur {'));
  // Resident PWAs (iOS home-screen apps never navigate on their own) refresh
  // onto a new deploy: controllerchange reload, foreground SW update, version probe.
  assert.ok(app.includes("navigator.serviceWorker.addEventListener('controllerchange'"));
  assert.ok(app.includes('function checkForSwUpdate()'));
  assert.ok(app.includes('function probeServerVersion()'));
  assert.ok(app.includes('APP_VERSION\\s*='));
  assert.ok(app.includes("worker.postMessage({ type: 'skip-waiting' })"));
  assert.ok(app.includes('setTimeout(probeServerVersion, 1500)'));
  const sw = read('sw.js');
  assert.ok(sw.includes('SW_REPLACED_OLD_WORKER'));
  assert.ok(sw.includes('reloadStaleClients'));
  assert.ok(sw.includes('client.navigate(client.url)'));
  assert.ok(sw.includes("event.data.type === 'skip-waiting'"));
}

console.log('platform-adapt.test.mjs: PASS');
