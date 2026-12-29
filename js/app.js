import { Api } from './api.js?v=85';
import * as Store from './store.js?v=85';
import { pickBest, artistScore } from './score.js?v=85';
import { buildAffinity, buildWave, buildEmergencyWave, smoothWaveSequence, pickDiscoverySeeds, normalizeWaveFilters, matchesWaveFilters, isPreviewTrack, pickWaveFilterTier, moodForHour, trackMoods, MIN_WAVE_DURATION_MS, normalizeWaveSeed, waveSeedLabel, learnWaveFeedback } from './wave.js?v=85';
import { detectDevice, applyDeviceProfile, watchDeviceProfile, isTextField } from './device.js?v=85';
import * as Account from './account.js?v=85';
import { buildArtistPlaylists, artistKey } from './artists.js?v=85';
import { Player } from './player.js?v=85';
import { APP_VERSION } from './config.js?v=85';
import { createInternetSearch, resolveTrackStream, isOnlineTrack, interleaveResults, probeStream, ytKindSkipToken } from './resolver.js?v=85';
import { createWatchdog } from './watchdog.js?v=85';
import { importSpotifyLinks } from './spotify.js?v=85';
import { logEvent, getLogLines, clearLogs, buildDiagnostics, setLogAdmin, isLogAdmin, isErrorLogText, pruneNonErrorLogs, scrubSecrets } from './log.js?v=85';
import { trackBadges, badgeText, providerLabel } from './source.js?v=85';
import * as Yandex from './yandex.js?v=85';
import * as Vk from './vk.js?v=85';
import {
  batchSummary,
  buildFilename,
  extensionForMime,
  formatBytes,
  hlsOutputFormat,
  parseHlsMediaPlaylist,
  partitionDownloads,
  progressLabel,
} from './download.js?v=85';
import * as Offline from './offline.js?v=85';
import {
  normalizeRepeat,
  nextRepeatMode,
  repeatModeLabel,
  repeatModeTitle,
  enableShuffle,
  disableShuffle,
  queueRemoveAt,
  queuePlayNext,
  stepQueueIndex,
} from './queue.js?v=85';

const $ = (id) => document.getElementById(id);
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtTime = (sec) => {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
const cssUrl = (url) =>
  String(url || '').replace(/['"()\\\s]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const ICONS = {
  play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.2v13.6c0 .8.9 1.3 1.6.9l10.6-6.8c.6-.4.6-1.3 0-1.7L9.6 4.3C8.9 3.9 8 4.4 8 5.2z"/></svg>',
  pause: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5h3.2v14H7zm6.8 0H17v14h-3.2z"/></svg>',
  spinner: '<span class="spinner"></span>',
};

let state = Store.loadState();
const api = new Api(
  () => state.config.proxy,
  (event, data) => trace('api', event, data)
);
api.setDirectMode(state.config.proxyEnabled === false);
const searchInternet = createInternetSearch(api);

/* ------------------------------------------------------------------ */
/*  Account sync state (js/account.js + worker/accounts.js)            */
/* ------------------------------------------------------------------ */
const ACCOUNT_SYNC_DEBOUNCE_MS = 8000;
const ACCOUNT_SYNC_MIN_GAP_MS = 25000;
const ACCOUNT_POLL_MS = 60000;
const accountSync = {
  session: Account.loadAccountSession(),
  busy: false,
  formBusy: false,
  again: false,
  mergeNext: false,
  timer: null,
  pollTimer: null,
  lastError: '',
  lastAttemptAt: 0,
  generation: 0,
};

const persist = () => {
  Store.saveState(state);
  markAccountDirty();
};
setLogAdmin(!!(accountSync.session && accountSync.session.admin));
let deviceProfile = detectDevice();
applyDeviceProfile(deviceProfile);
api.applyProfile(deviceProfile);

/* ------------------------------------------------------------------ */
/*  Platform navigation + keyboard adaptation (Android / iOS / desktop) */
/* ------------------------------------------------------------------ */
let currentTab = 'home';
let tabHistoryReady = false;
const overlayHistory = [];
let suppressPopstate = 0;
let swRegistration = null;
let lastSwCheckAt = 0;
let swHadController = false;
let swReloading = false;
let lastVersionProbeAt = 0;
let versionProbeInFlight = false;
const SW_CHECK_MS = 60 * 1000;
let viewportFullHeight = 0;
const platformBackEnabled = () => !!(deviceProfile && deviceProfile.platform === 'android');

function pushHistoryState(nextState) {
  if (typeof history === 'undefined' || typeof history.pushState !== 'function') return false;
  try {
    history.pushState(nextState, '');
    return true;
  } catch {
    return false;
  }
}

function trackOverlayHistory(name) {
  if (!platformBackEnabled() || !name) return;
  if (overlayHistory.includes(name)) return;
  overlayHistory.push(name);
  pushHistoryState({ vkmuOverlay: name });
}

function untrackOverlayHistory(name) {
  const idx = overlayHistory.lastIndexOf(name);
  if (idx >= 0) overlayHistory.splice(idx, 1);
  if (!platformBackEnabled()) return;
  const st = typeof history !== 'undefined' ? history.state : null;
  if (st && st.vkmuOverlay === name) {
    suppressPopstate++;
    try {
      history.back();
    } catch {
      suppressPopstate = Math.max(0, suppressPopstate - 1);
    }
  }
}

function closeOverlayFromHistory(name) {
  if (name === 'np') closeNowPlaying({ fromHistory: true });
  else if (name === 'queue') closeQueueSheet({ fromHistory: true });
  else if (name === 'pl') closePlaylistSheet({ fromHistory: true });
}

function handlePlatformPopState(e) {
  if (!platformBackEnabled()) return;
  if (suppressPopstate > 0) {
    suppressPopstate--;
    return;
  }
  if (overlayHistory.length) {
    closeOverlayFromHistory(overlayHistory.pop());
    return;
  }
  const tab = e && e.state && typeof e.state.vkmuTab === 'string' ? e.state.vkmuTab : 'home';
  if (tab && tab !== currentTab) setTab(tab, { fromHistory: true });
}

function blurActiveField() {
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  if (!active || !isTextField(active)) return;
  try {
    active.blur();
  } catch {
    // ignore
  }
}

function updateViewportVars() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (!deviceProfile || !deviceProfile.isMobile) return;
  const root = document.documentElement;
  const vv = window.visualViewport;
  const visualH = vv && Number(vv.height) > 0 ? Math.round(Number(vv.height)) : 0;
  const layoutH = Math.round(Number(window.innerHeight) || 0);
  if (visualH > 0) root.style.setProperty('--vvh', `${visualH}px`);
  if (root.dataset.keyboard !== 'true' && layoutH > 0) {
    root.style.setProperty('--app-vh', `${layoutH}px`);
  }
}

function refreshDeviceProfile() {
  const next = detectDevice();
  deviceProfile = next;
  applyDeviceProfile(next);
  applyDeviceTuning(next);
}

function setKeyboardOpen(open) {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  const next = open ? 'true' : 'false';
  if (root.dataset.keyboard === next) return;
  root.dataset.keyboard = next;
  updateViewportVars();
  if (!open) {
    // With interactive-widget=resizes-content the layout viewport grows back
    // after the keyboard closes. Re-detect once it has settled so orientation
    // and tab layout are not left on the keyboard-shrunk dimensions.
    setTimeout(() => {
      if (root.dataset.keyboard === 'true') return;
      refreshDeviceProfile();
    }, 260);
  }
}

function initPlatformAdaptation() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  const root = document.documentElement;
  const isAndroid = () => !!(deviceProfile && deviceProfile.platform === 'android');
  window.addEventListener('popstate', handlePlatformPopState);
  if (!deviceProfile || !deviceProfile.isMobile) {
    updateViewportVars();
    return;
  }
  viewportFullHeight = Math.round(Number(window.innerHeight) || 0);
  let focusTimer = null;
  let blurTimer = null;
  document.addEventListener('focusin', (e) => {
    if (!isAndroid() || !isTextField(e.target)) return;
    if (blurTimer) {
      clearTimeout(blurTimer);
      blurTimer = null;
    }
    setKeyboardOpen(true);
    if (focusTimer) clearTimeout(focusTimer);
    // Android Chrome resizes the layout viewport when the keyboard slides in;
    // wait a beat before scrolling the focused field fully into view.
    focusTimer = setTimeout(() => {
      focusTimer = null;
      try {
        if (e.target && typeof e.target.scrollIntoView === 'function') {
          e.target.scrollIntoView({ block: 'center', inline: 'nearest' });
        }
      } catch {
        // ignore
      }
      updateViewportVars();
    }, 180);
  });
  document.addEventListener('focusout', () => {
    if (!isAndroid()) return;
    if (focusTimer) {
      clearTimeout(focusTimer);
      focusTimer = null;
    }
    if (blurTimer) clearTimeout(blurTimer);
    blurTimer = setTimeout(() => {
      blurTimer = null;
      if (isTextField(document.activeElement)) return;
      setKeyboardOpen(false);
    }, 260);
  });
  const onViewportChange = () => {
    updateViewportVars();
    if (!isAndroid()) return;
    const layoutH = Math.round(Number(window.innerHeight) || 0);
    const vv = window.visualViewport;
    const visualH = vv && Number(vv.height) > 0 ? Math.round(Number(vv.height)) : layoutH;
    if (!layoutH) return;
    const full = viewportFullHeight || layoutH;
    const typing = isTextField(document.activeElement);
    const kbOpen = root.dataset.keyboard === 'true';
    if (!kbOpen) {
      const shrankForKeyboard = typing && full > 0 && layoutH < full * 0.88;
      const visualShrank = visualH > 0 && layoutH - visualH > 140;
      if (shrankForKeyboard || visualShrank) {
        setKeyboardOpen(true);
      } else if (!typing) {
        viewportFullHeight = layoutH;
      }
      return;
    }
    // Android back can hide the keyboard while the field stays focused, so
    // rely on the layout/visual viewport restoring to full height too.
    const layoutRestored = full > 0 && layoutH >= full * 0.9;
    const visualRestored = full > 0 && visualH >= full * 0.9;
    if (layoutRestored && visualRestored) setKeyboardOpen(false);
    else if (!typing && visualRestored) setKeyboardOpen(false);
  };
  if (window.visualViewport && typeof window.visualViewport.addEventListener === 'function') {
    window.visualViewport.addEventListener('resize', onViewportChange, { passive: true });
    window.visualViewport.addEventListener('scroll', onViewportChange, { passive: true });
  }
  window.addEventListener('resize', onViewportChange, { passive: true });
  window.addEventListener(
    'orientationchange',
    () => {
      setTimeout(() => {
        if (root.dataset.keyboard !== 'true') viewportFullHeight = Math.round(Number(window.innerHeight) || 0);
        onViewportChange();
      }, 280);
    },
    { passive: true }
  );
  updateViewportVars();
}

/* ------------------------------------------------------------------ */
/*  Diagnostics                                                        */
/* ------------------------------------------------------------------ */
function trace(scope, message, data) {
  logEvent(scope, message, data);
  const view = document.getElementById('view-settings');
  if (view && !view.hidden) renderLogs();
}

function diagMeta() {
  return {
    app: `VK Music Uncensored PWA v${APP_VERSION}`,
    when: new Date().toISOString(),
    page: typeof location !== 'undefined' ? location.origin + location.pathname : '',
    online: typeof navigator !== 'undefined' && 'onLine' in navigator ? navigator.onLine : '',
    standalone: deviceProfile.standalone ? 'pwa' : 'browser',
    device: deviceProfile.label,
    deviceProfile: deviceProfile.diag,
    account: accountSync.session
      ? `${accountSync.session.login}${accountSync.session.dirty ? ' (не синхронизировано)' : ''}`
      : '',
    accountRev: accountSync.session ? accountSync.session.rev : 0,
    proxy: state.config.proxy || 'default',
    proxyActive: api.activeBase || 'unknown',
    proxyFleet: api.proxySummary
      ? {
          tested: api.proxySummary.tested,
          alive: api.proxySummary.alive,
          best: api.proxySummary.best,
          deepOk: api.proxySummary.deepOk,
          deepTested: api.proxySummary.deepTested,
        }
      : api.sweepBases().length,
    mode: player.mode || '',
    playing: currentTrack ? currentTrack.id : '',
    userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : '',
  };
}

function accountIsLogAdmin() {
  return !!(accountSync.session && accountSync.session.admin);
}

function appendScopedLog(id, text) {
  if (!accountIsLogAdmin()) return;
  const clean = scrubSecrets(text);
  const pre = $(id);
  if (!pre) return;
  pre.hidden = false;
  pre.textContent += (pre.textContent ? '\n' : '') + clean;
  pre.scrollTop = pre.scrollHeight;
}

function resetScopedLog(id) {
  const pre = $(id);
  if (!pre) return;
  pre.textContent = '';
  pre.hidden = !accountIsLogAdmin();
}

function syncLogAccessUI() {
  const admin = accountIsLogAdmin();
  setLogAdmin(admin);
  const quick = $('quickLogsBtn');
  if (quick) quick.hidden = !admin;
  const title = $('logsCardTitle');
  if (title) title.textContent = admin ? 'Логи' : 'Ошибки';
  const hint = $('logsHint');
  if (hint) {
    hint.textContent = admin
      ? 'Если трек не запускается — нажми «Скопировать логи» и пришли текст в чат. Токены и cookies в логи не попадают.'
      : 'Показываются только ошибки. Полные диагностические логи доступны владельцу аккаунта.';
  }
  const copy = $('copyLogsBtn');
  if (copy) copy.textContent = admin ? 'Скопировать логи' : 'Скопировать ошибки';
  const diagBtn = $('proxyDiagCopy');
  if (diagBtn) diagBtn.hidden = !admin;
  if (!admin) {
    for (const id of ['proxyFleet', 'proxyDiag', 'spLog', 'ymLog', 'vkLog']) {
      const el = $(id);
      if (el) {
        el.hidden = true;
        el.textContent = '';
      }
    }
  }
  renderLogs();
  renderProxyFleet();
}

function renderLogs() {
  const box = $('diagLog');
  if (!box) return;
  box.value = buildDiagnostics(diagMeta());
  const wrap = box.closest('.card');
  box.scrollTop = box.scrollHeight;
  if (wrap) wrap.scrollTop = wrap.scrollHeight;
}

async function copyText(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // clipboard API blocked (non-secure context / permission): fall through
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  ta.setSelectionRange(0, text.length);
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}

async function copyLogs() {
  renderLogs();
  const text = $('diagLog') ? $('diagLog').value : buildDiagnostics(diagMeta());
  const ok = await copyText(text);
  if (ok) {
    toast(accountIsLogAdmin() ? 'Логи скопированы — вставь в чат' : 'Ошибки скопированы — вставь в чат', 2400);
  } else {
    toast('Не удалось скопировать автоматически — текст открыт в Настройках, выдели и скопируй', 3600);
    setTab('settings');
    const box = $('diagLog');
    if (box) {
      box.focus();
      box.select();
      box.setSelectionRange(0, box.value.length);
    }
  }
}

function safeStreamUrl(u) {
  const raw = String(u || '');
  if (!raw) return '';
  if (raw.startsWith('data:')) return 'data:';
  try {
    const x = new URL(raw, typeof location !== 'undefined' ? location.href : 'http://local/');
    // Proxy /yt/stream URLs carry only the public video id; keep it for support.
    if (/\/yt\/stream$/.test(x.pathname)) return `${x.protocol}//${x.host}${x.pathname}?id=${x.searchParams.get('id') || ''}`;
    // Everything else: origin+path only, so signed CDN query strings never land in logs.
    return `${x.protocol}//${x.host}${x.pathname}`.slice(0, 180);
  } catch {
    return raw.split('?')[0].slice(0, 120);
  }
}

function shortErrors(list) {
  if (!Array.isArray(list) || !list.length) return undefined;
  return list.slice(0, 4).map((x) => String(x).slice(0, 240));
}

/* ------------------------------------------------------------------ */
/*  Toast                                                              */
/* ------------------------------------------------------------------ */
let toastTimer = null;
function toast(msg, ms = 2600) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

let lastNetLogged = null;
function setNet(ok) {
  const dot = $('netDot');
  dot.classList.toggle('ok', !!ok);
  dot.classList.toggle('bad', ok === false);
  const stateKey = ok === true ? 'ok' : ok === false ? 'bad' : 'idle';
  if (lastNetLogged !== stateKey) {
    lastNetLogged = stateKey;
    trace('net', stateKey === 'ok' ? 'online' : stateKey === 'bad' ? 'offline/error' : 'unknown');
  }
}

/* ------------------------------------------------------------------ */
/*  Player + queue                                                     */
/* ------------------------------------------------------------------ */
let currentTrack = null;
let playToken = 0;
let loading = false;
let streamLoaded = false;
// Resolved streams kept warm for the next few queue tracks. A backgrounded
// mobile tab gets suspended after the current audio ends, so auto-advance
// must be able to load the next track synchronously from memory instead of
// resolving YouTube/SoundCloud over the network in the background.
let prefetchAhead = Math.max(1, Number(deviceProfile.prefetchAhead) || 2);
const PREFETCH_TTL_MS = 10 * 60 * 1000;
const prefetch = new Map(); // trackId -> { stream, at }
const prefetching = new Map(); // trackId -> true while resolution is in flight
const prefetchFailures = new Map(); // trackId -> failed attempts
let prefetchRetryTimer = null;
let queue = { tracks: [], index: -1, kind: 'search' };
let waveQueue = [];
// Endless VK-style mixer: keep a deep look-ahead buffer, extend locally before
// the network in the background, and top up VK/Yandex/SoundCloud continuously.
const WAVE_BUFFER_TARGET = 24;
const WAVE_EXTEND_BATCH = 24;
const WAVE_DISCOVERY_MIN_AHEAD = 16;
const WAVE_POOL_MIN_UNSEEN = 20;
// Prewarm the first preview rows while the wave tab is idle so tapping
// "Включить волну" plays from the prefetch cache inside the tap gesture.
const WAVE_PREWARM_COUNT = 3;
const WAVE_PREWARM_SAVE_DATA_COUNT = 1;
// If the server fast-stream path has not answered within this window, start
// the local SoundCloud/YouTube resolver in parallel and take whichever
// validated stream arrives first.
const FAST_STREAM_HEDGE_MS = 650;
let wavePrewarmTimer = null;
const waveSeen = new Map(); // discovered online ids -> timestamp, TTL 24h
const WAVE_SEEN_TTL_MS = 24 * 3600 * 1000;
const WAVE_RECENT_SHOWN_MS = 12 * 3600 * 1000;
const WAVE_RECENT_SHOWN_MAX = 900;
const WAVE_EXTERNAL_TTL_MS = 2 * 60 * 1000;
const WAVE_EXTERNAL_RETRY_MS = 20 * 1000;
const waveExternal = { fetchedAt: 0, attemptedAt: 0, busy: null, offsets: { vkMix: 0, vkRec: 0 } };
const WAVE_MODES = {
  familiar: {
    novelty: 0.15,
    freshShare: 0.16,
    discoveryShare: 0.18,
    diversity: 0.25,
    label: 'Знакомое',
    hint: 'любимое и уже знакомое, новинок минимум',
  },
  balanced: {
    novelty: 0.5,
    freshShare: 0.5,
    discoveryShare: 0.5,
    diversity: 0.55,
    label: 'Баланс',
    hint: 'половина знакомого, половина нового',
  },
  fresh: {
    novelty: 0.85,
    freshShare: 0.84,
    discoveryShare: 0.82,
    diversity: 0.88,
    label: 'Новое',
    hint: 'новые треки и рекомендации, без повторов',
  },
};
const WAVE_LANGUAGE_LABELS = { any: 'любой', ru: 'русский', en: 'английский', other: 'другой язык', none: 'без слов' };
const WAVE_GENRE_LABELS = {
  pop: 'поп', rap: 'хип-хоп', rock: 'рок', electronic: 'электроника', indie: 'инди', metal: 'метал',
  folk: 'фолк', phonk: 'фонк', jazz: 'джаз', funk: 'фанк', ambient: 'эмбиент', punk: 'панк',
};
const WAVE_MOOD_LABELS = {
  energetic: 'энергичное', calm: 'спокойное', happy: 'весёлое', sad: 'грустное',
  romantic: 'романтичное', focus: 'для работы', night: 'ночное',
};
const WAVE_ERA_LABELS = {
  fresh: 'новинки', '2020s': '2020-е', '2010s': '2010-е', '2000s': '2000-е', '90s': '90-е и раньше',
};
const VK_GENRE_QUERIES = {
  1: 'pop', 2: 'rap', 3: 'indie rock', 4: 'rock', 5: 'house', 6: 'dance', 7: 'electro', 8: 'rnb',
  9: 'acoustic', 10: 'metal', 11: 'indie', 12: 'music', 14: 'jazz', 15: 'classical', 16: 'folk',
  17: 'soundtrack', 18: 'reggae', 19: 'trance', 20: 'blues', 21: 'country', 22: 'hard rock', 24: 'techno',
  27: 'drum and bass', 28: 'dubstep', 30: 'dub', 31: 'bass', 32: 'disco', 33: 'funk', 34: 'electronic',
  35: 'soul', 36: 'lounge', 37: 'chillout', 38: 'ambient', 39: 'downtempo', 40: 'psychedelic',
  41: 'psychedelic rock', 42: 'rhythm and blues', 43: 'garage rock', 44: 'britpop', 46: 'grunge',
  47: 'new wave', 48: 'ska', 49: 'punk', 50: 'industrial', 51: 'post-punk', 54: 'instrumental',
  59: 'pop rock', 60: 'symphonic rock', 64: 'thrash metal', 66: 'gothic metal', 72: 'metalcore',
  73: 'hardcore', 74: 'deathcore',
};
let searchResult = null;
let searchResults = [];
let catalogView = { playlistId: null };
let catalogTracks = [];
let currentStreamProvider = '';
let currentStreamProviderId = '';
let currentStreamEmbed = false;
let currentStreamYtKind = '';
let currentStreamScore = 0;
let currentStreamMatchTitle = '';
let downloadJob = null;
let playlistDownload = null; // active playlist batch: queue, index, totals, current job
let playlistDownloadRunning = false;
let batchPaintAt = 0;
let batchPaintTimer = null;
let offlineTracks = new Map(); // trackId -> meta (IndexedDB, loaded on init)
const offlineUrls = new Map(); // trackId -> { url, mime, size }
const offlineBypass = new Set(); // tracks whose local blob failed and should resolve online
let offlineLoaded = false;
let playbackRetry = { trackId: '', token: 0, sameAttempts: 0, errors: 0, resolveTries: 0, triedFallback: false, embedFailed: false, previewRejected: false, active: false, ytSkipped: [] };
let searchSeq = 0;
let searchDebounce = null;
let lastSearchQuery = '';
const MAX_ONLINE_RETRIES = 6;
const MAX_PLAY_ERRORS = 10;
const MAX_SAME_SOURCE_RETRIES = 3;
const MAX_RESOLVE_ROUNDS = 2;
const SEARCH_DEBOUNCE_MS = 320;
// Consecutive failed/no-stream tracks are auto-skipped up to this many in a
// row before playback stops with the error toast (prevents a loop over dead
// links). Slow buffering after a stream URL arrives is never a skip.
const AUTO_SKIP_MAX = 4;
const PREFETCH_MAX_TRIES = 5;
// Foreground timeout for resolving a stream URL. Hidden time is paused and
// reset by the visibility handler so iOS background suspension does not turn
// a resumed resolve into an instant skip.
let activeResolveWatchdog = null;
let resolveNudgeTimer = null;
let autoSkipStreak = 0;
// Lightweight session feedback used by the adaptive wave (not persisted; long
// term stats live in state.waveStats).
const sessionWave = { skipStreak: 0, recentSkips: 0, recentCompletions: 0, lastEventAt: 0 };
// Rotor session from the latest Yandex wave batch. Feedback is best-effort and
// only sent for Yandex tracks while the session is fresh (sessions expire).
const rotorWave = { session: null, sessionAt: 0 };
const ROTOR_SESSION_TTL_MS = 6 * 3600_000;

function pushRotorFeedback(type, track, playedSeconds = 0) {
  const token = state.config && state.config.yandexToken;
  const session = rotorWave.session;
  if (!token || !session || !session.sessionId) return;
  if (!rotorWave.sessionAt || Date.now() - rotorWave.sessionAt > ROTOR_SESSION_TTL_MS) return;
  if (!track || (track.source !== 'yandex' && !String(track.id || '').startsWith('ym:'))) return;
  const trackId = Yandex.rotorTrackId(track);
  if (!trackId) return;
  Yandex.sendRotorFeedback(api, token, session, {
    type,
    trackId,
    playedSeconds,
    trackLengthSeconds: (Number(track.durationMs) || 0) / 1000,
  }).catch(() => {});
}

function isMobileClient() {
  try {
    if (typeof navigator === 'undefined') return false;
    return detectDevice().isMobile;
  } catch {
    return false;
  }
}
const IS_MOBILE = isMobileClient();

const player = new Player({
  onPlay: () => {
    loading = false;
    autoSkipStreak = 0;
    syncPlayBtn();
    trace('player', 'play', {
      track: currentTrack ? currentTrack.id : '',
      mode: player.mode,
      provider: currentStreamProvider,
      embed: currentStreamEmbed,
      time: Number(player.currentTime) || 0,
      dur: Number(player.duration) || 0,
    });
  },
  onPause: () => {
    syncPlayBtn();
    trace('player', 'pause', {
      track: currentTrack ? currentTrack.id : '',
      mode: player.mode,
      provider: currentStreamProvider,
      embed: currentStreamEmbed,
    });
  },
  onWaiting: (w) => {
    loading = !!w && !!currentTrack;
    syncPlayBtn();
    trace('player', 'waiting', {
      waiting: !!w,
      track: currentTrack ? currentTrack.id : '',
      mode: player.mode,
      embed: currentStreamEmbed,
    });
  },
  onTime: (time, dur) => onTimeUpdate(time, dur),
  onDuration: (dur) => onPlayerDuration(dur),
  onEnded: () => {
    trace('player', 'ended', { track: currentTrack ? currentTrack.id : '', embed: currentStreamEmbed });
    onTrackEnded();
  },
  onError: (err) => {
    trace('player', 'error', {
      track: currentTrack ? currentTrack.id : '',
      message: err && err.message ? err.message : String(err),
      code: err && err.code,
      mode: player.mode,
      embed: currentStreamEmbed,
    });
    handlePlaybackError(err);
  },
  onNext: () => manualNext(),
  onPrev: () => manualPrev(),
  onLike: () => { if (currentTrack) toggleFavTrack(currentTrack, { silent: true }); },
});

/** Apply adaptive device/network tuning to the player, prefetch and proxy layers. */
function applyDeviceTuning(profile) {
  if (!profile) return;
  api.applyProfile(profile);
  prefetchAhead = Math.max(1, Math.min(4, Number(profile.prefetchAhead) || 2));
  trace('device', 'profile', { label: profile.label, layout: profile.layout, nav: profile.nav });
}

function cancelResolveNudge() {
  if (resolveNudgeTimer) {
    clearTimeout(resolveNudgeTimer);
    resolveNudgeTimer = null;
  }
}

// On foreground return, give a suspended resolve one short grace to finish;
// if it is still pending, restart the resolve for the same track with a fresh
// token so the old Promise can no longer load or clear anything.
function nudgePendingResolveOnVisible() {
  if (!loading || !currentTrack || streamLoaded || !activeResolveWatchdog) return;
  if (resolveNudgeTimer) return;
  const token = playToken;
  const trackId = currentTrack.id;
  resolveNudgeTimer = setTimeout(() => {
    resolveNudgeTimer = null;
    if (!loading || !currentTrack || streamLoaded || !activeResolveWatchdog) return;
    if (token !== playToken || currentTrack.id !== trackId) return;
    const index = queue.index;
    const track = queue.tracks[index];
    if (!track || track.id !== trackId) return;
    restartPendingResolve(track, index);
  }, 1200);
}

// Fresh resolve for a track that is already the queue head. Unlike playQueue
// this deliberately leaves play stats, history and the skip streak alone: the
// track is the same play attempt, only the suspended request is replaced.
function restartPendingResolve(track, index) {
  const token = ++playToken;
  queue.index = index;
  currentTrack = track;
  currentStreamProvider = '';
  currentStreamProviderId = '';
  currentStreamEmbed = false;
  currentStreamYtKind = '';
  currentStreamScore = 0;
  currentStreamMatchTitle = '';
  streamLoaded = false;
  playbackRetry = {
    trackId: track.id,
    token,
    sameAttempts: 0,
    errors: 0,
    resolveTries: 0,
    triedFallback: false,
    embedFailed: false,
    previewRejected: false,
    active: false,
    ytSkipped: [],
  };
  loading = true;
  trace('playback', 'foreground-retry', { track: track.id, index });
  player.stop();
  updatePlayerBar(track, { isLoading: true });
  renderWave();
  startStream(track, token).then((res) => {
    if (res.cancelled) return;
    if (!res.ok) handleResolveFailure(track, token, res.error);
  });
}
applyDeviceTuning(deviceProfile);

function resetSessionWave() {
  sessionWave.skipStreak = 0;
  sessionWave.recentSkips = 0;
  sessionWave.recentCompletions = 0;
}
function waveModelState() {
  if (!state.waveModel || typeof state.waveModel !== 'object') {
    state.waveModel = { v: 1, weights: {}, bias: 0, updates: 0, updatedAt: 0 };
  }
  return state.waveModel;
}

/** One online gradient step of the per-user ARGUS preference model. */
function noteWaveModelFeedback(track, event, extra = {}) {
  if (!track || !track.id) return;
  state.waveModel = learnWaveFeedback(waveModelState(), track, event, { now: Date.now(), ...extra });
  trace('wave', 'model-update', { id: track.id, event, updates: state.waveModel.updates });
}

function noteSkipSignal(id, reason = 'skip') {
  if (!id) return;
  const st = state.waveStats[id] || { plays: 0, completions: 0, skips: 0, dislikes: 0, lastPlayedAt: 0 };
  const skippedTrack = waveTracksMap()[id] || (currentTrack && currentTrack.id === id ? currentTrack : null);
  const played = currentTrack && currentTrack.id === id ? Number(player.currentTime) || 0 : 0;
  const lengthSec = (skippedTrack ? Number(skippedTrack.durationMs) || 0 : 0) / 1000;
  // Skip depth is a signal: bailing in the first quarter is a hard rejection,
  // bailing near the end is a soft one. Persist both the ratio and the weight.
  const ratio = lengthSec > 0 ? Math.max(0, Math.min(1, played / lengthSec)) : 0;
  st.skips = (Number(st.skips) || 0) + 1;
  st.skipStreak = (Number(st.skipStreak) || 0) + 1;
  st.lastSkippedAt = Date.now();
  st.lastSkipRatio = ratio;
  st.skipWeight = (Number(st.skipWeight) || 0) + (ratio > 0 && ratio < 0.25 ? 1.5 : 0.5);
  state.waveStats[id] = st;
  noteWaveModelFeedback(skippedTrack, ratio > 0 && ratio < 0.25 ? 'earlySkip' : 'skip', { ratio });
  sessionWave.skipStreak += 1;
  sessionWave.recentSkips += 1;
  sessionWave.lastEventAt = Date.now();
  if (sessionWave.skipStreak >= 3) sessionWave.recentCompletions = 0;
  pushRotorFeedback('skip', skippedTrack, played);
  if (reason) trace('wave', 'feedback-skip', { id, reason, skipStreak: sessionWave.skipStreak, ratio: Math.round(ratio * 100) / 100 });
}
function noteCompletionSignal(id) {
  if (!id) return;
  const st = state.waveStats[id] || { plays: 0, completions: 0, skips: 0, dislikes: 0, lastPlayedAt: 0 };
  st.completions = (Number(st.completions) || 0) + 1;
  st.lastCompletedAt = Date.now();
  st.skipStreak = 0;
  state.waveStats[id] = st;
  sessionWave.skipStreak = 0;
  sessionWave.recentCompletions += 1;
  sessionWave.recentSkips = 0;
  sessionWave.lastEventAt = Date.now();
  const doneTrack = waveTracksMap()[id] || (currentTrack && currentTrack.id === id ? currentTrack : null);
  const lengthSec = doneTrack ? (Number(doneTrack.durationMs) || 0) / 1000 : 0;
  noteWaveModelFeedback(doneTrack, 'completion');
  pushRotorFeedback('trackFinished', doneTrack, lengthSec);
}
function waveRecentArtists(limit = 4) {
  const lookup = waveTracksMap();
  const recent = Object.entries(state.waveStats || {})
    .filter(([id, st]) => st && st.lastPlayedAt && lookup[id])
    .sort((a, b) => Number(b[1].lastPlayedAt) - Number(a[1].lastPlayedAt))
    .slice(0, limit);
  const out = [];
  const add = (artist) => {
    const key = String(artist || '').trim().toLowerCase();
    if (key && !out.includes(key)) out.push(key);
  };
  if (currentTrack) add(currentTrack.artist);
  for (const [id] of recent) add(lookup[id].artist);
  return out;
}
function waveContext() {
  const now = new Date();
  const weekday = now.getDay();
  return {
    hour: now.getHours(),
    weekday,
    isWeekend: weekday === 0 || weekday === 6,
    skipStreak: sessionWave.skipStreak,
    recentSkips: sessionWave.recentSkips,
    recentCompletions: sessionWave.recentCompletions,
    device: deviceProfile.device || 'desktop',
    lastTrackId: currentTrack ? String(currentTrack.id) : '',
    lastArtist: currentTrack ? String(currentTrack.artist || '').trim().toLowerCase() : '',
    recentArtists: waveRecentArtists(4),
  };
}

function syncPlayBtn() {
  const html = loading ? ICONS.spinner : player.paused ? ICONS.play : ICONS.pause;
  $('pPlay').innerHTML = html;
  $('pPlay').setAttribute('aria-label', loading ? 'Загрузка' : player.paused ? 'Играть' : 'Пауза');
  const npPlay = $('npPlay');
  if (npPlay) {
    npPlay.innerHTML = html;
    npPlay.setAttribute('aria-label', loading ? 'Загрузка' : player.paused ? 'Играть' : 'Пауза');
  }
  refreshHomeIfVisible();
}

function setRangePct(el, pct) {
  if (el) el.style.setProperty('--seek-pct', `${Math.max(0, Math.min(100, pct))}%`);
}

const VOLUME_ICONS = {
  on: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/></svg>',
  off: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3 3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4 9.91 6.09 12 8.18V4z"/></svg>',
};
const initialVolume = Number(state.config.volume);
let lastNonZeroVolume = Number.isFinite(initialVolume) && initialVolume > 0 ? Math.min(1, initialVolume) : 0.7;

function clampVolume(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 1;
  return Math.max(0, Math.min(1, n));
}

/** Paint the now-playing mixer from the stored level (0..1). */
function syncVolumeUI(volume = state.config.volume) {
  const vol = clampVolume(volume);
  const pct = Math.round(vol * 100);
  const range = $('npVolume');
  if (range) {
    range.value = String(pct);
    setRangePct(range, pct);
    range.setAttribute('aria-valuetext', `${pct}%`);
  }
  const out = $('npVolumeVal');
  if (out) out.textContent = `${pct}%`;
  const mute = $('npMute');
  if (mute) {
    const muted = vol <= 0;
    mute.classList.toggle('muted', muted);
    mute.setAttribute('aria-pressed', muted ? 'true' : 'false');
    mute.setAttribute('aria-label', muted ? 'Включить звук' : 'Выключить звук');
    mute.title = muted ? 'Включить звук' : 'Выключить звук';
    mute.innerHTML = muted ? VOLUME_ICONS.off : VOLUME_ICONS.on;
  }
}

/** Apply a level to the player, state and mixer; persist only on commit. */
function applyVolume(value, { persist: shouldPersist = false } = {}) {
  const vol = clampVolume(value);
  if (vol > 0) lastNonZeroVolume = vol;
  state.config.volume = vol;
  player.setVolume(vol);
  syncVolumeUI(vol);
  if (shouldPersist) persist();
  return vol;
}

let seekDragging = false;
let npSeekDragging = false;
function onTimeUpdate(time, dur) {
  const total = Number(dur) || (currentTrack ? (currentTrack.durationMs || 0) / 1000 : 0);
  const ratio = total > 0 ? Math.min(1, Math.max(0, time / total)) : 0;
  if (!seekDragging) {
    $('pSeek').value = String(Math.round(ratio * 1000));
    setRangePct($('pSeek'), ratio * 100);
  }
  const npSeek = $('npSeek');
  if (npSeek && !npSeekDragging) {
    npSeek.value = String(Math.round(ratio * 1000));
    setRangePct(npSeek, ratio * 100);
  }
  if (!npSeekDragging) $('npTimeCur').textContent = fmtTime(time);
  $('npTimeDur').textContent = fmtTime(total);
}

// A SoundCloud SNIP preview is a 30-second clip even when an old proxy did not
// flag it. Never let one play: drop the SoundCloud mapping and switch provider.
function onPlayerDuration(dur) {
  const track = currentTrack;
  const d = Number(dur) || 0;
  if (!track || !streamLoaded || !Number.isFinite(d) || d <= 0) return;
  if (playbackRetry.previewRejected || playbackRetry.active) return;
  if (currentStreamProvider !== 'soundcloud' || currentStreamEmbed) return;
  const expectedSec = (Number(track.durationMs) || 0) / 1000;
  const shortClip = d <= 35 && !(expectedSec > 0 && expectedSec <= 35);
  const mismatch = expectedSec >= 60 && d < expectedSec * 0.5;
  if (!shortClip && !mismatch) return;
  playbackRetry.previewRejected = true;
  trace('playback', 'preview-rejected', {
    track: track.id,
    duration: d,
    expectedSec,
    provider: currentStreamProvider,
  });
  if (state.sourceMap && state.sourceMap[track.id] && state.sourceMap[track.id].provider === 'soundcloud') {
    delete state.sourceMap[track.id];
    persist();
  }
  if (playbackRetry.errors >= MAX_PLAY_ERRORS) {
    failPlayback('SoundCloud отдал только 30-секундный отрывок');
    return;
  }
  playbackRetry.errors++;
  player.stop();
  retryPlayback(track, playToken, {
    skip: ['soundcloud'],
    delayMs: 80,
    message: 'Это был 30-секундный отрывок — ищу полный трек…',
  });
}

function badgeHtml(badges) {
  return (badges || [])
    .map(
      (b) =>
        `<span class="src-pill ${esc(b.kind)}" title="Источник звука: ${esc(b.label)}">${esc(badgeText(b))}</span>`
    )
    .join('');
}

function rowSourceBadges(track) {
  const isCurrent = !!currentTrack && currentTrack.id === track.id;
  return trackBadges(track, {
    sourceMap: state.sourceMap,
    sourcePrefs: state.sourcePrefs,
    liveProvider: isCurrent ? currentStreamProvider : '',
    offline: isDownloaded(track.id),
  });
}

function nowPlayingSourceBadges(track) {
  const isCurrent = !!currentTrack && currentTrack.id === track.id;
  return trackBadges(track, {
    sourceMap: state.sourceMap,
    sourcePrefs: state.sourcePrefs,
    liveProvider: isCurrent ? currentStreamProvider : '',
    score: isCurrent ? currentStreamScore : 0,
    matchTitle: isCurrent ? currentStreamMatchTitle : '',
    nowPlaying: true,
    offline: isDownloaded(track.id),
  });
}

function refreshRowBadges() {
  if (typeof document === 'undefined' || !document.querySelectorAll) return;
  document.querySelectorAll('.row-item[data-track-id]').forEach((el) => {
    const slot = el.querySelector('.src-tags');
    if (!slot) return;
    const online = el.getAttribute('data-track-online') === '1';
    const track = {
      id: el.getAttribute('data-track-id') || '',
      source: el.getAttribute('data-track-source') || '',
      sourceKey: online ? '1' : '',
    };
    slot.innerHTML = badgeHtml(rowSourceBadges(track));
  });
}

function matchesNowPlayingBadge(item) {
  return !!item && !String(item.prefix || '').startsWith('совпадение');
}

function primarySourceBadge(track) {
  if (!track) return null;
  const list = rowSourceBadges(track).filter(matchesNowPlayingBadge);
  const first = list[0];
  return first ? { ...first, prefix: '' } : null;
}

function updatePlayerBarBadge(track, isLoading = false) {
  const slot = $('pSourceBadge');
  if (!slot) return;
  if (!track || isLoading || !currentTrack || currentTrack.id !== track.id) {
    slot.hidden = true;
    slot.textContent = '';
    slot.className = 'src-pill';
    return;
  }
  const badge = primarySourceBadge(track);
  if (!badge) {
    slot.hidden = true;
    slot.textContent = '';
    slot.className = 'src-pill';
    return;
  }
  slot.hidden = false;
  slot.className = `src-pill ${badge.kind}`;
  slot.textContent = badgeText(badge);
}

function updateNowPlayingUI() {
  updatePlaybackModeButtons();
  syncVolumeUI();
  if (!currentTrack) {
    const npBadges = $('npBadges');
    if (npBadges) npBadges.innerHTML = '';
    const barBadge = $('pSourceBadge');
    if (barBadge) {
      barBadge.hidden = true;
      barBadge.textContent = '';
      barBadge.className = 'src-pill';
    }
    if (!$('npSheet').hidden) closeNowPlaying();
    refreshQueueSheet();
    refreshHomeIfVisible();
    return;
  }
  const npCover = currentTrack.cover ? `url("${cssUrl(currentTrack.cover)}")` : '';
  $('npCover').style.backgroundImage = npCover;
  $('npCover').textContent = currentTrack.cover ? '' : '\u266A';
  const npBg = $('npBg');
  if (npBg) npBg.style.backgroundImage = npCover;
  $('npTitle').textContent = currentTrack.title || 'Без названия';
  $('npArtist').textContent = loading ? 'Загрузка…' : currentTrack.artist || '';
  $('npArtist').dataset.artist = currentTrack.artist || '';
  const npBadges = $('npBadges');
  if (npBadges) npBadges.innerHTML = loading || !streamLoaded ? '' : badgeHtml(nowPlayingSourceBadges(currentTrack));
  const fav = Store.isFavorite(state, currentTrack.id);
  const favBtn = $('npFav');
  favBtn.classList.toggle('on', fav);
  favBtn.setAttribute('aria-pressed', fav ? 'true' : 'false');
  favBtn.title = fav ? 'Убрать из избранного' : 'В избранное';
  const favLabel = $('npFavLabel');
  if (favLabel) favLabel.textContent = fav ? 'В избранном' : 'В избранное';
  else favBtn.textContent = fav ? '\u2665 В избранном' : '\u2661 В избранное';
  const dislikeBtn = $('npDislike');
  if (dislikeBtn) {
    const inWave = queue.kind === 'wave';
    dislikeBtn.hidden = !inWave;
    if (inWave) {
      const banned = Array.isArray(state.waveDisliked) && state.waveDisliked.includes(currentTrack.id);
      dislikeBtn.classList.toggle('on', banned);
      dislikeBtn.setAttribute('aria-pressed', banned ? 'true' : 'false');
      const dislikeLabel = $('npDislikeLabel');
      if (dislikeLabel) dislikeLabel.textContent = banned ? 'Вернуть в волну' : 'Не нравится';
      else dislikeBtn.textContent = banned ? '\u21ba Вернуть в волну' : '\u2298 Не нравится';
    }
  }
  const npWaveAlbum = $('npWaveAlbum');
  if (npWaveAlbum) npWaveAlbum.hidden = !String(currentTrack.album || '').trim();
  const sourceWrap = $('npSourceWrap');
  if (sourceWrap) {
    const showSource = !isOnlineTrack(currentTrack);
    sourceWrap.hidden = !showSource;
    if (showSource) $('npSource').value = Store.getSourcePref(state, currentTrack.id) || '';
  }
  renderDownloadButton();
  refreshRowBadges();
  refreshQueueSheet();
  refreshHomeIfVisible();
}

function tracksCountLabel(n) {
  const count = Math.max(0, Number(n) || 0);
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return `${count} трек`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${count} трека`;
  return `${count} треков`;
}

/* ------------------------------------------------------------------ */
/*  Playback modes: repeat / shuffle + queue sheet                     */
/* ------------------------------------------------------------------ */
function repeatMode() {
  return normalizeRepeat(state.config.repeat);
}

function shuffleEnabled() {
  return !!state.config.shuffle;
}

/** Build a playback queue; shuffle state is applied to the whole selection. */
function makeQueue(tracks, index, extra = {}) {
  const list = Array.isArray(tracks) ? tracks.slice() : [];
  const at = list.length ? Math.max(0, Math.min(list.length - 1, Number(index) || 0)) : -1;
  let q = { tracks: list, index: at, ...extra };
  if (shuffleEnabled() && list.length > 1) q = enableShuffle(q);
  return q;
}

function updatePlaybackModeButtons() {
  const shuffle = shuffleEnabled();
  const repeat = repeatMode();
  document.querySelectorAll('[data-playmode="shuffle"]').forEach((btn) => {
    btn.classList.toggle('active', shuffle);
    btn.setAttribute('aria-pressed', shuffle ? 'true' : 'false');
    btn.setAttribute('aria-label', shuffle ? 'Перемешивание включено' : 'Перемешивание выключено');
    btn.title = shuffle ? 'Перемешивание включено' : 'Перемешивание выключено';
    const label = btn.querySelector('[data-shuffle-label]');
    if (label) label.textContent = shuffle ? 'Перемешивание: вкл' : 'Перемешать';
  });
  document.querySelectorAll('[data-playmode="repeat"]').forEach((btn) => {
    btn.classList.toggle('active', repeat !== 'off');
    btn.classList.toggle('one', repeat === 'one');
    btn.setAttribute('aria-pressed', repeat !== 'off' ? 'true' : 'false');
    btn.setAttribute('aria-label', repeatModeTitle(repeat));
    btn.title = repeatModeTitle(repeat);
    const label = btn.querySelector('[data-repeat-label]');
    if (label) label.textContent = repeatModeLabel(repeat);
  });
}

function toggleShuffle() {
  const next = !shuffleEnabled();
  state.config.shuffle = next;
  persist();
  if (queue.tracks.length) {
    queue = next ? enableShuffle(queue) : disableShuffle(queue);
    if (queue.kind === 'wave') {
      waveQueue = queue.tracks;
      renderWave();
    }
    prefetchNext();
    highlightCurrent();
  }
  updatePlaybackModeButtons();
  refreshQueueSheet();
  toast(`Перемешивание: ${next ? 'вкл' : 'выкл'}`, 1500);
  trace('queue', 'shuffle', { on: next, kind: queue.kind, count: queue.tracks.length });
}

function cycleRepeat() {
  state.config.repeat = nextRepeatMode(state.config.repeat);
  persist();
  updatePlaybackModeButtons();
  refreshQueueSheet();
  toast(repeatModeLabel(state.config.repeat), 1500);
  trace('queue', 'repeat', { mode: state.config.repeat });
}

const QUEUE_KIND_LABELS = {
  wave: 'Волна',
  playlist: 'Плейлист',
  artist: 'Исполнитель',
  search: 'Поиск',
  offline: 'Скачанные',
  recent: 'Недавнее',
  home: 'Главная',
};

function queueKindTitle(kind) {
  return QUEUE_KIND_LABELS[kind] || 'Очередь';
}

let queueSheetScrollPending = false;

function queueRowHtml(track, idx) {
  // After removing the currently playing track from the queue, playback keeps
  // going until the track ends while queue.index already points one slot back.
  // Highlight by the live track id so the sheet does not mark the wrong row.
  const cur = currentTrack ? track.id === currentTrack.id : idx === queue.index;
  const played = queue.index >= 0 && idx < queue.index;
  const nextAlready = idx === queue.index + 1;
  const dur = (track.durationMs || 0) / 1000;
  const nextBtn = cur
    ? '<span class="queue-now-tag">играет</span>'
    : `<button class="queue-act" type="button" data-qact="next" data-qidx="${idx}" aria-label="Играть следующим" title="${nextAlready ? 'Уже следующий' : 'Играть следующим'}"${nextAlready ? ' disabled' : ''}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h11v2H3zm0 5h11v2H3zm0 5h7v2H3zm11-2 6 4-6 4v-8z"/></svg></button>`;
  return `<div class="queue-row${cur ? ' current' : ''}${played ? ' played' : ''}" data-qidx="${idx}" data-track-id="${esc(track.id)}">
    <span class="queue-index">${cur ? '\u266A' : idx + 1}</span>
    ${coverHtml(track.cover)}
    <div class="queue-meta">
      <div class="t-title">${esc(track.title || 'Без названия')}</div>
      <div class="t-sub"><span class="t-artist" data-act="artist" data-artist="${esc(track.artist || '')}" title="Найти исполнителя">${esc(track.artist || '')}</span>${dur > 0 ? ` · ${fmtTime(dur)}` : ''}</div>
    </div>
    ${nextBtn}
    <button class="queue-act del" type="button" data-qact="remove" data-qidx="${idx}" aria-label="Убрать из очереди" title="Убрать из очереди"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 3h6l1 2h4v2H4V5h4l1-2zM6 9h12l-1 12H7L6 9zm4 2h1.5v8H10zm3 0h1.5v8H13z"/></svg></button>
  </div>`;
}

function renderQueueSheet() {
  const sheet = $('queueSheet');
  const listEl = $('queueList');
  if (!sheet || !listEl) return;
  updatePlaybackModeButtons();
  const count = $('queueCount');
  if (count) count.textContent = queue.tracks.length ? tracksCountLabel(queue.tracks.length) : '';
  const prevScroll = listEl.scrollTop;
  if (!queue.tracks.length) {
    listEl.innerHTML =
      '<div class="empty">Очередь пуста.<br>Включи трек или волну — следующие треки появятся здесь.</div>';
    queueSheetScrollPending = false;
    return;
  }
  listEl.innerHTML = queue.tracks.map((t, i) => (t && t.id ? queueRowHtml(t, i) : '')).join('');
  if (queueSheetScrollPending) {
    queueSheetScrollPending = false;
    const cur = listEl.querySelector('.queue-row.current');
    if (cur && typeof cur.scrollIntoView === 'function') cur.scrollIntoView({ block: 'center' });
  } else {
    listEl.scrollTop = prevScroll;
  }
}

function refreshQueueSheet() {
  const sheet = $('queueSheet');
  if (sheet && !sheet.hidden) renderQueueSheet();
}

function openQueueSheet() {
  const sheet = $('queueSheet');
  if (!sheet) return;
  const wasHidden = sheet.hidden;
  const panel = sheet.querySelector('.queue-panel');
  const backdrop = $('queueBackdrop');
  sheet.hidden = false;
  if (wasHidden) trackOverlayHistory('queue');
  sheet.classList.remove('dragging');
  if (panel) panel.style.transform = '';
  if (backdrop) backdrop.style.opacity = '';
  if (wasHidden && !sheetReducedMotion() && panel) {
    panel.style.transform = 'translate3d(0, 100%, 0)';
    void panel.offsetHeight;
    panel.style.transform = '';
  }
  document.body.classList.add('queue-open');
  queueSheetScrollPending = true;
  renderQueueSheet();
  trace('queue', 'open', { kind: queue.kind, count: queue.tracks.length });
}

function closeQueueSheet(options = {}) {
  const sheet = $('queueSheet');
  if (!sheet || sheet.hidden) return;
  const fromHistory = !!(options && options.fromHistory === true);
  if (!fromHistory) untrackOverlayHistory('queue');
  const animate = !!(options && options.animate === true);
  const panel = sheet.querySelector('.queue-panel');
  const backdrop = $('queueBackdrop');
  const finish = () => {
    sheet.hidden = true;
    sheet.classList.remove('dragging');
    if (panel) panel.style.transform = '';
    if (backdrop) backdrop.style.opacity = '';
    document.body.classList.remove('queue-open');
    queueSheetScrollPending = false;
  };
  if (!animate || sheetReducedMotion() || !panel) {
    finish();
    return;
  }
  sheet.classList.remove('dragging');
  panel.style.transform = 'translate3d(0, 100%, 0)';
  if (backdrop) backdrop.style.opacity = '0';
  let done = false;
  const onEnd = () => {
    if (done) return;
    done = true;
    panel.removeEventListener('transitionend', onEnd);
    finish();
  };
  panel.addEventListener('transitionend', onEnd);
  setTimeout(onEnd, 320);
}

function removeQueueItem(idx) {
  const track = queue.tracks[idx];
  if (!track) return;
  const wasCurrent = idx === queue.index;
  queue = queueRemoveAt(queue, idx);
  if (queue.kind === 'wave') waveQueue = queue.tracks;
  prefetchDrop(track.id);
  prefetchNext();
  highlightCurrent();
  if (queue.kind === 'wave') renderWave();
  refreshQueueSheet();
  refreshHomeIfVisible();
  toast(track.title ? `Убрано из очереди: ${track.title}` : 'Убрано из очереди', 1500);
  trace('queue', 'remove', { track: track.id, wasCurrent, left: queue.tracks.length });
}

function playQueueItemNext(idx) {
  const track = queue.tracks[idx];
  if (!track) return;
  if (currentTrack && track.id === currentTrack.id) {
    toast('Этот трек уже играет', 1400);
    return;
  }
  if (idx === queue.index + 1) {
    toast('Уже следующий', 1400);
    return;
  }
  queue = queuePlayNext(queue, track);
  if (queue.kind === 'wave') waveQueue = queue.tracks;
  prefetchNext();
  if (queue.kind === 'wave') renderWave();
  refreshQueueSheet();
  const label = track.artist ? `${track.artist} — ${track.title || 'трек'}` : track.title || 'трек';
  toast(`Следующим: ${label}`, 1700);
  trace('queue', 'play-next', { track: track.id, index: queue.index + 1 });
}

/* ------------------------------------------------------------------ */
/*  Home: continue listening + quick mixes                             */
/* ------------------------------------------------------------------ */
function playRecentAt(idx) {
  const tracks = Store.historyTracks(state, 30);
  if (!tracks[idx]) return;
  queue = makeQueue(tracks, idx, { kind: 'recent' });
  playQueue(queue.index, { userGesture: true });
}

function playHomePlaylist(id) {
  if (!id) return;
  if (id === '_fav') {
    playFavoritesAt(0);
    return;
  }
  const pl = getPlaylist(id);
  if (!pl) return;
  const tracks = playlistTracks(pl);
  if (!tracks.length) {
    toast('В плейлисте нет треков', 1600);
    return;
  }
  queue = makeQueue(tracks, 0, { kind: 'playlist', playlistId: id });
  playQueue(queue.index, { userGesture: true });
  trace('home', 'play-playlist', { playlist: id, count: tracks.length });
}

/* ------------------------------------------------------------------ */
/*  Home: artist playlists (performer mixes)                           */
/* ------------------------------------------------------------------ */
function artistPlaylistData() {
  const tracks = waveTracksMap();
  for (const entry of state.history || []) {
    const t = entry && entry.track;
    if (t && t.id && !tracks[t.id]) tracks[t.id] = t;
  }
  return {
    tracks,
    favorites: waveFavoriteIds(),
    playlists: state.playlists || [],
    waveStats: state.waveStats || {},
    wavePool: state.wavePool || {},
    dislikes: state.waveDisliked || [],
  };
}

function artistGradient(name) {
  let hash = 2166136261;
  for (const ch of String(name || '')) {
    hash ^= ch.codePointAt(0);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  const h1 = hash % 360;
  const h2 = (h1 + 48) % 360;
  return `background:linear-gradient(135deg,hsl(${h1} 68% 46%),hsl(${h2} 66% 30%))`;
}

function artistCardHtml(pl) {
  const display = String(pl.artist || '').trim();
  const initial = Array.from(display)[0] || '\u266A';
  const cover = pl.cover
    ? coverHtml(pl.cover, 'artist-cover')
    : `<div class="cover artist-cover artist-cover-initial" style="${artistGradient(display)}">${esc(initial.toUpperCase())}</div>`;
  const count = tracksCountLabel(pl.tracks.length);
  return `<button type="button" class="artist-card" data-act="homeArtist" data-artist="${esc(display)}" aria-label="${esc(display)}: ${esc(count)}">
    <div class="artist-cover-wrap">
      ${cover}
      <span class="artist-play" aria-hidden="true">\u25B6</span>
    </div>
    <div class="artist-card-name">${esc(display)}</div>
    <div class="artist-card-sub">${esc(count)} · плейлист</div>
  </button>`;
}

function playArtistPlaylist(artist) {
  const name = String(artist || '').trim();
  if (!name) return;
  const key = artistKey(name);
  const pl = buildArtistPlaylists(artistPlaylistData(), { limit: 500 }).find((p) => p.key === key);
  if (!pl || !pl.tracks.length) {
    toast('У этого исполнителя пока нет треков', 1600);
    return;
  }
  queue = makeQueue(pl.tracks, 0, { kind: 'artist', artist: pl.artist });
  playQueue(0, { userGesture: true });
  trace('home', 'play-artist', { artist: pl.artist, count: pl.tracks.length });
  extendArtistPlaylist(pl.artist).catch(() => {});
}

async function extendArtistPlaylist(artist) {
  const name = String(artist || '').trim();
  if (!name) return;
  const key = artistKey(name);
  const settled = await Promise.allSettled([
    withSoftTimeout(api.scSearch(name, 25), 8000, []),
    withSoftTimeout(api.ytSearch(name, 10), 8000, []),
  ]);
  const lists = settled.map((r) => (r.status === 'fulfilled' && Array.isArray(r.value) ? r.value : []));
  if (queue.kind !== 'artist' || artistKey(queue.artist) !== key) return;
  const seenIds = new Set(queue.tracks.map((t) => t && t.id).filter(Boolean));
  const seenNames = new Set(
    queue.tracks.map((t) => `${artistKey(t && t.artist)}|${String((t && t.title) || '').toLowerCase()}`)
  );
  const needle = name.toLowerCase();
  const matchesArtist = (r) => {
    if (artistScore(name, r.artist) >= 0.55) return true;
    const artistText = String(r.artist || '').toLowerCase();
    const titleText = String(r.title || '').toLowerCase();
    if (needle.length < 3) return false;
    return artistText.includes(needle) || titleText.includes(needle);
  };
  const picked = [];
  const take = (list, maxAdd) => {
    let added = 0;
    for (const r of list) {
      if (added >= maxAdd) break;
      if (!discoveryDurationOk(r)) continue;
      if (!matchesArtist(r)) continue;
      const t = trackFromSearch(r);
      if (!t || !t.id || t.preview || isPreviewTrack(t)) continue;
      const nameKey = `${artistKey(t.artist)}|${String(t.title || '').toLowerCase()}`;
      if (seenIds.has(t.id) || seenNames.has(nameKey)) continue;
      seenIds.add(t.id);
      seenNames.add(nameKey);
      t.discoveredFrom = 'artist';
      picked.push(t);
      added++;
    }
  };
  take(lists[0], 12);
  take(lists[1], 6);
  if (!picked.length) return;
  if (queue.kind !== 'artist' || artistKey(queue.artist) !== key) return;
  queue.tracks.push(...picked);
  if (Array.isArray(queue.unshuffled)) queue.unshuffled.push(...picked);
  prefetchNext();
  refreshQueueSheet();
  trace('home', 'artist-extend', { artist: name, added: picked.length });
}

function handleHomeContinue() {
  if (currentTrack) {
    togglePlayback();
    return;
  }
  const recent = Store.historyTracks(state, 30);
  if (recent.length) playRecentAt(0);
  else toast('Пока нечего продолжать — включи волну или найди трек', 2000);
}

function renderHome() {
  const root = $('homeRoot');
  if (!root) return;
  const recent = Store.historyTracks(state, 30);
  const favs = Store.favoriteTracks(state);
  const playlists = (state.playlists || []).filter((p) => p && p.id && p.id !== '_fav');
  const now = currentTrack || recent[0] || null;
  const isCurrent = !!(currentTrack && now && currentTrack.id === now.id);
  const playing = isCurrent && !player.paused;

  let continueSection;
  if (now) {
    const action = !isCurrent ? 'Включить' : loading ? 'Загрузка…' : playing ? 'Пауза' : 'Продолжить';
    const actionIcon = isCurrent && playing ? '\u23F8' : '\u25B6';
    continueSection = `<button type="button" class="home-continue" data-act="homeContinue" aria-label="${esc(action)}: ${esc(now.title || 'трек')}">
      ${coverHtml(now.cover, 'home-continue-cover')}
      <span class="home-continue-meta">
        <span class="home-eyebrow">Продолжить слушать</span>
        <span class="home-continue-title">${esc(now.title || 'Без названия')}</span>
        <span class="home-continue-artist">${esc(now.artist || '')}</span>
      </span>
      <span class="home-continue-btn">${actionIcon} ${esc(action)}</span>
    </button>`;
  } else {
    continueSection = `<div class="home-continue is-empty">
      <span class="home-continue-meta">
        <span class="home-eyebrow">Продолжить слушать</span>
        <span class="home-continue-title">Пока тишина</span>
        <span class="home-continue-artist">Найди трек во вкладке «Поиск» или включи волну — последнее появится здесь.</span>
      </span>
    </div>`;
  }

  const queueLink = queue.tracks.length
    ? `<button type="button" class="home-queue-link" data-act="homeQueue"><span>Очередь · ${esc(queueKindTitle(queue.kind))}</span><span>${esc(tracksCountLabel(queue.tracks.length))} \u2192</span></button>`
    : '';

  const waveCount = queue.kind === 'wave' && queue.tracks.length ? queue.tracks.length : waveQueue.length;
  const mixes = `<div class="section-title">Быстрые миксы</div>
    <div class="home-mixes">
      <button type="button" class="mix-tile mix-wave" data-act="homeWave">
        <span class="mix-kicker">Персональная подборка</span>
        <span class="mix-title">Моя волна</span>
        <span class="mix-sub">${waveCount ? `Бесконечный поток · ${esc(tracksCountLabel(waveCount))}` : 'Избранное, история и новые находки'}</span>
      </button>
      <button type="button" class="mix-tile mix-fav" data-act="homeFavorites"${favs.length ? '' : ' disabled'}>
        <span class="mix-title">\u2665 Избранное</span>
        <span class="mix-sub">${favs.length ? esc(tracksCountLabel(favs.length)) : 'Пока пусто'}</span>
      </button>
      <button type="button" class="mix-tile mix-recent" data-act="homeRecent"${recent.length ? '' : ' disabled'}>
        <span class="mix-title">Недавнее</span>
        <span class="mix-sub">${recent.length ? esc(tracksCountLabel(recent.length)) : 'Ещё ничего не играло'}</span>
      </button>
    </div>`;

  const artistPlaylists = buildArtistPlaylists(artistPlaylistData(), { limit: 12 });
  const artistSection = artistPlaylists.length
    ? `<div class="section-head">
        <div>
          <div class="section-title">Плейлисты исполнителей</div>
          <div class="section-sub">Тап — слушать подборку автора</div>
        </div>
      </div>
      <div class="home-artists">${artistPlaylists.map(artistCardHtml).join('')}</div>`
    : '';

  const recentList = recent.length
    ? `<div class="section-head">
        <div>
          <div class="section-title">Недавнее</div>
          <div class="section-sub">Тап — слушать заново</div>
        </div>
      </div>
      <div class="list" id="homeRecentList">${recent
        .slice(0, 6)
        .map((t, i) => rowHtml(t, i))
        .join('')}</div>`
    : '';

  const playlistSection = playlists.length
    ? `<div class="section-head">
        <div>
          <div class="section-title">Плейлисты</div>
          <div class="section-sub">Тап — играть</div>
        </div>
        ${playlists.length > 6 ? '<button class="btn ghost" type="button" data-act="homeAllPlaylists">Все</button>' : ''}
      </div>
      <div class="playlist-grid">
        ${playlists
          .slice(0, 6)
          .map((p) => {
            const tracks = playlistTracks(p);
            const cover = p.cover || tracks[0]?.cover || '';
            const src = p.source === 'yandex' ? ' · Яндекс' : p.source === 'vk' ? ' · VK' : '';
            return `<button type="button" class="playlist-card" data-act="homePlaylist" data-playlist="${esc(p.id)}">
              <div class="playlist-cover-wrap">
                ${coverHtml(cover, 'playlist-cover')}
                <span class="playlist-play" aria-hidden="true">\u25B6</span>
              </div>
              <div class="t-title">${esc(p.title)}</div>
              <div class="t-sub">${esc(tracksCountLabel(tracks.length))}${src}</div>
            </button>`;
          })
          .join('')}
      </div>`
    : `<div class="section-title">Плейлисты</div>
      <div class="empty">Импортированные плейлисты появятся здесь.<br>Подключи VK или Яндекс в «Настройках».</div>`;

  root.innerHTML = `<div class="home-continue-wrap">${continueSection}${queueLink}</div>${mixes}${artistSection}${recentList}${playlistSection}`;
}

function refreshHomeIfVisible() {
  const view = $('view-home');
  if (view && !view.hidden) renderHome();
}

function isDownloaded(id) {
  return !!id && offlineTracks.has(String(id));
}

function offlineTrackList() {
  return Offline.sortDownloadMetas([...offlineTracks.values()])
    .map((m) => m.track)
    .filter((t) => t && t.id);
}

function invalidateOfflineUrl(id) {
  const key = String(id || '');
  const entry = offlineUrls.get(key);
  if (entry) {
    try {
      URL.revokeObjectURL(entry.url);
    } catch {
      // ignore
    }
    offlineUrls.delete(key);
  }
}

async function getOfflineStream(track) {
  const key = String((track && track.id) || '');
  if (!key) return null;
  const meta = offlineTracks.get(key);
  if (!meta) return null;
  let entry = offlineUrls.get(key);
  if (!entry) {
    let blob = null;
    try {
      blob = await Offline.getDownloadBlob(key);
    } catch (e) {
      trace('offline', 'blob-error', { id: key, error: e && e.message ? e.message : String(e) });
    }
    if (!blob) {
      offlineTracks.delete(key);
      trace('offline', 'missing-blob', { id: key });
      return null;
    }
    const url = URL.createObjectURL(blob);
    entry = { url, mime: meta.mime || blob.type || '', size: blob.size || meta.size || 0 };
    offlineUrls.set(key, entry);
  }
  return {
    url: entry.url,
    provider: 'offline',
    providerId: key,
    score: 1,
    matchTitle: '',
    embed: false,
    protocol: 'local',
    offline: true,
    filename: meta.filename || '',
    mime: entry.mime,
    size: entry.size,
  };
}

async function loadOfflineLibrary() {
  try {
    if (Offline.offlineSupported()) {
      const list = await Offline.listDownloads();
      offlineTracks = new Map(list.map((m) => [String(m.id), m]));
      trace('offline', 'loaded', { count: offlineTracks.size });
    }
  } catch (e) {
    trace('offline', 'load-failed', { error: e && e.message ? e.message : String(e) });
  }
  offlineLoaded = true;
  renderDownloads();
  refreshRowBadges();
  if (currentTrack) updateNowPlayingUI();
}

function renderDownloads() {
  const root = $('downloadsRoot');
  if (!root) return;
  const metas = Offline.sortDownloadMetas([...offlineTracks.values()]);
  const tracks = metas.map((m) => m.track).filter((t) => t && t.id);
  if (!tracks.length) {
    root.innerHTML =
      `<div id="downloadsBatch">${batchHtml()}</div>` +
      '<div class="section-title">Скачанные</div>' +
      `<div class="empty">${offlineLoaded ? 'Пока пусто.' : 'Загрузка…'}<br>Открой трек, нажми «⬇ Скачать» — он сохранится в приложение и будет играть здесь без интернета.</div>`;
    return;
  }
  const total = Offline.downloadsTotalSize(metas);
  const rows = tracks
    .map((t, i) => rowHtml(t, i, { deletable: true, exportable: true }))
    .join('');
  root.innerHTML = `
    <div id="downloadsBatch">${batchHtml()}</div>
    <div class="section-head">
      <div>
        <div class="section-title">Скачанные</div>
        <div class="section-sub">${tracks.length} ${tracks.length === 1 ? 'трек' : tracks.length < 5 ? 'трека' : 'треков'} · ${formatBytes(total)} · играют офлайн</div>
      </div>
      <button class="btn primary" data-act="downloadsPlayAll">\u25B6 Играть всё</button>
    </div>
    <div class="list" id="downloadsList">${rows}</div>`;
  highlightCurrent();
}

function playDownloadsAt(idx) {
  const tracks = offlineTrackList();
  if (!tracks[idx]) return;
  queue = makeQueue(tracks, idx, { kind: 'offline', playlistId: '_offline' });
  playQueue(queue.index, { userGesture: true });
}

async function removeDownloadedTrack(track) {
  if (!track || !track.id) return;
  const id = String(track.id);
  const label = track.artist ? `${track.artist} — ${track.title || 'Без названия'}` : track.title || 'Без названия';
  if (!window.confirm(`Удалить скачанный трек «${label}» с устройства?`)) return;
  try {
    await Offline.deleteDownload(id);
  } catch (e) {
    toast(`Не удалось удалить: ${e && e.message ? e.message : e}`, 3000);
    return;
  }
  offlineTracks.delete(id);
  offlineBypass.delete(id);
  prefetchDrop(id);
  const wasCurrent = !!currentTrack && currentTrack.id === id;
  if (wasCurrent) {
    playToken++;
    loading = false;
    streamLoaded = false;
    currentStreamProvider = '';
    currentStreamProviderId = '';
    currentStreamEmbed = false;
    currentStreamYtKind = '';
    currentStreamScore = 0;
    currentStreamMatchTitle = '';
    currentTrack = null;
    player.stop();
    player.setMediaSession(null, false);
    $('pTitle').textContent = 'Ничего не играет';
    $('pArtist').textContent = 'Выбери трек';
    $('pArtist').dataset.artist = '';
    syncPlayBtn();
    if (queue.kind === 'offline') queue = { tracks: [], index: -1, kind: 'search' };
  }
  invalidateOfflineUrl(id);
  if (queue.kind === 'offline' && !wasCurrent) {
    const qi = queue.tracks.findIndex((t) => t && String(t.id) === id);
    if (qi >= 0) {
      queue.tracks.splice(qi, 1);
      if (Array.isArray(queue.unshuffled)) {
        queue.unshuffled = queue.unshuffled.filter((t) => !t || String(t.id) !== id);
      }
      if (qi < queue.index) queue.index--;
      if (queue.index >= queue.tracks.length) queue.index = queue.tracks.length - 1;
      if (!queue.tracks.length) queue = { tracks: [], index: -1, kind: 'search' };
    }
  }
  renderDownloads();
  refreshRowBadges();
  highlightCurrent();
  refreshQueueSheet();
  if (currentTrack) updateNowPlayingUI();
  toast('Удалено с устройства', 1800);
  trace('offline', 'deleted', { track: id });
}

async function exportDownloadedTrack(track) {
  if (!track || !track.id) return;
  const id = String(track.id);
  const meta = offlineTracks.get(id) || {};
  try {
    const blob = await Offline.getDownloadBlob(id);
    if (!blob) throw new Error('файл не найден в хранилище');
    const mime = meta.mime || blob.type || '';
    const filename = meta.filename || buildFilename(track, extensionForMime(mime, meta.provider));
    const saved = await saveBlobFile(blob, filename, `${track.artist || ''} — ${track.title || 'трек'}`);
    if (saved === 'cancelled') toast('Сохранение отменено', 1400);
    else toast(`Файл сохранён: ${filename}`, 2400);
  } catch (e) {
    toast(`Не удалось сохранить файл: ${e && e.message ? e.message : e}`, 3200);
  }
}

function setDownloadLabel(text) {
  const label = $('npDownloadLabel');
  if (label) label.textContent = text;
  else {
    const btn = $('npDownload');
    if (btn) btn.textContent = text;
  }
}

function renderDownloadButton() {
  const btn = $('npDownload');
  if (!btn) return;
  const job =
    (downloadJob && currentTrack && downloadJob.trackId === currentTrack.id ? downloadJob : null) ||
    (playlistDownload &&
    playlistDownload.job &&
    currentTrack &&
    String(playlistDownload.job.trackId) === String(currentTrack.id)
      ? playlistDownload.job
      : null);
  if (!job) {
    if (currentTrack && isDownloaded(currentTrack.id)) {
      setDownloadLabel('Скачано');
      btn.classList.add('on');
      btn.setAttribute('aria-busy', 'false');
      btn.title = 'Трек сохранён в приложении — вкладка «Скачанные»';
      return;
    }
    setDownloadLabel('Скачать');
    btn.classList.remove('on');
    btn.setAttribute('aria-busy', 'false');
    btn.title = 'Сохранить трек в приложение (MP3/M4A)';
    return;
  }
  btn.classList.add('on');
  btn.setAttribute('aria-busy', 'true');
  btn.title = 'Нажми, чтобы отменить';
  if (job.phase === 'resolve') setDownloadLabel('Поиск потока…');
  else if (job.phase === 'fetch' && job.segTotal > 0) {
    setDownloadLabel(`${job.segDone}/${job.segTotal} · ${formatBytes(job.loaded)}`);
  } else if (job.phase === 'fetch') setDownloadLabel(progressLabel(job.loaded, job.total));
  else setDownloadLabel('Сохранение…');
}

function cancelDownloadJob(job, { silent = false } = {}) {
  if (!job) return;
  job.cancelled = true;
  try {
    if (job.controller) job.controller.abort();
  } catch {
    // ignore
  }
  if (!silent) toast('Скачивание отменено', 1400);
}

/**
 * Picks a download source: SoundCloud prefers the progressive transcode, but
 * when the track is HLS-only (fMP4 / MP3 segments) the playlist URL is returned
 * with hls:true and the client assembles segments into one file. Newer Workers
 * answer 404 to the progressive request for such tracks, older ones ignore the
 * flag and return HLS — both paths fall back to the normal stream request.
 * YouTube uses the Worker's /yt/stream audio proxy.
 */
async function resolveDownloadTarget(track) {
  let provider = '';
  let providerId = '';
  if (isOnlineTrack(track)) {
    provider = track.source === 'youtube' ? 'youtube' : 'soundcloud';
    providerId = String(track.sourceKey || track.providerId || '');
  } else if (currentTrack === track && currentStreamProvider && currentStreamProviderId) {
    provider = currentStreamProvider;
    providerId = currentStreamProviderId;
  } else {
    const stream = await getStream(track);
    provider = stream.provider || '';
    providerId = String(stream.providerId || '');
  }
  if (provider === 'soundcloud' && /^\d+$/.test(providerId)) {
    let info = null;
    try {
      info = await api.scStream(providerId, { progressive: true });
    } catch {
      info = null;
    }
    if (!info || !info.url) {
      info = await api.scStream(providerId);
    }
    if (!info || !info.url) throw new Error('SoundCloud не вернул URL файла');
    if (info.protocol === 'hls') {
      return { url: info.url, hls: true, provider: 'soundcloud', providerId };
    }
    return { url: info.url, provider: 'soundcloud', providerId };
  }
  if (provider === 'youtube' && /^[A-Za-z0-9_-]{11}$/.test(providerId)) {
    return { url: api.ytStream(providerId).url, provider: 'youtube', providerId };
  }
  throw new Error('источник трека не определён');
}

async function fetchHlsEntry(entry, signal) {
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const headers = {};
    if (entry.range) headers.range = `bytes=${entry.range.start}-${entry.range.end}`;
    let res = null;
    try {
      res = await fetch(entry.url, { cache: 'no-store', headers, signal });
    } catch (e) {
      if (e && e.name === 'AbortError') throw e;
      lastError = e;
      if (attempt === 1) throw lastError;
      continue;
    }
    if (res.ok || res.status === 206) {
      const buf = await res.arrayBuffer();
      if (!buf.byteLength) throw new Error('пустой HLS-сегмент SoundCloud');
      return new Uint8Array(buf);
    }
    let detail = '';
    try {
      detail = (await res.text()).trim().slice(0, 160);
    } catch {
      detail = '';
    }
    lastError = new Error(detail || `HTTP ${res.status}`);
    const retryable = res.status === 429 || res.status >= 500;
    if (!retryable || attempt === 1) throw lastError;
  }
  throw lastError || new Error('HLS-сегмент SoundCloud не получен');
}

/**
 * Downloads an HLS-only SoundCloud track by fetching the Worker-rewritten
 * media playlist and every segment, then concatenating in order. fMP4 needs
 * the EXT-X-MAP init segment prefixed before media fragments; MP3 segments
 * concatenate as-is. Segments are fetched three at a time and progress is
 * reported through job.segDone / job.segTotal / job.loaded.
 */
async function downloadHlsAudio(playlistUrl, job, notify) {
  const signal = job.controller ? job.controller.signal : undefined;
  const res = await fetch(playlistUrl, { cache: 'no-store', signal });
  if (!res.ok) {
    let detail = '';
    try {
      detail = (await res.text()).trim().slice(0, 160);
    } catch {
      detail = '';
    }
    throw new Error(detail || `HTTP ${res.status}`);
  }
  const contentType = res.headers.get('content-type') || '';
  const plan = parseHlsMediaPlaylist(await res.text(), playlistUrl);
  if (plan.master || !plan.segments.length) throw new Error('SoundCloud вернул HLS-плейлист без сегментов');
  if (plan.encrypted) throw new Error('HLS-поток SoundCloud зашифрован');
  job.total = 0;
  job.segTotal = plan.segments.length;
  job.segDone = 0;
  notify();
  const initParts = [];
  for (const entry of plan.init) {
    if (job.cancelled) throw makeAbortError();
    const bytes = await fetchHlsEntry(entry, signal);
    initParts.push(bytes);
    job.loaded += bytes.byteLength;
    notify();
  }
  const parts = new Array(plan.segments.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      if (job.cancelled) throw makeAbortError();
      const i = next++;
      if (i >= plan.segments.length) return;
      const bytes = await fetchHlsEntry(plan.segments[i], signal);
      parts[i] = bytes;
      job.segDone++;
      job.loaded += bytes.byteLength;
      notify();
    }
  };
  const parallel = Math.min(3, plan.segments.length);
  await Promise.all(Array.from({ length: parallel }, () => worker()));
  if (job.cancelled) throw makeAbortError();
  const format = hlsOutputFormat({
    hasMap: plan.init.length > 0,
    init: initParts[0] || null,
    firstSegment: parts[0] || null,
    contentType,
  });
  const blob = new Blob([...initParts, ...parts], { type: format.mime });
  return { blob, mime: format.mime, ext: format.ext };
}

async function saveBlobFile(blob, filename, title) {
  const type = blob.type || 'application/octet-stream';
  const iOS =
    player.isIOS || /iP(hone|ad|od)/i.test((typeof navigator !== 'undefined' && navigator.userAgent) || '');
  // iOS WebKit cannot download blobs; Android in-app WebViews (VK, Telegram,
  // Instagram) silently drop anchor downloads too. Use the share sheet there
  // and keep the plain anchor download for system Chrome.
  const androidInApp = !!(deviceProfile && deviceProfile.platform === 'android' && (deviceProfile.inApp || deviceProfile.webview));
  if ((iOS || androidInApp) && typeof File !== 'undefined' && navigator.canShare && navigator.share) {
    try {
      const file = new File([blob], filename, { type });
      if (navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title });
        return 'shared';
      }
    } catch (e) {
      if (e && e.name === 'AbortError') return 'cancelled';
      // NotAllowedError or similar: fall through to the anchor download.
    }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // ignore
    }
  }, 60000);
  return 'downloaded';
}

function makeAbortError() {
  const err = new Error('cancelled');
  err.name = 'AbortError';
  return err;
}

/**
 * Resolves, fetches, and stores one track. Shared by the single-track button
 * and the playlist batch. Never toasts; callers own user messaging.
 * `fallbackToFile` keeps the "save to Files" fallback for a single download,
 * while playlist batches fail the item and continue with the rest.
 */
async function runTrackDownload(track, job, { fallbackToFile = false, onProgress = null } = {}) {
  const notify = () => {
    if (typeof onProgress === 'function') onProgress(job);
    else renderDownloadButton();
  };
  try {
    const target = await resolveDownloadTarget(track);
    if (job.cancelled) throw makeAbortError();
    job.phase = 'fetch';
    notify();
    let blob;
    let ext;
    if (target.hls) {
      const hls = await downloadHlsAudio(target.url, job, notify);
      blob = hls.blob;
      ext = hls.ext;
    } else {
      const res = await fetch(target.url, {
        cache: 'no-store',
        signal: job.controller ? job.controller.signal : undefined,
      });
      if (!res.ok) {
        let detail = '';
        try {
          detail = (await res.text()).trim().slice(0, 160);
        } catch {
          detail = '';
        }
        throw new Error(detail || `HTTP ${res.status}`);
      }
      const mime = res.headers.get('content-type') || '';
      job.total = Number(res.headers.get('content-length')) || 0;
      const chunks = [];
      if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (job.cancelled) {
            try {
              await reader.cancel();
            } catch {
              // ignore
            }
            throw makeAbortError();
          }
          if (value) {
            chunks.push(value);
            job.loaded += value.byteLength || 0;
            notify();
          }
        }
      } else {
        const buf = await res.arrayBuffer();
        chunks.push(new Uint8Array(buf));
        job.loaded = buf.byteLength;
        notify();
      }
      if (job.cancelled) throw makeAbortError();
      blob = new Blob(chunks, { type: mime.split(';')[0].trim() || 'application/octet-stream' });
      ext = extensionForMime(mime, target.provider);
    }
    if (job.cancelled) throw makeAbortError();
    const filename = buildFilename(track, ext);
    job.phase = 'save';
    notify();
    const meta = Offline.buildOfflineMeta(track, {
      filename,
      mime: blob.type,
      size: blob.size,
      provider: target.provider,
      downloadedAt: Date.now(),
    });
    try {
      if (!Offline.offlineSupported()) throw new Error('IndexedDB недоступен');
      await Offline.putDownload(meta, blob);
      offlineTracks.set(meta.id, meta);
      offlineBypass.delete(meta.id);
      invalidateOfflineUrl(meta.id);
      prefetchDrop(meta.id);
      return { filename, size: blob.size, mime: blob.type, provider: target.provider, stored: true };
    } catch (storeError) {
      if (!fallbackToFile) throw storeError;
      const reason =
        storeError && storeError.name === 'QuotaExceededError'
          ? 'мало места в хранилище'
          : (storeError && storeError.message) || String(storeError);
      trace('download', 'store-failed', { track: track.id, error: reason });
      const saved = await saveBlobFile(blob, filename, `${track.artist || ''} — ${track.title || 'трек'}`);
      if (saved === 'cancelled') throw makeAbortError();
      return {
        filename,
        size: blob.size,
        mime: blob.type,
        provider: target.provider,
        stored: false,
        fallbackReason: reason,
      };
    }
  } catch (e) {
    if (job.cancelled && !(e && e.name === 'AbortError')) throw makeAbortError();
    throw e;
  }
}

async function downloadCurrentTrack() {
  if (!currentTrack) {
    toast('Сначала выбери трек');
    return;
  }
  const track = currentTrack;
  if (!downloadJob && isDownloaded(track.id)) {
    toast('Трек уже скачан — он во вкладке «Скачанные»', 2200);
    return;
  }
  const batchJob =
    playlistDownload && playlistDownload.job && String(playlistDownload.job.trackId) === String(track.id)
      ? playlistDownload.job
      : null;
  if (!downloadJob && batchJob) {
    toast('Трек скачивается вместе с плейлистом', 1800);
    return;
  }
  if (downloadJob) {
    if (downloadJob.trackId === track.id) {
      const job = downloadJob;
      downloadJob = null;
      cancelDownloadJob(job);
      renderDownloadButton();
      return;
    }
    // Only one single-track download at a time: cancel the stale job before starting another.
    const previous = downloadJob;
    downloadJob = null;
    cancelDownloadJob(previous, { silent: true });
  }
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const job = {
    trackId: track.id,
    controller,
    phase: 'resolve',
    loaded: 0,
    total: 0,
    segTotal: 0,
    segDone: 0,
    cancelled: false,
  };
  downloadJob = job;
  renderDownloadButton();
  trace('download', 'start', { track: track.id, title: track.title || '', artist: track.artist || '' });
  try {
    const result = await runTrackDownload(track, job, {
      fallbackToFile: true,
      onProgress: () => renderDownloadButton(),
    });
    if (result.stored) {
      toast(`Скачано: ${result.filename} (${formatBytes(result.size)})`, 3400);
      trace('download', 'done', {
        track: track.id,
        provider: result.provider,
        filename: result.filename,
        bytes: result.size,
        mime: result.mime,
        stored: 'indexeddb',
      });
    } else {
      toast(`В приложение не сохранилось (${result.fallbackReason}) — сохранено в Файлы: ${result.filename}`, 3800);
      trace('download', 'done', {
        track: track.id,
        stored: 'file',
        filename: result.filename,
        bytes: result.size,
      });
    }
    if (result.stored) {
      renderDownloads();
      refreshRowBadges();
      if (currentTrack) updateNowPlayingUI();
    }
  } catch (e) {
    if (job.cancelled || (e && e.name === 'AbortError')) {
      toast('Скачивание отменено', 1400);
      trace('download', 'cancel', { track: track.id });
    } else {
      const msg = e && e.message ? e.message : String(e);
      toast(`Не удалось скачать: ${msg}`, 3400);
      trace('download', 'fail', { track: track.id, error: msg.slice(0, 240) });
    }
  } finally {
    if (downloadJob === job) {
      downloadJob = null;
      renderDownloadButton();
    }
  }
}

function downloadAllButtonText() {
  const b = playlistDownload;
  if (!b) return '\u2B07 Скачать';
  return `\u23F3 ${Math.min(b.index, b.total)}/${b.total} · Отмена`;
}

function batchHtml() {
  const b = playlistDownload;
  if (!b) return '';
  const cur =
    b.currentTotal > 0
      ? Math.min(1, b.currentLoaded / b.currentTotal)
      : b.currentSegments > 0
        ? Math.min(1, b.currentDone / b.currentSegments)
        : 0;
  const pct = b.total > 0 ? Math.min(100, Math.floor(((b.index + cur) / b.total) * 100)) : 0;
  const oneBased = Math.min(b.index + 1, b.total);
  const phase = b.job ? b.job.phase : '';
  const state =
    phase === 'resolve'
      ? 'поиск потока…'
      : phase === 'save'
        ? 'сохранение…'
        : b.currentTotal > 0
          ? progressLabel(b.currentLoaded, b.currentTotal)
          : b.currentSegments > 0
            ? `${b.currentDone}/${b.currentSegments} · ${formatBytes(b.currentLoaded)}`
            : '';
  return `<div class="dl-batch card">
    <div class="dl-batch-head">
      <div class="dl-batch-info">
        <div class="dl-batch-title">Скачивание плейлиста «${esc(b.label)}»</div>
        <div class="dl-batch-sub">${oneBased} из ${b.total}${b.currentTitle ? ` · ${esc(b.currentTitle)}` : ''}${state ? ` · ${state}` : ''}${b.failed ? ` · ошибок: ${b.failed}` : ''}</div>
      </div>
      <button class="btn ghost" data-act="cancelBatch" type="button">Отменить</button>
    </div>
    <div class="dl-batch-bar"><span style="width:${pct}%"></span></div>
  </div>`;
}

function updatePlaylistDownloadButtons() {
  if (typeof document === 'undefined' || !document.querySelectorAll) return;
  document.querySelectorAll('[data-act="downloadPlaylist"], [data-act="favDownloadAll"]').forEach((btn) => {
    btn.textContent = downloadAllButtonText();
    btn.classList.toggle('on', !!playlistDownload);
    btn.title = playlistDownload
      ? 'Нажми, чтобы отменить скачивание плейлиста'
      : 'Скачать все треки плейлиста в приложение';
  });
}

function renderBatchStatus(force = false) {
  const now = Date.now();
  if (!force && now - batchPaintAt < 120) {
    if (!batchPaintTimer) {
      batchPaintTimer = setTimeout(() => {
        batchPaintTimer = null;
        renderBatchStatus(true);
      }, 130);
    }
    return;
  }
  batchPaintAt = now;
  const slot = $('downloadsBatch');
  if (slot) slot.innerHTML = batchHtml();
  updatePlaylistDownloadButtons();
  renderDownloadButton();
}

function cancelPlaylistDownload() {
  const b = playlistDownload;
  if (!b) return;
  b.cancelled = true;
  if (b.job) {
    b.job.cancelled = true;
    try {
      if (b.job.controller) b.job.controller.abort();
    } catch {
      // ignore
    }
  }
  toast('Отмена скачивания плейлиста…', 1600);
}

function enqueuePlaylistDownload(tracks, label) {
  if (playlistDownload) {
    cancelPlaylistDownload();
    return;
  }
  const { queue, skipped } = partitionDownloads(tracks, offlineTracks);
  if (!queue.length) {
    toast(skipped ? `Все треки плейлиста уже скачаны (${skipped})` : 'В плейлисте нет треков', 2400);
    return;
  }
  const batch = {
    label: String(label || 'плейлист'),
    queue,
    index: 0,
    total: queue.length,
    ok: 0,
    failed: 0,
    skipped,
    failedTitles: [],
    cancelled: false,
    finished: false,
    currentTitle: queue[0].title || '',
    currentLoaded: 0,
    currentTotal: 0,
    currentSegments: 0,
    currentDone: 0,
    job: null,
  };
  playlistDownload = batch;
  trace('download', 'batch-start', { label: batch.label, total: batch.total, skipped });
  toast(
    `Скачивание плейлиста «${batch.label}»: ${batch.total} ${batch.total === 1 ? 'трек' : batch.total < 5 ? 'трека' : 'треков'}`,
    2600
  );
  renderBatchStatus(true);
  runPlaylistDownload(batch).catch(() => {});
}

async function runPlaylistDownload(batch) {
  if (playlistDownloadRunning) return;
  playlistDownloadRunning = true;
  try {
    while (playlistDownload === batch && !batch.cancelled && batch.index < batch.queue.length) {
      const track = batch.queue[batch.index];
      batch.currentTitle = track.title || '';
      batch.currentLoaded = 0;
      batch.currentTotal = 0;
      batch.currentSegments = 0;
      batch.currentDone = 0;
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const job = {
        trackId: track.id,
        controller,
        phase: 'resolve',
        loaded: 0,
        total: 0,
        segTotal: 0,
        segDone: 0,
        cancelled: false,
      };
      batch.job = job;
      renderBatchStatus(true);
      let stop = false;
      try {
        const result = await runTrackDownload(track, job, {
          fallbackToFile: false,
          onProgress: (j) => {
            batch.currentLoaded = j.loaded;
            batch.currentTotal = j.total;
            batch.currentSegments = j.segTotal || 0;
            batch.currentDone = j.segDone || 0;
            renderBatchStatus();
          },
        });
        batch.ok++;
        trace('download', 'batch-item', {
          track: track.id,
          provider: result.provider,
          filename: result.filename,
          bytes: result.size,
        });
      } catch (e) {
        if (batch.cancelled || job.cancelled || (e && e.name === 'AbortError')) {
          stop = true;
        } else {
          batch.failed++;
          batch.failedTitles.push(`${track.artist ? `${track.artist} — ` : ''}${track.title || 'Без названия'}`);
          trace('download', 'batch-item-failed', { track: track.id, error: e && e.message ? e.message : String(e) });
        }
      }
      batch.job = null;
      if (stop) break;
      batch.index++;
      renderDownloads();
      refreshRowBadges();
      if (currentTrack) updateNowPlayingUI();
      renderBatchStatus(true);
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
  } finally {
    playlistDownloadRunning = false;
    batch.finished = true;
    batch.job = null;
    if (playlistDownload === batch) playlistDownload = null;
    const summary = batchSummary({
      ok: batch.ok,
      failed: batch.failed,
      skipped: batch.skipped,
      cancelled: batch.cancelled,
      total: batch.total,
    });
    toast(`Плейлист «${batch.label}»: ${summary}`, 4200);
    trace('download', 'batch-done', {
      label: batch.label,
      total: batch.total,
      ok: batch.ok,
      failed: batch.failed,
      skipped: batch.skipped,
      cancelled: batch.cancelled,
      failedTitles: batch.failedTitles.slice(0, 20),
    });
    renderDownloads();
    refreshRowBadges();
    if (currentTrack) updateNowPlayingUI();
    renderBatchStatus(true);
  }
}

function togglePlaylistDownload(playlistId) {
  if (playlistDownload) {
    cancelPlaylistDownload();
    return;
  }
  const pl = getPlaylist(playlistId);
  if (!pl) return;
  const label = String(pl.title || 'плейлист')
    .replace(/^[\u2665\u2B07]\s*/, '')
    .trim() || 'плейлист';
  enqueuePlaylistDownload(playlistTracks(pl), label);
}

function toggleFavoritesDownload() {
  if (playlistDownload) {
    cancelPlaylistDownload();
    return;
  }
  enqueuePlaylistDownload(Store.favoriteTracks(state), 'Избранное');
}

const sheetReducedMotion = () =>
  !!(typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

function openNowPlaying() {
  if (!currentTrack) {
    toast('Сначала выбери трек');
    return;
  }
  const sheet = $('npSheet');
  const wasHidden = !sheet || sheet.hidden;
  if (sheet) {
    sheet.hidden = false;
    if (wasHidden) trackOverlayHistory('np');
    sheet.classList.remove('dragging');
    if (wasHidden && !sheetReducedMotion()) {
      sheet.style.transform = 'translate3d(0, 100%, 0)';
      void sheet.offsetHeight;
      sheet.style.transform = '';
    } else {
      sheet.style.transform = '';
    }
  }
  document.body.classList.add('np-open');
  npSeekDragging = false;
  updateNowPlayingUI();
  onTimeUpdate(player.currentTime, player.duration || (currentTrack.durationMs || 0) / 1000);
}

function closeNowPlaying(options = {}) {
  const sheet = $('npSheet');
  if (!sheet || sheet.hidden) return;
  const fromHistory = !!(options && options.fromHistory === true);
  if (!fromHistory) untrackOverlayHistory('np');
  const animate = !!(options && options.animate === true);
  const finish = () => {
    if (sheet) {
      sheet.hidden = true;
      sheet.style.transform = '';
      sheet.classList.remove('dragging');
    }
    document.body.classList.remove('np-open');
    npSeekDragging = false;
  };
  if (!sheet || !animate || sheetReducedMotion()) {
    finish();
    return;
  }
  sheet.classList.remove('dragging');
  sheet.style.transform = 'translate3d(0, 100%, 0)';
  let done = false;
  const onEnd = () => {
    if (done) return;
    done = true;
    sheet.removeEventListener('transitionend', onEnd);
    finish();
  };
  sheet.addEventListener('transitionend', onEnd);
  setTimeout(onEnd, 340);
}

function togglePlayback() {
  if (!currentTrack) {
    toast('Сначала выбери трек');
    return;
  }
  trace('ui', 'togglePlay', {
    track: currentTrack.id,
    paused: player.paused,
    loading,
    streamLoaded,
    mode: player.mode,
    embed: currentStreamEmbed,
  });
  // Resolution in flight: there is no source on the element yet, waiting is
  // the only honest action.
  if (loading && !streamLoaded) return;
  player.unlock();
  player.toggle();
}

function updatePlayerBar(track, { isLoading = false } = {}) {
  loading = isLoading;
  if (!track) return;
  $('pTitle').textContent = track.title || 'Без названия';
  $('pArtist').textContent = isLoading ? 'Загрузка…' : track.artist || '';
  $('pArtist').dataset.artist = track.artist || '';
  updatePlayerBarBadge(track, isLoading);
  $('pCover').style.backgroundImage = track.cover ? `url("${cssUrl(track.cover)}")` : '';
  $('pCover').textContent = track.cover ? '' : '\u266A';
  document.body.classList.toggle('has-track', true);
  $('pSeek').value = '0';
  setRangePct($('pSeek'), 0);
  $('npSeek').value = '0';
  setRangePct($('npSeek'), 0);
  $('npTimeCur').textContent = '0:00';
  $('npTimeDur').textContent = fmtTime((track.durationMs || 0) / 1000);
  syncPlayBtn();
  updateNowPlayingUI();
  highlightCurrent();
}

function highlightCurrent() {
  document.querySelectorAll('.row-item[data-track-id]').forEach((el) => {
    el.classList.toggle('current', !!currentTrack && el.getAttribute('data-track-id') === currentTrack.id);
  });
}

function trackFromSearch(r) {
  const isYt = r.provider === 'youtube';
  const sourceId = String(r.providerId || r.id || '');
  const source = isYt ? 'youtube' : 'soundcloud';
  const durSec = Number(r.durationSec) || 0;
  const fullSec = Number(r.fullDurationSec) || 0;
  // Older proxies omit `preview`; a 30 s SoundCloud clip is a SNIP preview.
  const preview =
    r.preview === true ||
    (!isYt && durSec > 0 && durSec <= 35) ||
    (fullSec > 0 && durSec > 0 && fullSec - durSec > 5);
  return {
    id: `online:${source}:${sourceId}`,
    source,
    sourceKey: sourceId,
    title: r.title || '',
    artist: r.artist || '',
    album: '',
    durationMs: durSec * 1000,
    fullDurationMs: fullSec * 1000,
    preview,
    cover: r.cover || '',
    permalink: r.permalink || '',
  };
}

/**
 * Resolve a stream exactly like the Windows app: online search results go
 * straight to their provider; catalog tracks use sourceMap -> SoundCloud ->
 * YouTube with per-track source preference and skip-on-failure fallback.
 * Every candidate is probed on a 2-byte Range before it reaches <audio>, so a
 * dead /yt/stream or expired SoundCloud match falls through to the other
 * provider inside the resolver instead of surfacing MediaError 4.
 */
// Server-side one-call resolver: SoundCloud search + match ranking + stream
// resolution happen inside one proxy request instead of three sequential
// mobile round-trips. Returns null whenever the server has no match so the
// existing local resolver (sourceMap / YouTube / embed) still runs unchanged.
async function serverFastStream(track, { preferredSource = '', skip = [] } = {}) {
  if (typeof api.trackPlay !== 'function') return null;
  if (preferredSource === 'youtube') return null;
  const skipped = skip instanceof Set ? skip : new Set(skip || []);
  if (skipped.has('soundcloud')) return null;
  let resp = null;
  try {
    if (isOnlineTrack(track)) {
      if (track.source !== 'soundcloud') return null;
      const id = String(track.sourceKey || track.providerId || '').replace(/[^0-9]/g, '');
      if (!id) return null;
      resp = await api.trackPlay({ provider: 'soundcloud', id });
    } else {
      const title = String(track.title || '').trim();
      const artist = String(track.artist || '').trim();
      if (!title && !artist) return null;
      resp = await api.trackPlay({ title, artist, durationMs: Number(track.durationMs) || 0 });
    }
  } catch {
    return null;
  }
  if (!resp || !resp.ok || !resp.stream || !resp.stream.url) return null;
  const providerId = String(resp.providerId || '');
  if (!providerId) return null;
  return {
    provider: 'soundcloud',
    providerId,
    score: Number(resp.score) || 1,
    matchTitle: String(resp.title || track.title || ''),
    matchArtist: String(resp.artist || track.artist || ''),
    stream: {
      ...resp.stream,
      provider: 'soundcloud',
      providerId,
      verified: true,
    },
  };
}

async function getStream(track, { skip = [] } = {}) {
  const preferredSource = isOnlineTrack(track) ? '' : Store.getSourcePref(state, track.id) || '';
  const startedAt = Date.now();
  trace('resolve', 'start', {
    id: track.id,
    title: track.title || '',
    artist: track.artist || '',
    source: track.source || '',
    online: isOnlineTrack(track),
    preferred: preferredSource || 'auto',
    skip: skip && skip.length ? skip : undefined,
  });
  if (!offlineBypass.has(String(track.id)) && isDownloaded(track.id)) {
    const local = await getOfflineStream(track);
    if (local) {
      trace('resolve', 'offline', {
        id: track.id,
        mime: local.mime,
        size: local.size,
        ms: Date.now() - startedAt,
      });
      return local;
    }
  }
  // YouTube direct extraction from the Cloudflare proxy is usually bot-checked
  // and takes several seconds to fail; do not stall the embed fallback on it.
  const probe = async (stream) => {
    // Server-resolved streams were just validated by /track/play; probing an
    // HLS playlist again would download the whole manifest a second time.
    if (stream && stream.verified) return stream;
    const probeStarted = Date.now();
    const info = {
      url: safeStreamUrl(stream && stream.url),
      provider: stream && stream.provider,
      protocol: stream && stream.protocol,
    };
    try {
      const streamUrl = String((stream && stream.url) || '');
      const altHost = /^https:\/\/(?:[^/]+\.)?(?:y\.com\.sb|invi\.susurrando\.com|yt\.chocolatemoo53\.com|invidious\.darkness\.services|invidious\.protokolla\.fi|inv\.riverside\.rocks)\//i.test(
        streamUrl
      );
      // Device profile paces how long a dead candidate may hold the resolver;
      // fast desktops fail over sooner, low-end mobile links get extra headroom.
      const baseProbeMs = Math.max(2200, Math.min(9000, Number(deviceProfile.probeTimeoutMs) || 4000));
      const probeTimeout = /\/yt\/(?:stream|hls)(?:\?|$)/.test(streamUrl)
        ? Math.min(7500, Math.max(4500, baseProbeMs + 3500))
        : altHost
          ? Math.min(5500, Math.max(3000, baseProbeMs + 1500))
          : Math.min(7000, Math.max(3200, baseProbeMs + 3000));
      const out = await probeStream(stream, { timeoutMs: probeTimeout });
      trace('probe', 'ok', { ...info, ms: Date.now() - probeStarted });
      return out;
    } catch (e) {
      trace('probe', 'fail', {
        ...info,
        ms: Date.now() - probeStarted,
        error: e && e.message ? e.message : String(e),
      });
      throw e;
    }
  };
  const persistSourceMap = (provider, providerId, score, matchTitle, matchArtist) => {
    if (isOnlineTrack(track) || !provider || !providerId) return;
    const prev = state.sourceMap[track.id];
    const entry = {
      provider,
      providerId,
      score,
      matchTitle: matchTitle || '',
      matchArtist: matchArtist || '',
      at: Date.now(),
    };
    if (
      !prev ||
      prev.provider !== entry.provider ||
      String(prev.providerId) !== String(entry.providerId) ||
      prev.score !== entry.score
    ) {
      state.sourceMap[track.id] = entry;
      persist();
    }
  };

  const runFastPath = () =>
    serverFastStream(track, { preferredSource, skip }).then((fast) => {
      if (!fast) return null;
      persistSourceMap(fast.provider, fast.providerId, fast.score, fast.matchTitle, fast.matchArtist);
      setNet(true);
      const stream = {
        ...fast.stream,
        provider: fast.provider,
        providerId: fast.providerId,
        score: fast.score !== undefined ? fast.score : 1,
        matchTitle: fast.matchTitle || '',
      };
      trace('resolve', 'done', {
        provider: stream.provider || '',
        providerId: stream.providerId || '',
        embed: false,
        fromSourceMap: false,
        score: fast.score,
        fast: true,
        hedged: true,
        ms: Date.now() - startedAt,
      });
      return stream;
    });

  const runLocalPath = () =>
    resolveTrackStream(api, track, {
      sourceMap: state.sourceMap,
      preferredSource,
      skip,
      probe,
      preferHls: player.isIOS,
      mobile: IS_MOBILE,
    })
      .then((resolved) => {
        if (!resolved.fromSourceMap) {
          persistSourceMap(
            resolved.provider,
            resolved.providerId,
            resolved.score,
            resolved.matchTitle,
            resolved.matchArtist
          );
        }
        setNet(true);
        const stream = {
          ...resolved.stream,
          provider: resolved.provider,
          providerId: resolved.providerId,
          score: resolved.score !== undefined ? resolved.score : 1,
          matchTitle: resolved.matchTitle || '',
        };
        trace('resolve', 'done', {
          provider: stream.provider || '',
          providerId: stream.providerId || '',
          embed: !!stream.embed,
          fromSourceMap: !!resolved.fromSourceMap,
          score: resolved.score,
          fast: false,
          hedged: true,
          ms: Date.now() - startedAt,
          errors: shortErrors(resolved.providerErrors),
        });
        return stream;
      })
      .catch((e) => {
        trace('resolve', 'FAILED', {
          ms: Date.now() - startedAt,
          error: e && e.message ? e.message : String(e),
          providerErrors: shortErrors(e && e.providerErrors),
        });
        throw e;
      });

  // Hedge the server fast-stream path with the local resolver. If the server
  // has not answered inside FAST_STREAM_HEDGE_MS (or came back empty/failed),
  // the SoundCloud/YouTube resolver starts in parallel and whichever validated
  // stream arrives first wins. Fast server answers never trigger the second
  // round of network requests.
  let releaseLocal = null;
  const localGate = new Promise((resolve) => {
    releaseLocal = resolve;
  });
  const hedgeTimer = setTimeout(() => releaseLocal('hedge'), FAST_STREAM_HEDGE_MS);
  const fastMiss = (why) => Object.assign(new Error('fast stream miss'), { fastMiss: true, why });
  const fastPromise = runFastPath().then(
    (stream) => {
      if (stream) {
        clearTimeout(hedgeTimer);
        return stream;
      }
      releaseLocal('fast-miss');
      throw fastMiss('empty');
    },
    () => {
      releaseLocal('fast-error');
      throw fastMiss('error');
    }
  );
  const localPromise = localGate.then((trigger) => {
    trace('resolve', 'hedge-local', { track: track.id, trigger });
    return runLocalPath();
  });
  try {
    return await Promise.any([fastPromise, localPromise]);
  } catch (agg) {
    const errors = agg && Array.isArray(agg.errors) ? agg.errors : [];
    const real = errors.find((e) => !(e && e.fastMiss));
    throw real || errors[0] || agg;
  } finally {
    clearTimeout(hedgeTimer);
  }
}

function failPlayback(message) {
  autoSkipStreak = 0;
  setNet(false);
  loading = false;
  streamLoaded = false;
  syncPlayBtn();
  $('pArtist').textContent = 'Не удалось запустить';
  $('pArtist').dataset.artist = '';
  $('npArtist').textContent = 'Не удалось запустить';
  $('npArtist').dataset.artist = '';
  const barBadge = $('pSourceBadge');
  if (barBadge) barBadge.hidden = true;
  const npBadges = $('npBadges');
  if (npBadges) npBadges.innerHTML = '';
  const text = String(message || '').replace(/\s+/g, ' ').trim();
  trace('playback', 'FAILED', {
    track: currentTrack ? currentTrack.id : '',
    title: currentTrack ? currentTrack.title || '' : '',
    provider: currentStreamProvider,
    embed: currentStreamEmbed,
    mode: player.mode,
    errors: playbackRetry.errors,
    resolveTries: playbackRetry.resolveTries,
    embedFailed: playbackRetry.embedFailed,
    error: text.slice(0, 320),
  });
  const short = text.length > 220 ? text.slice(0, 217) + '…' : text;
  toast('Не удалось запустить: ' + short, 4200);
}

async function startStream(track, token, { skip = [], delayMs = 0 } = {}) {
  trace('playback', 'startStream', {
    track: track.id,
    delayMs: delayMs || undefined,
    skip: skip && skip.length ? skip : undefined,
  });
  if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
  if (token !== playToken || currentTrack !== track) return { cancelled: true };
  loading = true;
  syncPlayBtn();
  $('pArtist').textContent = 'Загрузка…';
  updatePlayerBarBadge(track, true);
  const npBadges = $('npBadges');
  if (npBadges) npBadges.innerHTML = '';
  if (!$('npSheet').hidden) $('npArtist').textContent = 'Загрузка…';
  let watchdog = null;
  try {
    // One resolve may be in flight for the current token; retire the previous
    // foreground watchdog before arming this attempt's own deadline.
    if (activeResolveWatchdog) {
      activeResolveWatchdog.stop();
      activeResolveWatchdog = null;
    }
    const timeoutMs = Math.max(
      20000,
      Math.min(30000, (Number(deviceProfile.loadTimeoutMs) || 11500) + 8000)
    );
    const streamPromise = getStream(track, { skip });
    const stream = await new Promise((resolve, reject) => {
      watchdog = createWatchdog({
        ms: timeoutMs,
        isHidden: () => typeof document !== 'undefined' && document.visibilityState === 'hidden',
        onTimeout: () => {
          trace('playback', 'resolve-timeout', { track: track.id, ms: timeoutMs });
          const err = Object.assign(new Error('источник не дал аудиопоток вовремя'), {
            code: 'NO_STREAM',
            timeoutMs,
          });
          reject(err);
        },
      });
      activeResolveWatchdog = watchdog;
      streamPromise.then(resolve, reject);
    }).finally(() => {
      if (watchdog) {
        watchdog.stop();
        if (activeResolveWatchdog === watchdog) activeResolveWatchdog = null;
      }
      watchdog = null;
    });
    if (token !== playToken || currentTrack !== track) return { cancelled: true };
    cancelResolveNudge();
    if (stream.provider && stream.provider !== currentStreamProvider) {
      // Switched to the other source: it gets its own same-source retry budget.
      playbackRetry.sameAttempts = 0;
      playbackRetry.triedFallback = false;
    }
    currentStreamProvider = stream.provider || '';
    currentStreamProviderId = String(stream.providerId || '');
    currentStreamEmbed = !!stream.embed;
    currentStreamYtKind = stream.ytKind || '';
    currentStreamScore = Number(stream.score) || 0;
    currentStreamMatchTitle = stream.matchTitle || '';
    loading = false;
    streamLoaded = true;
    updatePlayerBar(track, { isLoading: false });
    trace('playback', 'load', {
      track: track.id,
      provider: stream.provider || '',
      providerId: stream.providerId || '',
      embed: !!stream.embed,
      protocol: stream.protocol || '',
      url: stream.embed ? '' : safeStreamUrl(stream.url),
    });
    player.load(stream, track, { liked: Store.isFavorite(state, track.id) });
    setMediaMeta(track);
    prefetchNext();
    return { ok: true, stream };
  } catch (error) {
    if (watchdog) {
      watchdog.stop();
      if (activeResolveWatchdog === watchdog) activeResolveWatchdog = null;
      watchdog = null;
    }
    if (token !== playToken || currentTrack !== track) return { cancelled: true };
    return { ok: false, error };
  }
}

async function retryPlayback(track, token, { skip = [], delayMs = 0, message = '' } = {}) {
  if (playbackRetry.active) return;
  playbackRetry.active = true;
  trace('playback', 'retry', {
    track: track.id,
    skip: skip && skip.length ? skip : undefined,
    delayMs,
    message: message || undefined,
  });
  if (message) toast(message, 1400);
  const res = await startStream(track, token, { skip, delayMs });
  playbackRetry.active = false;
  if (res.cancelled) return;
  if (!res.ok) await handleResolveFailure(track, token, res.error);
}

async function handleResolveFailure(track, token, error) {
  if (token !== playToken || currentTrack !== track) return;
  if (playbackRetry.active) return;
  const errMsg = error && error.message ? error.message : String(error || 'не удалось получить поток');
  trace('playback', 'resolve-failed', {
    track: track.id,
    error: errMsg.slice(0, 260),
    code: error && error.code,
    errors: playbackRetry.errors,
    resolveTries: playbackRetry.resolveTries,
    embedFailed: playbackRetry.embedFailed,
  });
  // No audio stream URL was produced before the foreground watchdog expired:
  // advance to the next track instead of sitting on a spinner.
  if (error && error.code === 'NO_STREAM') {
    trace('playback', 'no-stream', { track: track.id, error: errMsg.slice(0, 260) });
    autoSkipStalled(track, error);
    return;
  }
  if (isOnlineTrack(track)) {
    // A failed embed already got its one cross-provider retry in
    // handlePlaybackError; do not loop back into it.
    const maxErrors = playbackRetry.embedFailed ? 1 : MAX_ONLINE_RETRIES;
    if (playbackRetry.errors >= maxErrors) {
      autoSkipStalled(track, { code: 'NO_STREAM', message: errMsg });
      return;
    }
    playbackRetry.errors++;
    // The resolver already fell back to the other provider when the direct
    // candidate failed its probe; a repeat covers transient proxy blips.
    // If the YouTube embed itself failed, never route back into it.
    const skip = playbackRetry.embedFailed && track.source === 'youtube' ? ['youtube'] : [];
    await retryPlayback(track, token, {
      skip,
      delayMs: 180,
      message: 'Поток не открылся — пробую ещё раз…',
    });
    return;
  }
  // The resolver already walked sourceMap -> SoundCloud -> YouTube and probed
  // every candidate. A full-chain repeat covers transient proxy/Worker blips.
  // A failed embed already triggered the skip-YouTube retry above.
  const maxResolve = playbackRetry.embedFailed ? 0 : MAX_RESOLVE_ROUNDS;
  if (playbackRetry.resolveTries >= maxResolve) {
    autoSkipStalled(track, { code: 'NO_STREAM', message: errMsg });
    return;
  }
  playbackRetry.resolveTries++;
  await retryPlayback(track, token, {
    skip: playbackRetry.embedFailed ? ['youtube'] : [],
    delayMs: 350 * playbackRetry.resolveTries,
    message: 'Не открылось — пробую ещё раз…',
  });
}

function autoSkipStalled(track, err) {
  if (!track || !track.id) return;
  const code = err && err.code === 'NO_STREAM' ? 'NO_STREAM' : err && err.code === 'MID_STALL' ? 'MID_STALL' : 'STALL';
  if (autoSkipStreak >= AUTO_SKIP_MAX) {
    autoSkipStreak = 0;
    failPlayback(`пропущено ${AUTO_SKIP_MAX} трека подряд — ${err && err.message ? err.message : 'поток не отвечает'}`);
    return;
  }
  autoSkipStreak++;
  loading = false;
  streamLoaded = false;
  noteSkipSignal(track.id, code === 'NO_STREAM' ? 'no-stream' : code === 'MID_STALL' ? 'mid-stall' : 'load-stall');
  persist();
  trace('playback', 'auto-skip', {
    track: track.id,
    title: track.title || '',
    code,
    streak: autoSkipStreak,
    max: AUTO_SKIP_MAX,
    message: err && err.message ? err.message : '',
  });
  toast(`Трек не даёт аудиопоток — пропускаю (${autoSkipStreak}/${AUTO_SKIP_MAX})`, 1800);
  advance(1);
}

function handlePlaybackError(err) {
  if (err && err.name === 'NotAllowedError') {
    loading = false;
    syncPlayBtn();
    trace('player', 'gesture-required', { message: err.message || 'NotAllowedError' });
    toast('Нажми Play ещё раз — iOS требует жест', 2600);
    return;
  }
  const track = currentTrack;
  if (!track || playbackRetry.token !== playToken) return;
  // A stream URL has already been delivered here. Slow buffering is patience,
  // not a dead track: never advance the queue on playback errors. Real media
  // errors retry on the same track; if every source fails, playback stops
  // with an error instead of skipping the track.
  if (playbackRetry.active) return;
  const errMsg = err && err.message ? err.message : String(err || 'ошибка потока');
  trace('playback', 'error', {
    track: track.id,
    error: errMsg.slice(0, 260),
    code: err && err.code,
    provider: currentStreamProvider,
    embed: currentStreamEmbed,
    mode: player.mode,
    errors: playbackRetry.errors,
    sameAttempts: playbackRetry.sameAttempts,
    resolveTries: playbackRetry.resolveTries,
  });
  if (currentStreamEmbed) playbackRetry.embedFailed = true;
  if (currentStreamProvider === 'offline') {
    // The local Blob failed to decode or its URL was revoked: fall back to the
    // network once instead of retrying the same broken bytes.
    const id = String(track.id);
    if (!offlineBypass.has(id)) {
      offlineBypass.add(id);
      invalidateOfflineUrl(id);
      retryPlayback(track, playToken, {
        skip: [],
        delayMs: 80,
        message: 'Локальный файл не открылся — пробую из сети…',
      });
      return;
    }
    failPlayback(errMsg);
    return;
  }
  // A native YouTube stream that failed in the element (after the resolver)
  // is not the end of YouTube: the HLS rendition (iOS), direct URL, Invidious
  // API pick and proxy stream are tried in turn before the real track is
  // traded for a SoundCloud match or an embed iframe. Applies to both online
  // results and catalog tracks resolved through sourceMap/search.
  if (currentStreamProvider === 'youtube' && !currentStreamEmbed) {
    const kindToken = ytKindSkipToken(currentStreamYtKind);
    const alreadySkipped = !!kindToken && playbackRetry.ytSkipped.includes(kindToken);
    if (kindToken && !alreadySkipped) {
      playbackRetry.ytSkipped.push(kindToken);
    }
    // Never replay a kind the resolver was already told to skip: that only
    // burns the error budget on the same failing stream. Fall through to the
    // provider switch instead.
    if (kindToken && !alreadySkipped && playbackRetry.ytSkipped.length < 5) {
      const limit = isOnlineTrack(track) ? MAX_ONLINE_RETRIES : MAX_PLAY_ERRORS;
      if (playbackRetry.errors >= limit) {
        failPlayback(errMsg);
        return;
      }
      playbackRetry.errors++;
      retryPlayback(track, playToken, {
        skip: [...playbackRetry.ytSkipped],
        delayMs: 120,
        message: 'Источник не открылся — пробую другой…',
      });
      return;
    }
  }
  // Native HLS on iOS either plays immediately or the signed manifest has
  // expired/blipped: allow one fresh-link retry before trading SoundCloud for
  // YouTube, instead of abandoning the exact SoundCloud track on first error.
  // Applies to both online results and catalog matches.
  const iosHlsFail = player.isIOS && currentStreamProvider === 'soundcloud' && !currentStreamEmbed;
  if (iosHlsFail && playbackRetry.sameAttempts < 1) {
    playbackRetry.sameAttempts++;
    playbackRetry.errors++;
    retryPlayback(track, playToken, {
      skip: [],
      delayMs: 120,
      message: 'Поток не открылся — пробую свежую ссылку…',
    });
    return;
  }
  if (isOnlineTrack(track)) {
    const maxErrors = playbackRetry.embedFailed ? 2 : MAX_ONLINE_RETRIES;
    if (playbackRetry.errors >= maxErrors) {
      failPlayback(errMsg);
      return;
    }
    playbackRetry.errors++;
    const failed = currentStreamProvider || track.source;
    // First playback failure: switch provider (YouTube <-> SoundCloud via the
    // resolver's cross-provider fallback). Later failures retry round-robin
    // until the budget runs out. A dead embed always skips YouTube afterwards.
    const skip = (currentStreamEmbed || !playbackRetry.triedFallback) && failed ? [failed] : [];
    if (skip.length) playbackRetry.triedFallback = true;
    retryPlayback(track, playToken, {
      skip,
      delayMs: 150,
      message: skip.length ? 'Источник не открылся — пробую другой…' : 'Поток не открылся — пробую ещё раз…',
    });
    return;
  }
  if (playbackRetry.errors >= MAX_PLAY_ERRORS) {
    failPlayback(errMsg);
    return;
  }
  const failed = currentStreamProvider || track.source;
  const sameLimit = iosHlsFail ? 1 : MAX_SAME_SOURCE_RETRIES;
  // A failed YouTube embed is not transient; go straight to the other source.
  if (!currentStreamEmbed && playbackRetry.sameAttempts < sameLimit) {
    playbackRetry.sameAttempts++;
    playbackRetry.errors++;
    retryPlayback(track, playToken, {
      skip: [],
      delayMs: 120,
      message: 'Поток не открылся — пробую свежую ссылку…',
    });
    return;
  }
  playbackRetry.sameAttempts = 0;
  playbackRetry.errors++;
  playbackRetry.triedFallback = true;
  retryPlayback(track, playToken, {
    skip: [failed],
    delayMs: 0,
    message: 'Источник не сработал — пробую другой…',
  });
}

function prefetchTake(trackId) {
  const id = String(trackId || '');
  const hit = prefetch.get(id);
  if (!hit) return null;
  prefetch.delete(id);
  if (!hit.stream || Date.now() - hit.at > PREFETCH_TTL_MS) return null;
  return hit.stream;
}

function prefetchHas(trackId) {
  const hit = prefetch.get(String(trackId || ''));
  return !!hit && !!hit.stream && Date.now() - hit.at <= PREFETCH_TTL_MS;
}

function prefetchDrop(trackId) {
  const id = String(trackId || '');
  prefetch.delete(id);
  prefetching.delete(id);
  prefetchFailures.delete(id);
}

// Warm the proxy path and TLS connection for a prefetched stream with a tiny
// 2-byte request: it resolves and caches the upstream entry and opens the
// keep-alive/TLS session, without spending 64 KiB of mobile data (and an extra
// upstream audio range fetch) before the track even starts. Skipped for embeds
// and save-data.
function warmStreamBytes(stream) {
  if (!stream || stream.embed || typeof fetch !== 'function') return;
  if (deviceProfile && deviceProfile.saveData) return;
  if (stream.ytKind === 'direct' || stream.ytKind === 'alt-hls' || stream.alt === 'invidious') return;
  // HLS manifests ignore Range and return the full playlist: a "2-byte warm
  // request" would download and throw away 30-50 KB, then hls.js fetches it
  // again. Progressive streams only.
  if (stream.protocol === 'hls') return;
  const url = String(stream.url || '');
  if (!/^https?:\/\//i.test(url)) return;
  if (/\.m3u8(?:$|[?#])/i.test(url)) return;
  try {
    fetch(url, { method: 'GET', headers: { range: 'bytes=0-1' }, cache: 'no-store', priority: 'low' })
      .then((res) => {
        if (res && res.body && typeof res.body.cancel === 'function') res.body.cancel().catch(() => {});
      })
      .catch(() => {});
  } catch {
    // best-effort warm-up
  }
}

function prefetchUpcoming() {
  if (queue.index < 0) return [];
  const out = [];
  // One extra row of look-ahead on the wave so the next natural advance is
  // already warm even when one prefetch is slow. iOS also gets one more row:
  // a background tab can be frozen between tracks, and a background advance
  // (or lock-screen next) only starts synchronously from a prefetched stream.
  const iosExtra = player.isIOS ? 1 : 0;
  const ahead = queue.kind === 'wave' ? Math.min(5, prefetchAhead + 1) : Math.min(5, prefetchAhead + iosExtra);
  for (let offset = 1; offset <= ahead; offset++) {
    const t = queue.tracks[queue.index + offset];
    if (!t || !t.id) continue;
    if (currentTrack && t.id === currentTrack.id) continue;
    out.push(t);
  }
  return out;
}

/**
 * Wave preview rows to warm while nothing is playing yet. Tapping "Включить
 * волну" then takes the prefetched stream synchronously, so play() stays in
 * the user gesture and the first sound starts without a resolve round-trip.
 */
function previewUpcoming() {
  if (queue.kind === 'wave' && queue.tracks.length) return [];
  if (!waveQueue || !waveQueue.length) return [];
  const limit = deviceProfile && deviceProfile.saveData ? WAVE_PREWARM_SAVE_DATA_COUNT : WAVE_PREWARM_COUNT;
  return waveQueue.slice(0, Math.max(1, limit)).filter((t) => t && t.id);
}

function prefetchTargets() {
  const upcoming = prefetchUpcoming();
  const preview = previewUpcoming();
  const seen = new Set();
  const all = [];
  for (const t of [...upcoming, ...preview]) {
    if (!t || !t.id || seen.has(t.id)) continue;
    seen.add(t.id);
    all.push(t);
  }
  return { upcoming, preview, all };
}

function prewarmWavePreviewSoon(delay = 250) {
  if (wavePrewarmTimer) clearTimeout(wavePrewarmTimer);
  wavePrewarmTimer = setTimeout(() => {
    wavePrewarmTimer = null;
    if (queue.kind === 'wave' && queue.tracks.length) return;
    if (currentTrack) return;
    prefetchNext();
  }, delay);
}

function schedulePrefetchRetry(delayMs = 1800) {
  if (prefetchRetryTimer) return;
  prefetchRetryTimer = setTimeout(() => {
    prefetchRetryTimer = null;
    prefetchNext();
  }, delayMs);
}

function prefetchNext() {
  const targets = prefetchTargets();
  if (!targets.all.length) return;
  const wanted = new Set(targets.all.map((t) => t.id));
  // Drop cached streams for tracks that are no longer queued ahead or previewed.
  for (const id of [...prefetch.keys()]) {
    if (!wanted.has(id)) prefetch.delete(id);
  }
  for (const id of [...prefetchFailures.keys()]) {
    if (!wanted.has(id)) prefetchFailures.delete(id);
  }
  for (const track of targets.all) {
    if (prefetchHas(track.id) || prefetching.has(track.id)) continue;
    if ((prefetchFailures.get(track.id) || 0) >= PREFETCH_MAX_TRIES) continue;
    prefetching.set(track.id, true);
    trace('prefetch', 'start', { track: track.id, title: track.title || '' });
    getStream(track)
      .then((stream) => {
        prefetching.delete(track.id);
        prefetchFailures.delete(track.id);
        const stillUpcoming = prefetchTargets().all.some((t) => t.id === track.id);
        if (!stillUpcoming) return;
        prefetch.set(track.id, { stream, at: Date.now() });
        trace('prefetch', 'ready', { track: track.id, provider: stream.provider || '', embed: !!stream.embed });
        refreshRowBadges();
        warmStreamBytes(stream);
        if (stream.embed && stream.videoId) {
          player.prewarmYouTube(stream.videoId, track, { liked: Store.isFavorite(state, track.id) });
        }
      })
      .catch((e) => {
        prefetching.delete(track.id);
        const tries = (prefetchFailures.get(track.id) || 0) + 1;
        prefetchFailures.set(track.id, tries);
        trace('prefetch', 'failed', {
          track: track.id,
          tries,
          error: e && e.message ? e.message : String(e),
        });
        // Keep retrying while the track is still upcoming: on a backgrounded
        // phone the prefetched stream is what lets the next track start without
        // waiting for the app to return to the foreground.
        if (tries < PREFETCH_MAX_TRIES) {
          schedulePrefetchRetry(Math.min(8000, 2000 * tries));
        }
      });
  }
}

async function playQueue(index, { userGesture = false } = {}) {
  if (index < 0 || index >= queue.tracks.length) return;
  cancelResolveNudge();
  if (userGesture) autoSkipStreak = 0;
  const token = ++playToken;
  queue.index = index;
  const track = queue.tracks[index];
  currentTrack = track;
  currentStreamProvider = '';
  currentStreamProviderId = '';
  currentStreamEmbed = false;
  currentStreamYtKind = '';
  currentStreamScore = 0;
  currentStreamMatchTitle = '';
  streamLoaded = false;
  playbackRetry = {
    trackId: track.id,
    token,
    sameAttempts: 0,
    errors: 0,
    resolveTries: 0,
    triedFallback: false,
    embedFailed: false,
    previewRejected: false,
    active: false,
    ytSkipped: [],
  };

  // stats
  const st = state.waveStats[track.id] || { plays: 0, completions: 0, skips: 0, lastPlayedAt: 0 };
  st.plays = (st.plays || 0) + 1;
  st.lastPlayedAt = Date.now();
  st.lastStartedAt = st.lastPlayedAt;
  state.waveStats[track.id] = st;
  noteWaveModelFeedback(track, 'play');
  Store.pushHistory(state, track, st.lastPlayedAt);
  persist();
  pushRotorFeedback('trackStarted', track, 0);

  const ready = prefetchTake(track.id);
  if (ready) prefetching.delete(track.id);
  trace('playback', 'queue', {
    index,
    kind: queue.kind,
    track: track.id,
    title: track.title || '',
    artist: track.artist || '',
    fromPrefetch: !!ready,
  });

  if (ready) {
    // Prefetched stream loads synchronously inside the tap: play() stays in
    // the user gesture, which is what iOS needs.
    currentStreamProvider = ready.provider || '';
    currentStreamProviderId = String(ready.providerId || '');
    currentStreamEmbed = !!ready.embed;
    currentStreamYtKind = ready.ytKind || '';
    currentStreamScore = Number(ready.score) || 0;
    currentStreamMatchTitle = ready.matchTitle || '';
    streamLoaded = true;
    updatePlayerBar(track, { isLoading: false });
    renderWave();
    trace('playback', 'load', {
      track: track.id,
      provider: ready.provider || '',
      providerId: ready.providerId || '',
      embed: !!ready.embed,
      protocol: ready.protocol || '',
      url: ready.embed ? '' : safeStreamUrl(ready.url),
      fromPrefetch: true,
    });
    player.load(ready, track, { liked: Store.isFavorite(state, track.id) });
    setMediaMeta(track);
    prefetchNext();
    return;
  }

  // Stop the previous stream immediately, THEN unlock the same element with a
  // silent source inside the user gesture: clearing src after unlock would lose
  // the iOS gesture grant before the async resolver hands back a real stream.
  player.stop();
  if (userGesture) {
    player.unlock();
    // Known YouTube ids (online results / cached catalog matches) prewarm the
    // persistent embed iframe inside the tap so its slow bootstrap starts now.
    const mapped = state.sourceMap[track.id];
    const ytId =
      track.source === 'youtube'
        ? track.sourceKey || track.providerId || ''
        : mapped && mapped.provider === 'youtube'
          ? mapped.providerId || ''
          : '';
    if (ytId) player.prewarmYouTube(ytId, track, { liked: Store.isFavorite(state, track.id) });
  }
  updatePlayerBar(track, { isLoading: true });
  renderWave();
  const res = await startStream(track, token);
  if (res.cancelled) return;
  if (!res.ok) handleResolveFailure(track, token, res.error);
}

function setMediaMeta(track) {
  player.setMediaSession(track, Store.isFavorite(state, track.id));
}

function markSkipIfEarly() {
  if (!currentTrack) return;
  const dur = player.duration || (currentTrack.durationMs || 0) / 1000;
  if (!(dur > 20)) return;
  const pos = Number(player.currentTime) || 0;
  const threshold = Math.min(30, Math.max(10, dur * 0.4));
  if (pos > 0.5 && pos < threshold) {
    noteSkipSignal(currentTrack.id, 'early-skip');
    persist();
  }
}

async function onTrackEnded() {
  if (currentTrack) {
    noteCompletionSignal(currentTrack.id);
    persist();
  }
  if (repeatMode() === 'one' && currentTrack) {
    trace('playback', 'repeat-one', { track: currentTrack.id });
    player.seek(0);
    player.play();
    return;
  }
  await advance(1);
}

async function advance(delta) {
  if (!queue.tracks.length) return;
  if (delta > 0 && queue.kind === 'wave' && queue.index + delta >= queue.tracks.length) {
    // Local append is synchronous; background discovery never blocks the step.
    ensureWaveQueue(true);
    if (queue.index + delta >= queue.tracks.length) appendWaveBatchLocally(WAVE_EXTEND_BATCH);
  }
  const next = stepQueueIndex({
    index: queue.index,
    length: queue.tracks.length,
    delta,
    repeat: repeatMode(),
  });
  if (next < 0) {
    if (delta < 0) {
      player.seek(0);
      return;
    }
    player.stop();
    currentTrack = null;
    $('pTitle').textContent = 'Очередь закончилась';
    $('pArtist').textContent = 'Выбери трек';
    $('pArtist').dataset.artist = '';
    syncPlayBtn();
    updateNowPlayingUI();
    return;
  }
  // Start the next track first, without an await in front of it: on a
  // backgrounded mobile tab the OS may suspend the page between tracks, so
  // the prefetched stream must reach <audio> synchronously from `ended`.
  const pendingNext = playQueue(next, { userGesture: false });
  if (queue.kind === 'wave' && delta > 0) ensureWaveQueue().catch(() => {});
  await pendingNext;
  if (queue.kind === 'wave' && delta > 0) rebalanceWaveFuture();
}

function manualNext() {
  markSkipIfEarly();
  advance(1);
}

function manualPrev() {
  if (player.currentTime > 3) {
    player.seek(0);
    return;
  }
  advance(-1);
}

/* ------------------------------------------------------------------ */
/*  Wave                                                               */
/* ------------------------------------------------------------------ */
function waveModeKey() {
  return WAVE_MODES[state.config.waveMode] ? state.config.waveMode : 'balanced';
}

function waveModeConfig() {
  return WAVE_MODES[waveModeKey()];
}

function waveTracksMap() {
  const map = {};
  for (const [id, t] of Object.entries(state.catalog || {})) {
    if (t && typeof t === 'object') map[t.id || id] = t;
  }
  // Online favorites (SoundCloud / YouTube) are real playable tracks too:
  // keep them in the wave pool so they can seed discovery and play mixed in.
  for (const t of state.onlineFavorites || []) {
    if (t && t.id) map[t.id] = t;
  }
  return map;
}

function waveFavoriteIds() {
  const ids = Array.isArray(state.favorites) ? state.favorites.slice() : [];
  for (const t of state.onlineFavorites || []) {
    if (t && t.id && !ids.includes(t.id)) ids.push(t.id);
  }
  return ids;
}

function waveData() {
  return {
    tracks: waveTracksMap(),
    favorites: waveFavoriteIds(),
    playlists: state.playlists || [],
    wavePool: state.wavePool || {},
    waveStats: state.waveStats || {},
    waveModel: state.waveModel || null,
    dislikes: state.waveDisliked || [],
  };
}

function waveFilters() {
  const c = state.config || {};
  return normalizeWaveFilters({
    language: c.waveLang,
    genres: c.waveGenres,
    moods: c.waveMoods,
    eras: c.waveEras,
    hideExplicit: c.waveHideExplicit,
    hideRemixes: c.waveHideRemixes,
    maxDurationMin: c.waveMaxDuration ? 10 : 0,
    sources: c.waveSources,
  });
}

function waveActiveFilterCount(filters = waveFilters()) {
  let n = filters.language === 'any' ? 0 : 1;
  n += filters.genres.length + filters.moods.length + filters.eras.length;
  if (filters.hideExplicit) n++;
  if (filters.hideRemixes) n++;
  if (filters.maxDurationMin > 0) n++;
  n += filters.sources.length;
  return n;
}

/** Strictest filter tier that still has playable catalog tracks (keeps chips as-is). */
let waveEffectiveCache = { key: '', value: null };
function waveEffectiveFilter() {
  const filters = waveFilters();
  const catalog = state.catalog || {};
  const favs = state.onlineFavorites || [];
  const disliked = (state.waveDisliked || []).map(String);
  for (const [id, st] of Object.entries(state.waveStats || {})) {
    if (st && Number(st.dislikes) > 0 && !disliked.includes(String(id))) disliked.push(String(id));
  }
  const key = `${JSON.stringify(filters)}|${Object.keys(catalog).length}|${favs.length}|${disliked.join(',')}`;
  if (waveEffectiveCache.key === key) return waveEffectiveCache.value;
  const tracks = waveTracksMap();
  const tier = pickWaveFilterTier(tracks, filters, { dislikes: disliked });
  const value = { filters, effective: tier.filter, dropped: tier.dropped || [], disliked };
  waveEffectiveCache = { key, value };
  return value;
}

function waveRelaxLabel(keys) {
  const labels = {
    moods: 'настроение',
    eras: 'год',
    genres: 'жанр',
    language: 'язык',
    maxDurationMin: 'длительность',
    hideRemixes: 'без ремиксов',
    sources: 'источник',
    hideExplicit: 'без мата',
  };
  return (keys || []).map((k) => labels[k] || k).join(', ');
}

function waveActiveFilterLabels() {
  const f = waveFilters();
  const out = [];
  if (f.language !== 'any') out.push(WAVE_LANGUAGE_LABELS[f.language] || f.language);
  if (f.genres.length) out.push(`жанр: ${f.genres.map((g) => WAVE_GENRE_LABELS[g] || g).join(', ')}`);
  if (f.moods.length) out.push(`настроение: ${f.moods.map((m) => WAVE_MOOD_LABELS[m] || m).join(', ')}`);
  if (f.eras.length) out.push(`год: ${f.eras.map((e) => WAVE_ERA_LABELS[e] || e).join(', ')}`);
  if (f.hideExplicit) out.push('без мата');
  if (f.hideRemixes) out.push('без ремиксов');
  if (f.maxDurationMin) out.push(`до ${f.maxDurationMin} мин`);
  if (f.sources.length) out.push(f.sources.map(providerLabel).filter(Boolean).join(' + '));
  return out;
}

function activeWaveSeed() {
  if (!state.waveSeed) return null;
  return normalizeWaveSeed(state.waveSeed, waveData());
}

/** Put the seed track at the head of a batch when the wave starts from a track. */
function withSeedTrackFirst(batch, seed = activeWaveSeed()) {
  const s = seed ? normalizeWaveSeed(seed, waveData()) : null;
  if (!s || s.kind !== 'track') return batch;
  const seedTrack = waveTracksMap()[String(s.trackId)];
  if (!seedTrack) return batch;
  return [{ ...seedTrack }, ...batch.filter((t) => t && t.id !== seedTrack.id)];
}

function waveBuildOptions(count, excludeIds = [], avoid = null) {
  const mode = waveModeConfig();
  const disliked = new Set(state.waveDisliked || []);
  const modeExclude = mode.novelty >= 0.7 ? recentPlayedIds(24) : [];
  const shownExclude = waveRecentShownIds();
  const exclude = [...new Set([...(excludeIds || []).map(String), ...modeExclude, ...shownExclude, ...disliked])];
  const seed = activeWaveSeed();
  return {
    count,
    exclude,
    avoid,
    mode: waveModeKey(),
    discoveryShare: mode.discoveryShare,
    novelty: mode.novelty,
    diversity: mode.diversity,
    dislikes: [...disliked],
    filters: waveFilters(),
    context: waveContext(),
    seed,
    // Never dead-end on an impossible filter combo: strict matches first, then
    // progressively softened tiers fill the queue while chips stay selected.
    fallback: true,
  };
}

function newWaveBatch(count, excludeIds = [], avoid = null) {
  const map = waveTracksMap();
  const ids = buildWave(waveData(), waveBuildOptions(count, excludeIds, avoid));
  const batch = ids
    .map((id) => map[id])
    .filter(Boolean)
    .map((t) => ({ ...t }));
  if (batch.length > 1) {
    // Flow pass: keep the ARGUS/VK weight selection, reorder the tail so the
    // handoff from the last played track is smooth and artists alternate.
    const anchor = avoid !== null && avoid !== undefined ? map[String(avoid)] || null : null;
    const ordered = smoothWaveSequence(batch, { anchor, lookahead: 6 });
    noteWaveShown(ordered);
    return ordered;
  }
  noteWaveShown(batch);
  return batch;
}

function recentPlayedIds(hours = 3) {
  const now = Date.now();
  const out = [];
  for (const [id, st] of Object.entries(state.waveStats || {})) {
    if (st && st.lastPlayedAt && now - Number(st.lastPlayedAt) < hours * 3600_000) out.push(id);
  }
  return out;
}

/** IDs already queued/shown in the wave recently — rotated out of top-ups. */
function waveRecentShownIds(hours = 12, limit = WAVE_RECENT_SHOWN_MAX) {
  const cutoff = Date.now() - hours * 3600_000;
  const out = [];
  for (const [id, st] of Object.entries(state.waveStats || {})) {
    if (out.length >= limit) break;
    if (st && st.lastWaveAt && Number(st.lastWaveAt) >= cutoff) out.push(id);
  }
  return out;
}

/** Remember that these tracks entered a wave batch (does not mark them heard). */
function noteWaveShown(tracks) {
  const now = Date.now();
  for (const entry of tracks || []) {
    const id = entry && typeof entry === 'object' ? entry.id : entry;
    if (!id) continue;
    const key = String(id);
    const st = state.waveStats[key] || { plays: 0, completions: 0, skips: 0, dislikes: 0, lastPlayedAt: 0 };
    st.lastWaveAt = now;
    state.waveStats[key] = st;
  }
}

function markWaveSeen(ids) {
  const now = Date.now();
  for (const id of ids || []) if (id) waveSeen.set(String(id), now);
  for (const [id, at] of waveSeen) {
    if (now - at > WAVE_SEEN_TTL_MS) waveSeen.delete(id);
  }
  while (waveSeen.size > 1200) waveSeen.delete(waveSeen.keys().next().value);
}

function wasWaveSeen(id) {
  const key = String(id || '');
  const at = waveSeen.get(key);
  if (!at) return false;
  if (Date.now() - at > WAVE_SEEN_TTL_MS) {
    waveSeen.delete(key);
    return false;
  }
  return true;
}

function waveExternalProviders() {
  return {
    vk: vkHasCookies() || (!!state.config.vkToken && vkTokenAlive()),
    yandex: !!state.config.yandexToken,
  };
}

function wavePoolUnseenCount() {
  const map = waveTracksMap();
  const pool = state.wavePool || {};
  const active = new Set((queue.kind === 'wave' ? queue.tracks : waveQueue).map((t) => t && t.id));
  const filters = waveEffectiveFilter().effective;
  const now = Date.now();
  let n = 0;
  for (const id of Object.keys(pool)) {
    if (!map[id] || active.has(id)) continue;
    if (!matchesWaveFilters(map[id], filters)) continue;
    const st = state.waveStats[id];
    if (st && st.lastPlayedAt && now - Number(st.lastPlayedAt) < 6 * 3600_000) continue;
    n++;
  }
  return n;
}

function waveVkTargetAudio() {
  const map = waveTracksMap();
  const seeds = [];
  // VK Wave seeds recommendations from the track the listener is on right now;
  // fall back to the explicit seed then the recent history chain.
  if (currentTrack) seeds.push(currentTrack);
  const activeSeed = activeWaveSeed();
  if (activeSeed && activeSeed.kind === 'track' && map[String(activeSeed.trackId)]) {
    seeds.push(map[String(activeSeed.trackId)]);
  }
  const recent = Object.entries(state.waveStats || {})
    .filter(([, st]) => st && st.lastPlayedAt)
    .sort((a, b) => Number(b[1].lastPlayedAt) - Number(a[1].lastPlayedAt))
    .slice(0, 12);
  for (const [id] of recent) if (map[id]) seeds.push(map[id]);
  for (const t of seeds) {
    if (!t || t.source !== 'vk') continue;
    const key = String(t.sourceKey || '').trim();
    if (/^-?\d+_\d+$/.test(key)) return key;
  }
  return '';
}

async function runWaveExternalFetch() {
  const providers = waveExternalProviders();
  const offsets = waveExternal.offsets || (waveExternal.offsets = { vkMix: 0, vkRec: 0 });
  const targetAudio = waveVkTargetAudio();
  const jobs = [];
  if (providers.vk) {
    const token = state.config.vkToken || 'web-cookies';
    const uid = state.config.vkUid || null;
    const mixOffset = Math.max(0, Number(offsets.vkMix) || 0);
    const recOffset = Math.max(0, Number(offsets.vkRec) || 0);
    // Two independent VK radio streams: audio.getMix (VK Микс) and
    // audio.getRecommendations. Each paginates with its own cursor and both are
    // seeded with the track currently playing so the wave follows the session.
    const mixFn = typeof Vk.fetchMix === 'function' ? Vk.fetchMix : Vk.fetchRecommendations;
    jobs.push(
      Promise.resolve()
        .then(() => mixFn(api, token, uid, { count: 50, offset: mixOffset, targetAudio }))
        .then((tracks) => ({ provider: 'vk', kind: 'vkMix', tracks: Array.isArray(tracks) ? tracks : [], offset: mixOffset }))
    );
    if (typeof Vk.fetchRecommendations === 'function' && typeof Vk.fetchMix === 'function') {
      jobs.push(
        Promise.resolve()
          .then(() => Vk.fetchRecommendations(api, token, uid, { count: 50, offset: recOffset, targetAudio }))
          .then((tracks) => ({ provider: 'vk', kind: 'vkRec', tracks: Array.isArray(tracks) ? tracks : [], offset: recOffset }))
      );
    }
  }
  if (providers.yandex) {
    jobs.push(
      Yandex.fetchWaveSession(api, state.config.yandexToken, { limit: 50 }).then((res) => ({
        provider: 'yandex',
        kind: 'yandex',
        tracks: Array.isArray(res && res.tracks) ? res.tracks : [],
        session: (res && res.session) || null,
      }))
    );
  }
  if (!jobs.length) return { added: 0, existing: 0, providers: [] };
  const settled = await Promise.allSettled(jobs);
  const found = [];
  const notes = [];
  for (const r of settled) {
    if (r.status === 'fulfilled') {
      const list = Array.isArray(r.value.tracks) ? r.value.tracks : [];
      const kind = r.value.kind || r.value.provider;
      notes.push(`${kind}:${list.length}${r.value.offset ? '@' + r.value.offset : ''}`);
      for (const t of list) {
        if (!t || !t.id || isPreviewTrack(t)) continue;
        found.push({
          ...t,
          metrics: { ...(t.metrics || {}), recommended: (t.metrics && t.metrics.recommended) || r.value.provider },
        });
      }
      if (kind === 'vkMix' || kind === 'vkRec') {
        // Advance the cursor even when a page only overlaps earlier results;
        // reset only when the provider returns an empty page (end of radio).
        offsets[kind] = list.length ? (Number(r.value.offset) || 0) + list.length : 0;
      }
      if (r.value.provider === 'yandex' && r.value.session) {
        rotorWave.session = r.value.session;
        rotorWave.sessionAt = Date.now();
      }
    } else {
      const msg = (r.reason && r.reason.message) || 'failed';
      notes.push(`error:${String(msg).slice(0, 140)}`);
    }
  }
  if (!found.length) {
    trace('wave', 'external-empty', { providers: notes });
    return { added: 0, existing: 0, providers: notes };
  }
  const byId = new Map();
  for (const t of found) {
    const prev = byId.get(t.id);
    if (!prev) byId.set(t.id, t);
    else byId.set(t.id, { ...prev, ...t, metrics: { ...(prev.metrics || {}), ...(t.metrics || {}) } });
  }
  const stats = Store.addWavePoolTracks(state, [...byId.values()], 'wave');
  if (stats.added || stats.existing) persist();
  trace('wave', 'external', { providers: notes, added: stats.added, existing: stats.existing });
  if ((stats.added || stats.existing) && queue.kind !== 'wave') buildWavePreview();
  return { ...stats, providers: notes };
}

function refreshWaveExternal({ force = false, wait = false } = {}) {
  const now = Date.now();
  const providers = waveExternalProviders();
  if (!providers.vk && !providers.yandex) return Promise.resolve({ skipped: true, added: 0, existing: 0 });
  if (!force && waveExternal.fetchedAt && now - waveExternal.fetchedAt < WAVE_EXTERNAL_TTL_MS) {
    return Promise.resolve({ skipped: true, added: 0, existing: 0 });
  }
  if (force && waveExternal.attemptedAt && now - waveExternal.attemptedAt < WAVE_EXTERNAL_RETRY_MS) {
    return Promise.resolve({ skipped: true, added: 0, existing: 0 });
  }
  if (waveExternal.busy) return wait ? waveExternal.busy : Promise.resolve({ busy: true });
  waveExternal.attemptedAt = now;
  const run = runWaveExternalFetch()
    .catch((e) => {
      trace('wave', 'external-error', { error: (e && e.message) || String(e) });
      return { added: 0, existing: 0, providers: [] };
    })
    .finally(() => {
      waveExternal.fetchedAt = Date.now();
      if (waveExternal.busy === run) waveExternal.busy = null;
    });
  waveExternal.busy = run;
  return wait ? run : Promise.resolve({ started: true });
}

function maybeReplenishWavePool() {
  const providers = waveExternalProviders();
  if (!providers.vk && !providers.yandex) return;
  if (waveExternal.busy) return;
  if (wavePoolUnseenCount() >= WAVE_POOL_MIN_UNSEEN) return;
  refreshWaveExternal({ force: true }).catch(() => {});
}

function waveSeedProviderId(track) {
  if (!track) return '';
  const id = String(track.id || '');
  if (id.startsWith('online:soundcloud:')) {
    return String(track.sourceKey || track.providerId || id.split(':')[2] || '');
  }
  const map = state.sourceMap && state.sourceMap[track.id];
  if (map && map.provider === 'soundcloud' && map.providerId) return String(map.providerId);
  if (track.source === 'soundcloud' && (track.sourceKey || track.providerId)) {
    return String(track.sourceKey || track.providerId);
  }
  return '';
}

function waveKnownIds(extraIds = []) {
  const known = new Set();
  for (const id of Object.keys(state.catalog || {})) known.add(id);
  for (const t of state.onlineFavorites || []) if (t && t.id) known.add(t.id);
  for (const m of Object.values(state.sourceMap || {})) {
    if (m && m.providerId && (m.provider === 'soundcloud' || m.provider === 'youtube')) {
      known.add(`online:${m.provider}:${m.providerId}`);
    }
  }
  for (const id of state.waveDisliked || []) known.add(String(id));
  for (const id of extraIds || []) if (id) known.add(String(id));
  return known;
}

function discoveryDurationOk(r, { minSec = 45, maxSec = 900 } = {}) {
  if (!r || !r.providerId) return false;
  if (r.preview === true) return false;
  const sec = Number(r.durationSec) || 0;
  if (!(sec >= minSec && sec <= maxSec)) return false;
  return !!(String(r.title || '').trim() && String(r.artist || '').trim());
}

function waveGenreQueries(data, limit = 2) {
  const affinity = buildAffinity(data || {});
  return [...affinity.genre.entries()]
    .filter(([id, value]) => VK_GENRE_QUERIES[id] && value > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([id]) => VK_GENRE_QUERIES[id]);
}

function withSoftTimeout(promise, ms, fallback) {
  let timer = null;
  return Promise.race([
    Promise.resolve(promise).catch(() => fallback),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(fallback), ms);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function waveCandidateFromSearch(r, source, weight) {
  const track = trackFromSearch(r);
  track.discovered = true;
  track.discoveredFrom = source;
  track.metrics = { ...(track.metrics || {}), recommended: source };
  track._waveWeight = weight;
  return track;
}

async function discoverForWave(excludeTracks = [], { limit = null } = {}) {
  const data = waveData();
  const mode = waveModeConfig();
  const filters = waveEffectiveFilter().effective;
  const ctx = waveContext();
  const baseWanted = limit !== null ? limit : Math.max(4, Math.min(10, 4 + Math.round(mode.novelty * 6)));
  // After a run of skips, surface fewer unfamiliar candidates so the wave can
  // settle on familiar ground; after completions, discovery opens back up.
  const wanted = Math.max(1, baseWanted - (ctx.skipStreak >= 3 ? 1 : 0));
  const ctxMood = moodForHour(ctx.hour);
  const skipDamp = ctx.skipStreak >= 2 ? Math.max(0.68, 1 - ctx.skipStreak * 0.07) : 1;
  const compBoost = ctx.recentCompletions >= 2 ? 1.08 : 1;
  const tuneDiscovery = (t) => {
    let w = Number(t._waveWeight) || 1;
    if (ctxMood && trackMoods(t).includes(ctxMood)) w *= 1.08;
    t._waveWeight = w * skipDamp * compBoost;
    return t;
  };
  let seeds = pickDiscoverySeeds(data, { count: 6, filters });
  if (!seeds.length) {
    // Tiny or fresh libraries have no favourite seeds yet: fall back to the
    // best available tracks with an artist name so discovery can still run.
    seeds = Object.values(data.tracks || {})
      .filter((t) => t && t.artist && !isPreviewTrack(t))
      .sort((a, b) => {
        const sa = state.waveStats[a.id] || {};
        const sb = state.waveStats[b.id] || {};
        return (Number(sb.lastPlayedAt) || 0) - (Number(sa.lastPlayedAt) || 0) || String(a.id).localeCompare(String(b.id));
      })
      .slice(0, 6);
  }
  if (!seeds.length) return [];
  const known = waveKnownIds((excludeTracks || []).map((t) => t && t.id));
  const affinity = buildAffinity(data);
  const artistCandidates = [];
  const relatedCandidates = [];
  const jobs = [];

  // 1) SoundCloud related graph: a real "radio" from SoundCloud favorites,
  //    cached matches and tracks already playing in the wave.
  const relatedSeeds = [];
  const addRelatedSeed = (pid, artist) => {
    const id = String(pid || '').replace(/[^0-9]/g, '');
    if (!id || relatedSeeds.some((s) => s.id === id)) return;
    relatedSeeds.push({ id, artist: artist || '' });
  };
  for (const t of seeds) {
    if (relatedSeeds.length >= 3) break;
    const pid = waveSeedProviderId(t);
    if (pid) addRelatedSeed(pid, t.artist);
  }
  for (const t of excludeTracks || []) {
    if (relatedSeeds.length >= 3) break;
    if (t && t.source === 'soundcloud') addRelatedSeed(t.sourceKey || t.providerId, t.artist);
  }
  for (const s of relatedSeeds) {
    jobs.push(
      withSoftTimeout(api.scRelated(s.id, 20), 7000, []).then((list) => {
        for (const r of list || []) {
          if (!discoveryDurationOk(r)) continue;
          const t = waveCandidateFromSearch(r, 'soundcloud-related', 1.6);
          if (!matchesWaveFilters(t, filters)) continue;
          if (known.has(t.id) || wasWaveSeen(t.id)) continue;
          const aff = affinity.artist.get(String(r.artist || '').trim().toLowerCase()) || 0;
          const seedMatch = s.artist && artistScore(s.artist, r.artist) >= 0.55 ? 1.1 : 0;
          t._waveWeight = 1.6 + Math.max(0, aff) + seedMatch;
          relatedCandidates.push(t);
        }
      })
    );
  }

  // 2) Artist searches: new tracks by the strongest seed artists.
  const artistSeeds = seeds.filter((t) => t && t.artist).slice(0, 3);
  for (const seed of artistSeeds) {
    jobs.push(
      withSoftTimeout(api.scSearch(seed.artist, 20), 7000, []).then((list) => {
        let taken = 0;
        const seedAff = affinity.artist.get(String(seed.artist).trim().toLowerCase()) || 0;
        for (const r of list || []) {
          if (taken >= 4) break;
          if (!discoveryDurationOk(r)) continue;
          if (artistScore(seed.artist, r.artist) < 0.55) continue;
          const t = waveCandidateFromSearch(r, 'soundcloud-artist', 2.2);
          if (!matchesWaveFilters(t, filters)) continue;
          if (known.has(t.id) || wasWaveSeen(t.id)) continue;
          t._waveWeight = 2.2 + Math.max(0, seedAff) * 0.5 - taken * 0.35;
          artistCandidates.push(t);
          taken++;
        }
      })
    );
  }

  // 3) Genre exploration from the library's strongest genres.
  const genreQueries = waveGenreQueries(data, 2);
  for (const genreQuery of genreQueries) {
    jobs.push(
      withSoftTimeout(api.scSearch(genreQuery, 25), 7000, []).then((list) => {
        let taken = 0;
        for (const r of list || []) {
          if (taken >= 5) break;
          if (!discoveryDurationOk(r, { minSec: 60, maxSec: 900 })) continue;
          const t = waveCandidateFromSearch(r, 'soundcloud-genre', 1.1);
          if (!matchesWaveFilters(t, filters)) continue;
          if (known.has(t.id) || wasWaveSeen(t.id)) continue;
          const aff = affinity.artist.get(String(r.artist || '').trim().toLowerCase()) || 0;
          t._waveWeight = 1.1 + Math.max(0, aff) * 0.6;
          artistCandidates.push(t);
          taken++;
        }
      })
    );
  }

  if (jobs.length) await Promise.allSettled(jobs);

  // 4) YouTube fallback when SoundCloud returned less than the mode wants:
  // search the top seed artist and the top genre in parallel so a blocked or
  // thin SoundCloud graph never starves external discovery.
  if (artistCandidates.length + relatedCandidates.length < wanted) {
    const ytJobs = [];
    if (artistSeeds[0]) ytJobs.push({ query: artistSeeds[0].artist, artist: artistSeeds[0].artist, max: 3 });
    if (genreQueries[0]) ytJobs.push({ query: genreQueries[0], artist: '', max: 2 });
    if (ytJobs.length) {
      try {
        const lists = await Promise.all(
          ytJobs.map((job) => withSoftTimeout(api.ytSearch(job.query, 12), 7000, []))
        );
        ytJobs.forEach((job, qi) => {
          let taken = 0;
          for (const r of lists[qi] || []) {
            if (taken >= job.max) break;
            if (!discoveryDurationOk(r)) continue;
            if (job.artist && artistScore(job.artist, r.artist || r.title) < 0.5) continue;
            const t = waveCandidateFromSearch(r, 'youtube-search', 1.0);
            if (!matchesWaveFilters(t, filters)) continue;
            if (known.has(t.id) || wasWaveSeen(t.id)) continue;
            t._waveWeight = 1.0 - taken * 0.1;
            artistCandidates.push(t);
            taken++;
          }
        });
      } catch {
        // Both providers failed: keep the local wave going.
      }
    }
  }

  const merged = [...artistCandidates, ...relatedCandidates]
    .map(tuneDiscovery)
    .sort((a, b) => (b._waveWeight || 0) - (a._waveWeight || 0));
  const picked = [];
  const seenIds = new Set();
  const seenNames = new Set();
  const artistCounts = new Map();
  for (const t of merged) {
    if (picked.length >= wanted) break;
    if (seenIds.has(t.id) || known.has(t.id) || wasWaveSeen(t.id)) continue;
    const artist = String(t.artist || '').trim().toLowerCase();
    const nameKey = `${artist}|${String(t.title || '').trim().toLowerCase()}`;
    if (seenNames.has(nameKey)) continue;
    if ((artistCounts.get(artist) || 0) >= 2) continue;
    seenIds.add(t.id);
    seenNames.add(nameKey);
    artistCounts.set(artist, (artistCounts.get(artist) || 0) + 1);
    picked.push(t);
  }
  for (let i = picked.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [picked[i], picked[j]] = [picked[j], picked[i]];
  }
  for (const t of picked) markWaveSeen([t.id]);
  return picked.map((t) => {
    const { _waveWeight, ...clean } = t;
    return clean;
  });
}

function waveHintText() {
  const providers = waveExternalProviders();
  const mode = waveModeConfig();
  const ext = [providers.vk ? 'VK' : '', providers.yandex ? 'Яндекс' : ''].filter(Boolean);
  const seed = activeWaveSeed();
  const seedLine = seed ? `${waveSeedLabel(seed, waveData())}. ` : '';
  const base = `${seedLine}Бесконечная (${mode.label.toLowerCase()}: ${mode.hint}): избранное, история, похожие треки из SoundCloud`;
  const active = waveActiveFilterLabels();
  const filterLine = active.length ? ` Фильтр: ${active.join(', ')}.` : '';
  const { dropped } = waveEffectiveFilter();
  const relaxLine = dropped.length ? ` Слишком строго — смягчено: ${waveRelaxLabel(dropped)}.` : '';
  if (ext.length) {
    return `${base} и рекомендации ${ext.join(' + ')}.${filterLine}${relaxLine} ♥ — нравится, ⊘ — не показывать.`;
  }
  return `${base}.${filterLine}${relaxLine} Подключи VK или Яндекс в настройках — подтянутся их рекомендации. ♥ — нравится, ⊘ — не показывать.`;
}

function renderWaveSeedBar() {
  const bar = $('waveSeedBar');
  if (!bar) return;
  const seed = activeWaveSeed();
  const label = seed ? waveSeedLabel(seed, waveData()) : '';
  if (!label) {
    bar.hidden = true;
    return;
  }
  const el = $('waveSeedLabel');
  if (el) el.textContent = label;
  bar.hidden = false;
}

/**
 * Start an ARGUS-style seed wave from a track, artist, album or playlist.
 * The seed steers candidate weights and fills most of the queue; for a track
 * seed the track itself becomes the first item in the queue.
 */
function startWaveFromSeed(seed, { play = true, silent = false } = {}) {
  const s = normalizeWaveSeed(seed, waveData());
  if (!s) {
    toast('Не понял, от чего строить волну', 1600);
    return false;
  }
  state.waveSeed = s;
  persist();
  queue = { tracks: [], index: -1, kind: 'wave' };
  const avoid = recentPlayedIds(3)[0] || null;
  const batch = withSeedTrackFirst(newWaveBatch(24, recentPlayedIds(), avoid), s);
  if (!batch.length) {
    waveQueue = [];
    renderWave();
    toast('Нет треков для волны от этого семени', 2000);
    return false;
  }
  waveQueue = batch;
  renderWave();
  if (!silent) toast(waveSeedLabel(s, waveData()), 1900);
  if (!play) {
    prewarmWavePreviewSoon(60);
    return true;
  }
  queue.tracks = waveQueue.slice();
  playQueue(0, { userGesture: true });
  ensureWaveQueue();
  topUpWaveDiscovery();
  maybeReplenishWavePool();
  return true;
}

function clearWaveSeed({ silent = false } = {}) {
  if (!state.waveSeed) return;
  state.waveSeed = null;
  persist();
  if (!silent) toast('Волна снова общая', 1500);
  if (queue.kind === 'wave' && currentTrack) {
    rebalanceWaveFuture();
    renderWave();
  } else {
    waveQueue = newWaveBatch(20, recentPlayedIds());
    renderWave();
    prewarmWavePreviewSoon(150);
  }
}

function startWaveFromCurrent(kind = 'track') {
  if (!currentTrack) {
    toast('Сейчас ничего не играет', 1500);
    return;
  }
  const m = currentTrack.metrics || {};
  let seed = null;
  if (kind === 'artist') {
    seed = {
      kind: 'artist',
      artist: currentTrack.artist,
      artistId: m.vkArtistId || m.yandexArtistId || m.artistId || '',
    };
  } else if (kind === 'album') {
    if (!String(currentTrack.album || '').trim()) {
      toast('У трека не указан альбом', 1700);
      return;
    }
    seed = {
      kind: 'album',
      album: currentTrack.album,
      artist: currentTrack.artist,
      albumId: m.yandexAlbumId || m.vkAlbumId || '',
    };
  } else {
    seed = { kind: 'track', trackId: currentTrack.id };
  }
  if (startWaveFromSeed(seed, { play: true, silent: kind !== 'track' })) {
    if (!$('npSheet').hidden) closeNowPlaying();
  }
}

function waveEmptyHint() {
  const map = waveTracksMap();
  const all = Object.values(map).filter((t) => t && typeof t === 'object');
  if (all.length && !all.some((t) => !isPreviewTrack(t))) {
    return `В каталоге только отрывки короче ${Math.round(MIN_WAVE_DURATION_MS / 1000)} с — добавь полные треки или подключи VK/Яндекс.`;
  }
  if (!all.length) {
    return 'Каталог пуст: добавь треки в избранное, найди их в поиске или импортируй плейлисты в настройках.';
  }
  return 'Волна собирается — нажми «Включить волну» ещё раз.';
}

function updateWaveModeButtons() {
  const key = waveModeKey();
  document.querySelectorAll('[data-wave-mode]').forEach((btn) => {
    const active = btn.dataset.waveMode === key;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
}

function setWaveFiltersOpen(open) {
  const panel = $('waveFiltersPanel');
  const btn = $('waveFiltersToggle');
  if (!panel) return;
  const next = !!open;
  panel.hidden = !next;
  if (btn) {
    btn.setAttribute('aria-expanded', next ? 'true' : 'false');
    btn.classList.toggle('open', next);
  }
}

function updateWaveControls() {
  updateWaveModeButtons();
  const filters = waveFilters();
  document.querySelectorAll('[data-wave-lang]').forEach((btn) => {
    const active = btn.dataset.waveLang === filters.language;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
  const toggleList = (selector, attr, selected) => {
    document.querySelectorAll(selector).forEach((btn) => {
      const active = selected.includes(btn.dataset[attr]);
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  };
  toggleList('[data-wave-genre]', 'waveGenre', filters.genres);
  toggleList('[data-wave-mood]', 'waveMood', filters.moods);
  toggleList('[data-wave-era]', 'waveEra', filters.eras);
  const flagState = {
    hideExplicit: filters.hideExplicit,
    hideRemixes: filters.hideRemixes,
    maxDuration: filters.maxDurationMin > 0,
  };
  document.querySelectorAll('[data-wave-filter]').forEach((btn) => {
    const active = !!flagState[btn.dataset.waveFilter];
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
  document.querySelectorAll('[data-wave-source]').forEach((btn) => {
    const src = btn.dataset.waveSource;
    const active = src === 'all' ? filters.sources.length === 0 : filters.sources.includes(src);
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
  const count = waveActiveFilterCount(filters);
  const badge = $('waveFiltersCount');
  if (badge) {
    badge.textContent = String(count);
    badge.hidden = count === 0;
  }
  const reset = $('waveFiltersReset');
  if (reset) reset.hidden = count === 0;
}

function rebalanceWaveAfterFilterChange() {
  if (queue.kind !== 'wave' || !currentTrack || queue.index < 0) return;
  const filters = waveEffectiveFilter().effective;
  const head = queue.tracks.slice(0, queue.index + 1);
  const headIds = new Set(head.map((t) => t && t.id));
  const filteredFuture = queue.tracks
    .slice(queue.index + 1)
    .filter((t) => t && !headIds.has(t.id) && matchesWaveFilters(t, filters));
  const futureIds = new Set(filteredFuture.map((t) => t.id));
  // Exclude the whole live queue: a filter change must not inject a track that
  // is already waiting further down the wave.
  const exclude = [...new Set(queue.tracks.map((t) => t && t.id).filter(Boolean))];
  const fresh = newWaveBatch(12, exclude).filter((t) => !headIds.has(t.id) && !futureIds.has(t.id));
  const anchor = head.length ? head[head.length - 1] : currentTrack || null;
  const orderedFresh = fresh.length > 1 ? smoothWaveSequence(fresh, { anchor, lookahead: 6 }) : fresh;
  queue.tracks = head.concat(orderedFresh, filteredFuture);
  waveQueue = queue.tracks;
  renderWave();
  prefetchNext();
}

function applyWaveFilterChange(message) {
  persist();
  updateWaveControls();
  if (queue.kind === 'wave' && currentTrack) {
    rebalanceWaveAfterFilterChange();
  } else {
    waveQueue = withSeedTrackFirst(newWaveBatch(20, recentPlayedIds()));
    renderWave();
    prewarmWavePreviewSoon(150);
  }
  if (message) toast(message, 1600);
  maybeReplenishWavePool();
}

function setWaveLanguage(lang) {
  const next = normalizeWaveFilters({ language: lang }).language;
  if (waveFilters().language === next) return;
  state.config.waveLang = next;
  applyWaveFilterChange(`Волна: ${next === 'any' ? 'любой язык' : WAVE_LANGUAGE_LABELS[next] || next}`);
}

function toggleWaveKeyList(storeKey, key, labels, kindLabel) {
  if (!labels[key]) return;
  const list = Array.isArray(state.config[storeKey]) ? state.config[storeKey].slice() : [];
  const idx = list.indexOf(key);
  if (idx >= 0) list.splice(idx, 1);
  else list.push(key);
  state.config[storeKey] = list;
  const text = list.length ? list.map((k) => labels[k] || k).join(', ') : 'любой';
  applyWaveFilterChange(`${kindLabel}: ${text}`);
}

function toggleWaveGenre(genre) {
  toggleWaveKeyList('waveGenres', genre, WAVE_GENRE_LABELS, 'Жанр');
}

function toggleWaveMood(mood) {
  toggleWaveKeyList('waveMoods', mood, WAVE_MOOD_LABELS, 'Настроение');
}

function toggleWaveEra(era) {
  toggleWaveKeyList('waveEras', era, WAVE_ERA_LABELS, 'Год');
}

function resetWaveFilters() {
  const c = state.config;
  const had = waveActiveFilterCount() > 0;
  c.waveLang = 'any';
  c.waveGenres = [];
  c.waveMoods = [];
  c.waveEras = [];
  c.waveHideExplicit = false;
  c.waveHideRemixes = false;
  c.waveMaxDuration = false;
  c.waveSources = [];
  if (!had) {
    updateWaveControls();
    return;
  }
  applyWaveFilterChange('Фильтры волны сброшены');
}

function toggleWaveFilter(key) {
  const flags = {
    hideExplicit: ['waveHideExplicit', 'Без мата'],
    hideRemixes: ['waveHideRemixes', 'Без ремиксов'],
    maxDuration: ['waveMaxDuration', 'До 10 мин'],
  };
  const entry = flags[key];
  if (!entry) return;
  state.config[entry[0]] = !state.config[entry[0]];
  applyWaveFilterChange(`${entry[1]}: ${state.config[entry[0]] ? 'вкл' : 'выкл'}`);
}

function toggleWaveSource(src) {
  const allowed = ['vk', 'yandex', 'soundcloud', 'youtube'];
  if (src === 'all') {
    if (!Array.isArray(state.config.waveSources) || !state.config.waveSources.length) return;
    state.config.waveSources = [];
    applyWaveFilterChange('Волна: все источники');
    return;
  }
  if (!allowed.includes(src)) return;
  const list = Array.isArray(state.config.waveSources) ? state.config.waveSources.slice() : [];
  const idx = list.indexOf(src);
  if (idx >= 0) list.splice(idx, 1);
  else list.push(src);
  state.config.waveSources = list;
  const labels = waveActiveFilterLabels();
  applyWaveFilterChange(labels.length ? `Волна: ${labels.join(', ')}` : 'Волна: все источники');
}

function setWaveMode(mode) {
  if (!WAVE_MODES[mode]) return;
  state.config.waveMode = mode;
  persist();
  updateWaveControls();
  if (queue.kind === 'wave' && currentTrack) {
    rebalanceWaveFuture();
    renderWave();
  } else {
    waveQueue = withSeedTrackFirst(newWaveBatch(20, recentPlayedIds()));
    renderWave();
    prewarmWavePreviewSoon(150);
  }
  toast(`Волна: ${WAVE_MODES[mode].label.toLowerCase()} — ${WAVE_MODES[mode].hint}`, 2200);
}

function buildWavePreview(count = 20) {
  if (queue.kind !== 'wave' || !queue.tracks.length) {
    waveQueue = withSeedTrackFirst(newWaveBatch(count, recentPlayedIds()));
  }
  updateWaveControls();
  if (queue.kind !== 'wave' || !queue.tracks.length) prewarmWavePreviewSoon(200);
  if (!$('waveHint')) return;
  $('waveHint').textContent = waveQueue.length ? waveHintText() : waveEmptyHint();
  renderWave();
}

function renderWave() {
  if (!$('waveList')) return;
  updateWaveControls();
  renderWaveSeedBar();
  const list = queue.kind === 'wave' && queue.tracks.length ? queue.tracks : waveQueue;
  const hint = $('waveHint');
  if (hint) {
    hint.textContent = list.length ? waveHintText() : waveEmptyHint();
  }
  $('waveList').innerHTML = list
    .map((t, i) => {
      const cur = queue.kind === 'wave' && !!currentTrack && t.id === currentTrack.id;
      return rowHtml(t, i, { current: cur, durationSec: (t.durationMs || 0) / 1000, dislike: true, seed: true });
    })
    .join('');
  highlightCurrent();
  const active = queue.kind === 'wave' && !!currentTrack;
  $('wavePlay').textContent = active ? (player.paused ? 'Продолжить волну' : 'Играет') : 'Включить волну';
  $('wavePlay').disabled = !list.length;
}

/**
 * Rewrite the future part of an active wave after a feedback signal (skip,
 * like, dislike, mode switch), keeping current track and the already
 * prefetched next one untouched.
 */
function rebalanceWaveFuture() {
  if (queue.kind !== 'wave' || queue.index < 0 || !queue.tracks.length) return;
  const keep = Math.min(queue.tracks.length, queue.index + 2);
  const head = queue.tracks.slice(0, keep);
  const headIds = new Set(head.map((t) => t.id));
  // Знакомое rebuilds the whole tail from the local library; Баланс/Новое keep
  // already discovered online tracks so switching mode does not churn them.
  const keepDiscovered = waveModeKey() !== 'familiar';
  const keepFuture = queue.tracks
    .slice(keep)
    .filter((t) => t && (keepDiscovered ? t.discovered : false) && !headIds.has(t.id));
  const keepFutureIds = new Set(keepFuture.map((t) => t.id));
  // Exclude every track already present in the queue so recalibration never
  // duplicates a row that is already queued ahead of or behind the listener.
  const exclude = [...new Set(queue.tracks.map((t) => t && t.id).filter(Boolean))];
  const fresh = exclude.length
    ? newWaveBatch(12, exclude).filter((t) => !headIds.has(t.id) && !keepFutureIds.has(t.id))
    : [];
  if (!fresh.length && !keepFuture.length && queue.tracks.length > keep) return;
  const anchor = head.length ? head[head.length - 1] : currentTrack || null;
  const orderedFresh = fresh.length > 1 ? smoothWaveSequence(fresh, { anchor, lookahead: 6 }) : fresh;
  queue.tracks = head.concat(orderedFresh, keepFuture);
  waveQueue = queue.tracks;
  renderWave();
  prefetchNext();
}

let waveDiscoveryPromise = null;
async function topUpWaveDiscovery() {
  if (queue.kind !== 'wave' || !queue.tracks.length) return [];
  if (waveDiscoveryPromise) return waveDiscoveryPromise;
  waveDiscoveryPromise = (async () => {
    try {
      const discovered = await discoverForWave(queue.tracks.slice()).catch(() => []);
      if (queue.kind !== 'wave' || !discovered.length) return [];
      const seen = new Set(queue.tracks.map((t) => t.id));
      const picked = discovered.filter((t) => t && !seen.has(t.id));
      if (!picked.length) return [];
      const baseIndex = Math.max(0, queue.index);
      const anchorTrack = queue.tracks[baseIndex] || currentTrack || null;
      const orderedPicked = picked.length > 1 ? smoothWaveSequence(picked, { anchor: anchorTrack, lookahead: 4 }) : picked;
      const tailLen = Math.max(1, queue.tracks.length - (baseIndex + 1));
      const gap = Math.max(1, Math.floor(tailLen / (picked.length + 1)));
      let offset = Math.max(baseIndex + 1, baseIndex + 2);
      let added = 0;
      for (const t of orderedPicked) {
        if (seen.has(t.id)) continue;
        const pos = Math.min(queue.tracks.length, Math.max(baseIndex + 1, offset));
        queue.tracks.splice(pos, 0, t);
        seen.add(t.id);
        added++;
        offset = pos + 1 + gap;
      }
      if (added) {
        waveQueue = queue.tracks;
        renderWave();
        prefetchNext();
      }
      return picked.slice(0, added);
    } finally {
      waveDiscoveryPromise = null;
    }
  })();
  return waveDiscoveryPromise;
}

/** Emergency endless source: last-resort tracks from the engine. */
function waveEmergencyTracks(count, exclude = [], avoid = null) {
  const ids = buildEmergencyWave(waveData(), {
    count,
    now: Date.now(),
    exclude,
    avoid,
    mode: waveModeKey(),
  });
  const map = waveTracksMap();
  const batch = ids.map((id) => map[id]).filter(Boolean).map((t) => ({ ...t }));
  if (batch.length) noteWaveShown(batch);
  return batch;
}

/**
 * Append a local wave batch synchronously. Guarantees at least one new queue
 * entry as long as the wave has any playable material:
 *  1) weighted ARGUS/VK engine with fresh candidates + rotation fallback;
 *  2) emergency pass ignoring seed lock, dislikes and filters;
 *  3) replay the least recently used tracks (duplicates allowed) so a one-track
 *     or seed-only catalog can never end the wave.
 */
function appendWaveBatchLocally(count = WAVE_EXTEND_BATCH) {
  if (queue.kind !== 'wave' || !queue.tracks.length) return 0;
  const existing = queue.tracks.slice();
  const startLen = existing.length;
  const seen = new Set(existing.map((t) => t && t.id).filter(Boolean));
  const queueIds = [...seen];
  const lastId = existing.length ? existing[existing.length - 1].id : null;
  const avoid = lastId || recentPlayedIds(3)[0] || null;
  const exclude = [...new Set([...queueIds, ...recentPlayedIds(6)])];
  let added = 0;
  const pushUnique = (batch) => {
    let n = 0;
    for (const t of batch || []) {
      if (!t || !t.id || seen.has(t.id)) continue;
      queue.tracks.push({ ...t });
      seen.add(t.id);
      added++;
      n++;
      if (added >= count) break;
    }
    return n;
  };
  pushUnique(newWaveBatch(count, exclude, avoid));
  if (!added) pushUnique(waveEmergencyTracks(count, exclude, avoid));
  if (!added) {
    const batch = waveEmergencyTracks(count, [], avoid);
    pushUnique(batch);
    if (!added) {
      // Everything in the library is already queued: replay the emergency
      // picks as duplicates rather than ending playback.
      for (const t of batch) {
        queue.tracks.push({ ...t });
        added++;
        if (added >= count) break;
      }
    }
  }
  if (!added) {
    // Catalog map is empty (e.g. online-only queue): cycle the existing queue.
    const base = existing.slice(Math.max(0, queue.index >= 0 ? queue.index : 0));
    const pool = base.length ? base : existing;
    for (let i = 0; i < count && pool.length; i++) {
      queue.tracks.push({ ...pool[i % pool.length] });
      added++;
    }
  }
  if (added && queue.tracks.length - startLen > 1) {
    // Flow pass on the freshly appended tail: smooth handoff from the previous
    // row and alternate artists without dropping or duplicating any pick.
    const anchorTrack = queue.tracks[startLen - 1] || currentTrack || null;
    const segment = queue.tracks.slice(startLen);
    const ordered = smoothWaveSequence(segment, { anchor: anchorTrack, lookahead: 6 });
    queue.tracks.splice(startLen, segment.length, ...ordered);
  }
  if (added) {
    waveQueue = queue.tracks;
    renderWave();
    prefetchNext();
  }
  return added;
}

/**
 * Keep the wave endless: maintain a deep local look-ahead buffer synchronously
 * and kick VK/Yandex/SoundCloud discovery in the background. Never blocks
 * playback on the network.
 */
function ensureWaveQueue(force = false) {
  if (queue.kind !== 'wave' || !queue.tracks.length) return Promise.resolve(0);
  const ahead = queue.tracks.length - queue.index;
  if (!force && ahead > WAVE_BUFFER_TARGET) return Promise.resolve(0);
  let added = 0;
  if (force || ahead <= WAVE_BUFFER_TARGET) {
    const want = Math.max(WAVE_EXTEND_BATCH, WAVE_BUFFER_TARGET - ahead + 6);
    added = appendWaveBatchLocally(want);
  }
  if (queue.kind === 'wave' && queue.tracks.length - queue.index < WAVE_DISCOVERY_MIN_AHEAD) {
    topUpWaveDiscovery().catch(() => {});
  }
  maybeReplenishWavePool();
  return Promise.resolve(added);
}

async function playWaveFrom(index = 0, { userGesture = false } = {}) {
  if (queue.kind !== 'wave') {
    if (!waveQueue.length) buildWavePreview();
    if (!waveQueue.length) {
      toast('Каталог пуст — добавь треки или импортируй плейлисты');
      return;
    }
    queue = { tracks: waveQueue.slice(), index: -1, kind: 'wave' };
  }
  await playQueue(index, { userGesture });
  ensureWaveQueue();
  topUpWaveDiscovery();
  maybeReplenishWavePool();
}

function refreshWaveStart() {
  queue = { tracks: [], index: -1, kind: 'wave' };
  const avoid = recentPlayedIds(3)[0] || null;
  waveQueue = withSeedTrackFirst(newWaveBatch(20, recentPlayedIds(3), avoid));
  if (!waveQueue.length) {
    buildWavePreview();
    if (!waveQueue.length) return;
    queue.tracks = waveQueue.slice();
    playQueue(0, { userGesture: true });
    ensureWaveQueue();
    topUpWaveDiscovery();
    maybeReplenishWavePool();
    return;
  }
  renderWave();
  queue.tracks = waveQueue.slice();
  playQueue(0, { userGesture: true });
  ensureWaveQueue();
  topUpWaveDiscovery();
  maybeReplenishWavePool();
}

async function dislikeTrack(track, { silent = false } = {}) {
  if (!track || !track.id) return;
  const id = String(track.id);
  if (!Array.isArray(state.waveDisliked)) state.waveDisliked = [];
  const already = state.waveDisliked.includes(id);
  if (already) {
    state.waveDisliked = state.waveDisliked.filter((x) => x !== id);
    const st = state.waveStats[id];
    if (st) {
      st.lastUnlikedAt = 0;
      state.waveStats[id] = st;
    }
    persist();
    if (!silent) toast('Вернули в волну', 1500);
    renderWave();
    updateNowPlayingUI();
    return;
  }
  state.waveDisliked.unshift(id);
  pushRotorFeedback('unlike', track, 0);
  if (state.waveDisliked.length > 500) state.waveDisliked.length = 500;
  Store.bumpStats(state, id, 'dislikes');
  const st = state.waveStats[id] || { plays: 0, completions: 0, skips: 0, dislikes: 0, lastPlayedAt: 0 };
  st.lastUnlikedAt = Date.now();
  state.waveStats[id] = st;
  noteWaveModelFeedback(track, 'dislike');
  // A track the listener explicitly banned cannot stay the seed of the wave.
  if (state.waveSeed && state.waveSeed.kind === 'track' && String(state.waveSeed.trackId) === id) {
    state.waveSeed = null;
    renderWaveSeedBar();
  }
  persist();
  if (!silent) toast('Больше не появится в волне', 1700);
  updateNowPlayingUI();
  const wasCurrentWave = queue.kind === 'wave' && !!currentTrack && currentTrack.id === id;
  if (wasCurrentWave) {
    // Skip first so the wave keeps playing; advance() recalibrates the future
    // using the dislike that was just recorded.
    await advance(1);
    const qi = queue.tracks.findIndex((t) => t && t.id === id);
    if (qi >= 0) {
      queue.tracks.splice(qi, 1);
      if (qi < queue.index) queue.index--;
      else if (qi === queue.index) queue.index = Math.max(-1, qi - 1);
    }
    waveQueue = queue.tracks;
    persist();
    renderWave();
    updateNowPlayingUI();
    return;
  }
  if (queue.kind === 'wave') {
    const qi = queue.tracks.findIndex((t) => t && t.id === id);
    if (qi >= 0) {
      queue.tracks.splice(qi, 1);
      if (qi < queue.index) queue.index--;
      else if (qi === queue.index) queue.index = Math.max(-1, qi - 1);
    }
    waveQueue = queue.tracks;
  } else {
    waveQueue = waveQueue.filter((t) => t && t.id !== id);
  }
  persist();
  renderWave();
  if (queue.kind === 'wave' && currentTrack) rebalanceWaveFuture();
  updateNowPlayingUI();
}

/* ------------------------------------------------------------------ */
/*  Rendering: rows                                                    */
/* ------------------------------------------------------------------ */
function coverHtml(cover, cls = '') {
  if (cover) {
    return `<div class="cover ${cls}" style="background-image:url('${cssUrl(cover)}')"></div>`;
  }
  return `<div class="cover ${cls}">\u266A</div>`;
}

function rowHtml(track, idx, { current = false, durationSec = null, cover = null, deletable = false, removable = false, dislike = false, seed = false, exportable = false, addpl = true } = {}) {
  const dur = durationSec !== null ? durationSec : (track.durationMs || 0) / 1000;
  const fav = Store.isFavorite(state, track.id);
  const exportBtn = exportable
    ? `<button class="icon-btn" data-act="export" data-idx="${idx}" aria-label="Сохранить в Файлы" title="Сохранить в Файлы"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11 4h2v9.2l3.3-3.3 1.4 1.4-5.7 5.7-5.7-5.7 1.4-1.4L11 13.2V4zm-6 14h14v2H5v-2z"/></svg></button>`
    : '';
  const delBtn = deletable
    ? `<button class="icon-btn del" data-act="del" data-idx="${idx}" aria-label="Удалить трек" title="Удалить трек"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 3h6l1 2h4v2H4V5h4l1-2zM6 9h12l-1 12H7L6 9zm4 2h1.5v8H10zm3 0h1.5v8H13z"/></svg></button>`
    : '';
  const removeBtn = removable
    ? `<button class="icon-btn del" data-act="removeFromPlaylist" data-idx="${idx}" aria-label="Убрать из плейлиста" title="Убрать из плейлиста"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 11h14v2H5z"/></svg></button>`
    : '';
  const seedBtn = seed
    ? `<button class="icon-btn wave-seed-btn" data-act="waveSeed" data-idx="${idx}" aria-label="Волна от этого трека" title="Волна от этого трека"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2.5 12c2.3-4.6 5.7-6.9 9.5-6.9s7.2 2.3 9.5 6.9c-2.3 4.6-5.7 6.9-9.5 6.9S4.8 16.6 2.5 12zm9.5-3.4a3.4 3.4 0 1 0 0 6.8 3.4 3.4 0 0 0 0-6.8zm0 2a1.4 1.4 0 1 1 0 2.8 1.4 1.4 0 0 1 0-2.8z"/></svg></button>`
    : '';
  const dislikeBtn = dislike
    ? `<button class="icon-btn dislike" data-act="dislike" data-idx="${idx}" aria-label="Не нравится" title="Не нравится — больше не показывать в волне"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm3.5 13.1-1.4 1.4L12 14.4l-2.1 2.1-1.4-1.4 2.1-2.1-2.1-2.1 1.4-1.4L12 11.6l2.1-2.1 1.4 1.4-2.1 2.1 2.1 2.1z"/></svg></button>`
    : '';
  const addplBtn = addpl
    ? `<button class="icon-btn pl-add" data-act="addpl" data-idx="${idx}" aria-label="Добавить в плейлист" title="В плейлист"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h10v2H4zm0 6h10v2H4zm0 6h7v2H4zm13-6h2v3h3v2h-3v3h-2v-3h-3v-2h3z"/></svg></button>`
    : '';
  const actions = `${exportBtn}${delBtn}${removeBtn}${seedBtn}${dislikeBtn}${addplBtn}<button class="icon-btn${fav ? ' fav' : ''}" data-act="fav" data-idx="${idx}" aria-label="В избранное">${fav ? '\u2665' : '\u2661'}</button>`;
  return `<div class="row-item${current ? ' current' : ''}" data-idx="${idx}" data-track-id="${esc(track.id)}" data-track-source="${esc(track.source || '')}" data-track-online="${isOnlineTrack(track) ? '1' : '0'}">
    ${coverHtml(cover !== null ? cover : track.cover)}
    <div class="meta">
      <div class="t-title">${esc(track.title || 'Без названия')}</div>
      <div class="t-sub"><span class="src-tags">${badgeHtml(rowSourceBadges(track))}</span><span class="t-artist" data-act="artist" data-artist="${esc(track.artist || '')}" title="Найти исполнителя">${esc(track.artist || '')}</span></div>
    </div>
    ${dur > 0 ? `<div class="t-dur">${fmtTime(dur)}</div>` : ''}
    <div class="row-acts">${actions}</div>
  </div>`;
}

/* ------------------------------------------------------------------ */
/*  Search (SoundCloud + YouTube in parallel, interleaved like Windows) */
/* ------------------------------------------------------------------ */
function searchHintText() {
  if (!proxyEnabled()) {
    return 'Прокси выключен: поиск и звук идут напрямую через VPN — YouTube/Invidious. SoundCloud напрямую недоступен; треки каталога ищутся в YouTube.';
  }
  return 'Поиск сразу по SoundCloud и YouTube. Тап по треку — играть, ♥ — в избранное.';
}

function renderSearch() {
  if (!searchResults.length) {
    $('searchResults').innerHTML = '';
    return;
  }
  $('searchResults').innerHTML = searchResults.map((t, i) => rowHtml(t, i)).join('');
  highlightCurrent();
}

function applySearchView({ query, soundcloud = [], youtube = [], errors = {}, cached = false, ms = 0, final = true }) {
  const normalize = (list) =>
    (Array.isArray(list) ? list : [])
      .map((t) => (t && /^online:(soundcloud|youtube):/.test(String(t.id || '')) ? t : trackFromSearch(t)))
      .filter((t) => t && t.sourceKey && !t.preview);
  const scTracks = normalize(soundcloud);
  const ytTracks = normalize(youtube);
  searchResult = { query, soundcloud: scTracks, youtube: ytTracks, errors, cached, ms };
  searchResults = interleaveResults(scTracks, ytTracks);
  renderSearch();
  if (!final) {
    $('searchHint').textContent = `Ищу… уже найдено: SoundCloud ${scTracks.length}, YouTube ${ytTracks.length}`;
    return;
  }
  if (searchResults.length) {
    const timing = cached ? 'из кэша' : `за ${ms} мс`;
    $('searchHint').textContent =
      `SoundCloud ${scTracks.length} · YouTube ${ytTracks.length} · ${timing}. Тап — играть, ♥ — в избранное.`;
    setNet(true);
    // Pre-create/cue the persistent hidden iframe for the top YouTube result
    // while the user reads the list; tapping it then posts playVideo at once.
    const topYt = searchResults.find((t) => t.source === 'youtube' && t.sourceKey);
    if (topYt) {
      trace('prefetch', 'prewarm-embed', { track: topYt.id, videoId: topYt.sourceKey });
      player.prewarmYouTube(topYt.sourceKey, topYt, { liked: Store.isFavorite(state, topYt.id) });
    }
    // Warm the first result when nothing is playing so the first tap starts
    // immediately; never steal the prefetch slots of an active queue.
    if (!currentTrack && searchResults[0] && !prefetchHas(searchResults[0].id) && !prefetching.has(searchResults[0].id)) {
      const first = searchResults[0];
      prefetching.set(first.id, true);
      trace('prefetch', 'warm', { track: first.id, title: first.title || '', source: first.source || '' });
      getStream(first)
        .then((stream) => {
          prefetching.delete(first.id);
          if (searchResults[0] && searchResults[0].id === first.id) {
            prefetch.set(first.id, { stream, at: Date.now() });
            warmStreamBytes(stream);
            if (stream.embed && stream.videoId) {
              trace('prefetch', 'prewarm-embed', { track: first.id, videoId: stream.videoId });
              player.prewarmYouTube(stream.videoId, first, { liked: Store.isFavorite(state, first.id) });
            }
          }
        })
        .catch((e) => {
          prefetching.delete(first.id);
          trace('prefetch', 'warm-failed', {
            track: first.id,
            error: e && e.message ? e.message : String(e),
          });
        });
    }
  } else {
    const errs = Object.entries(errors || {})
      .map(([k, v]) => `${k === 'soundcloud' ? 'SoundCloud' : 'YouTube'}: ${v}`)
      .join('; ');
    $('searchHint').textContent = `Ничего не нашлось${errs ? ' (' + errs + ')' : ''}`;
  }
}

async function runSearch(query) {
  const q = String(query || '').replace(/\s+/g, ' ').trim();
  if (q.length < 2) {
    searchSeq++;
    lastSearchQuery = '';
    searchResult = null;
    searchResults = [];
    $('searchBtn').disabled = false;
    $('searchResults').innerHTML = '';
    $('searchHint').textContent = searchHintText();
    return;
  }
  const seq = ++searchSeq;
  lastSearchQuery = q.toLowerCase();
  $('searchBtn').disabled = true;
  $('searchHint').textContent = `Ищу «${q}» в SoundCloud и YouTube…`;
  try {
    const res = await searchInternet(q, {
      limit: 20,
      onPartial: (part) => {
        if (seq !== searchSeq) return;
        applySearchView({ ...part, final: false });
      },
    });
    if (seq !== searchSeq) return;
    applySearchView({ ...res, final: true });
    trace('search', 'done', {
      q,
      sc: Array.isArray(res.soundcloud) ? res.soundcloud.length : 0,
      yt: Array.isArray(res.youtube) ? res.youtube.length : 0,
      ms: res.ms,
      cached: !!res.cached,
      errors: res.errors && Object.keys(res.errors).length ? res.errors : undefined,
    });
  } catch (e) {
    if (seq !== searchSeq) return;
    $('searchHint').textContent = 'Ошибка поиска: ' + e.message;
    setNet(false);
    trace('search', 'FAILED', { q, error: e && e.message ? e.message : String(e) });
  } finally {
    if (seq === searchSeq) $('searchBtn').disabled = false;
  }
}

function doSearch(ev) {
  if (ev) ev.preventDefault();
  clearTimeout(searchDebounce);
  searchDebounce = null;
  if (deviceProfile && deviceProfile.isMobile) blurActiveField();
  const q = $('searchInput').value.replace(/\s+/g, ' ').trim();
  // Same query already in flight: the partial/final render will land on its own.
  if (q.length >= 2 && q.toLowerCase() === lastSearchQuery && $('searchBtn').disabled) return;
  runSearch(q);
}

function onSearchInput() {
  clearTimeout(searchDebounce);
  const q = $('searchInput').value.replace(/\s+/g, ' ').trim();
  if (q.length < 2) {
    runSearch('');
    return;
  }
  // Already showing this query or it is still in flight — don't fire a duplicate request.
  if (q.toLowerCase() === lastSearchQuery && ($('searchBtn').disabled || searchResults.length)) return;
  // Fresh cache hit renders instantly without waiting out the debounce window.
  if (typeof searchInternet.peek === 'function' && searchInternet.peek(q)) {
    runSearch(q);
    return;
  }
  const debounceMs = Math.max(80, Math.min(600, Number(deviceProfile.searchDebounceMs) || SEARCH_DEBOUNCE_MS));
  searchDebounce = setTimeout(() => {
    searchDebounce = null;
    runSearch(q);
  }, debounceMs);
}

function playFromSearch(idx) {
  if (!searchResults[idx]) return;
  queue = makeQueue(searchResults.slice(0, 60), idx, { kind: 'search' });
  playQueue(queue.index, { userGesture: true });
}

/** Tap on an artist name: fill the search box with it and run the search. */
function searchByArtist(artist) {
  const q = String(artist || '').replace(/\s+/g, ' ').trim();
  if (!q) return;
  clearTimeout(searchDebounce);
  searchDebounce = null;
  setTab('search');
  const input = $('searchInput');
  if (input) input.value = q;
  try {
    if (input) input.focus({ preventScroll: true });
  } catch {
    if (input) input.focus();
  }
  try {
    if (typeof window.scrollTo === 'function') window.scrollTo({ top: 0, behavior: 'smooth' });
  } catch {
    if (typeof window.scrollTo === 'function') window.scrollTo(0, 0);
  }
  runSearch(q);
}

/* ------------------------------------------------------------------ */
/*  Spotify tokenless link import (playlists, albums, artists, tracks) */
/* ------------------------------------------------------------------ */
let spRunning = false;
let spFlash = null;

function spLog(text) {
  appendScopedLog('spLog', text);
}

function renderSpUI() {
  const status = $('spStatus');
  if (!status) return;
  const btn = $('spImportBtn');
  const input = $('spLinksInput');
  if (btn) {
    btn.disabled = spRunning;
    btn.textContent = spRunning ? 'Импортирую…' : 'Импортировать из Spotify';
  }
  if (input) input.disabled = spRunning;
  let text = 'Вставь ссылки и нажми «Импортировать»';
  let cls = 'status';
  if (spRunning) {
    text = 'Импортирую ссылки Spotify…';
  } else if (spFlash) {
    text = spFlash.text;
    cls += spFlash.error ? ' err' : ' ok';
  }
  status.textContent = text;
  status.className = cls;
}

async function runSpImport() {
  if (spRunning) return false;
  const input = $('spLinksInput');
  const raw = input ? input.value.trim() : '';
  if (!raw) {
    spFlash = { text: 'Вставь хотя бы одну ссылку Spotify (плейлист, альбом, артист или трек)', error: true };
    renderSpUI();
    return false;
  }
  spRunning = true;
  spFlash = null;
  resetScopedLog('spLog');
  renderSpUI();
  try {
    const result = await importSpotifyLinks(raw, { api, log: spLog });
    Store.mergeImport(state, result);
    persist();
    spFlash = {
      text: `Импортировано: ${result.tracks.length} треков, ${result.playlists.length} плейлистов`,
      error: false,
    };
    trace('spotify', 'link-import', {
      tracks: result.tracks.length,
      playlists: result.playlists.length,
      links: result.entries.length,
    });
    if (input) input.value = '';
    toast('Импорт Spotify завершён');
    refreshLibraryViews();
    // Одиночная ссылка на трек сразу запускается, как раньше.
    if (result.entries.length === 1 && result.entries[0].kind === 'track') {
      const pl = result.playlists[0];
      const tracks = (pl.trackIds || []).map((id) => state.catalog[id]).filter(Boolean);
      if (tracks.length) {
        queue = makeQueue(tracks, 0, { kind: 'playlist', playlistId: pl.id });
        playQueue(0, { userGesture: true });
      }
    }
    return true;
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    spLog('ОШИБКА: ' + msg);
    spFlash = { text: 'Ошибка импорта: ' + msg, error: true };
    trace('spotify', 'link-import-failed', { error: msg.slice(0, 240) });
    return false;
  } finally {
    spRunning = false;
    renderSpUI();
  }
}

function initSpotifySettings() {
  renderSpUI();
}

/* ------------------------------------------------------------------ */
/*  Library: catalog + favorites                                       */
/* ------------------------------------------------------------------ */
function playlistTracks(pl) {
  if (!pl) return [];
  if (pl.id === '_fav') return Store.favoriteTracks(state);
  return (pl.trackIds || []).map((id) => Store.getTrackById(state, id)).filter(Boolean);
}

function getPlaylist(id) {
  if (id === '_fav') {
    const tracks = Store.favoriteTracks(state);
    return {
      id: '_fav',
      title: '\u2665 Избранное',
      source: 'local',
      cover: tracks[0]?.cover || '',
      trackIds: tracks.map((t) => t.id),
    };
  }
  return state.playlists.find((p) => p.id === id) || null;
}

function allPlaylists() {
  const list = state.playlists.slice();
  const favTracks = Store.favoriteTracks(state);
  if (favTracks.length) {
    list.unshift({
      id: '_fav',
      title: '\u2665 Избранное',
      source: 'local',
      cover: favTracks[0]?.cover || '',
      trackIds: favTracks.map((t) => t.id),
    });
  }
  return list;
}

/* ------------------------------------------------------------------ */
/*  Custom playlists: create, rename, add / remove tracks              */
/* ------------------------------------------------------------------ */
function findKnownTrack(id) {
  if (!id) return null;
  const clean = String(id);
  const lists = [
    searchResults,
    catalogTracks,
    queue.tracks,
    waveQueue,
    offlineTrackList(),
    Store.favoriteTracks(state),
    Store.historyTracks(state, 30),
    state.onlineFavorites || [],
  ];
  for (const list of lists) {
    const hit = (list || []).find((t) => t && String(t.id) === clean);
    if (hit) return hit;
  }
  if (currentTrack && String(currentTrack.id) === clean) return currentTrack;
  return Store.getTrackById(state, clean);
}

let playlistSheetTrack = null;

function renderPlaylistSheetList() {
  const box = $('plSheetList');
  if (!box) return;
  const trackId = playlistSheetTrack ? String(playlistSheetTrack.id) : '';
  const list = (state.playlists || []).filter((p) => p && p.id && p.id !== '_fav');
  if (!list.length) {
    box.innerHTML = '<div class="pl-empty">Своих плейлистов пока нет.<br>Введи название ниже и нажми «Создать».</div>';
    return;
  }
  box.innerHTML = list
    .map((p) => {
      const ids = Array.isArray(p.trackIds) ? p.trackIds : [];
      const inList = !!trackId && ids.includes(trackId);
      const label = p.source === 'custom' ? '' : p.source === 'vk' ? ' · VK' : p.source === 'yandex' ? ' · Яндекс' : p.source === 'spotify' ? ' · Spotify' : '';
      return `<button type="button" class="pl-pick${inList ? ' in' : ''}" data-pl-pick="${esc(p.id)}">
        <span class="pl-pick-check" aria-hidden="true">\u2713</span>
        <span class="pl-pick-name">${esc(p.title || 'Плейлист')}${label}</span>
        <span class="pl-pick-count">${esc(tracksCountLabel(ids.length))}</span>
      </button>`;
    })
    .join('');
}

function openPlaylistSheet(track) {
  const sheet = $('playlistSheet');
  if (!sheet) return;
  const wasHidden = sheet.hidden;
  playlistSheetTrack = track || null;
  const box = $('plSheetTrack');
  if (box) {
    if (playlistSheetTrack) {
      box.hidden = false;
      box.innerHTML = `<span>${esc(playlistSheetTrack.title || 'Без названия')}</span><b>${esc(playlistSheetTrack.artist || '')}</b>`;
    } else {
      box.hidden = true;
      box.innerHTML = '';
    }
  }
  const title = $('plSheetTitle');
  if (title) title.textContent = playlistSheetTrack ? 'В плейлист' : 'Мои плейлисты';
  const input = $('plNewName');
  if (input) input.value = '';
  renderPlaylistSheetList();
  sheet.hidden = false;
  if (wasHidden) trackOverlayHistory('pl');
}

function closePlaylistSheet(options = {}) {
  const sheet = $('playlistSheet');
  if (!sheet || sheet.hidden) return;
  const fromHistory = !!(options && options.fromHistory === true);
  if (!fromHistory) untrackOverlayHistory('pl');
  sheet.hidden = true;
  playlistSheetTrack = null;
}

function togglePlaylistMembership(playlistId) {
  const track = playlistSheetTrack;
  if (!track || !playlistId) return;
  const pl = (state.playlists || []).find((p) => p && p.id === playlistId);
  if (!pl) return;
  const has = Array.isArray(pl.trackIds) && pl.trackIds.includes(String(track.id));
  let changed = false;
  if (has) {
    const res = Store.removeTrackFromPlaylist(state, playlistId, track.id);
    changed = res.removed;
    if (changed) toast(`Убрано из «${pl.title}»`, 1500);
  } else {
    changed = Store.addTrackToPlaylist(state, playlistId, track);
    if (changed) toast(`Добавлено в «${pl.title}»`, 1500);
  }
  if (!changed) return;
  persist();
  renderPlaylistSheetList();
  refreshLibraryViews();
  if (currentTrack && String(currentTrack.id) === String(track.id)) updateNowPlayingUI();
}

function createPlaylistFromSheet() {
  const input = $('plNewName');
  const name = input ? input.value.replace(/\s+/g, ' ').trim() : '';
  if (!name) {
    toast('Введи название плейлиста', 1600);
    if (input) input.focus();
    return;
  }
  const pl = Store.createPlaylist(state, name);
  if (!pl) {
    toast('Не удалось создать плейлист', 1800);
    return;
  }
  const track = playlistSheetTrack;
  if (track) Store.addTrackToPlaylist(state, pl.id, track);
  persist();
  if (input) input.value = '';
  renderPlaylistSheetList();
  refreshLibraryViews();
  if (currentTrack && track && String(currentTrack.id) === String(track.id)) updateNowPlayingUI();
  toast(track ? `Плейлист «${pl.title}» создан — трек добавлен` : `Плейлист «${pl.title}» создан`, 1900);
}

function renameCustomPlaylist(playlistId) {
  const pl = getPlaylist(playlistId);
  if (!pl || (pl.source && pl.source !== 'custom')) return;
  const raw = window.prompt('Новое название плейлиста', pl.title || '');
  if (raw === null) return;
  if (!Store.renamePlaylist(state, playlistId, raw)) {
    toast('Введи название плейлиста', 1500);
    return;
  }
  persist();
  refreshLibraryViews();
  toast('Плейлист переименован', 1500);
}

function removePlaylistTrack(playlistId, track) {
  if (!playlistId || !track) return;
  const res = Store.removeTrackFromPlaylist(state, playlistId, track.id);
  if (!res.removed) return;
  persist();
  refreshLibraryViews();
  if (currentTrack) updateNowPlayingUI();
  toast('Убрано из плейлиста', 1400);
}

function renderFavorites() {
  const root = $('favoritesRoot');
  if (!root) return;
  const tracks = Store.favoriteTracks(state);
  if (!tracks.length) {
    root.innerHTML =
      '<div class="section-title">Избранное</div>' +
      '<div class="empty">Пока пусто.<br>Жми ♥ у трека в поиске, в плейлисте или на волне — он появится здесь.</div>';
    return;
  }
  root.innerHTML = `
    <div class="section-head">
      <div>
        <div class="section-title">Избранное</div>
        <div class="section-sub">${tracks.length} ${tracks.length === 1 ? 'трек' : tracks.length < 5 ? 'трека' : 'треков'}</div>
      </div>
      <div class="row wrap" style="justify-content:flex-end">
        <button class="btn primary" data-act="favPlayAll" type="button">\u25B6 Играть всё</button>
        <button class="btn" data-act="favDownloadAll" type="button">${downloadAllButtonText()}</button>
      </div>
    </div>
    <div class="list" id="favoritesList">${tracks
      .map((t, i) => rowHtml(t, i))
      .join('')}</div>`;
  highlightCurrent();
}

function playFavoritesAt(idx) {
  const tracks = Store.favoriteTracks(state);
  if (!tracks[idx]) return;
  queue = makeQueue(tracks, idx, { kind: 'playlist', playlistId: '_fav' });
  playQueue(queue.index, { userGesture: true });
}

function renderCatalog() {
  const root = $('catalogRoot');
  if (catalogView.playlistId) {
    const pl = getPlaylist(catalogView.playlistId);
    if (!pl) {
      catalogView = { playlistId: null };
      return renderCatalog();
    }
    catalogTracks = playlistTracks(pl);
    const cover = pl.cover || catalogTracks[0]?.cover || '';
    const isCustom = pl.source === 'custom';
    const rows = catalogTracks
      .map((t, i) => rowHtml(t, i, isCustom ? { removable: true } : { deletable: true }))
      .join('');
    const delPlBtn =
      pl.id !== '_fav'
        ? `<button class="btn ghost danger" data-act="delPlaylist" data-playlist="${esc(pl.id)}">Удалить плейлист</button>`
        : '';
    const renameBtn = isCustom
      ? `<button class="btn" data-act="renamePlaylist" data-playlist="${esc(pl.id)}" type="button">Переименовать</button>`
      : '';
    const findBtn = isCustom
      ? '<button class="btn" data-act="findTracks" type="button">\uFF0B Добавить треки</button>'
      : '';
    const srcLabel =
      pl.source === 'custom'
        ? ' · свой плейлист'
        : pl.source === 'yandex'
          ? ' · Яндекс'
          : pl.source === 'vk'
            ? ' · VK'
            : pl.source === 'spotify'
              ? ' · Spotify'
              : '';
    const emptyText = isCustom
      ? 'В плейлисте пока пусто.<br>Нажми «Добавить треки» или \uFF0B у любого трека в поиске.'
      : 'В плейлисте нет треков';
    root.innerHTML = `
      <button class="back-btn" data-act="back" aria-label="Назад">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15.5 5.5 9 12l6.5 6.5-1.4 1.4L6.2 12l7.9-7.9z"/></svg>
        <span>Назад</span>
      </button>
      <div class="playlist-hero">
        ${coverHtml(cover, 'hero')}
        <div class="playlist-hero-meta">
          <div class="playlist-hero-title">${esc(pl.title)}</div>
          <div class="t-sub">${catalogTracks.length} треков${srcLabel}</div>
          <div class="playlist-hero-actions">
            <button class="btn primary" data-act="playAll" ${catalogTracks.length ? '' : 'disabled'}>\u25B6 Играть всё</button>
            ${findBtn}
            ${renameBtn}
            <button class="btn" data-act="downloadPlaylist" data-playlist="${esc(pl.id)}" type="button" ${catalogTracks.length ? '' : 'disabled'}>${downloadAllButtonText()}</button>
            ${delPlBtn}
          </div>
        </div>
      </div>
      <div class="list" id="catalogTracks">${rows || `<div class="empty">${emptyText}</div>`}</div>`;
    highlightCurrent();
    return;
  }

  const playlists = allPlaylists();
  root.innerHTML = `
    <div class="section-head">
      <div>
        <div class="section-title">Плейлисты</div>
        <div class="section-sub">${playlists.length} ${playlists.length === 1 ? 'подборка' : 'подборок'}</div>
      </div>
      <button class="btn primary btn-sm" data-act="newPlaylist" type="button">\uFF0B Создать плейлист</button>
    </div>
    ${
      playlists.length
        ? `<div class="playlist-grid">
      ${playlists
        .map((p) => {
          const tracks = playlistTracks(p);
          const cover = p.cover || tracks[0]?.cover || '';
          const delBtn =
            p.id !== '_fav'
              ? `<button class="playlist-del" type="button" data-act="delPlaylist" data-playlist="${esc(p.id)}" aria-label="Удалить плейлист" title="Удалить плейлист"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 3h6l1 2h4v2H4V5h4l1-2zM6 9h12l-1 12H7L6 9zm4 2h1.5v8H10zm3 0h1.5v8H13z"/></svg></button>`
              : '';
          const src =
            p.source === 'custom'
              ? ' · свой'
              : p.source === 'yandex'
                ? ' · Яндекс'
                : p.source === 'vk'
                  ? ' · VK'
                  : p.source === 'spotify'
                    ? ' · Spotify'
                    : '';
          return `<div class="playlist-card" role="button" tabindex="0" data-playlist="${esc(p.id)}">
            <div class="playlist-cover-wrap">
              ${coverHtml(cover, 'playlist-cover')}
              <span class="playlist-play" aria-hidden="true">\u25B6</span>
              ${delBtn}
            </div>
            <div class="t-title">${esc(p.title)}</div>
            <div class="t-sub">${tracks.length} треков${src}</div>
          </div>`;
        })
        .join('')}
    </div>`
        : `<div class="empty">Каталог пуст.<br>Создай свой плейлист кнопкой выше или импортируй VK / Яндекс / Spotify в «Настройках».</div>`
    }`;
}

function openPlaylist(id) {
  catalogView = { playlistId: id };
  renderCatalog();
  window.scrollTo(0, 0);
}

function playCatalogAt(idx) {
  if (!catalogTracks[idx]) return;
  queue = makeQueue(catalogTracks, idx, { kind: 'playlist', playlistId: catalogView.playlistId });
  playQueue(queue.index, { userGesture: true });
}

/* ------------------------------------------------------------------ */
/*  Favorites                                                          */
/* ------------------------------------------------------------------ */
function toggleFavTrack(track, { silent = false } = {}) {
  if (!track) return;
  const on = Store.toggleFavorite(state, track);
  // Explicit like/unlike is the strongest short-term taste signal in the wave
  // model; wave.js reads lastLikedAt / lastUnlikedAt with a decay window.
  const st = state.waveStats[track.id] || { plays: 0, completions: 0, skips: 0, dislikes: 0, lastPlayedAt: 0 };
  if (on) st.lastLikedAt = Date.now();
  else st.lastUnlikedAt = Date.now();
  state.waveStats[track.id] = st;
  noteWaveModelFeedback(track, on ? 'like' : 'unlike');
  persist();
  pushRotorFeedback(on ? 'like' : 'unlike', track, 0);
  if (!silent) toast(on ? 'Добавлено в избранное' : 'Убрано из избранного', 1500);
  renderSearch();
  renderFavorites();
  renderCatalog();
  renderDownloads();
  renderWave();
  if (queue.kind !== 'wave') buildWavePreview();
  else if (currentTrack) rebalanceWaveFuture();
  refreshHomeIfVisible();
  if (currentTrack) {
    updateNowPlayingUI();
    if (currentTrack.id === track.id) setMediaMeta(currentTrack);
  }
}

/* ------------------------------------------------------------------ */
/*  Deleting imported tracks / playlists                               */
/* ------------------------------------------------------------------ */
function detachTrack(trackId) {
  if (!trackId) return;
  const curId = currentTrack && currentTrack.id;
  const wasCurrent = curId === trackId;
  const qi = queue.tracks.findIndex((t) => t && t.id === trackId);
  if (qi >= 0) {
    const wasIndex = queue.index;
    queue.tracks.splice(qi, 1);
    if (wasIndex === qi) queue.index = Math.max(-1, qi - 1);
    else if (qi < wasIndex) queue.index--;
    if (queue.index >= queue.tracks.length) queue.index = queue.tracks.length - 1;
    if (!queue.tracks.length && queue.kind === 'wave') {
      queue = { tracks: [], index: -1, kind: 'search' };
    }
  }
  if (waveQueue.some((t) => t && t.id === trackId)) {
    waveQueue = waveQueue.filter((t) => t && t.id !== trackId);
  }
  prefetchDrop(trackId);
  if (wasCurrent) {
    playToken++;
    loading = false;
    streamLoaded = false;
    currentStreamProvider = '';
    currentStreamProviderId = '';
    currentStreamEmbed = false;
    currentStreamYtKind = '';
    currentStreamScore = 0;
    currentStreamMatchTitle = '';
    currentTrack = null;
    player.stop();
    player.setMediaSession(null, false);
    $('pTitle').textContent = 'Ничего не играет';
    $('pArtist').textContent = 'Выбери трек';
    $('pArtist').dataset.artist = '';
    syncPlayBtn();
    updateNowPlayingUI();
    highlightCurrent();
  }
}

function refreshLibraryViews() {
  renderFavorites();
  renderCatalog();
  renderDownloads();
  if (queue.kind !== 'wave') buildWavePreview();
  renderWave();
  highlightCurrent();
  refreshHomeIfVisible();
  refreshQueueSheet();
}

function deleteCatalogTrack(track) {
  if (!track || !track.id) return;
  const label = track.artist ? `${track.artist} — ${track.title || 'Без названия'}` : track.title || 'Без названия';
  if (!window.confirm(`Удалить трек «${label}» из каталога, плейлистов и избранного?`)) return;
  const existed = Store.deleteTrack(state, track.id);
  if (!existed) return;
  persist();
  detachTrack(track.id);
  refreshLibraryViews();
  toast('Трек удалён', 1600);
}

function deletePlaylistById(playlistId) {
  if (!playlistId || playlistId === '_fav') return;
  const pl = getPlaylist(playlistId);
  if (!pl) return;
  const count = (pl.trackIds || []).length;
  const label = pl.title || 'плейлист';
  const msg = count
    ? `Удалить плейлист «${label}»? Треки, которых нет в других плейлистах и избранном, тоже удалятся.`
    : `Удалить плейлист «${label}»?`;
  if (!window.confirm(msg)) return;
  const res = Store.deletePlaylist(state, playlistId);
  if (!res.removed) return;
  persist();
  for (const id of res.removedTrackIds) detachTrack(id);
  if (queue.kind === 'playlist' && queue.playlistId === playlistId) {
    queue = { tracks: [], index: -1, kind: 'search' };
  }
  if (catalogView.playlistId === playlistId) catalogView = { playlistId: null };
  refreshLibraryViews();
  toast('Плейлист удалён', 1600);
}

/* ------------------------------------------------------------------ */
/*  Settings                                                           */
/* ------------------------------------------------------------------ */
function proxyEnabled() {
  return state.config.proxyEnabled !== false;
}

function applyProxyModeUI() {
  const on = proxyEnabled();
  const toggle = $('proxyEnabled');
  if (toggle) toggle.checked = on;
  const label = $('proxyModeLabel');
  if (label) label.textContent = on ? 'Прокси включён' : 'Прокси выключен — напрямую через VPN';
  const input = $('proxyInput');
  if (input) input.disabled = !on;
  for (const id of ['proxySave', 'proxyTest']) {
    const el = $(id);
    if (el) el.disabled = !on;
  }
  const hint = $('searchHint');
  if (hint) hint.textContent = searchHintText();
}

async function checkHealth() {
  const st = $('proxyState');
  if (!proxyEnabled()) {
    setNet(typeof navigator !== 'undefined' && navigator.onLine === false ? false : null);
    st.textContent = 'Прокси выключен — напрямую через VPN. Поиск и звук идут с телефона (YouTube/Invidious), SoundCloud недоступен.';
    st.className = 'status';
    renderProxyFleet();
    return true;
  }
  try {
    await api.health();
    setNet(true);
    const summary = api.proxySummary;
    st.textContent = `Прокси отвечает: ${api.base()}${summary ? ` · сеть ${summary.alive}/${summary.tested}` : ''}`;
    st.className = 'status ok';
    renderProxyFleet();
    return true;
  } catch (e) {
    const summary = api.proxySummary;
    if (summary && summary.best) {
      setNet(true);
      st.textContent = `Health не отвечает, но поток идёт: ${summary.best} · сеть ${summary.alive}/${summary.tested}`;
      st.className = 'status ok';
    } else {
      setNet(false);
      st.textContent = `Прокси недоступен: ${e.message}`;
      st.className = 'status err';
    }
    renderProxyFleet();
    return false;
  }
}

function onProxyProbe(summary) {
  if (!summary || !proxyEnabled()) return;
  renderProxyFleet();
  const st = $('proxyState');
  if (st && summary.best) {
    st.textContent = `Прокси отвечает: ${summary.best} · сеть ${summary.alive}/${summary.tested}`;
    st.className = 'status ok';
    setNet(true);
  } else if (st && summary.tested) {
    st.textContent = `Прокси не отвечают: сеть 0/${summary.tested} · проверено потоков ${summary.deepTested}`;
    st.className = 'status err';
  }
}

function proxyErrorLabel(item) {
  const err = String(item.healthErr || '');
  if (!err) return '';
  if (/^timeout/.test(err)) return 'таймаут ' + err.replace(/^timeout\s*/, '');
  if (/^net\s+TypeError/.test(err)) return 'сеть (TypeError)';
  if (/^net/.test(err)) return 'сеть ' + err.replace(/^net\s*/, '');
  if (/^http\s+(\d+)\s+html/.test(err)) return `HTTP ${RegExp.$1} (HTML-заглушка)`;
  if (/^http\s+(\d+)/.test(err)) return `HTTP ${RegExp.$1}`;
  if (err === 'html') return 'HTML вместо JSON';
  if (err === 'bad json') return 'не JSON';
  if (err === 'ok=false') return 'ok=false';
  return err;
}

function renderProxyFleet() {
  const box = $('proxyFleet');
  if (!box) return;
  if (!proxyEnabled()) {
    box.hidden = true;
    box.textContent = '';
    return;
  }
  if (!accountIsLogAdmin()) {
    box.hidden = true;
    box.textContent = '';
    return;
  }
  const list = api.fleetStatus();
  if (!list.length) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  const lines = [];
  const summary = api.proxySummary;
  if (summary) {
    lines.push(
      `Тест: ${new Date(summary.at).toLocaleTimeString('ru-RU')} · отвечают ${summary.alive}/${summary.tested} · health ${summary.aliveHealth ?? '—'}/${summary.tested} · поток OK ${summary.deepOk}/${summary.deepTested}`
    );
  }
  const shown = list.slice(0, 10);
  for (const item of shown) {
    let host = item.base;
    try {
      host = new URL(item.base).host;
    } catch {
      // keep raw base
    }
    const latency = item.healthMs != null ? `${Math.round(item.healthMs)} мс` : item.healthFailMs != null ? `×${Math.round(item.healthFailMs)} мс` : '—';
    let health;
    if (item.healthOk === true) health = 'ok';
    else if (item.alive) health = 'ok*';
    else if (item.healthOk === false) health = 'down';
    else health = '?';
    const flags = [];
    if (item.scOk === true) flags.push('SC ok');
    else if (item.scOk === false) flags.push('SC fail');
    if (item.ytOk === true) flags.push('YT ok');
    else if (item.ytOk === false) flags.push('YT fail');
    const reason = item.healthOk === false && !item.alive ? proxyErrorLabel(item) : '';
    lines.push(`${host}  ${health}  ${latency}${reason ? '  ' + reason : ''}${flags.length ? '  ' + flags.join(' · ') : ''}`);
  }
  const aliveTotal = list.filter((item) => item.alive).length;
  if (list.length > shown.length) {
    const hiddenAlive = list.slice(shown.length).filter((item) => item.alive).length;
    lines.push(`… ещё ${list.length - shown.length} (живых ${hiddenAlive})`);
  }
  if (aliveTotal === 0 && list.some((item) => item.healthOk === false)) {
    lines.push('Все health-проверки провалились — смотри причину выше (таймаут / сеть / HTTP / HTML).');
  }
  box.textContent = lines.join('\n');
}

async function runProxyTest() {
  const st = $('proxyState');
  if (!proxyEnabled()) {
    st.textContent = 'Прокси выключен — напрямую через VPN. Включи тумблер, чтобы проверить прокси.';
    st.className = 'status';
    return;
  }
  const total = api.sweepBases().length;
  st.textContent = `Проверяю прокси (${total})…`;
  st.className = 'status';
  renderProxyFleet();
  try {
    const summary = await api.probeFleet();
    if (summary.best) {
      st.textContent = `Лучший прокси: ${summary.best} · отвечают ${summary.alive}/${summary.tested}`;
      st.className = 'status ok';
      setNet(true);
    } else {
      const firstErr = summary.results.find((r) => r.err)?.err || '';
      st.textContent = `Нет живых прокси (проверено ${summary.tested}${firstErr ? `, причина: ${firstErr}` : ''})`;
      st.className = 'status err';
    }
    renderProxyFleet();
    toast(summary.best ? `Прокси: отвечают ${summary.alive}/${summary.tested}` : 'Прокси не отвечают', 1800);
  } catch (e) {
    st.textContent = `Тест прокси не удался: ${e && e.message ? e.message : e}`;
    st.className = 'status err';
  }
}

async function copyProxyDiag() {
  if (!accountIsLogAdmin()) return;
  const report = api.fleetReport();
  const pre = $('proxyDiag');
  if (pre) {
    pre.hidden = false;
    pre.textContent = report;
  }
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(report);
      toast('Диагностика скопирована', 1600);
    }
  } catch {
    // clipboard may need a user gesture / permission; the report is visible on screen
  }
}

function saveProxy() {
  state.config.proxy = $('proxyInput').value.trim().replace(/\/+$/, '');
  persist();
  api.clearActive();
  checkHealth();
  if (!proxyEnabled()) return;
  api.probeFleet().then(onProxyProbe).catch(() => {});
}

function setProxyMode(enabled) {
  const on = !!enabled;
  if (state.config.proxyEnabled === on) {
    applyProxyModeUI();
    return;
  }
  state.config.proxyEnabled = on;
  persist();
  api.setDirectMode(!on);
  if (typeof searchInternet.clear === 'function') searchInternet.clear();
  trace('proxy', 'mode', { mode: on ? 'proxy' : 'direct' });
  applyProxyModeUI();
  if (!on) {
    checkHealth();
    toast('Прокси выключен — напрямую через VPN', 1800);
    return;
  }
  checkHealth();
  api.probeFleet().then(onProxyProbe).catch(() => {});
  api.startProxyWatch({ onUpdate: onProxyProbe, initialDelayMs: IS_MOBILE ? 9000 : 3500 });
  toast('Прокси включён', 1600);
}

/* --- Yandex --- */
let ymPollTimer = null;
let ymRunning = false;
let ymSession = 0;

function renderYmUI() {
  const logged = !!state.config.yandexToken;
  $('ymStatus').textContent = logged
    ? `Подключён${state.config.yandexName ? ': ' + state.config.yandexName : ''}`
    : 'Не подключён';
  $('ymStatus').className = 'status' + (logged ? ' ok' : '');
  $('ymLoginBtn').hidden = logged;
  $('ymImportBtn').hidden = !logged;
  $('ymLogoutBtn').hidden = !logged;
}

function ymLog(text) {
  appendScopedLog('ymLog', text);
}

async function ymLogin() {
  clearTimeout(ymPollTimer);
  const session = ++ymSession;
  try {
    const auth = await Yandex.startDeviceAuth(api);
    if (session !== ymSession) return;
    $('ymCode').textContent = auth.userCode;
    $('ymLink').href = auth.verificationUrl;
    $('ymCodeBox').hidden = false;
    $('ymPollState').textContent = 'Жду подтверждения на сайте Яндекса…';
    $('ymPollState').className = 'status';
    const deadline = Date.now() + auth.expiresIn * 1000;
    let interval = Math.max(2, auth.interval) * 1000;
    let pollFailures = 0;
    const poll = async () => {
      if (session !== ymSession) return;
      if (Date.now() > deadline) {
        $('ymCodeBox').hidden = true;
        $('ymStatus').textContent = 'Код истёк, попробуй снова';
        $('ymStatus').className = 'status err';
        return;
      }
      try {
        const res = await Yandex.pollDeviceAuth(api, auth.deviceCode);
        if (session !== ymSession) return;
        if (res.pending) {
          pollFailures = 0;
          if (res.slowDown) interval = Math.min(interval + 2000, 15000);
          ymPollTimer = setTimeout(poll, interval);
          return;
        }
        state.config.yandexToken = res.token;
        state.config.yandexRefresh = res.refreshToken || '';
        persist();
        $('ymCodeBox').hidden = true;
        toast('Яндекс подключён');
        renderYmUI();
        await runYmImport();
      } catch (e) {
        if (session !== ymSession) return;
        // Transient proxy/network blips should not abort the device login.
        pollFailures++;
        $('ymPollState').textContent = 'Ошибка: ' + e.message + (pollFailures < 3 ? ' — пробую ещё…' : '');
        $('ymPollState').className = 'status err';
        if (pollFailures < 3 && !state.config.yandexToken) {
          ymPollTimer = setTimeout(poll, interval * 2);
        }
      }
    };
    poll();
  } catch (e) {
    if (session !== ymSession) return;
    $('ymStatus').textContent = 'Ошибка входа: ' + e.message;
    $('ymStatus').className = 'status err';
  }
}

function cancelYmLogin() {
  ymSession++;
  clearTimeout(ymPollTimer);
  $('ymCodeBox').hidden = true;
}

async function runYmImport() {
  if (ymRunning) return;
  if (!state.config.yandexToken) return;
  ymRunning = true;
  resetScopedLog('ymLog');
  $('ymImportBtn').disabled = true;
  $('ymStatus').textContent = 'Импортирую…';
  $('ymStatus').className = 'status';
  try {
    const result = await Yandex.importYandex(api, state.config.yandexToken, ymLog);
    Store.mergeImport(state, result);
    if (result.profile) {
      state.config.yandexUid = String(result.profile.id);
      state.config.yandexName = result.profile.name || '';
    }
    persist();
    $('ymStatus').textContent = `Импортировано: ${result.tracks.length} треков, ${result.playlists.length} плейлистов`;
    $('ymStatus').className = 'status ok';
    renderYmUI();
    $('ymStatus').textContent = `Импортировано: ${result.tracks.length} треков, ${result.playlists.length} плейлистов`;
    $('ymStatus').className = 'status ok';
    renderCatalog();
    if (queue.kind !== 'wave') buildWavePreview();
    toast('Импорт Яндекса завершён');
  } catch (e) {
    ymLog('ОШИБКА: ' + e.message);
    $('ymStatus').textContent = 'Ошибка импорта: ' + e.message;
    $('ymStatus').className = 'status err';
  } finally {
    ymRunning = false;
    $('ymImportBtn').disabled = false;
  }
}

function ymLogout() {
  cancelYmLogin();
  state.config.yandexToken = '';
  state.config.yandexRefresh = '';
  state.config.yandexUid = '';
  state.config.yandexName = '';
  persist();
  $('ymLog').hidden = true;
  $('ymLog').textContent = '';
  renderYmUI();
}

/* --- VK --- */
let vkRunning = false;
let vkLoginBusy = false;
let vkValidationSid = '';
let vkCaptchaSid = '';
let vkWebFlowId = '';
let vkWebStage = '';
let vkWebMethod = '';
let vkWebCanSkipPassword = false;
let vkWebPollTimer = null;
let vkWebPollBusy = false;
let vkWebPollStartedAt = 0;
let vkQrFlowId = '';
let vkQrUrl = '';
let vkQrExpiresAt = 0;
let vkQrBusy = false;
let vkQrStatus = 'idle';
let vkQrPollTimer = null;
let vkQrPollBusy = false;
let vkQrTicker = null;
let vkQrGeneration = 0;
let vkQrOtpAccepted = false;
let vkQrOtpBusy = false;

function vkLog(text) {
  appendScopedLog('vkLog', text);
}

function vkHasCookies() {
  return !!(state.config.vkP && (state.config.vkRemixsid || state.config.vkRemixsid6));
}

function syncVkApiCookies() {
  if (vkHasCookies()) {
    api.setVkCookies({
      p: state.config.vkP,
      remixsid: state.config.vkRemixsid || '',
      remixsid6: state.config.vkRemixsid6 || '',
      remixnsid: state.config.vkRemixnsid || '',
    });
  } else {
    api.setVkCookies(null);
  }
  api.setVkIdToken('');
  api.setVkTokenProfile(
    !vkHasCookies() && state.config.vkTokenKind === 'web' ? 'web' : ''
  );
}

function setVkLoginState(text, isError = true) {
  const el = $('vkIdState');
  if (!el) return;
  el.textContent = text || '';
  el.className = 'status' + (text && isError ? ' err' : '');
}

function setVkLoginBtn(text, disabled = false) {
  const btn = $('vkLoginBtn');
  if (!btn) return;
  if (text) btn.textContent = text;
  btn.disabled = !!disabled;
}

function setVkOtpBtn(visible) {
  const btn = $('vkOtpBtn');
  if (!btn) return;
  btn.hidden = !visible;
  btn.disabled = false;
  btn.textContent = 'Войти по коду из SMS / MAX';
}

function stopVkWebPoll() {
  if (vkWebPollTimer) {
    clearInterval(vkWebPollTimer);
    vkWebPollTimer = null;
  }
  vkWebPollBusy = false;
}

function hideVkCaptcha() {
  const box = $('vkCaptchaBox');
  const frame = $('vkCaptchaFrame');
  if (box) box.hidden = true;
  if (frame) frame.src = 'about:blank';
}

function stopVkQrTimers() {
  if (vkQrPollTimer) {
    clearTimeout(vkQrPollTimer);
    vkQrPollTimer = null;
  }
  if (vkQrTicker) {
    clearInterval(vkQrTicker);
    vkQrTicker = null;
  }
  vkQrPollBusy = false;
}

function resetVkQr() {
  vkQrGeneration++;
  stopVkQrTimers();
  vkQrFlowId = '';
  vkQrUrl = '';
  vkQrExpiresAt = 0;
  vkQrBusy = false;
  vkQrStatus = 'idle';
  vkQrOtpAccepted = false;
  vkQrOtpBusy = false;
  const box = $('vkQrBox');
  if (box) box.hidden = true;
  const code = $('vkQrCode');
  if (code) {
    code.innerHTML = '';
    code.hidden = false;
  }
  const link = $('vkQrPhoneLink');
  if (link) {
    link.setAttribute('href', '#');
    link.hidden = false;
  }
  const hint = $('vkQrHint');
  if (hint) hint.hidden = false;
  const otpBox = $('vkQrOtpBox');
  if (otpBox) otpBox.hidden = true;
  const otpInput = $('vkQrOtpInput');
  if (otpInput) {
    otpInput.value = '';
    otpInput.disabled = false;
  }
  const otpBtn = $('vkQrOtpBtn');
  if (otpBtn) {
    otpBtn.disabled = false;
    otpBtn.textContent = 'Подтвердить код';
  }
  const start = $('vkQrStartBtn');
  if (start) {
    start.hidden = false;
    start.disabled = false;
    start.textContent = 'Войти по QR-коду в VK';
  }
  const refresh = $('vkQrRefreshBtn');
  if (refresh) refresh.disabled = false;
}

function vkQrFormatLeft(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function renderVkQrStatus() {
  if (!vkQrFlowId) return;
  const left = vkQrFormatLeft(vkQrExpiresAt - Date.now());
  if (vkQrStatus === 'need_otp') {
    setVkLoginState(`VK просит подтвердить вход — введи код из приложения VK или SMS · QR действует ${left}`, false);
  } else if (vkQrStatus === 'scanned') {
    setVkLoginState(`QR отсканирован — подтверди вход в приложении VK · ${left}`, false);
  } else if (vkQrStatus === 'completing') {
    setVkLoginState('VK подтвердил вход — завершаю вход и импорт…', false);
  } else {
    setVkLoginState(`Наведи камеру VK на QR-код и подтверди вход · действует ${left}`, false);
  }
}

function startVkQrTicker() {
  if (vkQrTicker) clearInterval(vkQrTicker);
  vkQrTicker = setInterval(() => {
    if (!vkQrFlowId) return;
    if (vkQrStatus === 'waiting' || vkQrStatus === 'scanned') renderVkQrStatus();
  }, 1000);
}

function scheduleVkQrPoll(delay) {
  if (vkQrPollTimer) clearTimeout(vkQrPollTimer);
  vkQrPollTimer = setTimeout(() => {
    vkQrPollTimer = null;
    pollVkQr();
  }, delay);
}

function renderVkQrCode(url) {
  const codeEl = $('vkQrCode');
  if (!codeEl) return;
  codeEl.innerHTML = '';
  if (typeof window.qrcode !== 'function') {
    codeEl.textContent = 'QR-генератор не загрузился — открой ссылку на телефоне.';
    return;
  }
  try {
    const qr = window.qrcode(0, 'M');
    qr.addData(url);
    qr.make();
    codeEl.innerHTML = qr.createSvgTag({
      cellSize: 6,
      margin: 2,
      scalable: true,
      alt: { text: 'QR-код для входа в VK' },
    });
  } catch {
    codeEl.textContent = 'Не удалось нарисовать QR — открой ссылку на телефоне.';
  }
}

async function startVkQrLogin() {
  if (vkQrBusy) return;
  resetVkQr();
  const gen = vkQrGeneration;
  vkQrBusy = true;
  const startBtn = $('vkQrStartBtn');
  if (startBtn) {
    startBtn.disabled = true;
    startBtn.textContent = 'Создаю QR-код…';
  }
  setVkLoginState('Создаю QR-код для входа в VK…', false);
  let res = null;
  try {
    res = await api.vkLoginQrStart();
  } catch (e) {
    res = { ok: false, error: 'VK: ' + ((e && e.message) || 'ошибка сети') };
  }
  if (gen !== vkQrGeneration) return;
  vkQrBusy = false;
  if (startBtn) startBtn.disabled = false;
  const url = String((res && res.qrUrl) || '');
  if (!res || !res.ok || !res.flowId || !/^https:\/\//i.test(url)) {
    if (startBtn) startBtn.textContent = 'Войти по QR-коду в VK';
    setVkLoginState((res && res.error) || 'VK не выдал QR-код', true);
    return;
  }
  vkQrFlowId = String(res.flowId);
  vkQrUrl = url;
  const ttl = Number(res.expiresInMs);
  vkQrExpiresAt = Date.now() + (Number.isFinite(ttl) && ttl > 0 ? Math.min(ttl, 15 * 60 * 1000) : 180000);
  vkQrStatus = 'waiting';
  renderVkQrCode(vkQrUrl);
  const link = $('vkQrPhoneLink');
  if (link) link.setAttribute('href', vkQrUrl);
  const box = $('vkQrBox');
  if (box) box.hidden = false;
  if (startBtn) startBtn.hidden = true;
  const refresh = $('vkQrRefreshBtn');
  if (refresh) refresh.disabled = false;
  renderVkQrStatus();
  startVkQrTicker();
  scheduleVkQrPoll(1500);
}

function finishVkQrWithError(message) {
  resetVkQr();
  const startBtn = $('vkQrStartBtn');
  if (startBtn) startBtn.textContent = 'Показать новый QR-код';
  setVkLoginState(message, true);
}

function cancelVkQr() {
  resetVkQr();
  setVkLoginState('', false);
}

function showVkQrOtp(res) {
  stopVkQrTimers();
  vkQrStatus = 'need_otp';
  const codeEl = $('vkQrCode');
  if (codeEl) codeEl.hidden = true;
  const link = $('vkQrPhoneLink');
  if (link) link.hidden = true;
  const hint = $('vkQrHint');
  if (hint) hint.hidden = true;
  const otpBox = $('vkQrOtpBox');
  if (otpBox) otpBox.hidden = false;
  setVkLoginState(
    (res && res.error) || 'VK просит подтвердить вход — введи код подтверждения из приложения VK или SMS',
    false
  );
  const input = $('vkQrOtpInput');
  if (input) {
    input.disabled = false;
    input.focus();
    if (input.select) input.select();
  }
  const btn = $('vkQrOtpBtn');
  if (btn) {
    btn.disabled = false;
    btn.textContent = 'Подтвердить код';
  }
}

async function submitVkQrOtp() {
  if (vkQrOtpBusy || !vkQrFlowId) return;
  const input = $('vkQrOtpInput');
  const code = String((input && input.value) || '').replace(/\s+/g, '');
  if (!code) {
    setVkLoginState('Введи код подтверждения из приложения VK или SMS', true);
    if (input) input.focus();
    return;
  }
  const gen = vkQrGeneration;
  const flowId = vkQrFlowId;
  vkQrOtpBusy = true;
  const btn = $('vkQrOtpBtn');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Проверяю код…';
  }
  let res = null;
  try {
    res = await api.vkLoginQrValidate({ flowId, code });
  } catch (e) {
    res = { ok: false, state: 'network', error: (e && e.message) || 'ошибка сети' };
  }
  if (gen !== vkQrGeneration || flowId !== vkQrFlowId) return;
  vkQrOtpBusy = false;
  if (btn) {
    btn.disabled = false;
    btn.textContent = 'Подтвердить код';
  }
  if (res && res.ok && res.state === 'otp_accepted') {
    vkQrOtpAccepted = true;
    if (input) input.value = '';
    const otpBox = $('vkQrOtpBox');
    if (otpBox) otpBox.hidden = true;
    vkQrStatus = 'completing';
    setVkLoginState('Код принят — завершаю вход и импорт…', false);
    startVkQrTicker();
    scheduleVkQrPoll(1200);
    return;
  }
  const state = String((res && res.state) || 'error');
  if (state === 'otp_incorrect') {
    setVkLoginState((res && res.error) || 'Неверный код — попробуй ещё раз', true);
    if (input) {
      input.focus();
      if (input.select) input.select();
    }
    return;
  }
  if (state === 'expired') {
    finishVkQrWithError((res && res.error) || 'QR-код истёк — нажми «Показать новый QR-код»');
    return;
  }
  if (state === 'network') {
    setVkLoginState((res && res.error) || 'Сеть недоступна — попробуй ещё раз', true);
    return;
  }
  setVkLoginState((res && res.error) || 'VK не принял код — попробуй ещё раз', true);
}

async function pollVkQr() {
  if (vkQrPollBusy || !vkQrFlowId || vkQrBusy) return;
  const gen = vkQrGeneration;
  const flowId = vkQrFlowId;
  vkQrPollBusy = true;
  let res = null;
  try {
    res = await api.vkLoginQrPoll({ flowId });
  } catch (e) {
    res = { ok: false, state: 'network', error: (e && e.message) || 'сеть' };
  }
  if (gen !== vkQrGeneration || flowId !== vkQrFlowId) return;
  vkQrPollBusy = false;
  if (!res || typeof res !== 'object') res = { ok: false, state: 'network' };
  const cookies = res.cookies || {};
  if (res.ok && cookies.p && (cookies.remixsid || cookies.remixsid6)) {
    stopVkQrTimers();
    vkQrFlowId = '';
    vkQrUrl = '';
    vkQrStatus = 'idle';
    await handleVkWebCompleteResult(res);
    return;
  }
  const state = String(res.state || (res.ok ? 'waiting' : 'error'));
  if (state === 'need_otp') {
    if (vkQrOtpAccepted) {
      scheduleVkQrPoll(1500);
      return;
    }
    showVkQrOtp(res);
    return;
  }
  if (!res.ok) {
    if (state === 'network' || (!res.state && res.error)) {
      if (Date.now() > vkQrExpiresAt + 5000) {
        finishVkQrWithError('QR-код истёк — нажми «Показать новый QR-код»');
        return;
      }
      scheduleVkQrPoll(2000);
      return;
    }
    finishVkQrWithError(res.error || 'VK не завершил QR-вход');
    return;
  }
  if (state === 'expired') {
    finishVkQrWithError(res.error || 'QR-код истёк — нажми «Показать новый QR-код»');
    return;
  }
  if (state === 'declined') {
    finishVkQrWithError(res.error || 'Вход по QR отклонён в приложении VK');
    return;
  }
  if (state === 'need_password' || state === 'error') {
    finishVkQrWithError(res.error || 'VK не завершил QR-вход');
    return;
  }
  if (state === 'scanned' || state === 'completing' || state === 'waiting') {
    if (vkQrOtpAccepted) {
      vkQrStatus = 'completing';
      setVkLoginState('Код принят — завершаю вход и импорт…', false);
      scheduleVkQrPoll(1500);
      return;
    }
    vkQrStatus = state;
    renderVkQrStatus();
    scheduleVkQrPoll(state === 'scanned' ? 1500 : state === 'completing' ? 3000 : 2000);
    return;
  }
  scheduleVkQrPoll(2000);
}

function resetVkLoginChallenge() {
  stopVkWebPoll();
  resetVkQr();
  vkValidationSid = '';
  vkCaptchaSid = '';
  vkWebFlowId = '';
  vkWebStage = '';
  vkWebMethod = '';
  vkWebCanSkipPassword = false;
  const box2fa = $('vk2faBox');
  if (box2fa) box2fa.hidden = true;
  hideVkCaptcha();
  setVkOtpBtn(false);
  setVkLoginBtn('Войти в VK', false);
  const codeInput = $('vk2faInput');
  if (codeInput) codeInput.value = '';
}

function startVkWebPoll() {
  stopVkWebPoll();
  vkWebPollStartedAt = Date.now();
  // One status check every 10s: faster polling looks like a brute-force loop
  // to VK and triggers a fresh captcha after every solve.
  vkWebPollTimer = setInterval(() => {
    pollVkWebStatus();
  }, 10000);
}

function showVkCaptcha(url, message) {
  vkWebStage = 'captcha';
  const box = $('vkCaptchaBox');
  const frame = $('vkCaptchaFrame');
  if (!box || !frame) return;
  box.hidden = false;
  const hint = $('vkCaptchaHint');
  if (hint) {
    hint.textContent =
      message ||
      'Подтверди, что ты не робот — проверка откроется ниже, вход продолжится сам.';
  }
  if (url && frame.getAttribute('src') !== url) frame.src = url;
  setVkOtpBtn(false);
  setVkLoginBtn('Жду проверку VK…', true);
  startVkWebPoll();
}

function showVkNeedCode(res) {
  vkWebFlowId = String((res && res.flowId) || vkWebFlowId || '');
  vkWebStage = 'need_code';
  vkValidationSid = String((res && res.validationSid) || '');
  hideVkCaptcha();
  const method = String((res && res.validationMethod) || '').toLowerCase();
  vkWebMethod = method;
  vkWebCanSkipPassword = !!(res && res.canSkipPassword);
  setVkOtpBtn(false);
  const box = $('vk2faBox');
  const waitingMax = method === 'max_messenger';
  if (box) box.hidden = waitingMax;
  if (waitingMax) {
    stopVkWebPoll();
    vkWebPollStartedAt = Date.now();
    setVkLoginBtn('Жду подтверждение MAX…', true);
    setVkLoginState(
      (res && res.error) || 'Подтверди вход в MAX — ждём подтверждения, вход продолжится сам.',
      false
    );
    startVkWebPoll();
    return;
  }
  const where =
    method === 'sms'
      ? ' из SMS'
      : method === 'email'
        ? ' из письма'
        : method === 'push'
          ? ' из приложения VK'
          : method === 'max_code' || method === 'max_messenger'
            ? ' из MAX'
            : method === 'official_messenger'
              ? ' из официального мессенджера VK'
              : method === 'codegen'
                ? ' из приложения VK (код-генератор)'
                : method === 'reserve_code'
                  ? ' резервный'
                  : method === 'telegram' || method === 'viber' || method === 'whatsapp'
                    ? ` из ${method}`
                    : method === 'callreset' || method === 'call_in'
                      ? ' звонком'
                      : method
                        ? ` (${method})`
                        : ' из SMS, MAX или приложения VK';
  const hint = $('vk2faHint');
  const codeHint = String((res && res.codeHint) || '').trim();
  if (hint) {
    hint.textContent =
      'Код подтверждения VK' + where + (codeHint ? ` · ${codeHint}` : '');
  }
  setVkLoginBtn('Подтвердить код', false);
  setVkLoginState(
    (res && res.error) || 'VK отправил код подтверждения — введи его и нажми «Подтвердить код».',
    false
  );
  const input = $('vk2faInput');
  if (input) {
    input.focus();
    if (input.select) input.select();
  }
}

async function pollVkWebStatus() {
  const waitingMax = vkWebStage === 'need_code' && vkWebMethod === 'max_messenger';
  if (vkWebPollBusy || !vkWebFlowId || (vkWebStage !== 'captcha' && !waitingMax)) return;
  if (Date.now() - vkWebPollStartedAt > 15 * 60 * 1000) {
    stopVkWebPoll();
    hideVkCaptcha();
    if (waitingMax) {
      vkWebStage = '';
      setVkLoginBtn('Войти в VK', false);
      setVkLoginState('Подтверждение в MAX не пришло — начни вход заново.');
    } else {
      vkWebStage = '';
      setVkLoginBtn('Войти в VK', false);
      setVkLoginState('Проверка VK не завершилась — нажми «Войти в VK» ещё раз.');
    }
    return;
  }
  vkWebPollBusy = true;
  let res = null;
  try {
    res = await api.vkWebLoginContinue({ flowId: vkWebFlowId });
  } catch {
    res = null;
  }
  vkWebPollBusy = false;
  const stillWaitingMax = vkWebStage === 'need_code' && vkWebMethod === 'max_messenger';
  if (!vkWebFlowId || (vkWebStage !== 'captcha' && !stillWaitingMax)) return;
  if (!res) return;
  if (vkWebStage === 'captcha') {
    if (res.needCaptcha && res.captchaUrl) {
      const frame = $('vkCaptchaFrame');
      const cur = frame ? frame.getAttribute('src') : '';
      if (cur !== res.captchaUrl) {
        if (frame) frame.src = res.captchaUrl;
        if (res.error && $('vkCaptchaHint')) $('vkCaptchaHint').textContent = res.error;
      }
      return;
    }
    if (res.state === 'captcha_pending') return;
  } else if (res.state === 'need_code' || res.needValidation) {
    if (res.state === 'need_code') {
      if (res.error && res.error !== 'Жду подтверждение входа в MAX…') {
        setVkLoginState(res.error, false);
      }
      return;
    }
  }
  stopVkWebPoll();
  hideVkCaptcha();
  vkWebStage = '';
  vkWebMethod = '';
  if (res.needValidation) {
    showVkNeedCode(res);
    return;
  }
  if (res.needPassword || res.state === 'need_password') {
    vkWebStage = 'need_password';
    vkWebCanSkipPassword = !!res.canSkipPassword;
    setVkOtpBtn(!vkWebCanSkipPassword);
    await completeVkWebLogin({});
    return;
  }
  setVkLoginBtn('Войти в VK', false);
  if (res.state === 'expired' || res.state === 'error') {
    vkWebFlowId = '';
    setVkLoginState(res.error || 'Сессия входа истекла — начни заново.');
  } else {
    setVkLoginState(res.error || 'VK не завершил вход');
    if (!res.needPassword) vkWebFlowId = '';
  }
}

async function completeVkWebLogin({ code = '' } = {}) {
  if (vkLoginBusy) return;
  if (!vkWebFlowId) {
    setVkLoginBtn('Войти в VK', false);
    setVkLoginState('Сессия входа истекла — начни заново.');
    return;
  }
  const password = $('vkPassInput').value;
  if (vkWebStage !== 'need_code' && !vkWebCanSkipPassword && !password) {
    vkWebStage = 'need_password';
    setVkLoginBtn('Войти в VK', false);
    setVkOtpBtn(true);
    setVkLoginState('Введи пароль VK и нажми «Войти в VK» — или войди по коду из SMS / MAX.');
    return;
  }
  vkLoginBusy = true;
  setVkLoginBtn('Проверяю VK…', true);
  setVkLoginState('Проверяю вход VK…', false);
  try {
    // After OTP/MAX VK marks the login can_skip_password; don't send the
    // typed password back and spend VK's password-attempt quota.
    const res = await api.vkWebLoginComplete({
      flowId: vkWebFlowId,
      password: vkWebCanSkipPassword ? '' : password,
      code,
    });
    await handleVkWebCompleteResult(res);
  } catch (e) {
    setVkLoginBtn(vkWebStage === 'need_code' ? 'Подтвердить код' : 'Войти в VK', false);
    setVkLoginState('VK: ' + ((e && e.message) || 'ошибка входа'));
  } finally {
    vkLoginBusy = false;
  }
}

async function handleVkWebCompleteResult(res) {
  if (!res || typeof res !== 'object') {
    setVkLoginBtn('Войти в VK', false);
    setVkLoginState('VK не ответил');
    return;
  }
  const cookies = res.cookies || {};
  if (res.ok && cookies.p && (cookies.remixsid || cookies.remixsid6)) {
    $('vkPassInput').value = '';
    $('vk2faInput').value = '';
    resetVkLoginChallenge();
    setVkLoginState('');
    state.config.vkToken = '';
    state.config.vkTokenKind = '';
    state.config.vkExpiresAt = 0;
    state.config.vkP = String(cookies.p);
    state.config.vkRemixsid = String(cookies.remixsid || cookies.remixsid6);
    state.config.vkRemixsid6 = String(cookies.remixsid6 || '');
    state.config.vkRemixnsid = String(cookies.remixnsid || '');
    state.config.vkUid = String(res.userId || '');
    state.config.vkName = String(res.name || '');
    syncVkApiCookies();
    persist();
    toast(`VK подключён${res.name ? ': ' + res.name : ''}`);
    renderVkUI();
    await runVkImport();
    return;
  }
  if (res.needValidation) {
    showVkNeedCode(res);
    return;
  }
  if (res.needCaptcha && res.captchaUrl) {
    showVkCaptcha(res.captchaUrl, res.error || '');
    return;
  }
  if (res.state === 'expired') {
    resetVkLoginChallenge();
    setVkLoginState(res.error || 'Сессия входа истекла — начни заново.');
    return;
  }
  if (res.needPassword) {
    vkWebStage = 'need_password';
    vkWebCanSkipPassword = !!res.canSkipPassword;
    setVkLoginBtn('Войти в VK', false);
    setVkOtpBtn(!vkWebCanSkipPassword);
    setVkLoginState(res.error || 'Введи пароль VK.');
    if (!vkWebCanSkipPassword) $('vkPassInput').focus();
    return;
  }
  if (vkPasswordLocked(res)) {
    // Keep the flow alive: VK blocks password attempts but still allows the
    // confirmation-code path on the same login flow.
    const pass = $('vkPassInput');
    if (pass) pass.value = '';
    vkWebStage = 'need_password';
    setVkLoginBtn('Войти в VK', false);
    setVkOtpBtn(true);
    setVkLoginState(
      res.error ||
        'VK временно заблокировал вход по паролю для этого аккаунта. Нажми «Войти по коду из SMS / MAX».'
    );
    return;
  }
  if (res.errorType === 'captcha_loop') {
    resetVkLoginChallenge();
    setVkLoginState(res.error || 'VK несколько раз подряд требует проверку робота — попробуй позже.');
    return;
  }
  setVkLoginBtn(vkWebStage === 'need_code' ? 'Подтвердить код' : 'Войти в VK', false);
  setVkLoginState(res.error || 'VK не завершил вход');
}

function vkPasswordLocked(res) {
  if (!res || typeof res !== 'object') return false;
  const type = String(res.errorType || '').toLowerCase();
  return (
    type.includes('password_bruteforce') ||
    type === 'flood' ||
    res.code === 9 ||
    res.code === 6 ||
    /слишком много попыток входа/i.test(String(res.error || ''))
  );
}

async function submitVkLogin() {
  if (vkLoginBusy) return;
  const login = $('vkLoginInput').value.trim();
  const password = $('vkPassInput').value;
  const code = $('vk2faBox') && !$('vk2faBox').hidden ? $('vk2faInput').value.trim() : '';

  // Existing flow: OTP retry, password retry, or smart captcha in progress.
  if (vkWebFlowId) {
    if (vkWebStage === 'captcha') return;
    if (vkWebStage === 'need_code') {
      if (!code) {
        setVkLoginState('Введи код подтверждения VK.');
        $('vk2faInput').focus();
        return;
      }
      await completeVkWebLogin({ code });
      return;
    }
    if (vkWebStage === 'need_password') {
      if (!password && !vkWebCanSkipPassword) {
        setVkLoginState('Введи пароль VK.');
        $('vkPassInput').focus();
        return;
      }
      await completeVkWebLogin({});
      return;
    }
  }

  if (!login) {
    setVkLoginState('Введи логин VK (телефон или email).');
    $('vkLoginInput').focus();
    return;
  }
  resetVkLoginChallenge();
  vkLoginBusy = true;
  setVkLoginBtn('Вхожу в VK…', true);
  setVkLoginState('Открываю вход VK…', false);
  let handoff = false;
  try {
    const res = await api.vkWebLoginStart({ login });
    if (!res || typeof res !== 'object') throw new Error('VK не ответил');
    if (res.flowId) vkWebFlowId = String(res.flowId);
    if (res.needCaptcha && res.captchaUrl) {
      showVkCaptcha(res.captchaUrl, res.error || '');
      return;
    }
    if (res.needValidation) {
      showVkNeedCode(res);
      return;
    }
    if (res.needPassword) {
      vkWebStage = 'need_password';
      vkWebCanSkipPassword = !!res.canSkipPassword;
      setVkOtpBtn(!vkWebCanSkipPassword);
      vkLoginBusy = false;
      handoff = true;
      await completeVkWebLogin({});
      return;
    }
    vkWebFlowId = '';
    if (vkPasswordLocked(res)) {
      const pass = $('vkPassInput');
      if (pass) pass.value = '';
    }
    setVkLoginBtn('Войти в VK', false);
    setVkLoginState(res.error || 'VK не завершил вход');
  } catch (e) {
    vkWebFlowId = '';
    setVkLoginBtn('Войти в VK', false);
    setVkLoginState('VK: ' + ((e && e.message) || 'ошибка входа'));
  } finally {
    if (!handoff) vkLoginBusy = false;
  }
}

async function submitVkWebOtp() {
  if (vkLoginBusy) return;
  if (!vkWebFlowId) {
    setVkOtpBtn(false);
    setVkLoginState('Сессия входа истекла — нажми «Войти в VK» ещё раз.');
    return;
  }
  const btn = $('vkOtpBtn');
  vkLoginBusy = true;
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Отправляю код…';
  }
  setVkLoginState('Прошу VK прислать код подтверждения…', false);
  try {
    const res = await api.vkWebLoginOtp({ flowId: vkWebFlowId });
    if (res && res.needCaptcha && res.captchaUrl) {
      showVkCaptcha(res.captchaUrl, res.error || '');
      return;
    }
    if (res && res.needValidation) {
      showVkNeedCode(res);
      return;
    }
    if (res && res.state === 'expired') {
      resetVkLoginChallenge();
      setVkLoginState(res.error || 'Сессия входа истекла — начни заново.');
      return;
    }
    if (res && res.needPassword && res.canSkipPassword) {
      vkWebStage = 'need_password';
      vkWebCanSkipPassword = true;
      vkLoginBusy = false;
      await completeVkWebLogin({});
      return;
    }
    setVkLoginState((res && res.error) || 'VK не отправил код подтверждения');
  } catch (e) {
    setVkLoginState('VK: ' + ((e && e.message) || 'ошибка отправки кода'));
  } finally {
    vkLoginBusy = false;
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Войти по коду из SMS / MAX';
    }
  }
}

async function applyVkAccessToken() {
  if (vkLoginBusy) return;
  const input = $('vkAccessTokenInput');
  const token = input.value.trim().replace(/^["']|["']$/g, '');
  if (!token || token.length < 20 || /\s/.test(token)) {
    setVkLoginState('Вставь access_token веб-клиента vk.com одной строкой.');
    return;
  }
  vkLoginBusy = true;
  $('vkTokenApplyBtn').disabled = true;
  setVkLoginState('Проверяю токен VK…', false);
  const before = {
    token: state.config.vkToken,
    kind: state.config.vkTokenKind,
    expiresAt: state.config.vkExpiresAt,
    uid: state.config.vkUid,
    name: state.config.vkName,
  };
  try {
    state.config.vkToken = token;
    state.config.vkTokenKind = 'web';
    state.config.vkExpiresAt = 0;
    state.config.vkP = '';
    state.config.vkRemixsid = '';
    state.config.vkRemixsid6 = '';
    state.config.vkRemixnsid = '';
    syncVkApiCookies();
    const users = await api.vkCall(token, 'users.get', { fields: 'photo_100' });
    const user = Array.isArray(users) ? users[0] : users;
    if (!user || !user.id) throw new Error('VK не вернул профиль');
    const name = [user.first_name, user.last_name].filter(Boolean).join(' ') || `id${user.id}`;
    state.config.vkUid = String(user.id);
    state.config.vkName = name;
    syncVkApiCookies();
    persist();
    input.value = '';
    setVkLoginState('');
    toast(`VK подключён: ${name}`);
    renderVkUI();
    await runVkImport();
  } catch (e) {
    state.config.vkToken = before.token;
    state.config.vkTokenKind = before.kind;
    state.config.vkExpiresAt = before.expiresAt;
    state.config.vkUid = before.uid;
    state.config.vkName = before.name;
    syncVkApiCookies();
    persist();
    setVkLoginState('VK не принял токен: ' + ((e && e.message) || 'ошибка'));
  } finally {
    vkLoginBusy = false;
    $('vkTokenApplyBtn').disabled = false;
  }
}

function vkTokenAlive() {
  if (vkHasCookies()) return true;
  if (!state.config.vkToken) return false;
  const exp = Number(state.config.vkExpiresAt) || 0;
  return !exp || exp > Date.now();
}

function renderVkUI() {
  const hasCookies = vkHasCookies();
  const logged = hasCookies || !!state.config.vkToken;
  const alive = vkTokenAlive();
  const expired = logged && !alive;
  const how = hasCookies
    ? ' · cookies → web_token через прокси'
    : logged
      ? state.config.vkTokenKind === 'web'
        ? ' · access_token VK'
        : ' · токен VK'
      : '';
  $('vkStatus').textContent = logged
    ? `Подключён${state.config.vkName ? ': ' + state.config.vkName : ''}${how}${expired ? ' · токен истёк, войди заново' : ''}`
    : 'Не подключён';
  $('vkStatus').className = 'status' + (logged && alive ? ' ok' : expired ? ' err' : '');
  const loginBox = $('vkLoginBox');
  const showLogin = !(logged && alive);
  if (loginBox) loginBox.hidden = !showLogin;
  $('vkImportBtn').hidden = !logged;
  $('vkLogoutBtn').hidden = !logged;
  $('vkCodeBox').hidden = logged && alive;
}

async function applyVkCookies() {
  const c = Vk.normalizeVkCookies($('vkPInput').value, $('vkRemixsidInput').value, '');
  if (!c.p || !c.remixsid) {
    $('vkStatus').textContent = 'Нужны обе cookie: p и remixsid. Скопируй значения из Chrome и вставь в оба поля.';
    $('vkStatus').className = 'status err';
    return;
  }
  $('vkCookieApplyBtn').disabled = true;
  $('vkStatus').textContent = 'Получаю web_token через прокси и проверяю вход…';
  $('vkStatus').className = 'status';
  try {
    const users = await api.vkWebCall(c, 'users.get', { fields: 'photo_100' });
    const user = Array.isArray(users) ? users[0] : users;
    if (!user || !user.id) throw new Error('VK не вернул профиль');
    const name = [user.first_name, user.last_name].filter(Boolean).join(' ') || `id${user.id}`;
    state.config.vkP = c.p;
    state.config.vkRemixsid = c.remixsid;
    state.config.vkRemixsid6 = '';
    state.config.vkRemixnsid = '';
    state.config.vkToken = '';
    state.config.vkTokenKind = '';
    state.config.vkExpiresAt = 0;
    state.config.vkUid = String(user.id);
    state.config.vkName = name;
    syncVkApiCookies();
    persist();
    $('vkPInput').value = '';
    $('vkRemixsidInput').value = '';
    toast(`VK подключён: ${name}`);
    renderVkUI();
    await runVkImport();
  } catch (e) {
    syncVkApiCookies();
    const hint =
      e.code === 5 || /web_token|invalid|cookie/i.test(e.message)
        ? ' Проверь, что скопированы именно cookies p и remixsid для vk.com (или vk.ru), и попробуй снова.'
        : '';
    $('vkStatus').textContent = 'VK не принял cookies: ' + e.message + hint;
    $('vkStatus').className = 'status err';
  } finally {
    $('vkCookieApplyBtn').disabled = false;
  }
}

async function runVkImport() {
  if (vkRunning) return;
  syncVkApiCookies();
  const hasCookies = vkHasCookies();
  const token = state.config.vkToken || '';
  if (!hasCookies && !token) {
    $('vkStatus').textContent = 'Войди в VK по QR-коду — импорт запустится сам.';
    $('vkStatus').className = 'status err';
    return;
  }
  vkRunning = true;
  state.config.vkToken = token;
  persist();
  resetScopedLog('vkLog');
  $('vkImportBtn').disabled = true;
  $('vkStatus').textContent = 'Импортирую VK…';
  $('vkStatus').className = 'status';
  try {
    const result = await Vk.importVk(api, token || 'web-cookies', vkLog);
    Store.mergeImport(state, result);
    if (result.profile) {
      state.config.vkUid = String(result.profile.id || state.config.vkUid || '');
      state.config.vkName = result.profile.name || state.config.vkName || '';
    }
    persist();
    toast('Импорт VK завершён');
    renderVkUI();
    $('vkStatus').textContent = `Импортировано: ${result.tracks.length} треков, ${result.playlists.length} плейлистов`;
    $('vkStatus').className = 'status ok';
    renderCatalog();
    if (queue.kind !== 'wave') buildWavePreview();
  } catch (e) {
    vkLog('ОШИБКА: ' + e.message);
    if (e.code === 5) {
      if (hasCookies) {
        state.config.vkP = '';
        state.config.vkRemixsid = '';
        state.config.vkRemixsid6 = '';
        state.config.vkRemixnsid = '';
        syncVkApiCookies();
        persist();
        renderVkUI();
        $('vkStatus').textContent =
          'VK отклонил сессию: ' + e.message + '. Войди в VK заново по QR-коду.';
        $('vkStatus').className = 'status err';
      } else {
        state.config.vkToken = '';
        state.config.vkTokenKind = '';
        state.config.vkExpiresAt = 0;
        persist();
        renderVkUI();
        $('vkStatus').textContent = 'Токен отклонён VK — войди заново';
        $('vkStatus').className = 'status err';
      }
    } else if (e.code === 6) {
      $('vkStatus').textContent =
        'VK ограничил частоту запросов (код 6). Токен сохранён — подожди минуту и нажми «Импортировать заново».';
      $('vkStatus').className = 'status err';
    } else if (e.code === 15 || e.code === 1051) {
      $('vkStatus').textContent =
        'VK не дал доступ к музыке (код ' + e.code + '): ' + e.message + '. Войди через QR-код VK заново.';
      $('vkStatus').className = 'status err';
    } else {
      $('vkStatus').textContent = 'Ошибка импорта: ' + e.message;
      $('vkStatus').className = 'status err';
    }
  } finally {
    vkRunning = false;
    $('vkImportBtn').disabled = false;
  }
}

function vkLogout() {
  state.config.vkToken = '';
  state.config.vkTokenKind = '';
  state.config.vkP = '';
  state.config.vkRemixsid = '';
  state.config.vkRemixsid6 = '';
  state.config.vkRemixnsid = '';
  state.config.vkUid = '';
  state.config.vkName = '';
  state.config.vkExpiresAt = 0;
  try {
    localStorage.removeItem('vkmu_vkid_pkce_v1');
  } catch {
    // ignore storage errors
  }
  syncVkApiCookies();
  persist();
  $('vkLog').hidden = true;
  $('vkLog').textContent = '';
  $('vkLoginInput').value = '';
  $('vkPassInput').value = '';
  $('vkAccessTokenInput').value = '';
  $('vkPInput').value = '';
  $('vkRemixsidInput').value = '';
  resetVkLoginChallenge();
  setVkLoginState('');
  renderVkUI();
}

/* ------------------------------------------------------------------ */
/*  Accounts + cloud library sync                                      */
/* ------------------------------------------------------------------ */
function accountHasSession() {
  return !!(accountSync.session && accountSync.session.token);
}

function accountDeviceInfo() {
  return {
    platform: deviceProfile.platform || '',
    label: deviceProfile.label || '',
    browser: deviceProfile.browser || '',
    standalone: !!deviceProfile.standalone,
    app: 'pwa',
  };
}

function markAccountDirty() {
  if (!accountHasSession()) return;
  accountSync.generation++;
  if (!accountSync.session.dirty) {
    accountSync.session.dirty = true;
    Account.saveAccountSession(accountSync.session);
  }
  scheduleAccountSync();
}

function scheduleAccountSync(delay = ACCOUNT_SYNC_DEBOUNCE_MS) {
  if (!accountHasSession()) return;
  if (accountSync.timer) clearTimeout(accountSync.timer);
  const since = Date.now() - accountSync.lastAttemptAt;
  const minWait = since < ACCOUNT_SYNC_MIN_GAP_MS ? ACCOUNT_SYNC_MIN_GAP_MS - since : 0;
  const wait = Math.max(400, Number(delay) || 0, minWait);
  accountSync.timer = setTimeout(() => {
    accountSync.timer = null;
    runAccountSync({ silent: true }).catch(() => {});
  }, wait);
}

function applyAccountLibrary(data) {
  if (!data || typeof data !== 'object') return false;
  const before = JSON.stringify(Store.buildSyncData(state));
  Store.applySyncData(state, data);
  const syncedVolume = clampVolume(state.config.volume);
  if (syncedVolume !== player.volume) applyVolume(syncedVolume);
  const changed = before !== JSON.stringify(Store.buildSyncData(state));
  if (changed) {
    Store.saveState(state);
    refreshLibraryViews();
    trace('account', 'library-updated', {
      tracks: Object.keys(state.catalog || {}).length,
      favorites: (state.favorites || []).length,
      playlists: (state.playlists || []).length,
      history: (state.history || []).length,
    });
  }
  return changed;
}

async function runAccountSync({ silent = true, merge = false } = {}) {
  if (!accountHasSession()) {
    renderAccountUI();
    return false;
  }
  if (accountSync.busy) {
    accountSync.again = true;
    if (merge) accountSync.mergeNext = true;
    return false;
  }
  const session = accountSync.session;
  const base = Account.accountBaseUrl();
  const token = session.token;
  const wantMerge = !!merge || !!accountSync.mergeNext;
  accountSync.mergeNext = false;
  const hasLocalChanges = !!session.dirty || wantMerge;
  const generation = accountSync.generation;
  accountSync.busy = true;
  accountSync.lastAttemptAt = Date.now();
  renderAccountUI();
  try {
    if (hasLocalChanges) {
      const res = await Account.syncAccountLibrary(base, token, {
        data: Store.buildSyncData(state),
        baseRev: wantMerge ? null : Number(session.rev) || 0,
        device: accountDeviceInfo(),
      });
      if (accountSync.session !== session) return false;
      accountSync.session.rev = Number(res.rev) || 0;
      if (accountSync.generation === generation) {
        applyAccountLibrary(res.data);
        accountSync.session.dirty = false;
        accountSync.session.lastSyncAt = Date.now();
        Account.saveAccountSession(accountSync.session);
      } else {
        // Local edits landed mid-request: keep them, re-merge against the new rev.
        accountSync.session.dirty = true;
        accountSync.mergeNext = true;
        Account.saveAccountSession(accountSync.session);
        accountSync.again = true;
      }
    } else {
      const res = await Account.pullAccountLibrary(base, token);
      if (accountSync.session !== session) return false;
      if (Number(res.rev) > (Number(session.rev) || 0) && res.data) {
        if (accountSync.generation === generation) {
          applyAccountLibrary(res.data);
          accountSync.session.rev = Number(res.rev) || 0;
          accountSync.session.lastSyncAt = Date.now();
          Account.saveAccountSession(accountSync.session);
        } else {
          accountSync.mergeNext = true;
          accountSync.again = true;
        }
      }
    }
    accountSync.lastError = '';
    return true;
  } catch (e) {
    const status = Number(e && e.status) || 0;
    const msg = e && e.message ? e.message : String(e);
    if (status === 401) {
      accountSync.session = null;
      accountSync.mergeNext = false;
      accountSync.again = false;
      Account.saveAccountSession(null);
      accountSync.lastError = msg || 'Сессия истекла — войди заново';
      syncLogAccessUI();
      trace('account', 'session-expired', { error: accountSync.lastError });
      toast('Аккаунт: ' + accountSync.lastError, 3200);
    } else {
      accountSync.lastError = msg;
      trace('account', 'sync-failed', { error: msg });
      if (!silent) toast('Аккаунт: ' + msg, 3200);
    }
    return false;
  } finally {
    accountSync.busy = false;
    renderAccountUI();
    if (accountSync.again && accountHasSession()) {
      accountSync.again = false;
      scheduleAccountSync(1500);
    }
  }
}

async function accountAuth(mode) {
  if (accountSync.formBusy) return;
  const loginEl = $('accountLoginInput');
  const passEl = $('accountPasswordInput');
  const login = loginEl ? loginEl.value.trim() : '';
  const password = passEl ? passEl.value : '';
  const loginErr = Account.validateLogin(login);
  if (loginErr) {
    accountSync.lastError = loginErr;
    renderAccountUI();
    return;
  }
  const passErr = mode === 'register'
    ? Account.validatePassword(password)
    : password ? '' : 'Введи пароль';
  if (passErr) {
    accountSync.lastError = passErr;
    renderAccountUI();
    return;
  }
  accountSync.formBusy = true;
  accountSync.lastError = '';
  renderAccountUI();
  const base = Account.accountBaseUrl();
  try {
    const res = mode === 'register'
      ? await Account.registerAccount(base, { login, password, device: accountDeviceInfo() })
      : await Account.loginAccount(base, { login, password, device: accountDeviceInfo() });
    if (!res || !res.token) throw new Error('Сервер не выдал токен сессии');
    accountSync.session = {
      token: String(res.token),
      login: String((res.user && res.user.login) || login),
      uid: String((res.user && res.user.uid) || ''),
      expiresAt: Number(res.expiresAt) || 0,
      rev: 0,
      dirty: false,
      lastSyncAt: 0,
      admin: !!(res.user && res.user.admin),
    };
    Account.saveAccountSession(accountSync.session);
    if (passEl) passEl.value = '';
    syncLogAccessUI();
    startAccountPolling();
    trace('account', mode === 'register' ? 'registered' : 'logged-in', { login: accountSync.session.login });
    accountSync.formBusy = false;
    renderAccountUI();
    toast(mode === 'register' ? 'Аккаунт создан — синхронизирую музыку' : 'Вход выполнен — синхронизирую музыку', 2400);
    await runAccountSync({ silent: false, merge: true });
  } catch (e) {
    accountSync.lastError = e && e.message ? e.message : String(e);
    trace('account', mode === 'register' ? 'register-failed' : 'login-failed', { error: accountSync.lastError });
  } finally {
    accountSync.formBusy = false;
    renderAccountUI();
  }
}

async function accountLogout() {
  if (!accountHasSession()) return;
  const token = accountSync.session.token;
  if (accountSync.timer) {
    clearTimeout(accountSync.timer);
    accountSync.timer = null;
  }
  accountSync.session = null;
  accountSync.lastError = '';
  accountSync.mergeNext = false;
  accountSync.again = false;
  Account.saveAccountSession(null);
  syncLogAccessUI();
  renderAccountUI();
  try {
    await Account.logoutAccount(Account.accountBaseUrl(), token);
  } catch {
    // token stays valid server-side until TTL; local copy is already gone
  }
  trace('account', 'logout');
  toast('Вы вышли из аккаунта. Музыка осталась на устройстве', 2600);
}

async function manualAccountSync() {
  if (!accountHasSession()) return;
  accountSync.lastError = '';
  const ok = await runAccountSync({ silent: false });
  if (ok) toast('Синхронизировано', 1600);
  renderAccountUI();
}

async function accountChangePassword() {
  if (!accountHasSession() || accountSync.formBusy) return;
  const currentEl = $('accountCurrentPassword');
  const nextEl = $('accountNewPassword');
  const current = currentEl ? currentEl.value : '';
  const next = nextEl ? nextEl.value : '';
  if (!current) {
    accountSync.lastError = 'Введи текущий пароль';
    renderAccountUI();
    return;
  }
  const err = Account.validatePassword(next);
  if (err) {
    accountSync.lastError = err;
    renderAccountUI();
    return;
  }
  accountSync.formBusy = true;
  accountSync.lastError = '';
  renderAccountUI();
  try {
    await Account.changeAccountPassword(Account.accountBaseUrl(), accountSync.session.token, { current, next });
    if (currentEl) currentEl.value = '';
    if (nextEl) nextEl.value = '';
    toast('Пароль изменён. Остальные устройства нужно войти заново', 2800);
    trace('account', 'password-changed');
  } catch (e) {
    accountSync.lastError = e && e.message ? e.message : String(e);
  } finally {
    accountSync.formBusy = false;
    renderAccountUI();
  }
}

async function accountDelete() {
  if (!accountHasSession() || accountSync.formBusy) return;
  const passEl = $('accountCurrentPassword');
  const password = passEl ? passEl.value : '';
  if (!password) {
    accountSync.lastError = 'Введи пароль для удаления аккаунта';
    renderAccountUI();
    return;
  }
  if (!window.confirm('Удалить аккаунт и облачную копию музыки? На этом устройстве музыка останется.')) return;
  accountSync.formBusy = true;
  accountSync.lastError = '';
  renderAccountUI();
  try {
    await Account.deleteAccount(Account.accountBaseUrl(), accountSync.session.token, { password });
    if (passEl) passEl.value = '';
    accountSync.session = null;
    accountSync.mergeNext = false;
    accountSync.again = false;
    Account.saveAccountSession(null);
    syncLogAccessUI();
    toast('Аккаунт и облачная копия удалены', 2600);
    trace('account', 'deleted');
  } catch (e) {
    accountSync.lastError = e && e.message ? e.message : String(e);
  } finally {
    accountSync.formBusy = false;
    renderAccountUI();
  }
}

function accountCountsLine() {
  const favCount = (state.favorites || []).length + (state.onlineFavorites || []).length;
  return `Треков: ${Object.keys(state.catalog || {}).length} · Избранное: ${favCount} · Плейлисты: ${(state.playlists || []).length} · История: ${(state.history || []).length}`;
}

function renderAccountUI() {
  const out = $('accountSignedOut');
  const inn = $('accountSignedIn');
  const statusEl = $('accountStatus');
  if (!out || !inn || !statusEl) return;
  const session = accountSync.session;
  const hasSession = !!(session && session.token);
  out.hidden = hasSession;
  inn.hidden = !hasSession;
  const busy = accountSync.formBusy;
  const loginBtn = $('accountLoginBtn');
  const regBtn = $('accountRegisterBtn');
  const syncBtn = $('accountSyncBtn');
  const logoutBtn = $('accountLogoutBtn');
  const changeBtn = $('accountChangePasswordBtn');
  const deleteBtn = $('accountDeleteBtn');
  if (loginBtn) loginBtn.disabled = busy;
  if (regBtn) regBtn.disabled = busy;
  if (syncBtn) syncBtn.disabled = busy || accountSync.busy;
  if (logoutBtn) logoutBtn.disabled = busy;
  if (changeBtn) changeBtn.disabled = busy;
  if (deleteBtn) deleteBtn.disabled = busy;

  let text = '';
  let cls = 'status';
  if (!hasSession) {
    if (accountSync.lastError) {
      text = accountSync.lastError;
      cls = 'status err';
    } else if (busy) {
      text = 'Подключаюсь к серверу аккаунтов…';
    } else {
      text = 'Войди или создай аккаунт — избранное, плейлисты, история и настройки волны будут в облаке.';
    }
  } else {
    const who = $('accountWho');
    if (who) who.textContent = `Вы вошли: ${session.login || 'аккаунт'} · ${accountCountsLine()}`;
    if (accountSync.lastError) {
      text = accountSync.lastError;
      cls = 'status err';
    } else if (busy) {
      text = 'Отправляю изменения…';
    } else if (accountSync.busy) {
      text = 'Синхронизация…';
    } else if (session.dirty) {
      text = 'Есть локальные изменения — отправлю в облако…';
    } else if (session.lastSyncAt) {
      const d = new Date(session.lastSyncAt);
      const hh = String(d.getHours()).padStart(2, '0');
      const mm = String(d.getMinutes()).padStart(2, '0');
      text = `Сохранено в облаке в ${hh}:${mm}`;
      cls = 'status ok';
    } else {
      text = 'Готово к синхронизации';
    }
  }
  statusEl.textContent = text;
  statusEl.className = cls;
}

function startAccountPolling() {
  if (accountSync.pollTimer) return;
  accountSync.pollTimer = setInterval(() => {
    if (!accountHasSession()) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    runAccountSync({ silent: true }).catch(() => {});
  }, ACCOUNT_POLL_MS);
}

async function refreshAccountAccess() {
  if (!accountHasSession()) return;
  try {
    const res = await Account.fetchAccountMe(Account.accountBaseUrl(), accountSync.session.token);
    const user = res && res.user;
    if (!user || !accountSync.session) return;
    const wasAdmin = !!accountSync.session.admin;
    accountSync.session.login = String(user.login || accountSync.session.login);
    accountSync.session.admin = !!user.admin;
    Account.saveAccountSession(accountSync.session);
    if (wasAdmin !== !!accountSync.session.admin) syncLogAccessUI();
    renderAccountUI();
  } catch {
    // session/auth errors are handled by runAccountSync; keep current UI flags
  }
}

function initAccountSync() {
  syncLogAccessUI();
  renderAccountUI();
  if (!accountHasSession()) return;
  startAccountPolling();
  refreshAccountAccess();
  setTimeout(() => {
    if (accountHasSession()) runAccountSync({ silent: true }).catch(() => {});
  }, 700);
}

/* ------------------------------------------------------------------ */
/*  Tabs + wiring                                                      */
/* ------------------------------------------------------------------ */
function setTab(name, options = {}) {
  const prevTab = currentTab;
  currentTab = name;
  document.querySelectorAll('.tab').forEach((sec) => {
    sec.hidden = sec.id !== `view-${name}`;
  });
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === name);
  });
  if (platformBackEnabled() && tabHistoryReady && !(options && options.fromHistory) && name !== prevTab) {
    pushHistoryState({ vkmuTab: name });
  }
  if (name === 'home') renderHome();
  if (name === 'catalog') renderCatalog();
  if (name === 'wave') {
    renderWave();
    // Opening the wave tab warms the first preview rows immediately so the
    // start tap has a ready stream.
    if (queue.kind !== 'wave') prefetchNext();
    maybeReplenishWavePool();
  }
  if (name === 'favorites') renderFavorites();
  if (name === 'downloads') renderDownloads();
  if (name === 'settings') {
    checkHealth();
    renderLogs();
    renderAccountUI();
  }
}

/* ------------------------------------------------------------------ */
/*  Touch gestures (Yandex Music style): swipe down to collapse the     */
/*  player and queue sheets, swipe up on the mini player to open it,    */
/*  swipe left/right on the player to change tracks.                    */
/* ------------------------------------------------------------------ */
function wireGestures() {
  const isInteractive = (t) =>
    !!(t && typeof t.closest === 'function' && t.closest('button, input, select, a, textarea, label'));
  const npSheet = $('npSheet');
  const queueSheet = $('queueSheet');
  const bar = $('playerBar');

  // Full player: drag down to collapse, horizontal swipe to change track.
  if (npSheet) {
    const panel = npSheet.querySelector('.np-panel');
    if (panel) {
      let g = null;
      panel.addEventListener(
        'touchstart',
        (e) => {
          if (npSheet.hidden || e.touches.length !== 1) return;
          if (isInteractive(e.target)) return;
          const t = e.touches[0];
          g = { x: t.clientX, y: t.clientY, t: Date.now(), axis: '', dy: 0, rawDy: 0, lastDx: 0 };
        },
        { passive: true }
      );
      panel.addEventListener(
        'touchmove',
        (e) => {
          if (!g || e.touches.length !== 1) return;
          const t = e.touches[0];
          const dx = t.clientX - g.x;
          const dy = t.clientY - g.y;
          if (!g.axis) {
            if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
            if (Math.abs(dy) >= Math.abs(dx)) {
              const fromHeader = !!(e.target.closest && e.target.closest('.np-head, .np-art-wrap'));
              if (dy > 0 && (panel.scrollTop <= 0 || fromHeader)) {
                g.axis = 'y';
                npSheet.classList.add('dragging');
              } else {
                g = null;
                return;
              }
            } else {
              g.axis = 'x';
            }
          }
          if (g.axis === 'y') {
            e.preventDefault();
            const raw = Math.max(0, dy);
            const eased = raw <= 180 ? raw : 180 + (raw - 180) * 0.42;
            g.rawDy = raw;
            g.dy = eased;
            npSheet.style.transform = `translate3d(0, ${eased}px, 0)`;
          } else if (g.axis === 'x') {
            e.preventDefault();
            const clamped = Math.max(-140, Math.min(140, dx));
            g.lastDx = dx;
            panel.style.transform = `translate3d(${clamped * 0.22}px, 0, 0)`;
          }
        },
        { passive: false }
      );
      const end = () => {
        if (!g) return;
        const s = g;
        g = null;
        const dt = Math.max(1, Date.now() - s.t);
        npSheet.classList.remove('dragging');
        panel.style.transform = '';
        if (s.axis === 'y') {
          const v = s.rawDy / dt;
          if (s.dy > Math.min(120, (window.innerHeight || 600) * 0.16) || v > 0.55) {
            closeNowPlaying({ animate: true });
          } else {
            npSheet.style.transform = '';
          }
        } else if (s.axis === 'x') {
          const threshold = Math.min(70, (window.innerWidth || 360) * 0.18);
          if (s.lastDx <= -threshold) manualNext();
          else if (s.lastDx >= threshold) manualPrev();
        }
      };
      panel.addEventListener('touchend', end);
      panel.addEventListener('touchcancel', end);
    }
  }

  // Queue sheet: drag down to close (only when the list is at its top).
  if (queueSheet) {
    const panel = queueSheet.querySelector('.queue-panel');
    const list = $('queueList');
    if (panel) {
      let g = null;
      panel.addEventListener(
        'touchstart',
        (e) => {
          if (queueSheet.hidden || e.touches.length !== 1) return;
          if (isInteractive(e.target)) return;
          if (list && list.contains(e.target) && list.scrollTop > 0) return;
          const t = e.touches[0];
          g = { x: t.clientX, y: t.clientY, t: Date.now(), axis: '', dy: 0, rawDy: 0 };
        },
        { passive: true }
      );
      panel.addEventListener(
        'touchmove',
        (e) => {
          if (!g || e.touches.length !== 1) return;
          const t = e.touches[0];
          const dx = t.clientX - g.x;
          const dy = t.clientY - g.y;
          if (!g.axis) {
            if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
            if (Math.abs(dy) < Math.abs(dx) || dy <= 0) {
              g = null;
              return;
            }
            if (list && list.contains(e.target) && list.scrollTop > 0) {
              g = null;
              return;
            }
            g.axis = 'y';
            queueSheet.classList.add('dragging');
          }
          if (g.axis === 'y') {
            e.preventDefault();
            const raw = Math.max(0, dy);
            const eased = raw <= 180 ? raw : 180 + (raw - 180) * 0.42;
            g.rawDy = raw;
            g.dy = eased;
            panel.style.transform = `translate3d(0, ${eased}px, 0)`;
            const backdrop = $('queueBackdrop');
            if (backdrop) backdrop.style.opacity = String(Math.max(0.2, 1 - eased / 420));
          }
        },
        { passive: false }
      );
      const end = () => {
        if (!g) return;
        const s = g;
        g = null;
        const dt = Math.max(1, Date.now() - s.t);
        queueSheet.classList.remove('dragging');
        if (s.axis === 'y') {
          const v = s.rawDy / dt;
          if (s.dy > Math.min(110, (window.innerHeight || 600) * 0.14) || v > 0.55) {
            closeQueueSheet({ animate: true });
          } else {
            panel.style.transform = '';
            const backdrop = $('queueBackdrop');
            if (backdrop) backdrop.style.opacity = '';
          }
        } else {
          panel.style.transform = '';
        }
      };
      panel.addEventListener('touchend', end);
      panel.addEventListener('touchcancel', end);
    }
  }

  // Mini player bar: swipe up opens the full player, horizontal changes track.
  if (bar && npSheet) {
    let g = null;
    bar.addEventListener(
      'touchstart',
      (e) => {
        if (e.touches.length !== 1 || !currentTrack) return;
        if (isInteractive(e.target)) return;
        const t = e.touches[0];
        g = { x: t.clientX, y: t.clientY, t: Date.now(), axis: '', rawDy: 0, lastDx: 0 };
      },
      { passive: true }
    );
    bar.addEventListener(
      'touchmove',
      (e) => {
        if (!g || e.touches.length !== 1) return;
        const t = e.touches[0];
        const dx = t.clientX - g.x;
        const dy = t.clientY - g.y;
        if (!g.axis) {
          if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
          if (Math.abs(dy) >= Math.abs(dx)) {
            if (dy < 0) {
              g.axis = 'up';
              const h = npSheet.offsetHeight || window.innerHeight || 700;
              npSheet.hidden = false;
              npSheet.classList.add('dragging');
              npSheet.dataset.gestureDrag = '1';
              npSheet.style.transform = `translate3d(0, ${h}px, 0)`;
              document.body.classList.add('np-open');
              updateNowPlayingUI();
              onTimeUpdate(player.currentTime, player.duration || (currentTrack.durationMs || 0) / 1000);
            } else {
              g = null;
              return;
            }
          } else {
            g.axis = 'x';
          }
        }
        if (g.axis === 'up') {
          e.preventDefault();
          const h = npSheet.offsetHeight || window.innerHeight || 700;
          const offset = Math.max(0, h + dy);
          g.rawDy = dy;
          npSheet.style.transform = `translate3d(0, ${offset}px, 0)`;
        } else if (g.axis === 'x') {
          e.preventDefault();
          g.lastDx = dx;
        }
      },
      { passive: false }
    );
    const end = () => {
      if (!g) return;
      const s = g;
      g = null;
      const dt = Math.max(1, Date.now() - s.t);
      if (s.axis === 'up') {
        const h = npSheet.offsetHeight || window.innerHeight || 700;
        const moved = -s.rawDy;
        const velocity = moved / dt;
        npSheet.classList.remove('dragging');
        if (moved > Math.min(110, h * 0.18) || velocity > 0.5) {
          delete npSheet.dataset.gestureDrag;
          npSheet.style.transform = '';
          openNowPlaying();
        } else {
          npSheet.style.transform = 'translate3d(0, 100%, 0)';
          setTimeout(() => {
            if (npSheet.dataset.gestureDrag === '1') {
              delete npSheet.dataset.gestureDrag;
              npSheet.hidden = true;
              npSheet.style.transform = '';
              document.body.classList.remove('np-open');
            }
          }, 300);
        }
      } else if (s.axis === 'x') {
        const threshold = Math.min(60, (window.innerWidth || 360) * 0.16);
        if (s.lastDx <= -threshold) manualNext();
        else if (s.lastDx >= threshold) manualPrev();
      }
    };
    bar.addEventListener('touchend', end);
    bar.addEventListener('touchcancel', end);
  }
}

function wireEvents() {
  wireGestures();

  // Artist name in any track card / player -> autofill search and run it.
  document.addEventListener(
    'click',
    (e) => {
      const el = e.target && e.target.closest ? e.target.closest('[data-act="artist"]') : null;
      if (!el) return;
      const artist = String(el.getAttribute('data-artist') || el.textContent || '').trim();
      if (!artist) return;
      e.preventDefault();
      e.stopPropagation();
      searchByArtist(artist);
    },
    true
  );
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const el = e.target && e.target.closest ? e.target.closest('[data-act="artist"]') : null;
    if (!el) return;
    e.preventDefault();
    searchByArtist(el.getAttribute('data-artist') || el.textContent || '');
  });

  // home
  const homeRoot = $('homeRoot');
  if (homeRoot) {
    homeRoot.addEventListener('click', (e) => {
      const actEl = e.target.closest('[data-act]');
      const row = e.target.closest('.row-item');
      if (row) {
        const idx = Number(row.dataset.idx);
        const tracks = Store.historyTracks(state, 30);
        if (actEl && actEl.dataset.act === 'fav') {
          toggleFavTrack(tracks[idx]);
          return;
        }
        if (actEl && actEl.dataset.act === 'addpl') {
          openPlaylistSheet(tracks[idx]);
          return;
        }
        playRecentAt(idx);
        return;
      }
      if (!actEl) return;
      const act = actEl.dataset.act;
      if (act === 'homeContinue') handleHomeContinue();
      else if (act === 'homeQueue') openQueueSheet();
      else if (act === 'homeWave') {
        if (queue.kind === 'wave' && currentTrack) togglePlayback();
        else playWaveFrom(0, { userGesture: true });
      } else if (act === 'homeFavorites') {
        if (Store.favoriteTracks(state).length) playFavoritesAt(0);
      } else if (act === 'homeRecent') {
        if (Store.historyTracks(state, 30).length) playRecentAt(0);
      } else if (act === 'homePlaylist') playHomePlaylist(actEl.dataset.playlist);
      else if (act === 'homeArtist') playArtistPlaylist(actEl.dataset.artist);
      else if (act === 'homeAllPlaylists') setTab('catalog');
    });
  }

  // playback mode buttons (now-playing sheet + queue sheet)
  document.querySelectorAll('[data-playmode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.dataset.playmode === 'shuffle') toggleShuffle();
      else if (btn.dataset.playmode === 'repeat') cycleRepeat();
    });
  });

  // queue sheet
  const queueSheet = $('queueSheet');
  if (queueSheet) {
    $('queueClose').addEventListener('click', closeQueueSheet);
    $('queueBackdrop').addEventListener('click', closeQueueSheet);
    $('queueList').addEventListener('click', (e) => {
      const actBtn = e.target.closest('[data-qact]');
      if (actBtn) {
        e.stopPropagation();
        const idx = Number(actBtn.dataset.qidx);
        if (actBtn.dataset.qact === 'next') playQueueItemNext(idx);
        else if (actBtn.dataset.qact === 'remove') removeQueueItem(idx);
        return;
      }
      const row = e.target.closest('.queue-row');
      if (!row) return;
      const idx = Number(row.dataset.qidx);
      const picked = queue.tracks[idx];
      if (!picked) return;
      if (currentTrack && picked.id === currentTrack.id) {
        togglePlayback();
        return;
      }
      playQueue(idx, { userGesture: true });
    });
  }
  const npQueue = $('npQueue');
  if (npQueue) npQueue.addEventListener('click', openQueueSheet);

  // playlist picker sheet
  const playlistSheet = $('playlistSheet');
  if (playlistSheet) {
    $('playlistClose').addEventListener('click', closePlaylistSheet);
    $('playlistBackdrop').addEventListener('click', closePlaylistSheet);
    $('plSheetList').addEventListener('click', (e) => {
      const pick = e.target.closest('[data-pl-pick]');
      if (!pick) return;
      if (!playlistSheetTrack) {
        const id = pick.dataset.plPick;
        closePlaylistSheet();
        openPlaylist(id);
        return;
      }
      togglePlaylistMembership(pick.dataset.plPick);
    });
    $('plCreateBtn').addEventListener('click', createPlaylistFromSheet);
    $('plNewName').addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      createPlaylistFromSheet();
    });
  }
  const npAddPlaylist = $('npAddPlaylist');
  if (npAddPlaylist) {
    npAddPlaylist.addEventListener('click', () => {
      if (!currentTrack) {
        toast('Включи трек, чтобы добавить его в плейлист', 1800);
        return;
      }
      openPlaylistSheet(currentTrack);
    });
  }

  // tabs
  $('tabbar').addEventListener('click', (e) => {
    const btn = e.target.closest('.tab-btn');
    if (btn) setTab(btn.dataset.tab);
  });

  // search
  $('searchForm').addEventListener('submit', doSearch);
  $('searchInput').addEventListener('input', onSearchInput);
  $('searchResults').addEventListener('click', (e) => {
    const favBtn = e.target.closest('[data-act="fav"]');
    const addBtn = e.target.closest('[data-act="addpl"]');
    const row = e.target.closest('.row-item');
    if (!row) return;
    const idx = Number(row.dataset.idx);
    if (addBtn) {
      openPlaylistSheet(searchResults[idx]);
      return;
    }
    if (favBtn) {
      toggleFavTrack(searchResults[idx]);
      return;
    }
    playFromSearch(idx);
  });

  // wave
  $('wavePlay').addEventListener('click', () => {
    if (queue.kind === 'wave' && currentTrack) {
      player.toggle();
      return;
    }
    playWaveFrom(0, { userGesture: true });
  });
  $('waveRefresh').addEventListener('click', refreshWaveStart);
  const waveSeedClear = $('waveSeedClear');
  if (waveSeedClear) waveSeedClear.addEventListener('click', () => clearWaveSeed());
  const npWave = $('npWave');
  if (npWave) npWave.addEventListener('click', () => startWaveFromCurrent('track'));
  const npWaveArtist = $('npWaveArtist');
  if (npWaveArtist) npWaveArtist.addEventListener('click', () => startWaveFromCurrent('artist'));
  const npWaveAlbum = $('npWaveAlbum');
  if (npWaveAlbum) npWaveAlbum.addEventListener('click', () => startWaveFromCurrent('album'));
  document.querySelectorAll('[data-wave-mode]').forEach((btn) => {
    btn.addEventListener('click', () => setWaveMode(btn.dataset.waveMode));
  });
  document.querySelectorAll('[data-wave-lang]').forEach((btn) => {
    btn.addEventListener('click', () => setWaveLanguage(btn.dataset.waveLang));
  });
  document.querySelectorAll('[data-wave-genre]').forEach((btn) => {
    btn.addEventListener('click', () => toggleWaveGenre(btn.dataset.waveGenre));
  });
  document.querySelectorAll('[data-wave-mood]').forEach((btn) => {
    btn.addEventListener('click', () => toggleWaveMood(btn.dataset.waveMood));
  });
  document.querySelectorAll('[data-wave-era]').forEach((btn) => {
    btn.addEventListener('click', () => toggleWaveEra(btn.dataset.waveEra));
  });
  document.querySelectorAll('[data-wave-filter]').forEach((btn) => {
    btn.addEventListener('click', () => toggleWaveFilter(btn.dataset.waveFilter));
  });
  document.querySelectorAll('[data-wave-source]').forEach((btn) => {
    btn.addEventListener('click', () => toggleWaveSource(btn.dataset.waveSource));
  });
  const waveFiltersToggle = $('waveFiltersToggle');
  if (waveFiltersToggle) {
    waveFiltersToggle.addEventListener('click', () => {
      const panel = $('waveFiltersPanel');
      setWaveFiltersOpen(panel ? panel.hidden : true);
    });
  }
  const waveFiltersReset = $('waveFiltersReset');
  if (waveFiltersReset) waveFiltersReset.addEventListener('click', resetWaveFilters);
  $('waveList').addEventListener('click', (e) => {
    const dislikeBtn = e.target.closest('[data-act="dislike"]');
    const seedBtn = e.target.closest('[data-act="waveSeed"]');
    const favBtn = e.target.closest('[data-act="fav"]');
    const addBtn = e.target.closest('[data-act="addpl"]');
    const row = e.target.closest('.row-item');
    if (!row) return;
    const idx = Number(row.dataset.idx);
    const list = queue.kind === 'wave' && queue.tracks.length ? queue.tracks : waveQueue;
    if (addBtn) {
      openPlaylistSheet(list[idx]);
      return;
    }
    if (seedBtn) {
      const t = list[idx];
      if (t) startWaveFromSeed({ kind: 'track', trackId: t.id }, { play: true });
      return;
    }
    if (dislikeBtn) {
      dislikeTrack(list[idx]);
      return;
    }
    if (favBtn) {
      toggleFavTrack(list[idx]);
      return;
    }
    if (queue.kind === 'wave' && queue.tracks.length) {
      playQueue(idx, { userGesture: true });
    } else {
      playWaveFrom(idx, { userGesture: true });
    }
  });

  // favorites
  $('favoritesRoot').addEventListener('click', (e) => {
    if (e.target.closest('[data-act="favPlayAll"]')) {
      if (Store.favoriteTracks(state).length) playFavoritesAt(0);
      return;
    }
    if (e.target.closest('[data-act="favDownloadAll"]')) {
      toggleFavoritesDownload();
      return;
    }
    const favBtn = e.target.closest('[data-act="fav"]');
    const addBtn = e.target.closest('[data-act="addpl"]');
    const row = e.target.closest('.row-item');
    if (!row) return;
    const idx = Number(row.dataset.idx);
    const tracks = Store.favoriteTracks(state);
    if (addBtn) {
      openPlaylistSheet(tracks[idx]);
      return;
    }
    if (favBtn) {
      toggleFavTrack(tracks[idx]);
      return;
    }
    playFavoritesAt(idx);
  });

  // downloads
  const downloadsRoot = $('downloadsRoot');
  if (downloadsRoot) {
    downloadsRoot.addEventListener('click', (e) => {
      if (e.target.closest('[data-act="cancelBatch"]')) {
        cancelPlaylistDownload();
        return;
      }
      if (e.target.closest('[data-act="downloadsPlayAll"]')) {
        if (offlineTrackList().length) playDownloadsAt(0);
        return;
      }
      const exportBtn = e.target.closest('[data-act="export"]');
      const delBtn = e.target.closest('[data-act="del"]');
      const favBtn = e.target.closest('[data-act="fav"]');
      const addBtn = e.target.closest('[data-act="addpl"]');
      const row = e.target.closest('.row-item');
      if (!row) return;
      const idx = Number(row.dataset.idx);
      const tracks = offlineTrackList();
      const track = tracks[idx];
      if (!track) return;
      if (exportBtn) {
        exportDownloadedTrack(track);
        return;
      }
      if (delBtn) {
        removeDownloadedTrack(track);
        return;
      }
      if (addBtn) {
        openPlaylistSheet(track);
        return;
      }
      if (favBtn) {
        toggleFavTrack(track);
        return;
      }
      playDownloadsAt(idx);
    });
  }

  // catalog
  $('catalogRoot').addEventListener('click', (e) => {
    const dlPl = e.target.closest('[data-act="downloadPlaylist"]');
    if (dlPl) {
      e.stopPropagation();
      togglePlaylistDownload(dlPl.dataset.playlist || (catalogView && catalogView.playlistId));
      return;
    }
    const delPl = e.target.closest('[data-act="delPlaylist"]');
    if (delPl) {
      e.stopPropagation();
      deletePlaylistById(delPl.dataset.playlist || (catalogView && catalogView.playlistId));
      return;
    }
    const renamePl = e.target.closest('[data-act="renamePlaylist"]');
    if (renamePl) {
      e.stopPropagation();
      renameCustomPlaylist(renamePl.dataset.playlist || (catalogView && catalogView.playlistId));
      return;
    }
    if (e.target.closest('[data-act="newPlaylist"]')) {
      openPlaylistSheet(null);
      const input = $('plNewName');
      if (input) input.focus();
      return;
    }
    if (e.target.closest('[data-act="findTracks"]')) {
      setTab('search');
      const input = $('searchInput');
      if (input) input.focus();
      return;
    }
    const plItem = e.target.closest('[data-playlist]');
    if (plItem) {
      openPlaylist(plItem.dataset.playlist);
      return;
    }
    const back = e.target.closest('[data-act="back"]');
    if (back) {
      catalogView = { playlistId: null };
      renderCatalog();
      return;
    }
    const playAll = e.target.closest('[data-act="playAll"]');
    if (playAll) {
      if (catalogTracks.length) playCatalogAt(0);
      return;
    }
    const delBtn = e.target.closest('[data-act="del"]');
    const rmBtn = e.target.closest('[data-act="removeFromPlaylist"]');
    const addBtn = e.target.closest('[data-act="addpl"]');
    const favBtn = e.target.closest('[data-act="fav"]');
    const row = e.target.closest('.row-item');
    if (row) {
      const idx = Number(row.dataset.idx);
      if (delBtn) {
        deleteCatalogTrack(catalogTracks[idx]);
        return;
      }
      if (rmBtn) {
        removePlaylistTrack(catalogView.playlistId, catalogTracks[idx]);
        return;
      }
      if (addBtn) {
        openPlaylistSheet(catalogTracks[idx]);
        return;
      }
      if (favBtn) {
        toggleFavTrack(catalogTracks[idx]);
        return;
      }
      playCatalogAt(idx);
    }
  });

  // player
  $('pPlay').addEventListener('click', togglePlayback);
  $('pNext').addEventListener('click', manualNext);
  $('pPrev').addEventListener('click', manualPrev);
  $('playerBar').addEventListener('click', (e) => {
    if (e.target.closest('button, input, a')) return;
    openNowPlaying();
  });
  const seek = $('pSeek');
  seek.addEventListener('input', () => {
    seekDragging = true;
    setRangePct(seek, Number(seek.value) / 10);
  });
  seek.addEventListener('change', () => {
    seekDragging = false;
    const dur = player.duration || (currentTrack ? (currentTrack.durationMs || 0) / 1000 : 0);
    player.seek((Number(seek.value) / 1000) * dur);
    onTimeUpdate(player.currentTime, dur);
  });

  // now playing sheet
  $('npClose').addEventListener('click', closeNowPlaying);
  $('npBackdrop').addEventListener('click', closeNowPlaying);
  $('npPlay').addEventListener('click', togglePlayback);
  $('npNext').addEventListener('click', manualNext);
  $('npPrev').addEventListener('click', manualPrev);
  const npSeek = $('npSeek');
  npSeek.addEventListener('input', () => {
    npSeekDragging = true;
    setRangePct(npSeek, Number(npSeek.value) / 10);
    const dur = player.duration || (currentTrack ? (currentTrack.durationMs || 0) / 1000 : 0);
    $('npTimeCur').textContent = fmtTime((Number(npSeek.value) / 1000) * dur);
  });
  npSeek.addEventListener('change', () => {
    npSeekDragging = false;
    const dur = player.duration || (currentTrack ? (currentTrack.durationMs || 0) / 1000 : 0);
    player.seek((Number(npSeek.value) / 1000) * dur);
    onTimeUpdate(player.currentTime, dur);
  });
  const npVolume = $('npVolume');
  if (npVolume) {
    npVolume.addEventListener('input', () => {
      applyVolume(Number(npVolume.value) / 100);
    });
    npVolume.addEventListener('change', () => {
      applyVolume(Number(npVolume.value) / 100, { persist: true });
    });
  }
  const npMute = $('npMute');
  if (npMute) {
    npMute.addEventListener('click', () => {
      const current = clampVolume(state.config.volume);
      const next = current > 0 ? 0 : lastNonZeroVolume || 0.7;
      const vol = applyVolume(next, { persist: true });
      toast(vol > 0 ? `Звук: ${Math.round(vol * 100)}%` : 'Звук выключен', 1400);
    });
  }
  $('npFav').addEventListener('click', () => {
    if (!currentTrack) return;
    toggleFavTrack(currentTrack);
  });
  const npDownload = $('npDownload');
  if (npDownload) npDownload.addEventListener('click', downloadCurrentTrack);
  const npDislike = $('npDislike');
  if (npDislike) {
    npDislike.addEventListener('click', () => {
      if (!currentTrack) return;
      dislikeTrack(currentTrack);
    });
  }
  $('npSource').addEventListener('change', () => {
    if (!currentTrack || isOnlineTrack(currentTrack)) return;
    const value = $('npSource').value;
    Store.setSourcePref(state, currentTrack.id, value);
    persist();
    prefetchDrop(currentTrack.id);
    updateNowPlayingUI();
    updatePlayerBarBadge(currentTrack, loading);
    const label = value === 'soundcloud' ? 'SoundCloud' : value === 'youtube' ? 'YouTube' : 'авто (SoundCloud → YouTube)';
    toast('Источник: ' + label, 1600);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const plSheet = $('playlistSheet');
    if (plSheet && !plSheet.hidden) {
      closePlaylistSheet();
      return;
    }
    const qs = $('queueSheet');
    if (qs && !qs.hidden) {
      closeQueueSheet();
      return;
    }
    if (!$('npSheet').hidden) closeNowPlaying();
  });

  // settings
  const spImportBtn = $('spImportBtn');
  if (spImportBtn) spImportBtn.addEventListener('click', runSpImport);
  const spLinksInput = $('spLinksInput');
  if (spLinksInput) {
    spLinksInput.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      runSpImport();
    });
  }
  const proxyToggle = $('proxyEnabled');
  if (proxyToggle) proxyToggle.addEventListener('change', () => setProxyMode(proxyToggle.checked));
  $('proxySave').addEventListener('click', saveProxy);
  const proxyTestBtn = $('proxyTest');
  if (proxyTestBtn) proxyTestBtn.addEventListener('click', runProxyTest);
  const proxyDiagBtn = $('proxyDiagCopy');
  if (proxyDiagBtn) proxyDiagBtn.addEventListener('click', copyProxyDiag);
  $('quickLogsBtn').addEventListener('click', copyLogs);
  $('copyLogsBtn').addEventListener('click', copyLogs);
  $('refreshLogsBtn').addEventListener('click', () => {
    renderLogs();
    toast('Логи обновлены', 1200);
  });
  $('clearLogsBtn').addEventListener('click', () => {
    if (!window.confirm('Очистить журнал логов?')) return;
    clearLogs();
    renderLogs();
    toast('Логи очищены', 1400);
  });
  $('ymLoginBtn').addEventListener('click', ymLogin);
  $('ymCancelBtn').addEventListener('click', cancelYmLogin);
  $('ymImportBtn').addEventListener('click', runYmImport);
  $('ymLogoutBtn').addEventListener('click', ymLogout);
  $('vkTokenApplyBtn').addEventListener('click', applyVkAccessToken);
  $('vkAccessTokenInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      applyVkAccessToken();
    }
  });
  $('vkQrStartBtn').addEventListener('click', startVkQrLogin);
  $('vkQrRefreshBtn').addEventListener('click', startVkQrLogin);
  $('vkQrCancelBtn').addEventListener('click', cancelVkQr);
  $('vkQrOtpBtn').addEventListener('click', submitVkQrOtp);
  $('vkQrOtpInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submitVkQrOtp();
    }
  });
  $('vkLoginBtn').addEventListener('click', submitVkLogin);
  $('vkOtpBtn').addEventListener('click', submitVkWebOtp);
  for (const id of ['vkLoginInput', 'vkPassInput', 'vk2faInput']) {
    const input = $(id);
    if (!input) continue;
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        submitVkLogin();
      }
    });
  }
  $('vkCookieApplyBtn').addEventListener('click', applyVkCookies);
  $('vkImportBtn').addEventListener('click', runVkImport);
  $('vkLogoutBtn').addEventListener('click', vkLogout);
  const accountLoginBtn = $('accountLoginBtn');
  if (accountLoginBtn) accountLoginBtn.addEventListener('click', () => accountAuth('login'));
  const accountRegisterBtn = $('accountRegisterBtn');
  if (accountRegisterBtn) accountRegisterBtn.addEventListener('click', () => accountAuth('register'));
  const accountLogoutBtn = $('accountLogoutBtn');
  if (accountLogoutBtn) accountLogoutBtn.addEventListener('click', accountLogout);
  const accountSyncBtn = $('accountSyncBtn');
  if (accountSyncBtn) accountSyncBtn.addEventListener('click', manualAccountSync);
  const accountChangePasswordBtn = $('accountChangePasswordBtn');
  if (accountChangePasswordBtn) accountChangePasswordBtn.addEventListener('click', accountChangePassword);
  const accountDeleteBtn = $('accountDeleteBtn');
  if (accountDeleteBtn) accountDeleteBtn.addEventListener('click', accountDelete);
  const accountPasswordInput = $('accountPasswordInput');
  if (accountPasswordInput) {
    accountPasswordInput.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      accountAuth('login');
    });
  }
  const accountLoginInput = $('accountLoginInput');
  if (accountLoginInput) {
    accountLoginInput.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      if (accountPasswordInput) accountPasswordInput.focus();
    });
  }
  $('clearMapBtn').addEventListener('click', () => {
    state.sourceMap = {};
    persist();
    refreshRowBadges();
    toast('Кэш сопоставлений очищен');
  });
  $('resetBtn').addEventListener('click', () => {
    if (!window.confirm('Сбросить каталог, плейлисты, избранное, токены и настройки на этом устройстве? Облако аккаунта не удаляется.')) return;
    localStorage.removeItem('vkmu_pwa_v1');
    if (accountHasSession()) {
      accountSync.session.rev = 0;
      accountSync.session.dirty = true;
      accountSync.session.lastSyncAt = 0;
      Account.saveAccountSession(accountSync.session);
    }
    location.reload();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      // Returning to the foreground: refill the prefetch window that the
      // frozen background page could not resolve.
      if (currentTrack) prefetchNext();
      if (activeResolveWatchdog) activeResolveWatchdog.resume();
      // iOS can leave a backgrounded resolve suspended; if the resumed request
      // has not settled promptly, start a fresh resolve for the same track.
      nudgePendingResolveOnVisible();
      syncPlayBtn();
      if (proxyEnabled() && api.probeStale(60000)) {
        api
          .health()
          .then(() => {
            setNet(true);
            renderProxyFleet();
          })
          .catch(() => {});
      }
      if (vkQrFlowId && !vkQrPollBusy) scheduleVkQrPoll(0);
      // iOS/Android PWAs stay resident for days; check for a fresh service
      // worker on every foreground return so a deploy is not pinned behind an
      // old shell until the app is force-closed.
      checkForSwUpdate();
      probeServerVersion();
      if (accountHasSession()) runAccountSync({ silent: true }).catch(() => {});
    } else {
      // Going to the background: make sure the next track is already resolving
      // (the background page can be suspended once the current audio ends).
      if (currentTrack) prefetchNext();
      if (activeResolveWatchdog) activeResolveWatchdog.pause();
      if (accountHasSession() && accountSync.session.dirty) {
        runAccountSync({ silent: true }).catch(() => {});
      }
    }
  });
  window.addEventListener('online', () => {
    if (!proxyEnabled()) setNet(null);
    else if (api.probeStale(30000)) {
      api
        .health()
        .then(() => {
          setNet(true);
          renderProxyFleet();
        })
        .catch(() => {});
    }
    if (accountHasSession()) runAccountSync({ silent: true }).catch(() => {});
  });
}

function checkForSwUpdate() {
  if (!swRegistration) return;
  if (Date.now() - lastSwCheckAt < SW_CHECK_MS) return;
  lastSwCheckAt = Date.now();
  try {
    swRegistration.update().catch(() => {});
  } catch {
    // ignore
  }
}

function reloadShellOnce() {
  if (swReloading) return;
  swReloading = true;
  try {
    const last = Number(sessionStorage.getItem('vkmu_sw_reload_at') || 0);
    if (Date.now() - last < 800) return;
    sessionStorage.setItem('vkmu_sw_reload_at', String(Date.now()));
  } catch {
    // storage blocked: the in-memory flag still bounds it to one reload
  }
  location.reload();
}

// Installed iOS PWAs rarely navigate and Safari can keep the old shell in
// memory: compare the running version with the deployed js/config.js and kick
// the worker (and as a last resort reload once per deployed version).
function probeServerVersion() {
  if (versionProbeInFlight || Date.now() - lastVersionProbeAt < SW_CHECK_MS) return;
  lastVersionProbeAt = Date.now();
  versionProbeInFlight = true;
  fetch(`./js/config.js?probe=${Date.now()}`, { cache: 'no-store' })
    .then((res) => (res && res.ok ? res.text() : ''))
    .then((text) => {
      const match = /APP_VERSION\s*=\s*['"]([^'"]+)['"]/.exec(text || '');
      if (!match || match[1] === APP_VERSION) return;
      lastSwCheckAt = 0;
      checkForSwUpdate();
      setTimeout(() => {
        let seen = '';
        try {
          seen = sessionStorage.getItem('vkmu_reload_for') || '';
        } catch {
          // ignore
        }
        if (seen === match[1]) return;
        try {
          sessionStorage.setItem('vkmu_reload_for', match[1]);
        } catch {
          // ignore
        }
        reloadShellOnce();
      }, 2500);
    })
    .catch(() => {})
    .finally(() => {
      versionProbeInFlight = false;
    });
}

function init() {
  applyDeviceProfile(deviceProfile);
  initPlatformAdaptation();
  watchDeviceProfile((next) => {
    // While the Android keyboard is up the layout viewport shrinks; applying
    // that profile would flip orientation to landscape and re-layout the app
    // mid-typing. The keyboard stylesheet owns that state; re-detect on close.
    if (typeof document !== 'undefined' && document.documentElement.dataset.keyboard === 'true') {
      updateViewportVars();
      return;
    }
    deviceProfile = next;
    applyDeviceProfile(next);
    applyDeviceTuning(next);
  });
  $('versionLabel').textContent = `VK Music Uncensored PWA v${APP_VERSION} · поиск SoundCloud + YouTube, воспроизведение как в Windows-приложении`;
  $('proxyInput').value = state.config.proxy || '';
  applyProxyModeUI();
  if (state.config.vkTokenKind === 'vkid') {
    state.config.vkToken = '';
    state.config.vkTokenKind = '';
    state.config.vkExpiresAt = 0;
    persist();
  }
  syncVkApiCookies();
  renderVkUI();
  renderYmUI();
  applyVolume(state.config.volume);
  wireEvents();
  player.setupMediaSession();
  updatePlaybackModeButtons();
  syncPlayBtn();
  setTab('home');
  tabHistoryReady = true;
  renderHome();
  renderFavorites();
  loadOfflineLibrary();
  if (typeof navigator !== 'undefined' && navigator.storage && typeof navigator.storage.persist === 'function') {
    navigator.storage.persist().catch(() => {});
  }
  renderProxyFleet();
  checkHealth();
  // Let the first search/play request use the radio before the fleet sweep
  // starts; health() has already picked a reachable origin. Mobile links wait
  // longer so the startup health answer is not competing with a 24-host sweep.
  if (proxyEnabled()) {
    api.startProxyWatch({ onUpdate: onProxyProbe, initialDelayMs: IS_MOBILE ? 9000 : 3500 });
  }
  renderAccountUI();
  initAccountSync();
  initSpotifySettings();
  buildWavePreview();
  prewarmWavePreviewSoon(500);
  setTimeout(() => {
    if (!currentTrack && queue.kind !== 'wave') maybeReplenishWavePool();
  }, 1500);
  setWaveFiltersOpen(waveActiveFilterCount() > 0);
  if ((vkHasCookies() || (state.config.vkToken && vkTokenAlive())) && !state.playlists.some((p) => p && p.source === 'vk')) {
    setTimeout(() => runVkImport(), 800);
  }

  if ('serviceWorker' in navigator) {
    swHadController = !!navigator.serviceWorker.controller;
    // A new worker activated behind a resident page (skipWaiting + claim):
    // refresh so the fresh shell/CSS actually renders instead of staying on
    // the in-memory old app. First installs have no previous controller.
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!swHadController) return;
      reloadShellOnce();
    });
    window.addEventListener('pageshow', (event) => {
      if (event.persisted) {
        checkForSwUpdate();
        probeServerVersion();
      }
    });
    window.addEventListener('load', () => {
      navigator.serviceWorker
        .register('./sw.js', { updateViaCache: 'none' })
        .then((reg) => {
          swRegistration = reg;
          lastSwCheckAt = Date.now();
          reg.addEventListener('updatefound', () => {
            const worker = reg.installing;
            if (!worker) return;
            worker.addEventListener('statechange', () => {
              if (worker.state === 'installed' && navigator.serviceWorker.controller) {
                worker.postMessage({ type: 'skip-waiting' });
              }
            });
          });
          setTimeout(probeServerVersion, 1500);
        })
        .catch(() => {});
    });
  }
}

init();
