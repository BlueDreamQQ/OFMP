const test = require('node:test');
const assert = require('node:assert/strict');
const { createCloudApiRequest } = require('../../electron/cloud-api.cjs');

function reply(status = 200, cookie = '') {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: name => name.toLowerCase() === 'content-type' ? 'application/json; charset=utf-8' : null,
      getSetCookie: () => cookie ? [cookie] : [],
    },
    json: async () => ({ ok: true }),
  };
}

test('desktop cloud requests keep the session cookie in the main process', async () => {
  const requests = [];
  const api = createCloudApiRequest(async (url, options) => {
    requests.push({ url: String(url), options });
    return requests.length === 1
      ? reply(200, '__Host-ofmp_session=session-token; Path=/; HttpOnly; Secure; SameSite=None')
      : reply();
  });

  await api({ baseUrl: 'https://maps.example.test/ofmp', route: '/api/auth/login', method: 'POST', body: { username: 'map_user' } });
  await api({ baseUrl: 'https://maps.example.test/ofmp', route: '/api/auth/me' });

  assert.equal(requests[0].url, 'https://maps.example.test/ofmp/api/auth/login');
  assert.equal(requests[0].options.headers.Origin, undefined);
  assert.equal(requests[1].options.headers.Cookie, '__Host-ofmp_session=session-token');
  assert.equal(requests[1].options.redirect, 'manual');
});

test('desktop cloud requests reject insecure public URLs and non-file-library routes', async () => {
  const api = createCloudApiRequest(async () => reply());
  await assert.rejects(api({ baseUrl: 'http://maps.example.test/ofmp', route: '/api/auth/me' }), /HTTPS/);
  await assert.rejects(api({ baseUrl: 'https://maps.example.test/ofmp', route: '/api/collaboration/rooms' }), /不允许/);
  await assert.rejects(api({ baseUrl: 'https://maps.example.test/other', route: '/api/auth/me' }), /服务路径/);
});
