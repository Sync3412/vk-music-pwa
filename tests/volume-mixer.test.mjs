import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

// HTMLAudioElement stand-in shared by the desktop and iOS cases below.
class FakeAudio {
  constructor() {
    this.duration = 0;
    this.currentTime = 0;
    this.paused = true;
    this.volume = 1;
    this.src = '';
    this.listeners = {};
  }
  addEventListener(name, fn) {
    (this.listeners[name] ||= []).push(fn);
  }
  canPlayType() {
    return 'maybe';
  }
  play() {
    this.paused = false;
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
  }
  load() {}
  removeAttribute(name) {
    if (String(name).toLowerCase() === 'src') this.src = '';
  }
  setAttribute() {}
}

const savedAudio = globalThis.Audio;
const savedNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
const savedWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');

function setNavigator(value) {
  Object.defineProperty(globalThis, 'navigator', { value, configurable: true });
}

try {
  Object.defineProperty(globalThis, 'Audio', { value: FakeAudio, configurable: true });
  delete globalThis.window;

  // Desktop/Android: the element's own volume property is the mixer.
  setNavigator({
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    platform: 'Win32',
    maxTouchPoints: 0,
  });
  const { Player } = await import('../js/player.js');
  const desktop = new Player({});
  assert.equal(desktop.isIOS, false);
  assert.equal(desktop.volume, 1);
  desktop.setVolume(0.4);
  assert.equal(desktop.volume, 0.4);
  assert.equal(desktop.audio.volume, 0.4);
  desktop.setVolume(0);
  assert.equal(desktop.volume, 0);
  assert.equal(desktop.audio.volume, 0);
  desktop.setVolume(9);
  assert.equal(desktop.volume, 1);
  assert.equal(desktop.audio.volume, 1);
  desktop.setVolume(-2);
  assert.equal(desktop.volume, 0);
  desktop.setVolume(0.6);
  desktop.setVolume('not-a-number');
  assert.equal(desktop.volume, 0.6, 'invalid input keeps the previous level');

  // iOS: HTMLAudioElement.volume is read-only there, so the level goes through
  // a MediaElementSource -> GainNode graph. Unity volume must not build it.
  const contexts = [];
  class FakeAudioContext {
    constructor() {
      this.state = 'suspended';
      this.destination = {};
      this.resumes = 0;
      this.sources = 0;
      this.gains = [];
      contexts.push(this);
    }
    createGain() {
      const gain = {
        gain: { value: 0 },
        connected: null,
        connect(node) {
          this.connected = node;
        },
      };
      this.gains.push(gain);
      return gain;
    }
    createMediaElementSource(el) {
      this.sources++;
      this.media = el;
      const source = {
        connected: null,
        connect(node) {
          this.connected = node;
        },
      };
      this.source = source;
      return source;
    }
    resume() {
      this.resumes++;
      this.state = 'running';
      return Promise.resolve();
    }
  }
  Object.defineProperty(globalThis, 'window', {
    value: {
      AudioContext: FakeAudioContext,
      addEventListener() {},
    },
    configurable: true,
  });
  setNavigator({
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1',
    platform: 'iPhone',
    maxTouchPoints: 5,
  });
  const ios = new Player({});
  assert.equal(ios.isIOS, true);
  ios.setVolume(1);
  assert.equal(contexts.length, 0, 'unity volume leaves the native element untouched');
  assert.equal(ios.audio.volume, 1);

  ios.setVolume(0.35);
  assert.equal(contexts.length, 1, 'first non-unity volume builds the graph once');
  const ctx = contexts[0];
  assert.equal(ctx.sources, 1);
  assert.equal(ctx.source.connected, ctx.gains[0], 'source feeds the gain node');
  assert.equal(ctx.gains[0].connected, ctx.destination, 'gain feeds the output');
  assert.equal(ctx.gains[0].gain.value, 0.35);
  assert.equal(ios.audio.volume, 1, 'element stays at unity so the gain is not squared');
  assert.equal(ctx.resumes, 1, 'graph resumes inside the volume gesture');

  ios.setVolume(0.9);
  assert.equal(contexts.length, 1, 'graph is reused across volume changes');
  assert.equal(ctx.gains[0].gain.value, 0.9);
  ios.setVolume(0);
  assert.equal(ctx.gains[0].gain.value, 0);

  // After a WebKit interruption, a user gesture resumes the graph again.
  ctx.state = 'suspended';
  const resumesBeforeUnlock = ctx.resumes;
  ios.unlock();
  assert.equal(ctx.resumes, resumesBeforeUnlock + 1, 'unlock resumes a suspended context');
  ctx.state = 'suspended';
  const resumesBeforePlay = ctx.resumes;
  ios.play();
  assert.equal(ctx.resumes, resumesBeforePlay + 1, 'play resumes a suspended context');

  // Web Audio failure falls back to the element setter and never retries.
  let brokenContexts = 0;
  class BrokenAudioContext extends FakeAudioContext {
    constructor() {
      super();
      brokenContexts++;
    }
    createMediaElementSource() {
      throw new Error('unsupported');
    }
  }
  Object.defineProperty(globalThis, 'window', {
    value: { AudioContext: BrokenAudioContext, addEventListener() {} },
    configurable: true,
  });
  const broken = new Player({});
  broken.setVolume(0.5);
  assert.equal(broken._gain, null);
  assert.equal(broken._gainUnavailable, true);
  assert.equal(broken.audio.volume, 0.5, 'fallback keeps the element setter working');
  broken.setVolume(0.2);
  assert.equal(broken.audio.volume, 0.2);
  assert.equal(brokenContexts, 1, 'failed graph setup is not retried');
} finally {
  Object.defineProperty(globalThis, 'Audio', { value: savedAudio, configurable: true });
  if (savedNavigator) Object.defineProperty(globalThis, 'navigator', savedNavigator);
  else delete globalThis.navigator;
  if (savedWindow) Object.defineProperty(globalThis, 'window', savedWindow);
  else delete globalThis.window;
}

// Now-playing markup: the mixer sits between transport controls and actions.
{
  const html = read('index.html');
  const start = html.indexOf('id="npSheet"');
  const end = html.indexOf('id="queueSheet"');
  assert.ok(start > 0 && end > start);
  const sheet = html.slice(start, end);
  assert.ok(sheet.includes('id="npVolume"'));
  assert.ok(sheet.includes('type="range" min="0" max="100"'));
  assert.ok(sheet.includes('aria-label="Громкость"'));
  assert.ok(sheet.includes('id="npMute"'));
  assert.ok(sheet.includes('id="npVolumeVal"'));
  assert.ok(sheet.indexOf('class="np-volume"') > sheet.indexOf('class="np-controls"'));
  assert.ok(sheet.indexOf('class="np-volume"') < sheet.indexOf('class="np-actions"'));
}

// App wiring: live slider updates, persisted commit, mute toggle, sync refresh.
{
  const app = read('js/app.js');
  assert.ok(app.includes('function clampVolume'));
  assert.ok(app.includes('function syncVolumeUI'));
  assert.ok(app.includes('function applyVolume'));
  assert.ok(app.includes("npVolume.addEventListener('input'"));
  assert.ok(app.includes("npVolume.addEventListener('change'"));
  assert.ok(app.includes("applyVolume(Number(npVolume.value) / 100, { persist: true })"));
  assert.ok(app.includes("npMute.addEventListener('click'"));
  assert.ok(app.includes('state.config.volume = vol;'));
  assert.ok(app.includes('applyVolume(state.config.volume);'));
  assert.ok(app.includes('if (syncedVolume !== player.volume) applyVolume(syncedVolume);'));
  assert.ok(app.includes('syncVolumeUI();'));
  assert.ok(app.includes("toast(vol > 0 ? `Звук: ${Math.round(vol * 100)}%` : 'Звук выключен', 1400)"));
}

// Styles exist for the base layout, phone touch targets and landscape.
{
  const css = read('css/styles.css');
  assert.ok(css.includes('.np-volume {'));
  assert.ok(css.includes('.np-vol-btn {'));
  assert.ok(css.includes('.np-vol-btn.muted {'));
  assert.ok(css.includes('.np-vol-range {'));
  assert.ok(css.includes('.np-vol-val {'));
  assert.ok(css.includes('.np-volume input[type=\'range\'].seek::-webkit-slider-thumb'));
  assert.ok(css.includes('html[data-device="phone"] .np-vol-btn'));
  assert.ok(css.includes('html[data-device="phone"][data-orientation="landscape"] .np-volume'));
}

console.log('volume-mixer.test.mjs: PASS');
