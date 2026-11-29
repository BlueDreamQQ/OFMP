/**
 * Read shared maps from a public Gitee repository instead of a collaboration
 * server.
 *
 * All network access goes through the main process (window.desktop.repo*), so
 * the file:// page never needs CORS headers, the renderer cannot reach an
 * arbitrary host, and the access token stays in the main process.
 */

const SETTINGS_KEY = 'ofmp.repo.settings';
const CACHE_KEY = 'ofmp.repo.cache';
const DEFAULTS = { repo: 'BlueDreamQQ/ofmp-map', branch: 'main', dir: 'shared-maps' };

function readCache() {
  try { return JSON.parse(localStorage.getItem(CACHE_KEY) || 'null'); } catch { return null; }
}

function writeCache(value) {
  try { localStorage.setItem(CACHE_KEY, JSON.stringify(value)); } catch { /* Storage is optional. */ }
}

/** Electron wraps IPC failures in a prefix; show only the useful part. */
function describe(error) {
  const text = String(error?.message || error || '未知错误');
  return text.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '');
}

function ageLabel(timestamp) {  const minutes = Math.max(0, Math.round((Date.now() - Number(timestamp || 0)) / 60000));
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.round(hours / 24)} 天前`;
}

/** Repository file names must stay ASCII; derive one from the project name. */
function suggestFileName(name) {
  const base = String(name || '')
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 60);
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const stem = base && /[A-Za-z0-9]/.test(base) ? base : `map-${stamp}`;
  return `${stem.replace(/\.ofmp$/i, '')}.ofmp`;
}

export function installRepoLibrary({ onOpen, getProject } = {}) {
  const dialog = document.getElementById('repoLibraryDialog');
  if (!dialog) return;
  const repoInput = document.getElementById('repoLibraryRepo');
  const branchInput = document.getElementById('repoLibraryBranch');
  const dirInput = document.getElementById('repoLibraryDir');
  const privateInput = document.getElementById('repoLibraryPrivate');
  const tokenInput = document.getElementById('repoLibraryToken');
  const tokenStatus = document.getElementById('repoLibraryTokenStatus');
  const tokenSave = document.getElementById('repoLibraryTokenSave');
  const tokenClear = document.getElementById('repoLibraryTokenClear');
  const uploadSection = document.getElementById('repoLibraryUploadSection');
  const uploadPath = document.getElementById('repoLibraryUploadPath');
  const uploadName = document.getElementById('repoLibraryUploadName');
  const uploadButton = document.getElementById('repoLibraryUpload');
  const uploadStatus = document.getElementById('repoLibraryUploadStatus');
  const status = document.getElementById('repoLibraryStatus');
  const list = document.getElementById('repoLibraryList');
  const refreshButton = document.getElementById('repoLibraryRefresh');

  const setStatus = text => { if (status) status.textContent = text; };
  const setUploadStatus = text => { if (uploadStatus) uploadStatus.textContent = text; };
  const bridge = () => (typeof globalThis.desktop?.repoList === 'function' ? globalThis.desktop : null);
  const settings = () => ({
    repo: (repoInput?.value || '').trim(),
    branch: (branchInput?.value || '').trim() || DEFAULTS.branch,
    dir: (dirInput?.value || '').trim() || DEFAULTS.dir,
    useToken: Boolean(privateInput?.checked),
  });

  function restore() {
    repoInput.value = DEFAULTS.repo;
    branchInput.value = DEFAULTS.branch;
    dirInput.value = DEFAULTS.dir;
    try {
      const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
      if (saved.repo) repoInput.value = saved.repo;
      if (saved.branch) branchInput.value = saved.branch;
      if (saved.dir) dirInput.value = saved.dir;
      if (saved.useToken) privateInput.checked = true;
    } catch { /* Storage is optional; defaults stay. */ }
  }

  function persist() {
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings())); } catch { /* Storage is optional. */ }
  }

  function clearList() { while (list.firstChild) list.firstChild.remove(); }

  function renderEmpty(text) {
    clearList();
    const note = document.createElement('p');
    note.className = 'cloud-library-note';
    note.textContent = text;
    list.append(note);
  }

  function renderMaps(maps) {
    clearList();
    for (const map of maps) {
      const item = document.createElement('article');
      item.className = 'cloud-file';
      const details = document.createElement('div');
      const title = document.createElement('strong');
      title.textContent = map.name;
      const meta = document.createElement('p');
      meta.textContent = [map.author, map.updated, map.note].filter(Boolean).join(' · ');
      details.append(title, meta);
      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'primary';
      open.textContent = '打开';
      open.onclick = () => openMap(map, open);
      item.append(details, open);
      list.append(item);
    }
  }

  async function openMap(map, button) {
    const desktop = bridge();
    if (!desktop) return;
    button.disabled = true;
    setStatus(`正在下载「${map.name}」…`);
    try {
      const project = await desktop.repoRead({ ...settings(), path: map.path });
      if (typeof onOpen === 'function' && !await onOpen(project)) {
        setStatus('已取消打开');
        return;
      }
      dialog.close();
      setStatus('');
    } catch (error) {
      setStatus(`下载失败：${describe(error)}`);
    } finally {
      button.disabled = false;
    }
  }

  async function refreshTokenStatus() {
    const desktop = bridge();
    if (!desktop?.repoTokenStatus || !tokenStatus) return;
    try {
      const state = await desktop.repoTokenStatus();
      tokenStatus.textContent = state.saved
        ? (state.encrypted ? '已保存令牌（加密存储）' : '已保存令牌（未加密）')
        : '尚未保存令牌';
    } catch {
      tokenStatus.textContent = '';
    }
  }

  async function refresh() {
    const desktop = bridge();
    if (!desktop) {
      setStatus('仓库地图需要使用桌面版 OFMP');
      renderEmpty('网页版没有仓库访问权限，请使用桌面版打开共享地图。');
      return;
    }
    persist();
    if (!settings().repo) { setStatus('请先填写仓库，例如 BlueDreamQQ/ofmp-map'); return; }
    refreshButton.disabled = true;
    setStatus('正在读取 index.json…');
    try {
      const result = await desktop.repoList(settings());
      renderMaps(result.maps);
      setStatus(`共 ${result.maps.length} 张共享地图${settings().useToken ? '（私有仓库）' : ''}`);
      writeCache({ ...settings(), maps: result.maps, time: Date.now() });
    } catch (error) {
      // Offline or a transient failure: keep the last successful list usable.
      const cached = readCache();
      const sameTarget = cached && cached.repo === settings().repo &&
        cached.branch === settings().branch && cached.dir === settings().dir;
      if (sameTarget && Array.isArray(cached.maps) && cached.maps.length) {
        renderMaps(cached.maps);
        setStatus(`读取失败：${describe(error)}（显示 ${ageLabel(cached.time)} 的缓存列表）`);
      } else {
        clearList();
        setStatus(`读取失败：${describe(error)}`);
      }
    } finally {
      refreshButton.disabled = false;
    }
  }

  async function saveToken() {
    const desktop = bridge();
    if (!desktop?.repoTokenSave) return;
    const token = (tokenInput?.value || '').trim();
    if (!token) { if (tokenStatus) tokenStatus.textContent = '请先粘贴令牌'; return; }
    tokenSave.disabled = true;
    try {
      await desktop.repoTokenSave(token);
      tokenInput.value = '';
      await refreshTokenStatus();
    } catch (error) {
      if (tokenStatus) tokenStatus.textContent = `保存失败：${describe(error)}`;
    } finally {
      tokenSave.disabled = false;
    }
  }

  async function clearToken() {
    const desktop = bridge();
    if (!desktop?.repoTokenClear) return;
    try {
      await desktop.repoTokenClear();
      await refreshTokenStatus();
    } catch (error) {
      if (tokenStatus) tokenStatus.textContent = `清除失败：${describe(error)}`;
    }
  }

  async function upload() {
    const desktop = bridge();
    if (!desktop?.repoPublish) { setUploadStatus('上传需要使用桌面版 OFMP'); return; }
    persist();
    const project = typeof getProject === 'function' ? getProject() : null;
    if (!project) { setUploadStatus('当前没有可上传的地图'); return; }
    const path = (uploadPath.value || '').trim() || suggestFileName(project.name);
    uploadButton.disabled = true;
    setUploadStatus('正在上传…');
    try {
      const result = await desktop.repoPublish({
        ...settings(),
        path,
        name: (uploadName.value || '').trim() || project.name || path,
        author: localStorage.getItem('ofmp.repo.author') || '',
        project,
      });
      setUploadStatus(`已${result.replaced ? '更新' : '上传'} ${result.path}，列表共 ${result.maps} 张`);
      uploadPath.value = result.path;
      await refresh();
    } catch (error) {
      setUploadStatus(`上传失败：${describe(error)}`);
    } finally {
      uploadButton.disabled = false;
    }
  }

  restore();
  refreshButton.onclick = refresh;
  privateInput.onchange = () => { persist(); refresh(); };
  tokenSave.onclick = saveToken;
  tokenClear.onclick = clearToken;
  uploadButton.onclick = upload;
  for (const input of [repoInput, branchInput, dirInput]) input.addEventListener('change', persist);
  dialog.addEventListener('close', persist);

  return {
    refresh,
    open: () => {
      dialog.showModal();
      refreshTokenStatus();
      const project = typeof getProject === 'function' ? getProject() : null;
      if (project && !uploadPath.value) uploadPath.value = suggestFileName(project.name);
      if (uploadSection) uploadSection.open = false;
      refresh();
    },
  };
}
