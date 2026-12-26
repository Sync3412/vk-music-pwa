import assert from 'node:assert/strict';
import { createWatchdog } from '../js/watchdog.js';

// Fake timer harness for the foreground-aware resolve watchdog.
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const timers = new Map();
let nextId = 1;

globalThis.setTimeout = (fn, ms) => {
  const id = nextId++;
  timers.set(id, { fn, ms });
  return id;
};
globalThis.clearTimeout = (id) => {
  timers.delete(id);
};

function runNext() {
  const entry = timers.entries().next().value;
  assert.ok(entry, 'expected an armed timer');
  const [id, timer] = entry;
  timers.delete(id);
  timer.fn();
}

try {
  // Normal timeout fires once and stops the watchdog.
  {
    timers.clear();
    let fired = 0;
    const watchdog = createWatchdog({ ms: 12000, onTimeout: () => fired++ });
    assert.equal(timers.size, 1);
    assert.equal([...timers.values()][0].ms, 12000);
    assert.equal(watchdog.active, true);
    runNext();
    assert.equal(fired, 1);
    assert.equal(watchdog.active, false);
    assert.equal(timers.size, 0);
    watchdog.resume();
    assert.equal(timers.size, 0, 'stopped watchdog never re-arms');
    assert.equal(fired, 1);
  }

  // Hidden pauses the timer; visible restarts a fresh foreground window.
  {
    timers.clear();
    let fired = 0;
    let hidden = false;
    const watchdog = createWatchdog({ ms: 15000, onTimeout: () => fired++, isHidden: () => hidden });
    assert.equal(timers.size, 1);
    hidden = true;
    watchdog.pause();
    assert.equal(timers.size, 0, 'pause clears the armed timer');
    watchdog.resume();
    assert.equal(timers.size, 0, 'resume while hidden leaves it disarmed');
    hidden = false;
    watchdog.resume();
    assert.equal(timers.size, 1, 'visible arms a full window');
    assert.equal([...timers.values()][0].ms, 15000);
    // resume while already running does not reset the timer
    watchdog.resume();
    assert.equal(timers.size, 1);
    runNext();
    assert.equal(fired, 1);
  }

  // Starting while hidden arms nothing until the first visible resume.
  {
    timers.clear();
    let fired = 0;
    let hidden = true;
    const watchdog = createWatchdog({ ms: 16000, onTimeout: () => fired++, isHidden: () => hidden });
    assert.equal(timers.size, 0);
    assert.equal(watchdog.active, true);
    hidden = false;
    watchdog.resume();
    assert.equal(timers.size, 1);
    assert.equal([...timers.values()][0].ms, 16000);
    runNext();
    assert.equal(fired, 1);
  }

  // A timer callback that lands after the page hid without pause() must not
  // fire; the next visible resume re-arms and then times out.
  {
    timers.clear();
    let fired = 0;
    let hidden = false;
    const watchdog = createWatchdog({ ms: 17000, onTimeout: () => fired++, isHidden: () => hidden });
    hidden = true;
    runNext();
    assert.equal(fired, 0);
    assert.equal(timers.size, 0);
    hidden = false;
    watchdog.resume();
    assert.equal(timers.size, 1);
    runNext();
    assert.equal(fired, 1);
  }

  // stop() cancels and prevents any future timeout.
  {
    timers.clear();
    let fired = 0;
    const watchdog = createWatchdog({ ms: 18000, onTimeout: () => fired++ });
    watchdog.stop();
    assert.equal(timers.size, 0);
    watchdog.pause();
    watchdog.resume();
    assert.equal(timers.size, 0);
    assert.equal(fired, 0);
    assert.equal(watchdog.active, false);
  }
} finally {
  globalThis.setTimeout = realSetTimeout;
  globalThis.clearTimeout = realClearTimeout;
}

console.log('watchdog.test.mjs: PASS');
