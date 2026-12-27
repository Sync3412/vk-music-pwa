import assert from 'node:assert/strict';

// Android Chrome calls NotificationManager.notify() for every MediaSession
// position update. With 1 Hz updates the media notification is re-posted nonstop,
// which OEMs whose media channel alerts answer with cyclic double vibration.
// Position state must only change on play/pause/seek/track transitions; the
// system extrapolates it from playbackRate and the timestamp in between.

class FakeAudio {
  constructor() {
    this.duration = 180;
    this.currentTime = 0;
    this.paused = true;
    this.listeners = {};
    this.volume = 1;
  }
  addEventListener(name, fn) {
    (this.listeners[name] ||= []).push(fn);
  }
  canPlayType() {
    return '';
  }
  play() {
    this.paused = false;
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
  }
  load() {}
  removeAttribute() {}
  setAttribute() {}
}

const originalAudio = globalThis.Audio;
const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');

let metadataSets = 0;
let positionSets = 0;
let lastPosition = null;
const mediaSessionStub = {
  metadata: null,
  playbackState: 'none',
  setActionHandler() {},
  setPositionState(state) {
    positionSets++;
    lastPosition = state;
  },
};

class FakeMediaMetadata {
  constructor(init) {
    this.title = init.title;
    this.artist = init.artist;
    this.album = init.album;
    this.artwork = init.artwork;
  }
}

Object.defineProperty(globalThis, 'Audio', { value: FakeAudio, configurable: true });
Object.defineProperty(globalThis, 'window', {
  value: { MediaMetadata: FakeMediaMetadata, addEventListener() {} },
  configurable: true,
});
Object.defineProperty(globalThis, 'navigator', {
  value: {
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/126.0.0.0 Mobile Safari/537.36',
    platform: 'Linux armv81',
    maxTouchPoints: 5,
  },
  configurable: true,
});
Object.defineProperty(globalThis.navigator, 'mediaSession', {
  value: mediaSessionStub,
  configurable: true,
});

try {
  const { Player } = await import('../js/player.js');
  const player = new Player({});
  const track = { title: 'Song', artist: 'Artist', cover: 'https://cover.test/a.jpg' };

  // Simulate a real metadata assignment counter.
  let _meta = null;
  Object.defineProperty(mediaSessionStub, 'metadata', {
    get() {
      return _meta;
    },
    set(value) {
      metadataSets++;
      _meta = value;
    },
    configurable: true,
  });

  // Metadata pushed twice for the same track must only reach the OS once.
  player.setMediaSession(track);
  player.setMediaSession(track);
  assert.equal(metadataSets, 1, 'identical metadata must not be re-posted');

  // Time ticks must not touch the position state (no notification churn).
  player.audio.currentTime = 42;
  for (let i = 0; i < 30; i++) {
    player.audio.listeners.timeupdate.forEach((fn) => fn());
  }
  assert.equal(positionSets, 0, 'timeupdate must not update MediaSession position');

  // Transitions still update the OS timeline.
  player.audio.listeners.play.forEach((fn) => fn());
  assert.equal(mediaSessionStub.playbackState, 'playing');
  assert.equal(positionSets, 1);
  assert.equal(lastPosition.position, 42);
  assert.equal(lastPosition.duration, 180);

  player.audio.listeners.pause.forEach((fn) => fn());
  assert.equal(mediaSessionStub.playbackState, 'paused');
  assert.equal(positionSets, 2);

  player.audio.listeners.seeked.forEach((fn) => fn());
  assert.equal(positionSets, 3);

  player.seek(10);
  assert.equal(positionSets, 4);

  // YouTube embed mode: position state on play/pause transitions only, never
  // from the 250 ms ticker.
  player._mode = 'youtube';
  player._yt = {
    state: 0,
    time: 0,
    baseTime: 0,
    baseAt: Date.now(),
    duration: 200,
    tickTimer: null,
  };
  positionSets = 0;
  player._applyYtState(1);
  assert.equal(positionSets, 1, 'YouTube play sets position once');
  await new Promise((resolve) => setTimeout(resolve, 620));
  assert.equal(positionSets, 1, 'YouTube ticker must not update position state');
  player._applyYtState(2);
  assert.equal(positionSets, 2, 'YouTube pause freezes position once');
  player._stopYtTicker();
} finally {
  Object.defineProperty(globalThis, 'Audio', { value: originalAudio, configurable: true });
  if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
  else delete globalThis.navigator;
  if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
  else delete globalThis.window;
}

console.log('media-session.test.mjs: PASS');
