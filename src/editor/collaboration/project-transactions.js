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

function assertSupportedFeatureUpdate(before, after) {
  if (!before || !after || before.id !== after.id ||
      !['point', 'line'].includes(before.geometry) ||
      before.extensions?.smartRoad || before.extensions?.smartPart || before.extensions?.svgSource ||
      IMMUTABLE_FEATURE_FIELDS.some(key => !equal(before[key], after[key])))
    throw new UnsupportedProjectTransactionError('对象创建、删除、拓扑和结构修改暂不支持协作');
}

function assertSupportedNodeOwners(project, nodeId) {
  const owners = project.features.filter(feature => feature.nodes?.includes(nodeId) ||
    feature.holes?.some(ring => ring.includes(nodeId)));
  if (!owners.length || owners.some(feature => !['point', 'line'].includes(feature.geometry) ||
      feature.extensions?.smartRoad || feature.extensions?.smartPart || feature.extensions?.svgSource))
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
    if (!isRecord(operation) || !['feature.replace', 'node.move'].includes(operation.type) ||
        !idString(operation.id) || !isRecord(operation.before) || !isRecord(operation.after))
      throw new TypeError('协作事务操作无效');
    const key = operation.type + ':' + operation.id;
    if (seen.has(key)) throw new TypeError('协作事务重复修改同一对象');
    seen.add(key);
    if (operation.type === 'feature.replace')
      assertSupportedFeatureUpdate(operation.before, operation.after);
    else assertSupportedNodeMove(operation.before, operation.after);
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
  if (oldFeatures.size !== newFeatures.size ||
      before.features.some((feature, index) => after.features[index]?.id !== feature.id))
    throw new UnsupportedProjectTransactionError('对象创建、删除和排序暂不支持协作');
  const oldNodeIds = Object.keys(before.nodes).sort(), newNodeIds = Object.keys(after.nodes).sort();
  if (!equal(oldNodeIds, newNodeIds))
    throw new UnsupportedProjectTransactionError('节点创建和删除暂不支持协作');

  const operations = [];
  for (const id of [...oldFeatures.keys()].sort()) {
    const oldFeature = oldFeatures.get(id), newFeature = newFeatures.get(id);
    if (!equal(oldFeature, newFeature)) {
      assertSupportedFeatureUpdate(oldFeature, newFeature);
      operations.push({ type: 'feature.replace', id, before: oldFeature, after: newFeature });
    }
  }
  for (const id of oldNodeIds) {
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
  for (const operation of transaction.operations) {
    if (operation.type === 'feature.replace') {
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

  let validated;
  try {
    validated = validate(structuredClone(next));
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
