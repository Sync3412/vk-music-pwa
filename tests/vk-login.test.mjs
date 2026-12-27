import assert from 'node:assert/strict';
import { handle } from '../worker/core.js';
import { Api } from '../js/api.js';
import { __test__ as vkWebTest } from '../worker/vkweb.js';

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

function memoryKv() {
  const data = new Map();
  return {
    data,
    async get(key) {
      return data.has(key) ? data.get(key) : null;
    },
    async put(key, value) {
      data.set(key, value);
    },
    async delete(key) {
      data.delete(key);
    },
  };
}

function completeRequest(flowId, password) {
  const body = { flowId };
  if (password !== undefined) body.password = password;
  return new Request('https://proxy.test/vklogin/web/complete', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function seedFlow(env, id, patch = {}) {
  const flow = {
    id,
    v: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    login: '+79990001122',
    deviceId: 'device-1',
    appId: '7934655',
    uuid: 'uuid-1',
    csrf: 'csrf-1',
    accessToken: 'access-1',
    anonymousToken: 'anon-1',
    sid: 'sid-1',
    stage: 'need_password',
    jar: [],
    captcha: null,
    otp: null,
    ...patch,
  };
  return env.ACCOUNTS.put('vkweb:flow:' + id, JSON.stringify(flow));
}

function loginRequest(body, method = 'POST') {
  return new Request('https://proxy.test/vklogin/token', {
    method,
    headers: { 'content-type': 'application/json' },
    ...(method === 'GET' ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
}

// Password grant: exchanges credentials at oauth.vk.com/token with the VK
// Android client, returns the token and never echoes the password.
{
  const calls = [];
  const res = await withFetchMock(
    async (url, opts = {}) => {
      calls.push({ url: String(url), opts });
      return jsonResponse({ access_token: 'vk1.a.password-grant', expires_in: 3600, user_id: 777 });
    },
    () => handle(loginRequest({ login: ' +79990001122 ', password: 'p@ss word' }))
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body, {
    ok: true,
    accessToken: 'vk1.a.password-grant',
    expiresIn: 3600,
    userId: '777',
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://oauth.vk.com/token');
  const opts = calls[0].opts;
  assert.equal(opts.method, 'POST');
  assert.equal(opts.headers['content-type'], 'application/x-www-form-urlencoded');
  assert.match(String(opts.headers['user-agent']), /VKAndroidApp/);
  const params = new URLSearchParams(opts.body);
  assert.equal(params.get('grant_type'), 'password');
  assert.equal(params.get('client_id'), '2274003');
  assert.equal(params.get('client_secret'), 'hHbZxrka2uZ6jB1inYsH');
  assert.equal(params.get('username'), '+79990001122');
  assert.equal(params.get('password'), 'p@ss word');
  assert.equal(params.get('scope'), 'audio,offline');
  assert.equal(params.get('v'), '5.131');
  assert.equal(params.get('2fa_supported'), '1');
  assert.ok(!JSON.stringify(body).includes('p@ss word'));
}

// Invalid primary client falls through to the iPhone app credentials once.
{
  const calls = [];
  const res = await withFetchMock(
    async (url, opts = {}) => {
      calls.push(new URLSearchParams(opts.body));
      if (calls.length === 1) {
        return jsonResponse({ error: 'invalid_client', error_description: 'Unknown client' }, 401);
      }
      return jsonResponse({ access_token: 'vk1.a.iphone', expires_in: 0, user_id: 1 });
    },
    () => handle(loginRequest({ login: 'user@example.com', password: 'secret' }))
  );
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.accessToken, 'vk1.a.iphone');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].get('client_id'), '2274003');
  assert.equal(calls[0].get('client_secret'), 'hHbZxrka2uZ6jB1inYsH');
  assert.equal(calls[1].get('client_id'), '3140623');
  assert.equal(calls[1].get('client_secret'), 'VeWdmVClDCtn6ihuP1nt');
}

// 2FA: need_validation is returned to the client with validation_sid/mask.
{
  const res = await withFetchMock(
    async () =>
      jsonResponse(
        {
          error: 'need_validation',
          error_description: 'Enter the code from SMS',
          validation_type: '2fa',
          validation_sid: '2fa_sid_abc',
          phone_mask: '+7 *** ** 12',
        },
        401
      ),
    () => handle(loginRequest({ login: '+79990001122', password: 'two-factor-password' }))
  );
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.equal(body.needValidation, true);
  assert.equal(body.validationSid, '2fa_sid_abc');
  assert.equal(body.validationType, '2fa');
  assert.equal(body.phoneMask, '+7 *** ** 12');
  assert.equal(body.error, 'Enter the code from SMS');
  assert.ok(!JSON.stringify(body).includes('two-factor-password'));
}

// 2FA step: auth.validatePhone returns the token directly.
{
  const calls = [];
  const res = await withFetchMock(
    async (url, opts = {}) => {
      calls.push({ url: String(url), opts });
      return jsonResponse({ response: { access_token: 'vk1.a.validated', expires_in: 0, user_id: 555 } });
    },
    () =>
      handle(
        loginRequest({
          login: '+79990001122',
          password: 'secret',
          validation_sid: '2fa_sid_abc',
          code: '123456',
        })
      )
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.accessToken, 'vk1.a.validated');
  assert.equal(body.userId, '555');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.vk.com/method/auth.validatePhone');
  const params = new URLSearchParams(calls[0].opts.body);
  assert.equal(params.get('client_id'), '2274003');
  assert.equal(params.get('client_secret'), 'hHbZxrka2uZ6jB1inYsH');
  assert.equal(params.get('validation_sid'), '2fa_sid_abc');
  assert.equal(params.get('code'), '123456');
  assert.equal(params.get('v'), '5.131');
}

// 2FA step: numeric success from auth.validatePhone retries the password grant
// once to fetch the token.
{
  const calls = [];
  const res = await withFetchMock(
    async (url, opts = {}) => {
      calls.push({ url: String(url), opts });
      if (calls.length === 1) return jsonResponse({ response: 1 });
      return jsonResponse({ access_token: 'vk1.a.after-2fa', expires_in: 0, user_id: 555 });
    },
    () =>
      handle(
        loginRequest({
          login: '+79990001122',
          password: 'secret',
          validation_sid: '2fa_sid_abc',
          code: '123456',
        })
      )
  );
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.accessToken, 'vk1.a.after-2fa');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://api.vk.com/method/auth.validatePhone');
  assert.equal(calls[1].url, 'https://oauth.vk.com/token');
  const retry = new URLSearchParams(calls[1].opts.body);
  assert.equal(retry.get('grant_type'), 'password');
  assert.equal(retry.get('username'), '+79990001122');
  assert.equal(retry.get('password'), 'secret');
}

// Captcha from the password grant: sid/image returned, resubmission carries
// captcha_sid and captcha_key.
{
  const first = await withFetchMock(
    async () =>
      jsonResponse(
        {
          error: 'need_captcha',
          error_description: 'Captcha needed',
          captcha_sid: 'cap_1',
          captcha_img: '//vk.com/captcha.php?x=1',
        },
        401
      ),
    () => handle(loginRequest({ login: '+79990001122', password: 'secret' }))
  );
  const firstBody = await first.json();
  assert.equal(firstBody.ok, false);
  assert.equal(firstBody.needCaptcha, true);
  assert.equal(firstBody.captchaSid, 'cap_1');
  assert.equal(firstBody.captchaImg, 'https://vk.com/captcha.php?x=1');

  const calls = [];
  const second = await withFetchMock(
    async (url, opts = {}) => {
      calls.push(new URLSearchParams(opts.body));
      return jsonResponse({ access_token: 'vk1.a.captcha-ok', expires_in: 0, user_id: 42 });
    },
    () =>
      handle(
        loginRequest({
          login: '+79990001122',
          password: 'secret',
          captcha_sid: 'cap_1',
          captcha_key: 'abcd',
        })
      )
  );
  const secondBody = await second.json();
  assert.equal(secondBody.ok, true);
  assert.equal(secondBody.accessToken, 'vk1.a.captcha-ok');
  assert.equal(calls[0].get('captcha_sid'), 'cap_1');
  assert.equal(calls[0].get('captcha_key'), 'abcd');
}

// Captcha inside auth.validatePhone (API error 14) maps to needCaptcha too.
{
  const calls = [];
  const res = await withFetchMock(
    async (url, opts = {}) => {
      calls.push(new URLSearchParams(opts.body));
      return jsonResponse({
        error: {
          error_code: 14,
          error_msg: 'Captcha needed',
          captcha_sid: 'cap_2',
          captcha_img: 'https://vk.com/cap2.jpg',
        },
      });
    },
    () =>
      handle(
        loginRequest({
          login: '+79990001122',
          password: 'secret',
          validation_sid: '2fa_sid_abc',
          code: '123456',
          captcha_sid: 'cap_2',
          captcha_key: 'wxyz',
        })
      )
  );
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.equal(body.needCaptcha, true);
  assert.equal(body.captchaSid, 'cap_2');
  assert.equal(body.captchaImg, 'https://vk.com/cap2.jpg');
  assert.equal(body.code, 14);
  assert.equal(calls[0].get('captcha_sid'), 'cap_2');
  assert.equal(calls[0].get('captcha_key'), 'wxyz');
}

// VK errors, HTML blocks, network failures and malformed requests fail closed
// without echoing the password.
{
  const flood = await withFetchMock(
    async () =>
      jsonResponse(
        {
          error: '9;Flood control',
          error_description: 'Слишком много попыток входа',
          error_type: 'password_bruteforce_attempt',
        },
        401
      ),
    () => handle(loginRequest({ login: '+79990001122', password: 'flood-secret' }))
  );
  const floodBody = await flood.json();
  assert.equal(flood.status, 200);
  assert.equal(floodBody.ok, false);
  assert.match(floodBody.error, /Слишком много/);
  assert.ok(!JSON.stringify(floodBody).includes('flood-secret'));

  const html = await withFetchMock(
    async () => new Response('<html>blocked</html>', { status: 403, headers: { 'content-type': 'text/html' } }),
    () => handle(loginRequest({ login: '+79990001122', password: 'secret' }))
  );
  const htmlBody = await html.json();
  assert.equal(htmlBody.ok, false);
  assert.match(htmlBody.error, /HTTP 403/);
  assert.ok(!htmlBody.error.includes('<html>'));

  const net = await withFetchMock(
    async () => {
      throw new TypeError('fetch failed');
    },
    () => handle(loginRequest({ login: '+79990001122', password: 'secret' }))
  );
  assert.equal(net.status, 502);
  const netBody = await net.json();
  assert.equal(netBody.ok, false);
  assert.match(netBody.error, /недоступен/);

  let called = false;
  await withFetchMock(
    async () => {
      called = true;
      return jsonResponse({});
    },
    async () => {
      const missing = await handle(loginRequest({ login: '', password: 'x' }));
      assert.equal(missing.status, 400);
      assert.equal((await missing.json()).ok, false);
      const tooLong = await handle(loginRequest({ login: 'x', password: 'p'.repeat(600) }));
      assert.equal(tooLong.status, 400);
      assert.equal((await tooLong.json()).ok, false);
      const missingCode = await handle(loginRequest({ login: 'x', password: 'y', validation_sid: 'sid' }));
      assert.equal(missingCode.status, 400);
      const badJson = await handle(loginRequest('{not json'));
      assert.equal(badJson.status, 400);
      const getRes = await handle(loginRequest(null, 'GET'));
      assert.equal(getRes.status, 405);
    }
  );
  assert.equal(called, false);
}

// Client api.vkLogin still uses the forced server route in direct mode and
// sends the expected JSON shapes without logging credentials.
{
  const logs = [];
  let captured = null;
  const res = await withFetchMock(
    async (url, opts = {}) => {
      captured = { url: String(url), opts };
      return jsonResponse({ ok: true, accessToken: 'vk1.a.client', userId: '42', expiresIn: 0 });
    },
    async () => {
      const api = new Api(
        () => 'https://relay.example/api',
        (event, data) => logs.push([event, data])
      );
      api.setDirectMode(true);
      const out = await api.vkLogin({
        login: 'login1',
        password: 'client-password',
        code: '123456',
        validationSid: 'sid',
        captchaSid: 'cap',
        captchaKey: 'key',
      });
      return out;
    }
  );
  assert.equal(res.ok, true);
  assert.equal(res.accessToken, 'vk1.a.client');
  assert.equal(captured.url, 'https://relay.example/api/vklogin/token');
  assert.equal(captured.opts.method, 'POST');
  assert.equal(captured.opts.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(captured.opts.body), {
    login: 'login1',
    password: 'client-password',
    code: '123456',
    validation_sid: 'sid',
    captcha_sid: 'cap',
    captcha_key: 'key',
  });
  assert.ok(!JSON.stringify(logs).includes('client-password'));
}


// VK ID web login + smart-captcha reverse proxy helpers.
{
  const html = vkWebTest.rewriteCaptchaHtml(
    '<script src="https://ad.mail.ru/static/sync-loader.js"></script>' +
      '<script src="https://id.vk.ru/static/vkid-bff/a.js"></script>' +
      '<link href="https://st.vk.com/vkid/x.css">',
    '/api'
  );
  assert.ok(!html.includes('ad.mail.ru'));
  assert.ok(html.includes('/api/vklogin/captcha/static/vkid-bff/a.js'));
  assert.ok(html.includes('/api/vklogin/captcha/st/vkid/x.css'));

  const js = 'l="https://".concat(r,"/method/").concat(e.method,"?")+"https://id.vk.ru/static/x.js"';
  const out = vkWebTest.rewriteCaptchaJs(js, '/api');
  assert.ok(out.includes('l="/api/vklogin/captcha/method/".concat(e.method,"?")'));
  assert.ok(out.includes('/api/vklogin/captcha/static/x.js'));

  const jar = new Map();
  const fakeRes = {
    headers: {
      getSetCookie: () => [
        'p=abc; Domain=.vk.ru; Path=/; HttpOnly',
        'remixsid=def; Domain=.vk.ru; Path=/',
        'x=1; Domain=.other.com; Path=/',
      ],
    },
  };
  vkWebTest.jarAbsorb(jar, 'https://api.vk.ru/method/auth.validateAccount', fakeRes);
  assert.equal(
    vkWebTest.jarHeader(jar, 'https://login.vk.ru/?act=connect_authorize'),
    'p=abc; remixsid=def'
  );
  assert.equal(vkWebTest.jarHeader(jar, 'https://evil.com/'), '');
  assert.deepEqual(vkWebTest.jarCookies(jar), {
    p: 'abc',
    remixsid: 'def',
    remixsid6: '',
    remixnsid: '',
  });

  // VK may return the session as remixsid6 on .vk.com while p lives on
  // login.vk.ru: both must survive the jar and the domain check.
  const jar2 = new Map();
  vkWebTest.jarAbsorb(jar2, 'https://login.vk.ru/?act=connect_authorize', {
    headers: {
      getSetCookie: () => [
        'p=ppp; Domain=.login.vk.ru; Path=/; HttpOnly',
        'remixsid6=six; Domain=.vk.com; Path=/; HttpOnly',
        'remixsid=old; Domain=.vk.com; Path=/; Max-Age=0',
        'evil=1; Domain=.evil.com; Path=/',
      ],
    },
  });
  assert.deepEqual(vkWebTest.jarCookies(jar2), {
    p: 'ppp',
    remixsid: '',
    remixsid6: 'six',
    remixnsid: '',
  });
  assert.equal(vkWebTest.jarHeader(jar2, 'https://login.vk.ru/?act=web_token'), 'p=ppp');
  assert.equal(vkWebTest.jarHeader(jar2, 'https://vk.com/'), 'remixsid6=six');

  assert.equal(vkWebTest.hasLoginCookies({ p: 'a', remixsid: '' }), false);
  assert.equal(vkWebTest.hasLoginCookies({ p: 'a', remixsid6: 'b' }), true);

  // connect_authorize may return okay before p/remixsid are issued: the
  // settle loop reloads VK pages and waits up to the deadline for them.
  const jar3 = new Map();
  let calls = 0;
  const settled = await vkWebTest.settleLoginCookies(
    jar3,
    {},
    {
      maxMs: 500,
      pollMs: 10,
      urls: ['https://vk.ru/'],
      fetchPage: async (j, url) => {
        assert.equal(url, 'https://vk.ru/');
        calls++;
        if (calls === 2) {
          vkWebTest.jarAbsorb(j, 'https://login.vk.ru/?act=connect_authorize', {
            headers: {
              getSetCookie: () => [
                'p=late-p; Domain=.login.vk.ru; Path=/; HttpOnly',
                'remixsid=late-sid; Domain=.vk.ru; Path=/; HttpOnly',
              ],
            },
          });
        }
        return null;
      },
    }
  );
  assert.equal(calls, 2);
  assert.equal(settled.p, 'late-p');
  assert.equal(settled.remixsid, 'late-sid');
}

// Code delivery routing: MAX and other VK code methods map to real endpoints.
{
  assert.deepEqual(vkWebTest.otpRoute('max_code'), { key: 'max_code', apiName: 'sendOtpMaxCode', kind: 'code-max' });
  assert.deepEqual(vkWebTest.otpRoute('MAX_CODE'), { key: 'max_code', apiName: 'sendOtpMaxCode', kind: 'code-max' });
  assert.deepEqual(vkWebTest.otpRoute('max_messenger'), { key: 'max_messenger', apiName: 'sendOtpMax', kind: 'max' });
  assert.deepEqual(vkWebTest.otpRoute('official_messenger'), {
    key: 'official_messenger',
    apiName: 'sendOtpOfficialMessenger',
    kind: 'code',
  });
  assert.deepEqual(vkWebTest.otpRoute('email'), { key: 'email', apiName: 'sendOtpEmail', kind: 'code' });
  assert.deepEqual(vkWebTest.otpRoute('telegram'), { key: 'telegram', apiName: 'sendOtpMessenger', kind: 'messenger' });
  assert.deepEqual(vkWebTest.otpRoute('codegen'), { key: 'codegen', apiName: '', kind: 'local' });
  assert.deepEqual(vkWebTest.otpRoute('reserve_code'), { key: 'reserve_code', apiName: '', kind: 'local' });
  assert.equal(vkWebTest.otpRoute('something_else'), null);
  assert.equal(vkWebTest.VK_OTP_LABEL.max_code, 'в MAX');
  assert.equal(vkWebTest.VK_OTP_LABEL.max_messenger, 'в MAX');
}

// Routing/failure modes of /vklogin/web/* and /vklogin/captcha/*.
{
  const getStart = await handle(new Request('https://proxy.test/vklogin/web/start', { method: 'GET' }));
  assert.equal(getStart.status, 405);

  const badStart = await handle(
    new Request('https://proxy.test/vklogin/web/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    })
  );
  assert.equal(badStart.status, 400);

  const missingCaptcha = await handle(
    new Request('https://proxy.test/vklogin/captcha/page?flow=doesnotexist12345')
  );
  assert.equal(missingCaptcha.status, 404);

  const badContinue = await handle(
    new Request('https://proxy.test/vklogin/web/continue', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ flowId: 'missing-flow-id' }),
    })
  );
  assert.equal((await badContinue.json()).state, 'expired');

  const badComplete = await handle(
    new Request('https://proxy.test/vklogin/web/complete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ flowId: 'missing-flow-id', password: 'never-echo-this' }),
    })
  );
  const badCompleteText = await badComplete.text();
  assert.ok(!badCompleteText.includes('never-echo-this'));
  assert.equal(JSON.parse(badCompleteText).state, 'expired');
}

// Client helpers hit the forced server path and keep credentials out of logs.
{
  const logs = [];
  const calls = [];
  const res = await withFetchMock(
    async (url, opts = {}) => {
      calls.push({ url: String(url), opts });
      return jsonResponse({ ok: false, needCaptcha: true, flowId: 'flow1', captchaUrl: 'https://relay.example/api/vklogin/captcha/page?flow=flow1' });
    },
    async () => {
      const api = new Api(() => 'https://relay.example/api', (event, data) => logs.push([event, data]));
      api.setDirectMode(true);
      return api.vkWebLoginStart({ login: '+79990000000' });
    }
  );
  assert.equal(res.needCaptcha, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://relay.example/api/vklogin/web/start');
  assert.equal(calls[0].opts.method, 'POST');
  assert.deepEqual(JSON.parse(calls[0].opts.body), { login: '+79990000000' });
  assert.ok(!JSON.stringify(logs).includes('flow1'));
}

// After OTP/MAX VK marks can_skip_password: the typed password is never
// forwarded to connect_authorize and an empty password is accepted.
{
  const env = { ACCOUNTS: memoryKv() };
  const flowId = 'skip-pass-flow-1';
  await seedFlow(env, flowId, { canSkipPassword: true });
  const bodies = [];
  const mock = async (url, opts = {}) => {
    bodies.push({ url: String(url), body: String(opts.body || '') });
    return jsonResponse({ type: 'error', error_code: 'incorrect_password' });
  };
  const typed = await withFetchMock(mock, () =>
    handle(completeRequest(flowId, 'must-not-be-sent'), env)
  );
  const typedBody = await typed.json();
  assert.equal(typedBody.ok, false);
  assert.equal(typedBody.needPassword, false);
  assert.equal(bodies.length, 1);
  assert.equal(new URLSearchParams(bodies[0].body).get('password'), '');
  assert.ok(!bodies[0].body.includes('must-not-be-sent'));
  assert.ok(!JSON.stringify(typedBody).includes('must-not-be-sent'));

  const empty = await withFetchMock(mock, () => handle(completeRequest(flowId), env));
  const emptyBody = await empty.json();
  assert.equal(emptyBody.ok, false);
  assert.equal(bodies.length, 2);
  assert.equal(new URLSearchParams(bodies[1].body).get('password'), '');
  assert.equal(bodies[1].url.includes('act=connect_authorize'), true);
}

// VK password_bruteforce: explicit Russian error, no password echo, and the
// same flow stops hitting VK after the lockout answer.
{
  const env = { ACCOUNTS: memoryKv() };
  const flowId = 'bruteforce-flow-1';
  await seedFlow(env, flowId, { canSkipPassword: false });
  let calls = 0;
  const locked = await withFetchMock(
    async () => {
      calls++;
      return jsonResponse({
        type: 'error',
        error_code: 'password_bruteforce',
        error_info:
          'Произведено слишком много попыток входа в этот аккаунт по паролю. Воспользуйтесь другим способом входа или попробуйте через несколько часов.',
      });
    },
    () => handle(completeRequest(flowId, 'lockout-secret'), env)
  );
  const lockedBody = await locked.json();
  assert.equal(lockedBody.ok, false);
  assert.equal(lockedBody.errorType, 'password_bruteforce');
  assert.equal(lockedBody.needPassword, false);
  assert.match(lockedBody.error, /заблокировал вход по паролю/);
  assert.ok(!JSON.stringify(lockedBody).includes('lockout-secret'));
  assert.equal(calls, 1);

  const again = await withFetchMock(
    async () => {
      calls++;
      return jsonResponse({});
    },
    () => handle(completeRequest(flowId, 'another-secret'), env)
  );
  const againBody = await again.json();
  assert.equal(againBody.errorType, 'password_bruteforce');
  assert.equal(calls, 1);
}

// Password bruteforce lock must not block the OTP path: a confirmed code
// authenticates the account and connect_authorize is called with empty password.
{
  const env = { ACCOUNTS: memoryKv() };
  const flowId = 'otp-after-bruteforce-1';
  await seedFlow(env, flowId, {
    stage: 'need_code',
    passwordBruteforce: true,
    canSkipPassword: false,
    otp: { method: 'sms', sentAt: Date.now(), codeLength: 6, info: '', maxHash: '' },
  });
  const calls = [];
  const mock = async (url, opts = {}) => {
    const u = String(url);
    calls.push({ u, params: new URLSearchParams(String(opts.body || '')) });
    if (u.includes('ecosystem.checkOtp')) {
      return jsonResponse({ response: { can_skip_password: true } });
    }
    if (u.includes('connect_authorize')) {
      return jsonResponse({ type: 'error', error_code: 'incorrect_password' });
    }
    throw new Error('unexpected ' + u);
  };
  const res = await withFetchMock(mock, () =>
    handle(
      new Request('https://proxy.test/vklogin/web/complete', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ flowId, code: '123456', password: 'typed-secret' }),
      }),
      env
    )
  );
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].u.includes('ecosystem.checkOtp'));
  assert.ok(calls[1].u.includes('connect_authorize'));
  assert.equal(calls[1].params.get('password'), '');
  assert.ok(!calls[1].params.toString().includes('typed-secret'));
  const saved = JSON.parse(await env.ACCOUNTS.get('vkweb:flow:' + flowId));
  assert.equal(saved.passwordBruteforce, false);
  assert.equal(saved.canSkipPassword, true);

  // A flow with the flag set but already canSkipPassword also connects.
  const flowId2 = 'bruteforce-cleared-1';
  await seedFlow(env, flowId2, { passwordBruteforce: true, canSkipPassword: true });
  let connected = 0;
  const res2 = await withFetchMock(
    async (url) => {
      connected++;
      assert.ok(String(url).includes('connect_authorize'));
      return jsonResponse({ type: 'error', error_code: 'incorrect_password' });
    },
    () => handle(completeRequest(flowId2), env)
  );
  const body2 = await res2.json();
  assert.equal(connected, 1);
  assert.equal(body2.ok, false);
  assert.notEqual(body2.errorType, 'password_bruteforce');
}

// Repeated captcha challenges end with captcha_loop instead of an endless poll.
{
  const env = { ACCOUNTS: memoryKv() };
  const connectId = 'captcha-loop-connect';
  await seedFlow(env, connectId, { canSkipPassword: true, connectCaptchaCount: 3 });
  const connect = await withFetchMock(
    async () =>
      jsonResponse({
        type: 'captcha',
        captcha_sid: 'cap-x',
        redirect_uri: 'https://id.vk.ru/captcha?session_token=tok&domain=vk.com',
      }),
    () => handle(completeRequest(connectId, ''), env)
  );
  const connectBody = await connect.json();
  assert.equal(connectBody.ok, false);
  assert.equal(connectBody.errorType, 'captcha_loop');

  const validateId = 'captcha-loop-validate';
  await seedFlow(env, validateId, {
    stage: 'captcha_validate',
    validateCaptchaCount: 3,
    captcha: {
      action: 'validate',
      sid: 'cap-v',
      img: '',
      redirectUri: 'https://id.vk.ru/captcha?session_token=tok2&domain=vk.com',
      ts: '1',
      attempt: '1',
      nonce: 'n1',
      doneToken: 'done-1',
    },
  });
  const validate = await withFetchMock(
    async () =>
      jsonResponse({
        error: {
          error_code: 14,
          error_msg: 'Captcha needed',
          captcha_sid: 'cap-v2',
          redirect_uri: 'https://id.vk.ru/captcha?session_token=tok3&domain=vk.com',
        },
      }),
    () =>
      handle(
        new Request('https://proxy.test/vklogin/web/continue', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ flowId: validateId }),
        }),
        env
      )
  );
  const validateBody = await validate.json();
  assert.equal(validateBody.state, 'error');
  assert.equal(validateBody.errorType, 'captcha_loop');
}

// sendOtp can answer with VK API error 14 (Captcha needed). The flow must
// surface a fresh captcha, then retry the same OTP method with success_token.
{
  const env = { ACCOUNTS: memoryKv() };
  const flowId = 'otp-captcha-flow-1';
  await seedFlow(env, flowId, {
    stage: 'captcha_validate',
    validateCaptchaCount: 1,
    captcha: {
      action: 'validate',
      sid: 'cap-v1',
      img: '',
      redirectUri: 'https://id.vk.ru/captcha?session_token=tok-v1&domain=vk.com',
      ts: '1',
      attempt: '1',
      nonce: 'n-v1',
      doneToken: 'done-v1',
    },
  });
  const calls = [];
  const mock = async (url, opts = {}) => {
    const u = String(url);
    const params = new URLSearchParams(String(opts.body || ''));
    calls.push({ url: u, params });
    if (u.includes('/method/auth.validateAccount')) {
      return jsonResponse({
        response: {
          sid: 'sid-2',
          next_step: { verification_method: 'max_code', has_another_verification_methods: false },
          can_skip_password: false,
        },
      });
    }
    if (u.includes('/method/ecosystem.getVerificationMethods')) {
      return jsonResponse({ response: { methods: [{ name: 'max_code' }] } });
    }
    if (u.includes('/method/ecosystem.sendOtpMaxCode')) {
      if (!params.get('success_token')) {
        return jsonResponse({
          error: {
            error_code: 14,
            error_msg: 'Captcha needed',
            captcha_sid: 'cap-otp-1',
            redirect_uri: 'https://id.vk.ru/captcha?session_token=tok-otp1&domain=vk.com',
          },
        });
      }
      return jsonResponse({ response: { code_length: 6, info: 'MAX' } });
    }
    throw new Error('unexpected URL ' + u);
  };
  const continueReq = () =>
    new Request('https://proxy.test/vklogin/web/continue', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ flowId }),
    });

  const first = await withFetchMock(mock, () => handle(continueReq(), env));
  const firstBody = await first.json();
  assert.equal(firstBody.state, 'captcha_pending');
  assert.equal(firstBody.needCaptcha, true);
  assert.match(firstBody.captchaUrl, /flow=otp-captcha-flow-1/);
  assert.match(firstBody.captchaUrl, /session_token=tok-otp1/);
  assert.match(firstBody.captchaUrl, /n=/);
  const saved = JSON.parse(await env.ACCOUNTS.get('vkweb:flow:' + flowId));
  assert.equal(saved.stage, 'captcha_otp');
  assert.equal(saved.pendingOtpMethod, 'max_code');
  assert.equal(saved.otpCaptchaCount, 1);
  assert.equal(saved.captcha.action, 'otp');

  // Captcha solved: continue retries sendOtpMaxCode with the success token.
  const retryId = 'otp-captcha-flow-2';
  await seedFlow(env, retryId, {
    stage: 'captcha_otp',
    sid: 'sid-2',
    pendingOtpMethod: 'max_code',
    otpCaptchaCount: 1,
    captcha: {
      action: 'otp',
      sid: 'cap-otp-1',
      img: '',
      redirectUri: 'https://id.vk.ru/captcha?session_token=tok-otp1&domain=vk.com',
      ts: '',
      attempt: '',
      nonce: 'n-otp1',
      doneToken: 'done-otp-1',
    },
  });
  calls.length = 0;
  const second = await withFetchMock(mock, () =>
    handle(
      new Request('https://proxy.test/vklogin/web/continue', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ flowId: retryId }),
      }),
      env
    )
  );
  const secondBody = await second.json();
  assert.equal(secondBody.state, 'need_code');
  assert.equal(secondBody.needValidation, true);
  assert.equal(secondBody.validationMethod, 'max_code');
  assert.equal(secondBody.codeLength, 6);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].url.includes('/method/ecosystem.sendOtpMaxCode'));
  assert.equal(calls[0].params.get('success_token'), 'done-otp-1');
  assert.equal(calls[0].params.get('captcha_sid'), null);
  assert.equal(calls[0].params.get('sid'), 'sid-2');
  const after = JSON.parse(await env.ACCOUNTS.get('vkweb:flow:' + retryId));
  assert.equal(after.stage, 'need_code');
  assert.equal(after.otp.method, 'max_code');
  assert.equal(after.captcha, null);
  assert.equal(after.pendingOtpMethod, '');
}

// Solved connect captcha must be retried with success_token only: adding
// captcha_sid with an empty captcha_key makes VK issue the captcha again.
{
  const env = { ACCOUNTS: memoryKv() };
  const flowId = 'connect-captcha-token-1';
  await seedFlow(env, flowId, {
    stage: 'captcha_connect',
    connectCaptchaCount: 1,
    captcha: {
      action: 'connect',
      sid: 'cap-c1',
      img: 'https://vk.ru/captcha.php?sid=cap-c1',
      redirectUri: 'https://id.vk.ru/not_robot_captcha?domain=vk.com&session_token=tok-c1',
      ts: '',
      attempt: '',
      nonce: 'n-c1',
      doneToken: 'smart-token-1',
    },
  });
  const calls = [];
  const res = await withFetchMock(
    async (url, opts = {}) => {
      calls.push({ url: String(url), params: new URLSearchParams(String(opts.body || '')) });
      return jsonResponse({ type: 'error', error_code: 'incorrect_password' });
    },
    () => handle(completeRequest(flowId, 'pw'), env)
  );
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.equal(calls.length, 1);
  const params = calls[0].params;
  assert.equal(params.get('success_token'), 'smart-token-1');
  assert.equal(params.get('captcha_sid'), null);
  assert.equal(params.get('captcha_key'), null);
  assert.equal(params.get('is_sound_captcha'), null);
}

// Regression: slow non-hedged POSTs are not clipped to the 6 s hedged-race
// attempt budget. /vklogin/web/complete can legitimately spend 10+ s settling
// VK cookies and must be allowed to finish on the first base.
{
  const api = new Api(() => 'https://relay.example/api');
  api.rankedBases = () => ['https://relay.example/api', 'https://backup.example/api'];
  api.candidates = () => ['https://relay.example/api', 'https://backup.example/api'];
  const seen = [];
  api._requestBase = (base, path, opts) => {
    seen.push({ base, path, timeoutMs: opts.timeoutMs });
    return Promise.resolve({ ok: true, cookies: { p: 'p1', remixsid: 'r1' } });
  };
  const res = await api.vkWebLoginComplete({ flowId: 'slow-flow', password: 'pw' });
  assert.equal(res.ok, true);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].base, 'https://relay.example/api');
  assert.ok(seen[0].timeoutMs >= 65000, `complete timeout was ${seen[0].timeoutMs}`);
}

// Hedged GET races keep the short per-attempt budget so a blackholed origin
// cannot hold the whole request while a backup is waiting.
{
  const api = new Api(() => 'https://relay.example/api');
  api.rankedBases = () => ['https://relay.example/api', 'https://backup.example/api'];
  api.candidates = () => ['https://relay.example/api', 'https://backup.example/api'];
  const seen = [];
  api._requestBase = (base, path, opts) => {
    seen.push(opts.timeoutMs);
    return Promise.resolve({ ok: true });
  };
  await api.request('/sc/search?q=test');
  assert.ok(seen.length >= 1);
  assert.equal(seen[0], 6000);
}

// Path-mounted self-hosted relay: './api' resolves to the same URL already in
// candidates() and must not be queued as a second base.
{
  const previous = globalThis.location;
  globalThis.location = {
    protocol: 'https:',
    origin: 'https://45.87.245.127.sslip.io',
    href: 'https://45.87.245.127.sslip.io/',
  };
  try {
    const api = new Api(() => 'https://45.87.245.127.sslip.io/api');
    const list = api.candidates();
    assert.equal(
      list.filter((base) => base === 'https://45.87.245.127.sslip.io/api').length,
      1
    );
    assert.ok(!list.includes('./api'));
  } finally {
    if (previous === undefined) delete globalThis.location;
    else globalThis.location = previous;
  }
}

// Passwordless fallback: a flow stuck on need_password can ask VK to send an
// SMS/MAX code instead, and completing that code logs in without a password.
{
  const env = { ACCOUNTS: memoryKv() };
  const flowId = 'otp-button-flow-1';
  await seedFlow(env, flowId, {
    stage: 'need_password',
    nextStep: { verification_method: 'max_code', has_another_verification_methods: true },
  });
  const calls = [];
  const mock = async (url, opts = {}) => {
    const u = String(url);
    const params = new URLSearchParams(String(opts.body || ''));
    calls.push({ u, params });
    if (u.includes('/method/ecosystem.getVerificationMethods')) {
      return jsonResponse({
        response: { methods: [{ name: 'sms' }, { name: 'max_code' }, { name: 'password' }] },
      });
    }
    if (u.includes('/method/ecosystem.sendOtpSms')) {
      return jsonResponse({ response: { code_length: 6, info: '+7 *** ** 12' } });
    }
    throw new Error('unexpected URL ' + u);
  };
  const res = await withFetchMock(mock, () =>
    handle(
      new Request('https://proxy.test/vklogin/web/otp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ flowId }),
      }),
      env
    )
  );
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.equal(body.needValidation, true);
  assert.equal(body.state, 'need_code');
  assert.equal(body.validationMethod, 'sms');
  assert.match(body.error, /код подтверждения/);
  assert.equal(calls.length, 2);
  assert.ok(calls[1].u.includes('/method/ecosystem.sendOtpSms'));
  assert.equal(calls[1].params.get('sid'), 'sid-1');
  const saved = JSON.parse(await env.ACCOUNTS.get('vkweb:flow:' + flowId));
  assert.equal(saved.stage, 'need_code');
  assert.equal(saved.otp.method, 'sms');
}

{
  const env = { ACCOUNTS: memoryKv() };
  const flowId = 'otp-code-complete-1';
  await seedFlow(env, flowId, {
    stage: 'need_code',
    canSkipPassword: false,
    otp: { method: 'sms', sentAt: Date.now(), codeLength: 6, info: '', maxHash: '' },
  });
  const calls = [];
  const mock = async (url, opts = {}) => {
    const u = String(url);
    const params = new URLSearchParams(String(opts.body || ''));
    calls.push({ u, params });
    if (u.includes('ecosystem.checkOtp')) {
      return jsonResponse({ response: { can_skip_password: true } });
    }
    if (u.includes('connect_authorize')) {
      return jsonResponse({ type: 'error', error_code: 'incorrect_password' });
    }
    throw new Error('unexpected ' + u);
  };
  const res = await withFetchMock(mock, () =>
    handle(
      new Request('https://proxy.test/vklogin/web/complete', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ flowId, code: '123456', password: 'typed-secret' }),
      }),
      env
    )
  );
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].u.includes('ecosystem.checkOtp'));
  assert.equal(calls[0].params.get('code'), '123456');
  assert.equal(calls[0].params.get('verification_method'), 'sms');
  assert.ok(calls[1].u.includes('connect_authorize'));
  assert.equal(calls[1].params.get('password'), '');
  assert.ok(!calls[1].params.toString().includes('typed-secret'));

  // Client wrapper posts to the new endpoint without touching credentials.
  const seen = [];
  const apiRes = await withFetchMock(
    async (url, opts = {}) => {
      seen.push({ url: String(url), opts });
      return jsonResponse({ ok: false, needValidation: true, state: 'need_code' });
    },
    async () => {
      const api = new Api(() => 'https://relay.example/api');
      api.setDirectMode(true);
      return api.vkWebLoginOtp({ flowId: 'flow-otp', method: 'sms' });
    }
  );
  assert.equal(apiRes.state, 'need_code');
  assert.equal(seen[0].url, 'https://relay.example/api/vklogin/web/otp');
  assert.equal(seen[0].opts.method, 'POST');
  assert.deepEqual(JSON.parse(seen[0].opts.body), { flowId: 'flow-otp', method: 'sms' });
}

// QR login: start mints an anonymous code; poll maps VK status codes.
function seedQrFlow(env, id, patch = {}) {
  return seedFlow(env, id, {
    kind: 'qr',
    stage: 'qr_waiting',
    appId: '7934655',
    anonymousToken: 'anon-qr',
    authHash: 'qr-hash',
    authId: 'qr-id',
    authUrl: 'https://qr.vk.ru/ca?q=test',
    qrExpiresAt: Date.now() + 180000,
    qr: {
      loginHost: 'login.vk.ru',
      redirectUri: 'https://m.vk.ru/login',
      redirectState: '',
      skipPayload: true,
      modeRedirectPost: true,
      oauthResponseType: 'silent_token',
      oauthForceHash: 0,
      vkidOauthHash: '',
      migratedFlow: 0,
      oauth2Enabled: false,
    },
    ...patch,
  });
}

function cookieResponse(data, cookies, status = 200, extraHeaders = {}) {
  const headers = new Headers({ 'content-type': 'application/json', ...extraHeaders });
  for (const c of cookies) headers.append('set-cookie', c);
  return new Response(JSON.stringify(data), { status, headers });
}

{
  const env = { ACCOUNTS: memoryKv() };
  const calls = [];
  const init = {
    auth: { host_app_id: '7934655', anonymous_token: 'anon-from-init', access_token: '' },
    data: {
      uuid: 'uuid-qr-init',
      settings: {
        redirect: { uri: 'https://m.vk.ru/login', state: '', skip_payload: true },
        mode_redirect_post: true,
      },
      oauth: { response_type: 'silent_token', scope: 0, force_hash: false, hashes: { vkid_oauth_hash: 'h1' } },
      app: { authorize_using_oauth_process: false, qr_code_auth: { enabled: true } },
      oauth2: { enabled: false },
    },
    hosts: { login: 'login.vk.ru' },
  };
  let authStatus = 0;
  let checkCalls = 0;
  let validateStatus = 0;
  let lastValidationCode = '';
  const mock = async (url, opts = {}) => {
    const u = String(url);
    calls.push({ u, opts });
    if (u.startsWith('https://id.vk.ru/auth?')) {
      assert.ok(u.includes('redirect_uri=https%3A%2F%2Fm.vk.ru%2Flogin'));
      return new Response(`<html><script>window.init = ${JSON.stringify(init)};</script></html>`, {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }
    if (u.includes('auth.getAuthCode')) {
      const body = new URLSearchParams(String(opts.body || ''));
      assert.equal(body.get('anonymous_token'), 'anon-from-init');
      assert.equal(body.get('auth_code_flow'), '0');
      return jsonResponse({
        response: {
          auth_id: 'qr-auth-id',
          auth_hash: 'qr-auth-hash',
          auth_url: 'https://qr.vk.ru/ca?q=live',
          expires_in: Math.floor(Date.now() / 1000) + 600,
        },
      });
    }
    if (u.includes('auth.checkAuthCode')) {
      checkCalls++;
      const body = new URLSearchParams(String(opts.body || ''));
      assert.equal(body.get('auth_hash'), 'qr-hash');
      assert.equal(body.get('web_auth'), '1');
      assert.equal(body.get('anonymous_token'), 'anon-qr');
      const response = { status: authStatus, expires_in: 1800 };
      if (authStatus === 2) response.super_app_token = 'super-qr';
      return jsonResponse({ response });
    }
    if (u.includes('auth.validateAuthCode')) {
      const body = new URLSearchParams(String(opts.body || ''));
      assert.equal(body.get('auth_hash'), 'qr-hash');
      assert.equal(body.get('anonymous_token'), 'anon-qr');
      lastValidationCode = body.get('validation_code');
      return jsonResponse({ response: { status: validateStatus } });
    }
    throw new Error('unexpected ' + u);
  };
  const pollQr = (id) =>
    handle(
      new Request('https://proxy.test/vklogin/qr/poll', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ flowId: id }),
      }),
      env
    );

  const started = await withFetchMock(mock, () =>
    handle(new Request('https://proxy.test/vklogin/qr/start', { method: 'POST', body: '{}' }), env)
  );
  const startBody = await started.json();
  assert.equal(startBody.ok, true);
  assert.equal(startBody.qrUrl, 'https://qr.vk.ru/ca?q=live');
  assert.ok(startBody.flowId);
  assert.ok(startBody.expiresInMs > 0 && startBody.expiresInMs <= 15 * 60 * 1000);
  const saved = JSON.parse(await env.ACCOUNTS.get('vkweb:flow:' + startBody.flowId));
  assert.equal(saved.kind, 'qr');
  assert.equal(saved.stage, 'qr_waiting');
  assert.equal(saved.authHash, 'qr-auth-hash');
  assert.equal(saved.qr.skipPayload, true);
  assert.equal(saved.qr.modeRedirectPost, true);
  assert.equal(saved.qr.oauthResponseType, 'silent_token');
  assert.equal(saved.qr.vkidOauthHash, 'h1');

  await seedQrFlow(env, 'qr-map');
  authStatus = 0;
  const waiting = await withFetchMock(mock, () => pollQr('qr-map'));
  const waitingBody = await waiting.json();
  assert.equal(waitingBody.ok, true);
  assert.equal(waitingBody.state, 'waiting');

  authStatus = 1;
  const scanned = await withFetchMock(mock, () => pollQr('qr-map'));
  const scannedBody = await scanned.json();
  assert.equal(scannedBody.ok, true);
  assert.equal(scannedBody.state, 'scanned');
  const scannedFlow = JSON.parse(await env.ACCOUNTS.get('vkweb:flow:qr-map'));
  assert.equal(scannedFlow.stage, 'qr_scanned');

  authStatus = 3;
  const declined = await withFetchMock(mock, () => pollQr('qr-map'));
  const declinedBody = await declined.json();
  assert.equal(declinedBody.ok, false);
  assert.equal(declinedBody.state, 'declined');
  assert.equal(await env.ACCOUNTS.get('vkweb:flow:qr-map'), null);
  const afterDecline = await withFetchMock(mock, () => pollQr('qr-map'));
  assert.equal((await afterDecline.json()).state, 'expired');

  await seedQrFlow(env, 'qr-otp');
  authStatus = 5;
  const otp = await withFetchMock(mock, () => pollQr('qr-otp'));
  const otpBody = await otp.json();
  assert.equal(otpBody.ok, false);
  assert.equal(otpBody.state, 'need_otp');
  assert.equal(otpBody.needOtp, true);
  const otpFlow = JSON.parse(await env.ACCOUNTS.get('vkweb:flow:qr-otp'));
  assert.equal(otpFlow.stage, 'qr_need_otp');
  assert.equal(otpFlow.authHash, 'qr-hash');

  const validateQr = (id, code) =>
    handle(
      new Request('https://proxy.test/vklogin/qr/validate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ flowId: id, code }),
      }),
      env
    );
  validateStatus = 1;
  const badCode = await withFetchMock(mock, () => validateQr('qr-otp', '111 222'));
  const badCodeBody = await badCode.json();
  assert.equal(badCodeBody.ok, false);
  assert.equal(badCodeBody.state, 'otp_incorrect');
  assert.equal(lastValidationCode, '111222');
  assert.ok(await env.ACCOUNTS.get('vkweb:flow:qr-otp'));
  validateStatus = 0;
  const goodCode = await withFetchMock(mock, () => validateQr('qr-otp', '123456'));
  const goodCodeBody = await goodCode.json();
  assert.equal(goodCodeBody.ok, true);
  assert.equal(goodCodeBody.state, 'otp_accepted');
  assert.equal(lastValidationCode, '123456');
  const acceptedFlow = JSON.parse(await env.ACCOUNTS.get('vkweb:flow:qr-otp'));
  assert.equal(acceptedFlow.stage, 'qr_otp_ok');
  // VK can keep returning NEED_OTP briefly after the code was accepted.
  const stillOtp = await withFetchMock(mock, () => pollQr('qr-otp'));
  const stillOtpBody = await stillOtp.json();
  assert.equal(stillOtpBody.ok, true);
  assert.equal(stillOtpBody.state, 'scanned');
  validateStatus = 2;
  const sessionGone = await withFetchMock(mock, () => validateQr('qr-otp', '123456'));
  assert.equal((await sessionGone.json()).state, 'expired');
  assert.equal(await env.ACCOUNTS.get('vkweb:flow:qr-otp'), null);

  await seedQrFlow(env, 'qr-expired', { qrExpiresAt: Date.now() - 10000 });
  const before = checkCalls;
  const expired = await withFetchMock(mock, () => pollQr('qr-expired'));
  const expiredBody = await expired.json();
  assert.equal(expiredBody.ok, false);
  assert.equal(expiredBody.state, 'expired');
  assert.equal(checkCalls, before);

  const missing = await pollQr('no-such-qr-flow');
  assert.equal((await missing.json()).state, 'expired');
}

// QR approved: super_app_token -> connect_code_auth -> empty form POST to
// redirect_uri -> p/remixsid cookies -> web_token -> users.get.
{
  const env = { ACCOUNTS: memoryKv() };
  await seedQrFlow(env, 'qr-approve');
  const calls = [];
  let connectBody = null;
  const mock = async (url, opts = {}) => {
    const u = String(url);
    calls.push({ u, opts });
    if (u.includes('auth.checkAuthCode')) {
      return jsonResponse({
        response: { status: 2, super_app_token: 'super-qr', phone: '+79990000000', provider_app_id: '7934655' },
      });
    }
    if (u === 'https://login.vk.ru/?act=connect_code_auth') {
      connectBody = new URLSearchParams(String(opts.body || ''));
      return jsonResponse({
        type: 'okay',
        access_token: 'vkid-access',
        response_type: 'AUTH_TOKEN',
        auth_info: { user: { first_name: 'Ivan', last_name: 'QR' } },
        ext_id: '',
        next_step_url: '',
      });
    }
    if (u === 'https://m.vk.ru/login') {
      assert.equal(opts.method, 'POST');
      assert.equal(String(opts.body || ''), '');
      return cookieResponse(
        '',
        ['p=p-qr; Path=/; Domain=.vk.ru', 'remixsid=remix-qr; Path=/; Domain=.vk.ru'],
        302,
        { location: 'https://m.vk.ru/' }
      );
    }
    if (u === 'https://login.vk.ru/?act=web_token') {
      return jsonResponse({ type: 'okay', data: { access_token: 'web-token-qr', expires: 3600 } });
    }
    if (u.startsWith('https://api.vk.ru/method/users.get')) {
      return jsonResponse({ response: [{ id: 42, first_name: 'Ivan', last_name: 'QR' }] });
    }
    throw new Error('unexpected ' + u);
  };
  const res = await withFetchMock(mock, () =>
    handle(
      new Request('https://proxy.test/vklogin/qr/poll', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ flowId: 'qr-approve' }),
      }),
      env
    )
  );
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.deepEqual(body.cookies, {
    p: 'p-qr',
    remixsid: 'remix-qr',
    remixsid6: '',
    remixnsid: '',
  });
  assert.equal(body.userId, '42');
  assert.equal(body.name, 'Ivan QR');
  assert.equal(await env.ACCOUNTS.get('vkweb:flow:qr-approve'), null);
  assert.equal(connectBody.get('token'), 'super-qr');
  assert.equal(connectBody.get('uuid'), 'uuid-1');
  assert.equal(connectBody.get('app_id'), '7934655');
  assert.equal(connectBody.get('version'), '1');
  assert.equal(connectBody.get('oauth_version'), '');
  assert.equal(connectBody.get('oauth_response_type'), 'silent_token');
  assert.equal(connectBody.get('is_oauth_migrated_flow'), '0');
  assert.equal(connectBody.get('oauth_force_hash'), '0');
  assert.equal(connectBody.get('oauth_state'), '');
  assert.equal(connectBody.get('to'), Buffer.from('https://m.vk.ru/login').toString('base64'));
  const connectCall = calls.find((c) => c.u.includes('connect_code_auth'));
  assert.equal(connectCall.opts.method, 'POST');
}

// QR approved with next_step_url: hidden form POSTs to next_step_url, follows
// a 302 as GET, and lands on m.vk.ru where the session cookies are issued.
{
  const env = { ACCOUNTS: memoryKv() };
  await seedQrFlow(env, 'qr-next-step');
  const hops = [];
  const mock = async (url, opts = {}) => {
    const u = String(url);
    hops.push({ u, method: opts.method || 'GET', body: String(opts.body || '') });
    if (u.includes('auth.checkAuthCode')) {
      return jsonResponse({ response: { status: 2, super_app_token: 'super-next' } });
    }
    if (u === 'https://login.vk.ru/?act=connect_code_auth') {
      return jsonResponse({
        type: 'okay',
        access_token: 'vkid-access-2',
        response_type: 'AUTH_TOKEN',
        auth_info: { user: { first_name: 'Petr', last_name: 'Step' } },
        next_step_url: 'https://id.vk.ru/step?x=1',
      });
    }
    if (u === 'https://id.vk.ru/step?x=1') {
      return new Response('', { status: 302, headers: { location: 'https://m.vk.ru/login?from=qr' } });
    }
    if (u === 'https://m.vk.ru/login?from=qr') {
      return cookieResponse(
        '',
        ['p=p-next; Path=/; Domain=.vk.ru', 'remixsid=remix-next; Path=/; Domain=.vk.ru'],
        200,
        { 'content-type': 'text/html' }
      );
    }
    if (u === 'https://login.vk.ru/?act=web_token') {
      return jsonResponse({ type: 'okay', data: { access_token: 'web-token-next', expires: 3600 } });
    }
    if (u.startsWith('https://api.vk.ru/method/users.get')) {
      return jsonResponse({ response: [{ id: 77, first_name: 'Petr', last_name: 'Step' }] });
    }
    throw new Error('unexpected ' + u);
  };
  const res = await withFetchMock(mock, () =>
    handle(
      new Request('https://proxy.test/vklogin/qr/poll', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ flowId: 'qr-next-step' }),
      }),
      env
    )
  );
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.cookies.p, 'p-next');
  assert.equal(body.cookies.remixsid, 'remix-next');
  assert.equal(body.userId, '77');
  const stepCall = hops.find((h) => h.u === 'https://id.vk.ru/step?x=1');
  assert.equal(stepCall.method, 'POST');
  assert.equal(stepCall.body, '');
  const loginCall = hops.find((h) => h.u === 'https://m.vk.ru/login?from=qr');
  assert.equal(loginCall.method, 'GET');
  assert.ok(!hops.some((h) => h.u === 'https://m.vk.ru/login'));
}

// QR client helpers hit /vklogin/qr/start and /vklogin/qr/poll directly.
{
  const calls = [];
  const api = new Api(() => 'https://relay.example/api');
  api.setDirectMode(true);
  const started = await withFetchMock(
    async (url, opts = {}) => {
      calls.push({ url: String(url), opts });
      return jsonResponse({ ok: true, flowId: 'qr-flow', qrUrl: 'https://qr.vk.ru/ca?q=x', expiresInMs: 60000 });
    },
    () => api.vkLoginQrStart()
  );
  assert.equal(started.flowId, 'qr-flow');
  assert.equal(calls[0].url, 'https://relay.example/api/vklogin/qr/start');
  assert.equal(calls[0].opts.method, 'POST');
  assert.deepEqual(JSON.parse(calls[0].opts.body), {});

  const polled = await withFetchMock(
    async (url, opts = {}) => {
      calls.push({ url: String(url), opts });
      return jsonResponse({ ok: true, state: 'scanned' });
    },
    () => api.vkLoginQrPoll({ flowId: 'qr-flow' })
  );
  assert.equal(polled.state, 'scanned');
  assert.equal(calls[1].url, 'https://relay.example/api/vklogin/qr/poll');
  assert.equal(calls[1].opts.method, 'POST');
  assert.deepEqual(JSON.parse(calls[1].opts.body), { flowId: 'qr-flow' });

  const validated = await withFetchMock(
    async (url, opts = {}) => {
      calls.push({ url: String(url), opts });
      return jsonResponse({ ok: true, state: 'otp_accepted' });
    },
    () => api.vkLoginQrValidate({ flowId: 'qr-flow', code: '123456' })
  );
  assert.equal(validated.state, 'otp_accepted');
  assert.equal(calls[2].url, 'https://relay.example/api/vklogin/qr/validate');
  assert.equal(calls[2].opts.method, 'POST');
  assert.deepEqual(JSON.parse(calls[2].opts.body), { flowId: 'qr-flow', code: '123456' });
}

console.log('vk-login.test.mjs: PASS');
