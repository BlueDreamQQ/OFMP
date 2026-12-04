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
 *
 * Anonymous reads use the raw file endpoint. When an access token is supplied
 * the Contents API is used instead, which is the only way to reach a private
 * repository.
 */
const MAX_INDEX_BYTES = 2 * 1024 * 1024;
const MAX_MAP_BYTES = 24 * 1024 * 1024;
const MAX_PROJECT_BYTES = 16 * 1024 * 1024;
const MAX_TOKEN = 400;
const HOST = 'gitee.com';
const OWNER_REPO = /^[A-Za-z0-9_.-]{1,64}\/[A-Za-z0-9_.-]{1,64}$/;
const SEGMENT = /^[A-Za-z0-9._-]{1,80}$/;
const MAP_PATH = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*\.(ofmp|json)$/;

const invalid = message => new TypeError(message);

/** Accept "owner/repo" or a gitee.com URL and return "owner/repo". */
function parseRepo(value) {
  const text = String(value || '').trim().replace(/\/+$/, '');
  if (!text) throw invalid('请填写 Gitee 仓库，例如 BlueDreamQQ/ofmp-map');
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

function parseToken(value) {
  const text = String(value ?? '').trim();
  if (!text) throw invalid('请先保存 Gitee 访问令牌');
  if (text.length > MAX_TOKEN) throw invalid('访问令牌过长');
  if (!/^[A-Za-z0-9_-]+$/.test(text)) throw invalid('访问令牌含有不支持的字符');
  return text;
}

function rawUrl({ repo, branch, dir, file }) {
  const ownerRepo = parseRepo(repo);
  const safeBranch = parseBranch(branch);
  const safeDir = parseDir(dir);
  const safeFile = file === 'index.json' ? file : parseMapPath(file);
  return `https://${HOST}/${ownerRepo}/raw/${safeBranch}/${safeDir}/${safeFile}`;
}

function apiUrl({ repo, branch, dir, file }) {
  const ownerRepo = parseRepo(repo);
  const safeBranch = parseBranch(branch);
  const safeDir = parseDir(dir);
  const safeFile = file === 'index.json' ? file : parseMapPath(file);
  const encoded = `${safeDir}/${safeFile}`.split('/').map(encodeURIComponent).join('/');
  return `https://${HOST}/api/v5/repos/${ownerRepo}/contents/${encoded}?ref=${encodeURIComponent(safeBranch)}`;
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

const decodeBase64 = value => Buffer.from(String(value || '').replace(/\s+/g, ''), 'base64').toString('utf8');
const encodeBase64 = value => Buffer.from(value, 'utf8').toString('base64');

function createRepoLibrary(fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== 'function') throw new TypeError('当前运行环境不支持网络请求');

  async function apiGet({ repo, branch, dir, file, token }) {
    const url = `${apiUrl({ repo, branch, dir, file })}&access_token=${encodeURIComponent(parseToken(token))}`;
    const response = await fetchImpl(url, { cache: 'no-store', redirect: 'follow' });
    if (response.status === 404) return null;
    if (!response.ok) throw Error(`Gitee 接口返回 ${response.status}，请检查令牌权限与仓库是否存在`);
    const payload = await response.json();
    if (!payload || typeof payload.content !== 'string') throw Error('Gitee 接口没有返回文件内容，可能文件过大');
    return { text: decodeBase64(payload.content), sha: payload.sha };
  }

  async function apiPut({ repo, branch, dir, file, token, text, message, sha }) {
    const body = {
      access_token: parseToken(token),
      content: encodeBase64(text),
      message: message || `Update ${file}`,
      branch: parseBranch(branch),
      ...(sha ? { sha } : {}),
    };
    const response = await fetchImpl(apiUrl({ repo, branch, dir, file }), {
      method: 'POST', cache: 'no-store', redirect: 'follow',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      const detail = payload?.message || payload?.error || `HTTP ${response.status}`;
      throw Error(`上传失败：${detail}`);
    }
    return payload;
  }

  async function readText({ repo, branch, dir, file, token, limit }) {
    if (token) {
      const result = await apiGet({ repo, branch, dir, file, token });
      if (!result) throw Error('仓库里没有这个文件');
      if (Buffer.byteLength(result.text, 'utf8') > limit) throw Error('仓库文件超过大小限制');
      return result.text;
    }
    return readBounded(fetchImpl, rawUrl({ repo, branch, dir, file }), limit);
  }

  async function list({ repo, branch, dir, token } = {}) {
    const text = await readText({ repo, branch, dir, file: 'index.json', token, limit: MAX_INDEX_BYTES });
    let manifest;
    try { manifest = JSON.parse(text); } catch { throw Error('index.json 不是有效的 JSON'); }
    const maps = Array.isArray(manifest?.maps) ? manifest.maps.map(normalizeEntry).filter(Boolean) : [];
    if (!maps.length) throw Error('index.json 里没有可用的地图条目');
    return { repo: parseRepo(repo), branch: parseBranch(branch), dir: parseDir(dir), maps };
  }

  async function read({ repo, branch, dir, path, token } = {}) {
    const safePath = parseMapPath(path);
    const text = await readText({ repo, branch, dir, file: safePath, token, limit: MAX_MAP_BYTES });
    let project;
    try { project = JSON.parse(text); } catch { throw Error('地图文件不是有效的 JSON'); }
    if (project?.format !== 'ofmp') throw Error('该文件不是 OFMP 地图');
    return project;
  }

  /**
   * Upload a project and register it in index.json in the same call, so the map
   * appears in the list without a manual manifest edit.
   */
  async function publish({ repo, branch, dir, path, project, token, name, author, message, listed = true } = {}) {
    const safeToken = parseToken(token);
    const safePath = parseMapPath(path);
    if (!project || project.format !== 'ofmp') throw invalid('只能上传 OFMP 地图');
    const serialized = JSON.stringify(project);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_PROJECT_BYTES) throw invalid('地图超过 16 MB，暂不支持直接上传');

    const existing = await apiGet({ repo, branch, dir, file: safePath, token: safeToken });
    await apiPut({
      repo, branch, dir, file: safePath, token: safeToken, text: serialized,
      message: message || `Add ${safePath}`, sha: existing?.sha,
    });

    // A private draft can live in the repository without appearing in the
    // team workspace list.
    if (listed === false) return { path: safePath, replaced: Boolean(existing), maps: null, listed: false };

    const manifestText = await readText({
      repo, branch, dir, file: 'index.json', token: safeToken, limit: MAX_INDEX_BYTES,
    }).catch(() => null);
    let manifest = { version: 1, maps: [] };
    if (manifestText) {
      try { manifest = JSON.parse(manifestText); } catch { manifest = { version: 1, maps: [] }; }
    }
    if (!Array.isArray(manifest.maps)) manifest.maps = [];
    // Drop entries the app would refuse to open anyway, so a broken manifest heals.
    manifest.maps = manifest.maps.map(normalizeEntry).filter(Boolean);
    const entry = {
      name: String(name || project.name || safePath.replace(/\.ofmp$/i, '')).slice(0, 120),
      path: safePath,
      author: String(author || '').slice(0, 80),
      updated: new Date().toISOString().slice(0, 10),
    };
    const index = manifest.maps.findIndex(item => item && item.path === safePath);
    if (index >= 0) manifest.maps[index] = { ...manifest.maps[index], ...entry };
    else manifest.maps.push(entry);
    manifest.version = manifest.version || 1;

    const manifestSha = await apiGet({ repo, branch, dir, file: 'index.json', token: safeToken });
    await apiPut({
      repo, branch, dir, file: 'index.json', token: safeToken,
      text: JSON.stringify(manifest, null, 2) + '\n',
      message: message || `Register ${safePath}`,
      sha: manifestSha?.sha,
    });
    return { path: safePath, replaced: Boolean(existing), maps: manifest.maps.length };
  }

  /** Identify the token holder, so the dialog can confirm the token works. */
  async function whoami({ token } = {}) {
    const safeToken = parseToken(token);
    const response = await fetchImpl(
      `https://${HOST}/api/v5/user?access_token=${encodeURIComponent(safeToken)}`,
      { cache: 'no-store', redirect: 'follow' },
    );
    if (response.status === 401 || response.status === 403) throw Error('令牌无效，或没有 projects 权限');
    if (!response.ok) throw Error(`Gitee 接口返回 ${response.status}`);
    const user = await response.json();
    return { login: String(user?.login || ''), name: String(user?.name || '') };
  }

  /**
   * Create a private repository for personal cloud storage and seed its map
   * index, so a new member needs one click instead of manual git work.
   */
  async function createSpace({ token, name, dir } = {}) {
    const safeToken = parseToken(token);
    const repoName = String(name || '').trim();
    if (!/^[A-Za-z0-9._-]{2,60}$/.test(repoName))
      throw invalid('仓库名只能包含字母、数字、点、下划线、连字符（2-60 位）');
    const safeDir = parseDir(dir);
    const me = await whoami({ token: safeToken });

    const response = await fetchImpl(`https://${HOST}/api/v5/user/repos`, {
      method: 'POST', cache: 'no-store', redirect: 'follow',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        access_token: safeToken, name: repoName, private: true, auto_init: true,
        description: 'OFMP 私人云端存档',
      }),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      const detail = payload?.message || payload?.error || `HTTP ${response.status}`;
      throw Error(`创建仓库失败：${detail}`);
    }
    const branch = String(payload?.default_branch || 'master');
    const repo = `${me.login}/${repoName}`;
    await apiPut({
      repo, branch, dir: safeDir, file: 'index.json', token: safeToken,
      text: JSON.stringify({ version: 1, maps: [] }, null, 2) + '\n',
      message: 'Initialize the OFMP map index',
    });
    return { repo, branch, dir: safeDir, login: me.login };
  }

  return { list, read, publish, whoami, createSpace };
}

module.exports = {
  createRepoLibrary, parseRepo, parseBranch, parseDir, parseMapPath, parseToken, rawUrl, apiUrl,
};
