import assert from 'node:assert/strict';
import { Api } from '../js/api.js';
import * as Yandex from '../js/yandex.js';

// Yandex device OAuth answers HTTP 200 with {"error":"authorization_pending"} while
// the user has not confirmed yet. Api.ymToken must pass that object through and
// pollDeviceAuth must report it as pending instead of throwing.
{
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    calls.push({ url: String(url), opts });
    return new Response(JSON.stringify({ error: 'authorization_pending' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  try {
    const api = new Api(() => 'https://proxy.test/');
    const data = await api.ymToken('dev-code-1');
    assert.equal(data.error, 'authorization_pending');
    assert.equal(calls[0].url, 'https://proxy.test/ym/token');
    assert.equal(calls[0].opts.method, 'POST');
    assert.equal(JSON.parse(calls[0].opts.body).device_code, 'dev-code-1');
    const poll = await Yandex.pollDeviceAuth(api, 'dev-code-1');
    assert.deepEqual(poll, { pending: true });
  } finally {
    globalThis.fetch = original;
  }
}

// slow_down keeps polling with a slower interval hint
{
  const api = {
    ymToken: async () => ({ error: 'slow_down' }),
  };
  assert.deepEqual(await Yandex.pollDeviceAuth(api, 'x'), { pending: true, slowDown: true });
}

// Successful token exchange returns the token and refresh token
{
  const api = {
    ymToken: async () => ({ access_token: 'tok', refresh_token: 'ref', expires_in: 3600 }),
  };
  const res = await Yandex.pollDeviceAuth(api, 'x');
  assert.equal(res.pending, false);
  assert.equal(res.token, 'tok');
  assert.equal(res.refreshToken, 'ref');
}

// Real OAuth errors still surface with the server message
{
  let msg = '';
  const api = {
    ymToken: async () => ({ error: 'expired_token', error_description: 'Code expired' }),
  };
  await assert.rejects(
    () => Yandex.pollDeviceAuth(api, 'x'),
    (e) => {
      msg = e.message;
      assert.equal(e.name, 'YandexError');
      return true;
    }
  );
  assert.match(msg, /Code expired/);

  // Non-JSON / network failure message is preserved instead of a generic one
  const brokenApi = {
    ymToken: async () => {
      throw new Error('прокси не ответил за 15 с');
    },
  };
  await assert.rejects(() => Yandex.pollDeviceAuth(brokenApi, 'x'), /прокси не ответил/);
}

console.log('ym-auth.test.mjs: PASS');
