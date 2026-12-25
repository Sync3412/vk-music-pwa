import assert from 'node:assert/strict';

// Minimal browser stubs for Player's YouTube iframe mode.
class FakeAudio {
  constructor() {
    this.duration = 0;
    this.currentTime = 0;
    this.paused = true;
    this.volume = 1;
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
  pause() {
    this.paused = true;
  }
  load() {}
  removeAttribute() {}
  setAttribute() {}
}

const frames = [];
function makeElement(tag) {
  const el = {
    tagName: String(tag).toUpperCase(),
    id: '',
    style: { cssText: '' },
    innerHTML: '',
    attrs: {},
    children: [],
    listeners: {},
    setAttribute(name, value) {
      this.attrs[name] = String(value);
      if (name === 'id') this.id = String(value);
    },
    addEventListener(name, fn) {
      (this.listeners[name] ||= []).push(fn);
    },
    appendChild(child) {
      this.children.push(child);
      return child;
    },
  };
  if (String(tag).toLowerCase() === 'iframe') {
    el.src = '';
    el.messages = [];
    el.contentWindow = {
      postMessage(raw) {
        try {
          el.messages.push(JSON.parse(raw));
        } catch {
          el.messages.push(raw);
        }
      },
    };
    frames.push(el);
  }
  return el;
}

const windowListeners = { message: [] };
const documentListeners = { visibilitychange: [] };
let host = null;
const documentStub = {
  visibilityState: 'visible',
  addEventListener(name, fn) {
    (documentListeners[name] ||= []).push(fn);
  },
  body: {
    children: [],
    appendChild(child) {
      if (child && child.id) host = child;
      this.children.push(child);
      return child;
    },
  },
  getElementById(id) {
    return id === 'ytEmbedHost' ? host : null;
  },
  createElement(tag) {
    return makeElement(tag);
  },
};

const saved = {
  Audio: globalThis.Audio,
  window: globalThis.window,
  document: globalThis.document,
  navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
  location: globalThis.location,
};
globalThis.Audio = FakeAudio;
globalThis.window = {
  addEventListener(name, fn) {
    (windowListeners[name] ||= []).push(fn);
  },
};
globalThis.document = documentStub;
Object.defineProperty(globalThis, 'navigator', {
  value: { userAgent: '', platform: '', maxTouchPoints: 0 },
  configurable: true,
});
globalThis.location = { origin: 'https://pwa.test', href: 'https://pwa.test/' };

function dispatchYt(source, payload, origin = 'https://www.youtube.com') {
  for (const fn of windowListeners.message || []) {
    fn({ source, origin, data: JSON.stringify(payload) });
  }
}

try {
  const { Player } = await import('../js/player.js');
  const events = [];
  const player = new Player({
    onPlay: () => events.push('play'),
    onPause: () => events.push('pause'),
    onWaiting: (w) => events.push(w ? 'waiting' : 'ready'),
    onEnded: () => events.push('ended'),
    onError: (e) => events.push('error:' + e.message),
  });
  const track = { id: 'online:youtube:vid123', title: 'Song', artist: 'Artist', durationMs: 200000 };

  // load() detects the embed descriptor and builds the hidden iframe.
  player.load({ embed: true, videoId: 'vid123', provider: 'youtube', providerId: 'vid123' }, track, {});
  const frame = frames[frames.length - 1];
  assert.ok(frame, 'iframe created');
  assert.equal(frame.src.startsWith('https://www.youtube.com/embed/vid123?'), true);
  assert.ok(frame.src.includes('enablejsapi=1'));
  assert.ok(frame.src.includes('playsinline=1'));
  assert.ok(frame.src.includes('controls=0'));
  assert.ok(frame.src.includes('origin=https%3A%2F%2Fpwa.test'));
  assert.equal(frame.attrs.allow.includes('autoplay'), true);
  assert.equal(host.children.includes(frame), true);
  assert.equal(frame.id.startsWith('yt-'), true);
  assert.equal(events.includes('waiting'), true);
  // Browser fires load on the iframe; Player posts the widget handshake.
  for (const fn of frame.listeners.load || []) fn();
  const listening = frame.messages.find((m) => m.event === 'listening');
  assert.ok(listening, 'handshake posted');
  assert.equal(listening.id, frame.id);
  assert.equal(listening.channel, 'widget');

  // onReady -> setVolume + playVideo command
  dispatchYt(frame.contentWindow, { event: 'onReady' });
  const cmds = () => frame.messages.filter((m) => m.event === 'command');
  assert.ok(cmds().some((m) => m.func === 'setVolume' && m.args[0] === 100));
  assert.ok(cmds().some((m) => m.func === 'playVideo'));

  // playing state flips getters and UI events
  dispatchYt(frame.contentWindow, { event: 'onStateChange', info: 1 });
  assert.equal(player.paused, false);
  assert.equal(events.filter((e) => e === 'play').length, 1);
  dispatchYt(frame.contentWindow, { event: 'infoDelivery', info: { currentTime: 12.5, duration: 200, playerState: 1 } });
  assert.equal(player.duration, 200);
  assert.equal(Math.abs(player.currentTime - 12.5) < 0.6, true);

  // transport commands go through postMessage
  player.seek(42);
  assert.ok(cmds().some((m) => m.func === 'seekTo' && m.args[0] === 42 && m.args[1] === true));
  player.setVolume(0.25);
  assert.ok(cmds().some((m) => m.func === 'setVolume' && m.args[0] === 25));
  player.pause();
  assert.ok(cmds().some((m) => m.func === 'pauseVideo'));
  assert.equal(player.paused, true);
  assert.equal(events.includes('pause'), true);
  player.play();
  assert.ok(cmds().filter((m) => m.func === 'playVideo').length >= 1);

  // ended state fires onEnded once
  dispatchYt(frame.contentWindow, { event: 'onStateChange', info: 0 });
  dispatchYt(frame.contentWindow, { event: 'onStateChange', info: 0 });
  assert.equal(events.filter((e) => e === 'ended').length, 1);

  player.stop();
  assert.equal(player._mode, 'audio');
  assert.equal(host.innerHTML, '');

  // Embed error code 150 surfaces onError and stops the player.
  events.length = 0;
  player.load({ embed: true, videoId: 'blockedVid', provider: 'youtube' }, track, {});
  const blocked = frames[frames.length - 1];
  dispatchYt(blocked.contentWindow, { event: 'onReady' });
  dispatchYt(blocked.contentWindow, { event: 'onError', info: 150 });
  assert.ok(events.some((e) => e.startsWith('error:') && e.includes('встраивание')));
  // A second error must not fire a second time.
  dispatchYt(blocked.contentWindow, { event: 'onError', info: 150 });
  assert.equal(events.filter((e) => e.startsWith('error:')).length, 1);
  player.stop();

  // Messages from the wrong origin or wrong source are ignored.
  events.length = 0;
  player.load({ embed: true, videoId: 'originVid', provider: 'youtube' }, track, {});
  const originFrame = frames[frames.length - 1];
  dispatchYt(originFrame.contentWindow, { event: 'onError', info: 150 }, 'https://evil.test');
  dispatchYt({}, { event: 'onError', info: 150 });
  assert.equal(events.some((e) => e.startsWith('error:')), false);
  player.stop();

  // Persistent iframe: prewarm, reuse, synchronous play, and no force-pause timer.
  events.length = 0;
  const frameCount = frames.length;
  const persistent = frames[frames.length - 1];
  const beforePrewarm = persistent.messages.length;
  player.prewarmYouTube('cueVid55555', track);
  assert.equal(frames.length, frameCount, 'prewarm reuses the single hidden iframe');
  const prewarmMsgs = persistent.messages.slice(beforePrewarm);
  assert.ok(
    prewarmMsgs.some((m) => m.event === 'command' && m.func === 'cueVideoById' && m.args[0] === 'cueVid55555'),
    'prewarm cues the next video without starting it'
  );
  assert.equal(
    prewarmMsgs.filter((m) => m.event === 'command' && m.func === 'playVideo').length,
    0,
    'prewarm never starts playback'
  );
  const beforeTap = persistent.messages.length;
  player.loadYouTube('cueVid55555', track);
  assert.equal(frames.length, frameCount, 'load reuses the persistent iframe');
  assert.ok(
    persistent.messages.slice(beforeTap).some((m) => m.event === 'command' && m.func === 'playVideo'),
    'tap posts playVideo synchronously on the ready widget'
  );
  assert.equal(player._yt && player._yt.autoplayTimer, undefined, 'no 4s force-pause timer exists');
  assert.equal(player._yt.widget.frame, persistent);

  // Switching tracks on the reused iframe issues loadVideoById + playVideo.
  player.stop();
  const beforeSwitch = persistent.messages.length;
  player.loadYouTube('switchVid66', track);
  assert.equal(frames.length, frameCount, 'track switch does not recreate the iframe');
  const switchCmds = persistent.messages.slice(beforeSwitch).filter((m) => m.event === 'command');
  assert.ok(switchCmds.some((m) => m.func === 'loadVideoById' && m.args[0] === 'switchVid66'));
  assert.ok(switchCmds.some((m) => m.func === 'playVideo'));

  // A slow widget that is still buffering must stay pending (no forced pause).
  events.length = 0;
  dispatchYt(persistent.contentWindow, { event: 'onStateChange', info: 3 });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(player._yt.state, 3);
  assert.equal(events.includes('pause'), false, 'buffering must not be forced into paused');
  player.stop();

  // An embed that stayed cued while the tab was hidden gets another playVideo
  // as soon as the page becomes visible again (starts the track on return).
  player.loadYouTube('cuedVid777', track);
  dispatchYt(persistent.contentWindow, { event: 'onStateChange', info: 5 });
  assert.equal(player._yt.state, 5);
  documentStub.visibilityState = 'hidden';
  for (const fn of documentListeners.visibilitychange || []) fn();
  const whileHidden = persistent.messages.filter((m) => m.event === 'command' && m.func === 'playVideo').length;
  documentStub.visibilityState = 'visible';
  for (const fn of documentListeners.visibilitychange || []) fn();
  const afterVisible = persistent.messages.filter((m) => m.event === 'command' && m.func === 'playVideo').length;
  assert.equal(afterVisible, whileHidden + 1, 'returning to foreground re-requests playback once');
  // A playing embed is not interrupted by a visibility change.
  dispatchYt(persistent.contentWindow, { event: 'onStateChange', info: 1 });
  const beforePlayingVis = persistent.messages.length;
  for (const fn of documentListeners.visibilitychange || []) fn();
  assert.equal(
    persistent.messages.slice(beforePlayingVis).filter((m) => m.event === 'command' && m.func === 'playVideo').length,
    0,
    'already playing embed is left alone'
  );
  player.stop();
} finally {
  globalThis.Audio = saved.Audio;
  if (saved.window === undefined) delete globalThis.window;
  else globalThis.window = saved.window;
  if (saved.document === undefined) delete globalThis.document;
  else globalThis.document = saved.document;
  if (saved.navigator) Object.defineProperty(globalThis, 'navigator', saved.navigator);
  if (saved.location === undefined) delete globalThis.location;
  else globalThis.location = saved.location;
}

console.log('player-yt.test.mjs: PASS');
