import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createProject as createBaseProject } from '../fixtures/ordinary-project.mjs';

globalThis.crypto ??= webcrypto;

const { addFeature, validateProject } = await import('../../src/editor/model/model.js');
const { createProjectTransaction } = await import('../../src/editor/collaboration/project-transactions.js');
const { createCollaborationServer } = await import('../../server/collaboration-server.mjs');

function projectFixture() {
  const project = createBaseProject();
  addFeature(project, 'label_suburb', [{ x: 10, y: 20 }], { name: '南区' });
  addFeature(project, 'label_suburb', [{ x: 30, y: 40 }], { name: '北区' });
  return validateProject(project);
}

const named = (project, id, name) => {
  const copy = structuredClone(project);
  copy.features.find(feature => feature.id === id).name = name;
  return copy;
};

async function call(base, route, { method = 'GET', token, body } = {}) {
  const response = await fetch(base + route, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { response, data: response.headers.get('content-type')?.includes('application/json') ? await response.json() : null };
}

test('creates and joins a persistent room, broadcasts revisions, and rejects same-feature conflicts', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'ofmp-collab-'));
  let service = createCollaborationServer({ dataDir, allowedOrigins: ['*'] });
  let address = await service.listen({ host: '127.0.0.1', port: 0 });
  let base = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    await service.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const initial = projectFixture();
  const created = await call(base, '/api/collaboration/rooms', {
    method: 'POST', body: { project: initial, displayName: '创建者' },
  });
  assert.equal(created.response.status, 201);
  const { roomId, inviteCode, accessToken } = created.data;

  const joined = await call(base, `/api/collaboration/rooms/${roomId}/join`, {
    method: 'POST', body: { inviteCode, displayName: '协作者' },
  });
  assert.equal(joined.response.status, 200);
  assert.notEqual(joined.data.actorId, created.data.actorId);
  assert.equal(joined.data.project.id, initial.id);

  const first = createProjectTransaction(initial,
    named(initial, initial.features[0].id, '南区-新'),
    { actorId: 'untrusted-client-id', baseRevision: 0, clientRevision: 1, label: '改名' });
  const accepted = await call(base, `/api/collaboration/rooms/${roomId}/transactions`, {
    method: 'POST', token: accessToken, body: { transaction: first },
  });
  assert.equal(accepted.response.status, 200);
  assert.equal(accepted.data.revision, 1);

  const conflicting = createProjectTransaction(initial,
    named(initial, initial.features[0].id, '南区-冲突'),
    { actorId: 'other-client', baseRevision: 0, clientRevision: 1, label: '冲突改名' });
  const rejected = await call(base, `/api/collaboration/rooms/${roomId}/transactions`, {
    method: 'POST', token: joined.data.accessToken, body: { transaction: conflicting },
  });
  assert.equal(rejected.response.status, 409);

  await service.close();
  service = createCollaborationServer({ dataDir, allowedOrigins: ['*'] });
  address = await service.listen({ host: '127.0.0.1', port: 0 });
  base = `http://127.0.0.1:${address.port}`;
  const restored = await call(base, `/api/collaboration/rooms/${roomId}`, { token: accessToken });
  assert.equal(restored.response.status, 200);
  assert.equal(restored.data.revision, 1);
  assert.equal(restored.data.project.features[0].name, '南区-新');
});

test('rejects an invalid invitation and unauthenticated room reads', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'ofmp-collab-'));
  const service = createCollaborationServer({ dataDir, allowedOrigins: ['*'] });
  const address = await service.listen({ host: '127.0.0.1', port: 0 });
  const base = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    await service.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const created = await call(base, '/api/collaboration/rooms', {
    method: 'POST', body: { project: projectFixture() },
  });
  const { roomId } = created.data;
  const invalidJoin = await call(base, `/api/collaboration/rooms/${roomId}/join`, {
    method: 'POST', body: { inviteCode: 'wrong-code' },
  });
  const noToken = await call(base, `/api/collaboration/rooms/${roomId}`);
  assert.equal(invalidJoin.response.status, 403);
  assert.equal(noToken.response.status, 401);
});

test('stores a newly created ordinary feature and its nodes in a room', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'ofmp-collab-'));
  const service = createCollaborationServer({ dataDir, allowedOrigins: ['*'] });
  const address = await service.listen({ host: '127.0.0.1', port: 0 });
  const base = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    await service.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const project = projectFixture();
  const created = await call(base, '/api/collaboration/rooms', {
    method: 'POST', body: { project, displayName: '创建者' },
  });
  const nextProject = structuredClone(project);
  const feature = addFeature(nextProject, 'label_suburb', [{ x: 70, y: 80 }], { name: '新增' });
  validateProject(nextProject);
  const transaction = createProjectTransaction(project, nextProject, {
    actorId: created.data.actorId, baseRevision: 0, clientRevision: 1, label: '新增地名',
  });
  const accepted = await call(base, `/api/collaboration/rooms/${created.data.roomId}/transactions`, {
    method: 'POST', token: created.data.accessToken, body: { transaction },
  });
  const snapshot = await call(base, `/api/collaboration/rooms/${created.data.roomId}`, {
    token: created.data.accessToken,
  });

  assert.equal(accepted.response.status, 200);
  assert.equal(accepted.data.revision, 1);
  assert.equal(snapshot.data.project.features.at(-1).id, feature.id);
  assert.ok(snapshot.data.project.nodes[feature.nodes[0]]);
});
