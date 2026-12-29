import assert from 'node:assert/strict';

// iOS closes the audio session when the element reaches a natural end and
// refuses to reopen it while the PWA is backgrounded/locked. The player keeps
// the element in loop mode while hidden and advances on the wrap to 0:00.
// These tests pin that guard and make sure foreground/desktop still use the
// normal `ended` event without looping.

class FakeAudio {
  constructor() {
    this.duration = 10;
    this.currentTime = 0;
    this.paused = true;
    this.ended = false;
    this.loop = false;
    this.src = '';
    this.error = null;
    this.readyState = 4;
    this.volume = 1;
    this.muted = false;
    this.listeners = {};
    this.attrs = {};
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
    if (name === 'src') this.src = '';
  }
  setAttribute(name, value) {
    this.attrs[name] = value;
  }
  fire(name) {
    for (const fn of this.listeners[name] || []) fn();
  }
  setTime(t) {
    this.currentTime = t;
  }
}

function makeDocument(state) {
  const listeners = {};
  return {
    visibilityState: state,
    addEventListener(name, fn) {
      (listeners[name] ||= []).push(fn);
    },
    setVisibility(next) {
      this.visibilityState = next;
      for (const fn of listeners.visibilitychange || []) fn();
    },
  };
}

const IOS_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 Version/18.5 Mobile/15E148 Safari/604.1';
const ANDROID_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/126.0.0.0 Mobile Safari/537.36';

const originalAudio = globalThis.Audio;
const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');

const mediaSessionStub = {
  metadata: null,
  playbackState: 'none',
  setActionHandler() {},
  setPositionState() {},
};

Object.defineProperty(globalThis, 'Audio', { value: FakeAudio, configurable: true });
Object.defineProperty(globalThis, 'window', {
  value: { MediaMetadata: class {}, Hls: null, addEventListener() {} },
  configurable: true,
});

function setUA(ua) {
  Object.defineProperty(globalThis, 'navigator', {
    value: { userAgent: ua, platform: /iPhone/.test(ua) ? 'iPhone' : 'Linux armv81', maxTouchPoints: 5, mediaSession: mediaSessionStub },
    configurable: true,
  });
}

try {
  const { Player } = await import('../js/player.js');

  // 1) iOS + hidden: loading a stream puts the element in loop mode.
  setUA(IOS_UA);
  const iosDoc = makeDocument('hidden');
  Object.defineProperty(globalThis, 'document', { value: iosDoc, configurable: true });
  let ended = 0;
  const player = new Player({ onEnded: () => ended++ });
  const track = { title: 'Song', artist: 'Artist' };
  const stream = { url: 'https://proxy.test/sc/hls.m3u8?id=1', protocol: 'hls' };
  player.load(stream, track);
  assert.equal(player.audio.loop, true, 'iOS hidden stream must loop to keep the audio session alive');
  assert.equal(player.audio.src, stream.url);

  // Approaching the end on a timeupdate fires onEnded once (not on every tick).
  player.audio.setTime(9.8);
  player.audio.fire('timeupdate');
  assert.equal(ended, 1, 'near-end timeupdate should advance in background');
  player.audio.fire('timeupdate');
  assert.equal(ended, 1, 'the same end must not fire twice');

  // Loading the next prefetched track re-arms loop mode and advances again.
  player.load({ url: 'https://proxy.test/sc/hls.m3u8?id=2', protocol: 'hls' }, { title: 'Next' });
  assert.equal(player.audio.loop, true);
  player.audio.setTime(99.0);
  player.audio.duration = 100;
  player.audio.fire('timeupdate');
  assert.equal(ended, 1, 'mid-track timeupdate is not an end');
  // Loop wrap from the tail back to 0:00 is detected even when no
  // timeupdate landed in the last 0.35 s before the end.
  player.audio.setTime(0.4);
  player.audio.fire('timeupdate');
  assert.equal(ended, 2, 'wrap back to 0:00 should advance in background');

  // Lock-screen scrub to 0 does not look like an end.
  player.load({ url: 'https://proxy.test/sc/hls.m3u8?id=3', protocol: 'hls' }, { title: 'Third' });
  player.audio.duration = 200;
  player.audio.setTime(198.4);
  player.audio.fire('timeupdate');
  player.seek(2);
  player.audio.fire('timeupdate');
  assert.equal(ended, 2, 'manual seek must not trigger the loop guard');

  // 2) iOS foreground: no loop, ordinary `ended` path.
  iosDoc.setVisibility('visible');
  assert.equal(player.audio.loop, false, 'foreground playback must not loop');
  player.load({ url: 'https://proxy.test/stream', protocol: 'http' }, track);
  assert.equal(player.audio.loop, false);
  player.audio.ended = true;
  player.audio.setTime(10);
  player.audio.fire('ended');
  assert.equal(ended, 3, 'foreground ended still advances');

  // Returning to hidden re-arms loop on the already loaded stream.
  iosDoc.setVisibility('hidden');
  assert.equal(player.audio.loop, true, 'hiding re-arms loop on the active stream');

  // YouTube mode never loops the audio element.
  player._mode = 'youtube';
  player._currentUrl = '';
  player._syncIosLoopGuard();
  assert.equal(player.audio.loop, false);

  // 3) Non-iOS hidden: no loop, ended remains the only advance signal.
  setUA(ANDROID_UA);
  const androidDoc = makeDocument('hidden');
  Object.defineProperty(globalThis, 'document', { value: androidDoc, configurable: true });
  let androidEnded = 0;
  const android = new Player({ onEnded: () => androidEnded++ });
  android.load({ url: 'https://proxy.test/yt/stream?id=9', protocol: 'http' }, track);
  assert.equal(android.audio.loop, false, 'Android must not use the iOS loop guard');
  android.audio.setTime(9.9);
  android.audio.fire('timeupdate');
  assert.equal(androidEnded, 0);
  android.audio.ended = true;
  android.audio.setTime(10);
  android.audio.fire('ended');
  assert.equal(androidEnded, 1);
} finally {
  Object.defineProperty(globalThis, 'Audio', { value: originalAudio, configurable: true });
  if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
  else delete globalThis.navigator;
  if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
  else delete globalThis.window;
  if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument);
  else delete globalThis.document;
}
