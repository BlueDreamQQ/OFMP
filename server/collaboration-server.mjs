import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createMemberLibrary } from './member-library.mjs';
import { createPresenceStore } from './presence.mjs';
import {
  applyProjectTransaction,
  validateCollaborativeProjectSnapshot,
  validateProjectTransaction,
} from '../src/editor/collaboration/project-transactions.js';

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_EVENT_HISTORY = 256;
const MAX_TRANSACTION_IDS = 2048;
const ROOM_ID = /^[a-f0-9]{24}$/;
const SAFE_CODE = /^[a-f0-9]{32}$/;
const WEB_PREFIX = '/ofmp';
const ADMIN_PAGE_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'admin.html');
const WEB_CONTENT_TYPES = {
  '.css': 'text/css; charset=utf-8', '.html': 'text/html; charset=utf-8', '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg', '.jpg': 'image/jpeg', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.pdf': 'application/pdf', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8', '.wasm': 'application/wasm', '.webp': 'image/webp',
  '.woff': 'font/woff', '.woff2': 'font/woff2',
};

const digest = value => createHash('sha256').update(value).digest('hex');
const json = (res, status, value) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
};
const safeEqual = (a, b) => {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && timingSafeEqual(left, right);
};
const cleanName = value => typeof value === 'string'
  ? value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40)
  : '';

async function readJson(req) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > MAX_BODY_BYTES) throw Object.assign(new Error('请求内容超过 2 MB'), { status: 413 });
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Object.assign(new Error('请求 JSON 格式无效'), { status: 400 }); }
}

export function createCollaborationServer({
  dataDir = process.env.OFMP_COLLAB_DATA_DIR || path.resolve('.collaboration-data'),
  webRoot = process.env.OFMP_WEB_ROOT || path.resolve('public'),
  allowedOrigins = (process.env.OFMP_COLLAB_ALLOWED_ORIGINS || 'null,http://127.0.0.1:4173,http://localhost:4173')
    .split(',').map(origin => origin.trim()).filter(Boolean),
  registrationInviteCode = process.env.OFMP_MEMBER_INVITE_CODE,
  adminToken = process.env.OFMP_ADMIN_TOKEN || '',
  secureCookies = process.env.OFMP_COOKIE_SECURE === 'true',
  trustProxy = process.env.OFMP_TRUST_PROXY === 'true',
  requireSecureTransport = process.env.NODE_ENV === 'production' || process.env.OFMP_REQUIRE_HTTPS === 'true',
  clock = () => Date.now(),
} = {}) {
  if (requireSecureTransport && !secureCookies)
    throw new TypeError('强制 HTTPS 时必须同时启用 Secure 会话 Cookie');
  const clientAddress = req => {
    if (trustProxy) {
      const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
      if (forwarded) return forwarded.slice(0, 128);
    }
    return req.socket.remoteAddress || 'unknown';
  };
  const presence = createPresenceStore({ clock });
  const memberLibrary = createMemberLibrary({ dataDir, inviteCode: registrationInviteCode, adminToken, secureCookies, clientAddress, clock });
  const staticRoot = path.resolve(webRoot);
  const secureRequest = req => req.socket.encrypted === true || (trustProxy &&
    String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'https');
  const rooms = new Map();
  const streams = new Map();
  const queues = new Map();
  const rate = new Map();
  let server;

  const fileFor = id => path.join(dataDir, `${id}.json`);
  const persist = async room => {
    const target = fileFor(room.id);
    const temporary = `${target}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporary, JSON.stringify(room), { mode: 0o600 });
      await fs.rename(temporary, target);
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
  };
  const withRoomLock = (id, action) => {
    const previous = queues.get(id) || Promise.resolve();
    const current = previous.catch(() => {}).then(action);
    let queued;
    queued = current.catch(() => {}).finally(() => {
      if (queues.get(id) === queued) queues.delete(id);
    });
    queues.set(id, queued);
    return current;
  };
  const broadcast = (id, event) => {
    const clients = streams.get(id);
    if (!clients) return;
    const packet = `id: ${event.revision || 0}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
    for (const response of clients) response.write(packet);
  };
  const authenticate = (req, room) => {
    const token = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '')?.[1];
    if (!token) return null;
    return room.members.find(member => safeEqual(member.tokenHash, digest(token))) || null;
  };
  const cors = (req, res, credentialed = false) => {
    const origin = req.headers.origin;
    const wildcard = allowedOrigins.includes('*');
    if (credentialed && origin === 'null') return false;
    if (origin && (!allowedOrigins.includes(origin) && (!wildcard || credentialed))) return false;
    if (origin && credentialed && wildcard) return false;
    if (origin) res.setHeader('Access-Control-Allow-Origin', wildcard ? '*' : origin);
    if (credentialed && origin) res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Max-Age', '600');
    return true;
  };
  const rateLimit = req => {
    const key = clientAddress(req);
    const now = clock();
    let bucket = rate.get(key);
    if (!bucket || now - bucket.start >= 60_000) {
      if (!bucket && rate.size >= 10000) {
        for (const [address, value] of rate)
          if (now - value.start >= 60_000) rate.delete(address);
        if (rate.size >= 10000) return false;
      }
      bucket = { start: now, count: 0 };
    }
    bucket.count++;
    rate.set(key, bucket);
    return bucket.count <= 180;
  };
  const serveWeb = async (req, res, url) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 404, { error: '页面不存在' });
    const requested = decodeURIComponent(url.pathname);
    const relative = path.relative(staticRoot, path.resolve(staticRoot, `.${requested === '/' ? '/index.html' : requested}`));
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
      return json(res, 404, { error: '页面不存在' });
    const target = path.join(staticRoot, relative);
    let stat;
    try { stat = await fs.stat(target); }
    catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return json(res, 404, { error: '页面不存在' }); throw error; }
    if (!stat.isFile()) return json(res, 404, { error: '页面不存在' });
    const type = WEB_CONTENT_TYPES[path.extname(target).toLowerCase()] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    if (req.method === 'HEAD') return res.end();
    res.end(await fs.readFile(target));
  };

  const handle = async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === WEB_PREFIX) {
      res.writeHead(308, { Location: `${WEB_PREFIX}/${url.search}` });
      return res.end();
    }
    const inWebPrefix = url.pathname.startsWith(`${WEB_PREFIX}/`);
    if (inWebPrefix) url.pathname = url.pathname.slice(WEB_PREFIX.length) || '/';
    const credentialed = url.pathname.startsWith('/api/auth/') || url.pathname.startsWith('/api/files');
    if (!cors(req, res, credentialed)) return json(res, 403, { error: '此网页来源不允许连接协作服务' });
    if (credentialed && requireSecureTransport && !secureRequest(req))
      return json(res, 400, { error: '账号和地图文件服务必须通过 HTTPS 访问' });
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    if (!rateLimit(req)) return json(res, 429, { error: '请求过于频繁，请稍后再试' });

    if (req.method === 'GET' && url.pathname === '/api/health')
      return json(res, 200, { status: 'ok', protocol: 1 });
    // Presence is identity-light on purpose: it reports who has a map open, not
    // who may edit it. Repository permissions still decide that.
    if (url.pathname === '/api/presence' || url.pathname === '/api/presence/overview') {
      try {
        if (url.pathname === '/api/presence/overview') {
          if (req.method !== 'GET') return json(res, 405, { error: '方法不允许' });
          return json(res, 200, presence.overview({ workspace: url.searchParams.get('workspace') }));
        }
        if (req.method === 'GET')
          return json(res, 200, presence.list({
            workspace: url.searchParams.get('workspace'), map: url.searchParams.get('map'),
          }));
        const body = await readJson(req);
        if (req.method === 'POST') return json(res, 200, presence.touch(body || {}));
        if (req.method === 'DELETE') return json(res, 200, presence.leave(body || {}));
        return json(res, 405, { error: '方法不允许' });
      } catch (error) {
        return json(res, error.status || 400, { error: error.message });
      }
    }
    if (url.pathname === '/admin') {
      res.writeHead(308, { Location: (inWebPrefix ? WEB_PREFIX : '') + '/admin/' });
      return res.end();
    }
    if (url.pathname === '/admin/' || url.pathname === '/admin/index.html') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: '方法不允许' });
      const page = await fs.readFile(ADMIN_PAGE_PATH);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      return res.end(req.method === 'HEAD' ? undefined : page);
    }
    if (await memberLibrary.handle(req, res, url)) return;
    if (inWebPrefix) return serveWeb(req, res, url);

    if (req.method === 'POST' && url.pathname === '/api/collaboration/rooms') {
      const body = await readJson(req);
      const project = validateCollaborativeProjectSnapshot(body?.project);
      const id = randomBytes(12).toString('hex');
      const inviteCode = randomBytes(16).toString('hex');
      const accessToken = randomBytes(32).toString('base64url');
      const actorId = randomUUID();
      const member = {
        actorId,
        name: cleanName(body?.displayName) || '创建者',
        tokenHash: digest(accessToken),
        joinedAt: clock(),
      };
      const room = {
        id,
        inviteHash: digest(inviteCode),
        revision: 0,
        project,
        members: [member],
        transactionIds: [],
        events: [],
      };
      await persist(room);
      rooms.set(id, room);
      return json(res, 201, {
        roomId: id, inviteCode, accessToken, actorId,
        displayName: member.name, revision: 0, project,
      });
    }

    const match = /^\/api\/collaboration\/rooms\/([a-f0-9]{24})(?:\/(join|events|transactions))?$/.exec(url.pathname);
    if (!match) return json(res, 404, { error: '接口不存在' });
    const [, id, action] = match;
    const room = rooms.get(id);
    if (!room) return json(res, 404, { error: '协作房间不存在或已关闭' });

    if (req.method === 'POST' && action === 'join') {
      const body = await readJson(req);
      if (!SAFE_CODE.test(body?.inviteCode || '') || !safeEqual(room.inviteHash, digest(body.inviteCode)))
        return json(res, 403, { error: '邀请码无效' });
      const accessToken = randomBytes(32).toString('base64url');
      const member = {
        actorId: randomUUID(),
        name: cleanName(body?.displayName) || '协作者',
        tokenHash: digest(accessToken),
        joinedAt: clock(),
      };
      await withRoomLock(id, async () => {
        room.members.push(member);
        await persist(room);
      });
      broadcast(id, { type: 'presence', action: 'joined', member: { actorId: member.actorId, name: member.name }, revision: room.revision });
      return json(res, 200, {
        roomId: id, accessToken, actorId: member.actorId,
        displayName: member.name, revision: room.revision, project: room.project,
      });
    }

    const member = authenticate(req, room);
    if (!member) return json(res, 401, { error: '协作凭证无效或已失效' });

    if (req.method === 'GET' && !action)
      return json(res, 200, {
        roomId: id, revision: room.revision, project: room.project,
        members: room.members.map(({ actorId, name }) => ({ actorId, name })),
      });

    if (req.method === 'GET' && action === 'events') {
      const after = Math.max(0, Number(url.searchParams.get('after')) || 0);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(': connected\n\n');
      const history = room.events.filter(event => event.revision > after);
      for (const event of history) res.write(`id: ${event.revision}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      if (!streams.has(id)) streams.set(id, new Set());
      streams.get(id).add(res);
      const heartbeat = setInterval(() => res.write(': ping\n\n'), 20_000);
      req.on('close', () => {
        clearInterval(heartbeat);
        streams.get(id)?.delete(res);
        if (!streams.get(id)?.size) streams.delete(id);
      });
      return;
    }

    if (req.method === 'POST' && action === 'transactions') {
      const body = await readJson(req);
      const result = await withRoomLock(id, async () => {
        const transaction = validateProjectTransaction({ ...body?.transaction, actorId: member.actorId });
        if (transaction.projectId !== room.project.id)
          throw Object.assign(new Error('事务属于另一张地图'), { status: 409 });
        if (room.transactionIds.includes(transaction.transactionId))
          return { duplicate: true, revision: room.revision };
        const applied = applyProjectTransaction(room.project, transaction, room.revision);
        const event = {
          type: 'transaction',
          revision: applied.revision,
          actorId: member.actorId,
          transaction,
          createdAt: clock(),
        };
        room.project = applied.project;
        room.revision = applied.revision;
        room.transactionIds.push(transaction.transactionId);
        if (room.transactionIds.length > MAX_TRANSACTION_IDS)
          room.transactionIds.splice(0, room.transactionIds.length - MAX_TRANSACTION_IDS);
        room.events.push(event);
        if (room.events.length > MAX_EVENT_HISTORY)
          room.events.splice(0, room.events.length - MAX_EVENT_HISTORY);
        await persist(room);
        return { duplicate: false, event };
      });
      if (result.event) broadcast(id, result.event);
      return json(res, 200, { revision: result.revision ?? result.event.revision, duplicate: result.duplicate });
    }

    return json(res, 404, { error: '接口不存在' });
  };

  return {
    async listen({ host = '127.0.0.1', port = Number(process.env.PORT) || 8787 } = {}) {
      await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
      await memberLibrary.initialize();
      for (const entry of await fs.readdir(dataDir, { withFileTypes: true })) {
        if (!entry.isFile() || !ROOM_ID.test(entry.name.replace(/\.json$/, '')) || !entry.name.endsWith('.json')) continue;
        try {
          const saved = JSON.parse(await fs.readFile(path.join(dataDir, entry.name), 'utf8'));
          saved.project = validateCollaborativeProjectSnapshot(saved.project);
          if (saved.id !== entry.name.slice(0, -5) || !Number.isSafeInteger(saved.revision) ||
              !/^[a-f0-9]{64}$/.test(saved.inviteHash || '') || !Array.isArray(saved.members) ||
              !saved.members.length || saved.members.some(member => typeof member.actorId !== 'string' ||
                typeof member.name !== 'string' || !/^[a-f0-9]{64}$/.test(member.tokenHash || '')) ||
              !Array.isArray(saved.events) || saved.events.length > MAX_EVENT_HISTORY ||
              !Array.isArray(saved.transactionIds) || saved.transactionIds.length > MAX_TRANSACTION_IDS) continue;
          rooms.set(saved.id, saved);
        } catch { /* Ignore an incomplete or invalid room file. */ }
      }
      server = http.createServer((req, res) => {
        handle(req, res).catch(error => {
          const status = error.status || (error.code === 'TRANSACTION_CONFLICT' ? 409 :
            error.code === 'UNSUPPORTED_TRANSACTION' ? 422 : 400);
          if (!res.headersSent) json(res, status, { error: error.message || '请求处理失败' });
          else res.destroy(error);
        });
      });
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, resolve);
      });
      return server.address();
    },
    async close() {
      for (const clients of streams.values()) for (const response of clients) response.end();
      streams.clear();
      if (server?.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    },
    address() { return server?.address() || null; },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const service = createCollaborationServer();
  const address = await service.listen({ host: process.env.HOST || '127.0.0.1' });
  console.log(`OFMP 协作服务已启动：${address.address}:${address.port}`);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => service.close().finally(() => process.exit(0)));
}
