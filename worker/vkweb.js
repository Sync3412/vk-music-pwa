// VK ID web login run server-side for the PWA.
//
// Flow: m.vk.ru/login csrfHash -> login.vk.ru sign_in_sat -> id.vk.ru/auth
// window.init (anonymous app tokens) -> auth.validateAccount -> optional
// smart captcha / OTP -> login.vk.ru connect_authorize (p + remixsid cookies).
// The PWA stores those cookies and /vkweb/* mints the audio web_token.
//
// The password never leaves the request body: it is not stored in the flow,
// not logged and not echoed. Only flow tokens, cookies and captcha state are
// kept for VK_WEB_FLOW_TTL_SECONDS (15 min) with a 900s KV expiry.
//
// VK's smart captcha refuses framing on id.vk.ru, so the captcha SPA is
// reverse-proxied under /vklogin/captcha/* on our own origin. Its BFF client
// bundle is patched to call /vklogin/captcha/method/* and the check response's
// success_token is captured server-side into the flow.

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:153.0) Gecko/20100101 Firefox/153.0';
const VK_FLOW_TTL_SECONDS = 900;
const VK_FLOW_PREFIX = 'vkweb:flow:';
const VK_SIGNIN_URL = 'https://m.vk.ru/login';
const VK_SIGNIN_ACTION = 'https://login.vk.ru/';
const VK_AUTH_URL = 'https://id.vk.ru/auth';
const VK_CONNECT_CODE_URL = 'https://login.vk.ru/?act=connect_code_auth';
const VK_QR_REDIRECT_URI = 'https://m.vk.ru/login';
const VK_API_ORIGIN = 'https://api.vk.ru/method/';
const VK_ID_APP_ID = '7934655';
// VK auth.checkAuthCode statuses (gt.gj in the VK ID bundle).
const VK_QR_CREATED = 0;
const VK_QR_OPENED = 1;
const VK_QR_APPROVED = 2;
const VK_QR_DECLINED = 3;
const VK_QR_EXPIRED = 4;
const VK_QR_NEED_OTP = 5;
const VK_LOGIN_VERSION = '5.293';
const VK_ID_VERSION = '5.280';
const VK_SUPPORTED_WAYS =
  'push,email,qr_code,codegen,sms,callreset,password,reserve_code,max_messenger,max_code,official_messenger,passkey,call_in';
const VK_CAPTCHA_STATIC = 'https://id.vk.ru/static/';
const VK_CAPTCHA_ST = 'https://st.vk.com/';
// OTP delivery routes. A verification method either sends a code through an
// ecosystem.* endpoint or is a local code the user already has (codegen /
// reserve_code). MAX has two flavours: max_code sends a typed code, while
// max_messenger pushes a confirmation and reports the result via polling.
const VK_OTP_SEND = {
  email: 'sendOtpEmail',
  push: 'sendOtpPush',
  sms: 'sendOtpSms',
  callreset: 'sendOtpCallReset',
  official_messenger: 'sendOtpOfficialMessenger',
  max_code: 'sendOtpMaxCode',
};
const VK_OTP_LOCAL = new Set(['codegen', 'reserve_code']);
const VK_OTP_MESSENGERS = { telegram: 'telegram', viber: 'viber', whatsapp: 'whatsapp' };
const VK_OTP_LABEL = {
  email: 'на email',
  push: 'в приложение VK',
  sms: 'по SMS',
  callreset: 'звонком',
  official_messenger: 'в официальный мессенджер VK',
  max_code: 'в MAX',
  max_messenger: 'в MAX',
  codegen: 'в приложении VK (код-генератор)',
  reserve_code: 'резервный код',
  telegram: 'в Telegram',
  viber: 'в Viber',
  whatsapp: 'в WhatsApp',
};

function otpRoute(method) {
  const key = String(method || '')
    .trim()
    .toLowerCase();
  if (key === 'max_messenger') return { key, apiName: 'sendOtpMax', kind: 'max' };
  if (VK_OTP_LOCAL.has(key)) return { key, apiName: '', kind: 'local' };
  if (VK_OTP_SEND[key]) return { key, apiName: VK_OTP_SEND[key], kind: key === 'max_code' ? 'code-max' : 'code' };
  if (VK_OTP_MESSENGERS[key]) return { key, apiName: 'sendOtpMessenger', kind: 'messenger' };
  return null;
}

const flowMem = new Map();
const staticCache = new Map();
const qrCompleting = new Set();
let deps = null;

/** Wire core.js helpers without importing core (avoids a cycle). */
export function configureVkWeb(d) {
  deps = d;
}

// --- small HTTP helpers ------------------------------------------------------

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...extra,
    },
  });
}

function fail(message, status = 502) {
  return json({ error: String(message || 'proxy error').slice(0, 400) }, status);
}

function noStore() {
  return { 'cache-control': 'no-store' };
}

async function readLimitedBody(request, max) {
  const declared = Number(request.headers.get('content-length') || 0);
  if (declared > max) return null;
  let text = '';
  try {
    text = await request.text();
  } catch {
    return '';
  }
  if (text.length > max) return null;
  return text;
}

function clean(value, max = 300) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

// Non-secret diagnostics: VK error codes/types/texts and stage transitions only.
// Never pass login, password, cookies or tokens here.
function vkDiag(event, fields = {}) {
  try {
    console.log('[vkdiag] ' + JSON.stringify({ t: new Date().toISOString(), event, ...fields }));
  } catch {
    // diagnostics must never break the login flow
  }
}

// Compact, non-secret summary of a VK JSON reply for diagnostics: keeps
// status/error fields and short scalars, masks tokens, ids and fingerprints.
function vkDiagJson(text) {
  const scrub = (v, depth = 0) => {
    if (depth > 4) return '…';
    if (Array.isArray(v)) return v.slice(0, 8).map((x) => scrub(x, depth + 1));
    if (v && typeof v === 'object') {
      const out = {};
      for (const [k, val] of Object.entries(v)) {
        if (/token|secret|password|cookie|hash|answer|fingerprint|^fp$|_fp$|sid$|_id$|^id$/i.test(k)) {
          out[k] = typeof val === 'string' && val ? `‹${val.length}›` : typeof val;
        } else {
          out[k] = scrub(val, depth + 1);
        }
      }
      return out;
    }
    if (typeof v === 'string') return v.length > 120 ? v.slice(0, 80) + `…(${v.length})` : v;
    return v;
  };
  try {
    return JSON.stringify(scrub(JSON.parse(text))).slice(0, 600);
  } catch {
    return String(text || '').replace(/[A-Za-z0-9._-]{32,}/g, '‹tok›').slice(0, 300);
  }
}

function vkDiagKeys(bodyText) {
  const raw = String(bodyText || '');
  if (!raw) return [];
  try {
    const data = JSON.parse(raw);
    if (data && typeof data === 'object' && !Array.isArray(data)) return Object.keys(data).slice(0, 40);
  } catch {
    // fall through to form parsing
  }
  try {
    return [...new Set([...new URLSearchParams(raw).keys()])].slice(0, 40);
  } catch {
    return [];
  }
}

// On the VPS, server.mjs routes VK login traffic through a proxy (WARP) so
// VK's datacenter-IP risk engine stops flood-controlling validateAccount.
// In Workers/tests the hook is absent and plain fetch is used.
// VK's smart captcha refuses checks coming from WARP/VPN egress with
// status "BOT" even when a real browser solved the checkbox. Captcha page,
// its static assets and captchaNotRobot.* stay on the host IP; only the
// password/OTP login calls that VK flood-controls go through the proxy.
function vkSkipProxy(url) {
  const u = String(url || '');
  return (
    u.includes('/method/captchaNotRobot.') ||
    u.includes('/not_robot_captcha') ||
    /^https:\/\/id\.vk\.ru\/static\//i.test(u) ||
    /^https:\/\/st\.vk\.com\//i.test(u)
  );
}

async function vkHttpFetch(url, opts = {}) {
  // QR login is bound by VK to the egress IP of auth.getAuthCode. WARP/proxy
  // fallbacks rotate the IP between start and poll, so QR calls opt into a
  // direct fetch from the single stable Node host.
  const proxy =
    !opts.noProxy && typeof globalThis !== 'undefined' && !vkSkipProxy(url)
      ? globalThis.__vkmuProxyFetch
      : null;
  if (typeof proxy === 'function') {
    try {
      return await proxy(url, opts);
    } catch (e) {
      if (opts && opts.signal && opts.signal.aborted) throw e;
      console.log('[vkdiag] ' + JSON.stringify({ t: new Date().toISOString(), event: 'proxy_fallback', host: (() => { try { return new URL(url).hostname; } catch { return ''; } })() }));
    }
  }
  return fetch(url, opts);
}

// --- flow storage: in-process map + KV write-through ------------------------

function flowId() {
  const bytes = new Uint8Array(18);
  crypto.getRandomValues(bytes);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function flowNormalize(raw) {
  if (!raw) return null;
  try {
    const flow = JSON.parse(raw);
    if (!flow || typeof flow !== 'object' || !flow.id) return null;
    if (Date.now() - Number(flow.updatedAt || 0) > VK_FLOW_TTL_SECONDS * 1000) return null;
    return flow;
  } catch {
    return null;
  }
}

function flowRemember(flow, raw) {
  flowMem.set(flow.id, { raw, exp: Date.now() + VK_FLOW_TTL_SECONDS * 1000 });
  if (flowMem.size > 256) flowMem.delete(flowMem.keys().next().value);
}

async function flowSave(env, flow) {
  flow.updatedAt = Date.now();
  const raw = JSON.stringify(flow);
  flowRemember(flow, raw);
  if (env && env.ACCOUNTS && typeof env.ACCOUNTS.put === 'function') {
    try {
      await env.ACCOUNTS.put(VK_FLOW_PREFIX + flow.id, raw, { expirationTtl: VK_FLOW_TTL_SECONDS });
    } catch {
      // KV hiccup: the in-process copy still serves this isolate
    }
  }
}

async function flowGet(env, id) {
  const key = String(id || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!key || key.length > 80) return null;
  const hit = flowMem.get(key);
  if (hit) {
    if (hit.exp < Date.now()) flowMem.delete(key);
    else {
      const flow = flowNormalize(hit.raw);
      if (flow) return flow;
    }
  }
  if (env && env.ACCOUNTS && typeof env.ACCOUNTS.get === 'function') {
    try {
      const raw = await env.ACCOUNTS.get(VK_FLOW_PREFIX + key);
      const flow = flowNormalize(raw);
      if (flow) {
        flowRemember(flow, raw);
        return flow;
      }
    } catch {
      // treat a KV read failure as an expired flow (fail closed)
    }
  }
  return null;
}

async function flowDelete(env, id) {
  const key = String(id || '').replace(/[^a-zA-Z0-9_-]/g, '');
  flowMem.delete(key);
  if (env && env.ACCOUNTS && typeof env.ACCOUNTS.delete === 'function') {
    try {
      await env.ACCOUNTS.delete(VK_FLOW_PREFIX + key);
    } catch {
      // TTL reaps the entry anyway
    }
  }
}

const VK_MAX_CAPTCHAS = 3;

// VK can hand back a fresh captcha after the previous one was solved. Keep the
// chain bounded so the iframe does not reload forever without telling the user.
async function applyCaptcha(flow, captcha, action, env) {
  const key =
    action === 'validate'
      ? 'validateCaptchaCount'
      : action === 'otp'
        ? 'otpCaptchaCount'
        : 'connectCaptchaCount';
  const tries = (Number(flow[key]) || 0) + 1;
  flow[key] = tries;
  if (tries > VK_MAX_CAPTCHAS) {
    flow.captcha = null;
    flow.stage = 'captcha_loop';
    await flowDelete(env, flow.id);
    return {
      error:
        'VK несколько раз подряд требует проверку робота — остановился, чтобы не блокировать вход. Попробуй позже.',
      errorType: 'captcha_loop',
      code: 14,
    };
  }
  flow.captcha = captcha;
  flow.stage =
    action === 'validate' ? 'captcha_validate' : action === 'otp' ? 'captcha_otp' : 'captcha_connect';
  await flowSave(env, flow);
  return { ok: true };
}

// --- cookie jar --------------------------------------------------------------

function jarSet(jar, name, value, domain, hostOnly = false) {
  const d = String(domain || '').toLowerCase().replace(/^\./, '');
  if (!name || !d) return;
  const key = `${name}|${d}`;
  if (!value || value === 'DELETED') jar.delete(key);
  else jar.set(key, { n: String(name), v: String(value), d, h: !!hostOnly });
}

const VK_COOKIE_ROOTS = ['vk.ru', 'vk.com', 'vk.me', 'userapi.com', 'vk-portal.net'];

function vkFamilyDomain(host) {
  const h = String(host || '').toLowerCase().replace(/^\./, '');
  return VK_COOKIE_ROOTS.find((root) => h === root || h.endsWith('.' + root)) || '';
}

function jarAbsorb(jar, resUrl, res) {
  let host = '';
  try {
    host = new URL(resUrl).hostname.toLowerCase();
  } catch {
    return;
  }
  const hostFamily = vkFamilyDomain(host);
  let list = [];
  try {
    if (typeof res.headers.getSetCookie === 'function') list = res.headers.getSetCookie();
  } catch {
    list = [];
  }
  if (!list || !list.length) {
    const raw = res.headers.get('set-cookie') || '';
    if (raw) list = raw.split(/,(?=\s*[A-Za-z0-9_\-]+=)/).map((s) => s.trim()).filter(Boolean);
  }
  for (const raw of list) {
    const parts = String(raw).split(';').map((s) => s.trim());
    const eq = parts[0].indexOf('=');
    if (eq <= 0) continue;
    const name = parts[0].slice(0, eq).trim();
    const value = parts[0].slice(eq + 1).trim();
    let domain = host;
    let hostOnly = true;
    let expired = false;
    for (const attr of parts.slice(1)) {
      const dm = /^domain=(.+)$/i.exec(attr);
      if (dm) {
        domain = dm[1].toLowerCase().replace(/^\./, '');
        hostOnly = false;
      }
      if (/^max-age=0$/i.test(attr)) expired = true;
    }
    const sameSite = host === domain || (!hostOnly && host.endsWith('.' + domain));
    // VK shares session cookies across vk.ru / vk.com (remixsid lives on .vk.com
    // historically and remixsid6 on .vk.ru): keep them even when the response
    // host is a sibling VK domain so a session is not dropped by strict matching.
    const sameFamily = !!hostFamily && !!vkFamilyDomain(domain);
    if (!sameSite && !sameFamily) continue;
    jarSet(jar, name, expired ? '' : value, domain, hostOnly);
  }
}

function jarLoad(list) {
  const jar = new Map();
  for (const c of Array.isArray(list) ? list : []) {
    if (c && c.n && c.d) {
      jar.set(`${c.n}|${c.d}`, { n: String(c.n), v: String(c.v ?? ''), d: String(c.d), h: !!c.h });
    }
  }
  return jar;
}

function jarSerialize(jar) {
  return [...jar.values()];
}

function jarHeader(jar, url) {
  let host = '';
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
  const out = [];
  for (const c of jar.values()) {
    if (host === c.d || (!c.h && host.endsWith('.' + c.d))) out.push(`${c.n}=${c.v}`);
  }
  return out.join('; ');
}

function jarCookies(jar) {
  const pick = (name) => {
    let v = '';
    let best = -1;
    for (const c of jar.values()) {
      if (c.n !== name || !c.v) continue;
      const d = String(c.d || '').toLowerCase();
      let score = 0;
      if (d === 'login.vk.ru') score = 4;
      else if (d === 'vk.ru' || d.endsWith('.vk.ru')) score = 3;
      else if (d === 'vk.com' || d.endsWith('.vk.com')) score = 2;
      if (score >= best) {
        best = score;
        v = c.v;
      }
    }
    return v;
  };
  return {
    p: pick('p'),
    remixsid: pick('remixsid'),
    remixsid6: pick('remixsid6'),
    remixnsid: pick('remixnsid'),
  };
}

function hasLoginCookies(cookies) {
  return !!(
    cookies &&
    cookies.p &&
    (cookies.remixsid || cookies.remixsid6)
  );
}

// VK may return {"type":"okay"} from connect_authorize before the login
// cookies are issued. In a browser the following page loads (vk.ru, vk.com,
// login.vk.ru) receive p / remixsid / remixsid6 from that session; keep
// loading them with the same jar and poll for up to 10 seconds, then parse.
const VK_COOKIE_SETTLE_MS = 10000;
const VK_COOKIE_SETTLE_POLL_MS = 1000;
const VK_COOKIE_SETTLE_URLS = [
  'https://vk.ru/',
  'https://login.vk.ru/',
  'https://vk.com/',
];

function vkSettleUrls(data) {
  const out = [];
  const add = (value) => {
    if (typeof value !== 'string' || !/^https:\/\//i.test(value)) return;
    try {
      const u = new URL(value);
      if (!vkFamilyDomain(u.hostname)) return;
      const href = u.toString();
      if (!out.includes(href)) out.push(href);
    } catch {
      // ignore malformed URLs from VK
    }
  };
  const scan = (obj) => {
    if (!obj || typeof obj !== 'object') return;
    for (const key of ['redirect_uri', 'redirect_url', 'next_step_url', 'url', 'redirect']) {
      add(obj[key]);
    }
  };
  if (data && typeof data === 'object') {
    scan(data);
    scan(data.data);
  }
  for (const url of VK_COOKIE_SETTLE_URLS) add(url);
  return out.slice(0, 6);
}

async function loadSettlePage(jar, startUrl, fetchPage, deadline) {
  let url = startUrl;
  for (let hop = 0; hop < 3; hop++) {
    if (Date.now() >= deadline) return;
    let res = null;
    try {
      res = await fetchPage(jar, url, {
        redirect: 'manual',
        timeout: Math.max(1500, Math.min(5000, deadline - Date.now())),
        headers: { accept: 'text/html,application/xhtml+xml' },
      });
    } catch {
      return;
    }
    if (!res) return;
    try {
      if (res.body && typeof res.body.cancel === 'function') {
        await res.body.cancel().catch(() => {});
      }
    } catch {
      // body is not readable or already consumed
    }
    const loc = res.headers && res.headers.get ? res.headers.get('location') : '';
    if (!loc || !(res.status >= 300 && res.status < 400)) return;
    try {
      const next = new URL(loc, url);
      if (!vkFamilyDomain(next.hostname)) return;
      url = next.toString();
    } catch {
      return;
    }
  }
}

async function settleLoginCookies(jar, data = {}, opts = {}) {
  const maxMs = Number.isFinite(opts.maxMs) ? Math.max(0, opts.maxMs) : VK_COOKIE_SETTLE_MS;
  const pollMs = Number.isFinite(opts.pollMs) ? Math.max(1, opts.pollMs) : VK_COOKIE_SETTLE_POLL_MS;
  const fetchPage = typeof opts.fetchPage === 'function' ? opts.fetchPage : vkFetch;
  const urls = Array.isArray(opts.urls) ? opts.urls : vkSettleUrls(data);
  const deadline = Date.now() + maxMs;
  let cookies = jarCookies(jar);
  if (hasLoginCookies(cookies)) return cookies;
  for (;;) {
    for (const url of urls) {
      if (Date.now() >= deadline) break;
      await loadSettlePage(jar, url, fetchPage, deadline);
      cookies = jarCookies(jar);
      if (hasLoginCookies(cookies)) return cookies;
    }
    cookies = jarCookies(jar);
    if (hasLoginCookies(cookies)) return cookies;
    const left = deadline - Date.now();
    if (left <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, left)));
  }
  return jarCookies(jar);
}

async function vkFetch(jar, url, opts = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeout || 20000);
  try {
    const headers = {
      'user-agent': UA,
      'accept-language': 'ru-RU,ru;q=0.9,en;q=0.8',
      ...(opts.headers || {}),
    };
    const cookie = jarHeader(jar, url);
    if (cookie) headers.cookie = cookie;
    const res = await vkHttpFetch(url, {
      method: opts.method || 'GET',
      headers,
      body: opts.body,
      redirect: opts.redirect || 'manual',
      signal: controller.signal,
      noProxy: !!opts.noProxy,
    });
    jarAbsorb(jar, url, res);
    return res;
  } finally {
    clearTimeout(timer);
  }
}

// --- VK ID API helpers -------------------------------------------------------

function apiHeaders() {
  return {
    origin: 'https://id.vk.ru',
    referer: 'https://id.vk.ru/',
    accept: 'application/json',
    'content-type': 'application/x-www-form-urlencoded',
  };
}

async function vkApiCall(jar, appId, method, form, version = VK_ID_VERSION, extra = {}) {
  const qs = new URLSearchParams({ v: version, client_id: String(appId || VK_ID_APP_ID) });
  const url = `${VK_API_ORIGIN}${method}?${qs.toString()}`;
  try {
    const res = await vkFetch(jar, url, {
      method: 'POST',
      headers: apiHeaders(),
      body: new URLSearchParams(form || {}).toString(),
      noProxy: !!(extra && extra.noProxy),
    });
    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
    if (data && data.error && typeof data.error === 'object') {
      const e = data.error;
      vkDiag('api', {
        method,
        http: res.status,
        code: Number(e.error_code) || 0,
        type: clean(e.error_type || '', 80),
        msg: clean(e.error_msg || e.error_text || '', 160),
      });
    } else if (!data && res.status >= 400) {
      vkDiag('api', { method, http: res.status, json: false, body: clean(text, 120) });
    }
    return { status: res.status, data, text };
  } catch (e) {
    return {
      status: 0,
      data: null,
      text: '',
      netError: e && e.name === 'AbortError' ? 'VK не ответил вовремя' : 'VK недоступен по сети',
    };
  }
}

function apiError(data) {
  const err = data && data.error && typeof data.error === 'object' ? data.error : null;
  if (!err) return null;
  return {
    code: Number(err.error_code) || 0,
    msg: clean(err.error_text || err.error_msg || '', 260),
    raw: err,
  };
}

function errorType(data) {
  const err = data && data.error && typeof data.error === 'object' ? data.error : null;
  return clean((err && err.error_type) || (data && data.error_type) || '', 80);
}

function isPasswordBruteforce(data) {
  if (!data || typeof data !== 'object') return false;
  const code = String(data.error_code || data.error || data.error_type || '').toLowerCase();
  if (code.includes('password_bruteforce')) return true;
  const text = [data.error_info, data.error_description, data.error_msg, data.error]
    .filter((v) => typeof v === 'string')
    .join(' ');
  return /password_bruteforce/i.test(text) || /слишком много попыток входа/i.test(text);
}

function errorText(data, fallback) {
  const err = data && data.error && typeof data.error === 'object' ? data.error : null;
  const code = err ? Number(err.error_code) || 0 : 0;
  const msg = err ? clean(err.error_text || err.error_msg || '', 240) : '';
  const type = String((err && (err.error_type || err.type)) || '').toLowerCase();
  if (
    type.includes('password_bruteforce') ||
    /password_bruteforce/i.test(msg) ||
    /слишком много попыток входа/i.test(msg)
  ) {
    return 'VK временно заблокировал вход по паролю для этого аккаунта. Подожди несколько часов или войди другим способом (код из SMS / MAX).';
  }
  if (code === 104) return 'VK не нашёл аккаунт с таким логином';
  if (code === 6 || code === 9) {
    const detail = msg.replace(/[.\s]+$/, '');
    if (/попробуйте позже/i.test(detail)) return 'VK временно ограничил попытки входа. Попробуй позже.';
    return 'VK временно ограничил попытки входа' + (detail ? ': ' + detail : '') + '. Попробуй позже.';
  }
  if (code === 5) return 'VK отклонил токен входа, попробуй ещё раз';
  return msg ? `${msg}${code ? ' (код ' + code + ')' : ''}` : fallback;
}

function captchaFromError(err, action) {
  if (!err || Number(err.error_code) !== 14) return null;
  const redirectUri = String(err.redirect_uri || '').trim();
  const imgRaw = String(err.captcha_img || '').trim();
  if (!redirectUri && !imgRaw) return null;
  const captcha = {
    action,
    sid: String(err.captcha_sid || '').trim(),
    img: imgRaw ? (imgRaw.startsWith('//') ? 'https:' + imgRaw : imgRaw) : '',
    redirectUri,
    ts: String(err.captcha_ts ?? ''),
    attempt: String(err.captcha_attempt ?? ''),
    nonce: Math.random().toString(36).slice(2, 10),
    doneToken: '',
  };
  if (redirectUri) {
    try {
      const u = new URL(redirectUri);
      captcha.sessionToken = u.searchParams.get('session_token') || '';
      captcha.domain = u.searchParams.get('domain') || 'vk.com';
    } catch {
      // keep the raw redirect_uri; the page proxy still tries it
    }
  }
  return captcha;
}

function captchaFromConnect(data) {
  if (!data || data.type !== 'captcha') return null;
  const redirectUri = String(data.redirect_uri || '').trim();
  const imgRaw = String(data.captcha_img || '').trim();
  if (!redirectUri && !imgRaw) return null;
  const captcha = {
    action: 'connect',
    sid: String(data.captcha_sid || '').trim(),
    img: imgRaw ? (imgRaw.startsWith('//') ? 'https:' + imgRaw : imgRaw) : '',
    redirectUri,
    ts: '',
    attempt: '',
    nonce: Math.random().toString(36).slice(2, 10),
    doneToken: '',
  };
  if (redirectUri) {
    try {
      const u = new URL(redirectUri);
      captcha.sessionToken = u.searchParams.get('session_token') || '';
      captcha.domain = u.searchParams.get('domain') || 'vk.com';
    } catch {
      // handled when the page fetch fails
    }
  }
  return captcha;
}

function captchaExtra(captcha) {
  if (!captcha) return { captcha_key: '', is_sound_captcha: '0' };
  // VK's captcha retry contract: a solved smart captcha is retried with
  // success_token alone. Sending captcha_sid with an empty captcha_key in
  // the same request makes VK treat the token as unsolved and issue a new
  // captcha on every attempt.
  if (captcha.doneToken) return { success_token: captcha.doneToken };
  const extra = { captcha_key: '', is_sound_captcha: '0' };
  if (captcha.sid) extra.captcha_sid = captcha.sid;
  if (captcha.ts) extra.captcha_ts = captcha.ts;
  if (captcha.attempt) extra.captcha_attempt = captcha.attempt;
  return extra;
}

function publicApiBase(url, ctx) {
  if (ctx && typeof ctx.baseUrl === 'string' && ctx.baseUrl) return ctx.baseUrl.replace(/\/+$/, '');
  // Worker/Node direct routes have no /api prefix; VPS passes baseUrl with /api.
  return url.origin;
}

function publicPrefix(ctx) {
  try {
    if (ctx && typeof ctx.baseUrl === 'string' && ctx.baseUrl) {
      const p = new URL(ctx.baseUrl).pathname.replace(/\/+$/, '');
      if (p) return p;
    }
  } catch {
    // fall through
  }
  return '';
}

function captchaPayload(flow, ctx, url, errorMsg) {
  const captcha = flow.captcha || {};
  const payload = {
    ok: false,
    needCaptcha: true,
    flowId: flow.id,
    captchaUrl: '',
    captchaMode: captcha.redirectUri ? 'smart' : 'image',
    captchaSid: captcha.sid || '',
    captchaImg: captcha.redirectUri ? '' : captcha.img || '',
    error: errorMsg || 'VK просит подтвердить, что вы не робот',
  };
  if (captcha.redirectUri) {
    let u = null;
    try {
      u = new URL(captcha.redirectUri);
    } catch {
      u = null;
    }
    const q = new URLSearchParams();
    q.set('flow', flow.id);
    // Stable per-captcha nonce: a new VK captcha reloads the iframe even when
    // VK reuses the same redirect_uri/session_token.
    if (captcha.nonce) q.set('n', captcha.nonce);
    if (u) {
      for (const k of ['domain', 'session_token', 'variant', 'blank', 'lang_id', 'origin', 'redirect']) {
        const v = u.searchParams.get(k);
        if (v) q.set(k, v);
      }
    }
    payload.captchaUrl = `${publicApiBase(url, ctx)}/vklogin/captcha/page?${q.toString()}`;
  }
  return payload;
}

function stagePayload(flow, result, ctx, url) {
  if (result.error) {
    return {
      ok: false,
      error: result.error,
      flowId: flow.id,
      code: result.code || 0,
      errorType: result.errorType || '',
    };
  }
  if (result.stage === 'captcha') return captchaPayload(flow, ctx, url, '');
  if (result.stage === 'need_code') {
    const methodKey = String(result.method || '').toLowerCase();
    const where = VK_OTP_LABEL[methodKey] || '';
    return {
      ok: false,
      needValidation: true,
      flowId: flow.id,
      validationSid: flow.sid,
      validationType: '2fa',
      validationMethod: result.method || '',
      codeLength: result.codeLength || 0,
      codeHint: result.codeHint || '',
      canSkipPassword: !!flow.canSkipPassword,
      error:
        methodKey === 'max_messenger'
          ? 'VK отправил запрос на подтверждение в MAX — подтверди вход в приложении, вход продолжится сам.'
          : 'VK отправил код подтверждения' +
            (where ? ' ' + where : result.method ? ` (${result.method})` : '') +
            '. Введи код из сообщения.',
    };
  }
  return { ok: false, needPassword: true, flowId: flow.id, canSkipPassword: !!flow.canSkipPassword };
}

function randomDeviceId() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '').slice(0, 21);
}

function randomUuid() {
  const letters = 'abcdefghijklmnopqrstuvwxyz';
  let out = '';
  const buf = new Uint8Array(6);
  crypto.getRandomValues(buf);
  for (const b of buf) out += letters[b % 26];
  return out;
}

function b64Json(obj) {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

// --- login steps -------------------------------------------------------------

async function startSession(flow) {
  const jar = jarLoad(flow.jar);
  jarSet(jar, 'remixmdevice', '1920/1080/2/!!-!!!!', 'vk.ru');

  let csrfRes;
  let csrfHtml = '';
  try {
    csrfRes = await vkFetch(jar, VK_SIGNIN_URL, { redirect: 'follow', headers: { accept: 'text/html,application/xhtml+xml' } });
    csrfHtml = await csrfRes.text();
  } catch (e) {
    return { error: 'VK не открыл страницу входа' };
  }
  const csrf = /"csrfHash"\s*:\s*"([0-9a-f]+)"/i.exec(csrfHtml)?.[1] || '';
  if (!csrf) return { error: `VK не отдал csrfHash (HTTP ${csrfRes.status})` };

  for (const [act, form] of [
    [
      'get_anonym_token',
      {
        client_secret: 'aR5NKGmm03GYrCiNKsaw',
        client_id: '7879029',
        scopes: 'audio_anonymous,video_anonymous,photos_anonymous,profile_anonymous',
        isApiOauthAnonymEnabled: 'false',
        version: VK_LOGIN_VERSION,
        app_id: '7879029',
      },
    ],
    ['get_accounts', { from: 'carousel', version: VK_LOGIN_VERSION, app_id: VK_ID_APP_ID }],
  ]) {
    try {
      const res = await vkFetch(jar, `${VK_SIGNIN_ACTION}?act=${act}`, {
        method: 'POST',
        headers: {
          origin: 'https://m.vk.ru',
          referer: 'https://m.vk.ru/login',
          accept: 'application/json',
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams(form).toString(),
      });
      await res.text();
    } catch {
      // optional warm-up call
    }
  }

  let sign = null;
  let signText = '';
  try {
    const signRes = await vkFetch(jar, `${VK_SIGNIN_ACTION}?act=sign_in_sat`, {
      method: 'POST',
      headers: {
        origin: 'https://m.vk.ru',
        referer: 'https://m.vk.ru/login',
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        login: flow.login,
        save_user: '1',
        hash: csrf,
        version: VK_LOGIN_VERSION,
        app_id: VK_ID_APP_ID,
      }).toString(),
    });
    signText = await signRes.text();
    try {
      sign = JSON.parse(signText);
    } catch {
      sign = null;
    }
  } catch {
    return { error: 'VK не ответил на sign_in_sat' };
  }
  const signToken = sign && sign.type === 'okay' && sign.data && typeof sign.data.token === 'string' ? sign.data.token : '';
  if (!signToken) {
    const info = clean((sign && (sign.error_info || sign.error_msg || sign.error)) || '', 200);
    return { error: 'VK не принял вход' + (info ? ': ' + info : ` (HTTP ${csrfRes.status})`) };
  }

  const uuid = randomUuid();
  const action = b64Json({
    name: 'no_password_flow',
    input_type: 'phone',
    token: signToken,
    params: { type: 'sign_in', csrf_hash: csrf },
  });
  const qs = new URLSearchParams({
    isRedesigned: '1',
    action,
    is_redesigned: '1',
    uuid,
    response_type: 'silent_token',
    v: '1.3.0',
    sdk_type: 'vkid',
    app_id: VK_ID_APP_ID,
    redirect_uri: 'https://m.vk.ru/login',
  });
  let cfg = null;
  let authStatus = 0;
  try {
    const authRes = await vkFetch(jar, `${VK_AUTH_URL}?${qs.toString()}`, {
      redirect: 'follow',
      headers: { accept: 'text/html,application/xhtml+xml', referer: 'https://m.vk.ru/login' },
    });
    authStatus = authRes.status;
    const authHtml = await authRes.text();
    const m = /window\.init\s*=\s*(\{[\s\S]*?\});/.exec(authHtml);
    if (m) {
      try {
        cfg = JSON.parse(m[1]);
      } catch {
        cfg = null;
      }
    }
  } catch {
    return { error: 'VK ID не открыл auth' };
  }
  if (!cfg || !cfg.auth || !cfg.data) return { error: `VK ID не отдал window.init (HTTP ${authStatus})` };

  flow.csrf = csrf;
  flow.uuid = String(cfg.data.uuid || uuid);
  flow.appId = String(cfg.auth.host_app_id || VK_ID_APP_ID);
  flow.accessToken = String(cfg.auth.access_token || '');
  flow.anonymousToken = String(cfg.auth.anonymous_token || '');
  flow.jar = jarSerialize(jar);
  if (!flow.accessToken || !flow.anonymousToken) return { error: 'VK ID не выдал токены входа' };
  return { ok: true };
}

async function warmup(flow) {
  const jar = jarLoad(flow.jar);
  await vkApiCall(jar, flow.appId, 'ecosystem.subscribeCommonQueue', {
    device_id: flow.deviceId,
    access_token: flow.anonymousToken,
  });
  await vkApiCall(jar, flow.appId, 'ecosystem.checkPhoneReuse', {
    login: flow.login,
    auth_token: flow.accessToken,
    super_app_token: '',
    is_edu_flow: '0',
    anonymous_token: flow.anonymousToken,
  });
  flow.jar = jarSerialize(jar);
}

function validateForm(flow, extra = {}) {
  return {
    login: flow.login,
    client_id: flow.appId,
    device_id: flow.deviceId,
    sid: flow.sid || '',
    super_app_token: '',
    service_group: '',
    supported_ways: VK_SUPPORTED_WAYS,
    auth_token: flow.accessToken,
    is_edu_flow: '0',
    anonymous_token: flow.anonymousToken,
    ...extra,
  };
}

async function allowedMethods(flow) {
  const jar = jarLoad(flow.jar);
  const out = await vkApiCall(jar, flow.appId, 'ecosystem.getVerificationMethods', {
    sid: flow.sid || '',
    device_id: flow.deviceId,
    anonymous_token: flow.anonymousToken,
    access_token: '',
  });
  flow.jar = jarSerialize(jar);
  const methods = out.data && out.data.response && out.data.response.methods;
  return Array.isArray(methods) ? methods.map((m) => String((m && m.name) || '')).filter(Boolean) : [];
}

async function sendOtp(flow, method, env, extra = {}) {
  const route = otpRoute(method);
  if (!route) {
    return {
      error: 'VK требует подтвердить вход способом, который не присылает код (' + clean(method, 40) + ')',
    };
  }
  const { key, apiName, kind } = route;
  const jar = jarLoad(flow.jar);
  let resp = {};
  if (apiName) {
    const form = {
      sid: flow.sid || '',
      device_id: flow.deviceId,
      anonymous_token: flow.anonymousToken,
      access_token: '',
      ...extra,
    };
    if (kind === 'messenger') form.messenger = VK_OTP_MESSENGERS[key];
    const out = await vkApiCall(jar, flow.appId, `ecosystem.${apiName}`, form);
    flow.jar = jarSerialize(jar);
    if (out.netError) return { error: out.netError };
    const err = apiError(out.data);
    if (err) {
      if (err.code === 14) {
        const captcha = captchaFromError(err.raw, 'otp');
        if (captcha) {
          flow.pendingOtpMethod = key;
          const applied = await applyCaptcha(flow, captcha, 'otp', env);
          if (applied.error) return applied;
          return { stage: 'captcha', action: 'otp' };
        }
      }
      const mapped =
        err.code === 6 || err.code === 9 || err.code === 104 || isPasswordBruteforce(err.raw);
      return {
        error: mapped
          ? errorText(out.data, 'VK не смог отправить код')
          : 'VK не смог отправить код: ' + (err.msg || 'код ' + err.code),
        code: err.code,
        errorType: errorType(out.data),
      };
    }
    resp = out.data && out.data.response && typeof out.data.response === 'object' ? out.data.response : {};
  }
  flow.otp = {
    method: key,
    sentAt: Date.now(),
    codeLength: Number(resp.code_length) || 0,
    info: clean(resp.info || '', 80),
    maxHash: clean(resp.max_messenger_hash || '', 200),
  };
  flow.pendingOtpMethod = '';
  flow.captcha = null;
  flow.stage = 'need_code';
  await flowSave(env, flow);
  return {
    stage: 'need_code',
    method: key,
    codeLength: flow.otp.codeLength || 0,
    codeHint: flow.otp.info || '',
  };
}

// sendOtp can itself come back with VK API error 14 (Captcha needed). After
// the smart captcha is solved, retry the same OTP method with the success token.
async function retryOtpCaptcha(flow, env) {
  if (!flow.captcha || !flow.captcha.doneToken) return { stage: 'captcha' };
  const method =
    flow.pendingOtpMethod || (flow.nextStep && flow.nextStep.verification_method) || '';
  if (!method) return { error: 'VK не сохранил способ отправки кода' };
  return await sendOtp(flow, method, env, captchaExtra(flow.captcha));
}

async function checkOtp(flow, code, env) {
  const method = (flow.otp && flow.otp.method) || '';
  if (!method) return { error: 'Код подтверждения не запрашивался' };
  if (!code) return { error: 'Введи код подтверждения VK' };
  const jar = jarLoad(flow.jar);
  const form = {
    sid: flow.sid || '',
    device_id: flow.deviceId,
    code,
    verification_method: method,
    anonymous_token: flow.anonymousToken,
    access_token: '',
    service_group: '',
  };
  if (flow.authHash) form.auth_hash = flow.authHash;
  const out = await vkApiCall(jar, flow.appId, 'ecosystem.checkOtp', form);
  flow.jar = jarSerialize(jar);
  if (out.netError) return { error: out.netError };
  const err = apiError(out.data);
  if (err) return { error: err.msg || 'VK не принял код подтверждения', code: err.code };
  const resp = out.data && out.data.response && typeof out.data.response === 'object' ? out.data.response : {};
  if (resp.sid) flow.sid = String(resp.sid);
  if (resp.can_skip_password !== undefined) flow.canSkipPassword = !!resp.can_skip_password;
  if (resp.auth_hash) flow.authHash = String(resp.auth_hash);
  // A confirmed OTP authenticates the account without a password, so a
  // password-bruteforce block from an earlier attempt must not stop connect.
  if (flow.canSkipPassword) flow.passwordBruteforce = false;
  flow.otp = null;
  flow.stage = 'need_password';
  await flowSave(env, flow);
  return { stage: 'need_password' };
}

// max_messenger: VK pushes the confirmation to MAX. Wait for status VERIFIED
// and feed the one-time code VK returns into the same checkOtp path.
async function pollMaxSession(flow, env) {
  if (!flow.otp || flow.otp.method !== 'max_messenger') return null;
  if (!flow.otp.maxHash) return { error: 'VK не выдал идентификатор подтверждения MAX', expired: true };
  const jar = jarLoad(flow.jar);
  const out = await vkApiCall(jar, flow.appId, 'ecosystem.getMaxSessionStatus', {
    max_messenger_hash: flow.otp.maxHash,
    anonymous_token: flow.anonymousToken,
    sid: flow.sid || '',
    device_id: flow.deviceId,
  });
  flow.jar = jarSerialize(jar);
  if (out.netError) {
    await flowSave(env, flow);
    return { waiting: true, error: out.netError };
  }
  const err = apiError(out.data);
  if (err) {
    await flowSave(env, flow);
    return { waiting: true, error: err.msg || 'VK не ответил на подтверждение в MAX' };
  }
  const resp = out.data && out.data.response && typeof out.data.response === 'object' ? out.data.response : {};
  const status = Number(resp.status);
  if (status === 0) {
    await flowSave(env, flow);
    return { waiting: true };
  }
  if (status === 1) {
    return await checkOtp(flow, String(resp.code || ''), env);
  }
  flow.otp = null;
  await flowSave(env, flow);
  return {
    expired: true,
    error: status === 2 ? 'Подтверждение в MAX истекло — начни вход заново.' : 'Вход через MAX отклонён.',
  };
}

async function afterValidate(flow, data, env) {
  const err = apiError(data);
  if (err) {
    const captcha = captchaFromError(err.raw, 'validate');
    if (captcha) {
      const applied = await applyCaptcha(flow, captcha, 'validate', env);
      if (applied.error) return applied;
      return { stage: 'captcha' };
    }
    return {
      error: errorText(data, 'VK не принял логин'),
      code: err.code,
      errorType: errorType(data),
    };
  }
  const resp = data && data.response && typeof data.response === 'object' ? data.response : null;
  if (!resp || !resp.sid) return { error: 'VK не вернул sid входа' };
  flow.sid = String(resp.sid);
  flow.nextStep = resp.next_step && typeof resp.next_step === 'object' ? resp.next_step : null;
  flow.canSkipPassword = !!resp.can_skip_password;
  const next = flow.nextStep;
  if (next && next.verification_method && next.verification_method !== 'password') {
    const allowed = await allowedMethods(flow);
    const hasAnother = !!next.has_another_verification_methods;
    const passwordAllowed = allowed.includes('password');
    if (!hasAnother || !passwordAllowed) return await sendOtp(flow, next.verification_method, env);
  }
  flow.captcha = null;
  flow.otp = null;
  flow.stage = 'need_password';
  await flowSave(env, flow);
  return { stage: 'need_password' };
}

async function connectAuthorize(flow, password, env, extra = {}) {
  const jar = jarLoad(flow.jar);
  // OTP / MAX confirmation already authenticated the account when VK sets
  // can_skip_password. Forwarding the typed password there only spends VK's
  // password-attempt quota, so drop it in that case.
  const effectivePassword = flow.canSkipPassword ? '' : password;
  let res = null;
  let text = '';
  try {
    res = await vkFetch(jar, `${VK_SIGNIN_ACTION}?act=connect_authorize`, {
      method: 'POST',
      headers: {
        origin: 'https://id.vk.ru',
        referer: 'https://id.vk.ru/',
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        username: flow.login,
        password: effectivePassword,
        auth_token: flow.accessToken,
        sid: flow.sid || '',
        uuid: flow.uuid,
        device_id: flow.deviceId,
        app_id: flow.appId,
        v: VK_ID_VERSION,
        service_group: '',
        save_user: '1',
        version: '1',
        ...extra,
      }).toString(),
    });
    text = await res.text();
  } catch (e) {
    flow.jar = jarSerialize(jar);
    return { netError: e && e.name === 'AbortError' ? 'VK не ответил вовремя' : 'VK недоступен по сети' };
  }
  flow.jar = jarSerialize(jar);
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  if (!data) {
    vkDiag('connect', { http: res.status, json: false, body: clean(text, 120) });
    return { netError: `VK вернул не JSON на вход (HTTP ${res.status})` };
  }
  if (data.type !== 'okay' && data.type !== 'captcha') {
    vkDiag('connect', {
      http: res.status,
      type: clean(data.type || '', 40),
      code: Number(data.code) || 0,
      errCode: clean(data.error_code || '', 60),
      info: clean(data.error_info || data.error_msg || data.error || '', 160),
      brute: isPasswordBruteforce(data),
    });
  }
  if (data.type === 'okay') {
    let cookies = jarCookies(jar);
    if (!hasLoginCookies(cookies)) {
      // Let VK finish the session: load the landing pages with the same jar
      // for up to 10 seconds before deciding the cookies are missing.
      cookies = await settleLoginCookies(jar, data);
      flow.jar = jarSerialize(jar);
    }
    const sidCookie = cookies.remixsid || cookies.remixsid6;
    if (!cookies.p || !sidCookie) {
      // Cookie names only, never values: enough to see what VK did set.
      const got = [...new Set([...jar.values()].map((c) => c.n))].slice(0, 16).join(', ');
      return {
        netError:
          'VK не выдал cookies входа p/remixsid' +
          (!cookies.p ? ' (нет p)' : '') +
          (!sidCookie ? ' (нет remixsid/remixsid6)' : '') +
          (got ? '; получено: ' + got : '; cookies не пришли'),
      };
    }
    return {
      ok: true,
      cookies: {
        p: cookies.p,
        remixsid: cookies.remixsid,
        remixsid6: cookies.remixsid6,
        remixnsid: cookies.remixnsid,
      },
    };
  }
  if (data.type === 'captcha') {
    const captcha = captchaFromConnect(data);
    if (captcha) {
      const applied = await applyCaptcha(flow, captcha, 'connect', env);
      if (applied.error) return applied;
      return { captcha: true };
    }
    return { error: 'VK требует капчу другого типа' };
  }
  if (data.error_code === 'incorrect_password' || data.error_code === 'invalid_password') {
    return { error: 'VK не принял логин или пароль', errorType: 'incorrect_password' };
  }
  if (isPasswordBruteforce(data)) {
    flow.passwordBruteforce = true;
    return {
      error:
        'VK временно заблокировал вход по паролю для этого аккаунта. Подожди несколько часов или войди другим способом (код из SMS / MAX).',
      errorType: 'password_bruteforce',
      code: Number(data.code) || 0,
    };
  }
  if (data.type === 'error' || data.error_code || data.error_info) {
    return {
      error: clean(data.error_info || data.error_msg || data.error || 'VK отклонил вход', 300),
      errorType: clean(data.error_code || '', 80),
      code: Number(data.code) || 0,
    };
  }
  return { error: `VK вернул неожиданный ответ входа (HTTP ${res.status})` };
}

async function finalizeLogin(flow, cookies, env) {
  if (!deps) return { error: 'VK вход не настроен на сервере' };
  const remixsid = cookies.remixsid || cookies.remixsid6 || '';
  const remixsid6 = cookies.remixsid6 || '';
  const tokenCookies = {
    p: cookies.p,
    remixsid: cookies.remixsid || '',
    remixsid6,
    remixnsid: cookies.remixnsid || '',
  };
  let token = '';
  try {
    token = await deps.getVkWebToken(tokenCookies, false);
  } catch (e) {
    return { error: (e && e.message) || 'VK не выдал web_token' };
  }
  let userId = '';
  let name = '';
  try {
    const out = await deps.callVkWebMethod(
      'users.get',
      token,
      { fields: 'photo_100' },
      (deps && deps.VK_WEB_VERSION) || '5.282'
    );
    let data = null;
    try {
      data = JSON.parse(out.text);
    } catch {
      data = null;
    }
    const user = data && Array.isArray(data.response) ? data.response[0] : null;
    if (user && user.id) {
      userId = String(user.id);
      name = [user.first_name, user.last_name].filter(Boolean).join(' ') || `id${user.id}`;
    }
  } catch {
    // profile enrichment is best-effort; cookies already verified by web_token
  }
  await flowDelete(env, flow.id);
  return {
    ok: true,
    cookies: {
      p: cookies.p,
      // Keep the canonical session name populated for clients that only know
      // remixsid; remixsid6 is forwarded too so the real VK cookie name wins.
      remixsid,
      remixsid6,
      remixnsid: cookies.remixnsid || '',
    },
    userId,
    name,
  };
}

// --- VK ID QR login ----------------------------------------------------------
//
// The QR itself is minted anonymously: id.vk.ru/auth -> window.init gives an
// anonymous_token, auth.getAuthCode returns {auth_id, auth_hash, auth_url}.
// The user scans auth_url with the VK app or opens it on the phone (qr.vk.ru
// deep-links into the VK app). auth.checkAuthCode then reports CREATED ->
// OPENED -> APPROVED; on APPROVED VK returns super_app_token, which is
// forwarded to login.vk.ru/?act=connect_code_auth in the same cookie jar to
// mint p + remixsid. No password, OTP or captcha ever enters this path.

function vkQrDeviceName() {
  const m = /\((.*?)\)/.exec(UA);
  return m && m[1] ? m[1] : 'Windows NT 10.0; Win64; x64';
}

// VK returns expires_in as an absolute unix timestamp for QR codes.
function vkQrExpiry(raw) {
  const n = Number(raw) || 0;
  const now = Date.now();
  if (!n) return now + 180000;
  if (n > 1e12) return n;
  if (n > 1e9) return n * 1000;
  return now + n * 1000;
}

async function qrStartFlow(flow, env) {
  const jar = jarLoad(flow.jar);
  jarSet(jar, 'remixmdevice', '1920/1080/2/!!-!!!!', 'vk.ru');
  const qs = new URLSearchParams({
    isRedesigned: '1',
    uuid: flow.uuid,
    response_type: 'silent_token',
    v: '1.3.0',
    sdk_type: 'vkid',
    app_id: VK_ID_APP_ID,
    redirect_uri: VK_QR_REDIRECT_URI,
  });
  const authPageUrl = `${VK_AUTH_URL}?${qs.toString()}`;
  let html = '';
  let status = 0;
  try {
    const res = await vkFetch(jar, authPageUrl, {
      redirect: 'follow',
      headers: { accept: 'text/html,application/xhtml+xml', referer: 'https://m.vk.ru/login' },
      noProxy: true,
    });
    status = res.status;
    html = await res.text();
  } catch {
    flow.jar = jarSerialize(jar);
    return { error: 'VK ID не открыл страницу QR-входа' };
  }
  const m = /window\.init\s*=\s*(\{[\s\S]*?\});/.exec(html);
  let cfg = null;
  if (m) {
    try {
      cfg = JSON.parse(m[1]);
    } catch {
      cfg = null;
    }
  }
  if (!cfg || !cfg.auth || !cfg.data) {
    flow.jar = jarSerialize(jar);
    return { error: `VK ID не отдал window.init для QR (HTTP ${status})` };
  }
  flow.appId = String(cfg.auth.host_app_id || VK_ID_APP_ID);
  flow.uuid = String(cfg.data.uuid || flow.uuid);
  flow.accessToken = String(cfg.auth.access_token || '');
  flow.anonymousToken = String(cfg.auth.anonymous_token || '');
  const settings = (cfg.data && cfg.data.settings) || {};
  const redirect = settings.redirect || {};
  const oauth = (cfg.data && cfg.data.oauth) || {};
  const appCfg = (cfg.data && cfg.data.app) || {};
  flow.qr = {
    loginHost: String((cfg.hosts && cfg.hosts.login) || 'login.vk.ru'),
    authPageUrl,
    redirectUri: String(redirect.uri || VK_QR_REDIRECT_URI),
    redirectState: String(redirect.state || ''),
    skipPayload: !!redirect.skip_payload,
    modeRedirectPost: !!settings.mode_redirect_post,
    oauthResponseType: String(oauth.response_type || ''),
    oauthForceHash: oauth.force_hash ? 1 : 0,
    vkidOauthHash: String((oauth.hashes && oauth.hashes.vkid_oauth_hash) || ''),
    migratedFlow: appCfg.authorize_using_oauth_process ? 1 : 0,
    oauth2Enabled: !!(cfg.data && cfg.data.oauth2 && cfg.data.oauth2.enabled),
  };
  if (!flow.anonymousToken) {
    flow.jar = jarSerialize(jar);
    return { error: 'VK ID не выдал anonymous_token для QR' };
  }
  const out = await vkApiCall(jar, flow.appId, 'auth.getAuthCode', {
    device_name: vkQrDeviceName(),
    auth_code_flow: '0',
    verification_hash: '',
    force_regenerate: '0',
    anonymous_token: flow.anonymousToken,
  }, VK_ID_VERSION, { noProxy: true });
  flow.jar = jarSerialize(jar);
  if (out.netError) return { error: out.netError };
  const err = apiError(out.data);
  if (err) return { error: errorText(out.data, 'VK не выдал QR-код'), code: err.code };
  const resp =
    out.data && out.data.response && typeof out.data.response === 'object' ? out.data.response : null;
  if (!resp || !resp.auth_hash || !resp.auth_url) return { error: 'VK не вернул данные QR-кода' };
  flow.authHash = String(resp.auth_hash);
  flow.authId = String(resp.auth_id || '');
  flow.authUrl = String(resp.auth_url);
  flow.qrExpiresAt = Math.min(vkQrExpiry(resp.expires_in), Date.now() + VK_FLOW_TTL_SECONDS * 1000);
  flow.stage = 'qr_waiting';
  await flowSave(env, flow);
  return { ok: true };
}

function qrSafeVkUrl(value) {
  if (typeof value !== 'string' || !/^https:\/\//i.test(value)) return '';
  try {
    const u = new URL(value);
    return vkFamilyDomain(u.hostname) ? u.toString() : '';
  } catch {
    return '';
  }
}

// Mirrors the VK ID page after connect_code_auth: either POSTs to next_step_url
// or POSTs to redirect_uri?payload=<encoded auth payload> (mode_redirect_post),
// then follows 3xx by hand so Set-Cookie on every hop lands in the jar.
async function qrNavigateSession(jar, firstUrl, firstMethod = 'POST') {
  let url = firstUrl;
  let method = firstMethod === 'GET' ? 'GET' : 'POST';
  for (let hop = 0; hop < 8 && url; hop++) {
    let res = null;
    try {
      res = await vkFetch(jar, url, {
        method,
        redirect: 'manual',
        timeout: 12000,
        noProxy: true,
        headers: {
          accept: 'text/html,application/xhtml+xml',
          referer: 'https://id.vk.ru/',
          origin: 'https://id.vk.ru',
          ...(method === 'POST' ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
        },
        body: method === 'POST' ? '' : undefined,
      });
    } catch (e) {
      return {
        error:
          e && e.name === 'AbortError'
            ? 'VK не ответил вовремя при завершении QR-входа'
            : 'VK недоступен по сети при завершении QR-входа',
      };
    }
    const loc = res.headers && typeof res.headers.get === 'function' ? res.headers.get('location') : '';
    const status = res.status;
    try {
      if (res.body && typeof res.body.cancel === 'function') await res.body.cancel();
    } catch {
      // body already consumed or absent
    }
    if (hasLoginCookies(jarCookies(jar))) return { ok: true, status };
    if (!loc || status < 300 || status >= 400) {
      return { ok: true, status };
    }
    const next = qrSafeVkUrl(new URL(loc, url).toString());
    if (!next) return { ok: true, status };
    url = next;
    // Mirrors a browser form submit: 307/308 keep the method, 303 and
    // POST+301/302 become GET; a GET stays GET.
    if (status === 303 || ((status === 301 || status === 302) && method === 'POST')) method = 'GET';
  }
  return { ok: true };
}

// Mirrors (0,eo.yG)(getMakeRedirectUrlStoreParams(makeRedirectUrlOptions(), auth)):
// redirect_uri with its query stripped, plus state when non-empty. VK ID here
// runs with skip_payload=true, so no payload param is appended.
function qrFallbackLoginUrl(data, qr) {
  const cfg = qr || {};
  const raw = String(cfg.redirectUri || VK_QR_REDIRECT_URI);
  let url = raw.replace(/\?[\s\S]*/, '');
  if (!cfg.skipPayload) {
    const auth = data && data.auth_info && typeof data.auth_info === 'object' ? data.auth_info : {};
    const payload = { ...auth, ext_id: String((data && data.ext_id) || auth.ext_id || '') };
    // S() encodes once and Ij() encodes again, exactly as VK ID does.
    const encoded = encodeURIComponent(JSON.stringify(payload));
    url += (url.includes('?') ? '&' : '?') + 'payload=' + encodeURIComponent(encoded);
  }
  if (cfg.redirectState) {
    url += (url.includes('?') ? '&' : '?') + 'state=' + encodeURIComponent(cfg.redirectState);
  }
  return url;
}

async function qrCompleteLogin(flow, approved, env) {
  if (approved && approved.need_password) {
    return {
      state: 'need_password',
      error: 'VK просит ввести пароль для этого аккаунта — открой «Другой способ входа» и войди по паролю.',
    };
  }
  const superToken = String((approved && (approved.super_app_token || approved.token)) || '');
  if (!superToken) return { error: 'VK подтвердил QR, но не выдал токен входа' };
  const qr = flow.qr || {};
  const loginHost = /^[a-z0-9.-]+$/i.test(String(qr.loginHost || ''))
    ? String(qr.loginHost)
    : 'login.vk.ru';
  const connectForm = {
    token: superToken,
    uuid: flow.uuid,
    app_id: flow.appId,
    oauth_version: qr.oauth2Enabled ? '2' : '',
    oauth_force_hash: String(qr.oauthForceHash ? 1 : 0),
    is_registration: '0',
    oauth_response_type: qr.oauthResponseType || '',
    is_oauth_migrated_flow: String(qr.migratedFlow ? 1 : 0),
    oauth_state: qr.redirectState || '',
    to: Buffer.from(String(qr.redirectUri || VK_QR_REDIRECT_URI)).toString('base64'),
    version: '1',
  };
  if (qr.vkidOauthHash) connectForm.vkid_oauth_hash = qr.vkidOauthHash;
  const jar = jarLoad(flow.jar);
  let res = null;
  let text = '';
  try {
    res = await vkFetch(jar, `https://${loginHost}/?act=connect_code_auth`, {
      method: 'POST',
      noProxy: true,
      headers: {
        origin: 'https://id.vk.ru',
        referer: qr.authPageUrl || 'https://id.vk.ru/',
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams(connectForm).toString(),
    });
    text = await res.text();
  } catch (e) {
    flow.jar = jarSerialize(jar);
    return {
      error: e && e.name === 'AbortError' ? 'VK не ответил вовремя на QR-вход' : 'VK недоступен по сети',
    };
  }
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  if (data && (data.type === 'error' || (data.error_code && data.response_type !== 'AUTH_TOKEN'))) {
    flow.jar = jarSerialize(jar);
    vkDiag('qr_connect', {
      http: res.status,
      type: clean(data.type || '', 40),
      code: Number(data.code) || 0,
      errCode: clean(data.error_code || '', 60),
      info: clean(data.error_info || data.error_msg || data.error || '', 160),
    });
    return {
      error: clean(data.error_info || data.error_msg || data.error || 'VK отклонил QR-вход', 300),
      errorType: clean(data.error_code || '', 80),
      code: Number(data.code) || 0,
    };
  }
  if (!data) vkDiag('qr_connect', { http: res.status, json: false, body: clean(text, 120) });
  let cookies = jarCookies(jar);
  if (!hasLoginCookies(cookies)) {
    // connect_code_auth hands back VK ID AUTH_TOKEN + next_step_url. The page
    // then submits a hidden empty form (mode_redirect_post) to next_step_url,
    // or to redirect_uri, in the same cookie jar; that POST mints p/remixsid.
    const nextStep = data ? qrSafeVkUrl(data.next_step_url || '') : '';
    const target = nextStep || qrFallbackLoginUrl(data || {}, qr);
    const nav = await qrNavigateSession(jar, target, qr.modeRedirectPost ? 'POST' : 'GET');
    cookies = jarCookies(jar);
    flow.jar = jarSerialize(jar);
    if (nav && nav.error && !hasLoginCookies(cookies)) return { error: nav.error };
  }
  if (!hasLoginCookies(cookies)) {
    cookies = await settleLoginCookies(jar, data || {}, {
      maxMs: 4000,
      fetchPage: (targetJar, targetUrl, fetchOpts = {}) =>
        vkFetch(targetJar, targetUrl, { ...fetchOpts, noProxy: true }),
    });
    flow.jar = jarSerialize(jar);
  }
  if (!hasLoginCookies(cookies)) {
    const got = [...new Set([...jar.values()].map((c) => c.n))].slice(0, 16).join(', ');
    return {
      error:
        'VK не выдал cookies входа p/remixsid после QR' +
        (!cookies.p ? ' (нет p)' : '') +
        (!(cookies.remixsid || cookies.remixsid6) ? ' (нет remixsid/remixsid6)' : '') +
        (got ? '; получено: ' + got : '; cookies не пришли'),
    };
  }
  return await finalizeLogin(flow, cookies, env);
}

// --- public handlers ---------------------------------------------------------

export async function handleVkQrStart(request, url, env) {
  if (request.method !== 'POST') return json({ ok: false, error: 'POST required' }, 405, noStore());
  const raw = await readLimitedBody(request, 2048);
  if (raw === null) return json({ ok: false, error: 'слишком длинный запрос' }, 413, noStore());
  const flow = {
    id: flowId(),
    v: 2,
    kind: 'qr',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    stage: 'qr_start',
    appId: VK_ID_APP_ID,
    uuid: randomUuid(),
    anonymousToken: '',
    accessToken: '',
    authHash: '',
    authId: '',
    authUrl: '',
    qrExpiresAt: 0,
    jar: [],
  };
  try {
    const started = await qrStartFlow(flow, env);
    if (started.error) {
      await flowDelete(env, flow.id);
      return json({ ok: false, error: started.error, code: started.code || 0 }, 200, noStore());
    }
    return json(
      {
        ok: true,
        flowId: flow.id,
        qrUrl: flow.authUrl,
        authId: flow.authId,
        expiresAt: flow.qrExpiresAt,
        expiresInMs: Math.max(0, flow.qrExpiresAt - Date.now()),
      },
      200,
      noStore()
    );
  } catch (e) {
    await flowDelete(env, flow.id);
    return json({ ok: false, error: 'VK QR: ' + ((e && e.message) || 'ошибка сети') }, 502, noStore());
  }
}

export async function handleVkQrPoll(request, url, env) {
  if (request.method !== 'GET' && request.method !== 'POST') {
    return json({ ok: false, error: 'GET or POST required' }, 405, noStore());
  }
  let id = String(url.searchParams.get('flow') || '');
  if (request.method === 'POST') {
    const raw = await readLimitedBody(request, 4096);
    if (raw) {
      try {
        const body = JSON.parse(raw);
        if (body && body.flowId) id = String(body.flowId);
      } catch {
        // query parameter still applies
      }
    }
  }
  id = id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
  if (!id) return json({ ok: false, state: 'expired', error: 'нет flowId QR-входа' }, 400, noStore());
  const flow = await flowGet(env, id);
  if (!flow || flow.kind !== 'qr' || !flow.authHash) {
    return json({ ok: false, state: 'expired', error: 'QR-код истёк — обнови' }, 200, noStore());
  }
  if (flow.qrExpiresAt && Date.now() > Number(flow.qrExpiresAt) + 5000) {
    await flowDelete(env, flow.id);
    return json({ ok: false, state: 'expired', error: 'QR-код истёк — обнови' }, 200, noStore());
  }
  if (qrCompleting.has(flow.id)) {
    return json(
      { ok: true, state: 'completing', status: VK_QR_APPROVED, expiresAt: flow.qrExpiresAt },
      200,
      noStore()
    );
  }
  const jar = jarLoad(flow.jar);
  const out = await vkApiCall(jar, flow.appId, 'auth.checkAuthCode', {
    auth_hash: flow.authHash,
    web_auth: '1',
    anonymous_token: flow.anonymousToken,
  }, VK_ID_VERSION, { noProxy: true });
  flow.jar = jarSerialize(jar);
  if (out.netError) {
    return json(
      {
        ok: true,
        state: 'waiting',
        status: VK_QR_CREATED,
        expiresAt: flow.qrExpiresAt,
        error: out.netError,
      },
      200,
      noStore()
    );
  }
  const err = apiError(out.data);
  if (err) {
    if (err.code === 6 || err.code === 9) {
      return json(
        { ok: true, state: 'waiting', status: VK_QR_CREATED, expiresAt: flow.qrExpiresAt },
        200,
        noStore()
      );
    }
    await flowDelete(env, flow.id);
    return json(
      {
        ok: false,
        state: 'error',
        error: errorText(out.data, 'VK не принял проверку QR'),
        code: err.code,
      },
      200,
      noStore()
    );
  }
  const resp =
    out.data && out.data.response && typeof out.data.response === 'object' ? out.data.response : {};
  const status = Number(resp.status);
  if (status === VK_QR_OPENED) {
    flow.stage = 'qr_scanned';
    await flowSave(env, flow);
    return json(
      { ok: true, state: 'scanned', status, expiresAt: flow.qrExpiresAt, qrUrl: flow.authUrl },
      200,
      noStore()
    );
  }
  if (status === VK_QR_APPROVED) {
    qrCompleting.add(flow.id);
    try {
      const done = await qrCompleteLogin(flow, resp, env);
      if (done && done.ok) {
        await flowDelete(env, flow.id);
        return json(done, 200, noStore());
      }
      if (done && done.state === 'need_password') {
        return json({ ok: false, state: 'need_password', error: done.error }, 200, noStore());
      }
      await flowDelete(env, flow.id);
      return json(
        {
          ok: false,
          state: (done && done.state) || 'error',
          error: (done && done.error) || 'VK не завершил QR-вход',
          errorType: (done && done.errorType) || '',
          code: (done && done.code) || 0,
        },
        200,
        noStore()
      );
    } finally {
      qrCompleting.delete(flow.id);
    }
  }
  if (status === VK_QR_DECLINED) {
    await flowDelete(env, flow.id);
    return json(
      { ok: false, state: 'declined', error: 'Вход по QR отклонён в приложении VK' },
      200,
      noStore()
    );
  }
  if (status === VK_QR_EXPIRED) {
    await flowDelete(env, flow.id);
    return json({ ok: false, state: 'expired', error: 'QR-код истёк — обнови' }, 200, noStore());
  }
  if (status === VK_QR_NEED_OTP) {
    if (flow.stage === 'qr_otp_ok') {
      // The code was already accepted; VK can still report NEED_OTP for a
      // moment while it flips the auth_hash into APPROVED. Keep polling.
      return json(
        { ok: true, state: 'scanned', status, expiresAt: flow.qrExpiresAt, qrUrl: flow.authUrl },
        200,
        noStore()
      );
    }
    flow.stage = 'qr_need_otp';
    await flowSave(env, flow);
    return json(
      {
        ok: false,
        state: 'need_otp',
        needOtp: true,
        flowId: flow.id,
        error: 'VK просит подтвердить вход — введи код подтверждения из приложения VK или SMS',
      },
      200,
      noStore()
    );
  }
  if (status === VK_QR_CREATED) await flowSave(env, flow);
  return json(
    {
      ok: true,
      state: 'waiting',
      status: Number.isFinite(status) ? status : VK_QR_CREATED,
      expiresAt: flow.qrExpiresAt,
      qrUrl: flow.authUrl,
    },
    200,
    noStore()
  );
}

// VK asks for a confirmation code after the QR scan for some accounts
// (status NEED_OTP). auth.validateAuthCode checks it against the same auth_hash;
// status 0 = accepted, 1 = wrong code, 2 = session expired.
export async function handleVkQrValidate(request, url, env) {
  if (request.method !== 'POST') return json({ ok: false, error: 'POST required' }, 405, noStore());
  const raw = await readLimitedBody(request, 4096);
  if (raw === null) return json({ ok: false, error: 'слишком длинный запрос' }, 413, noStore());
  let body = null;
  try {
    body = JSON.parse(raw || '{}');
  } catch {
    return json({ ok: false, error: 'неверный JSON' }, 400, noStore());
  }
  const id = String((body && body.flowId) || '')
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 80);
  if (!id) return json({ ok: false, state: 'expired', error: 'QR-код истёк — обнови' }, 200, noStore());
  const code = String((body && body.code) || '')
    .replace(/\s+/g, '')
    .slice(0, 20);
  if (!code) {
    return json({ ok: false, state: 'otp_incorrect', error: 'Введи код подтверждения' }, 200, noStore());
  }
  const flow = await flowGet(env, id);
  if (!flow || flow.kind !== 'qr' || !flow.authHash || !flow.anonymousToken) {
    return json({ ok: false, state: 'expired', error: 'QR-код истёк — обнови' }, 200, noStore());
  }
  if (flow.qrExpiresAt && Date.now() > Number(flow.qrExpiresAt) + 5000) {
    await flowDelete(env, flow.id);
    return json({ ok: false, state: 'expired', error: 'QR-код истёк — обнови' }, 200, noStore());
  }
  const jar = jarLoad(flow.jar);
  const out = await vkApiCall(
    jar,
    flow.appId,
    'auth.validateAuthCode',
    {
      auth_hash: flow.authHash,
      validation_code: code,
      anonymous_token: flow.anonymousToken,
    },
    VK_ID_VERSION,
    { noProxy: true }
  );
  flow.jar = jarSerialize(jar);
  if (out.netError) {
    return json({ ok: false, state: 'network', error: out.netError }, 200, noStore());
  }
  const err = apiError(out.data);
  if (err) {
    return json(
      {
        ok: false,
        state: 'error',
        error: errorText(out.data, 'VK не принял код подтверждения'),
        code: err.code,
      },
      200,
      noStore()
    );
  }
  const resp =
    out.data && out.data.response && typeof out.data.response === 'object' ? out.data.response : {};
  const status = Number(resp.status);
  if (status === 0) {
    flow.stage = 'qr_otp_ok';
    await flowSave(env, flow);
    return json({ ok: true, state: 'otp_accepted', flowId: flow.id }, 200, noStore());
  }
  if (status === 1) {
    return json(
      { ok: false, state: 'otp_incorrect', flowId: flow.id, error: 'Неверный код — попробуй ещё раз' },
      200,
      noStore()
    );
  }
  if (status === 2) {
    await flowDelete(env, flow.id);
    return json({ ok: false, state: 'expired', error: 'QR-код истёк — обнови' }, 200, noStore());
  }
  await flowSave(env, flow);
  return json(
    { ok: false, state: 'error', error: 'VK не принял код подтверждения' },
    200,
    noStore()
  );
}

export async function handleVkWebStart(request, url, env, ctx) {
  if (request.method !== 'POST') return json({ ok: false, error: 'POST required' }, 405, noStore());
  const raw = await readLimitedBody(request, 8192);
  if (raw === null) return json({ ok: false, error: 'слишком длинный запрос' }, 413, noStore());
  let body = null;
  try {
    body = JSON.parse(raw || '{}');
  } catch {
    return json({ ok: false, error: 'неверный JSON' }, 400, noStore());
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return json({ ok: false, error: 'неверный JSON' }, 400, noStore());
  }
  const login = clean(body.login, 256);
  if (!login) return json({ ok: false, error: 'Введи логин VK (телефон или email)' }, 400, noStore());

  const flow = {
    id: flowId(),
    v: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    login,
    deviceId: randomDeviceId(),
    appId: VK_ID_APP_ID,
    uuid: '',
    csrf: '',
    accessToken: '',
    anonymousToken: '',
    sid: '',
    stage: 'starting',
    jar: [],
    captcha: null,
    otp: null,
  };
  try {
    const started = await startSession(flow);
    if (started.error) {
      await flowDelete(env, flow.id);
      return json({ ok: false, error: started.error }, 200, noStore());
    }
    await warmup(flow);
    const jar = jarLoad(flow.jar);
    const out = await vkApiCall(jar, flow.appId, 'auth.validateAccount', validateForm(flow));
    flow.jar = jarSerialize(jar);
    if (out.netError) {
      await flowDelete(env, flow.id);
      return json({ ok: false, error: out.netError }, 502, noStore());
    }
    const err = apiError(out.data);
    if (err) {
      const captcha = captchaFromError(err.raw, 'validate');
      if (captcha) {
        const applied = await applyCaptcha(flow, captcha, 'validate', env);
        if (applied.error) {
          return json(
            { ok: false, error: applied.error, flowId: flow.id, errorType: applied.errorType },
            200,
            noStore()
          );
        }
        return json(captchaPayload(flow, ctx, url, ''), 200, noStore());
      }
      await flowDelete(env, flow.id);
      return json(
        {
          ok: false,
          error: errorText(out.data, 'VK не принял логин'),
          code: err.code,
          errorType: errorType(out.data),
        },
        200,
        noStore()
      );
    }
    const result = await afterValidate(flow, out.data, env);
    return json(stagePayload(flow, result, ctx, url), result.error ? 200 : 200, noStore());
  } catch (e) {
    await flowDelete(env, flow.id);
    return json({ ok: false, error: 'VK вход: ' + ((e && e.message) || 'ошибка сети') }, 502, noStore());
  }
}

export async function handleVkWebStatus(request, url, env, ctx) {
  if (request.method !== 'GET' && request.method !== 'POST') {
    return json({ ok: false, error: 'GET or POST required' }, 405, noStore());
  }
  let id = String(url.searchParams.get('flow') || '');
  if (request.method === 'POST') {
    const raw = await readLimitedBody(request, 4096);
    if (raw) {
      try {
        const body = JSON.parse(raw);
        if (body && body.flowId) id = String(body.flowId);
      } catch {
        // query parameter still applies
      }
    }
  }
  id = id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
  if (!id) return json({ ok: false, error: 'нет flowId' }, 400, noStore());
  const flow = await flowGet(env, id);
  if (!flow) {
    return json({ ok: false, state: 'expired', error: 'Сессия входа истекла — начни заново', flowId: id }, 200, noStore());
  }
  try {
    if (flow.stage === 'captcha_validate') {
      const pending = () => {
        const payload = captchaPayload(flow, ctx, url, '');
        return json({ ...payload, state: 'captcha_pending' }, 200, noStore());
      };
      if (!flow.captcha || !flow.captcha.doneToken) return pending();
      const jar = jarLoad(flow.jar);
      const out = await vkApiCall(
        jar,
        flow.appId,
        'auth.validateAccount',
        validateForm(flow, captchaExtra(flow.captcha))
      );
      flow.jar = jarSerialize(jar);
      if (out.netError) return json({ ok: false, state: 'captcha_pending', flowId: flow.id, error: out.netError }, 200, noStore());
      const err = apiError(out.data);
      if (err) {
        const nextCaptcha = captchaFromError(err.raw, 'validate');
        if (nextCaptcha) {
          const applied = await applyCaptcha(flow, nextCaptcha, 'validate', env);
          if (applied.error) {
            return json(
              { ok: false, state: 'error', flowId: flow.id, error: applied.error, errorType: applied.errorType },
              200,
              noStore()
            );
          }
          return pending();
        }
        await flowDelete(env, flow.id);
        return json(
          {
            ok: false,
            state: 'error',
            flowId: flow.id,
            error: errorText(out.data, 'VK не принял логин'),
            code: err.code,
            errorType: errorType(out.data),
          },
          200,
          noStore()
        );
      }
      const result = await afterValidate(flow, out.data, env);
      if (result.error) {
        await flowDelete(env, flow.id);
        return json(
          { ok: false, state: 'error', flowId: flow.id, error: result.error, code: result.code || 0, errorType: result.errorType || '' },
          200,
          noStore()
        );
      }
      if (result.stage === 'need_code') {
        return json({ ...stagePayload(flow, result, ctx, url), state: 'need_code' }, 200, noStore());
      }
      if (result.stage === 'captcha') {
        return json(
          { ...captchaPayload(flow, ctx, url, 'VK просит пройти проверку ещё раз'), state: 'captcha_pending' },
          200,
          noStore()
        );
      }
      return json(
        {
          ok: false,
          state: 'need_password',
          needPassword: true,
          flowId: flow.id,
          canSkipPassword: !!flow.canSkipPassword,
        },
        200,
        noStore()
      );
    }
    if (flow.stage === 'captcha_otp') {
      const pending = () => {
        const payload = captchaPayload(flow, ctx, url, '');
        return json({ ...payload, state: 'captcha_pending' }, 200, noStore());
      };
      if (!flow.captcha || !flow.captcha.doneToken) return pending();
      const result = await retryOtpCaptcha(flow, env);
      if (result.error) {
        if (result.errorType !== 'captcha_loop') await flowDelete(env, flow.id);
        return json(
          {
            ok: false,
            state: 'error',
            flowId: flow.id,
            error: result.error,
            code: result.code || 0,
            errorType: result.errorType || '',
          },
          200,
          noStore()
        );
      }
      if (result.stage === 'captcha') return pending();
      if (result.stage === 'need_code') {
        return json({ ...stagePayload(flow, result, ctx, url), state: 'need_code' }, 200, noStore());
      }
      return json({ ok: false, state: flow.stage || 'pending', flowId: flow.id }, 200, noStore());
    }
    if (flow.stage === 'captcha_connect') {
      if (flow.captcha && flow.captcha.doneToken) {
        return json(
          {
            ok: false,
            state: 'need_password',
            needPassword: true,
            flowId: flow.id,
            canSkipPassword: !!flow.canSkipPassword,
          },
          200,
          noStore()
        );
      }
      const payload = captchaPayload(flow, ctx, url, '');
      return json({ ...payload, state: 'captcha_pending' }, 200, noStore());
    }
    if (flow.stage === 'need_code') {
      if (flow.otp && flow.otp.method === 'max_messenger') {
        const polled = await pollMaxSession(flow, env);
        if (polled && polled.expired) {
          await flowDelete(env, flow.id);
          return json(
            { ok: false, state: 'error', flowId: flow.id, error: polled.error || 'Подтверждение в MAX не прошло' },
            200,
            noStore()
          );
        }
        if (polled && polled.error) {
          return json(
            {
              ok: false,
              state: 'need_code',
              needValidation: true,
              flowId: flow.id,
              validationSid: flow.sid,
              validationType: '2fa',
              validationMethod: 'max_messenger',
              canSkipPassword: !!flow.canSkipPassword,
              error: polled.error,
            },
            200,
            noStore()
          );
        }
        if (polled && polled.stage === 'need_password') {
          return json(
            { ok: false, state: 'need_password', needPassword: true, flowId: flow.id, canSkipPassword: !!flow.canSkipPassword },
            200,
            noStore()
          );
        }
        return json(
          {
            ok: false,
            state: 'need_code',
            needValidation: true,
            flowId: flow.id,
            validationSid: flow.sid,
            validationType: '2fa',
            validationMethod: 'max_messenger',
            canSkipPassword: !!flow.canSkipPassword,
            error: 'Жду подтверждение входа в MAX…',
          },
          200,
          noStore()
        );
      }
      return json(
        {
          ok: false,
          state: 'need_code',
          needValidation: true,
          flowId: flow.id,
          validationSid: flow.sid,
          validationType: '2fa',
          validationMethod: (flow.otp && flow.otp.method) || '',
          codeLength: (flow.otp && flow.otp.codeLength) || 0,
          codeHint: (flow.otp && flow.otp.info) || '',
          canSkipPassword: !!flow.canSkipPassword,
          error: 'VK ждёт код подтверждения',
        },
        200,
        noStore()
      );
    }
    if (flow.stage === 'need_password') {
      return json(
        {
          ok: false,
          state: 'need_password',
          needPassword: true,
          flowId: flow.id,
          canSkipPassword: !!flow.canSkipPassword,
        },
        200,
        noStore()
      );
    }
    return json({ ok: false, state: flow.stage || 'pending', flowId: flow.id }, 200, noStore());
  } catch (e) {
    return json({ ok: false, state: 'error', flowId: flow.id, error: 'VK вход: ' + ((e && e.message) || 'ошибка сети') }, 502, noStore());
  }
}

export async function handleVkWebComplete(request, url, env, ctx) {
  if (request.method !== 'POST') return json({ ok: false, error: 'POST required' }, 405, noStore());
  const raw = await readLimitedBody(request, 16384);
  if (raw === null) return json({ ok: false, error: 'слишком длинный запрос' }, 413, noStore());
  let body = null;
  try {
    body = JSON.parse(raw || '{}');
  } catch {
    return json({ ok: false, error: 'неверный JSON' }, 400, noStore());
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return json({ ok: false, error: 'неверный JSON' }, 400, noStore());
  }
  const id = String(body.flowId || '')
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 80);
  const password = String(body.password ?? '');
  const code = String(body.code ?? '')
    .replace(/\s+/g, '')
    .slice(0, 32);
  const captchaKey = clean(body.captchaKey, 128);
  if (password.length > 512 || code.length > 32 || captchaKey.length > 128) {
    return json({ ok: false, error: 'слишком длинные данные входа' }, 400, noStore());
  }
  if (!id) return json({ ok: false, error: 'нет flowId' }, 400, noStore());
  const flow = await flowGet(env, id);
  if (!flow) {
    return json({ ok: false, state: 'expired', error: 'Сессия входа истекла — начни заново' }, 200, noStore());
  }
  try {
    if (flow.stage === 'need_code') {
      if (!code) {
        return json(
          {
            ok: false,
            needValidation: true,
            flowId: flow.id,
            validationSid: flow.sid,
            validationType: '2fa',
            validationMethod: (flow.otp && flow.otp.method) || '',
            canSkipPassword: !!flow.canSkipPassword,
            error: 'Введи код подтверждения VK',
          },
          200,
          noStore()
        );
      }
      const otp = await checkOtp(flow, code, env);
      if (otp.error) {
        await flowSave(env, flow);
        return json(
          {
            ok: false,
            needValidation: true,
            flowId: flow.id,
            validationSid: flow.sid,
            validationType: '2fa',
            validationMethod: (flow.otp && flow.otp.method) || '',
            canSkipPassword: !!flow.canSkipPassword,
            error: otp.error,
            code: otp.code || 0,
          },
          200,
          noStore()
        );
      }
    }

    if (flow.stage === 'captcha_otp') {
      if (!flow.captcha || !flow.captcha.doneToken) {
        return json(
          { ...captchaPayload(flow, ctx, url, 'Сначала пройди проверку VK'), state: 'captcha_pending' },
          200,
          noStore()
        );
      }
      const otp = await retryOtpCaptcha(flow, env);
      if (otp.error) {
        if (otp.errorType !== 'captcha_loop') await flowDelete(env, flow.id);
        return json(
          {
            ok: false,
            error: otp.error,
            code: otp.code || 0,
            errorType: otp.errorType || '',
            flowId: flow.id,
          },
          200,
          noStore()
        );
      }
      if (otp.stage === 'captcha') {
        return json(captchaPayload(flow, ctx, url, 'VK просит пройти проверку ещё раз'), 200, noStore());
      }
      if (otp.stage === 'need_code') {
        return json(stagePayload(flow, otp, ctx, url), 200, noStore());
      }
    }

    if (flow.stage === 'captcha_validate') {
      if (!flow.captcha || !flow.captcha.doneToken) {
        return json(
          { ...captchaPayload(flow, ctx, url, 'Сначала пройди проверку VK'), state: 'captcha_pending' },
          200,
          noStore()
        );
      }
      const jar = jarLoad(flow.jar);
      const out = await vkApiCall(
        jar,
        flow.appId,
        'auth.validateAccount',
        validateForm(flow, captchaExtra(flow.captcha))
      );
      flow.jar = jarSerialize(jar);
      if (out.netError) return json({ ok: false, error: out.netError, flowId: flow.id }, 502, noStore());
      const err = apiError(out.data);
      if (err) {
        const nextCaptcha = captchaFromError(err.raw, 'validate');
        if (nextCaptcha) {
          const applied = await applyCaptcha(flow, nextCaptcha, 'validate', env);
          if (applied.error) {
            return json(
              { ok: false, error: applied.error, flowId: flow.id, errorType: applied.errorType },
              200,
              noStore()
            );
          }
          return json(captchaPayload(flow, ctx, url, 'VK просит пройти проверку ещё раз'), 200, noStore());
        }
        await flowDelete(env, flow.id);
        return json(
          {
            ok: false,
            error: errorText(out.data, 'VK не принял логин'),
            code: err.code,
            errorType: errorType(out.data),
          },
          200,
          noStore()
        );
      }
      const after = await afterValidate(flow, out.data, env);
      if (after.error) {
        await flowDelete(env, flow.id);
        return json(
          {
            ok: false,
            error: after.error,
            code: after.code || 0,
            errorType: after.errorType || '',
            flowId: flow.id,
          },
          200,
          noStore()
        );
      }
      if (after.stage === 'need_code') {
        return json(stagePayload(flow, after, ctx, url), 200, noStore());
      }
      if (after.stage === 'captcha') {
        return json(captchaPayload(flow, ctx, url, ''), 200, noStore());
      }
    }

    if (flow.stage === 'captcha_connect') {
      if (!flow.captcha || !flow.captcha.doneToken) {
        return json(
          { ...captchaPayload(flow, ctx, url, 'Сначала пройди проверку VK'), state: 'captcha_pending' },
          200,
          noStore()
        );
      }
    }
    if (flow.stage === 'need_code') {
      return json(
        {
          ok: false,
          needValidation: true,
          flowId: flow.id,
          validationSid: flow.sid,
          validationType: '2fa',
          validationMethod: (flow.otp && flow.otp.method) || '',
          canSkipPassword: !!flow.canSkipPassword,
          error: 'Введи код подтверждения VK',
        },
        200,
        noStore()
      );
    }
    if (flow.stage !== 'need_password' && flow.stage !== 'captcha_connect') {
      return json({ ok: false, state: flow.stage, error: 'Вход ещё не готов к паролю', flowId: flow.id }, 200, noStore());
    }
    if (flow.passwordBruteforce && !flow.canSkipPassword) {
      return json(
        {
          ok: false,
          error:
            'VK временно заблокировал вход по паролю для этого аккаунта. Подожди несколько часов или войди другим способом (код из SMS / MAX).',
          errorType: 'password_bruteforce',
          flowId: flow.id,
          canSkipPassword: !!flow.canSkipPassword,
          needPassword: false,
        },
        200,
        noStore()
      );
    }
    if (!password && !flow.canSkipPassword) {
      return json(
        { ok: false, needPassword: true, flowId: flow.id, canSkipPassword: false, error: 'Введи пароль VK' },
        200,
        noStore()
      );
    }

    const extra =
      flow.stage === 'captcha_connect' && flow.captcha
        ? flow.captcha.doneToken
          ? { success_token: flow.captcha.doneToken }
          : {
              ...(flow.captcha.sid ? { captcha_sid: flow.captcha.sid } : {}),
              captcha_key: captchaKey || '',
              is_sound_captcha: '0',
            }
        : {};
    const res = await connectAuthorize(flow, password, env, extra);
    if (res.captcha) return json(captchaPayload(flow, ctx, url, 'VK просит подтвердить, что вы не робот'), 200, noStore());
    if (res.error || res.netError) {
      if (res.errorType !== 'captcha_loop') await flowSave(env, flow);
      return json(
        {
          ok: false,
          error: res.error || res.netError,
          errorType: res.errorType || '',
          code: res.code || 0,
          flowId: flow.id,
          canSkipPassword: !!flow.canSkipPassword,
          needPassword: res.errorType === 'incorrect_password' && !flow.canSkipPassword,
        },
        res.netError ? 502 : 200,
        noStore()
      );
    }
    const done = await finalizeLogin(flow, res.cookies, env);
    if (done.error) return json({ ok: false, error: done.error, flowId: flow.id }, 200, noStore());
    return json(done, 200, noStore());
  } catch (e) {
    return json({ ok: false, error: 'VK вход: ' + ((e && e.message) || 'ошибка сети') }, 502, noStore());
  }
}

// --- passwordless OTP path ---------------------------------------------------
// VK can temporarily block password attempts for an account/IP while still
// allowing login with a confirmation code (SMS / MAX / email). This endpoint
// asks VK to send the code for an existing flow and moves it to need_code;
// handleVkWebComplete then verifies the code with checkOtp.

const VK_OTP_PREFERENCE = [
  'sms',
  'max_code',
  'max_messenger',
  'official_messenger',
  'email',
  'push',
  'callreset',
  'codegen',
  'reserve_code',
  'telegram',
  'viber',
  'whatsapp',
];

async function pickOtpMethod(flow, requested) {
  const want = clean(requested, 30).toLowerCase();
  const allowed = await allowedMethods(flow);
  const allowedSet = new Set(allowed.map((m) => String(m).toLowerCase()));
  if (want) {
    if (!otpRoute(want)) return { error: 'VK не умеет присылать код этим способом' };
    if (allowedSet.size && !allowedSet.has(want)) {
      return { error: 'VK не предлагает этот способ подтверждения — доступны: ' + allowed.join(', ') };
    }
    return { method: want };
  }
  const next =
    flow.nextStep && typeof flow.nextStep === 'object'
      ? String(flow.nextStep.verification_method || '').toLowerCase()
      : '';
  if (allowedSet.has('sms')) return { method: 'sms' };
  if (next && next !== 'password' && otpRoute(next)) return { method: next };
  for (const m of VK_OTP_PREFERENCE) {
    if (allowedSet.has(m)) return { method: m };
  }
  return { error: 'VK не предложил вход по коду' };
}

export async function handleVkWebOtp(request, url, env, ctx) {
  if (request.method !== 'POST') return json({ ok: false, error: 'POST required' }, 405, noStore());
  const raw = await readLimitedBody(request, 8192);
  if (raw === null) return json({ ok: false, error: 'слишком длинный запрос' }, 413, noStore());
  let body = null;
  try {
    body = JSON.parse(raw || '{}');
  } catch {
    return json({ ok: false, error: 'неверный JSON' }, 400, noStore());
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return json({ ok: false, error: 'неверный JSON' }, 400, noStore());
  }
  const id = String(body.flowId || '')
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 80);
  if (!id) return json({ ok: false, error: 'нет flowId' }, 400, noStore());
  const flow = await flowGet(env, id);
  if (!flow) {
    return json({ ok: false, state: 'expired', error: 'Сессия входа истекла — начни заново', flowId: id }, 200, noStore());
  }
  try {
    if (flow.canSkipPassword) {
      return json(
        { ok: false, state: 'need_password', needPassword: true, flowId: flow.id, canSkipPassword: true },
        200,
        noStore()
      );
    }
    if (flow.stage !== 'need_password' && flow.stage !== 'captcha_connect') {
      return json(
        {
          ok: false,
          state: flow.stage || 'pending',
          flowId: flow.id,
          error: 'Вход ещё не готов к подтверждению кодом',
        },
        200,
        noStore()
      );
    }
    const picked = await pickOtpMethod(flow, body.method);
    if (picked.error) {
      await flowSave(env, flow);
      return json({ ok: false, state: 'error', flowId: flow.id, error: picked.error }, 200, noStore());
    }
    const result = await sendOtp(flow, picked.method, env);
    vkDiag('otp', {
      flow: flow.id.slice(0, 6),
      method: picked.method,
      stage: result.stage || '',
      error: clean(result.error || '', 120),
      code: result.code || 0,
      errorType: result.errorType || '',
    });
    if (result.error) {
      return json(
        {
          ok: false,
          state: 'error',
          flowId: flow.id,
          error: result.error,
          code: result.code || 0,
          errorType: result.errorType || '',
        },
        200,
        noStore()
      );
    }
    if (result.stage === 'captcha') {
      return json(
        { ...captchaPayload(flow, ctx, url, 'VK просит подтвердить, что вы не робот'), state: 'captcha_pending' },
        200,
        noStore()
      );
    }
    if (result.stage === 'need_code') {
      return json({ ...stagePayload(flow, result, ctx, url), state: 'need_code' }, 200, noStore());
    }
    return json({ ok: false, state: flow.stage || 'pending', flowId: flow.id }, 200, noStore());
  } catch (e) {
    return json(
      { ok: false, state: 'error', flowId: flow.id, error: 'VK вход: ' + ((e && e.message) || 'ошибка сети') },
      502,
      noStore()
    );
  }
}

// --- smart captcha reverse proxy --------------------------------------------

function rewriteCaptchaHtml(html, prefix) {
  const proxyBase = `${prefix}/vklogin/captcha`;
  let out = String(html || '');
  out = out.replace(/<script[^>]*src=["']https:\/\/ad\.mail\.ru\/static\/sync-loader\.js["'][^>]*>\s*<\/script>/gi, '');
  out = out.replace(/https:\/\/id\.vk\.ru\/static\//g, `${proxyBase}/static/`);
  out = out.replace(/https:\/\/st\.vk\.com\//g, `${proxyBase}/st/`);
  return out;
}

function rewriteCaptchaJs(text, prefix) {
  const proxyBase = `${prefix}/vklogin/captcha`;
  let out = String(text || '');
  for (const [from, to] of [
    ['"https://".concat(r,"/method/")', `"${proxyBase}/method/"`],
    ['"https://".concat(e,"/method/")', `"${proxyBase}/method/"`],
  ]) {
    if (out.includes(from)) out = out.split(from).join(to);
  }
  out = out.replace(/https:\/\/id\.vk\.ru\/static\//g, `${proxyBase}/static/`);
  out = out.replace(/https:\/\/st\.vk\.com\//g, `${proxyBase}/st/`);
  return out;
}

function rewriteCaptchaCss(text, prefix) {
  const proxyBase = `${prefix}/vklogin/captcha`;
  return String(text || '')
    .replace(/https:\/\/id\.vk\.ru\/static\//g, `${proxyBase}/static/`)
    .replace(/https:\/\/st\.vk\.com\//g, `${proxyBase}/st/`);
}

function cookieFlowId(request) {
  const raw = request.headers.get('cookie') || '';
  const m = /(?:^|;\s*)vkmu_vkwf=([a-zA-Z0-9_-]{8,80})/.exec(raw);
  return m ? m[1] : '';
}

async function captchaPage(request, url, env, ctx) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return fail('GET required', 405);
  const id = (url.searchParams.get('flow') || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
  const flow = await flowGet(env, id);
  if (!flow || !flow.captcha || !flow.captcha.redirectUri) return fail('Сессия капчи не найдена', 404);
  const jar = jarLoad(flow.jar);
  let upstream = null;
  let html = '';
  try {
    upstream = await vkFetch(jar, flow.captcha.redirectUri, {
      redirect: 'follow',
      headers: { accept: 'text/html,application/xhtml+xml', referer: 'https://id.vk.ru/' },
    });
    html = await upstream.text();
  } catch (e) {
    return fail('VK captcha недоступна: ' + (e && e.message ? e.message : e), 502);
  }
  flow.jar = jarSerialize(jar);
  await flowSave(env, flow);
  if (!html) return fail('VK captcha HTTP ' + upstream.status, 502);
  const prefix = publicPrefix(ctx);
  const headers = {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'same-origin',
    'set-cookie': `vkmu_vkwf=${flow.id}; Path=${prefix}/vklogin/captcha; Max-Age=${VK_FLOW_TTL_SECONDS}; HttpOnly; SameSite=Lax${url.protocol === 'https:' ? '; Secure' : ''}`,
  };
  return new Response(request.method === 'HEAD' ? null : rewriteCaptchaHtml(html, prefix), { status: 200, headers });
}

async function captchaAsset(request, url, ctx, upstreamUrl) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return fail('GET required', 405);
  const prefix = publicPrefix(ctx);
  const cacheKey = `${prefix}|${upstreamUrl}`;
  let cached = staticCache.get(cacheKey);
  if (!cached) {
    let res = null;
    let buf = null;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 20000);
      try {
        res = await vkHttpFetch(upstreamUrl, {
          headers: { 'user-agent': UA, accept: '*/*' },
          redirect: 'follow',
          signal: controller.signal,
        });
        buf = new Uint8Array(await res.arrayBuffer());
      } finally {
        clearTimeout(timer);
      }
    } catch (e) {
      return fail('VK static: ' + (e && e.message ? e.message : e), 502);
    }
    if (buf.length > 8 * 1024 * 1024) return fail('VK static: слишком большой файл', 502);
    const ct =
      res.headers.get('content-type') ||
      (/\.js(\?|$)/i.test(upstreamUrl)
        ? 'application/javascript; charset=utf-8'
        : /\.css(\?|$)/i.test(upstreamUrl)
          ? 'text/css; charset=utf-8'
          : 'application/octet-stream');
    let body = buf;
    const textual = /javascript|text\/css/i.test(ct) || /\.(js|css)(\?|$)/i.test(upstreamUrl);
    if (textual && res.ok) {
      const text = new TextDecoder().decode(buf);
      const patched =
        /\.js(\?|$)/i.test(upstreamUrl) || /javascript/i.test(ct)
          ? rewriteCaptchaJs(text, prefix)
          : rewriteCaptchaCss(text, prefix);
      body = new TextEncoder().encode(patched);
    }
    cached = { status: res.status, body, contentType: ct, ok: res.ok };
    if (staticCache.size > 24) staticCache.delete(staticCache.keys().next().value);
    staticCache.set(cacheKey, cached);
  }
  return new Response(request.method === 'HEAD' ? null : cached.body, {
    status: cached.ok ? 200 : cached.status,
    headers: {
      'content-type': cached.contentType,
      'cache-control': cached.ok ? 'public, max-age=3600' : 'no-store',
    },
  });
}

async function captchaMethod(request, url, env, ctx, methodRaw) {
  if (request.method !== 'POST' && request.method !== 'GET') return fail('POST required', 405);
  const method = String(methodRaw || '')
    .replace(/[^a-zA-Z0-9._]/g, '')
    .slice(0, 100);
  if (!method || !method.startsWith('captchaNotRobot.')) return fail('неизвестный метод капчи', 404);
  const id = cookieFlowId(request);
  const flow = id ? await flowGet(env, id) : null;
  if (!flow || !flow.captcha) return fail('Сессия капчи не найдена', 404);
  const bodyText = request.method === 'POST' ? await readLimitedBody(request, 262144) : '';
  if (bodyText === null) return fail('слишком большой запрос капчи', 413);
  const search = url.search.startsWith('?') ? url.search : '';
  const target = `${VK_API_ORIGIN}${method}${search}`;
  const jar = jarLoad(flow.jar);
  let res = null;
  let text = '';
  try {
    const headers = {
      'user-agent': UA,
      'accept-language': 'ru-RU,ru;q=0.9,en;q=0.8',
      origin: 'https://id.vk.ru',
      referer: flow.captcha.redirectUri || 'https://id.vk.ru/',
      accept: 'application/json',
      'content-type': request.headers.get('content-type') || 'application/x-www-form-urlencoded',
    };
    const cookie = jarHeader(jar, target);
    if (cookie) headers.cookie = cookie;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      res = await vkHttpFetch(target, {
        method: request.method,
        headers,
        body: request.method === 'POST' ? bodyText : undefined,
        signal: controller.signal,
      });
      jarAbsorb(jar, target, res);
      text = await res.text();
    } finally {
      clearTimeout(timer);
    }
  } catch (e) {
    return fail('VK captcha API: ' + (e && e.message ? e.message : e), 502);
  }
  flow.jar = jarSerialize(jar);
  vkDiag('captcha', {
    method: method.slice('captchaNotRobot.'.length),
    http: res.status,
    reqLen: bodyText.length,
    reqKeys: vkDiagKeys(bodyText),
    reply: vkDiagJson(text),
  });
  if (method === 'captchaNotRobot.check') {
    try {
      const data = JSON.parse(text);
      const resp = data && data.response && typeof data.response === 'object' ? data.response : null;
      const token = resp && typeof resp.success_token === 'string' ? resp.success_token : '';
      if (token && flow.captcha && flow.captcha.doneToken !== token) flow.captcha.doneToken = token;
    } catch {
      // forward non-JSON replies unchanged
    }
  }
  await flowSave(env, flow);
  return new Response(text, {
    status: res.status,
    headers: {
      'content-type': res.headers.get('content-type') || 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

export async function handleVkCaptcha(request, url, env, ctx) {
  const sub = url.pathname.slice('/vklogin/captcha/'.length);
  if (sub === 'page') return await captchaPage(request, url, env, ctx);
  if (sub.startsWith('static/')) {
    return await captchaAsset(request, url, ctx, `${VK_CAPTCHA_STATIC}${sub.slice(7)}${url.search || ''}`);
  }
  if (sub.startsWith('st/')) {
    return await captchaAsset(request, url, ctx, `${VK_CAPTCHA_ST}${sub.slice(3)}${url.search || ''}`);
  }
  if (sub.startsWith('method/')) return await captchaMethod(request, url, env, ctx, sub.slice(7));
  return fail('not found', 404);
}

export const __test__ = {
  rewriteCaptchaHtml,
  rewriteCaptchaJs,
  jarAbsorb,
  jarHeader,
  jarCookies,
  hasLoginCookies,
  settleLoginCookies,
  otpRoute,
  VK_OTP_LABEL,
};
