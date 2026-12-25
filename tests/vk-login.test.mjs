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
      const start = await post('/vklogin/start', { login: 'legacy@example.com', state: '' });
      assert.equal(start.status, 200);
      assert.equal(start.body.challenge.type, 'password');
      assert.ok(start.body.challenge.state);
      const authCall = calls[0];
      assert.match(authCall.url, /app_id=7913379/);
      const validateCall = calls[1];
      const vp = new URLSearchParams(validateCall.body);
      assert.equal(vp.get('login'), 'legacy@example.com');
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
      assert.equal(pp.get('username'), 'legacy@example.com');
      assert.equal(pp.get('password'), 'hunter2');
      assert.equal(pp.get('sid'), 'SID1');
      assert.equal(pp.get('auth_token'), 'AT1');
      assert.equal(pp.get('app_id'), '7913379');
      assert.equal(pp.get('uuid'), 'uuid1234567');
      assert.equal(pp.get('version'), '1');
      assert.equal(pp.get('save_user'), '1');
      assert.equal(pp.get('service_group'), '');
      assert.equal(pp.get('agreement_hash'), '');
      assert.equal(pp.get('oauth_version'), '');
      assert.equal(pp.get('oauth_force_hash'), '0');
      assert.equal(pp.get('is_registration'), '0');
      assert.equal(pp.get('oauth_response_type'), 'silent_token');
      assert.equal(pp.get('vkid_oauth_hash'), '');
      assert.equal(pp.get('is_oauth_migrated_flow'), '0');
      assert.equal(pp.get('oauth_state'), '');
      assert.equal(pp.get('to'), 'aHR0cHM6Ly92ay5jb20vZmVlZA==');
      assert.match(pwCall.opts.headers.cookie, /remixstid=stid1/);
    }
  );
}

// connect_authorize answers with a redirect whose hop sets the session
// cookies: manual redirect keeps Set-Cookie, the followed GET carries the jar,
// and an HTML final hop still completes with the captured cookies.
{
  const calls = [];
  await withFetchMock(
    async (url, opts) => {
      const u = String(url);
      calls.push({ url: u, opts });
      if (u.startsWith('https://id.vk.ru/auth?')) return authPage();
      if (u.includes('/method/auth.validateAccount')) {
        return jsonResponse({ response: { sid: 'SIDR', next_step: { verification_method: 'password' } } });
      }
      if (u === 'https://login.vk.ru/?act=connect_authorize') {
        const headers = new Headers({ location: 'https://vk.com/feed' });
        headers.append('set-cookie', 'p=PR; Path=/; Domain=.vk.ru; HttpOnly');
        headers.append('set-cookie', 'remixsid=RR; Path=/; Domain=.vk.ru; HttpOnly');
        return new Response(null, { status: 302, headers });
      }
      if (u === 'https://vk.com/feed') {
        return new Response('<html>feed</html>', {
          status: 200,
          headers: { 'content-type': 'text/html', 'set-cookie': 'remixnsid=NR; Path=/' },
        });
      }
      throw new Error('unexpected ' + u);
    },
    async () => {
      const start = await post('/vklogin/start', { login: 'legacy@example.com', state: '' });
      const pw = await post('/vklogin/password', {
        state: start.body.challenge.state,
        password: 'hunter2',
      });
      assert.equal(pw.status, 200);
      assert.equal(pw.body.ok, true);
      assert.deepEqual(pw.body.cookies, { p: 'PR', remixsid: 'RR', remixnsid: 'NR' });
      const authCall = calls.find((c) => c.url === 'https://login.vk.ru/?act=connect_authorize');
      assert.equal(authCall.opts.redirect, 'manual');
      const feedCall = calls.find((c) => c.url === 'https://vk.com/feed');
      assert.equal(feedCall.opts.method, 'GET');
      assert.equal(feedCall.opts.body, undefined);
      assert.match(feedCall.opts.headers.cookie, /p=PR/);
      assert.match(feedCall.opts.headers.cookie, /remixsid=RR/);
    }
  );
}

// response_type auth_token without p/remixsid names the step and cookie names
{
  await withFetchMock(
    async (url) => {
      const u = String(url);
      if (u.startsWith('https://id.vk.ru/auth?')) return authPage();
      if (u.includes('/method/auth.validateAccount')) {
        return jsonResponse({ response: { sid: 'SIDE', next_step: { verification_method: 'password' } } });
      }
      if (u === 'https://login.vk.ru/?act=connect_authorize') {
        return jsonResponse({ type: 'okay', data: { response_type: 'auth_token', user_id: 5 } });
      }
      throw new Error('unexpected ' + u);
    },
    async () => {
      const start = await post('/vklogin/start', { login: 'legacy@example.com', state: '' });
      const pw = await post('/vklogin/password', { state: start.body.challenge.state, password: 'pw' });
      assert.equal(pw.status, 400);
      assert.match(pw.body.error, /не выдал cookies сессии/);
      assert.match(pw.body.error, /auth_token/);
      assert.match(pw.body.error, /remixstid/);
    }
  );
}

// sign_in_agreement_required: retry connect_authorize once with agreement_hash
// and additional_sign_up_agreement_showed, then finish with cookies
{
  const bodies = [];
  await withFetchMock(
    async (url, opts) => {
      const u = String(url);
      if (u.startsWith('https://id.vk.ru/auth?')) return authPage();
      if (u.includes('/method/auth.validateAccount')) {
        return jsonResponse({ response: { sid: 'SIDA0', next_step: { verification_method: 'password' } } });
      }
      if (u === 'https://login.vk.ru/?act=connect_authorize') {
        bodies.push(new URLSearchParams(String(opts.body)));
        if (bodies.length === 1) {
          return jsonResponse({
            type: 'okay',
            data: { response_type: 'sign_in_agreement_required', sid: 'SIDA', agreement_hash: 'AGHASH' },
          });
        }
        return jsonResponse(
          { type: 'okay', data: { response_type: 'auth_token', user_id: 99 } },
          200,
          ['p=PA; Path=/', 'remixsid=RA; Path=/']
        );
      }
      throw new Error('unexpected ' + u);
    },
    async () => {
      const start = await post('/vklogin/start', { login: 'legacy@example.com', state: '' });
      const pw = await post('/vklogin/password', { state: start.body.challenge.state, password: 'pw' });
      assert.equal(pw.status, 200);
      assert.equal(pw.body.ok, true);
      assert.deepEqual(pw.body.cookies, { p: 'PA', remixsid: 'RA', remixnsid: '' });
      assert.equal(bodies.length, 2);
      assert.equal(bodies[0].get('agreement_hash'), '');
      assert.equal(bodies[0].get('additional_sign_up_agreement_showed'), null);
      assert.equal(bodies[1].get('sid'), 'SIDA');
      assert.equal(bodies[1].get('agreement_hash'), 'AGHASH');
      assert.equal(bodies[1].get('additional_sign_up_agreement_showed'), 'true');
    }
  );
}

// need_validate after password: update sid, send OTP via validate_info method,
// return otp challenge; the following /vklogin/otp uses the new sid
{
  const calls = [];
  await withFetchMock(
    async (url, opts) => {
      const u = String(url);
      const body = opts.body ? String(opts.body) : '';
      calls.push({ url: u, body });
      if (u.startsWith('https://id.vk.ru/auth?')) return authPage();
      if (u.includes('/method/auth.validateAccount')) {
        return jsonResponse({ response: { sid: 'SIDP', next_step: { verification_method: 'password' } } });
      }
      if (u === 'https://login.vk.ru/?act=connect_authorize') {
        return jsonResponse({
          type: 'okay',
          data: {
            response_type: 'need_validate',
            validate_info: { sid: 'SIDNEXT', next_step: { verification_method: 'push' } },
            send_otp_info: { timeout: 30 },
          },
        });
      }
      if (u.includes('/method/ecosystem.getVerificationMethods')) {
        return jsonResponse({ response: { methods: [{ name: 'push', can_fallback: true }] } });
      }
      if (u.includes('/method/ecosystem.sendOtpPush')) return jsonResponse({ response: {} });
      if (u.includes('/method/ecosystem.checkOtp')) {
        return jsonResponse({ response: { sid: 'SIDAFTER', next_step: 'show_without_password' } });
      }
      throw new Error('unexpected ' + u);
    },
    async () => {
      const start = await post('/vklogin/start', { login: 'legacy@example.com', state: '' });
      const pw = await post('/vklogin/password', { state: start.body.challenge.state, password: 'secret' });
      assert.equal(pw.status, 200);
      assert.equal(pw.body.challenge.type, 'otp');
      assert.equal(pw.body.challenge.method, 'push');
      const sendPush = calls.find((c) => c.url.includes('ecosystem.sendOtpPush'));
      assert.equal(new URLSearchParams(sendPush.body).get('sid'), 'SIDNEXT');
      assert.equal(new URLSearchParams(sendPush.body).get('anonymous_token'), 'AN1');
      const otp = await post('/vklogin/otp', { state: pw.body.challenge.state, code: '123456' });
      assert.equal(otp.status, 200);
      assert.equal(otp.body.challenge.type, 'password');
      assert.equal(otp.body.challenge.canSkipPassword, true);
      const check = calls.find((c) => c.url.includes('ecosystem.checkOtp'));
      assert.equal(new URLSearchParams(check.body).get('sid'), 'SIDNEXT');
    }
  );
}

// captcha on the OTP send triggered by need_validate repeats only sendOtp
{
  const calls = [];
  let sendCount = 0;
  await withFetchMock(
    async (url, opts) => {
      const u = String(url);
      calls.push({ url: u, body: opts.body ? String(opts.body) : '' });
      if (u.startsWith('https://id.vk.ru/auth?')) return authPage();
      if (u.includes('/method/auth.validateAccount')) {
        return jsonResponse({ response: { sid: 'SIDQ', next_step: { verification_method: 'password' } } });
      }
      if (u === 'https://login.vk.ru/?act=connect_authorize') {
        return jsonResponse({
          type: 'okay',
          data: { response_type: 'need_validate', validate_info: { sid: 'SIDQ2', next_step: { verification_method: 'push' } } },
        });
      }
      if (u.includes('/method/ecosystem.getVerificationMethods')) {
        return jsonResponse({ response: { methods: [{ name: 'push', can_fallback: true }] } });
      }
      if (u.includes('/method/ecosystem.sendOtpPush')) {
        sendCount++;
        if (sendCount === 1) {
          return jsonResponse({
            error: {
              error_code: 14,
              error_msg: 'Captcha needed',
              redirect_uri: 'https://id.vk.ru/not_robot_captcha?domain=vk.com&session_token=PCAP',
              remixstlid: 'RLP',
              captcha_sid: 'CSP',
              captcha_ts: 1798200005,
              captcha_attempt: 1,
            },
          });
        }
        return jsonResponse({ response: {} });
      }
      throw new Error('unexpected ' + u);
    },
    async () => {
      const start = await post('/vklogin/start', { login: 'legacy@example.com', state: '' });
      const first = await post('/vklogin/password', { state: start.body.challenge.state, password: 'secret' });
      assert.equal(first.status, 200);
      assert.equal(first.body.challenge.type, 'captcha');
      assert.equal(first.body.challenge.stage, 'password');
      assert.equal(first.body.challenge.remixstlid, 'RLP');
      const second = await post('/vklogin/password', {
        state: first.body.challenge.state,
        password: 'secret',
        successToken: 'OKTOKEN',
        remixstlid: 'RLP',
        captchaSid: 'CSP',
        captchaTs: '1798200005',
        captchaAttempt: '1',
      });
      assert.equal(second.status, 200);
      assert.equal(second.body.challenge.type, 'otp');
      assert.equal(sendCount, 2);
      assert.equal(calls.filter((c) => c.url === 'https://login.vk.ru/?act=connect_authorize').length, 1);
      const sends = calls.filter((c) => c.url.includes('ecosystem.sendOtpPush'));
      const rp = new URLSearchParams(sends[1].body);
      assert.equal(rp.get('success_token'), 'OKTOKEN');
      assert.equal(rp.get('sid'), 'SIDQ2');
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
      const start = await post('/vklogin/start', { login: 'legacy@example.com', state: '' });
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
      const first = await post('/vklogin/start', { login: 'legacy@example.com', state: '' });
      assert.equal(first.body.challenge.type, 'captcha');
      assert.equal(first.body.challenge.stage, 'validate');
      assert.equal(first.body.challenge.redirectUri, 'https://id.vk.ru/not_robot_captcha?domain=vk.com&session_token=CAP');
      assert.equal(first.body.challenge.remixstlid, 'RLS1');
      assert.equal(first.body.challenge.captchaSid, 'CAPSID1');
      assert.equal(first.body.challenge.captchaTs, '1798200001.5');
      assert.equal(first.body.challenge.captchaAttempt, '1');

      const second = await post('/vklogin/start', {
        login: 'legacy@example.com',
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

// captcha solved on validateAccount -> next_step sms: the sendOtpSms call must
// NOT replay the spent success_token/captcha_* fields (VK answers 8 Invalid
// request); it sends the fresh sid and returns the OTP challenge
{
  const calls = [];
  let validateCount = 0;
  await withFetchMock(
    async (url, opts) => {
      const u = String(url);
      calls.push({ url: u, body: opts.body ? String(opts.body) : '' });
      if (u.startsWith('https://id.vk.ru/auth?')) return authPage();
      if (u.includes('/method/auth.validateAccount')) {
        validateCount++;
        if (validateCount === 1) {
          return jsonResponse({
            error: {
              error_code: 14,
              error_msg: 'Captcha needed',
              redirect_uri: 'https://id.vk.ru/not_robot_captcha?domain=vk.com&session_token=CAP2',
              remixstlid: 'RLS2',
              captcha_sid: 'CAPSID2',
              captcha_ts: 1798200003,
              captcha_attempt: 1,
            },
          });
        }
        return jsonResponse({ response: { sid: 'SIDCAP', next_step: { verification_method: 'sms' } } });
      }
      if (u.includes('/method/ecosystem.getVerificationMethods')) {
        return jsonResponse({ response: { methods: [{ name: 'sms', can_fallback: true }] } });
      }
      if (u.includes('/method/ecosystem.sendOtpSms')) {
        return jsonResponse({ response: { status: 'ok' } });
      }
      throw new Error('unexpected ' + u);
    },
    async () => {
      const first = await post('/vklogin/start', { login: 'legacy@example.com', state: '' });
      assert.equal(first.body.challenge.type, 'captcha');
      const second = await post('/vklogin/start', {
        login: 'legacy@example.com',
        state: first.body.challenge.state,
        successToken: 'SPENT-TOKEN',
        remixstlid: 'RLS2',
        captchaSid: 'CAPSID2',
        captchaTs: '1798200003',
        captchaAttempt: '1',
      });
      assert.equal(second.status, 200);
      assert.equal(second.body.challenge.type, 'otp');
      assert.equal(second.body.challenge.method, 'sms');
      const validateCalls = calls.filter((c) => c.url.includes('/method/auth.validateAccount'));
      assert.equal(validateCalls.length, 2);
      const retryValidate = new URLSearchParams(validateCalls[1].body);
      assert.equal(retryValidate.get('success_token'), 'SPENT-TOKEN');
      const smsCalls = calls.filter((c) => c.url.includes('ecosystem.sendOtpSms'));
      assert.equal(smsCalls.length, 1);
      const sp = new URLSearchParams(smsCalls[0].body);
      assert.equal(sp.get('sid'), 'SIDCAP');
      assert.equal(sp.get('success_token'), null);
      assert.equal(sp.get('captcha_sid'), null);
      assert.equal(sp.get('captcha_ts'), null);
      assert.equal(sp.get('captcha_attempt'), null);
      assert.equal(sp.get('remixstlid'), null);
      assert.equal(sp.get('captcha_key'), null);
      assert.equal(sp.get('anonymous_token'), 'AN1');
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
        return jsonResponse({ response: { methods: [{ name: 'push', can_fallback: false }, { name: 'email', can_fallback: true, timeout: 5 }] } });
      }
      if (u.includes('/method/ecosystem.sendOtpPush')) {
        return jsonResponse({ response: { status: 'ok' } });
      }
      if (u.includes('/method/ecosystem.checkOtp')) {
        return jsonResponse({ response: { sid: 'SID2', can_skip_password: false, next_step: 'show_with_password' } });
      }
      throw new Error('unexpected ' + u);
    },
    async () => {
      const start = await post('/vklogin/start', { login: 'legacy@example.com', state: '' });
      assert.equal(start.body.challenge.type, 'otp');
      assert.equal(start.body.challenge.method, 'push');
      assert.deepEqual(start.body.challenge.methods, [
        { name: 'push', canFallback: false, timeout: 0 },
        { name: 'email', canFallback: true, timeout: 5 },
      ]);
      assert.ok(calls.some((c) => c.url.includes('ecosystem.sendOtpPush')));

      const validateCall = calls.find((c) => c.url.includes('/method/auth.validateAccount'));
      const validateUrl = new URL(validateCall.url);
      assert.equal(validateUrl.searchParams.get('v'), '5.280');
      assert.equal(validateUrl.searchParams.get('client_id'), '7913379');
      const vp = new URLSearchParams(validateCall.body);
      assert.equal(vp.get('v'), null);
      assert.equal(vp.get('client_id'), '7913379');
      assert.equal(vp.get('anonymous_token'), 'AN1');
      assert.equal(vp.get('auth_token'), 'AT1');
      assert.equal(vp.get('is_edu_flow'), '0');
      assert.equal(vp.get('access_token'), '');
      assert.equal(vp.get('super_app_token'), '');
      assert.equal(vp.get('service_group'), '');
      assert.match(validateCall.body, /(^|&)access_token=(&|$)/);
      assert.match(validateCall.body, /(^|&)service_group=(&|$)/);
      assert.match(vp.get('supported_ways'), /official_messenger/);
      assert.doesNotMatch(vp.get('supported_ways'), /passkey/);

      const sendPush = calls.find((c) => c.url.includes('ecosystem.sendOtpPush'));
      const sendPushUrl = new URL(sendPush.url);
      assert.equal(sendPushUrl.searchParams.get('v'), '5.280');
      assert.equal(sendPushUrl.searchParams.get('client_id'), '7913379');
      const sp = new URLSearchParams(sendPush.body);
      assert.equal(sp.get('v'), null);
      assert.equal(sp.get('client_id'), null);
      assert.equal(sp.get('sid'), 'SID1');
      assert.equal(sp.get('device_id'), sp.get('device_id') ? sp.get('device_id') : '');
      assert.ok(sp.get('device_id').length >= 20);
      assert.equal(sp.get('anonymous_token'), 'AN1');
      assert.equal(sp.get('access_token'), '');
      assert.equal(sp.get('service_group'), '');
      assert.match(sendPush.body, /(^|&)access_token=(&|$)/);
      assert.match(sendPush.body, /(^|&)service_group=(&|$)/);

      const methodsCall = calls.find((c) => c.url.includes('ecosystem.getVerificationMethods'));
      const methodsUrl = new URL(methodsCall.url);
      assert.equal(methodsUrl.searchParams.get('v'), '5.280');
      assert.equal(methodsUrl.searchParams.get('client_id'), '7913379');
      const mp = new URLSearchParams(methodsCall.body);
      assert.equal(mp.get('v'), null);
      assert.equal(mp.get('sid'), 'SID1');
      assert.equal(mp.get('device_id'), sp.get('device_id'));
      assert.equal(mp.get('anonymous_token'), 'AN1');
      assert.equal(mp.get('access_token'), '');

      const otp = await post('/vklogin/otp', { state: start.body.challenge.state, code: '123456' });
      assert.equal(otp.status, 200);
      assert.equal(otp.body.challenge.type, 'password');
      assert.equal(otp.body.challenge.canSkipPassword, false);
      const check = calls.find((c) => c.url.includes('ecosystem.checkOtp'));
      const checkUrl = new URL(check.url);
      assert.equal(checkUrl.searchParams.get('v'), '5.280');
      assert.equal(checkUrl.searchParams.get('client_id'), '7913379');
      const cp = new URLSearchParams(check.body);
      assert.equal(cp.get('v'), null);
      assert.equal(cp.get('client_id'), null);
      assert.equal(cp.get('code'), '123456');
      assert.equal(cp.get('verification_method'), 'push');
      assert.equal(cp.get('sid'), 'SID1');
      assert.equal(cp.get('anonymous_token'), 'AN1');
      assert.equal(cp.get('access_token'), '');
      assert.equal(cp.get('service_group'), '');
      assert.match(check.url, /ecosystem\.checkOtp/);
    }
  );
}

// service_group from the auth page config is forwarded to validate, sendOtp,
// checkOtp and connect_authorize; service groups also survive the payload.
{
  const calls = [];
  const pageWithGroups = () =>
    new Response(
      '<html><script>window.init = {"auth":{"access_token":"AT2","anonymous_token":"AN2","host_app_id":777},"data":{"uuid":"uuid2","config":{"service_groups":{"sms":1,"email":1}}}};</script></html>',
      { status: 200, headers: { 'content-type': 'text/html' } }
    );
  await withFetchMock(
    async (url, opts) => {
      const u = String(url);
      const body = opts.body ? String(opts.body) : '';
      calls.push({ url: u, body });
      if (u.startsWith('https://id.vk.ru/auth?')) return pageWithGroups();
      if (u.includes('/method/auth.validateAccount')) {
        return jsonResponse({ response: { sid: 'SIDG', next_step: { verification_method: 'sms' } } });
      }
      if (u.includes('/method/ecosystem.getVerificationMethods')) {
        return jsonResponse({ response: { methods: [{ name: 'sms', can_fallback: true }, { name: 'email', can_fallback: true }] } });
      }
      if (u.includes('/method/ecosystem.sendOtpSms')) return jsonResponse({ response: {} });
      if (u.includes('/method/ecosystem.checkOtp')) {
        return jsonResponse({ response: { sid: 'SIDG2', next_step: 'show_with_password' } });
      }
      if (u === 'https://login.vk.ru/?act=connect_authorize') {
        return jsonResponse(
          { type: 'okay', data: { user_id: 42 } },
          200,
          ['p=PG; Path=/', 'remixsid=RG; Path=/']
        );
      }
      throw new Error('unexpected ' + u);
    },
    async () => {
      const start = await post('/vklogin/start', { login: 'legacy@example.com', state: '' });
      assert.equal(start.body.challenge.type, 'otp');
      assert.equal(start.body.challenge.method, 'sms');
      const validateCall = calls.find((c) => c.url.includes('/method/auth.validateAccount'));
      const validateUrl = new URL(validateCall.url);
      assert.equal(validateUrl.searchParams.get('client_id'), '777');
      assert.equal(validateUrl.searchParams.get('v'), '5.280');
      const vp = new URLSearchParams(validateCall.body);
      assert.equal(vp.get('client_id'), '777');
      assert.equal(vp.get('service_group'), 'sms_1,email_1');
      assert.equal(vp.get('v'), null);
      const sendCall = calls.find((c) => c.url.includes('ecosystem.sendOtpSms'));
      const sp = new URLSearchParams(sendCall.body);
      assert.equal(sp.get('service_group'), 'sms_1,email_1');

      const otp = await post('/vklogin/otp', { state: start.body.challenge.state, code: '111222' });
      assert.equal(otp.status, 200);
      assert.equal(otp.body.challenge.type, 'password');
      const checkCall = calls.find((c) => c.url.includes('ecosystem.checkOtp'));
      assert.equal(new URLSearchParams(checkCall.body).get('service_group'), 'sms_1,email_1');

      const pw = await post('/vklogin/password', { state: otp.body.challenge.state, password: 'pw' });
      assert.equal(pw.status, 200);
      assert.equal(pw.body.ok, true);
      const authCall = calls.find((c) => c.url === 'https://login.vk.ru/?act=connect_authorize');
      assert.equal(new URLSearchParams(authCall.body).get('service_group'), 'sms_1,email_1');
    }
  );
}

// sendOtp error 3615 -> web-client fallback picks next can_fallback method
{
  const calls = [];
  await withFetchMock(
    async (url, opts) => {
      const u = String(url);
      calls.push({ url: u, body: opts.body ? String(opts.body) : '' });
      if (u.startsWith('https://id.vk.ru/auth?')) return authPage();
      if (u.includes('/method/auth.validateAccount')) {
        return jsonResponse({ response: { sid: 'SIDF', next_step: { verification_method: 'sms' } } });
      }
      if (u.includes('/method/ecosystem.getVerificationMethods')) {
        return jsonResponse({
          response: {
            methods: [
              { name: 'sms', can_fallback: false, timeout: 0 },
              { name: 'email', can_fallback: true, timeout: 0 },
              { name: 'push', can_fallback: true, timeout: 0 },
            ],
          },
        });
      }
      if (u.includes('/method/ecosystem.sendOtpSms')) {
        return jsonResponse({ error: { error_code: 3615, error_msg: 'SMS send failed' } });
      }
      if (u.includes('/method/ecosystem.sendOtpEmail')) return jsonResponse({ response: {} });
      throw new Error('unexpected ' + u);
    },
    async () => {
      const start = await post('/vklogin/start', { login: 'legacy@example.com', state: '' });
      assert.equal(start.status, 200);
      assert.equal(start.body.challenge.type, 'otp');
      assert.equal(start.body.challenge.method, 'email');
      assert.ok(calls.some((c) => c.url.includes('ecosystem.sendOtpSms')));
      assert.ok(calls.some((c) => c.url.includes('ecosystem.sendOtpEmail')));
      assert.ok(!calls.some((c) => c.url.includes('ecosystem.sendOtpPush')));
    }
  );
}

// flood control 3616 with fallback list ordered password -> password screen
{
  await withFetchMock(
    async (url, opts) => {
      const u = String(url);
      const body = opts.body ? String(opts.body) : '';
      if (u.startsWith('https://id.vk.ru/auth?')) return authPage();
      if (u.includes('/method/auth.validateAccount')) {
        return jsonResponse({ response: { sid: 'SIDFL', next_step: { verification_method: 'push' } } });
      }
      if (u.includes('/method/ecosystem.getVerificationMethods')) {
        return jsonResponse({
          response: {
            methods: [
              { name: 'push', can_fallback: false },
              { name: 'password', can_fallback: true, timeout: 0 },
            ],
          },
        });
      }
      if (u.includes('/method/ecosystem.sendOtpPush')) {
        assert.ok(body.includes('anonymous_token=AN1'));
        return jsonResponse({ error: { error_code: 3616, error_msg: 'Flood control' } });
      }
      throw new Error('unexpected ' + u);
    },
    async () => {
      const start = await post('/vklogin/start', { login: 'legacy@example.com', state: '' });
      assert.equal(start.status, 200);
      assert.equal(start.body.challenge.type, 'password');
      assert.equal(start.body.challenge.canSkipPassword, false);
    }
  );
}

// otp/send: resend, switch method, password switch and unsupported method
{
  const calls = [];
  await withFetchMock(
    async (url, opts) => {
      const u = String(url);
      const body = opts.body ? String(opts.body) : '';
      calls.push({ url: u, body });
      if (u.startsWith('https://id.vk.ru/auth?')) return authPage();
      if (u.includes('/method/auth.validateAccount')) {
        return jsonResponse({ response: { sid: 'SIDS', next_step: { verification_method: 'sms' } } });
      }
      if (u.includes('/method/ecosystem.getVerificationMethods')) {
        return jsonResponse({
          response: { methods: [{ name: 'sms', can_fallback: true }, { name: 'email', can_fallback: true }, { name: 'password' }] },
        });
      }
      if (u.includes('/method/ecosystem.sendOtpSms')) return jsonResponse({ response: {} });
      if (u.includes('/method/ecosystem.sendOtpEmail')) return jsonResponse({ response: {} });
      throw new Error('unexpected ' + u);
    },
    async () => {
      const start = await post('/vklogin/start', { login: 'legacy@example.com', state: '' });
      assert.equal(start.body.challenge.type, 'otp');
      assert.equal(start.body.challenge.method, 'sms');

      const resend = await post('/vklogin/otp/send', { state: start.body.challenge.state, method: '' });
      assert.equal(resend.status, 200);
      assert.equal(resend.body.challenge.type, 'otp');
      assert.equal(resend.body.challenge.method, 'sms');
      const smsCalls = calls.filter((c) => c.url.includes('ecosystem.sendOtpSms'));
      assert.equal(smsCalls.length, 2);

      const email = await post('/vklogin/otp/send', { state: start.body.challenge.state, method: 'email' });
      assert.equal(email.status, 200);
      assert.equal(email.body.challenge.method, 'email');
      const emailCall = calls.find((c) => c.url.includes('ecosystem.sendOtpEmail'));
      const emailUrl = new URL(emailCall.url);
      assert.equal(emailUrl.searchParams.get('v'), '5.280');
      assert.equal(emailUrl.searchParams.get('client_id'), '7913379');
      const ep = new URLSearchParams(emailCall.body);
      assert.equal(ep.get('sid'), 'SIDS');
      assert.equal(ep.get('anonymous_token'), 'AN1');
      assert.equal(ep.get('v'), null);
      assert.equal(ep.get('client_id'), null);
      assert.equal(ep.get('access_token'), '');
      assert.equal(ep.get('service_group'), '');

      const before = calls.length;
      const pwd = await post('/vklogin/otp/send', { state: email.body.challenge.state, method: 'password' });
      assert.equal(pwd.status, 200);
      assert.equal(pwd.body.challenge.type, 'password');
      assert.equal(calls.length, before);

      const bad = await post('/vklogin/otp/send', { state: start.body.challenge.state, method: 'passkey' });
      assert.equal(bad.status, 400);
      assert.match(bad.body.error, /недоступен/);

      const broken = await post('/vklogin/otp/send', { state: 'nope', method: 'sms' });
      assert.equal(broken.status, 400);
      assert.match(broken.body.error, /Сессия входа/);
    }
  );
}

// wrong OTP code (1110) -> readable error, session kept
{
  await withFetchMock(
    async (url, opts) => {
      const u = String(url);
      if (u.startsWith('https://id.vk.ru/auth?')) return authPage();
      if (u.includes('/method/auth.validateAccount')) {
        return jsonResponse({ response: { sid: 'SIDW', next_step: { verification_method: 'push' } } });
      }
      if (u.includes('/method/ecosystem.getVerificationMethods')) {
        return jsonResponse({ response: { methods: [{ name: 'push', can_fallback: true }] } });
      }
      if (u.includes('/method/ecosystem.sendOtpPush')) return jsonResponse({ response: {} });
      if (u.includes('/method/ecosystem.checkOtp')) {
        return jsonResponse({ error: { error_code: 1110, error_msg: 'Incorrect code' } });
      }
      throw new Error('unexpected ' + u);
    },
    async () => {
      const start = await post('/vklogin/start', { login: 'legacy@example.com', state: '' });
      assert.equal(start.body.challenge.type, 'otp');
      const bad = await post('/vklogin/otp', { state: start.body.challenge.state, code: '000000' });
      assert.equal(bad.status, 400);
      assert.match(bad.body.error, /Неверный код подтверждения/);
    }
  );
}

// checkOtp next_step show_without_password -> password challenge allows empty password
{
  const calls = [];
  await withFetchMock(
    async (url, opts) => {
      const u = String(url);
      calls.push({ url: u, body: opts.body ? String(opts.body) : '' });
      if (u.startsWith('https://id.vk.ru/auth?')) return authPage();
      if (u.includes('/method/auth.validateAccount')) {
        return jsonResponse({ response: { sid: 'SIDN', next_step: { verification_method: 'sms' } } });
      }
      if (u.includes('/method/ecosystem.getVerificationMethods')) {
        return jsonResponse({ response: { methods: [{ name: 'sms', can_fallback: true }] } });
      }
      if (u.includes('/method/ecosystem.sendOtpSms')) return jsonResponse({ response: {} });
      if (u.includes('/method/ecosystem.checkOtp')) {
        return jsonResponse({ response: { sid: 'SIDN2', auth_hash: 'AH1', next_step: 'show_without_password' } });
      }
      if (u === 'https://login.vk.ru/?act=connect_authorize') {
        return jsonResponse({ type: 'okay', data: { user_id: 55 } }, 200, ['p=PN; Path=/', 'remixsid=RN; Path=/']);
      }
      throw new Error('unexpected ' + u);
    },
    async () => {
      const start = await post('/vklogin/start', { login: 'legacy@example.com', state: '' });
      const otp = await post('/vklogin/otp', { state: start.body.challenge.state, code: '123456' });
      assert.equal(otp.status, 200);
      assert.equal(otp.body.challenge.type, 'password');
      assert.equal(otp.body.challenge.canSkipPassword, true);
      const pw = await post('/vklogin/password', { state: otp.body.challenge.state, password: '' });
      assert.equal(pw.status, 200);
      assert.equal(pw.body.ok, true);
      const authCall = calls.find((c) => c.url === 'https://login.vk.ru/?act=connect_authorize');
      const pp = new URLSearchParams(authCall.body);
      assert.equal(pp.get('sid'), 'SIDN2');
      assert.equal(pp.get('password'), '');
      assert.equal(pp.get('v'), '5.280');
    }
  );
}

// captcha on sendOtp during validate: retry repeats only the send, with
// success_token, without re-running validateAccount
{
  const calls = [];
  let sendCount = 0;
  await withFetchMock(
    async (url, opts) => {
      const u = String(url);
      calls.push({ url: u, body: opts.body ? String(opts.body) : '' });
      if (u.startsWith('https://id.vk.ru/auth?')) return authPage();
      if (u.includes('/method/auth.validateAccount')) {
        return jsonResponse({ response: { sid: 'SIDC', next_step: { verification_method: 'push' } } });
      }
      if (u.includes('/method/ecosystem.getVerificationMethods')) {
        return jsonResponse({ response: { methods: [{ name: 'push', can_fallback: true }] } });
      }
      if (u.includes('/method/ecosystem.sendOtpPush')) {
        sendCount++;
        if (sendCount === 1) {
          return jsonResponse({
            error: {
              error_code: 14,
              error_msg: 'Captcha needed',
              redirect_uri: 'https://id.vk.ru/not_robot_captcha?domain=vk.com&session_token=SENDCAP',
              remixstlid: 'RLC1',
              captcha_sid: 'CS1',
              captcha_ts: 1798200002,
              captcha_attempt: 2,
            },
          });
        }
        return jsonResponse({ response: {} });
      }
      throw new Error('unexpected ' + u);
    },
    async () => {
      const start = await post('/vklogin/start', { login: 'legacy@example.com', state: '' });
      assert.equal(start.status, 200);
      assert.equal(start.body.challenge.type, 'captcha');
      assert.equal(start.body.challenge.stage, 'validate');
      assert.equal(sendCount, 1);
      const retry = await post('/vklogin/start', {
        login: 'legacy@example.com',
        state: start.body.challenge.state,
        successToken: 'SEND-OK',
        remixstlid: 'RLC1',
        captchaSid: 'CS1',
        captchaTs: '1798200002',
        captchaAttempt: '2',
      });
      assert.equal(retry.status, 200);
      assert.equal(retry.body.challenge.type, 'otp');
      assert.equal(retry.body.challenge.method, 'push');
      assert.equal(sendCount, 2);
      assert.equal(calls.filter((c) => c.url.includes('/method/auth.validateAccount')).length, 1);
      const sends = calls.filter((c) => c.url.includes('ecosystem.sendOtpPush'));
      const rp = new URLSearchParams(sends[1].body);
      assert.equal(rp.get('success_token'), 'SEND-OK');
      assert.equal(rp.get('remixstlid'), 'RLC1');
      assert.equal(rp.get('captcha_sid'), 'CS1');
      assert.equal(rp.get('captcha_ts'), '1798200002');
      assert.equal(rp.get('captcha_attempt'), '2');
      assert.equal(rp.get('captcha_key'), '');
    }
  );
}

const error8153 = {
  error: { error_code: 8, error_subcode: 1153, error_msg: 'Invalid request', error_text: 'Failed to sign in. Please try again later.' },
};

// sendOtpPush 8/1153 falls back to SMS from getVerificationMethods instead of
// dying on the first channel (the PWA never reaches the method-switch screen
// when the primary send fails)
{
  const calls = [];
  await withFetchMock(
    async (url) => {
      const u = String(url);
      calls.push(u);
      if (u.startsWith('https://id.vk.ru/auth?')) return authPage();
      if (u.includes('/method/auth.validateAccount')) {
        return jsonResponse({ response: { sid: 'SIDF1', next_step: { verification_method: 'push', has_another_verification_methods: true } } });
      }
      if (u.includes('/method/ecosystem.getVerificationMethods')) {
        return jsonResponse({
          response: { methods: [{ name: 'push', can_fallback: false }, { name: 'sms', can_fallback: true }, { name: 'email', can_fallback: true }] },
        });
      }
      if (u.includes('/method/ecosystem.sendOtpPush')) return jsonResponse(error8153);
      if (u.includes('/method/ecosystem.sendOtpSms')) return jsonResponse({ response: { status: 'ok' } });
      if (u.includes('/method/ecosystem.sendOtpEmail')) return jsonResponse({ response: { status: 'ok' } });
      throw new Error('unexpected ' + u);
    },
    async () => {
      const start = await post('/vklogin/start', { login: 'legacy@example.com', state: '' });
      assert.equal(start.status, 200);
      assert.equal(start.body.challenge.type, 'otp');
      assert.equal(start.body.challenge.method, 'sms');
      assert.ok(calls.some((c) => c.includes('ecosystem.sendOtpPush')));
      assert.ok(calls.some((c) => c.includes('ecosystem.sendOtpSms')));
      assert.ok(!calls.some((c) => c.includes('ecosystem.sendOtpEmail')));
    }
  );
}

// getVerificationMethods fails 8/1153 (empty list) and push fails 8/1153:
// the built-in channels are tried and SMS still gets through
{
  const calls = [];
  await withFetchMock(
    async (url) => {
      const u = String(url);
      calls.push(u);
      if (u.startsWith('https://id.vk.ru/auth?')) return authPage();
      if (u.includes('/method/auth.validateAccount')) {
        return jsonResponse({ response: { sid: 'SIDF2', next_step: { verification_method: 'push' } } });
      }
      if (u.includes('/method/ecosystem.getVerificationMethods')) return jsonResponse(error8153);
      if (u.includes('/method/ecosystem.sendOtpPush')) return jsonResponse(error8153);
      if (u.includes('/method/ecosystem.sendOtpSms')) return jsonResponse({ response: { status: 'ok' } });
      throw new Error('unexpected ' + u);
    },
    async () => {
      const start = await post('/vklogin/start', { login: 'legacy@example.com', state: '' });
      assert.equal(start.status, 200);
      assert.equal(start.body.challenge.type, 'otp');
      assert.equal(start.body.challenge.method, 'sms');
      assert.ok(calls.some((c) => c.includes('ecosystem.sendOtpSms')));
    }
  );
}

// all send channels fail 8/1153: error keeps subcode, error_text, tried list
// and the getVerificationMethods diagnostic
{
  const calls = [];
  await withFetchMock(
    async (url) => {
      const u = String(url);
      calls.push(u);
      if (u.startsWith('https://id.vk.ru/auth?')) return authPage();
      if (u.includes('/method/auth.validateAccount')) {
        return jsonResponse({ response: { sid: 'SIDX', next_step: { verification_method: 'push' } } });
      }
      if (u.includes('/method/ecosystem.getVerificationMethods')) return jsonResponse(error8153);
      if (u.includes('/method/ecosystem.sendOtp')) return jsonResponse(error8153);
      throw new Error('unexpected ' + u);
    },
    async () => {
      const start = await post('/vklogin/start', { login: 'legacy@example.com', state: '' });
      assert.equal(start.status, 400);
      assert.match(start.body.error, /код 8\/1153/);
      assert.match(start.body.error, /Invalid request/);
      assert.match(start.body.error, /Failed to sign in\. Please try again later\./);
      assert.match(start.body.error, /ecosystem\.sendOtpPush/);
      assert.match(start.body.error, /пробовал: push,sms,email/);
      assert.match(start.body.error, /getVerificationMethods: 8\/1153/);
    }
  );
}

// validateAccount error keeps subcode and error_text
{
  await withFetchMock(
    async (url) => {
      const u = String(url);
      if (u.startsWith('https://id.vk.ru/auth?')) return authPage();
      if (u.includes('/method/auth.validateAccount')) {
        return jsonResponse({
          error: { error_code: 8, error_subcode: 1153, error_msg: 'Invalid request', error_text: 'Failed to sign in. Please try again later.' },
        });
      }
      throw new Error('unexpected ' + u);
    },
    async () => {
      const start = await post('/vklogin/start', { login: 'legacy@example.com', state: '' });
      assert.equal(start.status, 400);
      assert.match(start.body.error, /код 8\/1153/);
      assert.match(start.body.error, /Failed to sign in/);
    }
  );
}

// phone login: auth.validatePhone sends the code itself (the web client does
// not call ecosystem.sendOtp* for a phone login), auth.validatePhoneConfirm
// checks the code, then connect_authorize issues the session cookies.
{
  const calls = [];
  await withFetchMock(
    async (url, opts) => {
      const u = String(url);
      const body = opts.body ? String(opts.body) : '';
      calls.push({ url: u, body, opts });
      if (u.startsWith('https://id.vk.ru/auth?')) return authPage();
      if (u.includes('/method/auth.validatePhone?')) {
        return jsonResponse({
          response: {
            type: 'general',
            sid: 'PHONE1',
            delay: 30,
            validation_type: 'max_code',
            validation_resend: 'sms',
            code_length: 6,
          },
        });
      }
      if (u.includes('/method/auth.validatePhoneConfirm')) {
        return jsonResponse({
          response: {
            sid: 'PHONE2',
            profile_exist: true,
            profile: { id: 42, first_name: 'Ivan', last_name: 'Petrov' },
            next_step: 'auth',
            auth_hash: 'AUTHHASH1',
          },
        });
      }
      if (u === 'https://login.vk.ru/?act=connect_authorize') {
        return jsonResponse(
          { type: 'okay', data: { user_id: 42 } },
          200,
          ['p=PP1; Path=/; Domain=.vk.ru; HttpOnly', 'remixsid=RR1; Path=/; Domain=.vk.ru; HttpOnly']
        );
      }
      throw new Error('unexpected ' + u);
    },
    async () => {
      const start = await post('/vklogin/start', { login: '89996441786', state: '' });
      assert.equal(start.status, 200);
      assert.equal(start.body.challenge.type, 'otp');
      assert.equal(start.body.challenge.method, 'max_code');
      assert.deepEqual(start.body.challenge.methods, []);
      assert.equal(start.body.challenge.fallback, false);
      assert.equal(start.body.challenge.codeLength, 6);

      const vpCall = calls.find((c) => c.url.includes('/method/auth.validatePhone?'));
      const vpUrl = new URL(vpCall.url);
      assert.equal(vpUrl.searchParams.get('v'), '5.280');
      assert.equal(vpUrl.searchParams.get('client_id'), '7913379');
      const vp = new URLSearchParams(vpCall.body);
      assert.equal(vp.get('phone'), '+79996441786');
      assert.equal(vp.get('supported_ways'), 'messenger,max_messenger,max_code,push,email,passkey');
      assert.equal(vp.get('supported_ways_settings'), 'callreset_preview_enabled');
      assert.equal(vp.get('sid'), '');
      assert.equal(vp.get('super_app_token'), '');
      assert.equal(vp.get('device_id').length, 21);
      assert.equal(vp.get('external_device_id'), '');
      assert.equal(vp.get('service_group'), '');
      assert.equal(vp.get('lang'), 'ru');
      assert.equal(vp.get('auth_token'), 'AT1');
      assert.equal(vp.get('allow_callreset'), '1');
      assert.equal(vp.get('access_token'), null);
      assert.doesNotMatch(vpCall.body, /(^|&)access_token=/);

      const otp = await post('/vklogin/otp', { state: start.body.challenge.state, code: '123456' });
      assert.equal(otp.status, 200);
      assert.equal(otp.body.challenge.type, 'password');
      assert.equal(otp.body.challenge.canSkipPassword, true);

      const confirmCall = calls.find((c) => c.url.includes('/method/auth.validatePhoneConfirm'));
      const confirmUrl = new URL(confirmCall.url);
      assert.equal(confirmUrl.searchParams.get('v'), '5.280');
      assert.equal(confirmUrl.searchParams.get('client_id'), '7913379');
      const cf = new URLSearchParams(confirmCall.body);
      assert.equal(cf.get('device_id'), vp.get('device_id'));
      assert.equal(cf.get('sid'), 'PHONE1');
      assert.equal(cf.get('phone'), '+79996441786');
      assert.equal(cf.get('code'), '123456');
      assert.equal(cf.get('auth_token'), 'AT1');
      assert.equal(cf.get('service_group'), '');
      assert.equal(cf.get('verification_type'), 'max_code');
      assert.equal(cf.get('access_token'), null);
      assert.doesNotMatch(confirmCall.body, /(^|&)access_token=/);

      const pw = await post('/vklogin/password', { state: otp.body.challenge.state, password: '' });
      assert.equal(pw.status, 200);
      assert.equal(pw.body.ok, true);
      assert.deepEqual(pw.body.cookies, { p: 'PP1', remixsid: 'RR1', remixnsid: '' });
      const authCall = calls.find((c) => c.url === 'https://login.vk.ru/?act=connect_authorize');
      const ap = new URLSearchParams(authCall.body);
      assert.equal(ap.get('username'), '+79996441786');
      assert.equal(ap.get('password'), '');
      assert.equal(ap.get('sid'), 'PHONE2');
      assert.equal(ap.get('auth_token'), 'AT1');
    }
  );
}

// phone OTP resend calls auth.validatePhone with phone:'' and the existing sid;
// a wrong code from auth.validatePhoneConfirm (1110) is reported as such
{
  const calls = [];
  let validateCount = 0;
  await withFetchMock(
    async (url, opts) => {
      const u = String(url);
      const body = opts.body ? String(opts.body) : '';
      calls.push({ url: u, body });
      if (u.startsWith('https://id.vk.ru/auth?')) return authPage();
      if (u.includes('/method/auth.validatePhone?')) {
        validateCount++;
        if (validateCount === 1) {
          return jsonResponse({
            response: { type: 'general', sid: 'PHONE1', validation_type: 'max_code', code_length: 6, delay: 30 },
          });
        }
        return jsonResponse({
          response: { type: 'general', sid: 'PHONE1B', validation_type: 'max_code', code_length: 6, delay: 30 },
        });
      }
      if (u.includes('/method/auth.validatePhoneConfirm')) {
        return jsonResponse({ error: { error_code: 1110, error_msg: 'Incorrect code: invalid code for phone' } });
      }
      throw new Error('unexpected ' + u);
    },
    async () => {
      const start = await post('/vklogin/start', { login: '+7 999 644-17-86', state: '' });
      assert.equal(start.body.challenge.type, 'otp');
      assert.equal(new URLSearchParams(calls.find((c) => c.url.includes('auth.validatePhone?')).body).get('phone'), '+79996441786');
      const resend = await post('/vklogin/otp/send', {
        state: start.body.challenge.state,
        method: 'max_code',
      });
      assert.equal(resend.status, 200);
      assert.equal(resend.body.challenge.type, 'otp');
      const validations = calls.filter((c) => c.url.includes('/method/auth.validatePhone?'));
      assert.equal(validations.length, 2);
      const rp = new URLSearchParams(validations[1].body);
      assert.equal(rp.get('phone'), '');
      assert.equal(rp.get('sid'), 'PHONE1');
      assert.equal(rp.get('support_ways'), null);
      assert.equal(rp.get('supported_ways'), 'messenger,max_messenger,max_code,push,email,passkey');
      assert.equal(rp.get('access_token'), null);

      const bad = await post('/vklogin/otp', { state: resend.body.challenge.state, code: '000000' });
      assert.equal(bad.status, 400);
      assert.match(bad.body.error, /Неверный код подтверждения/);
      const confirm = calls.find((c) => c.url.includes('auth.validatePhoneConfirm'));
      const cf = new URLSearchParams(confirm.body);
      assert.equal(cf.get('sid'), 'PHONE1B');
      assert.equal(cf.get('code'), '000000');
    }
  );
}

// captcha on auth.validatePhone: retry repeats validatePhone with
// success_token + captcha_* and still returns the OTP challenge
{
  const calls = [];
  let validateCount = 0;
  await withFetchMock(
    async (url, opts) => {
      const u = String(url);
      const body = opts.body ? String(opts.body) : '';
      calls.push({ url: u, body });
      if (u.startsWith('https://id.vk.ru/auth?')) return authPage();
      if (u.includes('/method/auth.validatePhone?')) {
        validateCount++;
        if (validateCount === 1) {
          return jsonResponse({
            error: {
              error_code: 14,
              error_msg: 'Captcha needed',
              redirect_uri: 'https://id.vk.ru/not_robot_captcha?domain=vk.com&session_token=PCAP',
              remixstlid: 'RLP1',
              captcha_sid: 'CSP1',
              captcha_ts: 1798200010,
              captcha_attempt: 1,
            },
          });
        }
        return jsonResponse({
          response: { type: 'general', sid: 'PHONE1', validation_type: 'max_code', code_length: 6, delay: 30 },
        });
      }
      throw new Error('unexpected ' + u);
    },
    async () => {
      const first = await post('/vklogin/start', { login: '9996441786', state: '' });
      assert.equal(first.status, 200);
      assert.equal(first.body.challenge.type, 'captcha');
      assert.equal(first.body.challenge.stage, 'validate');
      assert.equal(first.body.challenge.remixstlid, 'RLP1');
      assert.equal(first.body.challenge.captchaSid, 'CSP1');
      const second = await post('/vklogin/start', {
        login: '9996441786',
        state: first.body.challenge.state,
        successToken: 'TOK1',
        remixstlid: 'RLP1',
        captchaSid: 'CSP1',
        captchaTs: '1798200010',
        captchaAttempt: '1',
      });
      assert.equal(second.status, 200);
      assert.equal(second.body.challenge.type, 'otp');
      const validations = calls.filter((c) => c.url.includes('/method/auth.validatePhone?'));
      assert.equal(validations.length, 2);
      assert.match(validations[0].body, /phone=%2B79996441786/);
      const retry = new URLSearchParams(validations[1].body);
      assert.equal(retry.get('phone'), '+79996441786');
      assert.equal(retry.get('success_token'), 'TOK1');
      assert.equal(retry.get('remixstlid'), 'RLP1');
      assert.equal(retry.get('captcha_sid'), 'CSP1');
      assert.equal(retry.get('captcha_ts'), '1798200010');
      assert.equal(retry.get('captcha_attempt'), '1');
      assert.equal(retry.get('access_token'), null);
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


// Credentialed CORS on /vklogin/* + browser cookies from the captcha session
// are merged into the VK jar (sent with validateAccount and sendOtp*)
{
  const calls = [];
  let sendAttempts = 0;
  await withFetchMock(
    async (url, opts) => {
      const u = String(url);
      calls.push({ url: u, opts, body: opts.body ? String(opts.body) : '' });
      if (u.startsWith('https://id.vk.ru/auth?')) return authPage();
      if (u.includes('/method/auth.validateAccount')) {
        return jsonResponse({ response: { sid: 'SIDC', next_step: { verification_method: 'push' } } });
      }
      if (u.includes('/method/ecosystem.getVerificationMethods')) {
        return jsonResponse({ response: { methods: [{ name: 'push', can_fallback: false }, { name: 'codegen' }] } });
      }
      if (u.includes('/method/ecosystem.sendOtpPush')) {
        sendAttempts++;
        if (sendAttempts === 1) {
          return jsonResponse({
            error: { error_code: 8, error_subcode: 1153, error_msg: 'Invalid request', error_text: 'Failed to sign in. Please try again later.' },
          });
        }
        return jsonResponse({ response: { status: 'ok' } });
      }
      throw new Error('unexpected ' + u);
    },
    async () => {
      const res = await handle(
        new Request('https://proxy.test/vklogin/start', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: 'https://sync3412.github.io',
            cookie: 'remixstlid=FRESH123; other=skipme',
          },
          body: JSON.stringify({ login: 'legacy@example.com', state: '' }),
        })
      );
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('access-control-allow-origin'), 'https://sync3412.github.io');
      assert.equal(res.headers.get('access-control-allow-credentials'), 'true');
      const body = await res.json();
      assert.equal(body.challenge.type, 'otp');
      assert.equal(body.challenge.method, 'push');
      const valCall = calls.find((c) => c.url.includes('auth.validateAccount'));
      assert.match(valCall.opts.headers.cookie, /remixstlid=FRESH123/);
      const pushCalls = calls.filter((c) => c.url.includes('ecosystem.sendOtpPush'));
      assert.equal(pushCalls.length, 2);
      const firstParams = new URLSearchParams(pushCalls[0].body);
      assert.equal(firstParams.get('access_token'), '');
      const altParams = new URLSearchParams(pushCalls[1].body);
      assert.equal(altParams.get('v'), '5.280');
      assert.equal(altParams.get('client_id'), '7913379');
      assert.match(pushCalls[1].url, /\?v=5\.280&client_id=7913379$/);
    }
  );
}


// Preflight for /vklogin/* must carry credentialed CORS (the generic wildcard
// OPTIONS branch would strip cookies from the captcha session).
{
  await withFetchMock(
    async () => {
      throw new Error('preflight must not reach upstream');
    },
    async () => {
      const res = await handle(
        new Request('https://proxy.test/vklogin/start', {
          method: 'OPTIONS',
          headers: {
            origin: 'https://sync3412.github.io',
            'access-control-request-method': 'POST',
            'access-control-request-headers': 'content-type',
          },
        })
      );
      assert.equal(res.status, 204);
      assert.equal(res.headers.get('access-control-allow-origin'), 'https://sync3412.github.io');
      assert.equal(res.headers.get('access-control-allow-credentials'), 'true');
      const other = await handle(
        new Request('https://proxy.test/health', { method: 'OPTIONS' })
      );
      assert.equal(other.headers.get('access-control-allow-origin'), '*');
    }
  );
}


// OTP channel retries share a 12s budget: when VK answers 8/1153 slowly the
// Worker stops retrying and returns the diagnostic instead of running past the
// browser's fetch timeout.
{
  const realNow = Date.now;
  let clock = realNow();
  Date.now = () => clock;
  const calls = [];
  try {
    await withFetchMock(
      async (url) => {
        const u = String(url);
        calls.push(u);
        clock += 3000;
        if (u.startsWith('https://id.vk.ru/auth?')) return authPage();
        if (u.includes('/method/auth.validateAccount')) {
          return jsonResponse({ response: { sid: 'SIDB', next_step: { verification_method: 'push' } } });
        }
        if (u.includes('/method/ecosystem.getVerificationMethods')) {
          return jsonResponse({ response: { methods: [{ name: 'push', can_fallback: true }, { name: 'sms' }] } });
        }
        if (u.includes('/method/ecosystem.sendOtp')) {
          return jsonResponse({
            error: { error_code: 8, error_subcode: 1153, error_msg: 'Invalid request', error_text: 'Failed to sign in. Please try again later.' },
          });
        }
        throw new Error('unexpected ' + u);
      },
      async () => {
        const res = await handle(
          new Request('https://proxy.test/vklogin/start', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ login: 'legacy@example.com', state: '' }),
          })
        );
        const body = await res.json();
        assert.equal(res.status, 400);
        assert.match(body.error, /лимит времени VK 12 с/);
      }
    );
  } finally {
    Date.now = realNow;
  }
  const sendCalls = calls.filter((u) => u.includes('ecosystem.sendOtp'));
  assert.ok(sendCalls.length >= 1 && sendCalls.length <= 5, 'sendOtp calls bounded, got ' + sendCalls.length);
}
