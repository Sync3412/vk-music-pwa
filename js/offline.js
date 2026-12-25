// Offline library: downloaded tracks live in IndexedDB as metadata + raw
// audio Blob. Metadata is a tiny object store so listing the "Скачанные"
// playlist never pulls audio bytes into memory; the blob is read only when
// the track starts playing or is exported to Files.

const DB_NAME = 'vkmu-offline';
const DB_VERSION = 1;
const META_STORE = 'meta';
const BLOB_STORE = 'blobs';

export function offlineSupported() {
  return typeof indexedDB !== 'undefined';
}

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (!offlineSupported()) {
      reject(new Error('IndexedDB недоступен'));
      return;
    }
    let req;
    try {
      req = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (e) {
      reject(e);
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(META_STORE)) db.createObjectStore(META_STORE, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(BLOB_STORE)) db.createObjectStore(BLOB_STORE, { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB: ошибка открытия'));
    req.onblocked = () => reject(new Error('IndexedDB: хранилище занято другой вкладкой'));
  }).catch((e) => {
    dbPromise = null;
    throw e;
  });
  return dbPromise;
}

export function buildOfflineMeta(
  track,
  { filename = '', mime = '', size = 0, provider = '', quality = '', downloadedAt = Date.now() } = {}
) {
  if (!track || !track.id) throw new Error('трек без id');
  const id = String(track.id);
  const online = track.source === 'soundcloud' || track.source === 'youtube';
  return {
    id,
    track: {
      id,
      title: track.title || '',
      artist: track.artist || '',
      album: track.album || '',
      durationMs: Number(track.durationMs) || 0,
      cover: track.cover || '',
      source: track.source || '',
      sourceKey: online ? String(track.sourceKey || track.providerId || '') : '',
      permalink: track.permalink || '',
    },
    filename: String(filename || ''),
    mime: String(mime || ''),
    size: Math.max(0, Number(size) || 0),
    provider: String(provider || ''),
    quality: String(quality || ''),
    downloadedAt: Number(downloadedAt) || Date.now(),
  };
}

export function sortDownloadMetas(list = []) {
  return (Array.isArray(list) ? list : [])
    .filter((m) => m && m.id && m.track)
    .slice()
    .sort((a, b) => (Number(b.downloadedAt) || 0) - (Number(a.downloadedAt) || 0));
}

export function downloadsTotalSize(list = []) {
  let total = 0;
  for (const m of Array.isArray(list) ? list : []) total += Math.max(0, Number(m && m.size) || 0);
  return total;
}

function requestResult(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB: ошибка запроса'));
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('IndexedDB: ошибка транзакции'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB: транзакция отменена'));
  });
}

export async function putDownload(meta, blob) {
  if (!meta || !meta.id) throw new Error('нет метаданных трека');
  if (!(blob instanceof Blob)) throw new Error('нет аудиоданных');
  const db = await openDb();
  const tx = db.transaction([META_STORE, BLOB_STORE], 'readwrite');
  const done = txDone(tx);
  tx.objectStore(META_STORE).put(meta);
  tx.objectStore(BLOB_STORE).put({ id: meta.id, blob });
  await done;
  return meta;
}

export async function listDownloads() {
  const db = await openDb();
  const tx = db.transaction(META_STORE, 'readonly');
  const all = await requestResult(tx.objectStore(META_STORE).getAll());
  return sortDownloadMetas(all);
}

export async function getDownloadBlob(id) {
  const key = String(id || '');
  if (!key) return null;
  const db = await openDb();
  const tx = db.transaction(BLOB_STORE, 'readonly');
  const rec = await requestResult(tx.objectStore(BLOB_STORE).get(key));
  return rec && rec.blob instanceof Blob ? rec.blob : null;
}

export async function deleteDownload(id) {
  const key = String(id || '');
  if (!key) return false;
  const db = await openDb();
  const tx = db.transaction([META_STORE, BLOB_STORE], 'readwrite');
  const done = txDone(tx);
  tx.objectStore(META_STORE).delete(key);
  tx.objectStore(BLOB_STORE).delete(key);
  await done;
  return true;
}

export async function clearDownloads() {
  const db = await openDb();
  const tx = db.transaction([META_STORE, BLOB_STORE], 'readwrite');
  const done = txDone(tx);
  tx.objectStore(META_STORE).clear();
  tx.objectStore(BLOB_STORE).clear();
  await done;
  return true;
}
