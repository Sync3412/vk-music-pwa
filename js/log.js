// Persistent in-app diagnostic log for playback/proxy troubleshooting.
// Tokens, cookies and query-string secrets are never written; the formatter
// scrubs key=value secrets on top as a second line of defence.
//
// Visibility: only accounts flagged admin by the account Worker get the
// diagnostic stream. Every other account keeps nothing: logEvent is a no-op,
// nothing is persisted, stored lines from older builds are wiped on login.
const KEY = 'vkmu_pwa_logs_v1';
const MAX_LINES = 400;
const MAX_LINE_LEN = 700;

let logAdmin = false;
let lines = [];

function loadStoredLines() {
  const st = storage();
  if (!st) return [];
  try {
    const raw = st.getItem(KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter((x) => typeof x === 'string').slice(-MAX_LINES) : [];
  } catch {
    return [];
  }
}

function dropStorage() {
  const st = storage();
  if (!st) return;
  try {
    st.removeItem(KEY);
  } catch {
    // ignore
  }
}

export function setLogAdmin(flag) {
  const next = !!flag;
  if (next === logAdmin) {
    // Non-admin startup still sweeps lines left behind by older builds.
    if (!logAdmin) {
      lines = [];
      dropStorage();
    }
    return;
  }
  logAdmin = next;
  if (logAdmin) {
    lines = loadStoredLines();
  } else {
    lines = [];
    dropStorage();
  }
}

export function isLogAdmin() {
  return logAdmin;
}

const ERROR_TEXT_RE =
  /(?:\b(?:fail(?:ed|ure)?|error|exception|timeout|timed\s*out|denied|expired|abort(?:ed)?|unavailable|refused)\b|ошибк|не\s+удалось|недоступ|не\s+отвечает|провал|таймаут|истекл)/i;

export function isErrorLogText(text) {
  return ERROR_TEXT_RE.test(String(text ?? ''));
}

function hasErrorValue(value, depth = 0) {
  if (depth > 3 || value === undefined || value === null || value === '') return false;
  if (value instanceof Error) return true;
  if (typeof value === 'string') return isErrorLogText(value);
  if (Array.isArray(value)) return value.slice(0, 12).some((v) => hasErrorValue(v, depth + 1));
  if (typeof value === 'object') {
    for (const key of ['error', 'err', 'errors', 'reason', 'message']) {
      if (key in value && hasErrorValue(value[key], depth + 1)) return true;
    }
  }
  return false;
}

export function isErrorLogEvent(message, data) {
  if (data instanceof Error) return true;
  if (hasErrorValue(data)) return true;
  return isErrorLogText(message);
}

function storage() {
  try {
    if (typeof localStorage === 'undefined') return null;
    return localStorage;
  } catch {
    return null;
  }
}

function persist() {
  const st = storage();
  if (!st) return;
  try {
    st.setItem(KEY, JSON.stringify(lines));
  } catch {
    // Quota or private-mode storage failure: keep the in-memory ring.
  }
}

function localStamp(d) {
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

export function scrubSecrets(text) {
  return String(text ?? '')
    .replace(/\bauthorization\s*[=:]\s*["']?(?:(?:bearer|basic)\s+)?(?!\[redacted\])[^\s"',;]+/gi, 'authorization: [redacted]')
    .replace(
      /(\b(?:access_token|refresh_token|token|remixsid6|remixsid|remixnsid|vkP|vkRemixsid6|vkRemixsid|vkToken|vk_token|x-ym-token)\s*[=:]\s*["']?)(?!\[redacted\])([^&\s;,"']+)/gi,
      '$1[redacted]'
    )
    .replace(/(^|[?&;\s])(p=)(?!\[redacted\])([^&\s;"']+)/g, '$1$2[redacted]');
}

function fmt(v) {
  if (v instanceof Error) {
    const extra = [];
    if (v.code !== undefined) extra.push(`code=${v.code}`);
    if (v.status !== undefined) extra.push(`status=${v.status}`);
    return JSON.stringify(`${v.name || 'Error'}: ${v.message}${extra.length ? ` (${extra.join(', ')})` : ''}`);
  }
  if (typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number' || typeof v === 'boolean' || v === null) return String(v);
  if (Array.isArray(v)) {
    const head = v.slice(0, 15).map(fmt).join(', ');
    return `[${head}${v.length > 15 ? ', …' : ''}]`;
  }
  if (typeof v === 'object') {
    const parts = [];
    for (const [k, val] of Object.entries(v).slice(0, 15)) {
      if (val === undefined) continue;
      parts.push(`${k}:${fmt(val)}`);
    }
    return `{${parts.join(', ')}}`;
  }
  return String(v);
}

function formatData(data) {
  if (data === undefined || data === null) return '';
  if (data instanceof Error) return `error=${fmt(data)}`;
  if (typeof data !== 'object') return String(data);
  if (Array.isArray(data)) return `data=${fmt(data)}`;
  const parts = [];
  for (const [k, v] of Object.entries(data).slice(0, 24)) {
    if (v === undefined) continue;
    parts.push(`${k}=${fmt(v)}`);
  }
  return parts.join(' ');
}

export function logEvent(scope, message, data) {
  if (!logAdmin) return false;
  let line = `${localStamp(new Date())} [${scope}] ${message}`;
  if (data !== undefined) {
    const extra = formatData(data);
    if (extra) line += ` ${extra}`;
  }
  line = scrubSecrets(line.replace(/\s+/g, ' ').trim()).slice(0, MAX_LINE_LEN);
  lines.push(line);
  if (lines.length > MAX_LINES) lines.splice(0, lines.length - MAX_LINES);
  persist();
  return true;
}

export function getLogLines() {
  return logAdmin ? lines.slice() : [];
}

export function clearLogs() {
  lines = [];
  dropStorage();
}

/** Drop verbose lines from storage when the admin session ends. */
export function pruneNonErrorLogs() {
  if (!logAdmin) {
    lines = [];
    dropStorage();
    return;
  }
  const next = lines.filter((line) => isErrorLogText(line));
  if (next.length === lines.length) return;
  lines = next;
  persist();
}

export function buildDiagnostics(meta = {}) {
  if (!logAdmin) return '';
  const head = [];
  for (const [k, v] of Object.entries(meta)) {
    if (v === undefined || v === null || v === '') continue;
    head.push(`${k}: ${scrubSecrets(v)}`);
  }
  const body = lines.length ? lines : ['(пусто)'];
  return [...head, `--- logs (${lines.length}) ---`, ...body].join('\n');
}
