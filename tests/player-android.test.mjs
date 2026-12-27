import assert from 'node:assert/strict';

// Android Chrome grants playback from the page-level user gesture and does
// not need WebKit's silent unlock clip; WebViews without MSE must surface a
// clear HLS error rather than assigning an .m3u8 URL to <audio>.

class FakeAudio {
  constructor() {
    this._src = '';
    this.currentTime = 0;
    this.duration = 0;
    this.paused = true;
    this.listeners = {};
  }
  get src() {
    return this._src;
  }
  set src(value) {
    this._src = String(value || '');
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
    if (String(name).toLowerCase() === 'src') this._src = '';
  }
  setAttribute() {}
}

const originalAudio = globalThis.Audio;
const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');

Object.defineProperty(globalThis, 'Audio', { value: FakeAudio, configurable: true });
delete globalThis.window;
Object.defineProperty(globalThis, 'navigator', {
  value: {
    userAgent:
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36',
    platform: 'Linux armv81',
    maxTouchPoints: 5,
    mediaSession: {
      metadata: null,
      playbackState: 'none',
      setActionHandler() {},
      setPositionState() {},
    },
  },
  configurable: true,
});

try {
  const { Player } = await import('../js/player.js');

  // Silent unlock is skipped on Android.
  const p = new Player({});
  assert.equal(p.isAndroid, true);
  assert.equal(p.isIOS, false);
  assert.equal(p.nativeHls, false);
  p.unlock();
  assert.equal(p._unlocking, false);
  assert.equal(p._unlocked, false);
  assert.equal(p.audio.src, '');

  // HLS with no native support and no hls.js reports a typed error.
  const errors = [];
  const q = new Player({ onError: (err) => errors.push(err) });
  q.load({ url: 'https://proxy.test/sc/hls.m3u8?id=1', protocol: 'hls' }, { title: 'HLS' });
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, 'HLS_UNSUPPORTED');
  assert.equal(q.audio.src, '');
  assert.equal(q._wantPlay, false);

  // Progressive streams still go straight to the audio element.
  const r = new Player({ onError: () => assert.fail('progressive stream must not error') });
  r.load({ url: 'https://proxy.test/stream.mp3', protocol: 'progressive' }, { title: 'MP3' });
  assert.equal(r.audio.src, 'https://proxy.test/stream.mp3');
} finally {
  Object.defineProperty(globalThis, 'Audio', { value: originalAudio, configurable: true });
  if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
  else delete globalThis.navigator;
  if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
  else delete globalThis.window;
}

console.log('player-android.test.mjs: PASS');
