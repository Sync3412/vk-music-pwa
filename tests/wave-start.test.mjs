import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Regression: a wave tap must start on queue index 0. On iOS the silent unlock
// clip is a real media resource; if it reaches its natural end while the
// resolver is in flight, WebKit can deliver that `ended` after the real stream
// replaces it. Player must ignore stale unlock/previous-source events and never
// report the same media as ended twice.

class FakeAudio {
  constructor() {
    this._src = '';
    this.currentTime = 0;
    this.duration = 0;
    this.paused = true;
    this.ended = false;
    this.readyState = 0;
    this.error = null;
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
  emit(name) {
    for (const fn of [...(this.listeners[name] || [])]) fn({ type: name, target: this });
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
const originalSetTimeout = globalThis.setTimeout;

try {
  Object.defineProperty(globalThis, 'Audio', { value: FakeAudio, configurable: true });
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1',
      platform: 'iPhone',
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

  const { Player } = await import('../js/player.js');

  // The unlock clip must outlast the 250 ms fallback settle so it is paused,
  // not naturally finished, before the real stream arrives.
  {
    const events = { ended: 0, error: 0 };
    const player = new Player({
      onEnded: () => events.ended++,
      onError: () => events.error++,
      onWaiting: () => {},
      onPlay: () => {},
      onPause: () => {},
    });
    player.unlock();
    assert.equal(player._unlocking, true);
    assert.equal(player._unlockSource, true);
    assert.match(String(player.audio.src), /^data:audio\/wav;base64,/);
    const wav = Buffer.from(player.audio.src.split(',')[1], 'base64');
    const sampleRate = wav.readUInt32LE(24);
    const dataBytes = wav.readUInt32LE(40);
    assert.ok(dataBytes / sampleRate >= 0.4, 'unlock clip must last at least ~0.5 s');

    await Promise.resolve();
    await Promise.resolve();
    assert.equal(player._unlocked, true);
    assert.equal(player.audio.paused, true, 'unlock clip is paused as soon as play settles');
    await new Promise((resolve) => originalSetTimeout(resolve, 80));
    assert.equal(player._unlocking, false);
    assert.equal(player._unlockSource, true, 'clip stays marked until a real load replaces it');

    // Stale ended/error from the unlock clip after _unlocking cleared: ignored.
    player.audio.ended = true;
    player.audio.emit('ended');
    player.audio.emit('error');
    assert.equal(events.ended, 0, 'unlock clip ended must not advance the queue');
    assert.equal(events.error, 0, 'unlock clip error must not reach the retry chain');

    // Real stream load clears the unlock marker; a late stale `ended` while
    // the current media is not at its end is ignored.
    player.audio.ended = false;
    player.audio.duration = 180;
    player.load({ url: 'https://proxy.test/stream/t0', protocol: 'http' }, { id: 't0', title: 'First' }, { liked: false });
    assert.equal(player._unlockSource, false);
    assert.equal(player._unlocking, false);
    assert.equal(player._endedSeq, -1);

    player.audio.ended = false;
    player.audio.currentTime = 0;
    player.audio.emit('ended');
    assert.equal(events.ended, 0, 'stale ended after real load must be ignored');

    // Real end of the current stream reports exactly once.
    player.audio.ended = true;
    player.audio.currentTime = 180;
    player.audio.emit('ended');
    assert.equal(events.ended, 1, 'real ended advances once');
    player.audio.emit('ended');
    assert.equal(events.ended, 1, 'duplicate ended for the same load is ignored');

    // Repeat-one reuses the loaded media: seeking away and playing to the end
    // again must be able to report a second real end.
    player.audio.ended = false;
    player.audio.currentTime = 0;
    player.seek(0);
    player.audio.ended = true;
    player.audio.currentTime = 180;
    player.audio.emit('ended');
    assert.equal(events.ended, 2, 'new end after seek is reported again');

    // Error events only surface when the element actually carries a MediaError.
    player.audio.error = null;
    player.audio.emit('error');
    assert.equal(events.error, 0, 'stale error without MediaError is ignored');
    player.audio.error = { code: 2 };
    player.audio.emit('error');
    assert.equal(events.error, 1, 'real MediaError is still surfaced');
    player.stop();
  }

  // A fresh load resets ended tracking for the next track.
  {
    let ended = 0;
    const player = new Player({
      onEnded: () => ended++,
      onError: () => {},
      onWaiting: () => {},
    });
    player.load({ url: 'https://proxy.test/stream/a', protocol: 'http' }, { id: 'a', title: 'A' }, { liked: false });
    player.load({ url: 'https://proxy.test/stream/b', protocol: 'http' }, { id: 'b', title: 'B' }, { liked: false });
    player.audio.ended = false;
    player.audio.emit('ended');
    assert.equal(ended, 0, 'ended from replaced source must not advance the new track');
    player.audio.ended = true;
    player.audio.duration = 200;
    player.audio.currentTime = 200;
    player.audio.emit('ended');
    assert.equal(ended, 1);
    player.stop();
  }

  // playWaveFrom must not unlock before playQueue: playQueue owns the single
  // stop+unlock pair for the user gesture, and a prefetched stream loads
  // directly inside the tap. A double unlock started a throwaway silent clip.
  {
    const app = readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
    const start = app.indexOf('async function playWaveFrom');
    const end = app.indexOf('function refreshWaveStart', start);
    assert.ok(start >= 0 && end > start, 'playWaveFrom block not found');
    const block = app.slice(start, end);
    assert.ok(!/player\.unlock\(/.test(block), 'playWaveFrom must not call player.unlock() before playQueue');
    const playQueueStart = app.indexOf('async function playQueue');
    const playQueueEnd = app.indexOf('async function onTrackEnded', playQueueStart);
    assert.ok(playQueueStart >= 0 && playQueueEnd > playQueueStart, 'playQueue block not found');
    const playQueue = app.slice(playQueueStart, playQueueEnd);
    assert.equal((playQueue.match(/if \(userGesture\) \{/g) || []).length, 1);
    assert.match(playQueue, /if \(userGesture\) \{\s*player\.unlock\(\);/);
  }
} finally {
  Object.defineProperty(globalThis, 'Audio', { value: originalAudio, configurable: true });
  if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
  else delete globalThis.navigator;
  globalThis.setTimeout = originalSetTimeout;
}

console.log('wave-start.test.mjs: PASS');
