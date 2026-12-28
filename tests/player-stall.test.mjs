import assert from 'node:assert/strict';

// Regression: once the resolver has delivered an audio URL, slow buffering
// must never auto-skip the track. Only the resolve phase (no stream URL yet)
// has a foreground watchdog. Returning to the foreground also resumes an
// audio element that was left paused while the screen/app was hidden.

const originalAudio = globalThis.Audio;
const originalWindow = globalThis.window;
const originalDocument = globalThis.document;
const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
const originalSetTimeout = globalThis.setTimeout;
const originalClearTimeout = globalThis.clearTimeout;

class FakeAudio {
  constructor() {
    this._src = '';
    this.currentTime = 0;
    this.duration = 0;
    this.paused = true;
    this.ended = false;
    this.readyState = 0;
    this.error = null;
    this.volume = 1;
    this.listeners = {};
    this.playCalls = 0;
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
  emit(name) {
    for (const fn of [...(this.listeners[name] || [])]) fn({ type: name, target: this });
  }
  canPlayType() {
    return 'maybe';
  }
  play() {
    this.playCalls++;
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

const docListeners = [];
const documentStub = {
  visibilityState: 'visible',
  addEventListener(name, fn) {
    if (name === 'visibilitychange') docListeners.push(fn);
  },
  getElementById() {
    return null;
  },
  body: { appendChild() {} },
  createElement() {
    return { style: {}, setAttribute() {}, addEventListener() {} };
  },
};

const timers = [];
let nextTimerId = 1;

try {
  globalThis.Audio = FakeAudio;
  globalThis.window = { addEventListener() {} };
  globalThis.document = documentStub;
  Object.defineProperty(globalThis, 'navigator', {
    value: { userAgent: 'iPhone', platform: 'iPhone', maxTouchPoints: 5 },
    configurable: true,
  });
  globalThis.setTimeout = (fn, ms) => {
    const id = nextTimerId++;
    timers.push({ id, fn, ms });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    const i = timers.findIndex((t) => t.id === id);
    if (i >= 0) timers.splice(i, 1);
  };

  const { Player } = await import('../js/player.js');

  const fireVisibility = () => {
    for (const fn of [...docListeners]) fn();
  };

  // A loaded stream that stays waiting is patient, not stalled: no watchdog
  // timer is armed and no STALL / MID_STALL error reaches the app.
  {
    timers.length = 0;
    const errors = [];
    const waits = [];
    const player = new Player({
      onError: (e) => errors.push(e),
      onWaiting: (w) => waits.push(w),
    });
    player.load({ url: 'https://sc.example/stream/1', protocol: 'http' }, { id: 't1', title: 'T', artist: 'A' }, { liked: false });
    assert.equal(timers.length, 0, 'stream URL load must not arm an auto-skip timer');
    assert.equal(player._wantPlay, true);
    player.audio.emit('waiting');
    assert.equal(waits[waits.length - 1], true);
    player.audio.readyState = 4;
    player.audio.emit('canplay');
    assert.equal(waits[waits.length - 1], false);
    assert.equal(errors.length, 0);

    player.audio.readyState = 4;
    player.audio.paused = false;
    player.audio.emit('playing');
    player.audio.emit('waiting');
    assert.equal(waits[waits.length - 1], true, 'mid-playback rebuffer keeps waiting state');
    player.audio.emit('playing');
    assert.equal(waits[waits.length - 1], false);
    assert.equal(timers.length, 0, 'mid-playback buffering arms no skip timer');
    assert.equal(errors.length, 0, 'slow buffering never surfaces a skip error');

    // A real MediaError still surfaces so the app can retry another source.
    player.audio.error = { code: 2 };
    player.audio.emit('error');
    assert.equal(errors.length, 1);
    assert.equal(errors[0].code, 2);
    player.stop();
  }

  // Returning to the foreground resumes an audio element left paused while
  // hidden, but never resumes a user-paused track or an already-ended clip.
  {
    timers.length = 0;
    const errors = [];
    const player = new Player({ onError: (e) => errors.push(e), onWaiting: () => {} });
    player.load({ url: 'https://sc.example/stream/2', protocol: 'http' }, { id: 't2', title: 'T', artist: 'A' }, { liked: false });
    assert.equal(player.audio.paused, false);
    const before = player.audio.playCalls;
    player.audio.paused = true; // simulated background interruption
    documentStub.visibilityState = 'hidden';
    fireVisibility();
    assert.equal(player.audio.playCalls, before, 'hidden event does not call play()');
    documentStub.visibilityState = 'visible';
    fireVisibility();
    assert.equal(player.audio.playCalls, before + 1, 'visible resumes wanted playback');
    assert.equal(player.audio.paused, false);

    player.pause();
    assert.equal(player._wantPlay, false);
    player.audio.paused = true;
    fireVisibility();
    assert.equal(player.audio.playCalls, before + 1, 'user-paused track stays paused on visible');

    player.load({ url: 'https://sc.example/stream/3', protocol: 'http' }, { id: 't3', title: 'T', artist: 'A' }, { liked: false });
    const afterLoad = player.audio.playCalls;
    player.audio.ended = true;
    player.audio.paused = true;
    fireVisibility();
    assert.equal(player.audio.playCalls, afterLoad, 'ended media is not restarted on visible');
    assert.equal(errors.length, 0);
    player.stop();
  }

  // Source-level wiring for the resolve-phase watchdog: the stream call is
  // guarded before player.load, the timeout error skips the track, hidden
  // time pauses the watchdog, and playback errors never auto-skip.
  {
    const { readFileSync } = await import('node:fs');
    const app = readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
    const playerSrc = readFileSync(new URL('../js/player.js', import.meta.url), 'utf8');
    assert.match(app, /import \{ createWatchdog \} from '\.\/watchdog\.js(?:\?v=\d+)?'/);
    const start = app.indexOf('async function startStream');
    const end = app.indexOf('async function retryPlayback', start);
    assert.ok(start >= 0 && end > start, 'startStream block not found');
    const startBlock = app.slice(start, end);
    assert.match(startBlock, /createWatchdog\(/);
    assert.match(startBlock, /isHidden: \(\) => typeof document !== 'undefined' && document\.visibilityState === 'hidden'/);
    assert.match(startBlock, /code: 'NO_STREAM'/);
    assert.ok(startBlock.indexOf('createWatchdog(') < startBlock.indexOf('player.load('), 'watchdog guards resolve before player.load');
    assert.match(app, /if \(error && error\.code === 'NO_STREAM'\) \{\s*[\s\S]*?autoSkipStalled\(track, error\)/);
    assert.match(app, /if \(activeResolveWatchdog\) activeResolveWatchdog\.pause\(\)/);
    assert.match(app, /if \(activeResolveWatchdog\) activeResolveWatchdog\.resume\(\)/);
    assert.match(app, /nudgePendingResolveOnVisible\(\)/);
    assert.match(app, /function nudgePendingResolveOnVisible\(\)/);
    assert.match(app, /restartPendingResolve\(track, index\)/);
    assert.match(app, /function restartPendingResolve\(track, index\)/);
    const nudge = app.slice(app.indexOf('function nudgePendingResolveOnVisible'), app.indexOf('function restartPendingResolve'));
    assert.ok(!/playQueue\(/.test(nudge), 'foreground retry must not re-run playQueue stats/history');
    assert.match(app, /foreground-retry/);
    const playbackError = app.slice(app.indexOf('function handlePlaybackError'), app.indexOf('function prefetchTake'));
    assert.ok(!/autoSkipStalled\(/.test(playbackError), 'playback errors must not auto-skip a track that already has a stream');
    assert.ok(!/code: 'STALL'|code: 'MID_STALL'/.test(playerSrc), 'player no longer invents STALL/MID_STALL skip errors');
    assert.match(playerSrc, /resumeOnVisible\(\)/);
  }
} finally {
  globalThis.setTimeout = originalSetTimeout;
  globalThis.clearTimeout = originalClearTimeout;
  globalThis.Audio = originalAudio;
  if (originalWindow === undefined) delete globalThis.window;
  else globalThis.window = originalWindow;
  if (originalDocument === undefined) delete globalThis.document;
  else globalThis.document = originalDocument;
  if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
  else delete globalThis.navigator;
}

console.log('player-stall.test.mjs: PASS');
