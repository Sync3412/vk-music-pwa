import assert from 'node:assert/strict';
import { handle } from '../worker/core.js';

const jsonResponse = (data, status = 200, cookies = []) => {
  const headers = new Headers({ 'content-type': 'application/json' });
  for (const c of cookies) headers.append('set-cookie', c);
  return new Response(JSON.stringify(data), { status, headers });
};

const authPage = () =>
  new Response(
    '<html><script>window.init = {"auth":{"access_token":"AT1","anonymous_token":"AN1","host_app_id":7913379},"data":{"uuid":"uuid1234567"}};</script></html>',
    {
      status: 200,
      headers: {
        'content-type': 'text/html',
        'set-cookie': 'remixstid=stid1; Path=/; Domain=vk.ru',
      },
    }
  );

async function withFetchMock(mock, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = mock;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

async function post(path, body) {
  const res = await handle(
    new Request(`https://proxy.test${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  );
  return { status: res.status, body: await res.json() };
}

// start -> password challenge -> password -> cookies
{
  const calls = [];
  await withFetchMock(
    async (url, opts) => {
      const u = String(url);
      calls.push({ url: u, opts, body: opts.body ? String(opts.body) : '' });
      if (u.startsWith('https://id.vk.ru/auth?')) return authPage();
      if (u.includes('/method/auth.validateAccount')) {
        return jsonResponse({ response: { sid: 'SID1', next_step: { verification_method: 'password' } } });
      }
      if (u === 'https://login.vk.ru/?act=connect_authorize') {
        return jsonResponse(
          { type: 'okay', data: { is_user_banned: false, user_id: 777 } },
          200,
          ['p=P123; Path=/; Domain=.login.vk.ru; HttpOnly', 'remixsid=R456; Path=/; Domain=.vk.ru; HttpOnly', 'remixnsid=N789; Path=/']
        );
      }
      throw new Error('unexpected ' + u);
    },
    async () => {
      const start = await post('/vklogin/start', { login: '79990000000', state: '' });
      assert.equal(start.status, 200);
      assert.equal(start.body.challenge.type, 'password');
      assert.ok(start.body.challenge.state);
      const authCall = calls[0];
      assert.match(authCall.url, /app_id=7913379/);
      const validateCall = calls[1];
      const vp = new URLSearchParams(validateCall.body);
      assert.equal(vp.get('login'), '79990000000');
      assert.equal(vp.get('auth_token'), 'AT1');
      assert.equal(vp.get('client_id'), '7913379');
      assert.match(validateCall.opts.headers.cookie, /remixstid=stid1/);

      const pw = await post('/vklogin/password', {
        state: start.body.challenge.state,
        password: 'hunter2',
      });
      assert.equal(pw.status, 200);
      assert.equal(pw.body.ok, true);
      assert.deepEqual(pw.body.cookies, { p: 'P123', remixsid: 'R456', remixnsid: 'N789' });
      assert.equal(pw.body.userId, '777');
      const pwCall = calls.find((c) => c.url === 'https://login.vk.ru/?act=connect_authorize');
      const pp = new URLSearchParams(pwCall.body);
      assert.equal(pp.get('username'), '79990000000');
      assert.equal(pp.get('password'), 'hunter2');
      assert.equal(pp.get('sid'), 'SID1');
      assert.equal(pp.get('auth_token'), 'AT1');
      assert.equal(pp.get('app_id'), '7913379');
      assert.equal(pp.get('uuid'), 'uuid1234567');
      assert.match(pwCall.opts.headers.cookie, /remixstid=stid1/);
    }
  );
}

// wrong password -> readable Russian error
{
  await withFetchMock(
    async (url) => {
      const u = String(url);
      if (u.startsWith('https://id.vk.ru/auth?')) return authPage();
      if (u.includes('/method/auth.validateAccount')) {
        return jsonResponse({ response: { sid: 'SID1', next_step: { verification_method: 'password' } } });
      }
      if (u === 'https://login.vk.ru/?act=connect_authorize') {
        return jsonResponse({ type: 'error', error_code: 'incorrect_password', error_info: 'Incorrect password' });
      }
      throw new Error('unexpected ' + u);
    },
    async () => {
      const start = await post('/vklogin/start', { login: '79990000000', state: '' });
      const pw = await post('/vklogin/password', {
        state: start.body.challenge.state,
        password: 'wrong',
      });
      assert.equal(pw.status, 400);
      assert.match(pw.body.error, /Неверный логин или пароль/);
    }
  );
}

// captcha on validateAccount -> retry with success_token + remixstlid
{
  let validateCount = 0;
  const validateBodies = [];
  await withFetchMock(
    async (url, opts) => {
      const u = String(url);
      if (u.startsWith('https://id.vk.ru/auth?')) return authPage();
      if (u.includes('/method/auth.validateAccount')) {
        validateCount++;
        validateBodies.push(String(opts.body));
        if (validateCount === 1) {
          return jsonResponse({
            error: {
              error_code: 14,
              error_msg: 'Captcha needed',
              redirect_uri: 'https://id.vk.ru/not_robot_captcha?domain=vk.com&session_token=CAP',
              remixstlid: 'RLS1',
              captcha_sid: 'CAPSID1',
              captcha_ts: 1798200001.5,
              captcha_attempt: 1,
            },
          });
        }
        return jsonResponse({ response: { sid: 'SID1', next_step: { verification_method: 'password' } } });
      }
      throw new Error('unexpected ' + u);
    },
    async () => {
      const first = await post('/vklogin/start', { login: '79990000000', state: '' });
      assert.equal(first.body.challenge.type, 'captcha');
      assert.equal(first.body.challenge.stage, 'validate');
      assert.equal(first.body.challenge.redirectUri, 'https://id.vk.ru/not_robot_captcha?domain=vk.com&session_token=CAP');
      assert.equal(first.body.challenge.remixstlid, 'RLS1');
      assert.equal(first.body.challenge.captchaSid, 'CAPSID1');
      assert.equal(first.body.challenge.captchaTs, '1798200001.5');
      assert.equal(first.body.challenge.captchaAttempt, '1');

      const second = await post('/vklogin/start', {
        login: '79990000000',
        state: first.body.challenge.state,
        successToken: 'SUCCESS-TOKEN',
        remixstlid: 'RLS1',
        captchaSid: 'CAPSID1',
        captchaTs: '1798200001.5',
        captchaAttempt: '1',
      });
      assert.equal(second.body.challenge.type, 'password');
      assert.equal(validateCount, 2);
      const retry = new URLSearchParams(validateBodies[1]);
      assert.equal(retry.get('success_token'), 'SUCCESS-TOKEN');
      assert.equal(retry.get('remixstlid'), 'RLS1');
      assert.equal(retry.get('captcha_sid'), 'CAPSID1');
      assert.equal(retry.get('captcha_ts'), '1798200001.5');
      assert.equal(retry.get('captcha_attempt'), '1');
      assert.equal(retry.get('captcha_key'), '');
      assert.equal(retry.get('is_sound_captcha'), '0');
      assert.equal(retry.get('auth_token'), 'AT1');
    }
  );
}

// push-only 2FA -> otp challenge -> checkOtp -> password challenge
{
  const calls = [];
  await withFetchMock(
    async (url, opts) => {
      const u = String(url);
      calls.push({ url: u, body: opts.body ? String(opts.body) : '' });
      if (u.startsWith('https://id.vk.ru/auth?')) return authPage();
      if (u.includes('/method/auth.validateAccount')) {
        return jsonResponse({
          response: { sid: 'SID1', next_step: { verification_method: 'push', has_another_verification_methods: true } },
        });
      }
      if (u.includes('/method/ecosystem.getVerificationMethods')) {
        return jsonResponse({ response: { methods: [{ name: 'push' }, { name: 'email' }] } });
      }
      if (u.includes('/method/ecosystem.sendOtpPush')) {
        return jsonResponse({ response: { status: 'ok' } });
      }
      if (u.includes('/method/ecosystem.checkOtp')) {
        return jsonResponse({ response: { sid: 'SID2', can_skip_password: false } });
      }
      throw new Error('unexpected ' + u);
    },
    async () => {
      const start = await post('/vklogin/start', { login: '79990000000', state: '' });
      assert.equal(start.body.challenge.type, 'otp');
      assert.equal(start.body.challenge.method, 'push');
      assert.ok(calls.some((c) => c.url.includes('ecosystem.sendOtpPush')));

      const otp = await post('/vklogin/otp', { state: start.body.challenge.state, code: '123456' });
      assert.equal(otp.status, 200);
      assert.equal(otp.body.challenge.type, 'password');
      const check = calls.find((c) => c.url.includes('ecosystem.checkOtp'));
      const cp = new URLSearchParams(check.body);
      assert.equal(cp.get('code'), '123456');
      assert.equal(cp.get('verification_method'), 'push');
      assert.equal(cp.get('sid'), 'SID1');
      assert.match(check.url, /ecosystem\.checkOtp/);
    }
  );
}

// broken state and unknown route
{
  const bad = await post('/vklogin/password', { state: 'not-a-state', password: 'x' });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /Сессия входа/);
  const missing = await post('/vklogin/unknown', {});
  assert.equal(missing.status, 404);
}

// captcha proxy page: CSP stripped, apiDomain rewritten to the proxy host,
// VK cookies relayed host-only so the iframe can live on the proxy origin
{
  const calls = [];
  await withFetchMock(
    async (url, opts) => {
      const u = String(url);
      calls.push({ url: u, opts });
      if (u.startsWith('https://id.vk.ru/not_robot_captcha?')) {
        return new Response(
          '<html><script>window.vk={apiConfigDomains:{"apiDomain":"api.vk.ru","connectDomain":"id.vk.ru"},x:1};</script></html>',
          {
            status: 200,
            headers: {
              'content-type': 'text/html; charset=utf-8',
              'content-security-policy': 'frame-ancestors vk.com',
              'set-cookie': 'remixstlid=CAPSTLID; Path=/; Domain=vk.ru; Secure; SameSite=None',
            },
          }
        );
      }
      throw new Error('unexpected ' + u);
    },
    async () => {
      const res = await handle(
        new Request(
          'https://proxy.test/vklogin/captcha?domain=vk.com&session_token=CAP&variant=popup&origin=https%3A%2F%2Fsync3412.github.io',
          { method: 'GET', headers: { 'user-agent': 'TestBrowser/1.0' } }
        )
      );
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-security-policy'), null);
      const cookie = res.headers.get('set-cookie') || '';
      assert.match(cookie, /remixstlid=CAPSTLID/);
      assert.doesNotMatch(cookie, /Domain=/i);
      const html = await res.text();
      assert.match(html, /"apiDomain":"proxy\.test"/);
      assert.doesNotMatch(html, /"apiDomain":"api\.vk\.ru"/);
      assert.match(calls[0].url, /^https:\/\/id\.vk\.ru\/not_robot_captcha\?domain=vk\.com&session_token=CAP/);
      assert.equal(calls[0].opts.headers['user-agent'], 'TestBrowser/1.0');
    }
  );
}

// captcha API proxy: same-origin POST from the proxied iframe goes to
// api.vk.ru with VK's Origin, passes cookies and relays Set-Cookie host-only
{
  const calls = [];
  await withFetchMock(
    async (url, opts) => {
      calls.push({ url: String(url), opts });
      if (String(url) === 'https://api.vk.ru/method/captchaNotRobot.check') {
        return jsonResponse(
          { response: { status: 'OK', success_token: 'TOK1' } },
          200,
          ['remixstlid=NEW; Path=/; Domain=.vk.ru; Secure']
        );
      }
      throw new Error('unexpected ' + url);
    },
    async () => {
      const res = await handle(
        new Request('https://proxy.test/method/captchaNotRobot.check', {
          method: 'POST',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            cookie: 'remixstlid=OLD',
            'user-agent': 'TestBrowser/1.0',
            origin: 'https://proxy.test',
          },
          body: 'v=5.276&session_token=CAP&domain=vk.com',
        })
      );
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { response: { status: 'OK', success_token: 'TOK1' } });
      assert.equal(res.headers.get('set-cookie'), 'remixstlid=NEW; Path=/; Secure');
      assert.equal(calls.length, 1);
      assert.equal(calls[0].opts.headers.origin, 'https://id.vk.ru');
      assert.equal(calls[0].opts.headers.referer, 'https://id.vk.ru/');
      assert.equal(calls[0].opts.headers.cookie, 'remixstlid=OLD');
      assert.equal(calls[0].opts.method, 'POST');
      assert.equal(String(calls[0].opts.body), 'v=5.276&session_token=CAP&domain=vk.com');
    }
  );
  const getRes = await handle(new Request('https://proxy.test/method/captchaNotRobot.check'));
  assert.equal(getRes.status, 405);
  const big = await handle(
    new Request('https://proxy.test/method/captchaNotRobot.check', {
      method: 'POST',
      body: 'x'.repeat(300 * 1024),
    })
  );
  assert.equal(big.status, 413);
  const badName = await handle(
    new Request('https://proxy.test/method/bad-method-name', { method: 'POST', body: '' })
  );
  assert.equal(badName.status, 400);
}
