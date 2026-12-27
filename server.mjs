// Local dev / LAN server: serves the static PWA and mounts the exact same
// proxy handler as the Cloudflare Worker under /api/*.
//   node server.mjs            -> http://localhost:8080
//   node server.mjs --lan      -> also reachable from the phone on the same Wi-Fi
import http from 'node:http';
import { webcrypto, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { handle } from './worker/core.js';

// Node 18 ships WebCrypto as require('node:crypto').webcrypto but leaves
// globalThis.crypto undefined (it became a global in Node 19). worker/core.js
// and worker/accounts.js expect the browser/Worker global, so expose it before
// any request hits the shared handler.
if (!globalThis.crypto) globalThis.crypto = webcrypto;

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 8080;
const LAN = process.argv.includes('--lan');
// Yandex Music blocks this VPS's Node/undici fetch with HTML 403 and returns
// 451 for Cloudflare Worker egress on user-library endpoints. curl on this VPS
// passes both, so /ym/* is relayed directly through curl.
const YM_API_ORIGIN = 'https://api.music.yandex.net';
const YM_OAUTH_ORIGIN = 'https://oauth.yandex.ru';
const YM_CLIENT_ID = '23cabbbdc6cd418abb4b39c32c41195d';
const YM_CLIENT_SECRET = '53bc75238f0c4d08a118e51fe9203300';
const PUBLIC_ORIGIN = (process.env.VKMU_PUBLIC_ORIGIN || 'https://45.87.245.127.sslip.io').replace(/\/+$/, '');
// Optional outbound proxy for VK login endpoints (Cloudflare WARP in proxy
// mode on the VPS). VK flood-controls validateAccount / connect_authorize from
// the datacenter egress IP; the login flow talks to VK through this proxy so
// every step of one flow shares one non-datacenter exit IP.
const VK_PROXY_URL = String(process.env.VKMU_VK_PROXY || '').trim();
const VK_PROXY_HOSTS = /(^|\.)(vk\.ru|vk\.com|vk\.me|userapi\.com|vk-portal\.net)$/i;
const VK_ID_APP_ID = '54998483';
const VK_ID_REDIRECT_URI = 'https://vkmu-proxy-ru1.vkmu-proxy-ru1.workers.dev/vk-callback';
const VK_ID_OAUTH_URL = 'https://id.vk.com/oauth2/auth';
const VK_WEB_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:153.0) Gecko/20100101 Firefox/153.0';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

const MAX_BODY_BYTES = 2 * 1024 * 1024;

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > MAX_BODY_BYTES) {
        const err = new Error('request body too large');
        err.status = 413;
        req.destroy();
        reject(err);
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// File-backed stand-in for the Cloudflare KV namespace used by the accounts
// API, so `node server.mjs` can register/login/sync locally too.
function makeLocalKv() {
  const file = path.join(ROOT, '.wrangler', 'local-accounts-kv.json');
  let data = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object') data = parsed;
  } catch {
    data = {};
  }
  let saveTimer = null;
  const flush = () => {
    const payload = JSON.stringify(data);
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      // Atomic replace: never truncate the live accounts file in place.
      // A full disk must leave the previous good snapshot readable.
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, payload);
      fs.renameSync(tmp, file);
      try {
        fs.writeFileSync(file + '.bak', payload);
      } catch {
        // backup copy is best-effort; the main file is already replaced
      }
    } catch {
      // Write failed (e.g. ENOSPC): memory keeps the current data and the
      // previous snapshot stays on disk; retry shortly.
      schedule();
    }
  };
  const schedule = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flush, 50);
  };
  return {
    async get(key) {
      const entry = data[key];
      if (!entry) return null;
      if (entry.exp && entry.exp < Date.now()) {
        delete data[key];
        schedule();
        return null;
      }
      return entry.v;
    },
    async put(key, value, opts = {}) {
      const ttl = Number(opts && opts.expirationTtl) || 0;
      data[key] = { v: String(value), exp: ttl > 0 ? Date.now() + ttl * 1000 : 0 };
      schedule();
    },
    async delete(key) {
      delete data[key];
      schedule();
    },
  };
}

const LOCAL_KV = makeLocalKv();

function sendJson(res, status, data) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
  });
  res.end(JSON.stringify(data));
}

function curlConfigValue(value) {
  return '"' + String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]/g, ' ') + '"';
}

function runCurl({ url, method = 'GET', headers = {}, body = null, timeoutSec = 30 }) {
  return new Promise((resolve) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vkmu-ym-'));
    const cfgPath = path.join(dir, 'curl.cfg');
    const lines = [
      `url = ${curlConfigValue(url)}`,
      `request = ${curlConfigValue(method)}`,
      'silent',
      'show-error',
      'compressed',
      `max-time = ${Math.max(1, Number(timeoutSec) || 30)}`,
      'output = "-"',
      'write-out = "\\n__VKMU_STATUS__%{http_code}"',
    ];
    for (const [k, v] of Object.entries(headers)) {
      if (v === undefined || v === null || v === '') continue;
      lines.push(`header = ${curlConfigValue(`${k}: ${v}`)}`);
    }
    if (body && body.length) {
      const bodyPath = path.join(dir, 'body');
      fs.writeFileSync(bodyPath, body, { mode: 0o600 });
      lines.push(`data-binary = ${curlConfigValue('@' + bodyPath)}`);
    }
    fs.writeFileSync(cfgPath, lines.join('\n') + '\n', { mode: 0o600 });
    const child = spawn('curl', ['--config', cfgPath], { stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    let total = 0;
    child.stdout.on('data', (chunk) => {
      total += chunk.length;
      if (total > 32 * 1024 * 1024) {
        child.kill();
        return;
      }
      out.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      if (err.length < 8) err.push(chunk);
    });
    child.on('error', (e) => {
      fs.rmSync(dir, { recursive: true, force: true });
      resolve({ status: 502, text: JSON.stringify({ error: 'curl: ' + (e && e.message ? e.message : e) }) });
    });
    child.on('close', () => {
      fs.rmSync(dir, { recursive: true, force: true });
      const raw = Buffer.concat(out).toString('utf8');
      const marker = '\n__VKMU_STATUS__';
      const idx = raw.lastIndexOf(marker);
      if (idx === -1) {
        const detail = Buffer.concat(err).toString('utf8').trim().slice(0, 180) || 'relay error';
        resolve({ status: 502, text: JSON.stringify({ error: 'Yandex relay: ' + detail }) });
        return;
      }
      const status = Number(raw.slice(idx + marker.length)) || 502;
      resolve({ status, text: raw.slice(0, idx) });
    });
  });
}

function vkProxyAllowed(url) {
  try {
    const u = new URL(String(url));
    return u.protocol === 'https:' && VK_PROXY_HOSTS.test(u.hostname);
  } catch {
    return false;
  }
}

function headerPairs(headers) {
  if (!headers) return [];
  if (typeof headers.entries === 'function') {
    const out = [];
    for (const [k, v] of headers.entries()) out.push([String(k), String(v)]);
    return out;
  }
  if (Array.isArray(headers)) return headers.map(([k, v]) => [String(k), String(v)]);
  return Object.entries(headers).map(([k, v]) => [String(k), String(v)]);
}

function bodyBuffer(body) {
  if (body === undefined || body === null) return null;
  if (typeof body === 'string') return Buffer.from(body);
  if (body instanceof URLSearchParams) return Buffer.from(body.toString());
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  return Buffer.from(String(body));
}

function parseCurlHeaderDump(raw) {
  const lines = String(raw || '').split(/\r?\n/);
  const blocks = [];
  let cur = null;
  for (const line of lines) {
    if (/^HTTP\/\d(\.\d)?\s+\d{3}/i.test(line)) {
      cur = { headers: [], setCookies: [] };
      blocks.push(cur);
      continue;
    }
    if (!cur || !line) continue;
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const name = line.slice(0, idx).trim();
    const value = line.slice(idx + 1).trim();
    if (!name) continue;
    if (name.toLowerCase() === 'set-cookie') cur.setCookies.push(value);
    else cur.headers.push([name, value]);
  }
  const final = blocks.length ? blocks[blocks.length - 1] : { headers: [], setCookies: [] };
  const setCookies = [];
  for (const b of blocks) for (const sc of b.setCookies) setCookies.push(sc);
  return { headers: final.headers, setCookies };
}

// Minimal fetch-compatible client for VK login traffic via the WARP HTTP
// proxy (curl keeps TLS, redirects and cookie engine identical to a browser).
function vkProxyFetch(url, init = {}) {
  if (!VK_PROXY_URL || !vkProxyAllowed(url)) return fetch(url, init);
  return new Promise((resolve, reject) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vkmu-vk-'));
    const cleanup = () => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // temp cleanup is best effort
      }
    };
    const method = String(init.method || 'GET').toUpperCase();
    const cfgPath = path.join(dir, 'curl.cfg');
    const hdrPath = path.join(dir, 'headers');
    const jarPath = path.join(dir, 'cookies');
    const body = method === 'GET' || method === 'HEAD' ? null : bodyBuffer(init.body);
    const redirect = String(init.redirect || 'follow');
    const lines = [
      `url = ${curlConfigValue(url)}`,
      `request = ${curlConfigValue(method)}`,
      `proxy = ${curlConfigValue(VK_PROXY_URL)}`,
      'silent',
      'show-error',
      'compressed',
      'max-time = 22',
      `dump-header = ${curlConfigValue(hdrPath)}`,
      `cookie-jar = ${curlConfigValue(jarPath)}`,
      'cookie = ""',
      `output = "-"`,
      'write-out = "\\n__VKMU_VK_STATUS__%{http_code}"',
    ];
    if (redirect === 'follow') {
      lines.push('location', 'max-redirs = 5');
    }
    for (const [k, v] of headerPairs(init.headers)) {
      if (k.toLowerCase() === 'cookie') continue;
      lines.push(`header = ${curlConfigValue(`${k}: ${v}`)}`);
    }
    const cookieHeader = headerPairs(init.headers).filter(([k]) => k.toLowerCase() === 'cookie');
    if (cookieHeader.length) {
      lines.push(`cookie = ${curlConfigValue(cookieHeader.map(([, v]) => v).join('; '))}`);
    }
    if (body && body.length) {
      const bodyPath = path.join(dir, 'body');
      fs.writeFileSync(bodyPath, body, { mode: 0o600 });
      lines.push(`data-binary = ${curlConfigValue('@' + bodyPath)}`);
    }
    try {
      fs.writeFileSync(cfgPath, lines.join('\n') + '\n', { mode: 0o600 });
    } catch (e) {
      cleanup();
      reject(e);
      return;
    }
    const child = spawn('curl', ['--config', cfgPath], { stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    let total = 0;
    let aborted = false;
    const onAbort = () => {
      aborted = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // already gone
      }
    };
    if (init.signal) {
      if (init.signal.aborted) {
        cleanup();
        const e = new Error('aborted');
        e.name = 'AbortError';
        reject(e);
        return;
      }
      init.signal.addEventListener('abort', onAbort, { once: true });
    }
    const done = (fn, value) => {
      if (init.signal) init.signal.removeEventListener('abort', onAbort);
      cleanup();
      fn(value);
    };
    child.stdout.on('data', (chunk) => {
      total += chunk.length;
      if (total > 16 * 1024 * 1024) {
        try {
          child.kill('SIGKILL');
        } catch {
          // already gone
        }
        return;
      }
      out.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      if (err.length < 8) err.push(chunk);
    });
    child.on('error', (e) => {
      const failure = new Error('vk proxy spawn: ' + (e && e.message ? e.message : e));
      if (aborted) failure.name = 'AbortError';
      done(reject, failure);
    });
    child.on('close', () => {
      if (aborted) {
        const e = new Error('aborted');
        e.name = 'AbortError';
        done(reject, e);
        return;
      }
      const raw = Buffer.concat(out).toString('latin1');
      const marker = '\n__VKMU_VK_STATUS__';
      const idx = raw.lastIndexOf(marker);
      const status = idx === -1 ? 0 : Number(raw.slice(idx + marker.length)) || 0;
      if (!status) {
        const detail = Buffer.concat(err).toString('utf8').trim().slice(0, 160) || 'no status';
        done(reject, new Error('vk proxy failed: ' + detail));
        return;
      }
      const bodyText = raw.slice(0, idx === -1 ? raw.length : idx);
      let dump = '';
      try {
        dump = fs.readFileSync(hdrPath, 'utf8');
      } catch {
        dump = '';
      }
      const parsed = parseCurlHeaderDump(dump);
      const headers = new Headers();
      for (const [k, v] of parsed.headers) {
        try {
          headers.append(k, v);
        } catch {
          // skip forbidden header names
        }
      }
      for (const sc of parsed.setCookies) {
        try {
          headers.append('set-cookie', sc);
        } catch {
          const prev = headers.get('set-cookie') || '';
          try {
            headers.set('set-cookie', prev ? prev + ', ' + sc : sc);
          } catch {
            // drop unrepresentable cookie header
          }
        }
      }
      const noBody = method === 'HEAD' || status === 204 || status === 304;
      done(resolve, new Response(noBody ? null : Buffer.from(bodyText, 'latin1'), { status, headers }));
    });
  });
}

if (VK_PROXY_URL) globalThis.__vkmuProxyFetch = vkProxyFetch;

async function relayYandexCurl(req, res, pathname, search, body) {
  const method = String(req.method || 'GET').toUpperCase();
  if (pathname === '/ym/device') {
    if (method !== 'POST') {
      sendJson(res, 405, { error: 'POST required' });
      return;
    }
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let deviceId = '';
    for (let i = 0; i < 10; i++) deviceId += chars[randomBytes(1)[0] % chars.length];
    const form = new URLSearchParams({
      device_id: deviceId,
      device_name: 'VK Music Uncensored PWA',
      client_id: YM_CLIENT_ID,
      client_secret: YM_CLIENT_SECRET,
    });
    const out = await runCurl({
      url: `${YM_OAUTH_ORIGIN}/device/code`,
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: Buffer.from(form.toString()),
    });
    res.writeHead(out.status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
    });
    res.end(out.text);
    return;
  }
  if (pathname === '/ym/token') {
    if (method !== 'POST') {
      sendJson(res, 405, { error: 'POST required' });
      return;
    }
    const raw = body ? body.toString('utf8') : '';
    let deviceCode = '';
    try {
      deviceCode = JSON.parse(raw).device_code || '';
    } catch {
      deviceCode = new URLSearchParams(raw).get('device_code') || '';
    }
    if (!deviceCode) {
      sendJson(res, 400, { error: 'missing device_code' });
      return;
    }
    const form = new URLSearchParams({
      grant_type: 'device_code',
      code: deviceCode,
      client_id: YM_CLIENT_ID,
      client_secret: YM_CLIENT_SECRET,
    });
    const out = await runCurl({
      url: `${YM_OAUTH_ORIGIN}/token`,
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: Buffer.from(form.toString()),
    });
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
    });
    res.end(out.text);
    return;
  }
  if (pathname.startsWith('/ym/api/')) {
    const token = String(req.headers['x-ym-token'] || '').trim();
    if (!token) {
      sendJson(res, 401, { error: 'missing x-ym-token' });
      return;
    }
    const apiPath = pathname.replace(/^\/ym\/api/, '') || '/';
    const headers = {
      authorization: `OAuth ${token}`,
      'user-agent': 'Yandex-Music-API',
      'x-yandex-music-client': 'YandexMusicAndroid/24023621',
      accept: 'application/json',
    };
    if (req.headers['content-type']) headers['content-type'] = String(req.headers['content-type']);
    const out = await runCurl({
      url: `${YM_API_ORIGIN}${apiPath}${search}`,
      method,
      headers,
      body: method === 'GET' || method === 'HEAD' ? null : body,
      timeoutSec: 30,
    });
    res.writeHead(out.status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
    });
    res.end(out.text);
    return;
  }
  sendJson(res, 404, { error: 'not found' });
}

function vkIdHashRedirect(res, params) {
  res.writeHead(302, {
    location: params.toString() ? `${PUBLIC_ORIGIN}/#${params.toString()}` : `${PUBLIC_ORIGIN}/`,
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  });
  res.end();
}

async function handleVkIdCallbackProxy(req, res, search) {
  if (req.method !== 'GET') {
    sendJson(res, 405, { error: 'GET required' });
    return;
  }
  const qs = new URLSearchParams(String(search || '').replace(/^\?/, ''));
  const code = qs.get('code') || '';
  const state = qs.get('state') || '';
  const deviceId = qs.get('device_id') || '';
  const verifier = qs.get('verifier') || '';
  const fail = (error, description = '') => {
    const out = new URLSearchParams();
    out.set('vk_id_error', String(error || 'vk_id_failed').slice(0, 128));
    if (description) out.set('vk_id_error_description', String(description).slice(0, 300));
    vkIdHashRedirect(res, out);
  };
  if (!code || !verifier) {
    fail('vk_id_failed', 'VK ID не вернул код или verifier');
    return;
  }
  const authQs = new URLSearchParams({
    grant_type: 'authorization_code',
    redirect_uri: VK_ID_REDIRECT_URI,
    client_id: VK_ID_APP_ID,
    code_verifier: verifier,
  });
  if (state) authQs.set('state', state);
  if (deviceId) authQs.set('device_id', deviceId);
  let data = null;
  let status = 0;
  try {
    const upstream = await fetch(`${VK_ID_OAUTH_URL}?${authQs.toString()}`, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded',
        'user-agent': VK_WEB_UA,
      },
      body: new URLSearchParams({ code }).toString(),
      signal: AbortSignal.timeout(25000),
    });
    status = upstream.status;
    data = await upstream.json().catch(() => null);
  } catch (e) {
    fail('network', e && e.message ? e.message : 'VK ID недоступен по сети');
    return;
  }
  if (!data || typeof data !== 'object') {
    fail(`http_${status}`, 'VK ID вернул не JSON');
    return;
  }
  if (data.error) {
    fail(String(data.error), String(data.error_description || ''));
    return;
  }
  const token = String(data.access_token || '');
  if (!token) {
    fail('no_token', 'VK ID не вернул access_token');
    return;
  }
  const out = new URLSearchParams();
  out.set('vk_id_token', token);
  out.set('vk_id_exp', String(Date.now() + Math.max(60, Number(data.expires_in) || 3600) * 1000));
  if (data.user_id) out.set('vk_id_user', String(data.user_id));
  vkIdHashRedirect(res, out);
}

async function proxy(req, res, pathname, search) {
  const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await readBody(req);
  if (pathname === '/vkid-callback') {
    await handleVkIdCallbackProxy(req, res, search);
    return;
  }
  if (pathname.startsWith('/ym/')) {
    await relayYandexCurl(req, res, pathname, search, body);
    return;
  }
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (typeof v === 'string') headers.set(k, v);
  }
  // Preserve the real origin the browser used: stream handlers rewrite URLs
  // against url.origin (a hardcoded proxy.local would be unreachable). Behind
  // nginx the public scheme/host arrive in X-Forwarded-* headers; trusting
  // req.headers.host alone would emit http:// stream URLs into an https page
  // and the browser would block them as mixed content.
  const fwdProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  const proto = fwdProto === 'https' ? 'https' : 'http';
  const host =
    String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost')
      .split(',')[0]
      .trim() || 'localhost';
  const origin = `${proto}://${host}`;
  const request = new Request(`${origin}${pathname}${search}`, {
    method: req.method,
    headers,
    body: body && body.length ? body : undefined,
  });
  const response = await handle(request, { ACCOUNTS: LOCAL_KV }, { baseUrl: `${origin}/api` });
  res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
  if (req.method === 'HEAD' || !response.body) {
    res.end();
    return;
  }
  // Stream the body: /yt/stream and HLS segments are long-lived audio flows,
  // and buffering them with arrayBuffer() would stall playback until EOF.
  const stream = Readable.fromWeb(response.body);
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

function serveStatic(req, res, pathname) {
  const rel = decodeURIComponent(pathname === '/' ? '/index.html' : pathname);
  const filePath = path.resolve(ROOT, '.' + rel);
  const rootPrefix = ROOT.endsWith(path.sep) ? ROOT : ROOT + path.sep;
  if (!filePath.startsWith(rootPrefix)) {
    res.writeHead(403);
    res.end('forbidden');
    return;
  }
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'content-type': MIME[ext] || 'application/octet-stream',
      'cache-control': 'no-cache',
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    fs.createReadStream(filePath).pipe(res);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) {
      await proxy(req, res, url.pathname.slice(4), url.search);
      return;
    }
    serveStatic(req, res, url.pathname);
  } catch (e) {
    const status = Number(e && e.status) || 500;
    if (!res.headersSent) {
      res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
      if (!res.destroyed) res.end(status === 413 ? 'payload too large' : 'server error');
    } else {
      res.destroy();
    }
  }
});

// Node's default keepAliveTimeout (5 s) races nginx's upstream keepalive pool
// and closes sockets right as the next proxied request arrives. Keep Node's
// idle window longer than nginx's upstream keepalive_timeout (60 s).
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

server.listen(PORT, LAN ? '0.0.0.0' : '127.0.0.1', () => {
  console.log(`PWA:     http://localhost:${PORT}/`);
  console.log(`Proxy:   http://localhost:${PORT}/api/health`);
  console.log(`Account: http://localhost:${PORT}/api/account/me`);
  if (LAN) {
    for (const nets of Object.values(os.networkInterfaces())) {
      for (const net of nets || []) {
        if (net.family === 'IPv4' && !net.internal) {
          console.log(`LAN:     http://${net.address}:${PORT}/  (open this on the phone)`);
        }
      }
    }
  }
});
