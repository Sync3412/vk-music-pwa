// HTMLAudioElement wrapper: native HLS on iOS Safari, hls.js everywhere else.
// No mpv, no local relay: audio streams straight from SoundCloud's CDN.
const SILENT_WAV =
  'data:audio/wav;base64,UklGRsQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YaAAAACAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICA';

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
    this.nativeHls =
      typeof this.audio.canPlayType === 'function' && !!this.audio.canPlayType('application/vnd.apple.mpegurl');
    this._wantPlay = false;
    this._currentUrl = '';
    this._lastPositionAt = 0;
    this._loadSeq = 0;
    this._unlocked = false;
    this._unlocking = false;
    this._unlockSeq = 0;
    this._unlockTimer = null;
    // Playback mode: 'audio' (HTMLAudioElement/HLS) or 'youtube' (iframe embed
    // fallback when the proxy's /yt/stream is bot-checked on its egress IP).
    this._mode = 'audio';
    this._yt = null;
    this._volume = 1;
    this._muted = false;
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('message', (e) => this._handleYtMessage(e));
    }

    const emit = (name, ...args) => {
      const fn = this.handlers[name];
      if (typeof fn === 'function') fn(...args);
    };

    this.audio.addEventListener('play', () => {
      if (this._unlocking) return;
      this._setPlaybackState('playing');
      emit('onPlay');
    });
    this.audio.addEventListener('pause', () => {
      if (this._unlocking) return;
      this._setPlaybackState('paused');
      emit('onPause');
    });
    this.audio.addEventListener('waiting', () => {
      if (!this._unlocking) emit('onWaiting', true);
    });
    this.audio.addEventListener('playing', () => {
      if (this._unlocking) return;
      emit('onWaiting', false);
      // iOS only swaps the ±10s lock-screen skip buttons for previous/next
      // when those handlers are (re)registered after the element is "Now Playing".
      this.setupMediaSession();
    });
    this.audio.addEventListener('canplay', () => {
      if (!this._unlocking) emit('onWaiting', false);
    });
    this.audio.addEventListener('loadedmetadata', () => {
      if (this._unlocking) return;
      emit('onDuration', this.audio.duration);
      this.updatePositionState();
    });
    this.audio.addEventListener('durationchange', () => {
      if (this._unlocking) return;
      emit('onDuration', this.audio.duration);
      this.updatePositionState();
    });
    this.audio.addEventListener('timeupdate', () => {
      if (this._unlocking) return;
      emit('onTime', this.audio.currentTime, this.audio.duration);
      const now = Date.now();
      if (now - this._lastPositionAt >= 900) {
        this._lastPositionAt = now;
        this.updatePositionState();
      }
    });
    this.audio.addEventListener('seeked', () => {
      if (!this._unlocking) this.updatePositionState();
    });
    this.audio.addEventListener('ended', () => {
      if (!this._unlocking) emit('onEnded');
    });
    this.audio.addEventListener('error', () => {
      if (this._unlocking) return;
      // hls.js owns media errors while attached to the element and reports its
      // own fatal errors; letting the raw element error through would double-fire
      // onError and burn a retry budget twice.
      if (this.hls) return;
      if (!this.audio.src && !this._currentUrl) return;
      const code = this.audio.error ? this.audio.error.code : 0;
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

  _postYt(payload) {
    const yt = this._yt;
    if (!yt || !yt.frame || !yt.frame.contentWindow) return;
    try {
      yt.frame.contentWindow.postMessage(JSON.stringify(payload), 'https://www.youtube.com');
    } catch {
      // frame navigated away / not ready
    }
  }

  _ytCommand(func, args = []) {
    const yt = this._yt;
    if (!yt || !yt.ready) return;
    this._postYt({ event: 'command', func, args, id: yt.widgetId, channel: 'widget' });
  }

  _destroyYt() {
    const yt = this._yt;
    if (yt) {
      clearInterval(yt.handshakeTimer);
      clearTimeout(yt.readyTimeout);
      clearTimeout(yt.autoplayTimer);
      clearInterval(yt.tickTimer);
    }
    this._yt = null;
    if (typeof document !== 'undefined') {
      const host = document.getElementById('ytEmbedHost');
      if (host) host.innerHTML = '';
    }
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
      const now = Date.now();
      if (now - (yt.lastPosAt || 0) >= 900) {
        yt.lastPosAt = now;
        this.updatePositionState();
      }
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
    if (next === 1 || next === 2 || next === 0) clearTimeout(yt.autoplayTimer);
    yt.state = next;
    if (next === 1) {
      yt.baseTime = Number(yt.time) || 0;
      yt.baseAt = Date.now();
      if (prev !== 1) {
        this._setPlaybackState('playing');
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
    this._ytCommand('playVideo');
    clearTimeout(yt.autoplayTimer);
    yt.autoplayTimer = setTimeout(() => {
      if (this._yt !== yt) return;
      if (yt.state === 1 || yt.state === 3) return;
      // The browser refused unmuted programmatic playback: settle into paused
      // so the next tap is a real gesture and posts playVideo directly.
      yt.wantPlay = false;
      yt.state = 2;
      this._setPlaybackState('paused');
      this._emit('onWaiting', false);
      this._emit('onPause');
    }, 4000);
  }

  _onYtReady() {
    const yt = this._yt;
    if (!yt || yt.ready) return;
    yt.ready = true;
    clearInterval(yt.handshakeTimer);
    clearTimeout(yt.readyTimeout);
    this._postYt({ event: 'listening', id: yt.widgetId, channel: 'widget' });
    this._ytCommand('setVolume', [Math.round(Math.max(0, Math.min(1, yt.volume)) * 100)]);
    if (yt.muted) this._ytCommand('mute');
    if (yt.wantPlay) this._requestYtPlay();
  }

  _emitYtError(message) {
    const yt = this._yt;
    if (!yt || yt.errorEmitted) return;
    yt.errorEmitted = true;
    clearInterval(yt.handshakeTimer);
    clearTimeout(yt.readyTimeout);
    clearTimeout(yt.autoplayTimer);
    clearInterval(yt.tickTimer);
    this._emit('onWaiting', false);
    this._emit('onError', new Error(message));
  }

  _handleYtMessage(e) {
    if (this._mode !== 'youtube') return;
    const yt = this._yt;
    if (!yt || !yt.frame || !e || e.source !== yt.frame.contentWindow) return;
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
      this._onYtReady();
      if (ev === 'initialDelivery') this._applyYtInfo(info);
      return;
    }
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
    const seq = this._loadSeq;
    this._unlockSeq++;
    this._unlocking = false;
    if (this._unlockTimer) {
      clearTimeout(this._unlockTimer);
      this._unlockTimer = null;
    }
    this.destroyHls();
    this._destroyYt();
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
    const host = this._ensureYtHost();
    if (!host) {
      this._mode = 'audio';
      this._emit('onError', new Error('YouTube плеер недоступен'));
      return;
    }
    host.innerHTML = '';
    const yt = {
      videoId: id,
      widgetId: `yt-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
      frame: null,
      ready: false,
      state: -1,
      wantPlay: !!autoplay,
      time: 0,
      baseTime: 0,
      baseAt: Date.now(),
      duration: Number(track && track.durationMs ? track.durationMs / 1000 : 0) || 0,
      volume: this._volume,
      muted: this._muted,
      handshakeTimer: null,
      readyTimeout: null,
      autoplayTimer: null,
      tickTimer: null,
      endedFired: false,
      errorEmitted: false,
      lastPosAt: 0,
    };
    this._yt = yt;
    const frame = document.createElement('iframe');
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
    frame.src = `https://www.youtube.com/embed/${encodeURIComponent(id)}?${params.toString()}`;
    frame.id = yt.widgetId;
    frame.setAttribute('allow', 'autoplay; encrypted-media; picture-in-picture');
    frame.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
    frame.setAttribute('frameborder', '0');
    frame.setAttribute('tabindex', '-1');
    frame.setAttribute('title', 'YouTube');
    frame.style.cssText = 'width:100%;height:100%;border:0;';
    frame.addEventListener('load', () => {
      if (this._yt !== yt || seq !== this._loadSeq) return;
      this._postYt({ event: 'listening', id: yt.widgetId, channel: 'widget' });
    });
    yt.frame = frame;
    host.appendChild(frame);
    this.setMediaSession(track, liked);
    this._setPlaybackState('none');
    // The widget stays silent until it hears "listening"; repeat until ready.
    yt.handshakeTimer = setInterval(() => {
      if (this._yt !== yt || yt.ready) {
        clearInterval(yt.handshakeTimer);
        return;
      }
      this._postYt({ event: 'listening', id: yt.widgetId, channel: 'widget' });
    }, 350);
    yt.readyTimeout = setTimeout(() => {
      if (this._yt !== yt || yt.ready) return;
      this._emitYtError('YouTube не загрузился');
    }, 15000);
    this._emit('onWaiting', true);
  }

  /**
   * Call synchronously inside a user gesture so iOS unlocks playback.
   * iOS refuses a later programmatic play() on an element that never actually
   * played; calling play() on an empty source rejects without unlocking it.
   * A tiny silent WAV gives the gesture a real media load to unlock.
   */
  unlock() {
    if (this._mode === 'youtube') return;
    if (this._unlocked || this._unlocking || this.audio.src || this.hls) return;
    try {
      this._unlocking = true;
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
        if (ok) {
          this._unlocked = true;
          try {
            this.audio.pause();
          } catch {
            // ignore
          }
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
      navigator.mediaSession.metadata = new window.MediaMetadata({
        title: (track && track.title) || 'VK Music Uncensored',
        artist: (track && track.artist) || '',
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
    this._destroyYt();
    this._mode = 'audio';
    this._loadSeq++;
    const seq = this._loadSeq;
    // Cancel a silent unlock tick before the real source replaces it: its
    // delayed settle must never pause the new stream.
    this._unlockSeq++;
    this._unlocking = false;
    if (this._unlockTimer) {
      clearTimeout(this._unlockTimer);
      this._unlockTimer = null;
    }
    this.destroyHls();
    const url = String((stream && stream.url) || '');
    this._currentUrl = url;
    this._wantPlay = autoplay;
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
      const hls = new Hls({ enableWorker: true, maxBufferLength: 30, backBufferLength: 30 });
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
      this.updatePositionState();
    } catch {
      // not seekable yet
    }
  }

  setVolume(v) {
    const vol = Math.max(0, Math.min(1, Number(v)));
    if (!Number.isFinite(vol)) return;
    this._volume = vol;
    this.audio.volume = vol;
    if (this._mode === 'youtube') this._ytCommand('setVolume', [Math.round(vol * 100)]);
  }

  pause() {
    if (this._mode === 'youtube') {
      const yt = this._yt;
      if (!yt) return;
      yt.wantPlay = false;
      clearTimeout(yt.autoplayTimer);
      if (yt.ready) this._ytCommand('pauseVideo');
      if (yt.state !== 2) this._applyYtState(2);
      return;
    }
    this.audio.pause();
  }

  stop() {
    this._wantPlay = false;
    this._unlockSeq++;
    this._unlocking = false;
    if (this._unlockTimer) {
      clearTimeout(this._unlockTimer);
      this._unlockTimer = null;
    }
    this._destroyYt();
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
  }
}
