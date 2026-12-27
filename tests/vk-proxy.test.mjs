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

// web_token cookies flow: exchange on the proxy egress IP, then call api.vk.ru
{
  const calls = [];
  await withFetchMock(
    async (url, opts) => {
      calls.push({ url: String(url), opts });
      if (String(url).startsWith('https://login.vk.ru/')) {
        return jsonResponse({ type: 'ok', data: { access_token: 'vk1.a.MINTED', expires: 3600 } });
      }
      if (String(url).startsWith('https://api.vk.ru/method/users.get')) {
        return jsonResponse({ response: [{ id: 42, first_name: 'Test' }] });
      }
      throw new Error('unexpected fetch ' + url);
    },
    async () => {
      const req = new Request('https://proxy.test/vkweb/users.get', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ p: 'P123', remixsid: 'R456', params: { fields: 'photo_100' } }),
      });
      const res = await handle(req);
      const body = await res.json();
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-vk-profile'), 'web-token');
      assert.equal(body.response[0].id, 42);
    }
  );
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://login.vk.ru/?act=web_token');
  assert.equal(calls[0].opts.method, 'POST');
  assert.equal(calls[0].opts.headers.cookie, 'p=P123; remixsid=R456');
  assert.equal(calls[0].opts.headers.origin, 'https://vk.ru');
  assert.match(calls[0].opts.headers['user-agent'], /Firefox\/153/);
  assert.equal(calls[0].opts.body, 'version=1&app_id=6287487');
  const apiUrl = new URL(calls[1].url);
  assert.equal(apiUrl.origin + apiUrl.pathname, 'https://api.vk.ru/method/users.get');
  assert.equal(apiUrl.searchParams.get('access_token'), 'vk1.a.MINTED');
  assert.equal(apiUrl.searchParams.get('client_id'), '6287487');
  assert.equal(apiUrl.searchParams.get('v'), '5.282');
  assert.equal(new URLSearchParams(calls[1].opts.body).get('fields'), 'photo_100');
}

// Expired / IP-bound web_token error code 5 re-mints the token once and retries
{
  const calls = [];
  let logins = 0;
  let apiCalls = 0;
  await withFetchMock(
    async (url, opts) => {
      calls.push({ url: String(url), opts });
      if (String(url).startsWith('https://login.vk.ru/')) {
        logins++;
        return jsonResponse({ type: 'ok', data: { access_token: `vk1.a.T${logins}`, expires: 3600 } });
      }
      apiCalls++;
      if (apiCalls === 1) {
        return jsonResponse({
          error: { error_code: 5, error_msg: 'User authorization failed: access_token was given to another ip address.' },
        });
      }
      return jsonResponse({ response: [{ id: 7 }] });
    },
    async () => {
      const res = await handle(
        new Request('https://proxy.test/vkweb/users.get', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ p: 'P_RETRY', remixsid: 'R_RETRY', params: {} }),
        })
      );
      const body = await res.json();
      assert.equal(res.status, 200);
      assert.equal(body.response[0].id, 7);
    }
  );
  assert.equal(logins, 2);
  assert.equal(apiCalls, 2);
  const secondApi = new URL(calls[3].url);
  assert.equal(secondApi.searchParams.get('access_token'), 'vk1.a.T2');
}

// Cookies are required for /vkweb/
{
  const res = await handle(
    new Request('https://proxy.test/vkweb/users.get', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ p: '', remixsid: '' }),
    })
  );
  assert.equal(res.status, 400);
}

// VK now also issues the session as remixsid6: /vkweb accepts it and forwards it
{
  const calls = [];
  await withFetchMock(
    async (url, opts) => {
      calls.push({ url: String(url), opts });
      if (String(url).startsWith('https://login.vk.ru/')) {
        return jsonResponse({ type: 'ok', data: { access_token: 'vk1.a.SIX', expires: 3600 } });
      }
      if (String(url).startsWith('https://api.vk.ru/method/users.get')) {
        return jsonResponse({ response: [{ id: 61 }] });
      }
      throw new Error('unexpected fetch ' + url);
    },
    async () => {
      const res = await handle(
        new Request('https://proxy.test/vkweb/users.get', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ p: 'P6', remixsid6: 'SIX6', params: {} }),
        })
      );
      const body = await res.json();
      assert.equal(res.status, 200);
      assert.equal(body.response[0].id, 61);
    }
  );
  assert.equal(calls[0].opts.headers.cookie, 'p=P6; remixsid6=SIX6');
}

// VK ID token is forwarded in Authorization: Bearer, not in the query string
{
  const calls = [];
  await withFetchMock(
    async (url, opts) => {
      calls.push({ url: String(url), opts });
      return jsonResponse({ response: [{ id: 55 }] });
    },
    async () => {
      const req = new Request('https://proxy.test/vkid/users.get?fields=photo_100', {
        headers: { authorization: 'Bearer vkid_access_1' },
      });
      const res = await handle(req);
      const body = await res.json();
      assert.equal(res.status, 200);
      assert.equal(body.response[0].id, 55);
    }
  );
  assert.equal(calls.length, 1);
  const u = new URL(calls[0].url);
  assert.equal(u.origin + u.pathname, 'https://api.vk.com/method/users.get');
  assert.equal(u.searchParams.get('access_token'), null);
  assert.equal(u.searchParams.get('v'), '5.199');
  assert.equal(u.searchParams.get('fields'), 'photo_100');
  assert.equal(calls[0].opts.method, 'GET');
  assert.equal(calls[0].opts.headers.authorization, 'Bearer vkid_access_1');
}

console.log('vk-proxy.test.mjs: PASS');
