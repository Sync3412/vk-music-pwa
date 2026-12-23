import assert from 'node:assert/strict';
import { vkAuthUrl, parseVkTokenInput, VK_CLIENT_ID, VK_REDIRECT_URI } from '../js/vk.js';

// Auth URL uses Kate Mobile: implicit tokens of the web client 6287487 are rejected by VK
{
  const u = new URL(vkAuthUrl());
  assert.equal(u.origin + u.pathname, 'https://oauth.vk.com/authorize');
  assert.equal(u.searchParams.get('client_id'), '2685278');
  assert.equal(VK_CLIENT_ID, '2685278');
  assert.equal(u.searchParams.get('redirect_uri'), VK_REDIRECT_URI);
  assert.equal(u.searchParams.get('response_type'), 'token');
  assert.equal(u.searchParams.get('scope'), 'audio,offline');
  assert.equal(u.searchParams.get('v'), '5.131');
  assert.equal(u.searchParams.get('revoke'), '1');
}

// Full blank.html URL pasted from the address bar
{
  const parsed = parseVkTokenInput(
    'https://oauth.vk.com/blank.html#access_token=vk1.a.abcdef1234567890&expires_in=86400&user_id=123456'
  );
  assert.equal(parsed.token, 'vk1.a.abcdef1234567890');
  assert.equal(parsed.expiresIn, 86400);
  assert.equal(parsed.userId, '123456');
}

// Query-string variant and URL-encoded token
{
  const parsed = parseVkTokenInput('https://oauth.vk.com/blank.html?access_token=vk1.a.abc%2Bdef&expires_in=0');
  assert.equal(parsed.token, 'vk1.a.abc+def');
  assert.equal(parsed.expiresIn, 0);
  assert.equal(parsed.userId, '');
}

// Raw token
{
  const parsed = parseVkTokenInput('  vk1.a.abcdef1234567890XYZ  ');
  assert.equal(parsed.token, 'vk1.a.abcdef1234567890XYZ');
  assert.equal(parsed.expiresIn, 0);
}

// Garbage rejected
assert.equal(parseVkTokenInput(''), null);
assert.equal(parseVkTokenInput('   '), null);
assert.equal(parseVkTokenInput('short'), null);
assert.equal(parseVkTokenInput('two words in the box'), null);
assert.equal(parseVkTokenInput('access_token=abc'), null);

console.log('vk-token.test.mjs: PASS');
