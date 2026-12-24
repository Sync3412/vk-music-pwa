// Persistent in-app diagnostic log for playback/proxy troubleshooting.
// Tokens, cookies and query-string secrets are never written; the formatter
// scrubs key=value secrets on top as a second line of defence.
const KEY = 'vkmu_pwa_logs_v1';
const MAX_LINES = 400;
const MAX_LINE_LEN = 700;

function storage() {
  try {
    if (typeof localStorage === 'undefined') return null;
    return localStorage;
  } catch {
    return null;
  }
}

function loadLines() {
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

let lines = loadLines();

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
      /(\b(?:access_token|refresh_token|token|remixsid|remixnsid|vkP|vkRemixsid|vkToken|vk_token|x-ym-token)\s*[=:]\s*["']?)(?!\[redacted\])([^&\s;,"']+)/gi,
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
  let line = `${localStamp(new Date())} [${scope}] ${message}`;
  if (data !== undefined) {
    const extra = formatData(data);
    if (extra) line += ` ${extra}`;
  }
  line = scrubSecrets(line.replace(/\s+/g, ' ').trim()).slice(0, MAX_LINE_LEN);
  lines.push(line);
  if (lines.length > MAX_LINES) lines.splice(0, lines.length - MAX_LINES);
  persist();
}

export function getLogLines() {
  return lines.slice();
}

export function clearLogs() {
  lines = [];
  const st = storage();
  if (st) {
    try {
      st.removeItem(KEY);
    } catch {
      // ignore
    }
  }
}

export function buildDiagnostics(meta = {}) {
  const head = [];
  for (const [k, v] of Object.entries(meta)) {
    if (v === undefined || v === null || v === '') continue;
    head.push(`${k}: ${scrubSecrets(v)}`);
  }
  const body = lines.length ? lines : ['(пусто)'];
  return [...head, `--- logs (${lines.length}) ---`, ...body].join('\n');
}
