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

// Non-admin accounts keep nothing: no verbose lines, no error lines, no storage.
assert.equal(isLogAdmin(), false);
assert.equal(isErrorLogText('resolve start'), false);
assert.equal(isErrorLogText('ошибка сети'), true);
clearLogs();
assert.equal(logEvent('resolve', 'start', { id: 'online:youtube:abc', preferred: 'auto' }), false);
assert.equal(logEvent('probe', 'fail', { error: new Error('timeout') }), false);
assert.equal(logEvent('net', 'ошибка загрузки', { code: 503 }), false);
assert.equal(getLogLines().length, 0);
assert.equal(mem.has('vkmu_pwa_logs_v1'), false, 'non-admin must not persist logs');
assert.equal(buildDiagnostics({ app: 'v0.9.5', cookie: 'p=secret' }), '');

// Lines left in storage by older builds are swept for non-admin sessions.
mem.set('vkmu_pwa_logs_v1', JSON.stringify(['2026-01-01 [probe] fail error=timeout']));
setLogAdmin(false);
assert.equal(mem.has('vkmu_pwa_logs_v1'), false, 'legacy log storage is wiped on non-admin startup');
assert.equal(getLogLines().length, 0);
assert.equal(buildDiagnostics({ app: 'v0.9.5' }), '');

// Admin account gets the full diagnostic stream and metadata (secrets scrubbed).
setLogAdmin(true);
assert.equal(isLogAdmin(), true);
clearLogs();
assert.equal(logEvent('resolve', 'start', { id: 'online:youtube:abc', preferred: 'auto' }), true);
assert.equal(logEvent('probe', 'fail', { error: new Error('timeout') }), true);
let lines = getLogLines();
assert.equal(lines.length, 2);
assert.match(lines[0], /\[resolve\] start/);
assert.match(lines[0], /id="online:youtube:abc"/);
assert.match(lines[1], /\[probe\] fail/);
assert.match(lines[1], /timeout/);
const diag = buildDiagnostics({ app: 'v0.9.5', cookie: 'p=secret' });
assert.match(diag, /app: v0\.9\.5/);
assert.match(diag, /cookie: p=\[redacted\]/);
assert.match(diag, /--- logs \(2\) ---/);
assert.ok(mem.has('vkmu_pwa_logs_v1'), 'admin lines persist');

// A fresh module instance loads the admin lines back when the admin logs in.
const reloaded = await import('../js/log.js?reload=1');
reloaded.setLogAdmin(true);
assert.equal(reloaded.getLogLines().length, 2);
assert.match(reloaded.getLogLines()[0], /\[resolve\] start/);

// Switching back to non-admin wipes both the ring and storage.
setLogAdmin(false);
assert.equal(getLogLines().length, 0);
assert.equal(buildDiagnostics({ app: 'v0.9.5' }), '');
assert.equal(mem.has('vkmu_pwa_logs_v1'), false);
pruneNonErrorLogs();
assert.equal(mem.has('vkmu_pwa_logs_v1'), false);

// Reloaded admin module still owned the old ring: clearing it as non-admin wipes storage too.
reloaded.setLogAdmin(false);
assert.equal(reloaded.getLogLines().length, 0);
assert.equal(mem.has('vkmu_pwa_logs_v1'), false);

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
fresh.setLogAdmin(true);
assert.equal(fresh.getLogLines().length, 0);

console.log('log.test.mjs: PASS');
