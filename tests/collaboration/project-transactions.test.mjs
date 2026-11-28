import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { createProject as createBaseProject } from '../fixtures/ordinary-project.mjs';

globalThis.crypto ??= webcrypto;

const { addFeature, validateProject } = await import('../../src/editor/model/model.js');
const {
  ProjectTransactionBridge,
  ProjectTransactionConflictError,
  UnsupportedProjectTransactionError,
  applyProjectTransaction,
  createProjectTransaction,
} = await import('../../src/editor/collaboration/project-transactions.js');

function projectWithLabels() {
  const project = createBaseProject();
  addFeature(project, 'label_suburb', [{ x: 10, y: 20 }], { name: '东区' });
  addFeature(project, 'label_suburb', [{ x: 30, y: 40 }], { name: '西区' });
  return validateProject(project);
}

function changedName(project, featureId, name) {
  const next = structuredClone(project);
  next.features.find(feature => feature.id === featureId).name = name;
  return next;
}

function transaction(before, after, actorId = 'tester') {
  return createProjectTransaction(before, after, {
    actorId, baseRevision: 0, clientRevision: 1, label: '测试编辑',
  });
}

test('creates and applies point metadata and node move transactions', () => {
  const before = projectWithLabels();
  const feature = before.features[0];
  const after = changedName(before, feature.id, '新东区');
  after.nodes[feature.nodes[0]].x += 5;

  const tx = transaction(before, after);
  assert.deepEqual(new Set(tx.operations.map(operation => operation.type)),
    new Set(['feature.replace', 'node.move']));

  const result = applyProjectTransaction(before, tx, 0);
  assert.equal(result.revision, 1);
  assert.equal(result.project.features[0].name, '新东区');
  assert.equal(result.project.nodes[feature.nodes[0]].x, before.nodes[feature.nodes[0]].x + 5);
});

test('merges stale transactions that touch different features', () => {
  const base = projectWithLabels();
  const first = transaction(base, changedName(base, base.features[0].id, '东区A'), 'user-a');
  const second = transaction(base, changedName(base, base.features[1].id, '西区B'), 'user-b');
  const afterFirst = applyProjectTransaction(base, first, 0);
  const afterSecond = applyProjectTransaction(afterFirst.project, second, afterFirst.revision);

  assert.equal(afterSecond.project.features[0].name, '东区A');
  assert.equal(afterSecond.project.features[1].name, '西区B');
  assert.equal(afterSecond.revision, 2);
});

test('rejects stale transactions that edit the same feature', () => {
  const base = projectWithLabels();
  const first = transaction(base, changedName(base, base.features[0].id, '东区A'), 'user-a');
  const second = transaction(base, changedName(base, base.features[0].id, '东区B'), 'user-b');
  const afterFirst = applyProjectTransaction(base, first, 0);

  assert.throws(() => applyProjectTransaction(afterFirst.project, second, afterFirst.revision),
    ProjectTransactionConflictError);
});

test('creates and removes ordinary features together with their private nodes', () => {
  const before = projectWithLabels();
  const mutable = structuredClone(before);
  const feature = addFeature(mutable, 'label_suburb', [{ x: 50, y: 60 }], { name: '新增' });
  const added = validateProject(mutable);
  const create = transaction(before, added);
  assert.deepEqual(new Set(create.operations.map(operation => operation.type)),
    new Set(['node.add', 'feature.add']));
  const afterCreate = applyProjectTransaction(before, create, 0);
  assert.equal(afterCreate.project.features.at(-1).id, feature.id);
  assert.deepEqual(afterCreate.project, added);

  const removed = structuredClone(added);
  removed.features = removed.features.filter(item => item.id !== feature.id);
  for (const nodeId of feature.nodes) delete removed.nodes[nodeId];
  const removalTarget = validateProject(removed);
  const remove = transaction(added, removalTarget);
  assert.deepEqual(new Set(remove.operations.map(operation => operation.type)),
    new Set(['feature.remove', 'node.remove']));
  const afterRemove = applyProjectTransaction(added, remove, 1);
  assert.equal(afterRemove.project.features.some(item => item.id === feature.id), false);
  assert.deepEqual(afterRemove.project, removalTarget);
});

test('rejects deletion of nodes still shared by retained features', () => {
  const before = projectWithLabels();
  const sharedNodeId = before.features[0].nodes[0];
  before.features[1].nodes[0] = sharedNodeId;
  const after = structuredClone(before);
  after.features = after.features.filter(item => item.id !== before.features[0].id);
  delete after.nodes[sharedNodeId];

  assert.throws(() => transaction(before, after), UnsupportedProjectTransactionError);
});

test('rejects forged feature additions that attach to existing nodes', () => {
  const before = projectWithLabels();
  const mutable = structuredClone(before);
  const feature = addFeature(mutable, 'label_suburb', [{ x: 50, y: 60 }], { name: '新增' });
  const added = validateProject(mutable);
  const create = transaction(before, added);
  const forged = structuredClone(create);
  forged.operations = [{
    type: 'feature.add', id: feature.id,
    feature: { ...feature, nodes: [before.features[0].nodes[0]] },
  }];

  assert.throws(() => applyProjectTransaction(before, forged, 0), UnsupportedProjectTransactionError);
});

test('bridge emits supported edits as local transactions', () => {
  const before = projectWithLabels();
  const after = changedName(before, before.features[0].id, '更新名称');
  const bridge = new ProjectTransactionBridge();
  const events = [];
  bridge.setSessionContext({ actorId: 'tester', baseRevision: 0 });
  bridge.subscribe(event => events.push(event));
  bridge.commit(bridge.begin(before), after, { label: '修改地名', clientRevision: 1 });

  assert.equal(events[0].type, 'local-transaction');
  assert.equal(events[0].transaction.operations[0].type, 'feature.replace');
});
