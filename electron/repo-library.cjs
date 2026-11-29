/**
 * Read shared maps from a public Gitee repository.
 *
 * The desktop app is served from file://, so the renderer cannot fetch a remote
 * repository directly (null origin, plus no CORS headers on Gitee). These calls
 * run in the main process instead, which also lets us pin the host and validate
 * every path before it reaches the network.
 *
 * Repository layout consumed here:
 *   <dir>/index.json          { version, maps: [{ name, path, updated, author }] }
 *   <dir>/<path>              an .ofmp project (JSON)
 */
const MAX_INDEX_BYTES = 2 * 1024 * 1024;
const MAX_MAP_BYTES = 24 * 1024 * 1024;
const HOST = 'gitee.com';
const OWNER_REPO = /^[A-Za-z0-9_.-]{1,64}\/[A-Za-z0-9_.-]{1,64}$/;
const SEGMENT = /^[A-Za-z0-9._-]{1,80}$/;
const MAP_PATH = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*\.(ofmp|json)$/;

const invalid = message => new TypeError(message);

/** Accept "owner/repo" or a gitee.com URL and return "owner/repo". */
function parseRepo(value) {
  const text = String(value || '').trim().replace(/\/+$/, '');
  if (!text) throw invalid('请填写 Gitee 仓库，例如 BlueDreamQQ/ofmp-maps');
  let ownerRepo = text;
  if (/^https?:\/\//i.test(text)) {
    let url;
    try { url = new URL(text); } catch { throw invalid('仓库地址无效'); }
    if (url.hostname !== HOST) throw invalid(`仓库必须托管在 ${HOST} 上`);
    ownerRepo = url.pathname.replace(/^\/+/, '').replace(/\.git$/i, '');
  }
  if (!OWNER_REPO.test(ownerRepo)) throw invalid('仓库格式应为 用户名/仓库名');
  return ownerRepo;
}

function parseSegment(value, label, fallback) {
  const text = String(value ?? '').trim() || fallback;
  if (!SEGMENT.test(text)) throw invalid(`${label}含有不支持的字符`);
  if (text === '.' || text === '..') throw invalid(`${label}无效`);
  return text;
}

/** Directory inside the repository, e.g. "shared-maps" or "data/maps". */
function parseDir(value, fallback = 'shared-maps') {
  const text = String(value ?? '').trim().replace(/^\/+|\/+$/g, '') || fallback;
  for (const segment of text.split('/')) parseSegment(segment, '目录', '');
  return text;
}

function parseBranch(value, fallback = 'main') {
  const text = String(value ?? '').trim() || fallback;
  if (!/^[A-Za-z0-9._/-]{1,120}$/.test(text) || text.includes('..') || text.startsWith('/'))
    throw invalid('分支名无效');
  return text;
}

function parseMapPath(value) {
  const text = String(value || '').trim().replace(/^\/+/, '');
  if (!MAP_PATH.test(text) || text.split('/').includes('..')) throw invalid('地图文件路径无效');
  return text;
}

function rawUrl({ repo, branch, dir, file }) {
  const ownerRepo = parseRepo(repo);
  const safeBranch = parseBranch(branch);
  const safeDir = parseDir(dir);
  const safeFile = file === 'index.json' ? file : parseMapPath(file);
  return `https://${HOST}/${ownerRepo}/raw/${safeBranch}/${safeDir}/${safeFile}`;
}

function normalizeEntry(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  let path;
  try { path = parseMapPath(value.path); } catch { return null; }
  return {
    name: String(value.name || path.replace(/\.(ofmp|json)$/i, '')).slice(0, 120),
    path,
    updated: typeof value.updated === 'string' ? value.updated.slice(0, 40) : '',
    author: typeof value.author === 'string' ? value.author.slice(0, 80) : '',
    note: typeof value.note === 'string' ? value.note.slice(0, 200) : '',
  };
}

async function readBounded(fetchImpl, url, limit) {
  const response = await fetchImpl(url, { cache: 'no-store', redirect: 'follow' });
  if (!response.ok) throw Error(`仓库返回 ${response.status}，请确认仓库是公开的并且分支/目录正确`);
  const buffer = new Uint8Array(await response.arrayBuffer());
  if (buffer.byteLength > limit) throw Error('仓库文件超过大小限制');
  return new TextDecoder('utf-8').decode(buffer);
}

function createRepoLibrary(fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== 'function') throw new TypeError('当前运行环境不支持网络请求');

  async function list({ repo, branch, dir } = {}) {
    const url = rawUrl({ repo, branch, dir, file: 'index.json' });
    const text = await readBounded(fetchImpl, url, MAX_INDEX_BYTES);
    let manifest;
    try { manifest = JSON.parse(text); } catch { throw Error('index.json 不是有效的 JSON'); }
    const maps = Array.isArray(manifest?.maps) ? manifest.maps.map(normalizeEntry).filter(Boolean) : [];
    if (!maps.length) throw Error('index.json 里没有可用的地图条目');
    return { repo: parseRepo(repo), branch: parseBranch(branch), dir: parseDir(dir), maps };
  }

  async function read({ repo, branch, dir, path } = {}) {
    const safePath = parseMapPath(path);
    const url = rawUrl({ repo, branch, dir, file: safePath });
    const text = await readBounded(fetchImpl, url, MAX_MAP_BYTES);
    let project;
    try { project = JSON.parse(text); } catch { throw Error('地图文件不是有效的 JSON'); }
    if (project?.format !== 'ofmp') throw Error('该文件不是 OFMP 地图');
    return project;
  }

  return { list, read };
}

module.exports = { createRepoLibrary, parseRepo, parseBranch, parseDir, parseMapPath, rawUrl };
