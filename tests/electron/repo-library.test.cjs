const test = require('node:test');
const assert = require('node:assert/strict');
const { createRepoLibrary, parseRepo, rawUrl, apiUrl, parseToken } = require('../../electron/repo-library.cjs');

const project = { format: 'ofmp', schemaVersion: 5, name: '示例城市', nodes: {}, features: [] };
const manifest = {
  version: 1,
  maps: [
    { name: '示例城市', path: 'sample-city.ofmp', author: 'BlueDreamQQ', updated: '2026-11-29' },
    { name: '忽略我', path: '../../etc/passwd' },
  ],
};

const b64 = value => Buffer.from(value, 'utf8').toString('base64');

/** Route requests by method + URL; handlers return { status, json, text }. */
function stub(handler) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const method = (options.method || 'GET').toUpperCase();
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ url, method, body });
    const result = await handler({ url, method, body });
    if (result === undefined) {
      return { ok: false, status: 404, json: async () => ({ message: 'Not Found' }), arrayBuffer: async () => new ArrayBuffer(0) };
    }
    return {
      ok: result.status === undefined || (result.status >= 200 && result.status < 300),
      status: result.status ?? 200,
      json: async () => result.json ?? {},
      arrayBuffer: async () => new TextEncoder().encode(result.text ?? '').buffer,
    };
  };
  return { fetchImpl, calls };
}

test('repo parsing accepts owner/repo and gitee URLs only', () => {
  assert.equal(parseRepo('BlueDreamQQ/ofmp-map'), 'BlueDreamQQ/ofmp-map');
  assert.equal(parseRepo('https://gitee.com/BlueDreamQQ/ofmp-map.git'), 'BlueDreamQQ/ofmp-map');
  assert.throws(() => parseRepo('https://evil.example.com/a/b'), /gitee\.com/);
  assert.throws(() => parseRepo('not a repo'), /用户名\/仓库名/);
});

test('anonymous raw url stays on gitee under the configured directory', () => {
  assert.equal(
    rawUrl({ repo: 'BlueDreamQQ/ofmp-map', branch: 'main', dir: 'shared-maps', file: 'city.ofmp' }),
    'https://gitee.com/BlueDreamQQ/ofmp-map/raw/main/shared-maps/city.ofmp',
  );
  assert.throws(() => rawUrl({ repo: 'a/b', branch: 'main', dir: 'shared-maps', file: '../../secret.ofmp' }), /路径无效/);
  assert.throws(() => rawUrl({ repo: 'a/b', branch: '../main', dir: 'shared-maps', file: 'a.ofmp' }), /分支/);
});

test('contents api url points at the v5 endpoint', () => {
  const url = apiUrl({ repo: 'a/b', branch: 'main', dir: 'shared-maps', file: 'city.ofmp' });
  assert.equal(url, 'https://gitee.com/api/v5/repos/a/b/contents/shared-maps/city.ofmp?ref=main');
});

test('tokens are validated before use', () => {
  assert.equal(parseToken('abcdef123456'), 'abcdef123456');
  assert.throws(() => parseToken(''), /访问令牌/);
  assert.throws(() => parseToken('has space'), /不支持的字符/);
});

test('list reads index.json anonymously', async () => {
  const { fetchImpl, calls } = stub(() => ({ text: JSON.stringify(manifest) }));
  const library = createRepoLibrary(fetchImpl);
  const result = await library.list({ repo: 'BlueDreamQQ/ofmp-map', branch: 'main', dir: 'shared-maps' });
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/raw\/main\/shared-maps\/index\.json$/);
  assert.deepEqual(result.maps.map(map => map.path), ['sample-city.ofmp']);
});

test('list with a token uses the contents api for private repositories', async () => {
  const { fetchImpl, calls } = stub(() => ({ json: { content: b64(JSON.stringify(manifest)), sha: 'abc' } }));
  const library = createRepoLibrary(fetchImpl);
  const result = await library.list({ repo: 'a/private', branch: 'main', dir: 'shared-maps', token: 'token12345678' });
  assert.match(calls[0].url, /\/api\/v5\/repos\/a\/private\/contents\/shared-maps\/index\.json\?ref=main&access_token=token12345678$/);
  assert.equal(result.maps.length, 1);
});

test('read refuses files that are not OFMP projects', async () => {
  const { fetchImpl } = stub(() => ({ text: JSON.stringify({ hello: 'world' }) }));
  const library = createRepoLibrary(fetchImpl);
  await assert.rejects(() => library.read({ repo: 'a/b', path: 'other.json' }), /不是 OFMP 地图/);
});

test('read returns the project payload', async () => {
  const { fetchImpl } = stub(() => ({ text: JSON.stringify(project) }));
  const library = createRepoLibrary(fetchImpl);
  const result = await library.read({ repo: 'a/b', path: 'sample-city.ofmp' });
  assert.equal(result.name, '示例城市');
});

test('list reports a readable error when the repository is not public', async () => {
  const library = createRepoLibrary(stub(() => undefined).fetchImpl);
  await assert.rejects(() => library.list({ repo: 'a/b' }), /仓库返回 404/);
});

test('publish uploads a new map and registers it in the manifest', async () => {
  const { fetchImpl, calls } = stub(({ url, method }) => {
    if (url.includes('city.ofmp') && method === 'GET') return undefined;            // not present yet
    if (url.includes('city.ofmp') && method === 'POST') return { json: { content: { sha: 'new1' } } };
    if (url.includes('index.json')) {
      return { json: { content: b64(JSON.stringify(manifest)), sha: 'idx1' } };
    }
    return undefined;
  });
  const library = createRepoLibrary(fetchImpl);
  const result = await library.publish({
    repo: 'a/b', branch: 'main', dir: 'shared-maps', path: 'city.ofmp',
    project, token: 'token12345678', name: '新城市', author: 'tester',
  });

  assert.equal(calls[0].method, 'GET');
  const upload = calls.find(call => call.method === 'POST' && call.url.includes('city.ofmp'));
  assert.equal(JSON.parse(Buffer.from(upload.body.content, 'base64').toString('utf8')).name, '示例城市');
  assert.equal(upload.body.sha, undefined);

  const manifestWrite = calls.filter(call => call.method === 'POST' && call.url.includes('index.json')).at(-1);
  const written = JSON.parse(Buffer.from(manifestWrite.body.content, 'base64').toString('utf8'));
  assert.equal(written.maps.length, 2, 'unnamed unsafe entry was dropped by the earlier list, manifest keeps both');
  assert.equal(written.maps.at(-1).path, 'city.ofmp');
  assert.equal(written.maps.at(-1).name, '新城市');
  assert.equal(manifestWrite.body.sha, 'idx1');
  assert.equal(result.replaced, false);
});

test('publish updates an existing file using its sha', async () => {
  const { fetchImpl, calls } = stub(({ url, method }) => {
    if (url.includes('city.ofmp') && method === 'GET') return { json: { content: b64('{}'), sha: 'oldsha' } };
    if (url.includes('city.ofmp') && method === 'POST') return { json: {} };
    if (url.includes('index.json')) return { json: { content: b64(JSON.stringify(manifest)), sha: 'idx1' } };
    return undefined;
  });
  const library = createRepoLibrary(fetchImpl);
  const result = await library.publish({
    repo: 'a/b', path: 'city.ofmp', project, token: 'token12345678',
  });
  const upload = calls.find(call => call.method === 'POST' && call.url.includes('city.ofmp'));
  assert.equal(upload.body.sha, 'oldsha');
  assert.equal(result.replaced, true);
});

test('publish refuses to run without a token or with an unsafe path', async () => {
  const library = createRepoLibrary(stub(() => ({ json: {} })).fetchImpl);
  await assert.rejects(() => library.publish({ repo: 'a/b', path: 'city.ofmp', project }), /访问令牌/);
  await assert.rejects(
    () => library.publish({ repo: 'a/b', path: '../evil.ofmp', project, token: 'token12345678' }),
    /路径无效/,
  );
  await assert.rejects(
    () => library.publish({ repo: 'a/b', path: 'city.ofmp', project: { format: 'x' }, token: 'token12345678' }),
    /只能上传 OFMP 地图/,
  );
});

test('whoami identifies the token holder', async () => {
  const { fetchImpl, calls } = stub(({ url }) => url.includes('/api/v5/user?')
    ? { json: { login: 'alice', name: 'Alice' } }
    : undefined);
  const library = createRepoLibrary(fetchImpl);
  const who = await library.whoami({ token: 'token12345678' });
  assert.deepEqual(who, { login: 'alice', name: 'Alice' });
  assert.match(calls[0].url, /\/api\/v5\/user\?access_token=token12345678$/);
});

test('whoami reports a rejected token clearly', async () => {
  const library = createRepoLibrary(stub(() => ({ status: 401, json: { message: 'Bad credentials' } })).fetchImpl);
  await assert.rejects(() => library.whoami({ token: 'token12345678' }), /令牌无效/);
});

test('createSpace creates a private repository and seeds the index', async () => {
  const { fetchImpl, calls } = stub(({ url }) => {
    if (url.includes('/api/v5/user?')) return { json: { login: 'alice' } };
    if (url.endsWith('/api/v5/user/repos')) return { json: { default_branch: 'master' } };
    if (url.includes('/contents/shared-maps/index.json')) return { json: {} };
    return undefined;
  });
  const library = createRepoLibrary(fetchImpl);
  const created = await library.createSpace({ token: 'token12345678', name: 'ofmp-private' });
  assert.deepEqual(created, { repo: 'alice/ofmp-private', branch: 'master', dir: 'shared-maps', login: 'alice' });

  const createCall = calls.find(call => call.method === 'POST' && call.url.endsWith('/api/v5/user/repos'));
  assert.equal(createCall.body.name, 'ofmp-private');
  assert.equal(createCall.body.private, true);

  const seed = calls.find(call => call.method === 'POST' && call.url.includes('index.json'));
  const seeded = JSON.parse(Buffer.from(seed.body.content, 'base64').toString('utf8'));
  assert.deepEqual(seeded, { version: 1, maps: [] });
});

test('createSpace refuses names Gitee would reject', async () => {
  const library = createRepoLibrary(stub(() => ({ json: { login: 'alice' } })).fetchImpl);
  await assert.rejects(() => library.createSpace({ token: 'token12345678', name: 'a b' }), /仓库名/);
});


test('publish can upload without listing the map in the workspace', async () => {
  const { fetchImpl, calls } = stub(({ url, method }) => {
    if (url.includes('draft.ofmp') && method === 'GET') return undefined;
    if (url.includes('draft.ofmp') && method === 'POST') return { json: {} };
    return undefined;
  });
  const library = createRepoLibrary(fetchImpl);
  const result = await library.publish({
    repo: 'a/b', path: 'draft.ofmp', project, token: 'token12345678', listed: false,
  });
  assert.equal(result.listed, false);
  assert.equal(calls.some(call => call.method === 'POST' && call.url.includes('index.json')), false, 'manifest must not be touched');
});