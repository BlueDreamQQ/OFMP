import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createCollaborationServer } from '../../server/collaboration-server.mjs';
import { createPresenceStore } from '../../server/presence.mjs';

const WORKSPACE = 'BlueDreamQQ/ofmp-map';

async function withServer(t) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'ofmp-presence-'));
  const service = createCollaborationServer({ dataDir, allowedOrigins: ['http://localhost:4173'] });
  const address = await service.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await service.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  return `http://127.0.0.1:${address.port}`;
}

const post = (base, route, body) => fetch(base + route, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:4173' },
  body: JSON.stringify(body),
});

test('presence lists the editors of one map and ignores other maps', async t => {
  const base = await withServer(t);
  const first = await post(base, '/api/presence', {
    workspace: WORKSPACE, map: 'shared-maps/harbour.ofmp', actor: 'actor-alpha1', name: '蓝梦',
  });
  assert.equal(first.status, 200);
  let peers = (await first.json()).peers;
  assert.deepEqual(peers.map(p => p.name), ['蓝梦']);

  const second = await post(base, '/api/presence', {
    workspace: WORKSPACE, map: 'shared-maps/harbour.ofmp', actor: 'actor-beta22', name: '寒雪',
  });
  peers = (await second.json()).peers;
  assert.deepEqual(peers.map(p => p.name), ['蓝梦', '寒雪']);

  const otherMap = await post(base, '/api/presence', {
    workspace: WORKSPACE, map: 'shared-maps/oldtown.ofmp', actor: 'actor-gamma3', name: 'K',
  });
  assert.deepEqual((await otherMap.json()).peers.map(p => p.name), ['K']);

  const listed = await (await fetch(
    `${base}/api/presence?workspace=${encodeURIComponent(WORKSPACE)}&map=${encodeURIComponent('shared-maps/harbour.ofmp')}`,
  )).json();
  assert.deepEqual(listed.peers.map(p => p.actor), ['actor-alpha1', 'actor-beta22']);
});

test('leaving removes an editor and the overview reports counts per map', async t => {
  const base = await withServer(t);
  await post(base, '/api/presence', { workspace: WORKSPACE, map: 'a.ofmp', actor: 'actor-alpha1', name: 'A' });
  await post(base, '/api/presence', { workspace: WORKSPACE, map: 'a.ofmp', actor: 'actor-beta22', name: 'B' });

  const overview = await (await fetch(`${base}/api/presence/overview?workspace=${encodeURIComponent(WORKSPACE)}`)).json();
  assert.equal(overview.maps['a.ofmp'].length, 2);

  const left = await fetch(`${base}/api/presence`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:4173' },
    body: JSON.stringify({ workspace: WORKSPACE, map: 'a.ofmp', actor: 'actor-alpha1' }),
  });
  assert.deepEqual((await left.json()).peers.map(p => p.actor), ['actor-beta22']);

  const after = await (await fetch(`${base}/api/presence/overview?workspace=${encodeURIComponent(WORKSPACE)}`)).json();
  assert.equal(after.maps['a.ofmp'].length, 1);
});

test('presence rejects malformed workspaces, maps and actors', async t => {
  const base = await withServer(t);
  for (const body of [
    { workspace: 'not a workspace', map: 'a.ofmp', actor: 'actor-alpha1' },
    { workspace: WORKSPACE, map: '../escape.ofmp', actor: 'actor-alpha1' },
    { workspace: WORKSPACE, map: 'a.ofmp', actor: 'short' },
  ]) {
    const response = await post(base, '/api/presence', body);
    assert.equal(response.status, 400, JSON.stringify(body));
  }
});

test('records expire on their own when no heartbeat arrives', () => {
  let now = 1_000_000;
  const store = createPresenceStore({ clock: () => now, ttl: 60_000 });
  store.touch({ workspace: WORKSPACE, map: 'a.ofmp', actor: 'actor-alpha1', name: 'A' });
  assert.equal(store.stats().actors, 1);

  now += 59_000;
  assert.equal(store.stats().actors, 1, 'still inside the TTL');
  store.touch({ workspace: WORKSPACE, map: 'a.ofmp', actor: 'actor-alpha1', name: 'A' });

  now += 61_000;
  assert.equal(store.stats().actors, 0, 'expired after the TTL');
  assert.deepEqual(store.overview({ workspace: WORKSPACE }).maps, {});
});

test('the same actor heartbeating keeps its original join time', () => {
  let now = 5_000;
  const store = createPresenceStore({ clock: () => now, ttl: 60_000 });
  store.touch({ workspace: WORKSPACE, map: 'a.ofmp', actor: 'actor-alpha1', name: 'A' });
  now += 20_000;
  const { peers } = store.touch({ workspace: WORKSPACE, map: 'a.ofmp', actor: 'actor-alpha1', name: 'A' });
  assert.equal(peers.length, 1);
  assert.equal(peers[0].since, 5_000);
});
