import assert from 'node:assert/strict';

const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => { mem.set(k, String(v)); },
  removeItem: (k) => { mem.delete(k); },
};

const { logEvent, getLogLines, clearLogs, buildDiagnostics, scrubSecrets } = await import('../js/log.js');

// scrubSecrets masks token/cookie values
assert.equal(scrubSecrets('x?access_token=abc123&p=secret&remixsid=zzz'), 'x?access_token=[redacted]&p=[redacted]&remixsid=[redacted]');
assert.equal(scrubSecrets('authorization: Bearer xyz'), 'authorization: [redacted]');
assert.equal(scrubSecrets('plain text stays'), 'plain text stays');

// logEvent persists and buildDiagnostics includes meta + lines
clearLogs();
logEvent('resolve', 'start', { id: 'online:youtube:abc', preferred: 'auto' });
logEvent('probe', 'fail', { error: new Error('timeout') });
const lines = getLogLines();
assert.equal(lines.length, 2);
assert.match(lines[0], /\[resolve\] start/);
assert.match(lines[0], /id="online:youtube:abc"/);
assert.match(lines[1], /\[probe\] fail/);
assert.match(lines[1], /timeout/);
const diag = buildDiagnostics({ app: 'v0.1.3', cookie: 'p=secret' });
assert.match(diag, /app: v0\.1\.3/);
assert.match(diag, /cookie: p=\[redacted\]/);
assert.match(diag, /--- logs \(2\) ---/);

// ring cap and persistence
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

// corrupt storage recovers to empty
mem.set('vkmu_pwa_logs_v1', '{broken');
assert.equal(getLogLines().length, 0);

console.log('log.test.mjs: PASS');
