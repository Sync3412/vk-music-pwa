import assert from 'node:assert/strict';
import { Player } from '../js/player.js';

class FakeAudio {
  constructor() {
    this.duration = 0;
    this.currentTime = 0;
    this.paused = true;
    this.listeners = {};
  }
  addEventListener(name, fn) {
    (this.listeners[name] ||= []).push(fn);
  }
  canPlayType() {
    return '';
  }
  play() {
    return Promise.resolve();
  }
  pause() {}
  load() {}
  removeAttribute() {}
  setAttribute() {}
}

const actions = {};
const originalAudio = globalThis.Audio;
const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
Object.defineProperty(globalThis, 'Audio', { value: FakeAudio, configurable: true });
Object.defineProperty(globalThis, 'navigator', {
  value: {
    mediaSession: {
      metadata: null,
      playbackState: 'none',
      setActionHandler(action, fn) {
        actions[action] = fn;
      },
      setPositionState() {},
    },
  },
  configurable: true,
});

try {
  let next = 0;
  let prev = 0;
  let likes = 0;
  const player = new Player({
    onNext: () => {
      next++;
    },
    onPrev: () => {
      prev++;
    },
    onLike: () => {
      likes++;
    },
  });
  player.setupMediaSession();

  // Lock screen gets previous/next track controls, not ±10s seek buttons.
  assert.equal(typeof actions.nexttrack, 'function');
  assert.equal(typeof actions.previoustrack, 'function');
  assert.equal(actions.seekforward, null);
  assert.equal(actions.seekbackward, null);
  assert.equal(typeof actions.seekto, 'function');

  actions.nexttrack();
  actions.previoustrack();
  assert.equal(next, 1);
  assert.equal(prev, 1);

  // Handlers are re-registered on "playing" so iOS sees them after the
  // audio element becomes the active Now Playing item.
  actions.nexttrack = null;
  actions.seekforward = undefined;
  player.audio.listeners.playing.forEach((fn) => fn());
  assert.equal(typeof actions.nexttrack, 'function');
  assert.equal(actions.seekforward, null);
  assert.equal(actions.seekbackward, null);
  actions.nexttrack();
  assert.equal(next, 2);

  // Lock screen scrubbing forwards to the audio element.
  player.audio.duration = 200;
  actions.seekto({ seekTime: 42 });
  assert.equal(player.audio.currentTime, 42);

  // Like-equivalent lock-screen actions route to the favorite toggle.
  assert.equal(typeof actions.like, 'function');
  assert.equal(typeof actions.favorite, 'function');
  actions.like();
  actions.favorite();
  assert.equal(likes, 2);

  // iOS unlock plays a tiny real media source inside the gesture instead of
  // calling play() on an empty element (which WebKit rejects without unlocking).
  const unlocker = new Player({});
  unlocker.unlock();
  assert.match(String(unlocker.audio.src), /^data:audio\/wav;base64,/);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(unlocker._unlocked, true);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(unlocker._unlocking, false);
  const silentUrl = unlocker.audio.src;
  unlocker.load({ url: 'https://proxy.test/stream', protocol: 'http' }, { title: 'T' });
  assert.equal(unlocker.audio.src, 'https://proxy.test/stream');
  assert.notEqual(unlocker.audio.src, silentUrl);
  assert.equal(unlocker._unlocking, false);
  // Native HLS is Safari/WebKit-only even though Chromium reports "maybe" for
  // application/vnd.apple.mpegurl; Chromium must route HLS through hls.js.
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  class MaybeAudio extends FakeAudio {
    canPlayType() {
      return 'maybe';
    }
  }
  Object.defineProperty(globalThis, 'Audio', { value: MaybeAudio, configurable: true });
  try {
    Object.defineProperty(globalThis, 'navigator', {
      value: { userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 Chrome/131 Mobile Safari/537.36', platform: 'Linux armv81', maxTouchPoints: 5 },
      configurable: true,
    });
    assert.equal(new Player({}).nativeHls, false, 'Android Chrome must use hls.js, not native HLS');
    Object.defineProperty(globalThis, 'navigator', {
      value: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15', platform: 'MacIntel', maxTouchPoints: 0 },
      configurable: true,
    });
    assert.equal(new Player({}).nativeHls, true, 'desktop Safari can play HLS natively');
    Object.defineProperty(globalThis, 'navigator', {
      value: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 Version/18.5 Mobile/15E148 Safari/604.1', platform: 'iPhone', maxTouchPoints: 5 },
      configurable: true,
    });
    assert.equal(new Player({}).nativeHls, true, 'iOS Safari/WebKit can play HLS natively');
  } finally {
    Object.defineProperty(globalThis, 'Audio', { value: originalAudio, configurable: true });
    if (prevNavigator) Object.defineProperty(globalThis, 'navigator', prevNavigator);
    else delete globalThis.navigator;
  }
} finally {
  Object.defineProperty(globalThis, 'Audio', { value: originalAudio, configurable: true });
  if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
}

// Transport selection: progressive streams must bypass hls.js and go straight
// to the audio element; only real HLS playlists use hls.js when native HLS is
// unavailable.
{
  const hlsInstances = [];
  class FakeHls {
    static isSupported() {
      return true;
    }
    static get Events() {
      return { MEDIA_ATTACHED: 'attached', MANIFEST_PARSED: 'parsed', ERROR: 'error' };
    }
    static get ErrorTypes() {
      return { NETWORK_ERROR: 'network' };
    }
    constructor() {
      hlsInstances.push(this);
      this.handlers = {};
    }
    on(evt, fn) {
      this.handlers[evt] = fn;
    }
    attachMedia(el) {
      this.media = el;
      if (this.handlers.attached) this.handlers.attached();
    }
    loadSource(url) {
      this.source = url;
    }
    destroy() {}
  }
  const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
  const prevWindow = globalThis.window;
  Object.defineProperty(globalThis, 'Audio', { value: FakeAudio, configurable: true });
  Object.defineProperty(globalThis, 'window', { value: { Hls: FakeHls }, configurable: true });
  try {
    const p = new Player({});
    p.load({ url: 'https://proxy.test/yt/stream?id=x', protocol: 'http' }, { title: 'Progressive' });
    assert.equal(hlsInstances.length, 0, 'progressive stream must not be routed to hls.js');
    assert.equal(p.audio.src, 'https://proxy.test/yt/stream?id=x');

    p.load({ url: 'https://proxy.test/sc/hls?id=1', protocol: 'hls' }, { title: 'HLS' });
    assert.equal(hlsInstances.length, 1, 'HLS stream should use hls.js when native HLS is absent');
    assert.equal(hlsInstances[0].source, 'https://proxy.test/sc/hls?id=1');
    assert.equal(hlsInstances[0].media, p.audio);
  } finally {
    Object.defineProperty(globalThis, 'Audio', { value: originalAudio, configurable: true });
    if (hadWindow) Object.defineProperty(globalThis, 'window', { value: prevWindow, configurable: true });
    else delete globalThis.window;
  }
}

console.log('player.test.mjs: PASS');
