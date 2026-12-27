import assert from 'node:assert/strict';
import { Api } from '../js/api.js';
import { importVk, normalizeVkCookies } from '../js/vk.js';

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

// vkCall hits the Kate-first route with the Kate client id and API version 5.131
{
  const calls = [];
  const api = new Api(() => 'https://proxy.test');
  await withFetchMock(
    async (url, opts) => {
      calls.push({ url: String(url), opts });
      return jsonResponse({ response: [{ id: 377556369 }] });
    },
    async () => {
      const user = await api.vkCall('vk1.a.TOKEN', 'users.get', { fields: 'photo_100' });
      assert.equal(user[0].id, 377556369);
    }
  );
  assert.equal(calls.length, 1);
  const u = new URL(calls[0].url);
  assert.equal(u.origin + u.pathname, 'https://proxy.test/vkkate/users.get');
  assert.equal(u.searchParams.get('access_token'), 'vk1.a.TOKEN');
  assert.equal(u.searchParams.get('v'), '5.131');
  assert.equal(u.searchParams.get('client_id'), '2685278');
  assert.equal(u.searchParams.get('fields'), 'photo_100');
  assert.equal(u.searchParams.get('lang'), 'ru');
}

// VK error body becomes Error with code attached
{
  const api = new Api(() => 'https://proxy.test');
  await withFetchMock(
    async () =>
      jsonResponse({ error: { error_code: 5, error_msg: 'User authorization failed: invalid access_token (4).' } }),
    async () => {
      await assert.rejects(
        () => api.vkCall('bad', 'users.get'),
        (e) => e.code === 5 && /invalid access_token/.test(e.message)
      );
    }
  );
}

// importVk falls back to audio.getPlaylists when catalog.getAudio is unavailable
{
  const calls = [];
  const tracks = {
    '1_10': { id: 10, owner_id: 1, title: 'Track A', artist: 'Artist A', duration: 180 },
    '1_11': { id: 11, owner_id: 1, title: 'Track B', artist: 'Artist B', duration: 200 },
  };
  const api = {
    async vkCall(_token, method, params) {
      calls.push({ method, params });
      if (method === 'users.get') return [{ id: 1, first_name: 'Test', last_name: 'User' }];
      if (method === 'catalog.getAudio') throw new Error('VK catalog.getAudio: Access denied');
      if (method === 'audio.getPlaylists') return { count: 1, items: [{ id: 5, owner_id: 1, title: 'Road', count: 1 }] };
      if (method === 'audio.get' && (params.playlist_id || params.album_id) === 5) return { count: 1, items: [tracks['1_10']] };
      if (method === 'audio.get') return { count: 1, items: [tracks['1_11']] };
      throw new Error(`unexpected ${method}`);
    },
  };
  const result = await importVk(api, 'vk1.a.TOKEN');
  assert.equal(result.profile.name, 'Test User');
  const ids = result.playlists.map((p) => p.id).sort();
  assert.deepEqual(ids, ['vk:my:1', 'vk:pl:1:5']);
  assert.equal(result.tracks.length, 2);
  assert.ok(calls.some((c) => c.method === 'audio.getPlaylists' && String(c.params.owner_id) === '1'));
}

// Cookie session: vkCall POSTs p/remixsid to /vkweb, proxy mints web_token
{
  const calls = [];
  const api = new Api(() => 'https://proxy.test');
  api.setVkCookies({ p: 'P_VALUE', remixsid: 'R_VALUE', remixnsid: '' });
  await withFetchMock(
    async (url, opts) => {
      calls.push({ url: String(url), opts });
      return jsonResponse({ response: [{ id: 99 }] });
    },
    async () => {
      const user = await api.vkCall('', 'users.get', { fields: 'photo_100' });
      assert.equal(user[0].id, 99);
    }
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://proxy.test/vkweb/users.get');
  assert.equal(calls[0].opts.method, 'POST');
  const body = JSON.parse(calls[0].opts.body);
  assert.equal(body.p, 'P_VALUE');
  assert.equal(body.remixsid, 'R_VALUE');
  assert.equal(body.params.fields, 'photo_100');
  assert.equal(body.v, '5.282');
}

// VK ID token: sent as Authorization Bearer to /vkid/<method>, never query token
{
  const calls = [];
  const api = new Api(() => 'https://proxy.test');
  api.setVkIdToken('vkid_access_1');
  await withFetchMock(
    async (url, opts) => {
      calls.push({ url: String(url), opts });
      return jsonResponse({ response: [{ id: 77 }] });
    },
    async () => {
      const user = await api.vkCall('', 'users.get', { fields: 'photo_100' });
      assert.equal(user[0].id, 77);
    }
  );
  assert.equal(calls.length, 1);
  const u = new URL(calls[0].url);
  assert.equal(u.origin + u.pathname, 'https://proxy.test/vkid/users.get');
  assert.equal(u.searchParams.get('access_token'), null);
  assert.equal(u.searchParams.get('fields'), 'photo_100');
  assert.equal(calls[0].opts.headers.authorization, 'Bearer vkid_access_1');
}

// Pasted web token: routed through /vklegacy with web client id 6287487
{
  const calls = [];
  const api = new Api(() => 'https://proxy.test');
  api.setVkTokenProfile('web');
  await withFetchMock(
    async (url, opts) => {
      calls.push({ url: String(url), opts });
      return jsonResponse({ response: [{ id: 55 }] });
    },
    async () => {
      const user = await api.vkCall('vk1.a.WEBTOKEN', 'users.get', { fields: 'photo_100' });
      assert.equal(user[0].id, 55);
    }
  );
  assert.equal(calls.length, 1);
  const u = new URL(calls[0].url);
  assert.equal(u.origin + u.pathname, 'https://proxy.test/vklegacy/users.get');
  assert.equal(u.searchParams.get('access_token'), 'vk1.a.WEBTOKEN');
  assert.equal(u.searchParams.get('client_id'), '6287487');
}

// Cookie normalization accepts separate values, name=value pairs, or one header
{
  assert.deepEqual(normalizeVkCookies('P1', 'R1', ''), { p: 'P1', remixsid: 'R1', remixnsid: '' });
  assert.deepEqual(normalizeVkCookies('p=P2', 'remixsid=R2', ''), { p: 'P2', remixsid: 'R2', remixnsid: '' });
  assert.deepEqual(normalizeVkCookies('p=P3; remixsid=R3; remixnsid=N3', '', ''), {
    p: 'P3',
    remixsid: 'R3',
    remixnsid: 'N3',
  });
}

console.log('vk-api.test.mjs: PASS');
