import { Api } from './api.js';
import * as Store from './store.js';
import { pickBest, artistScore } from './score.js';
import { buildWave } from './wave.js';
import { Player } from './player.js';
import { APP_VERSION } from './config.js';
import * as Yandex from './yandex.js';
import * as Vk from './vk.js';

const $ = (id) => document.getElementById(id);
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtTime = (sec) => {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

let state = Store.loadState();
const api = new Api(() => state.config.proxy);
const persist = () => Store.saveState(state);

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

function setNet(ok) {
  const dot = $('netDot');
  dot.classList.toggle('ok', !!ok);
  dot.classList.toggle('bad', ok === false);
}

/* ------------------------------------------------------------------ */
/*  Player + queue                                                     */
/* ------------------------------------------------------------------ */
let currentTrack = null;
let playToken = 0;
let loading = false;
let prefetch = { trackId: '', stream: null };
let queue = { tracks: [], index: -1, kind: 'search' };
let waveQueue = [];
let waveExtending = false;
let searchResults = [];
let catalogView = { playlistId: null };
let catalogTracks = [];

const player = new Player({
  onPlay: () => { loading = false; syncPlayBtn(); },
  onPause: () => syncPlayBtn(),
  onWaiting: (w) => { loading = !!w && !!currentTrack; syncPlayBtn(); },
  onTime: (time, dur) => onTimeUpdate(time, dur),
  onDuration: () => {},
  onEnded: () => onTrackEnded(),
  onError: (err) => {
    loading = false;
    syncPlayBtn();
    if (err && err.name === 'NotAllowedError') {
      toast('Нажми Play ещё раз — iOS требует жест', 2600);
      return;
    }
    toast('Ошибка потока: ' + (err && err.message ? err.message : err), 4000);
  },
  onNext: () => manualNext(),
  onPrev: () => manualPrev(),
});

function syncPlayBtn() {
  const glyph = loading ? '\u2026' : player.paused ? '\u25B6' : '\u23F8';
  $('pPlay').textContent = glyph;
  const npPlay = $('npPlay');
  if (npPlay) npPlay.textContent = glyph;
}

function setRangePct(el, pct) {
  if (el) el.style.setProperty('--seek-pct', `${Math.max(0, Math.min(100, pct))}%`);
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

function updateNowPlayingUI() {
  if (!currentTrack) {
    if (!$('npSheet').hidden) closeNowPlaying();
    return;
  }
  $('npCover').style.backgroundImage = currentTrack.cover
    ? `url("${String(currentTrack.cover).replace(/"/g, '%22')}")`
    : '';
  $('npTitle').textContent = currentTrack.title || 'Без названия';
  $('npArtist').textContent = loading ? 'Загрузка…' : currentTrack.artist || '';
  const fav = Store.isFavorite(state, currentTrack.id);
  const favBtn = $('npFav');
  favBtn.classList.toggle('on', fav);
  favBtn.setAttribute('aria-pressed', fav ? 'true' : 'false');
  favBtn.textContent = fav ? '\u2665 В избранном' : '\u2661 В избранное';
}

function openNowPlaying() {
  if (!currentTrack) {
    toast('Сначала выбери трек');
    return;
  }
  $('npSheet').hidden = false;
  document.body.classList.add('np-open');
  npSeekDragging = false;
  updateNowPlayingUI();
  onTimeUpdate(player.currentTime, player.duration || (currentTrack.durationMs || 0) / 1000);
}

function closeNowPlaying() {
  $('npSheet').hidden = true;
  document.body.classList.remove('np-open');
  npSeekDragging = false;
}

function togglePlayback() {
  if (!currentTrack) {
    toast('Сначала выбери трек');
    return;
  }
  player.unlock();
  player.toggle();
}

function updatePlayerBar(track, { isLoading = false } = {}) {
  loading = isLoading;
  if (!track) return;
  $('pTitle').textContent = track.title || 'Без названия';
  $('pArtist').textContent = isLoading ? 'Загрузка…' : track.artist || '';
  $('pCover').style.backgroundImage = track.cover ? `url("${String(track.cover).replace(/"/g, '%22')}")` : '';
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
  return {
    id: `${isYt ? 'yt' : 'sc'}:${sourceId}`,
    source: isYt ? 'youtube' : 'soundcloud',
    sourceKey: sourceId,
    title: r.title || '',
    artist: r.artist || '',
    album: '',
    durationMs: (Number(r.durationSec) || 0) * 1000,
    cover: r.cover || '',
    permalink: r.permalink || '',
  };
}

/** Resolve a stream for any track: direct YouTube/SoundCloud, or SoundCloud then YouTube fallback. */
async function getStream(track) {
  if (track.source === 'youtube' && track.sourceKey) {
    setNet(true);
    return api.ytStream(track.sourceKey);
  }
  let provider = '';
  let providerId = '';
  if (track.source === 'soundcloud' && track.sourceKey) {
    provider = 'soundcloud';
    providerId = String(track.sourceKey);
  }
  if (!provider) {
    const mapped = state.sourceMap[track.id];
    if (mapped && mapped.providerId) {
      provider = mapped.provider === 'youtube' ? 'youtube' : 'soundcloud';
      providerId = String(mapped.providerId);
    }
  }
  if (!provider) {
    const q = `${track.artist || ''} ${track.title || ''}`.trim();
    if (q.length < 2) throw new Error('пустое название трека');
    let scError = '';
    try {
      const results = await api.scSearch(q, 20);
      const { best, score } = pickBest(track, results, 0.72);
      if (best) {
        provider = 'soundcloud';
        providerId = String(best.providerId);
        state.sourceMap[track.id] = { provider, providerId, score, at: Date.now() };
        persist();
      } else {
        scError = `не найдено на SoundCloud (лучший матч ${Number(score).toFixed(2)})`;
      }
    } catch (e) {
      scError = `SoundCloud: ${e.message}`;
    }
    if (!provider) {
      try {
        const ytResults = await api.ytSearch(q, 15);
        const { best, score } = pickBest(track, ytResults, 0.62);
        if (!best) {
          throw new Error(`лучший матч ${Number(score).toFixed(2)}`);
        }
        provider = 'youtube';
        providerId = String(best.providerId);
        state.sourceMap[track.id] = { provider, providerId, score, at: Date.now() };
        persist();
      } catch (e) {
        throw new Error(`${scError || 'не найдено на SoundCloud'}; YouTube: ${e.message}`);
      }
    }
  } else {
    const mapped = state.sourceMap[track.id];
    if (!mapped || mapped.providerId !== providerId || (mapped.provider || 'soundcloud') !== provider) {
      state.sourceMap[track.id] = {
        provider,
        providerId,
        score: track.source === 'soundcloud' ? 1 : (mapped && mapped.score) || 0,
        at: Date.now(),
      };
      persist();
    }
  }
  setNet(true);
  if (provider === 'youtube') return api.ytStream(providerId);
  return api.scStream(providerId);
}

function prefetchNext() {
  if (queue.index < 0) return;
  const next = queue.tracks[queue.index + 1];
  if (!next || next.id === currentTrack?.id) return;
  if (prefetch.trackId === next.id) return;
  prefetch = { trackId: next.id, stream: null };
  getStream(next)
    .then((stream) => {
      if (prefetch.trackId === next.id) prefetch.stream = stream;
    })
    .catch(() => {
      if (prefetch.trackId === next.id) prefetch = { trackId: '', stream: null };
    });
}

async function playQueue(index, { userGesture = false } = {}) {
  if (index < 0 || index >= queue.tracks.length) return;
  if (userGesture) player.unlock();
  const token = ++playToken;
  queue.index = index;
  const track = queue.tracks[index];
  currentTrack = track;

  // stats
  const st = state.waveStats[track.id] || { plays: 0, completions: 0, skips: 0, lastPlayedAt: 0 };
  st.plays = (st.plays || 0) + 1;
  st.lastPlayedAt = Date.now();
  state.waveStats[track.id] = st;
  persist();

  const ready = prefetch.trackId === track.id && prefetch.stream ? prefetch.stream : null;
  prefetch = { trackId: '', stream: null };
  updatePlayerBar(track, { isLoading: !ready });
  renderWave();

  try {
    const stream = ready || (await getStream(track));
    if (token !== playToken) return;
    prefetch = { trackId: '', stream: null };
    updatePlayerBar(track, { isLoading: false });
    player.load(stream, track);
    setMediaMeta(track);
    prefetchNext();
  } catch (e) {
    if (token !== playToken) return;
    setNet(false);
    loading = false;
    syncPlayBtn();
    $('pArtist').textContent = 'Не удалось запустить';
    $('npArtist').textContent = 'Не удалось запустить';
    toast('Не удалось запустить: ' + e.message, 4200);
  }
}

function setMediaMeta(track) {
  player.setMediaSession(track);
}

function markSkipIfEarly() {
  if (!currentTrack) return;
  const dur = player.duration || (currentTrack.durationMs || 0) / 1000;
  if (dur > 20 && player.currentTime < dur - 5) {
    Store.bumpStats(state, currentTrack.id, 'skips');
    persist();
  }
}

async function onTrackEnded() {
  if (currentTrack) {
    Store.bumpStats(state, currentTrack.id, 'completions');
    persist();
  }
  await advance(1, true);
}

async function advance(delta, fromEnded) {
  if (!queue.tracks.length) return;
  if (queue.kind === 'wave') await ensureWaveQueue();
  let next = queue.index + delta;
  if (next >= queue.tracks.length) {
    if (queue.kind === 'wave') {
      await ensureWaveQueue(true);
      next = queue.index + delta;
    }
    if (next >= queue.tracks.length) {
      player.stop();
      currentTrack = null;
      $('pTitle').textContent = 'Очередь закончилась';
      $('pArtist').textContent = 'Выбери трек';
      syncPlayBtn();
      updateNowPlayingUI();
      return;
    }
  }
  if (next < 0) {
    player.seek(0);
    return;
  }
  await playQueue(next, { userGesture: false });
}

function manualNext() {
  markSkipIfEarly();
  advance(1, false);
}

function manualPrev() {
  if (player.currentTime > 3) {
    player.seek(0);
    return;
  }
  advance(-1, false);
}

/* ------------------------------------------------------------------ */
/*  Wave                                                               */
/* ------------------------------------------------------------------ */
function waveData() {
  return {
    tracks: state.catalog,
    favorites: state.favorites,
    playlists: state.playlists,
    waveStats: state.waveStats,
  };
}

async function discoverForWave() {
  const all = Object.values(state.catalog).filter((t) => t && t.artist);
  if (!all.length) return [];
  const seeds = state.favorites.map((id) => state.catalog[id]).filter((t) => t && t.artist && t.source !== 'soundcloud');
  const pool = seeds.length ? seeds : all;
  const seed = pool[Math.floor(Math.random() * pool.length)];
  const res = await api.scSearch(seed.artist, 15);
  const known = new Set();
  for (const id of Object.keys(state.catalog)) if (id.startsWith('sc:')) known.add(id.slice(3));
  for (const m of Object.values(state.sourceMap)) if (m && m.providerId) known.add(String(m.providerId));
  const out = [];
  for (const r of res) {
    if (!r.providerId || known.has(String(r.providerId))) continue;
    if (artistScore(seed.artist, r.artist) < 0.6) continue;
    out.push(trackFromSearch(r));
    if (out.length >= 2) break;
  }
  for (const t of out) Store.addCatalogTrack(state, t);
  if (out.length) persist();
  return out;
}

function newWaveBatch(count, excludeIds) {
  const ids = buildWave(waveData(), { count, exclude: excludeIds });
  return ids.map((id) => state.catalog[id]).filter(Boolean).map((t) => ({ ...t }));
}

function buildWavePreview(count = 20) {
  if (queue.kind === 'wave' && queue.tracks.length) return;
  waveQueue = newWaveBatch(count, []);
  $('waveHint').textContent = waveQueue.length
    ? 'Листай — волна бесконечная, по пути подтянет похожие треки из SoundCloud.'
    : 'Каталог пуст: добавь треки в избранное, найди их в поиске или импортируй плейлисты в настройках.';
  renderWave();
}

function renderWave() {
  const list = queue.kind === 'wave' && queue.tracks.length ? queue.tracks : waveQueue;
  $('waveList').innerHTML = list
    .map((t, i) => {
      const cur = queue.kind === 'wave' && i === queue.index;
      return rowHtml(t, i, { current: cur, durationSec: (t.durationMs || 0) / 1000 });
    })
    .join('');
  highlightCurrent();
  $('wavePlay').textContent = queue.kind === 'wave' && !player.paused ? 'Играет' : 'Включить волну';
}

async function ensureWaveQueue(force = false) {
  if (queue.kind !== 'wave' || waveExtending) return;
  const ahead = queue.tracks.length - queue.index;
  if (!force && ahead >= 6) return;
  waveExtending = true;
  try {
    const exclude = queue.tracks.slice(Math.max(0, queue.index - 12)).map((t) => t.id);
    const local = newWaveBatch(12, exclude);
    const seen = new Set(queue.tracks.map((t) => t.id));
    for (const t of local) if (!seen.has(t.id)) queue.tracks.push(t);
    waveQueue = queue.tracks;
    renderWave();
    const discovered = await discoverForWave().catch(() => []);
    const seenNow = new Set(queue.tracks.map((t) => t.id));
    let added = 0;
    for (const t of discovered) {
      if (!seenNow.has(t.id)) {
        queue.tracks.push(t);
        seenNow.add(t.id);
        added++;
      }
    }
    if (added) {
      waveQueue = queue.tracks;
      renderWave();
      prefetchNext();
    }
  } finally {
    waveExtending = false;
  }
}

async function playWaveFrom(index = 0, { userGesture = false } = {}) {
  if (userGesture) player.unlock();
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
}

function refreshWaveStart() {
  queue = { tracks: [], index: -1, kind: 'wave' };
  waveQueue = newWaveBatch(20, []);
  if (!waveQueue.length) buildWavePreview();
  else renderWave();
  if (waveQueue.length) {
    queue.tracks = waveQueue.slice();
    playQueue(0, { userGesture: true });
    ensureWaveQueue();
  } else {
    buildWavePreview();
  }
}

/* ------------------------------------------------------------------ */
/*  Rendering: rows                                                    */
/* ------------------------------------------------------------------ */
function coverHtml(cover, cls = '') {
  if (cover) {
    const url = String(cover).replace(/"/g, '%22');
    return `<div class="cover ${cls}" style="background-image:url('${url}')"></div>`;
  }
  return `<div class="cover ${cls}">\u266A</div>`;
}

function rowHtml(track, idx, { current = false, durationSec = null, cover = null } = {}) {
  const dur = durationSec !== null ? durationSec : (track.durationMs || 0) / 1000;
  const fav = Store.isFavorite(state, track.id);
  return `<div class="row-item${current ? ' current' : ''}" data-idx="${idx}" data-track-id="${esc(track.id)}">
    ${coverHtml(cover !== null ? cover : track.cover)}
    <div class="meta">
      <div class="t-title">${esc(track.title || 'Без названия')}</div>
      <div class="t-sub">${esc(track.artist || '')}</div>
    </div>
    ${dur > 0 ? `<div class="t-dur">${fmtTime(dur)}</div>` : ''}
    <button class="icon-btn${fav ? ' fav' : ''}" data-act="fav" data-idx="${idx}" aria-label="В избранное">\u2665</button>
  </div>`;
}

/* ------------------------------------------------------------------ */
/*  Search                                                             */
/* ------------------------------------------------------------------ */
let searchSource = 'soundcloud';

function searchHintText() {
  return searchSource === 'youtube'
    ? 'Поиск по YouTube. Тап по треку — заиграет через прокси, ♥ — в избранное.'
    : 'Поиск по SoundCloud. Тап по треку — заиграет сразу, без VK и Яндекса. Если на SoundCloud не нашлось — автоматически возьмёт с YouTube.';
}

function renderSearch() {
  $('searchResults').innerHTML = searchResults.map((t, i) => rowHtml(t, i)).join('');
  highlightCurrent();
}

async function doSearch(ev) {
  if (ev) ev.preventDefault();
  const q = $('searchInput').value.trim();
  if (q.length < 2) {
    toast('Введи хотя бы 2 символа');
    return;
  }
  $('searchBtn').disabled = true;
  const where = searchSource === 'youtube' ? 'YouTube' : 'SoundCloud';
  $('searchHint').textContent = `Ищу в ${where}…`;
  try {
    const res = searchSource === 'youtube' ? await api.ytSearch(q, 25) : await api.scSearch(q, 25);
    searchResults = res.map(trackFromSearch);
    renderSearch();
    $('searchHint').textContent = searchResults.length
      ? `Найдено в ${where}: ${searchResults.length}. Тап — играть, ♥ — в избранное.`
      : 'Ничего не нашлось';
    setNet(true);
  } catch (e) {
    $('searchHint').textContent = 'Ошибка поиска: ' + e.message;
    setNet(false);
  } finally {
    $('searchBtn').disabled = false;
  }
}

function playFromSearch(idx) {
  if (!searchResults[idx]) return;
  queue = { tracks: searchResults.slice(), index: idx, kind: 'search' };
  playQueue(idx, { userGesture: true });
}

/* ------------------------------------------------------------------ */
/*  Catalog                                                            */
/* ------------------------------------------------------------------ */
function getPlaylist(id) {
  if (id === '_fav') {
    return {
      id: '_fav',
      title: '\u2665 Избранное',
      source: 'local',
      cover: state.favorites.length ? state.catalog[state.favorites[0]]?.cover || '' : '',
      trackIds: state.favorites,
    };
  }
  return state.playlists.find((p) => p.id === id) || null;
}

function allPlaylists() {
  const list = state.playlists.slice();
  const favIds = state.favorites;
  if (favIds.length) {
    list.unshift({
      id: '_fav',
      title: '\u2665 Избранное',
      source: 'local',
      cover: state.catalog[favIds[0]]?.cover || '',
      trackIds: favIds,
    });
  }
  return list;
}

function renderCatalog() {
  const root = $('catalogRoot');
  if (catalogView.playlistId) {
    const pl = getPlaylist(catalogView.playlistId);
    if (!pl) {
      catalogView = { playlistId: null };
      return renderCatalog();
    }
    catalogTracks = pl.trackIds.map((id) => state.catalog[id]).filter(Boolean);
    const rows = catalogTracks
      .map((t, i) => rowHtml(t, i, { cover: t.cover || pl.cover || '' }))
      .join('');
    root.innerHTML = `
      <button class="btn ghost back-btn" data-act="back">\u2190 Назад</button>
      <div class="section-title">${esc(pl.title)} <span class="t-dur">${catalogTracks.length}</span></div>
      <div class="row wrap" style="margin:0 0 10px">
        <button class="btn primary" data-act="playAll" ${catalogTracks.length ? '' : 'disabled'}>\u25B6 Играть всё</button>
      </div>
      <div class="list" id="catalogTracks">${rows || '<div class="empty">В плейлисте нет треков</div>'}</div>`;
    highlightCurrent();
    return;
  }

  const playlists = allPlaylists();
  if (!playlists.length) {
    root.innerHTML = `<div class="empty">Каталог пуст.<br>Импортируй плейлисты VK или Яндекса в «Настройках»<br>или добавь треки из поиска в избранное.</div>`;
    return;
  }
  root.innerHTML =
    `<div class="section-title">Плейлисты <span class="t-dur">${playlists.length}</span></div>` +
    playlists
      .map((p) => {
        const cover = p.cover || state.catalog[p.trackIds?.[0]]?.cover || '';
        return `<div class="playlist-item" data-playlist="${esc(p.id)}">
          ${coverHtml(cover, 'big')}
          <div class="meta">
            <div class="t-title">${esc(p.title)}</div>
            <div class="t-sub">${(p.trackIds || []).length} треков${p.source === 'yandex' ? ' · Яндекс' : p.source === 'vk' ? ' · VK' : ''}</div>
          </div>
          <div class="t-dur">\u203A</div>
        </div>`;
      })
      .join('');
}

function openPlaylist(id) {
  catalogView = { playlistId: id };
  renderCatalog();
  window.scrollTo(0, 0);
}

function playCatalogAt(idx) {
  if (!catalogTracks[idx]) return;
  queue = { tracks: catalogTracks.slice(), index: idx, kind: 'playlist', playlistId: catalogView.playlistId };
  playQueue(idx, { userGesture: true });
}

/* ------------------------------------------------------------------ */
/*  Favorites                                                          */
/* ------------------------------------------------------------------ */
function toggleFavTrack(track) {
  if (!track) return;
  const on = Store.toggleFavorite(state, track);
  persist();
  toast(on ? 'Добавлено в избранное' : 'Убрано из избранного', 1500);
  renderSearch();
  renderCatalog();
  renderWave();
  if (queue.kind !== 'wave') buildWavePreview();
  if (currentTrack) updateNowPlayingUI();
}

/* ------------------------------------------------------------------ */
/*  Settings                                                           */
/* ------------------------------------------------------------------ */
async function checkHealth() {
  const st = $('proxyState');
  try {
    await api.health();
    setNet(true);
    st.textContent = `Прокси отвечает: ${api.base()}`;
    st.className = 'status ok';
    return true;
  } catch (e) {
    setNet(false);
    st.textContent = `Прокси недоступен: ${e.message}`;
    st.className = 'status err';
    return false;
  }
}

function saveProxy() {
  state.config.proxy = $('proxyInput').value.trim().replace(/\/+$/, '');
  persist();
  checkHealth();
}

/* --- Yandex --- */
let ymPollTimer = null;
let ymRunning = false;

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
  const pre = $('ymLog');
  pre.hidden = false;
  pre.textContent += (pre.textContent ? '\n' : '') + text;
  pre.scrollTop = pre.scrollHeight;
}

async function ymLogin() {
  clearTimeout(ymPollTimer);
  try {
    const auth = await Yandex.startDeviceAuth(api);
    $('ymCode').textContent = auth.userCode;
    $('ymLink').href = auth.verificationUrl;
    $('ymCodeBox').hidden = false;
    $('ymPollState').textContent = 'Жду подтверждения на сайте Яндекса…';
    $('ymPollState').className = 'status';
    const deadline = Date.now() + auth.expiresIn * 1000;
    const interval = Math.max(2, auth.interval) * 1000;
    const poll = async () => {
      if (Date.now() > deadline) {
        $('ymCodeBox').hidden = true;
        $('ymStatus').textContent = 'Код истёк, попробуй снова';
        $('ymStatus').className = 'status err';
        return;
      }
      try {
        const res = await Yandex.pollDeviceAuth(api, auth.deviceCode);
        if (res.pending) {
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
        $('ymPollState').textContent = 'Ошибка: ' + e.message;
        $('ymPollState').className = 'status err';
      }
    };
    poll();
  } catch (e) {
    $('ymStatus').textContent = 'Ошибка входа: ' + e.message;
    $('ymStatus').className = 'status err';
  }
}

function cancelYmLogin() {
  clearTimeout(ymPollTimer);
  $('ymCodeBox').hidden = true;
}

async function runYmImport() {
  if (ymRunning) return;
  if (!state.config.yandexToken) return;
  ymRunning = true;
  $('ymLog').hidden = false;
  $('ymLog').textContent = '';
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

function vkLog(text) {
  const pre = $('vkLog');
  pre.hidden = false;
  pre.textContent += (pre.textContent ? '\n' : '') + text;
  pre.scrollTop = pre.scrollHeight;
}

function vkHasCookies() {
  return !!(state.config.vkP && state.config.vkRemixsid);
}

function syncVkApiCookies() {
  if (vkHasCookies()) {
    api.setVkCookies({
      p: state.config.vkP,
      remixsid: state.config.vkRemixsid,
      remixnsid: state.config.vkRemixnsid || '',
    });
  } else {
    api.setVkCookies(null);
  }
}

function vkTokenAlive() {
  if (vkHasCookies()) return true;
  if (!state.config.vkToken) return false;
  const exp = Number(state.config.vkExpiresAt) || 0;
  return !exp || exp > Date.now();
}

function renderVkUI() {
  const logged = vkHasCookies() || !!state.config.vkToken;
  const alive = vkTokenAlive();
  const expired = logged && !alive;
  $('vkStatus').textContent = logged
    ? `Подключён${state.config.vkName ? ': ' + state.config.vkName : ''}${vkHasCookies() ? ' · cookies → web_token через прокси' : ''}${expired ? ' · токен истёк, войди заново' : ''}`
    : 'Не подключён';
  $('vkStatus').className = 'status' + (logged && alive ? ' ok' : expired ? ' err' : '');
  $('vkLoginLink').textContent = logged ? 'Войти заново (старый способ)' : 'Войти через VK (старый способ)';
  $('vkImportBtn').hidden = !logged;
  $('vkLogoutBtn').hidden = !logged;
  $('vkCodeBox').hidden = logged && alive;
}

async function applyVkCookies() {
  const c = Vk.normalizeVkCookies(
    $('vkPInput').value,
    $('vkRemixsidInput').value,
    $('vkRemixnsidInput') ? $('vkRemixnsidInput').value : ''
  );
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
    state.config.vkRemixnsid = c.remixnsid || '';
    state.config.vkToken = '';
    state.config.vkExpiresAt = 0;
    state.config.vkUid = String(user.id);
    state.config.vkName = name;
    syncVkApiCookies();
    persist();
    $('vkPInput').value = '';
    $('vkRemixsidInput').value = '';
    if ($('vkRemixnsidInput')) $('vkRemixnsidInput').value = '';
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

async function applyVkToken() {
  const parsed = Vk.parseVkTokenInput($('vkTokenInput').value);
  if (!parsed) {
    $('vkStatus').textContent = 'Не похоже ни на адрес с access_token, ни на токен';
    $('vkStatus').className = 'status err';
    return;
  }
  $('vkTokenApplyBtn').disabled = true;
  $('vkStatus').textContent = 'Проверяю токен…';
  $('vkStatus').className = 'status';
  try {
    state.config.vkP = '';
    state.config.vkRemixsid = '';
    state.config.vkRemixnsid = '';
    syncVkApiCookies();
    const users = await api.vkCall(parsed.token, 'users.get', { fields: 'photo_100' });
    const user = Array.isArray(users) ? users[0] : users;
    if (!user || !user.id) throw new Error('VK не вернул профиль');
    const name = [user.first_name, user.last_name].filter(Boolean).join(' ') || `id${user.id}`;
    state.config.vkToken = parsed.token;
    state.config.vkUid = String(user.id || parsed.userId || '');
    state.config.vkName = name;
    state.config.vkExpiresAt = parsed.expiresIn ? Date.now() + parsed.expiresIn * 1000 : 0;
    persist();
    $('vkTokenInput').value = '';
    toast(`VK подключён: ${name}`);
    renderVkUI();
    await runVkImport();
  } catch (e) {
    const hint =
      e.code === 5 || /invalid access_token/i.test(e.message)
        ? ' Токен привязан к IP и не подошёл. Используй cookies p и remixsid выше — прокси сам получит web_token.'
        : '';
    $('vkStatus').textContent = 'Токен не подошёл: ' + e.message + hint;
    $('vkStatus').className = 'status err';
  } finally {
    $('vkTokenApplyBtn').disabled = false;
  }
}

async function runVkImport() {
  if (vkRunning) return;
  syncVkApiCookies();
  const hasCookies = vkHasCookies();
  let token = state.config.vkToken || '';
  if (!hasCookies && !token) {
    const parsed = Vk.parseVkTokenInput($('vkTokenInput').value);
    if (parsed) token = parsed.token;
  }
  if (!hasCookies && !token) {
    $('vkStatus').textContent = 'Вставь cookies p и remixsid и нажми «Подключить»';
    $('vkStatus').className = 'status err';
    return;
  }
  vkRunning = true;
  state.config.vkToken = token;
  persist();
  $('vkLog').hidden = false;
  $('vkLog').textContent = '';
  $('vkImportBtn').disabled = true;
  $('vkStatus').textContent = 'Импортирую VK…';
  $('vkStatus').className = 'status';
  try {
    const result = await Vk.importVk(api, token || 'web-cookies', vkLog);
    Store.mergeImport(state, result);
    if (result.profile) {
      state.config.vkUid = state.config.vkUid || String(result.profile.id);
      state.config.vkName = state.config.vkName || result.profile.name || '';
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
    if (e.code === 5 || e.code === 6) {
      if (hasCookies) {
        $('vkStatus').textContent =
          'VK отклонил сессию: ' + e.message + '. Открой vk.com в Chrome, скопируй свежие cookies p и remixsid и вставь заново.';
        $('vkStatus').className = 'status err';
      } else {
        state.config.vkToken = '';
        state.config.vkExpiresAt = 0;
        persist();
        renderVkUI();
        $('vkStatus').textContent = 'Токен отклонён VK — войди заново';
        $('vkStatus').className = 'status err';
      }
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
  state.config.vkP = '';
  state.config.vkRemixsid = '';
  state.config.vkRemixnsid = '';
  state.config.vkUid = '';
  state.config.vkName = '';
  state.config.vkExpiresAt = 0;
  syncVkApiCookies();
  persist();
  $('vkLog').hidden = true;
  $('vkLog').textContent = '';
  $('vkTokenInput').value = '';
  renderVkUI();
}

/* ------------------------------------------------------------------ */
/*  Tabs + wiring                                                      */
/* ------------------------------------------------------------------ */
function setTab(name) {
  document.querySelectorAll('.tab').forEach((sec) => {
    sec.hidden = sec.id !== `view-${name}`;
  });
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === name);
  });
  if (name === 'catalog') renderCatalog();
  if (name === 'wave') renderWave();
  if (name === 'settings') checkHealth();
}

function wireEvents() {
  // tabs
  $('tabbar').addEventListener('click', (e) => {
    const btn = e.target.closest('.tab-btn');
    if (btn) setTab(btn.dataset.tab);
  });

  // search
  $('searchSourceTabs').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-source]');
    if (!btn) return;
    searchSource = btn.dataset.source === 'youtube' ? 'youtube' : 'soundcloud';
    document.querySelectorAll('#searchSourceTabs [data-source]').forEach((b) => {
      b.classList.toggle('active', b.dataset.source === searchSource);
    });
    $('searchHint').textContent = searchHintText();
    if ($('searchInput').value.trim().length >= 2) doSearch();
  });
  $('searchForm').addEventListener('submit', doSearch);
  $('searchResults').addEventListener('click', (e) => {
    const favBtn = e.target.closest('[data-act="fav"]');
    const row = e.target.closest('.row-item');
    if (!row) return;
    const idx = Number(row.dataset.idx);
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
  $('waveList').addEventListener('click', (e) => {
    const favBtn = e.target.closest('[data-act="fav"]');
    const row = e.target.closest('.row-item');
    if (!row) return;
    const idx = Number(row.dataset.idx);
    const list = queue.kind === 'wave' && queue.tracks.length ? queue.tracks : waveQueue;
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

  // catalog
  $('catalogRoot').addEventListener('click', (e) => {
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
    const favBtn = e.target.closest('[data-act="fav"]');
    const row = e.target.closest('.row-item');
    if (row) {
      const idx = Number(row.dataset.idx);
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
  $('npFav').addEventListener('click', () => {
    if (!currentTrack) return;
    toggleFavTrack(currentTrack);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('npSheet').hidden) closeNowPlaying();
  });

  // settings
  $('proxySave').addEventListener('click', saveProxy);
  $('ymLoginBtn').addEventListener('click', ymLogin);
  $('ymCancelBtn').addEventListener('click', cancelYmLogin);
  $('ymImportBtn').addEventListener('click', runYmImport);
  $('ymLogoutBtn').addEventListener('click', ymLogout);
  $('vkCookieApplyBtn').addEventListener('click', applyVkCookies);
  $('vkTokenApplyBtn').addEventListener('click', applyVkToken);
  $('vkImportBtn').addEventListener('click', runVkImport);
  $('vkLogoutBtn').addEventListener('click', vkLogout);
  $('clearMapBtn').addEventListener('click', () => {
    state.sourceMap = {};
    persist();
    toast('Кэш сопоставлений очищен');
  });
  $('resetBtn').addEventListener('click', () => {
    if (!window.confirm('Сбросить каталог, плейлисты, избранное, токены и настройки?')) return;
    localStorage.removeItem('vkmu_pwa_v1');
    location.reload();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') syncPlayBtn();
  });
}

function init() {
  $('versionLabel').textContent = `VK Music Uncensored PWA v${APP_VERSION} · треки играют через SoundCloud и YouTube`;
  $('proxyInput').value = state.config.proxy || '';
  $('searchHint').textContent = searchHintText();
  $('vkLoginLink').href = Vk.vkAuthUrl();
  syncVkApiCookies();
  renderVkUI();
  renderYmUI();
  if (state.config.volume) player.setVolume(state.config.volume);
  wireEvents();
  player.setupMediaSession();
  syncPlayBtn();
  setTab('search');
  renderYmUI();
  checkHealth();
  buildWavePreview();
  if (vkHasCookies() && !state.playlists.some((p) => p && p.source === 'vk')) {
    setTimeout(() => runVkImport(), 800);
  }

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    });
  }
}

init();
