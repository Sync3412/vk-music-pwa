// HTMLAudioElement wrapper: native HLS on iOS Safari, hls.js everywhere else.
// No mpv, no local relay: audio streams straight from SoundCloud's CDN.
// 0.5 s of silent 8 kHz mono 8-bit PCM. Long enough that the unlock clip is
// paused before it can reach its natural end (the fallback settle fires at
// 250 ms); a 20 ms clip ended early and WebKit could deliver that `ended`
// after the real stream replaced it, skipping the first track of a wave.
const SILENT_WAV = (() => {
  const rate = 8000;
  const samples = 4000;
  const bytes = new Uint8Array(44 + samples);
  const view = new DataView(bytes.buffer);
  const ascii = (offset, text) => {
    for (let i = 0; i < text.length; i++) bytes[offset + i] = text.charCodeAt(i);
  };
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + samples, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate, true);
  view.setUint16(32, 1, true);
  view.setUint16(34, 8, true);
  ascii(36, 'data');
  view.setUint32(40, samples, true);
  bytes.fill(0x80, 44);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return 'data:audio/wav;base64,' + btoa(binary);
})();
// A slow stream is never treated as a failed track once the resolver has
// delivered a playable URL. Audio buffering gets as long as it needs; actual
// MediaError / HLS fatal errors still surface through `error` / hls.js and
// go through the same-track retry chain.

export class Player {
  constructor(handlers = {}) {
    this.handlers = handlers;
    this.audio = new Audio();
    this.audio.preload = 'auto';
    this.audio.playsInline = true;
    this.audio.setAttribute('playsinline', '');
    this.audio.setAttribute('webkit-playsinline', '');
    this.audio.setAttribute('x5-playsinline', '');
    this.hls = null;
    const ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
    this.isIOS =
      /iP(hone|ad|od)/i.test(ua) ||
      (typeof navigator !== 'undefined' && navigator.platform === 'MacIntel' && (navigator.maxTouchPoints || 0) > 1);
    this.isAndroid = /Android/i.test(ua);
    // Chrome (desktop/Android) reports "maybe" for application/vnd.apple.mpegurl
    // but cannot play HLS fMP4 byte-range playlists natively; only Safari/WebKit
    // gets the native path, everything else uses hls.js when available.
    this.isSafari =
      this.isIOS || (/Safari/i.test(ua) && !/Chrome|Chromium|Android|Edg|OPR|Firefox/i.test(ua));
    this.nativeHls =
      this.isSafari &&
      typeof this.audio.canPlayType === 'function' &&
      !!this.audio.canPlayType('application/vnd.apple.mpegurl');
    this._wantPlay = false;
    this._currentUrl = '';
    this._lastPositionAt = 0;
    // Last MediaMetadata fields pushed to the OS. Re-setting identical
    // metadata makes Android browsers re-post the media notification, which
    // vibrates on phones whose media channel alerts on updates.
    this._mediaSig = '';
    this._loadSeq = 0;
    this._unlocked = false;
    this._unlocking = false;
    // True while the load sequence belongs to the silent unlock clip rather
    // than a real track; stale media events from the clip are ignored.
    this._unlockSource = false;
    this._endedSeq = -1;
    // Last observed currentTime for the background loop guard. While the iOS
    // page is hidden the element is put in loop mode so WebKit never closes
    // the audio session on a natural end (reopening it from the background is
    // refused); the player detects the wrap back to 0:00 and advances instead.
    this._loopPrevTime = 0;
    this._unlockSeq = 0;
    this._unlockTimer = null;
    // Playback mode: 'audio' (HTMLAudioElement/HLS) or 'youtube' (iframe embed
    // fallback when the proxy's /yt/stream is bot-checked on its egress IP).
    this._mode = 'audio';
    this._yt = null;
    // One persistent hidden embed iframe is reused and prewarmed across tracks.
    this._ytWidget = null;
    this._volume = 1;
    this._muted = false;
    // Every stream URL the resolver hands the element is served by our own
    // CORS-enabled proxy. iOS keeps the element on the native AVPlayer path
    // (no Web Audio graph): a MediaElementSource gets suspended when the
    // screen locks and killed background playback.
    this._audioCtx = null;
    this._mediaSource = null;
    this._gain = null;
    this._gainUnavailable = false;
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('message', (e) => this._handleYtMessage(e));
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', () => {
        this._syncIosLoopGuard();
        if (document.visibilityState !== 'visible') return;
        this.resumeOnVisible();
      });
    }

    const emit = (name, ...args) => {
      const fn = this.handlers[name];
      if (typeof fn === 'function') fn(...args);
    };

    this.audio.addEventListener('play', () => {
      if (this._unlocking || this._unlockSource) return;
      this._setPlaybackState('playing');
      this.updatePositionState();
      emit('onPlay');
    });
    this.audio.addEventListener('pause', () => {
      if (this._unlocking || this._unlockSource) return;
      this._setPlaybackState('paused');
      // Freeze the lock-screen timeline where playback stopped; the system
      // extrapolates position between updates while playing.
      this.updatePositionState();
      emit('onPause');
    });
    this.audio.addEventListener('waiting', () => {
      if (this._unlocking || this._unlockSource) return;
      emit('onWaiting', true);
    });
    this.audio.addEventListener('stalled', () => {
      if (this._unlocking || this._unlockSource) return;
      emit('onWaiting', true);
    });
    this.audio.addEventListener('playing', () => {
      if (this._unlocking || this._unlockSource) return;
      // The context can be suspended after a phone call or backgrounding;
      // the element may resume on its own, so pull the gain graph back up.
      this._resumeGain();
      emit('onWaiting', false);
      // iOS only swaps the ±10s lock-screen skip buttons for previous/next
      // when those handlers are (re)registered after the element is "Now Playing".
      this.setupMediaSession();
    });
    this.audio.addEventListener('canplay', () => {
      if (!this._unlocking && !this._unlockSource) emit('onWaiting', false);
    });
    this.audio.addEventListener('loadedmetadata', () => {
      if (this._unlocking || this._unlockSource) return;
      emit('onDuration', this.audio.duration);
      this.updatePositionState();
    });
    this.audio.addEventListener('durationchange', () => {
      if (this._unlocking || this._unlockSource) return;
      emit('onDuration', this.audio.duration);
      this.updatePositionState();
    });
    this.audio.addEventListener('timeupdate', () => {
      if (this._unlocking || this._unlockSource) return;
      if (this._checkLoopEnd()) return;
      emit('onTime', this.audio.currentTime, this.audio.duration);
    });
    this.audio.addEventListener('seeked', () => {
      if (!this._unlocking && !this._unlockSource) this.updatePositionState();
    });
    this.audio.addEventListener('ended', () => {
      this._handleNaturalEnd();
    });
    this.audio.addEventListener('error', () => {
      if (this._unlocking || this._unlockSource) return;
      // hls.js owns media errors while attached to the element and reports its
      // own fatal errors; letting the raw element error through would double-fire
      // onError and burn a retry budget twice.
      if (this.hls) return;
      if (!this._currentUrl) return;
      const mediaError = this.audio.error;
      if (!mediaError) return;
      const code = mediaError.code || 0;
      const errorUrl = this._currentUrl;
      emit('onError', Object.assign(new Error(`ошибка аудиопотока (код ${code})`), { code, url: errorUrl }));
    });
  }

  /* --- YouTube iframe fallback ------------------------------------------- */
  /* When the Cloudflare proxy egress gets LOGIN_REQUIRED from YouTube, the
     stream is resolved client-side through the official embed player, which
     uses the listener's own IP. Audio control still goes through this class. */

  _emit(name, ...args) {
    const fn = this.handlers[name];
    if (typeof fn === 'function') fn(...args);
  }

  _ensureYtHost() {
    if (typeof document === 'undefined') return null;
    let host = document.getElementById('ytEmbedHost');
    if (!host) {
      host = document.createElement('div');
      host.id = 'ytEmbedHost';
      host.setAttribute('aria-hidden', 'true');
      // Must stay rendered (not display:none) or mobile browsers refuse to play.
      host.style.cssText =
        'position:fixed;right:0;bottom:0;width:2px;height:2px;overflow:hidden;opacity:0.01;pointer-events:none;z-index:-1;border:0;';
      document.body.appendChild(host);
    }
    return host;
  }

  _ytFrameUrl(videoId) {
    const origin =
      typeof location !== 'undefined' && location.origin && location.origin !== 'null' ? location.origin : '';
    const params = new URLSearchParams({
      enablejsapi: '1',
      playsinline: '1',
      controls: '0',
      disablekb: '1',
      iv_load_policy: '3',
      fs: '0',
      rel: '0',
      modestbranding: '1',
      autoplay: '0',
    });
    if (origin) {
      params.set('origin', origin);
      params.set('widget_referrer', typeof location !== 'undefined' ? location.href : '');
    }
    return `https://www.youtube.com/embed/${encodeURIComponent(videoId)}?${params.toString()}`;
  }

  _postYtWidget(widget, payload) {
    if (!widget || !widget.frame || !widget.frame.contentWindow) return;
    try {
      widget.frame.contentWindow.postMessage(JSON.stringify(payload), 'https://www.youtube.com');
    } catch {
      // frame navigated away / not ready
    }
  }

  _createYtWidget(videoId) {
    const host = this._ensureYtHost();
    if (!host) return null;
    const widgetId = `yt-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    const frame = document.createElement('iframe');
    frame.src = this._ytFrameUrl(videoId);
    frame.id = widgetId;
    frame.setAttribute('allow', 'autoplay; encrypted-media; picture-in-picture');
    frame.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
    frame.setAttribute('frameborder', '0');
    frame.setAttribute('tabindex', '-1');
    frame.setAttribute('title', 'YouTube');
    frame.style.cssText = 'width:100%;height:100%;border:0;';
    const widget = {
      frame,
      widgetId,
      ready: false,
      videoId: String(videoId),
      pendingPrewarm: '',
      handshakeTimer: null,
      readyTimeout: null,
    };
    frame.addEventListener('load', () => {
      if (this._ytWidget !== widget) return;
      this._postYtWidget(widget, { event: 'listening', id: widget.widgetId, channel: 'widget' });
    });
    host.innerHTML = '';
    host.appendChild(frame);
    this._ytWidget = widget;
    // The widget stays silent until it hears "listening"; repeat until ready.
    widget.handshakeTimer = setInterval(() => {
      if (this._ytWidget !== widget || widget.ready) {
        clearInterval(widget.handshakeTimer);
        widget.handshakeTimer = null;
        return;
      }
      this._postYtWidget(widget, { event: 'listening', id: widget.widgetId, channel: 'widget' });
    }, 350);
    widget.readyTimeout = setTimeout(() => {
      if (this._ytWidget !== widget || widget.ready) return;
      this._onYtWidgetTimeout(widget);
    }, 15000);
    return widget;
  }

  _destroyYtWidget() {
    const widget = this._ytWidget;
    if (widget) {
      clearInterval(widget.handshakeTimer);
      clearTimeout(widget.readyTimeout);
      widget.handshakeTimer = null;
      widget.readyTimeout = null;
    }
    const yt = this._yt;
    if (yt && yt.tickTimer) {
      clearInterval(yt.tickTimer);
      yt.tickTimer = null;
    }
    this._yt = null;
    this._ytWidget = null;
    if (typeof document !== 'undefined') {
      const host = document.getElementById('ytEmbedHost');
      if (host) host.innerHTML = '';
    }
  }

  _releaseYt({ pause = true } = {}) {
    const yt = this._yt;
    if (!yt) return;
    if (yt.tickTimer) {
      clearInterval(yt.tickTimer);
      yt.tickTimer = null;
    }
    if (pause) this._ytCommand('pauseVideo');
    this._yt = null;
  }

  _onYtWidgetTimeout(widget) {
    if (this._ytWidget !== widget) return;
    const yt = this._yt;
    if (yt && yt.widget === widget) {
      this._emitYtError('YouTube не загрузился');
    } else {
      // Idle prewarm that never became ready: rebuild fresh on the next use.
      this._destroyYtWidget();
    }
  }

  _ytCommand(func, args = []) {
    const yt = this._yt;
    if (!yt || !yt.ready) return;
    const widget = yt.widget;
    if (!widget || widget !== this._ytWidget || !widget.ready) return;
    this._postYtWidget(widget, { event: 'command', func, args, id: widget.widgetId, channel: 'widget' });
  }

  _ytCurrentTime() {
    const yt = this._yt;
    if (!yt) return 0;
    if (yt.state === 1) {
      const t = (Number(yt.baseTime) || 0) + Math.max(0, Date.now() - yt.baseAt) / 1000;
      return yt.duration > 0 ? Math.min(t, yt.duration) : t;
    }
    return Number(yt.time) || 0;
  }

  _startYtTicker() {
    const yt = this._yt;
    if (!yt) return;
    clearInterval(yt.tickTimer);
    yt.tickTimer = setInterval(() => {
      if (this._yt !== yt || yt.state !== 1) return;
      const t = this._ytCurrentTime();
      yt.time = t;
      this._emit('onTime', t, yt.duration);
    }, 250);
  }

  _stopYtTicker() {
    const yt = this._yt;
    if (yt && yt.tickTimer) {
      clearInterval(yt.tickTimer);
      yt.tickTimer = null;
    }
  }

  _applyYtState(next) {
    const yt = this._yt;
    if (!yt) return;
    const prev = yt.state;
    if (prev === 1 && next !== 1) {
      // Freeze the interpolated clock before leaving playing state.
      yt.time = this._ytCurrentTime();
      yt.baseTime = yt.time;
    }
    yt.state = next;
    if (next === 1) {
      yt.baseTime = Number(yt.time) || 0;
      yt.baseAt = Date.now();
      if (prev !== 1) {
        this._setPlaybackState('playing');
        this.updatePositionState();
        this._emit('onWaiting', false);
        this._emit('onPlay');
        this.setupMediaSession();
      }
      this._startYtTicker();
    } else if (next === 2) {
      this._stopYtTicker();
      if (prev !== 2) {
        this._emit('onWaiting', false);
        this._setPlaybackState('paused');
        this.updatePositionState();
        this._emit('onPause');
      }
    } else if (next === 0) {
      this._stopYtTicker();
      yt.wantPlay = false;
      if (!yt.endedFired) {
        yt.endedFired = true;
        this._emit('onWaiting', false);
        this._emit('onEnded');
      }
    } else if (next === 3) {
      this._emit('onWaiting', true);
    }
  }

  _applyYtInfo(info) {
    const yt = this._yt;
    if (!yt || !info || typeof info !== 'object') return;
    if (typeof info.currentTime === 'number' && Number.isFinite(info.currentTime)) {
      yt.time = Math.max(0, info.currentTime);
      yt.baseTime = yt.time;
      yt.baseAt = Date.now();
    }
    if (typeof info.duration === 'number' && Number.isFinite(info.duration) && info.duration > 0) {
      yt.duration = info.duration;
      this._emit('onDuration', yt.duration);
    }
    if (typeof info.playerState === 'number') {
      if (info.playerState !== yt.state) this._applyYtState(info.playerState);
      else if (yt.state === 1) this._emit('onTime', this._ytCurrentTime(), yt.duration);
    } else if (yt.state === 1) {
      this._emit('onTime', this._ytCurrentTime(), yt.duration);
    }
  }

  _requestYtPlay() {
    const yt = this._yt;
    if (!yt || !yt.ready) return;
    yt.endedFired = false;
    yt.wantPlay = true;
    // Post playVideo directly. There is no fallback pause timer: slow mobile
    // embeds take 4-5s to become ready and the old 4s timer paused them right
    // as the first play command landed.
    this._ytCommand('playVideo');
  }

  _initializeYtPlayback(yt) {
    const widget = yt.widget;
    if (!widget || !widget.ready) return;
    yt.ready = true;
    widget.pendingPrewarm = '';
    if (widget.videoId !== yt.videoId) {
      this._postYtWidget(widget, {
        event: 'command',
        func: yt.wantPlay ? 'loadVideoById' : 'cueVideoById',
        args: [yt.videoId, 0],
        id: widget.widgetId,
        channel: 'widget',
      });
      widget.videoId = yt.videoId;
    }
    this._ytCommand('setVolume', [Math.round(Math.max(0, Math.min(1, yt.volume)) * 100)]);
    if (yt.muted) this._ytCommand('mute');
    if (yt.wantPlay) this._requestYtPlay();
  }

  _onYtWidgetReady(widget) {
    if (widget.ready) return;
    widget.ready = true;
    clearInterval(widget.handshakeTimer);
    clearTimeout(widget.readyTimeout);
    widget.handshakeTimer = null;
    widget.readyTimeout = null;
    this._postYtWidget(widget, { event: 'listening', id: widget.widgetId, channel: 'widget' });
    const yt = this._yt;
    if (yt && yt.widget === widget) {
      this._initializeYtPlayback(yt);
      return;
    }
    const prewarmId = widget.pendingPrewarm;
    widget.pendingPrewarm = '';
    if (prewarmId && widget.videoId !== prewarmId) {
      this._postYtWidget(widget, {
        event: 'command',
        func: 'cueVideoById',
        args: [prewarmId, 0],
        id: widget.widgetId,
        channel: 'widget',
      });
      widget.videoId = prewarmId;
    }
  }

  _emitYtError(message) {
    const yt = this._yt;
    if (!yt || yt.errorEmitted) return;
    yt.errorEmitted = true;
    if (yt.tickTimer) {
      clearInterval(yt.tickTimer);
      yt.tickTimer = null;
    }
    this._emit('onWaiting', false);
    this._emit('onError', new Error(message));
  }

  _handleYtMessage(e) {
    const widget = this._ytWidget;
    if (!widget || !widget.frame || !e || e.source !== widget.frame.contentWindow) return;
    if (e.origin !== 'https://www.youtube.com') return;
    let data = e.data;
    if (typeof data === 'string') {
      try {
        data = JSON.parse(data);
      } catch {
        return;
      }
    }
    if (!data || typeof data !== 'object') return;
    const ev = data.event;
    const info = data.info;
    if (ev === 'onReady' || ev === 'initialDelivery') {
      this._onYtWidgetReady(widget);
      if (ev === 'initialDelivery') {
        const yt = this._yt;
        if (yt && yt.widget === widget) this._applyYtInfo(info);
      }
      return;
    }
    const yt = this._yt;
    if (!yt || yt.widget !== widget) return;
    if (ev === 'infoDelivery') {
      this._applyYtInfo(info);
      return;
    }
    if (ev === 'onStateChange') {
      this._applyYtState(Number(info));
      return;
    }
    if (ev === 'onError') {
      const code = Number(info);
      const msg =
        code === 101 || code === 150
          ? 'YouTube запретил встраивание этого видео'
          : 'Видео недоступно на YouTube';
      this._emitYtError(msg);
    }
  }

  /**
   * Prepare the persistent hidden embed iframe before the tap so its slow
   * player bootstrap finishes early. Never interrupts an active YouTube track.
   */
  prewarmYouTube(videoId, track, { liked = false } = {}) {
    const id = String(videoId || '').trim();
    if (!id) return;
    let widget = this._ytWidget;
    if (!widget) {
      this._createYtWidget(id);
      return;
    }
    if (this._yt && this._yt.widget === widget) return;
    if (!widget.ready) {
      widget.pendingPrewarm = id;
      return;
    }
    if (widget.videoId !== id) {
      this._postYtWidget(widget, {
        event: 'command',
        func: 'cueVideoById',
        args: [id, 0],
        id: widget.widgetId,
        channel: 'widget',
      });
      widget.videoId = id;
    }
  }

  /**
   * Play a YouTube video through the official embed iframe. Used as the
   * fallback when the proxy cannot extract a direct audio URL (bot check).
   */
  loadYouTube(videoId, track, { autoplay = true, liked = false } = {}) {
    const id = String(videoId || '').trim();
    if (!id) {
      this._emit('onError', new Error('пустой YouTube id'));
      return;
    }
    this._loadSeq++;
    this._unlockSeq++;
    this._unlocking = false;
    this._unlockSource = false;
    this._endedSeq = -1;
    if (this._unlockTimer) {
      clearTimeout(this._unlockTimer);
      this._unlockTimer = null;
    }
    this.destroyHls();
    this._releaseYt({ pause: true });
    try {
      this.audio.pause();
    } catch {
      // ignore
    }
    this.audio.removeAttribute('src');
    try {
      this.audio.load();
    } catch {
      // ignore
    }
    this._currentUrl = '';
    this._mode = 'youtube';
    this._syncIosLoopGuard();
    const widget = this._ytWidget || this._createYtWidget(id);
    if (!widget) {
      this._mode = 'audio';
      this._emit('onError', new Error('YouTube плеер недоступен'));
      return;
    }
    const yt = {
      widget,
      videoId: id,
      ready: widget.ready,
      state: -1,
      wantPlay: !!autoplay,
      time: 0,
      baseTime: 0,
      baseAt: Date.now(),
      duration: Number(track && track.durationMs ? track.durationMs / 1000 : 0) || 0,
      volume: this._volume,
      muted: this._muted,
      tickTimer: null,
      endedFired: false,
      errorEmitted: false,
      lastPosAt: 0,
    };
    this._yt = yt;
    this.setMediaSession(track, liked);
    this._setPlaybackState('none');
    if (widget.ready) this._initializeYtPlayback(yt);
    this._emit('onWaiting', true);
  }

  /**
   * Call synchronously inside a user gesture so iOS unlocks playback.
   * iOS refuses a later programmatic play() on an element that never actually
   * played; calling play() on an empty source rejects without unlocking it.
   * A short silent WAV gives the gesture a real media load to unlock.
   */
  unlock() {
    if (this._mode === 'youtube') return;
    // Android Chrome grants playback from a user interaction on the page and
    // does not need WebKit's silent-clip gesture grant. Playing and pausing a
    // throwaway WAV there can steal audio focus and queue stale media events
    // right as the real stream is being assigned.
    if (this.isAndroid) return;
    if (this._unlocked || this._unlocking || this._unlockSource || this.audio.src || this.hls) return;
    try {
      this._unlocking = true;
      this._unlockSource = true;
      const token = ++this._unlockSeq;
      this.audio.src = SILENT_WAV;
      try {
        this.audio.load();
      } catch {
        // ignore
      }
      const p = this.audio.play();
      const settle = (ok) => {
        if (token !== this._unlockSeq) return;
        if (this._unlockTimer) {
          clearTimeout(this._unlockTimer);
          this._unlockTimer = null;
        }
        if (ok) this._unlocked = true;
        // Always stop the clip: leaving it running lets it hit its natural end,
        // and iOS can deliver that stale `ended` after the real stream loads.
        try {
          this.audio.pause();
        } catch {
          // ignore
        }
        // Keep ignoring media events for a beat so the silent pause event does
        // not flip the UI / MediaSession state while the real track resolves.
        this._unlockTimer = setTimeout(() => {
          if (token !== this._unlockSeq) return;
          this._unlocking = false;
          this._unlockTimer = null;
        }, 60);
      };
      if (p && typeof p.then === 'function') {
        p.then(
          () => settle(true),
          () => settle(false)
        );
      } else {
        settle(true);
      }
      // Some WebKit builds never settle play() for a data URI; do not wedge.
      this._unlockTimer = setTimeout(() => settle(true), 250);
    } catch {
      this._unlocking = false;
      this._unlockSource = false;
      if (this._unlockTimer) {
        clearTimeout(this._unlockTimer);
        this._unlockTimer = null;
      }
    }
  }

  get mode() {
    return this._mode;
  }

  get paused() {
    if (this._mode === 'youtube') return !(this._yt && this._yt.state === 1);
    return this.audio.paused;
  }

  get currentTime() {
    if (this._mode === 'youtube') return this._ytCurrentTime();
    return this.audio.currentTime || 0;
  }

  get duration() {
    if (this._mode === 'youtube') return this._yt && this._yt.duration > 0 ? this._yt.duration : 0;
    return Number.isFinite(this.audio.duration) ? this.audio.duration : 0;
  }

  destroyHls() {
    if (this.hls) {
      try {
        this.hls.destroy();
      } catch {
        // ignore
      }
      this.hls = null;
    }
  }

  setMediaSession(track, liked = false) {
    if (!('mediaSession' in navigator)) return;
    try {
      const artwork = [];
      if (track && track.cover) {
        artwork.push({ src: track.cover, sizes: '500x500', type: 'image/jpeg' });
      }
      const album = (track && track.album) || (liked ? '♥ В избранном' : '');
      const title = (track && track.title) || 'VK Music Uncensored';
      const artist = (track && track.artist) || '';
      const sig = JSON.stringify([title, artist, album, track && track.cover ? track.cover : '']);
      if (sig === this._mediaSig) return;
      this._mediaSig = sig;
      navigator.mediaSession.metadata = new window.MediaMetadata({
        title,
        artist,
        album,
        artwork,
      });
    } catch {
      // MediaMetadata may be missing on older WebKit.
    }
    this.setupMediaSession();
  }

  _setPlaybackState(state) {
    if (!('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.playbackState = state;
    } catch {
      // mediaSession exists but playbackState is not writable.
    }
  }

  updatePositionState() {
    if (!('mediaSession' in navigator) || typeof navigator.mediaSession.setPositionState !== 'function') return;
    const dur = this.duration;
    if (!(dur > 0)) return;
    const pos = Math.min(Math.max(0, Number(this.currentTime) || 0), dur);
    try {
      navigator.mediaSession.setPositionState({
        duration: dur,
        playbackRate: this._mode === 'youtube' ? 1 : this.audio.playbackRate || 1,
        position: pos,
      });
    } catch {
      // Browsers without PositionState support throw here; the lock screen simply keeps its own timeline.
    }
  }

  setupMediaSession() {
    if (!('mediaSession' in navigator)) return;
    const h = this.handlers;
    const safe = (action, fn) => {
      try {
        navigator.mediaSession.setActionHandler(action, fn);
      } catch {
        // Unsupported action on this browser.
      }
    };
    // Explicit play/pause handlers: the OS sends "play" while paused and
    // "pause" while playing, but some Bluetooth remotes repeat the same action;
    // toggling there could pause a playing track on a double "play".
    safe('play', () => this.play());
    safe('pause', () => this.pause());
    safe('nexttrack', () => h.onNext && h.onNext());
    safe('previoustrack', () => h.onPrev && h.onPrev());
    // Non-standard like/favorite actions: browsers that expose a lock-screen
    // favourite button route it here; unsupported ones throw and are ignored.
    safe('like', () => h.onLike && h.onLike());
    safe('favorite', () => h.onLike && h.onLike());
    safe('seekto', (d) => {
      if (d && Number.isFinite(d.seekTime)) this.seek(d.seekTime);
    });
    // Explicitly clear skip handlers: leaving them unset still lets iOS draw
    // its default ±10s buttons instead of previous/next track controls.
    safe('seekforward', null);
    safe('seekbackward', null);
  }

  /**
   * Keep the iOS audio session alive across a background track boundary.
   * WebKit closes the session when the element reaches its natural end and
   * refuses to reopen it while the page is hidden, so the next track's
   * play() silently fails. While hidden on iOS the real audio element runs
   * in loop mode instead: it never fires `ended`/closes the session, and
   * _checkLoopEnd() catches the wrap back to 0:00 and advances the queue.
   * Foreground playback keeps the normal `ended` path (no loop blip).
   */
  _syncIosLoopGuard() {
    const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
    const want = !!(this.isIOS && hidden && this._mode === 'audio' && this._currentUrl);
    if (this.audio.loop !== want) this.audio.loop = want;
    this._loopPrevTime = 0;
  }

  /**
   * Detect a background loop wrap (or the last fraction of a second before
   * it) and report the track as ended. Returns true when it fired.
   */
  _checkLoopEnd() {
    const cur = Number(this.audio.currentTime) || 0;
    const dur = Number(this.audio.duration);
    const prev = this._loopPrevTime;
    this._loopPrevTime = cur;
    if (!this.audio.loop) return false;
    if (!Number.isFinite(dur) || dur <= 1) return false;
    const nearEnd = cur > 0 && cur >= dur - 0.35;
    const wrapped = prev >= dur - 2.5 && cur <= 1 && cur < prev;
    if (!nearEnd && !wrapped) return false;
    return this._handleNaturalEnd({ force: true });
  }

  /**
   * Shared natural-end path for the `ended` event and the background loop
   * guard. WebKit can queue `ended` from the previous resource (or the unlock
   * clip) and deliver it after the real stream replaced it; only accept an end
   * when the element's current media is actually at its end.
   */
  _handleNaturalEnd({ force = false } = {}) {
    if (this._unlocking || this._unlockSource) return false;
    if (this._mode !== 'audio' || !this._currentUrl) return false;
    const dur = Number(this.audio.duration);
    const pos = Number(this.audio.currentTime) || 0;
    const atEnd =
      force === true ||
      this.audio.ended === true ||
      (Number.isFinite(dur) && dur > 0 && pos > 0 && pos >= dur - 0.25);
    if (!atEnd) return false;
    if (this._endedSeq === this._loadSeq) return false;
    this._endedSeq = this._loadSeq;
    this._emit('onEnded');
    return true;
  }

  /**
   * On foreground return, re-issue playback if the current media was wanted
   * and interruption left it paused. A user-paused track, an ended clip and
   * a media error are left alone. The YouTube embed gets the same treatment
   * because a hidden iframe can stay cued until it gets a visible tick.
   */
  resumeOnVisible() {
    if (this._mode === 'youtube') {
      const yt = this._yt;
      if (!yt || !yt.ready || !yt.wantPlay) return;
      if (yt.state !== 1 && yt.state !== 0 && yt.state !== 3) this._requestYtPlay();
      return;
    }
    if (this._unlocking || this._unlockSource) return;
    if (!this._wantPlay || !this._currentUrl) return;
    if (this.audio.error || this.audio.ended) return;
    if (this._endedSeq === this._loadSeq) return;
    if (this.audio.paused || this.audio.readyState < 3) this.play();
  }

  /** Start/resume playback and surface real failures (not gesture aborts). */
  play() {
    if (this._mode === 'youtube') {
      const yt = this._yt;
      if (!yt) return;
      yt.wantPlay = true;
      if (yt.ready) {
        if (yt.state === 0) this._ytCommand('seekTo', [0, true]);
        this._requestYtPlay();
      }
      return;
    }
    this._wantPlay = true;
    const seq = this._loadSeq;
    try {
      const p = this.audio.play();
      if (p && typeof p.catch === 'function') {
        p.catch((e) => {
          if (e && e.name === 'AbortError') return;
          if (seq !== this._loadSeq) return;
          if (this.handlers.onError) this.handlers.onError(e);
        });
      }
    } catch (e) {
      if (this.handlers.onError) this.handlers.onError(e);
    }
  }

  /**
   * Load and play a stream URL.
   * @param {{url:string, protocol?:string}} stream
   * @param {object} track
   */
  load(stream, track, { autoplay = true, liked = false } = {}) {
    if (stream && stream.embed && stream.videoId) {
      this.loadYouTube(stream.videoId, track, { autoplay, liked });
      return;
    }
    this._releaseYt({ pause: true });
    this._mode = 'audio';
    this._loadSeq++;
    const seq = this._loadSeq;
    // Cancel a silent unlock tick before the real source replaces it: its
    // delayed settle must never pause the new stream.
    this._unlockSeq++;
    this._unlocking = false;
    this._unlockSource = false;
    this._endedSeq = -1;
    if (this._unlockTimer) {
      clearTimeout(this._unlockTimer);
      this._unlockTimer = null;
    }
    this.destroyHls();
    const url = String((stream && stream.url) || '');
    this._currentUrl = url;
    this._wantPlay = autoplay;
    this._loopPrevTime = 0;
    this._syncIosLoopGuard();
    this.setMediaSession(track, liked);

    if (!url) {
      if (this.handlers.onError) this.handlers.onError(new Error('пустой URL потока'));
      return;
    }

    // Only HLS playlists go through hls.js. Progressive streams (mp3, the
    // /yt/stream audio/mp4 proxy) must be assigned to the audio element
    // directly; feeding them to hls.js fails the manifest parse and surfaces
    // as MediaError 4 on Chrome.
    const isHls = !!(stream && (stream.protocol === 'hls' || /\.m3u8(\?|#|$)/i.test(url)));
    const useHlsJs =
      isHls &&
      !this.nativeHls &&
      typeof window !== 'undefined' &&
      window.Hls &&
      window.Hls.isSupported();
    if (isHls && !this.nativeHls && !useHlsJs) {
      // Android WebViews without MSE (and stripped in-app engines lacking
      // hls.js) cannot play an .m3u8 at all. Fail loudly so the retry chain
      // switches to another source or the YouTube embed instead of handing a
      // playlist URL to <audio> and stalling on MediaError 4.
      this._currentUrl = '';
      this._wantPlay = false;
      const err = new Error('HLS не поддерживается этим браузером');
      err.code = 'HLS_UNSUPPORTED';
      if (this.handlers.onError) this.handlers.onError(err);
      return;
    }
    if (useHlsJs) {
      const Hls = window.Hls;
      // Detach the previous progressive source before MSE takes over the element.
      try {
        this.audio.pause();
        this.audio.removeAttribute('src');
        this.audio.load();
      } catch {
        // ignore
      }
      // startFragPrefetch fetches the first audio fragment as soon as the
      // playlist arrives instead of waiting for a second internal tick.
      const hls = new Hls({
        enableWorker: true,
        startFragPrefetch: true,
        // Audio HLS is ~160 kbps: 60s ahead is ~1.2 MB, cheap to buffer and
        // smooths out cellular stalls; 60s back keeps seeks instant.
        maxBufferLength: 60,
        maxMaxBufferLength: 120,
        backBufferLength: 60,
        manifestLoadingMaxRetry: 2,
        fragLoadingMaxRetry: 2,
      });
      this.hls = hls;
      hls.on(Hls.Events.MEDIA_ATTACHED, () => {
        if (this.hls !== hls || seq !== this._loadSeq) return;
        hls.loadSource(url);
      });
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        if (this.hls !== hls || seq !== this._loadSeq) return;
        if (this._wantPlay) this.play();
      });
      hls.on(Hls.Events.ERROR, (_evt, data) => {
        if (!data || !data.fatal || this.hls !== hls || seq !== this._loadSeq) return;
        // Recover once on network errors, otherwise surface it.
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR && !hls._retried) {
          hls._retried = true;
          try {
            hls.startLoad();
            return;
          } catch {
            // fall through to error
          }
        }
        if (this.handlers.onError) this.handlers.onError(new Error(`HLS: ${data.details || data.type}`));
      });
      hls.attachMedia(this.audio);
    } else {
      this.audio.src = url;
      try {
        this.audio.load();
      } catch {
        // ignore
      }
      if (autoplay) this.play();
    }
  }

  toggle() {
    if (this.paused) this.play();
    else this.pause();
  }

  seek(sec) {
    if (!Number.isFinite(sec)) return;
    const dur = this.duration;
    const target = Math.max(0, dur ? Math.min(sec, dur) : sec);
    if (this._mode === 'youtube') {
      const yt = this._yt;
      if (!yt) return;
      yt.time = target;
      yt.baseTime = target;
      yt.baseAt = Date.now();
      this._emit('onTime', target, yt.duration || dur);
      this._ytCommand('seekTo', [target, true]);
      this.updatePositionState();
      return;
    }
    try {
      this.audio.currentTime = target;
      if (this._endedSeq === this._loadSeq) this._endedSeq = -1;
      // A manual seek (lock-screen scrub) must not look like a loop wrap on
      // the next timeupdate; reset the last sampled position.
      if (this.audio.loop) this._loopPrevTime = -1;
      this.updatePositionState();
    } catch {
      // not seekable yet
    }
  }

  get volume() {
    return this._volume;
  }

  /**
   * Web Audio is deliberately not used here. On iOS a MediaElementSource
   * routes the <audio> element through an AudioContext that WebKit suspends
   * when the app is backgrounded or the screen is locked, which stopped
   * playback. The element stays native (AVPlayer handles it in the media
   * daemon); iOS hardware buttons set the level and mute still works via the
   * element's muted property.
   */
  _ensureGain() {
    return false;
  }

  _resumeGain() {
    const ctx = this._audioCtx;
    if (!ctx || ctx.state === 'running' || typeof ctx.resume !== 'function') return;
    try {
      const p = ctx.resume();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch {
      // resume() outside a gesture on older WebKit builds
    }
  }

  setVolume(v) {
    const vol = Math.max(0, Math.min(1, Number(v)));
    if (!Number.isFinite(vol)) return;
    this._volume = vol;
    if (this._gain) {
      try {
        this._gain.gain.value = vol;
      } catch {
        // AudioParam locked while the context is closing
      }
      this.audio.volume = 1;
    } else {
      try {
        this.audio.volume = vol;
      } catch {
        // iOS exposes volume as read-only
      }
      this.audio.muted = vol <= 0;
    }
    if (this._mode === 'youtube') this._ytCommand('setVolume', [Math.round(vol * 100)]);
  }

  pause() {
    if (this._mode === 'youtube') {
      const yt = this._yt;
      if (!yt) return;
      yt.wantPlay = false;
      if (yt.ready) this._ytCommand('pauseVideo');
      if (yt.state !== 2) this._applyYtState(2);
      return;
    }
    this._wantPlay = false;
    this.audio.pause();
  }

  stop() {
    this._wantPlay = false;
    this._unlockSeq++;
    this._unlocking = false;
    this._unlockSource = false;
    this._endedSeq = -1;
    this._loopPrevTime = 0;
    if (this._unlockTimer) {
      clearTimeout(this._unlockTimer);
      this._unlockTimer = null;
    }
    this._releaseYt({ pause: true });
    this._mode = 'audio';
    this.destroyHls();
    this.audio.pause();
    this.audio.removeAttribute('src');
    try {
      this.audio.load();
    } catch {
      // ignore
    }
    this._currentUrl = '';
    this._syncIosLoopGuard();
  }
}
