import assert from 'node:assert/strict';

// Fake timers capture the stall watchdog armed by Player.load().
const timers = new Map();
let nextTimerId = 1;
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
globalThis.setTimeout = (fn, ms, ...args) => {
  const id = nextTimerId++;
  timers.set(id, { fn, ms, args });
  return id;
};
globalThis.clearTimeout = (id) => {
  timers.delete(id);
};

class FakeAudio {
  constructor() {
    this.duration = 0;
    this.currentTime = 0;
    this.paused = true;
    this.readyState = 0;
    this.volume = 1;
    this.listeners = {};
  }
  addEventListener(name, fn) {
    (this.listeners[name] ||= []).push(fn);
  }
  emit(name) {
    for (const fn of this.listeners[name] || []) fn();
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

const saved = {
  Audio: globalThis.Audio,
  window: globalThis.window,
  document: globalThis.document,
  navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
};
globalThis.Audio = FakeAudio;
globalThis.window = { addEventListener() {} };
globalThis.document = {
  body: { appendChild() {} },
  getElementById() {
    return null;
  },
  createElement() {
    return { style: {}, setAttribute() {}, addEventListener() {} };
  },
};
Object.defineProperty(globalThis, 'navigator', {
  value: { userAgent: 'iPhone', platform: 'iPhone', maxTouchPoints: 5 },
  configurable: true,
});

function stallTimers() {
  return [...timers.values()].filter((t) => t.ms === 9000);
}

try {
  const { Player } = await import('../js/player.js');

  // A dead remote stream (no metadata/canplay) triggers a STALL error after
  // the watchdog window so the app can advance to the next source.
  {
    timers.clear();
    const errors = [];
    const player = new Player({
      onError: (e) => errors.push(e),
      onWaiting: () => {},
    });
    player.load(
      { url: 'https://yt.example/latest_version?id=abc&itag=140', protocol: 'http' },
      { id: 't1', title: 'T', artist: 'A' },
      { liked: false }
    );
    const armed = stallTimers();
    assert.equal(armed.length, 1);
    assert.equal(errors.length, 0);
    armed[0].fn();
    assert.equal(errors.length, 1);
    assert.equal(errors[0].code, 'STALL');
    assert.match(errors[0].message, /не ответил/);
  }

  // canplay disarms the watchdog before it fires.
  {
    timers.clear();
    const errors = [];
    const player = new Player({
      onError: (e) => errors.push(e),
      onWaiting: () => {},
    });
    player.load(
      { url: 'https://yt.example/hls/audio.m3u8', protocol: 'hls' },
      { id: 't2', title: 'T', artist: 'A' },
      { liked: false }
    );
    const armed = stallTimers();
    assert.equal(armed.length, 1);
    player.audio.readyState = 4;
    player.audio.emit('canplay');
    const stillArmed = stallTimers().length;
    armed[0].fn();
    // Either the timer was cleared (stillArmed === 0) or the callback sees
    // readyState >= 3 and does nothing; no error must surface.
    assert.equal(errors.length, 0, 'canplay must disarm the stall watchdog');
    assert.ok(stillArmed <= 1);
  }

  // A per-stream stall budget (e.g. a direct Invidious redirect on mobile)
  // replaces the default 9 s watchdog.
  {
    timers.clear();
    const errors = [];
    const player = new Player({
      onError: (e) => errors.push(e),
      onWaiting: () => {},
    });
    player.load(
      { url: 'https://y.com.sb/latest_version?id=abc&itag=140', protocol: 'http', stallMs: 4500 },
      { id: 't4', title: 'T', artist: 'A' },
      { liked: false }
    );
    const custom = [...timers.values()].filter((t) => t.ms === 4500);
    assert.equal(custom.length, 1);
    assert.equal(stallTimers().length, 0);
    custom[0].fn();
    assert.equal(errors.length, 1);
    assert.equal(errors[0].code, 'STALL');
  }

  // stop() disarms the watchdog.
  {
    timers.clear();
    const errors = [];
    const player = new Player({
      onError: (e) => errors.push(e),
      onWaiting: () => {},
    });
    player.load(
      { url: 'https://yt.example/latest_version?id=abc&itag=140', protocol: 'http' },
      { id: 't3', title: 'T', artist: 'A' },
      { liked: false }
    );
    const armed = stallTimers()[0];
    player.stop();
    armed.fn();
    assert.equal(errors.length, 0);
  }

  // Mid-playback freeze: once audio reports playing, a lack of currentTime
  // progress fires MID_STALL so the app can auto-skip the stuck track.
  {
    timers.clear();
    const errors = [];
    const player = new Player({
      onError: (e) => errors.push(e),
      onWaiting: () => {},
    });
    player.load(
      { url: 'https://sc.example/stream/1', protocol: 'http' },
      { id: 't5', title: 'T', artist: 'A' },
      { liked: false }
    );
    player.audio.paused = false;
    player.audio.readyState = 4;
    player.audio.currentTime = 0;
    player.audio.emit('playing');
    const mid = [...timers.values()].filter((t) => t.ms === 7000);
    assert.equal(mid.length, 1, 'mid-stall watchdog armed at the profile/default window');
    assert.equal(stallTimers().length, 0, 'load watchdog was disarmed by playing');
    mid[0].fn();
    assert.equal(errors.length, 1);
    assert.equal(errors[0].code, 'MID_STALL');
    assert.match(errors[0].message, /завис/);
  }

  // Progress resets the mid-stall watchdog; configureStall applies per-device
  // load and mid budgets instead of the hard-coded defaults.
  {
    timers.clear();
    const errors = [];
    const player = new Player({
      onError: (e) => errors.push(e),
      onWaiting: () => {},
    });
    player.configureStall({ loadMs: 8000, midMs: 6500 });
    player.load(
      { url: 'https://sc.example/stream/2', protocol: 'http' },
      { id: 't6', title: 'T', artist: 'A' },
      { liked: false }
    );
    assert.equal([...timers.values()].filter((t) => t.ms === 8000).length, 1);
    player.audio.paused = false;
    player.audio.readyState = 4;
    player.audio.emit('playing');
    const firstMid = [...timers.values()].find((t) => t.ms === 6500);
    assert.ok(firstMid, 'custom mid-stall budget armed');
    // Playback progressed before the timer fired: re-arms instead of erroring.
    player.audio.currentTime = 5;
    firstMid.fn();
    assert.equal(errors.length, 0, 'progress must re-arm the watchdog, not skip');
    const secondMid = [...timers.values()].find((t) => t.ms === 6500);
    assert.ok(secondMid, 'watchdog re-armed after progress');
    secondMid.fn();
    assert.equal(errors.length, 1);
    assert.equal(errors[0].code, 'MID_STALL');
  }

  // Per-stream midStallMs overrides the device default.
  {
    timers.clear();
    const errors = [];
    const player = new Player({
      onError: (e) => errors.push(e),
      onWaiting: () => {},
    });
    player.load(
      { url: 'https://sc.example/stream/3', protocol: 'http', stallMs: 4200, midStallMs: 5200 },
      { id: 't7', title: 'T', artist: 'A' },
      { liked: false }
    );
    assert.equal([...timers.values()].filter((t) => t.ms === 4200).length, 1);
    player.audio.paused = false;
    player.audio.readyState = 4;
    player.audio.emit('playing');
    const timer = [...timers.values()].find((t) => t.ms === 5200);
    assert.ok(timer);
    timer.fn();
    assert.equal(errors.length, 1);
    assert.equal(errors[0].code, 'MID_STALL');
  }
} finally {
  globalThis.setTimeout = realSetTimeout;
  globalThis.clearTimeout = realClearTimeout;
  globalThis.Audio = saved.Audio;
  globalThis.window = saved.window;
  globalThis.document = saved.document;
  if (saved.navigator) Object.defineProperty(globalThis, 'navigator', saved.navigator);
}

console.log('player-stall.test.mjs: PASS');
