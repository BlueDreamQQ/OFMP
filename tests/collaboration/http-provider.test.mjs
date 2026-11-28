import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createProject as createBaseProject } from '../fixtures/ordinary-project.mjs';

globalThis.crypto ??= webcrypto;

const { addFeature, validateProject } = await import('../../src/editor/model/model.js');
const { ProjectTransactionBridge, applyProjectTransaction } =
  await import('../../src/editor/collaboration/project-transactions.js');
const { HttpCollaborationProvider } =
  await import('../../src/editor/collaboration/http-collaboration-provider.js');
const { createCollaborationServer } = await import('../../server/collaboration-server.mjs');

function projectFixture() {
  const project = createBaseProject();
  addFeature(project, 'label_suburb', [{ x: 10, y: 20 }], { name: '东侧' });
  addFeature(project, 'label_suburb', [{ x: 30, y: 40 }], { name: '西侧' });
  return validateProject(project);
}

const waitFor = async condition => {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail('等待协作同步超时');
};
const bridgeApi = bridge => ({
  subscribeLocalTransactions: listener => bridge.subscribe(listener),
  setSessionContext: context => bridge.setSessionContext(context),
  clearSessionContext: () => bridge.clearSessionContext(),
});

test('two providers send local edits and apply remote edits through live events', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'ofmp-provider-'));
  const server = createCollaborationServer({ dataDir, allowedOrigins: ['*'] });
  const address = await server.listen({ host: '127.0.0.1', port: 0 });
  const project = projectFixture();
  const incoming = [];
  const ownerBridge = new ProjectTransactionBridge();
  const guestBridge = new ProjectTransactionBridge();
  let guestProject = structuredClone(project);
  let owner, guest;
  t.after(async () => {
    await owner?.leave();
    await guest?.leave();
    await server.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  owner = new HttpCollaborationProvider({ bridge: bridgeApi(ownerBridge) });
  const invitation = await owner.createRoom({
    baseUrl: `http://127.0.0.1:${address.port}`, project, displayName: '桌面端',
  });
  guest = new HttpCollaborationProvider({
    bridge: bridgeApi(guestBridge),
    onRemoteTransaction: async (transaction, revision) => {
      const result = applyProjectTransaction(guestProject, transaction, revision - 1);
      guestProject = result.project;
      incoming.push(transaction);
    },
  });
  await guest.joinRoom({
    baseUrl: `http://127.0.0.1:${address.port}`,
    roomId: invitation.roomId,
    inviteCode: invitation.inviteCode,
    displayName: '浏览器端',
  });

  const after = structuredClone(project);
  after.features[0].name = '东侧新名称';
  ownerBridge.commit(ownerBridge.begin(project), after, { label: '改地名', clientRevision: 1 });
  await waitFor(() => incoming.length === 1 && guest.getState().revision === 1);

  assert.equal(guestProject.features[0].name, '东侧新名称');
  assert.equal(owner.getState().revision, 1);
  assert.equal(owner.getState().status, 'online');
  assert.equal(guest.getState().status, 'online');
});

test('refuses plaintext collaboration endpoints outside the local machine', async () => {
  const bridge = {
    subscribeLocalTransactions: () => () => {},
    setSessionContext() {},
    clearSessionContext() {},
  };
  const provider = new HttpCollaborationProvider({ bridge });
  await assert.rejects(provider.createRoom({ baseUrl: 'http://collab.example.com', project: {} }), /HTTPS/);
});
