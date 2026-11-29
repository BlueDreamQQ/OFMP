const test = require('node:test');
const assert = require('node:assert/strict');
const { createRepoLibrary, parseRepo, rawUrl } = require('../../electron/repo-library.cjs');

const manifest = {
  version: 1,
  maps: [
    { name: '示例城市', path: 'sample-city.ofmp', author: 'BlueDreamQQ', updated: '2026-11-29' },
    { name: '忽略我', path: '../../etc/passwd' },
  ],
};

const project = { format: 'ofmp', schemaVersion: 5, name: '示例城市', nodes: {}, features: [] };

function stubFetch(routes) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    const body = routes[url];
    if (body === undefined) return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
    return {
      ok: true, status: 200,
      arrayBuffer: async () => new TextEncoder().encode(typeof body === 'string' ? body : JSON.stringify(body)).buffer,
    };
  };
  return { fetchImpl, calls };
}

test('repo parsing accepts owner/repo and gitee URLs only', () => {
  assert.equal(parseRepo('BlueDreamQQ/ofmp-maps'), 'BlueDreamQQ/ofmp-maps');
  assert.equal(parseRepo('https://gitee.com/BlueDreamQQ/ofmp-maps.git'), 'BlueDreamQQ/ofmp-maps');
  assert.throws(() => parseRepo('https://evil.example.com/a/b'), /gitee\.com/);
  assert.throws(() => parseRepo('not a repo'), /用户名\/仓库名/);
});

test('raw url stays on gitee and under the configured directory', () => {
  assert.equal(
    rawUrl({ repo: 'BlueDreamQQ/ofmp-maps', branch: 'main', dir: 'shared-maps', file: 'city.ofmp' }),
    'https://gitee.com/BlueDreamQQ/ofmp-maps/raw/main/shared-maps/city.ofmp',
  );
  assert.throws(() => rawUrl({ repo: 'a/b', branch: 'main', dir: 'shared-maps', file: '../../secret.ofmp' }), /路径无效/);
  assert.throws(() => rawUrl({ repo: 'a/b', branch: '../main', dir: 'shared-maps', file: 'a.ofmp' }), /分支/);
});

test('list reads index.json and drops unsafe entries', async () => {
  const { fetchImpl, calls } = stubFetch({
    'https://gitee.com/BlueDreamQQ/ofmp-maps/raw/main/shared-maps/index.json': manifest,
  });
  const library = createRepoLibrary(fetchImpl);
  const result = await library.list({ repo: 'BlueDreamQQ/ofmp-maps', branch: 'main', dir: 'shared-maps' });
  assert.equal(calls.length, 1);
  assert.deepEqual(result.maps.map(map => map.path), ['sample-city.ofmp']);
  assert.equal(result.maps[0].name, '示例城市');
});

test('list reports a readable error when the repository is not public', async () => {
  const library = createRepoLibrary(stubFetch({}).fetchImpl);
  await assert.rejects(
    () => library.list({ repo: 'BlueDreamQQ/ofmp-maps' }),
    /仓库返回 404/,
  );
});

test('read refuses files that are not OFMP projects', async () => {
  const { fetchImpl } = stubFetch({
    'https://gitee.com/a/b/raw/main/shared-maps/other.json': { hello: 'world' },
  });
  const library = createRepoLibrary(fetchImpl);
  await assert.rejects(() => library.read({ repo: 'a/b', path: 'other.json' }), /不是 OFMP 地图/);
});

test('read returns the project payload', async () => {
  const { fetchImpl } = stubFetch({
    'https://gitee.com/a/b/raw/main/shared-maps/sample-city.ofmp': project,
  });
  const library = createRepoLibrary(fetchImpl);
  const result = await library.read({ repo: 'a/b', path: 'sample-city.ofmp' });
  assert.equal(result.format, 'ofmp');
  assert.equal(result.name, '示例城市');
});
