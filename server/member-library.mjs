import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { validateProject } from '../src/editor/model/model.js';

const scrypt = promisify(scryptCallback);
const USERNAME = /^[a-z0-9_]{3,32}$/;
const RECORD_ID = /^[a-f0-9]{24}$/;
const SESSION_TTL = 7 * 24 * 60 * 60 * 1000;
const MAX_PASSWORD_BYTES = 1024;
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_MEMBER_FILES = 100;
const MAX_MEMBER_BYTES = 256 * 1024 * 1024;
const SCRYPT_OPTIONS = { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };

const digest = value => createHash('sha256').update(value).digest('hex');
const json = (res, status, value) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
};
const fail = (status, message) => Object.assign(new Error(message), { status });
const sameSecret = (left, right) => {
  const a = Buffer.from(digest(String(left || '')));
  const b = Buffer.from(digest(String(right || '')));
  return timingSafeEqual(a, b);
};
const cleanText = (value, limit = 80) => typeof value === 'string'
  ? value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, limit)
  : '';

async function readJson(req, limit) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > limit) throw fail(413, '请求内容超过大小限制');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw fail(400, '请求 JSON 格式无效'); }
}

function userFromCookie(req, sessions, users, cookieName, clock) {
  const prefix = `${cookieName}=`;
  const raw = (req.headers.cookie || '').split(';').map(part => part.trim())
    .find(part => part.startsWith(prefix))?.slice(prefix.length);
  if (!raw) return null;
  const token = decodeURIComponent(raw);
  const key = digest(token);
  const session = sessions.get(key);
  if (!session) return null;
  if (session.expiresAt <= clock()) { sessions.delete(key); return null; }
  return users.get(session.userId) || null;
}

export function createMemberLibrary({ dataDir, inviteCode = process.env.OFMP_MEMBER_INVITE_CODE || '',
  adminToken = process.env.OFMP_ADMIN_TOKEN || '',
  secureCookies = process.env.OFMP_COOKIE_SECURE === 'true',
  clientAddress = req => req.socket.remoteAddress || 'unknown', clock = () => Date.now() } = {}) {
  if (!dataDir) throw new TypeError('成员文件库需要数据目录');
  // With an admin token configured, new accounts stay pending until approved.
  const requireApproval = Boolean(adminToken);
  const usersPath = path.join(dataDir, 'members.json');
  const auditPath = path.join(dataDir, 'admin-audit.jsonl');
  const filesPath = path.join(dataDir, 'files');
  const cookieName = secureCookies ? '__Host-ofmp_session' : 'ofmp_session';
  const cookieFlags = `Path=/; HttpOnly; SameSite=${secureCookies ? 'None' : 'Lax'}` +
    (secureCookies ? '; Secure' : '');
  const users = new Map();
  const usernameIndex = new Map();
  const files = new Map();
  const sessions = new Map();
  const tasks = new Map();
  const attempts = new Map();
  const dummyPasswordHash = scrypt('invalid-account-password', randomBytes(16), 64, SCRYPT_OPTIONS);
  let ready = false;

  const setSession = (res, user) => {
    for (const [key, session] of sessions)
      if (session.expiresAt <= clock()) sessions.delete(key);
    if (sessions.size >= 10000) throw fail(503, '当前登录人数较多，请稍后重试');
    const token = randomBytes(32).toString('base64url');
    sessions.set(digest(token), { userId: user.id, expiresAt: clock() + SESSION_TTL });
    res.setHeader('Set-Cookie', `${cookieName}=${encodeURIComponent(token)}; ${cookieFlags}; Max-Age=${SESSION_TTL / 1000}`);
  };
  const clearSession = (req, res) => {
    const prefix = `${cookieName}=`;
    const raw = (req.headers.cookie || '').split(';').map(part => part.trim())
      .find(part => part.startsWith(prefix))?.slice(prefix.length);
    if (raw) sessions.delete(digest(decodeURIComponent(raw)));
    res.setHeader('Set-Cookie', `${cookieName}=; ${cookieFlags}; Max-Age=0`);
  };
  const atomicWrite = async (target, value) => {
    const temporary = `${target}.${randomBytes(8).toString('hex')}.tmp`;
    try {
      await fs.writeFile(temporary, value, { mode: 0o600, flag: 'wx' });
      await fs.rename(temporary, target);
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
  };
  const lock = (key, action) => {
    const previous = tasks.get(key) || Promise.resolve();
    const current = previous.catch(() => {}).then(action);
    let queued;
    queued = current.catch(() => {}).finally(() => {
      if (tasks.get(key) === queued) tasks.delete(key);
    });
    tasks.set(key, queued);
    return current;
  };
  const attemptAllowed = (req, purpose, max, duration) => {
    const key = `${purpose}:${clientAddress(req)}`;
    const now = clock();
    let item = attempts.get(key);
    if (!item || now - item.start >= item.duration) {
      if (!item && attempts.size >= 10000) {
        for (const [candidate, value] of attempts)
          if (now - value.start >= value.duration) attempts.delete(candidate);
        if (attempts.size >= 10000) return false;
      }
      item = { start: now, count: 0, duration };
    }
    item.count++;
    attempts.set(key, item);
    return item.count <= max;
  };
  const userFor = (req, res) => {
    const user = userFromCookie(req, sessions, users, cookieName, clock);
    if (!user) json(res, 401, { error: '请先登录' });
    else if (user.status && user.status !== 'approved') json(res, 403, { error: '账号未通过审核' });
    else return user;
    return null;
  };
  const saveUsers = () => atomicWrite(usersPath, JSON.stringify([...users.values()]));
  // Reviewers come and go; keep an append-only trail of who changed what.
  const appendAudit = entry => fs.appendFile(auditPath, JSON.stringify(entry) + '\n', { mode: 0o600 })
    .catch(() => {});
  const readAudit = async limit => {
    try {
      const lines = (await fs.readFile(auditPath, 'utf8')).trim().split('\n').filter(Boolean).slice(-limit);
      return lines.map(line => { try { return JSON.parse(line); } catch { return null; } })
        .filter(Boolean).reverse();
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  };
  const fileFor = id => path.join(filesPath, `${id}.json`);
  const serializeProject = project => {
    let serialized;
    try { serialized = JSON.stringify(validateProject(structuredClone(project))); }
    catch (error) { throw fail(400, `地图文件格式无效：${error.message}`); }
    if (Buffer.byteLength(serialized) > MAX_FILE_BYTES) throw fail(413, '单张地图不能超过 16 MB');
    return JSON.parse(serialized);
  };
  const bytesOwnedBy = userId => [...files.values()].filter(file => file.ownerId === userId)
    .reduce((total, file) => total + Buffer.byteLength(JSON.stringify(file.project)), 0);
  const canAccess = (user, file) => file.visibility === 'shared' || file.ownerId === user.id;
  const publicUser = user => ({ id: user.id, username: user.username, joinedAt: user.joinedAt, status: user.status || 'approved' });
  const fileSummary = (file, currentUserId) => ({
    id: file.id, name: file.name, visibility: file.visibility, revision: file.revision,
    owner: users.get(file.ownerId)?.username || '已注销成员', updatedAt: file.updatedAt,
    ownedByMe: file.ownerId === currentUserId,
  });

  async function initialize() {
    await fs.mkdir(filesPath, { recursive: true, mode: 0o700 });
    try {
      const savedUsers = JSON.parse(await fs.readFile(usersPath, 'utf8'));
      if (!Array.isArray(savedUsers)) throw new Error('成员文件格式无效');
      for (const user of savedUsers) {
        if (!RECORD_ID.test(user?.id || '') || !USERNAME.test(user?.username || '') ||
            !/^[a-f0-9]{128}$/.test(user.passwordHash || '') ||
            !/^[a-f0-9]{32}$/.test(user.passwordSalt || '') || usernameIndex.has(user.username))
          throw new Error('成员文件包含无效记录');
        users.set(user.id, user);
        usernameIndex.set(user.username, user.id);
        // Accounts created before approval existed are trusted.
        if (!user.status) user.status = 'approved';
      }
    } catch (error) { if (error.code !== 'ENOENT') throw error; }

    for (const entry of await fs.readdir(filesPath, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const id = entry.name.slice(0, -5);
      if (!RECORD_ID.test(id)) continue;
      const record = JSON.parse(await fs.readFile(path.join(filesPath, entry.name), 'utf8'));
      if (record?.id !== id || !users.has(record.ownerId) ||
          !['private', 'shared'].includes(record.visibility) ||
          !Number.isSafeInteger(record.revision) || record.revision < 0 ||
          typeof record.name !== 'string' || typeof record.updatedAt !== 'number')
        throw new Error(`地图文件记录 ${id} 无效`);
      record.project = serializeProject(record.project);
      files.set(id, record);
    }
    ready = true;
  }

  async function handle(req, res, url) {
    if (!ready) throw fail(503, '成员文件库尚未就绪');
    if (url.pathname.startsWith('/api/admin/')) {
      if (!adminToken) return json(res, 404, { error: '管理接口未启用' });
      if (!attemptAllowed(req, 'admin', 120, 60_000))
        return json(res, 429, { error: '管理请求过于频繁，请稍后再试' });
      const supplied = req.headers['x-admin-token'] || url.searchParams.get('admin_token') || '';
      if (!sameSecret(supplied, adminToken)) return json(res, 403, { error: '管理令牌无效' });
      if (req.method === 'GET' && url.pathname === '/api/admin/members') {
        const members = [...users.values()]
          .map(user => ({
            username: user.username, status: user.status || 'approved',
            joinedAt: user.joinedAt, reviewedBy: user.reviewedBy || '', reviewedAt: user.reviewedAt || 0,
            files: [...files.values()].filter(file => file.ownerId === user.id).length,
          }))
          .sort((left, right) => (left.status === 'pending' ? -1 : 0) - (right.status === 'pending' ? -1 : 0) ||
            (left.joinedAt || 0) - (right.joinedAt || 0));
        return json(res, 200, { members, approvalRequired: requireApproval });
      }
      if (req.method === 'GET' && url.pathname === '/api/admin/audit') {
        const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 50, 1), 200);
        return json(res, 200, { entries: await readAudit(limit) });
      }
      const memberMatch = /^\/api\/admin\/members\/([A-Za-z0-9_]{3,32})$/.exec(url.pathname);
      if (memberMatch && req.method === 'POST') {
        const body = await readJson(req, 4096);
        const status = body?.status;
        if (!['approved', 'pending', 'rejected'].includes(status)) throw fail(400, '成员状态无效');
        const reviewer = cleanText(body?.reviewer, 40) || 'admin';
        return lock('members', async () => {
          const user = users.get(usernameIndex.get(memberMatch[1].toLowerCase()));
          if (!user) return json(res, 404, { error: '成员不存在' });
          const previous = user.status || 'approved';
          user.status = status;
          user.reviewedBy = reviewer;
          user.reviewedAt = clock();
          await saveUsers();
          await appendAudit({ time: clock(), reviewer, username: user.username, from: previous, to: status });
          if (status !== 'approved') {
            for (const [key, session] of sessions)
              if (session.userId === user.id) sessions.delete(key);
          }
          return json(res, 200, { member: { username: user.username, status, reviewedBy: reviewer } });
        });
      }
      return json(res, 404, { error: '管理接口不存在' });
    }
    if (url.pathname.startsWith('/api/auth/')) {
      if (req.method === 'POST' && url.pathname === '/api/auth/register') {
        if (!attemptAllowed(req, 'register', 12, 60 * 60_000))
          return json(res, 429, { error: '注册尝试过多，请稍后再试' });
        if (!inviteCode) return json(res, 503, { error: '暂未开放注册' });
        const body = await readJson(req, 8192);
        if (!sameSecret(body?.inviteCode, inviteCode)) return json(res, 403, { error: '注册邀请码无效' });
        const username = String(body?.username || '').trim().toLowerCase();
        const password = typeof body?.password === 'string' ? body.password : '';
        if (!USERNAME.test(username)) throw fail(400, '用户名需为 3 到 32 位字母、数字或下划线');
        if (password.length < 12 || Buffer.byteLength(password) > MAX_PASSWORD_BYTES)
          throw fail(400, '密码长度需为至少 12 个字符，且不超过 1024 字节');
        return lock('members', async () => {
          if (usernameIndex.has(username)) throw fail(409, '该用户名已被使用');
          const salt = randomBytes(16);
          const passwordHash = await scrypt(password, salt, 64, SCRYPT_OPTIONS);
          const user = {
            id: randomBytes(12).toString('hex'), username,
            passwordSalt: salt.toString('hex'), passwordHash: passwordHash.toString('hex'),
            joinedAt: clock(),
            status: requireApproval ? 'pending' : 'approved',
          };
          users.set(user.id, user);
          usernameIndex.set(username, user.id);
          try { await saveUsers(); }
          catch (error) { users.delete(user.id); usernameIndex.delete(username); throw error; }
          if (user.status === 'pending')
            return json(res, 202, {
              pending: true,
              message: '注册已提交，等待管理员审核通过后即可登录',
            });
          setSession(res, user);
          return json(res, 201, { user: publicUser(user) });
        });
      }
      if (req.method === 'POST' && url.pathname === '/api/auth/login') {
        if (!attemptAllowed(req, 'login', 20, 15 * 60_000))
          return json(res, 429, { error: '登录尝试过多，请 15 分钟后再试' });
        const body = await readJson(req, 8192);
        const username = String(body?.username || '').trim().toLowerCase();
        const password = typeof body?.password === 'string' ? body.password : '';
        const user = users.get(usernameIndex.get(username));
        if (!user || Buffer.byteLength(password) > MAX_PASSWORD_BYTES) {
          await dummyPasswordHash;
          return json(res, 401, { error: '用户名或密码错误' });
        }
        const candidate = await scrypt(password, Buffer.from(user.passwordSalt, 'hex'), 64, SCRYPT_OPTIONS);
        if (!timingSafeEqual(candidate, Buffer.from(user.passwordHash, 'hex')))
          return json(res, 401, { error: '用户名或密码错误' });
        if (user.status && user.status !== 'approved')
          return json(res, 403, {
            error: user.status === 'pending'
              ? '账号正在等待管理员审核，通过后即可登录'
              : '账号未通过审核，请联系管理员',
            status: user.status,
          });
        setSession(res, user);
        return json(res, 200, { user: publicUser(user) });
      }
      if (req.method === 'GET' && url.pathname === '/api/auth/me') {
        const user = userFor(req, res);
        if (!user) return;
        return json(res, 200, { user: publicUser(user) });
      }
      if (req.method === 'POST' && url.pathname === '/api/auth/logout') {
        clearSession(req, res);
        return json(res, 200, { ok: true });
      }
      return json(res, 404, { error: '账号接口不存在' });
    }

    if (url.pathname === '/api/files' && req.method === 'GET') {
      const user = userFor(req, res);
      if (!user) return;
      const items = [...files.values()].filter(file => canAccess(user, file))
        .sort((a, b) => b.updatedAt - a.updatedAt).map(file => fileSummary(file, user.id));
      return json(res, 200, { files: items });
    }
    if (url.pathname === '/api/files' && req.method === 'POST') {
      const user = userFor(req, res);
      if (!user) return;
      const body = await readJson(req, MAX_FILE_BYTES + 64 * 1024);
      const visibility = body?.visibility;
      if (!['private', 'shared'].includes(visibility)) throw fail(400, '文件可见范围无效');
      const project = serializeProject(body?.project);
      const name = cleanText(body?.name || project.name, 120) || '未命名地图';
      return lock('files', async () => {
        const owned = [...files.values()].filter(file => file.ownerId === user.id);
        const size = Buffer.byteLength(JSON.stringify(project));
        if (owned.length >= MAX_MEMBER_FILES) throw fail(413, '每位成员最多保存 100 张地图');
        if (bytesOwnedBy(user.id) + size > MAX_MEMBER_BYTES) throw fail(413, '个人地图空间已达到 256 MB');
        const record = {
          id: randomBytes(12).toString('hex'), ownerId: user.id,
          name, visibility, revision: 0, updatedAt: clock(), project,
        };
        await atomicWrite(fileFor(record.id), JSON.stringify(record));
        files.set(record.id, record);
        return json(res, 201, { file: {
          id: record.id, name: record.name, visibility: record.visibility,
          revision: record.revision, updatedAt: record.updatedAt,
        } });
      });
    }

    const match = /^\/api\/files\/([a-f0-9]{24})$/.exec(url.pathname);
    if (!match) return false;
    const user = userFor(req, res);
    if (!user) return;
    const [, id] = match;
    if (req.method === 'GET') {
      const record = files.get(id);
      if (!record || !canAccess(user, record)) return json(res, 404, { error: '地图不存在或无权访问' });
      const { ownerId, ...visibleRecord } = record;
      return json(res, 200, { file: { ...visibleRecord, owner: users.get(ownerId)?.username || '' } });
    }
    if (req.method === 'PUT') {
      const body = await readJson(req, MAX_FILE_BYTES + 64 * 1024);
      const project = serializeProject(body?.project);
      return lock(id, async () => {
        const record = files.get(id);
        if (!record || !canAccess(user, record)) return json(res, 404, { error: '地图不存在或无权访问' });
        if (!Number.isSafeInteger(body?.baseRevision) || body.baseRevision !== record.revision)
          return json(res, 409, { error: '地图已被其他成员更新，请重新载入后再保存', currentRevision: record.revision });
        const previousSize = Buffer.byteLength(JSON.stringify(record.project));
        const nextSize = Buffer.byteLength(JSON.stringify(project));
        if (bytesOwnedBy(record.ownerId) - previousSize + nextSize > MAX_MEMBER_BYTES)
          throw fail(413, '文件所有者的地图空间已达到 256 MB');
        const next = {
          ...record, project, revision: record.revision + 1,
          name: cleanText(body?.name || project.name || record.name, 120) || record.name,
          updatedAt: clock(),
        };
        await atomicWrite(fileFor(id), JSON.stringify(next));
        files.set(id, next);
        return json(res, 200, { file: { id, name: next.name, visibility: next.visibility, revision: next.revision, updatedAt: next.updatedAt } });
      });
    }
    if (req.method === 'PATCH') {
      const body = await readJson(req, 8192);
      if (!['private', 'shared'].includes(body?.visibility)) throw fail(400, '文件可见范围无效');
      return lock(id, async () => {
        const record = files.get(id);
        if (!record || record.ownerId !== user.id) return json(res, 404, { error: '仅文件所有者可以更改可见范围' });
        if (!Number.isSafeInteger(body?.baseRevision) || body.baseRevision !== record.revision)
          return json(res, 409, { error: '地图已被其他成员更新，请刷新后重试', currentRevision: record.revision });
        const next = { ...record, visibility: body.visibility, revision: record.revision + 1, updatedAt: clock() };
        await atomicWrite(fileFor(id), JSON.stringify(next));
        files.set(id, next);
        return json(res, 200, { file: { id, name: next.name, visibility: next.visibility, revision: next.revision, updatedAt: next.updatedAt } });
      });
    }
    if (req.method === 'DELETE') {
      return lock(id, async () => {
        const record = files.get(id);
        if (!record || record.ownerId !== user.id) return json(res, 404, { error: '仅文件所有者可以删除该地图' });
        await fs.rm(fileFor(id), { force: true });
        files.delete(id);
        return json(res, 200, { ok: true });
      });
    }
    return json(res, 405, { error: '文件操作不支持' });
  }

  return { initialize, handle, cookieName };
}
