import { validateProject } from '../model/model.js';

export const COLLABORATION_PROTOCOL_VERSION = 1;
export const MAX_PROJECT_TRANSACTION_BYTES = 1024 * 1024;
const IMMUTABLE_FEATURE_FIELDS = [
  'category', 'geometry', 'nodes', 'holes', 'extensions', 'spans',
  'routeMembers', 'attachment', 'structure',
];

export class UnsupportedProjectTransactionError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UnsupportedProjectTransactionError';
    this.code = 'UNSUPPORTED_TRANSACTION';
  }
}

export class ProjectTransactionConflictError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ProjectTransactionConflictError';
    this.code = 'TRANSACTION_CONFLICT';
  }
}

function canonical(value) {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(item =>
    item === undefined ? 'null' : canonical(item)).join(',') + ']';
  return '{' + Object.keys(value).filter(key => value[key] !== undefined).sort()
    .map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
}

const equal = (a, b) => canonical(a) === canonical(b);
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const idString = value => typeof value === 'string' && /^[\w-]{1,128}$/.test(value);
const actorString = value => typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[\u0000-\u001f]/.test(value);
const revisionNumber = value => Number.isSafeInteger(value) && value >= 0;

function assertProjectSlice(project) {
  if (project?.format !== 'ofmp' || !idString(project.id))
    throw new UnsupportedProjectTransactionError('项目身份无效');
  if (project.coordinateSystem?.type !== 'local')
    throw new UnsupportedProjectTransactionError('第一版协作事务只支持平面地图');
  if (!Array.isArray(project.features) || !isRecord(project.nodes) || project.references?.length)
    throw new UnsupportedProjectTransactionError('包含素材或结构不完整的项目暂不支持协作');
  if (project.features.length > 2000 || Object.keys(project.nodes).length > 20000)
    throw new UnsupportedProjectTransactionError('项目超过第一版协作事务的规模限制');
}

function featureMap(project) {
  const result = new Map();
  for (const feature of project.features) {
    if (!isRecord(feature) || !idString(feature.id) || result.has(feature.id))
      throw new UnsupportedProjectTransactionError('对象 ID 无效或重复');
    result.set(feature.id, feature);
  }
  return result;
}

function assertSupportedFeature(feature) {
  if (!isRecord(feature) || !idString(feature.id) || !['point', 'line'].includes(feature.geometry) ||
      (feature.extensions != null &&
        (!isRecord(feature.extensions) || Object.keys(feature.extensions).length > 0)) ||
      feature.holes?.length || feature.spans?.length || feature.routeMembers?.length ||
      feature.attachment || (feature.structure && feature.structure !== 'ground'))
    throw new UnsupportedProjectTransactionError('仅普通点和线对象支持协作创建、删除与修改');
}

function assertSupportedFeatureUpdate(before, after) {
  assertSupportedFeature(before);
  assertSupportedFeature(after);
  if (before.id !== after.id ||
      IMMUTABLE_FEATURE_FIELDS.some(key => !equal(before[key], after[key])))
    throw new UnsupportedProjectTransactionError('拓扑和结构修改暂不支持协作');
}

function nodeOwners(project, nodeId) {
  return project.features.filter(feature => feature.nodes?.includes(nodeId) ||
    feature.holes?.some(ring => ring.includes(nodeId)));
}

function assertSupportedNodeOwners(project, nodeId) {
  const owners = nodeOwners(project, nodeId);
  if (!owners.length || owners.some(feature => {
    try { assertSupportedFeature(feature); return false; }
    catch { return true; }
  }))
    throw new UnsupportedProjectTransactionError('该节点属于暂不支持协作的地图对象');
}

function assertSupportedNodeMove(before, after) {
  if (!isRecord(before) || !isRecord(after) ||
      !Number.isFinite(after.x) || !Number.isFinite(after.y))
    throw new UnsupportedProjectTransactionError('节点变化必须是有效坐标');
  const oldFields = { ...before }, newFields = { ...after };
  delete oldFields.x;
  delete oldFields.y;
  delete newFields.x;
  delete newFields.y;
  if (!equal(oldFields, newFields))
    throw new UnsupportedProjectTransactionError('第一版协作事务只支持移动节点');
}

function assertTransaction(transaction) {
  if (!isRecord(transaction) || transaction.protocol !== COLLABORATION_PROTOCOL_VERSION ||
      !idString(transaction.transactionId) || !idString(transaction.projectId) ||
      !actorString(transaction.actorId) || !revisionNumber(transaction.baseRevision) ||
      !revisionNumber(transaction.clientRevision) || !Number.isFinite(transaction.createdAt) ||
      typeof transaction.label !== 'string' || transaction.label.length > 120 ||
      !Array.isArray(transaction.operations) || !transaction.operations.length ||
      transaction.operations.length > 4000)
    throw new TypeError('协作事务格式无效');

  const seen = new Set();
  for (const operation of transaction.operations) {
    if (!isRecord(operation) || ![
      'feature.add', 'feature.remove', 'feature.replace',
      'node.add', 'node.remove', 'node.move',
    ].includes(operation.type) || !idString(operation.id))
      throw new TypeError('协作事务操作无效');
    const entityType = operation.type.startsWith('feature.') ? 'feature' : 'node';
    const key = entityType + ':' + operation.id;
    if (seen.has(key)) throw new TypeError('协作事务重复修改同一对象');
    seen.add(key);
    if (operation.type === 'feature.add') {
      if (!isRecord(operation.feature) || operation.feature.id !== operation.id)
        throw new TypeError('协作新增对象无效');
      assertSupportedFeature(operation.feature);
    } else if (operation.type === 'feature.remove') {
      if (!isRecord(operation.feature) || operation.feature.id !== operation.id)
        throw new TypeError('协作删除对象无效');
      assertSupportedFeature(operation.feature);
    } else if (operation.type === 'node.add') {
      if (!isRecord(operation.node)) throw new TypeError('协作新增节点无效');
    } else if (operation.type === 'node.remove') {
      if (!isRecord(operation.node)) throw new TypeError('协作删除节点无效');
    } else if (operation.type === 'feature.replace') {
      if (!isRecord(operation.before) || !isRecord(operation.after))
        throw new TypeError('协作对象修改无效');
      assertSupportedFeatureUpdate(operation.before, operation.after);
    } else {
      if (!isRecord(operation.before) || !isRecord(operation.after))
        throw new TypeError('协作节点移动无效');
      assertSupportedNodeMove(operation.before, operation.after);
    }
  }
  if (new TextEncoder().encode(JSON.stringify(transaction)).byteLength > MAX_PROJECT_TRANSACTION_BYTES)
    throw new RangeError('协作事务超过 1 MB 限制');
  return transaction;
}

export function createProjectTransaction(before, after, {
  actorId,
  baseRevision,
  clientRevision,
  label = '',
} = {}) {
  assertProjectSlice(before);
  assertProjectSlice(after);
  if (before.id !== after.id) throw new UnsupportedProjectTransactionError('事务不能更换项目');
  if (!actorString(actorId) || !revisionNumber(baseRevision) || !revisionNumber(clientRevision))
    throw new TypeError('协作事务上下文无效');

  const ignored = new Set(['features', 'nodes']);
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of keys)
    if (!ignored.has(key) && !equal(before[key], after[key]))
      throw new UnsupportedProjectTransactionError(`项目级字段 ${key} 暂不支持协作`);

  const oldFeatures = featureMap(before), newFeatures = featureMap(after);
  const addedFeatureIds = [...newFeatures.keys()].filter(id => !oldFeatures.has(id));
  const removedFeatureIds = [...oldFeatures.keys()].filter(id => !newFeatures.has(id));
  const retainedBefore = before.features.filter(feature => newFeatures.has(feature.id)).map(feature => feature.id);
  const retainedAfter = after.features.filter(feature => oldFeatures.has(feature.id)).map(feature => feature.id);
  if (!equal(retainedBefore, retainedAfter))
    throw new UnsupportedProjectTransactionError('对象排序暂不支持协作');
  const appendedFeatureIds = after.features.slice(retainedAfter.length).map(feature => feature.id);
  if (!equal(appendedFeatureIds, after.features.filter(feature => addedFeatureIds.includes(feature.id)).map(feature => feature.id)))
    throw new UnsupportedProjectTransactionError('新增对象只能放在图层顺序末尾');
  for (const id of addedFeatureIds) assertSupportedFeature(newFeatures.get(id));
  for (const id of removedFeatureIds) assertSupportedFeature(oldFeatures.get(id));

  const oldNodeIds = Object.keys(before.nodes).sort(), newNodeIds = Object.keys(after.nodes).sort();
  const oldNodeSet = new Set(oldNodeIds), newNodeSet = new Set(newNodeIds);
  const addedNodeIds = newNodeIds.filter(id => !oldNodeSet.has(id));
  const removedNodeIds = oldNodeIds.filter(id => !newNodeSet.has(id));
  const addedFeatureSet = new Set(addedFeatureIds), removedFeatureSet = new Set(removedFeatureIds);

  for (const id of addedNodeIds) {
    const owners = nodeOwners(after, id);
    if (owners.length !== 1 || !addedFeatureSet.has(owners[0].id))
      throw new UnsupportedProjectTransactionError('新增节点必须只属于同一事务中新建的普通点或线对象');
  }
  for (const id of addedFeatureIds) {
    const feature = newFeatures.get(id);
    if (!feature.nodes?.length || feature.nodes.some(nodeId => oldNodeSet.has(nodeId)))
      throw new UnsupportedProjectTransactionError('新增普通对象必须使用本事务创建的独立节点');
  }
  for (const id of removedNodeIds) {
    const owners = nodeOwners(before, id);
    if (owners.length !== 1 || !removedFeatureSet.has(owners[0].id))
      throw new UnsupportedProjectTransactionError('共享节点或仍被使用的节点暂不支持协作删除');
  }

  const operations = [];
  for (const id of [...removedFeatureIds].sort())
    operations.push({ type: 'feature.remove', id, feature: oldFeatures.get(id) });
  for (const id of removedNodeIds)
    operations.push({ type: 'node.remove', id, node: before.nodes[id] });
  for (const id of addedNodeIds)
    operations.push({ type: 'node.add', id, node: after.nodes[id] });
  for (const feature of after.features) {
    if (addedFeatureSet.has(feature.id))
      operations.push({ type: 'feature.add', id: feature.id, feature });
  }
  for (const id of [...oldFeatures.keys()].sort()) {
    if (!newFeatures.has(id)) continue;
    const oldFeature = oldFeatures.get(id), newFeature = newFeatures.get(id);
    if (!equal(oldFeature, newFeature)) {
      assertSupportedFeatureUpdate(oldFeature, newFeature);
      operations.push({ type: 'feature.replace', id, before: oldFeature, after: newFeature });
    }
  }
  for (const id of oldNodeIds) {
    if (!newNodeSet.has(id)) continue;
    const oldNode = before.nodes[id], newNode = after.nodes[id];
    if (!equal(oldNode, newNode)) {
      assertSupportedNodeOwners(before, id);
      assertSupportedNodeOwners(after, id);
      assertSupportedNodeMove(oldNode, newNode);
      operations.push({ type: 'node.move', id, before: oldNode, after: newNode });
    }
  }
  if (!operations.length) return null;

  return assertTransaction({
    protocol: COLLABORATION_PROTOCOL_VERSION,
    transactionId: globalThis.crypto.randomUUID(),
    projectId: before.id,
    actorId,
    baseRevision,
    clientRevision,
    createdAt: Date.now(),
    label: String(label || '').slice(0, 120),
    operations,
  });
}

export function validateProjectTransaction(transaction) {
  return assertTransaction(transaction);
}

export function validateCollaborativeProjectSnapshot(project, validate = validateProject) {
  assertProjectSlice(project);
  const validated = validate(structuredClone(project));
  assertProjectSlice(validated);
  featureMap(validated);
  return validated;
}

/**
 * Apply a validated transaction atomically. Older base revisions are allowed
 * when every touched entity still matches its recorded before value, so edits
 * to different objects can merge while same-object edits produce a conflict.
 */
export function applyProjectTransaction(project, transaction, currentRevision, validate = validateProject) {
  assertTransaction(transaction);
  if (!revisionNumber(currentRevision)) throw new TypeError('当前项目版本无效');
  if (transaction.projectId !== project?.id)
    throw new ProjectTransactionConflictError('事务属于另一张地图');
  if (transaction.baseRevision > currentRevision)
    throw new ProjectTransactionConflictError('事务基于尚未收到的地图版本');
  assertProjectSlice(project);

  const next = structuredClone(project);
  const addedFeatureIds = new Set(transaction.operations
    .filter(operation => operation.type === 'feature.add').map(operation => operation.id));
  const addedNodeIds = new Set(transaction.operations
    .filter(operation => operation.type === 'node.add').map(operation => operation.id));
  for (const operation of transaction.operations) {
    if (operation.type === 'feature.add' &&
        (!operation.feature.nodes?.length || operation.feature.nodes.some(id => !addedNodeIds.has(id))))
      throw new UnsupportedProjectTransactionError('新增普通对象必须使用本事务创建的独立节点');
  }
  for (const operation of transaction.operations) {
    if (operation.type === 'feature.add') {
      if (next.features.some(feature => feature.id === operation.id))
        throw new ProjectTransactionConflictError(`对象 ${operation.id} 已存在`);
      next.features.push(structuredClone(operation.feature));
    } else if (operation.type === 'feature.remove') {
      const index = next.features.findIndex(feature => feature.id === operation.id);
      if (index < 0 || !equal(next.features[index], operation.feature))
        throw new ProjectTransactionConflictError(`对象 ${operation.id} 已被其他编辑修改或删除`);
      next.features.splice(index, 1);
    } else if (operation.type === 'node.add') {
      if (Object.hasOwn(next.nodes, operation.id))
        throw new ProjectTransactionConflictError(`节点 ${operation.id} 已存在`);
      next.nodes[operation.id] = structuredClone(operation.node);
    } else if (operation.type === 'node.remove') {
      const current = next.nodes[operation.id];
      if (!current || !equal(current, operation.node) || nodeOwners(next, operation.id).length)
        throw new ProjectTransactionConflictError(`节点 ${operation.id} 已被其他编辑修改或仍在使用`);
      delete next.nodes[operation.id];
    } else if (operation.type === 'feature.replace') {
      const index = next.features.findIndex(feature => feature.id === operation.id);
      if (index < 0 || !equal(next.features[index], operation.before))
        throw new ProjectTransactionConflictError(`对象 ${operation.id} 已被其他编辑修改`);
      next.features[index] = structuredClone(operation.after);
    } else {
      const current = next.nodes[operation.id];
      if (!current || !equal(current, operation.before))
        throw new ProjectTransactionConflictError(`节点 ${operation.id} 已被其他编辑修改`);
      assertSupportedNodeOwners(next, operation.id);
      next.nodes[operation.id] = structuredClone(operation.after);
    }
  }
  for (const id of addedNodeIds) {
    const owners = nodeOwners(next, id);
    if (owners.length !== 1 || !addedFeatureIds.has(owners[0].id))
      throw new UnsupportedProjectTransactionError('新增节点必须只属于同一事务中新建的普通点或线对象');
  }

  let validated;
  try {
    validated = validate(structuredClone(next));
    assertProjectSlice(validated);
    featureMap(validated);
  } catch (error) {
    throw new ProjectTransactionConflictError('事务应用后未通过项目校验：' + error.message);
  }
  return { project: validated, revision: currentRevision + 1 };
}

export class ProjectTransactionBridge {
  constructor() {
    this.context = null;
    this.listeners = new Set();
  }

  setSessionContext({ actorId, baseRevision }) {
    if (!actorString(actorId) || !revisionNumber(baseRevision)) throw new TypeError('协作会话信息无效');
    this.context = { actorId, baseRevision };
  }

  clearSessionContext() {
    this.context = null;
  }

  subscribe(listener) {
    if (typeof listener !== 'function') throw new TypeError('事务订阅器必须是函数');
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  begin(project) {
    if (!this.context || !this.listeners.size) return null;
    try {
      assertProjectSlice(project);
      return { before: structuredClone(project), context: { ...this.context } };
    } catch (error) {
      return { unsupported: error.message, context: { ...this.context } };
    }
  }

  commit(capture, project, { label = '', clientRevision = 0 } = {}) {
    if (!capture) return;
    let event;
    if (capture.unsupported) {
      event = { type: 'unsupported-edit', reason: capture.unsupported, label, clientRevision };
    } else {
      try {
        const transaction = createProjectTransaction(capture.before, project, {
          ...capture.context, clientRevision, label,
        });
        if (!transaction) return;
        event = { type: 'local-transaction', transaction };
      } catch (error) {
        event = { type: 'unsupported-edit', reason: error.message, label, clientRevision };
      }
    }
    for (const listener of this.listeners) {
      try {
        const result = listener(structuredClone(event));
        if (result && typeof result.catch === 'function') result.catch(error => console.error(error));
      } catch (error) {
        console.error('OFMP collaboration listener failed', error);
      }
    }
  }
}
