import assert from 'node:assert/strict';
import { handle } from '../worker/core.js';

const jsonResponse = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

async function withFetchMock(mock, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = mock;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

// Web token rejected by api.vk.ru falls through to the Kate profile on api.vk.com
{
  const calls = [];
  await withFetchMock(
    async (url, opts) => {
      calls.push({ url: String(url), opts });
      if (calls.length === 1) {
        return jsonResponse({ error: { error_code: 5, error_msg: 'User authorization failed: invalid access_token (4).' } });
      }
      return jsonResponse({ response: [{ id: 377556369, first_name: 'Test' }] });
    },
    async () => {
      const req = new Request('https://proxy.test/vk/users.get?access_token=TOK&v=5.282&client_id=6287487&fields=photo_100');
      const res = await handle(req);
      const body = await res.json();
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-vk-profile'), 'kate');
      assert.equal(body.response[0].id, 377556369);
    }
  );
  assert.equal(calls.length, 2);
  assert.match(calls[0].url, /^https:\/\/api\.vk\.ru\/method\/users\.get\?/);
  assert.equal(calls[0].opts.method, 'POST');
  assert.match(calls[0].opts.headers['user-agent'], /Firefox\/153/);
  assert.equal(calls[1].url, 'https://api.vk.com/method/users.get');
  assert.equal(calls[1].opts.method, 'POST');
  assert.match(calls[1].opts.headers['user-agent'], /^KateMobileAndroid\//);
  const kateBody = new URLSearchParams(calls[1].opts.body);
  assert.equal(kateBody.get('v'), '5.131');
  assert.equal(kateBody.get('access_token'), 'TOK');
  assert.equal(kateBody.get('client_id'), null);
  assert.equal(kateBody.get('fields'), 'photo_100');
}

// Successful web profile does not touch api.vk.com
{
  const calls = [];
  await withFetchMock(
    async (url, opts) => {
      calls.push({ url: String(url), opts });
      return jsonResponse({ response: [{ id: 1 }] });
    },
    async () => {
      const res = await handle(new Request('https://proxy.test/vk/users.get?access_token=TOK&v=5.282'));
      assert.equal(res.headers.get('x-vk-profile'), 'web');
    }
  );
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /^https:\/\/api\.vk\.ru\/method\/users\.get\?/);
}

// Fresh PWA uses /vkkate/: Kate profile goes first, also for POST bodies
{
  const calls = [];
  await withFetchMock(
    async (url, opts) => {
      calls.push({ url: String(url), opts });
      return jsonResponse({ response: { items: [], count: 0 } });
    },
    async () => {
      const res = await handle(
        new Request('https://proxy.test/vkkate/audio.get?access_token=TOK&v=5.131&client_id=2685278', {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: 'owner_id=377556369&count=200&offset=0',
        })
      );
      assert.equal(res.headers.get('x-vk-profile'), 'kate');
    }
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.vk.com/method/audio.get');
  const body = new URLSearchParams(calls[0].opts.body);
  assert.equal(body.get('v'), '5.131');
  assert.equal(body.get('client_id'), null);
  assert.equal(body.get('owner_id'), '377556369');
  assert.equal(body.get('count'), '200');
  assert.equal(body.get('access_token'), 'TOK');
}

// Captcha is account-level: stop after the first profile
{
  const calls = [];
  await withFetchMock(
    async (url, opts) => {
      calls.push({ url: String(url), opts });
      return jsonResponse({ error: { error_code: 14, error_msg: 'Captcha needed' } });
    },
    async () => {
      const res = await handle(new Request('https://proxy.test/vk/users.get?access_token=TOK&v=5.282'));
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.error.error_code, 14);
    }
  );
  assert.equal(calls.length, 1);
}

console.log('vk-proxy.test.mjs: PASS');
