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
  const player = new Player({
    onNext: () => {
      next++;
    },
    onPrev: () => {
      prev++;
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
} finally {
  Object.defineProperty(globalThis, 'Audio', { value: originalAudio, configurable: true });
  if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
}

console.log('player.test.mjs: PASS');
