// Client for the account + cloud library Worker (worker/accounts.js).
// Holds no secrets: the session bearer token lives in localStorage only and
// is never synced into the library snapshot. Pure helpers accept injected
// location/storage so the test suite can exercise them outside a browser.
import { ACCOUNT_URL } from './config.js?v=80';

export const ACCOUNT_SESSION_KEY = 'vkmu_account_v1';
export const LOGIN_RE = /^[\p{L}\p{N}][\p{L}\p{N}_.@+-]{2,31}$/u;

export function normalizeLoginKey(login) {
  return String(login ?? '').trim().normalize('NFKC').toLowerCase();
}

export function validateLogin(login) {
  const raw = String(login ?? '').trim().normalize('NFKC');
  if (!raw) return 'Введи логин';
  if (raw.length < 3 || raw.length > 32 || !LOGIN_RE.test(raw)) {
    return 'Логин: 3–32 символа — буквы, цифры, точка, дефис, подчёркивание, @ или +';
  }
  return '';
}

export function validatePassword(password) {
  const s = String(password ?? '');
  if (s.length < 6) return 'Пароль должен быть не короче 6 символов';
  if (s.length > 128) return 'Пароль слишком длинный (максимум 128)';
  if (!s.trim()) return 'Пароль не может быть из пробелов';
  return '';
}

export function isLocalDevHost(loc) {
  const host = String((loc && loc.hostname) || '').toLowerCase();
  if (!host) return false;
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') return true;
  if (/^10\./.test(host) || /^192\.168\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
  if (/\.local$/.test(host)) return true;
  return false;
}

/**
 * Base URL for account requests:
 *  - explicit override wins;
 *  - localhost / LAN dev server (`node server.mjs`) mounts the same handler
 *    under /api -> same origin + /api;
 *  - everything else (GitHub Pages, packaged Windows shell, file://) goes to
 *    the deployed accounts Worker.
 */
export function accountBaseUrl(loc = typeof location !== 'undefined' ? location : null, override = '') {
  const ov = String(override || '').trim().replace(/\/+$/, '');
  if (/^https?:\/\//i.test(ov)) return ov;
  if (loc && /^https?:$/i.test(String(loc.protocol || '')) && isLocalDevHost(loc)) {
    const origin = loc.origin || `${loc.protocol}//${loc.host}`;
    return `${String(origin).replace(/\/+$/, '')}/api`;
  }
  return ACCOUNT_URL;
}

export function loadAccountSession(storage) {
  const st = storage === undefined ? (typeof localStorage !== 'undefined' ? localStorage : null) : storage;
  if (!st || typeof st.getItem !== 'function') return null;
  try {
    const raw = JSON.parse(st.getItem(ACCOUNT_SESSION_KEY) || 'null');
    if (!raw || typeof raw !== 'object' || typeof raw.token !== 'string' || !raw.token) return null;
    if (Number(raw.expiresAt) && Number(raw.expiresAt) < Date.now()) return null;
    return {
      token: raw.token,
      login: String(raw.login || ''),
      uid: String(raw.uid || ''),
      expiresAt: Number(raw.expiresAt) || 0,
      rev: Number(raw.rev) || 0,
      dirty: !!raw.dirty,
      lastSyncAt: Number(raw.lastSyncAt) || 0,
      admin: !!raw.admin,
    };
  } catch {
    return null;
  }
}

export function saveAccountSession(session, storage) {
  const st = storage === undefined ? (typeof localStorage !== 'undefined' ? localStorage : null) : storage;
  if (!st) return false;
  try {
    if (!session) {
      st.removeItem(ACCOUNT_SESSION_KEY);
      return true;
    }
    st.setItem(ACCOUNT_SESSION_KEY, JSON.stringify(session));
    return true;
  } catch {
    return false;
  }
}

export async function accountFetch(
  base,
  path,
  { method = 'GET', token = '', body, timeoutMs = 15000, keepalive = false } = {}
) {
  if (typeof fetch !== 'function') throw new Error('fetch недоступен');
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetch(`${String(base).replace(/\/+$/, '')}${path}`, {
      method,
      headers: {
        accept: 'application/json',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller ? controller.signal : undefined,
      cache: 'no-store',
      ...(keepalive ? { keepalive: true } : {}),
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!res.ok) {
      const msg =
        (data && typeof data.error === 'string' && data.error) ||
        (data && data.error && data.error.message) ||
        `HTTP ${res.status}`;
      const err = new Error(msg);
      err.status = res.status;
      throw err;
    }
    if (!data || typeof data !== 'object') throw new Error('Пустой ответ сервера аккаунтов');
    return data;
  } catch (e) {
    if (e && e.name === 'AbortError') {
      const err = new Error('Сервер аккаунтов не отвечает');
      err.status = 0;
      throw err;
    }
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function registerAccount(base, { login, password, device } = {}) {
  return accountFetch(base, '/account/register', {
    method: 'POST',
    body: { login, password, device: device || {} },
  });
}

export function loginAccount(base, { login, password, device } = {}) {
  return accountFetch(base, '/account/login', {
    method: 'POST',
    body: { login, password, device: device || {} },
  });
}

export function logoutAccount(base, token) {
  return accountFetch(base, '/account/logout', { method: 'POST', token, body: {}, timeoutMs: 8000 });
}

export function fetchAccountMe(base, token) {
  return accountFetch(base, '/account/me', { token });
}

export function pullAccountLibrary(base, token) {
  return accountFetch(base, '/account/library', { token, timeoutMs: 12000 });
}

export function syncAccountLibrary(base, token, { data, baseRev = null, device } = {}) {
  return accountFetch(base, '/account/sync', {
    method: 'POST',
    token,
    timeoutMs: 20000,
    body: { data, baseRev, device: device || {} },
  });
}

export function changeAccountPassword(base, token, { current, next } = {}) {
  return accountFetch(base, '/account/password', {
    method: 'POST',
    token,
    body: { current, next },
    timeoutMs: 20000,
  });
}

export function deleteAccount(base, token, { password } = {}) {
  return accountFetch(base, '/account/delete', {
    method: 'POST',
    token,
    body: { password },
    timeoutMs: 20000,
  });
}
