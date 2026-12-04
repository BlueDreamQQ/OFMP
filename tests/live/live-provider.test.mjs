import test from 'node:test';
import assert from 'node:assert/strict';
import { createLiveProvider, liveActorId } from '../../src/editor/live/live-provider.js';

const WORKSPACE = 'BlueDreamQQ/ofmp-map';

function stubFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : null });
    const result = handler({ url, method: options.method || 'GET' });
    if (result === 'reject') throw new Error('network down');
    if (result === 'timeout') {
      const error = new Error('aborted');
      error.name = 'AbortError';
      throw error;
    }
    return {
      ok: result.status === undefined || result.status < 400,
      status: result.status ?? 200,
      json: async () => result.json ?? {},
    };
  };
  return { fetchImpl, calls };
}

test('stays offline and resolves quietly when no server is configured', async () => {
  const provider = createLiveProvider({ getBaseUrl: () => '' });
  const result = await provider.heartbeat({ workspace: WORKSPACE, map: 'a.ofmp', actor: 'actor-12345678', name: 'A' });
  assert.equal(result.connected, false);
  assert.deepEqual(result.peers, []);
  assert.equal(provider.connected, false);
  assert.equal(provider.configured, false);
});

test('heartbeat reports peers from the server', async () => {
  const { fetchImpl, calls } = stubFetch(() => ({ json: { peers: [{ actor: 'actor-1', name: '蓝梦', since: 1 }] } }));
  const provider = createLiveProvider({ getBaseUrl: () => 'http://127.0.0.1:8787/', fetchImpl });
  const result = await provider.heartbeat({ workspace: WORKSPACE, map: 'shared-maps/a.ofmp', actor: 'actor-12345678', name: '蓝梦' });
  assert.equal(result.connected, true);
  assert.deepEqual(result.peers.map(peer => peer.name), ['蓝梦']);
  assert.equal(calls[0].url, 'http://127.0.0.1:8787/api/presence', 'trailing slash must be trimmed');
  assert.deepEqual(calls[0].body, { workspace: WORKSPACE, map: 'shared-maps/a.ofmp', actor: 'actor-12345678', name: '蓝梦' });
  assert.equal(provider.connected, true);
});

test('overview returns per-map editor lists', async () => {
  const { fetchImpl } = stubFetch(() => ({ json: { maps: { 'a.ofmp': [{ name: 'A' }], 'b.ofmp': [{ name: 'B' }, { name: 'C' }] } } }));
  const provider = createLiveProvider({ getBaseUrl: () => 'http://127.0.0.1:8787', fetchImpl });
  const result = await provider.overview({ workspace: WORKSPACE });
  assert.equal(result.connected, true);
  assert.equal(result.maps['b.ofmp'].length, 2);
});

test('a dead server degrades to offline instead of throwing', async () => {
  const provider = createLiveProvider({ getBaseUrl: () => 'http://127.0.0.1:8787', fetchImpl: stubFetch(() => 'reject').fetchImpl });
  const result = await provider.overview({ workspace: WORKSPACE });
  assert.equal(result.connected, false);
  assert.deepEqual(result.maps, {});
  assert.equal(provider.error, 'network down');
});

test('an HTTP error is reported as not connected and keeps the status', async () => {
  const provider = createLiveProvider({ getBaseUrl: () => 'http://127.0.0.1:8787', fetchImpl: stubFetch(() => ({ status: 503 })).fetchImpl });
  const result = await provider.peers({ workspace: WORKSPACE, map: 'a.ofmp' });
  assert.equal(result.connected, false);
  assert.equal(provider.connected, false);
  assert.match(provider.error, /503/);
});

test('a hanging request times out and resolves offline', async () => {
  const provider = createLiveProvider({
    getBaseUrl: () => 'http://127.0.0.1:8787',
    fetchImpl: stubFetch(() => 'timeout').fetchImpl,
    timeoutMs: 20,
  });
  const result = await provider.leave({ workspace: WORKSPACE, map: 'a.ofmp', actor: 'actor-12345678' });
  assert.equal(result.connected, false);
  assert.equal(provider.error, '连接超时');
});

test('actor ids are stable, well formed and independent of the server', () => {
  const store = new Map();
  const storage = { getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) };
  const first = liveActorId(storage);
  const second = liveActorId(storage);
  assert.equal(first, second);
  assert.match(first, /^[A-Za-z0-9_-]{8,64}$/);
});
