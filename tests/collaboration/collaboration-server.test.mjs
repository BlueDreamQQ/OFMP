import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createProject as createBaseProject } from '../fixtures/ordinary-project.mjs';

globalThis.crypto ??= webcrypto;

const { addFeature, validateProject } = await import('../../src/editor/model/model.js');
const { createProjectTransaction } = await import('../../src/editor/collaboration/project-transactions.js');
const { createCollaborationServer } = await import('../../server/collaboration-server.mjs');

test('serves the browser editor under /ofmp and keeps the website API path available', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'ofmp-web-data-'));
  const webRoot = await mkdtemp(path.join(os.tmpdir(), 'ofmp-web-root-'));
  await writeFile(path.join(webRoot, 'index.html'), '<!doctype html><title>OFMP web</title>');
  const origin = 'https://wiki.example.test';
  const service = createCollaborationServer({ dataDir, webRoot, allowedOrigins: [origin] });
  const address = await service.listen({ host: '127.0.0.1', port: 0 });
  const base = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    await service.close();
    await Promise.all([
      rm(dataDir, { recursive: true, force: true }),
      rm(webRoot, { recursive: true, force: true }),
    ]);
  });

  const page = await fetch(`${base}/ofmp/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /OFMP web/);
  assert.match(page.headers.get('content-type'), /text\/html/);

  const health = await fetch(`${base}/ofmp/api/health`, { headers: { Origin: origin } });
  assert.equal(health.status, 200);
  assert.equal(health.headers.get('access-control-allow-origin'), origin);

  const websiteApi = await fetch(`${base}/api/health`);
  assert.equal(websiteApi.status, 200);
});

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

async function call(base, route, { method = 'GET', token, cookie, origin, body } = {}) {
  const response = await fetch(base + route, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
      ...(origin ? { Origin: origin } : {}),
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

test('invite-only member accounts isolate private maps and share editable maps with revision checks', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'ofmp-members-'));
  const origin = 'http://localhost:4173';
  let service = createCollaborationServer({
    dataDir, allowedOrigins: [origin], registrationInviteCode: 'team-invite-code', secureCookies: false,
  });
  const address = await service.listen({ host: '127.0.0.1', port: 0 });
  const base = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    await service.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const anonymousFiles = await call(base, '/api/files', { origin });
  assert.equal(anonymousFiles.response.status, 401);
  const invalidInvite = await call(base, '/api/auth/register', {
    method: 'POST', origin,
    body: { inviteCode: 'wrong', username: 'Guest_1', password: 'correct horse battery' },
  });
  assert.equal(invalidInvite.response.status, 403);

  const alicePassword = 'mapmaker phrase alpha';
  const alice = await call(base, '/api/auth/register', {
    method: 'POST', origin,
    body: { inviteCode: 'team-invite-code', username: 'Alice_1', password: alicePassword },
  });
  assert.equal(alice.response.status, 201);
  const cookieHeader = alice.response.headers.get('set-cookie');
  assert.match(cookieHeader, /HttpOnly/);
  assert.match(cookieHeader, /SameSite=Lax/);
  const aliceCookie = cookieHeader.split(';')[0];
  const project = projectFixture();
  const own = await call(base, '/api/files', {
    method: 'POST', origin, cookie: aliceCookie,
    body: { project, name: '私人地图', visibility: 'private' },
  });
  const shared = await call(base, '/api/files', {
    method: 'POST', origin, cookie: aliceCookie,
    body: { project, name: '团队地图', visibility: 'shared' },
  });
  assert.equal(own.response.status, 201);
  assert.equal(shared.response.status, 201);

  const bob = await call(base, '/api/auth/register', {
    method: 'POST', origin,
    body: { inviteCode: 'team-invite-code', username: 'Bob_22', password: 'railway phrase beta' },
  });
  assert.equal(bob.response.status, 201);
  const bobCookie = bob.response.headers.get('set-cookie').split(';')[0];
  const bobFiles = await call(base, '/api/files', { cookie: bobCookie, origin });
  assert.deepEqual(bobFiles.data.files.map(file => file.id), [shared.data.file.id]);
  const privateRead = await call(base, `/api/files/${own.data.file.id}`, { cookie: bobCookie, origin });
  assert.equal(privateRead.response.status, 404);

  const changed = named(project, project.features[0].id, '团队共同修改');
  const saved = await call(base, `/api/files/${shared.data.file.id}`, {
    method: 'PUT', origin, cookie: bobCookie,
    body: { baseRevision: 0, project: changed },
  });
  assert.equal(saved.response.status, 200);
  assert.equal(saved.data.file.revision, 1);
  const stale = await call(base, `/api/files/${shared.data.file.id}`, {
    method: 'PUT', origin, cookie: aliceCookie,
    body: { baseRevision: 0, project },
  });
  assert.equal(stale.response.status, 409);

  const forbiddenShare = await call(base, `/api/files/${own.data.file.id}`, {
    method: 'PATCH', origin, cookie: bobCookie,
    body: { baseRevision: 0, visibility: 'shared' },
  });
  assert.equal(forbiddenShare.response.status, 404);
  const sharePrivate = await call(base, `/api/files/${own.data.file.id}`, {
    method: 'PATCH', origin, cookie: aliceCookie,
    body: { baseRevision: 0, visibility: 'shared' },
  });
  assert.equal(sharePrivate.data.file.revision, 1);
  const bobSeesShared = await call(base, '/api/files', { cookie: bobCookie, origin });
  assert.equal(bobSeesShared.data.files.length, 2);
  const makePrivate = await call(base, `/api/files/${own.data.file.id}`, {
    method: 'PATCH', origin, cookie: aliceCookie,
    body: { baseRevision: 1, visibility: 'private' },
  });
  assert.equal(makePrivate.data.file.revision, 2);
  const bobNoLongerSees = await call(base, '/api/files', { cookie: bobCookie, origin });
  assert.deepEqual(bobNoLongerSees.data.files.map(file => file.id), [shared.data.file.id]);

  const deniedOrigin = await call(base, '/api/auth/me', { origin: 'https://outside.example' });
  assert.equal(deniedOrigin.response.status, 403);
  const opaqueOrigin = await call(base, '/api/auth/me', { origin: 'null' });
  assert.equal(opaqueOrigin.response.status, 403);
  await service.close();
  service = createCollaborationServer({
    dataDir, allowedOrigins: [origin], registrationInviteCode: 'team-invite-code', secureCookies: false,
  });
  const restartedAddress = await service.listen({ host: '127.0.0.1', port: 0 });
  const restartedBase = `http://127.0.0.1:${restartedAddress.port}`;
  const login = await call(restartedBase, '/api/auth/login', {
    method: 'POST', origin, body: { username: 'alice_1', password: alicePassword },
  });
  assert.equal(login.response.status, 200);
  const loggedInFiles = await call(restartedBase, '/api/files', {
    origin, cookie: login.response.headers.get('set-cookie').split(';')[0],
  });
  assert.deepEqual(new Set(loggedInFiles.data.files.map(file => file.id)),
    new Set([own.data.file.id, shared.data.file.id]));

  const accountStore = await readFile(path.join(dataDir, 'members.json'), 'utf8');
  assert.equal(accountStore.includes(alicePassword), false);
  assert.match(accountStore, /passwordHash/);
});

test('can require HTTPS before serving account and file routes', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'ofmp-https-'));
  const service = createCollaborationServer({
    dataDir, allowedOrigins: ['http://localhost:4173'], requireSecureTransport: true, secureCookies: true,
  });
  const address = await service.listen({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await service.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const response = await call(`http://127.0.0.1:${address.port}`, '/api/auth/me', {
    origin: 'http://localhost:4173',
  });
  assert.equal(response.response.status, 400);
  assert.match(response.data.error, /HTTPS/);
});

test('new accounts stay pending until an administrator approves them', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'ofmp-approval-'));
  const origin = 'http://localhost:4173';
  const adminToken = 'review-token-9f2c';
  const service = createCollaborationServer({
    dataDir, allowedOrigins: [origin], registrationInviteCode: 'team-invite-code', adminToken, secureCookies: false,
  });
  const address = await service.listen({ host: '127.0.0.1', port: 0 });
  const base = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    await service.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const password = 'correct horse battery';
  const registered = await call(base, '/api/auth/register', {
    method: 'POST', origin,
    body: { inviteCode: 'team-invite-code', username: 'carol_1', password },
  });
  assert.equal(registered.response.status, 202);
  assert.equal(registered.data.pending, true);
  assert.equal(registered.response.headers.get('set-cookie'), null, 'pending accounts get no session');

  const blocked = await call(base, '/api/auth/login', {
    method: 'POST', origin, body: { username: 'carol_1', password },
  });
  assert.equal(blocked.response.status, 403);
  assert.match(blocked.data.error, /审核/);

  const wrongAdmin = await fetch(`${base}/api/admin/members`, { headers: { 'X-Admin-Token': 'wrong' } });
  assert.equal(wrongAdmin.status, 403);

  const listed = await fetch(`${base}/api/admin/members`, { headers: { 'X-Admin-Token': adminToken } });
  const roster = await listed.json();
  assert.equal(roster.approvalRequired, true);
  assert.deepEqual(roster.members.map(member => [member.username, member.status]), [['carol_1', 'pending']]);

  const approve = await fetch(`${base}/api/admin/members/carol_1`, {
    method: 'POST',
    headers: { 'X-Admin-Token': adminToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'approved', reviewer: 'BlueDream' }),
  });
  assert.equal(approve.status, 200);
  const approved = await approve.json();
  assert.equal(approved.member.reviewedBy, 'BlueDream');

  const rosterAfter = await (await fetch(`${base}/api/admin/members`, { headers: { 'X-Admin-Token': adminToken } })).json();
  assert.equal(rosterAfter.members[0].reviewedBy, 'BlueDream');
  const audit = await (await fetch(`${base}/api/admin/audit`, { headers: { 'X-Admin-Token': adminToken } })).json();
  assert.equal(audit.entries.length, 1);
  assert.deepEqual(
    { reviewer: audit.entries[0].reviewer, username: audit.entries[0].username, from: audit.entries[0].from, to: audit.entries[0].to },
    { reviewer: 'BlueDream', username: 'carol_1', from: 'pending', to: 'approved' },
  );

  const login = await call(base, '/api/auth/login', {
    method: 'POST', origin, body: { username: 'carol_1', password },
  });
  assert.equal(login.response.status, 200);
  const cookie = login.response.headers.get('set-cookie').split(';')[0];

  const created = await call(base, '/api/files', {
    method: 'POST', origin, cookie,
    body: { project: projectFixture(), name: '我的云端私人地图', visibility: 'private' },
  });
  assert.equal(created.response.status, 201);

  const mine = await call(base, '/api/files', { origin, cookie });
  assert.equal(mine.response.status, 200);
  assert.equal(mine.data.files.length, 1);
  assert.equal(mine.data.files[0].ownedByMe, true);
  assert.equal(mine.data.files[0].visibility, 'private');

  // Revoking approval must also drop the live session.
  await fetch(`${base}/api/admin/members/carol_1`, {
    method: 'POST',
    headers: { 'X-Admin-Token': adminToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'rejected' }),
  });
  const revoked = await call(base, '/api/files', { origin, cookie });
  assert.ok([401, 403].includes(revoked.response.status), 'session must stop working after rejection');
});

test('serves the admin review page with and without the site path prefix', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'ofmp-admin-page-'));
  const service = createCollaborationServer({ dataDir, adminToken: 'review-token', allowedOrigins: ['http://localhost:4173'] });
  const address = await service.listen({ host: '127.0.0.1', port: 0 });
  const base = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    await service.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const redirect = await fetch(`${base}/admin`, { redirect: 'manual' });
  assert.equal(redirect.status, 308);
  assert.equal(redirect.headers.get('location'), '/admin/');

  for (const route of ['/admin/', '/ofmp/admin/']) {
    const page = await fetch(base + route);
    assert.equal(page.status, 200, route);
    assert.match(page.headers.get('content-type'), /text\/html/);
    assert.match(await page.text(), /OFMP 成员审核/);
  }

  const prefixedRedirect = await fetch(`${base}/ofmp/admin`, { redirect: 'manual' });
  assert.equal(prefixedRedirect.headers.get('location'), '/ofmp/admin/');

  const unauthorized = await fetch(`${base}/api/admin/audit`);
  assert.equal(unauthorized.status, 403);
});
