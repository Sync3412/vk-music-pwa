import assert from 'node:assert/strict';

const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => { mem.set(k, String(v)); },
  removeItem: (k) => { mem.delete(k); },
};

const {
  logEvent,
  getLogLines,
  clearLogs,
  buildDiagnostics,
  scrubSecrets,
  setLogAdmin,
  isLogAdmin,
  isErrorLogText,
  pruneNonErrorLogs,
} = await import('../js/log.js');

// scrubSecrets masks token/cookie values
assert.equal(scrubSecrets('x?access_token=abc123&p=secret&remixsid=zzz'), 'x?access_token=[redacted]&p=[redacted]&remixsid=[redacted]');
assert.equal(scrubSecrets('remixsid6=zzz6&vkRemixsid6=qqq'), 'remixsid6=[redacted]&vkRemixsid6=[redacted]');
assert.equal(scrubSecrets('authorization: Bearer xyz'), 'authorization: [redacted]');
assert.equal(scrubSecrets('plain text stays'), 'plain text stays');

// Default is a non-admin account: verbose trace lines are dropped, errors kept.
assert.equal(isLogAdmin(), false);
assert.equal(isErrorLogText('resolve start'), false);
assert.equal(isErrorLogText('ошибка сети'), true);
clearLogs();
assert.equal(logEvent('resolve', 'start', { id: 'online:youtube:abc', preferred: 'auto' }), false);
assert.equal(logEvent('probe', 'fail', { error: new Error('timeout') }), true);
assert.equal(logEvent('net', 'ошибка загрузки', { code: 503 }), true);
let lines = getLogLines();
assert.equal(lines.length, 2);
assert.match(lines[0], /\[probe\] fail/);
assert.match(lines[0], /timeout/);
assert.match(lines[1], /\[net\] ошибка загрузки/);
const errorDiag = buildDiagnostics({ app: 'v0.9.5', cookie: 'p=secret' });
assert.match(errorDiag, /--- ошибки \(2\) ---/);
assert.ok(!errorDiag.includes('v0.9.5'), 'non-admin diagnostics omit device/meta block');
assert.ok(!errorDiag.includes('p=secret'));
assert.ok(!errorDiag.includes('[resolve]'));

// Admin account gets full diagnostics lines and metadata (secrets still scrubbed).
setLogAdmin(true);
assert.equal(isLogAdmin(), true);
clearLogs();
logEvent('resolve', 'start', { id: 'online:youtube:abc', preferred: 'auto' });
logEvent('probe', 'fail', { error: new Error('timeout') });
lines = getLogLines();
assert.equal(lines.length, 2);
assert.match(lines[0], /\[resolve\] start/);
assert.match(lines[0], /id="online:youtube:abc"/);
assert.match(lines[1], /\[probe\] fail/);
assert.match(lines[1], /timeout/);
const diag = buildDiagnostics({ app: 'v0.9.5', cookie: 'p=secret' });
assert.match(diag, /app: v0\.9\.5/);
assert.match(diag, /cookie: p=\[redacted\]/);
assert.match(diag, /--- logs \(2\) ---/);

// Switching back to a non-admin hides non-error lines stored in the ring.
setLogAdmin(false);
lines = getLogLines();
assert.equal(lines.length, 1);
assert.match(lines[0], /\[probe\] fail/);
assert.match(buildDiagnostics({ app: 'v0.9.5' }), /--- ошибки \(1\) ---/);
pruneNonErrorLogs();
const storedErrors = JSON.parse(mem.get('vkmu_pwa_logs_v1'));
assert.equal(storedErrors.length, 1);
assert.match(storedErrors[0], /\[probe\] fail/);

// Ring cap and persistence (admin mode keeps every event).
setLogAdmin(true);
clearLogs();
for (let i = 0; i < 450; i++) logEvent('x', 'n' + i);
assert.equal(getLogLines().length, 400);
assert.match(getLogLines()[0], /n50\b/);
const saved = JSON.parse(mem.get('vkmu_pwa_logs_v1'));
assert.equal(saved.length, 400);

// clear wipes storage
clearLogs();
assert.equal(getLogLines().length, 0);
assert.equal(mem.has('vkmu_pwa_logs_v1'), false);
assert.match(buildDiagnostics(), /\(пусто\)/);

// corrupt storage recovers to empty when a fresh module instance loads it
mem.set('vkmu_pwa_logs_v1', '{broken');
const fresh = await import('../js/log.js?corrupt=1');
assert.equal(fresh.getLogLines().length, 0);

console.log('log.test.mjs: PASS');
