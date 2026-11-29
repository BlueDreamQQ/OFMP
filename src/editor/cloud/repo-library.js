/**
 * Read shared maps from a public Gitee repository instead of a collaboration
 * server.
 *
 * All network access goes through the main process (window.desktop.repoList /
 * repoRead), so the file:// page never needs CORS headers and the renderer
 * cannot reach an arbitrary host. The web build has no such bridge and shows a
 * hint instead.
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

function ageLabel(timestamp) {
  const minutes = Math.max(0, Math.round((Date.now() - Number(timestamp || 0)) / 60000));
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.round(hours / 24)} 天前`;
}

export function installRepoLibrary({ onOpen, isBusy = () => false } = {}) {
  const dialog = document.getElementById('repoLibraryDialog');
  if (!dialog) return;
  const repoInput = document.getElementById('repoLibraryRepo');
  const branchInput = document.getElementById('repoLibraryBranch');
  const dirInput = document.getElementById('repoLibraryDir');
  const status = document.getElementById('repoLibraryStatus');
  const list = document.getElementById('repoLibraryList');
  const refreshButton = document.getElementById('repoLibraryRefresh');

  const setStatus = text => { if (status) status.textContent = text; };
  const bridge = () => (typeof globalThis.desktop?.repoList === 'function' ? globalThis.desktop : null);
  const settings = () => ({
    repo: (repoInput?.value || '').trim(),
    branch: (branchInput?.value || '').trim() || DEFAULTS.branch,
    dir: (dirInput?.value || '').trim() || DEFAULTS.dir,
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
      setStatus(`下载失败：${error?.message || error}`);
    } finally {
      button.disabled = false;
    }
  }

  async function refresh() {
    if (isBusy()) { setStatus('请先完成当前操作'); return; }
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
      setStatus(`共 ${result.maps.length} 张共享地图`);
      writeCache({ ...settings(), maps: result.maps, time: Date.now() });
    } catch (error) {
      // Offline or a transient failure: keep the last successful list usable.
      const cached = readCache();
      const sameTarget = cached && cached.repo === settings().repo &&
        cached.branch === settings().branch && cached.dir === settings().dir;
      if (sameTarget && Array.isArray(cached.maps) && cached.maps.length) {
        renderMaps(cached.maps);
        setStatus(`读取失败：${error?.message || error}（显示 ${ageLabel(cached.time)} 的缓存列表）`);
      } else {
        clearList();
        setStatus(`读取失败：${error?.message || error}`);
      }
    } finally {
      refreshButton.disabled = false;
    }
  }

  restore();
  refreshButton.onclick = refresh;
  for (const input of [repoInput, branchInput, dirInput]) input.addEventListener('change', persist);
  dialog.addEventListener('close', persist);

  return { refresh, open: () => { dialog.showModal(); refresh(); } };
}
