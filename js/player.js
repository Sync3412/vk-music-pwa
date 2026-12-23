// HTMLAudioElement wrapper: native HLS on iOS Safari, hls.js everywhere else.
// No mpv, no local relay: audio streams straight from SoundCloud's CDN.
export class Player {
  constructor(handlers = {}) {
    this.handlers = handlers;
    this.audio = new Audio();
    this.audio.preload = 'auto';
    this.audio.playsInline = true;
    this.audio.setAttribute('playsinline', '');
    this.hls = null;
    this.nativeHls =
      typeof this.audio.canPlayType === 'function' && !!this.audio.canPlayType('application/vnd.apple.mpegurl');
    this._wantPlay = false;
    this._currentUrl = '';
    this._lastPositionAt = 0;
    this._loadSeq = 0;

    const emit = (name, ...args) => {
      const fn = this.handlers[name];
      if (typeof fn === 'function') fn(...args);
    };

    this.audio.addEventListener('play', () => {
      this._setPlaybackState('playing');
      emit('onPlay');
    });
    this.audio.addEventListener('pause', () => {
      this._setPlaybackState('paused');
      emit('onPause');
    });
    this.audio.addEventListener('waiting', () => emit('onWaiting', true));
    this.audio.addEventListener('playing', () => {
      emit('onWaiting', false);
      // iOS only swaps the ±10s lock-screen skip buttons for previous/next
      // when those handlers are (re)registered after the element is "Now Playing".
      this.setupMediaSession();
    });
    this.audio.addEventListener('canplay', () => emit('onWaiting', false));
    this.audio.addEventListener('loadedmetadata', () => {
      emit('onDuration', this.audio.duration);
      this.updatePositionState();
    });
    this.audio.addEventListener('durationchange', () => {
      emit('onDuration', this.audio.duration);
      this.updatePositionState();
    });
    this.audio.addEventListener('timeupdate', () => {
      emit('onTime', this.audio.currentTime, this.audio.duration);
      const now = Date.now();
      if (now - this._lastPositionAt >= 900) {
        this._lastPositionAt = now;
        this.updatePositionState();
      }
    });
    this.audio.addEventListener('seeked', () => this.updatePositionState());
    this.audio.addEventListener('ended', () => emit('onEnded'));
    this.audio.addEventListener('error', () => {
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

  /** Call synchronously inside a user gesture so iOS unlocks playback. */
  unlock() {
    try {
      if (!this.audio.src && !this.hls) {
        const p = this.audio.play();
        if (p && p.catch) p.catch(() => {});
      }
    } catch {
      // Some browsers reject play() on an empty source; harmless.
    }
  }

  get paused() {
    return this.audio.paused;
  }

  get currentTime() {
    return this.audio.currentTime || 0;
  }

  get duration() {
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

  setMediaSession(track) {
    if (!('mediaSession' in navigator)) return;
    try {
      const artwork = [];
      if (track && track.cover) {
        artwork.push({ src: track.cover, sizes: '500x500', type: 'image/jpeg' });
      }
      navigator.mediaSession.metadata = new window.MediaMetadata({
        title: (track && track.title) || 'VK Music Uncensored',
        artist: (track && track.artist) || '',
        album: (track && track.album) || '',
        artwork,
      });
    } catch {
      // MediaMetadata may be missing on older WebKit.
    }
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
    const dur = Number.isFinite(this.audio.duration) ? this.audio.duration : 0;
    if (!(dur > 0)) return;
    const pos = Math.min(Math.max(0, Number(this.audio.currentTime) || 0), dur);
    try {
      navigator.mediaSession.setPositionState({
        duration: dur,
        playbackRate: this.audio.playbackRate || 1,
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
  load(stream, track, { autoplay = true } = {}) {
    this._loadSeq++;
    const seq = this._loadSeq;
    this.destroyHls();
    const url = String((stream && stream.url) || '');
    this._currentUrl = url;
    this._wantPlay = autoplay;
    this.setMediaSession(track);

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
    if (this.audio.paused) this.play();
    else this.pause();
  }

  seek(sec) {
    if (!Number.isFinite(sec)) return;
    const dur = this.duration;
    const target = Math.max(0, dur ? Math.min(sec, dur) : sec);
    try {
      this.audio.currentTime = target;
      this.updatePositionState();
    } catch {
      // not seekable yet
    }
  }

  setVolume(v) {
    this.audio.volume = Math.max(0, Math.min(1, Number(v)));
  }

  pause() {
    this.audio.pause();
  }

  stop() {
    this._wantPlay = false;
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
