const validApiBase = value => {
  const url = new URL(String(value || ''));
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new TypeError('服务地址必须是有效的 HTTP 或 HTTPS 地址');
  if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    throw new TypeError('公网账号与地图服务必须使用 HTTPS');
  return url.href.replace(/\/$/, '');
};

export function installCloudFileLibrary({ getProject, getLocalRevision, onOpen, onSaved }) {
  const dialog = document.getElementById('cloudFilesDialog');
  const serverInput = document.getElementById('cloudFilesServer');
  const authSection = document.getElementById('cloudFilesAuth');
  const memberSection = document.getElementById('cloudFilesMember');
  const status = document.getElementById('cloudFilesStatus');
  const userLabel = document.getElementById('cloudFilesUser');
  const fileList = document.getElementById('cloudFilesList');
  const currentFile = document.getElementById('cloudCurrentFile');
  const saveButton = document.getElementById('cloudSaveCurrent');
  const signInForm = document.getElementById('cloudSignInForm');
  const registerForm = document.getElementById('cloudRegisterForm');
  const registerInvite = document.getElementById('cloudRegisterInvite');
  const createForm = document.getElementById('cloudCreateForm');
  const logoutButton = document.getElementById('cloudLogout');
  const refreshButton = document.getElementById('cloudRefresh');
  const state = { user: null, files: [], current: null, busy: false };
  const localHost = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
  const hostedUnderOfmp = location.pathname === '/ofmp' || location.pathname.startsWith('/ofmp/');
  const defaultBase = localHost ? `${location.protocol === 'https:' ? 'https' : 'http'}://${location.hostname}:8787`
    : ['http:', 'https:'].includes(location.protocol)
      ? `${location.origin}${hostedUnderOfmp ? '/ofmp' : ''}` : 'http://127.0.0.1:8787';
  try { serverInput.value = localStorage.getItem('ofmp.cloud.server') || defaultBase; }
  catch { serverInput.value = defaultBase; }

  function apiBase() {
    const base = validApiBase(serverInput.value.trim());
    try { localStorage.setItem('ofmp.cloud.server', base); } catch { /* Storage is optional. */ }
    return base;
  }

  async function request(route, { method = 'GET', body } = {}) {
    if (location.protocol === 'http:' && !localHost)
      throw new Error('账号和地图文件只能在 HTTPS 网站上访问，请让网站管理员启用 HTTPS');
    const desktopRequest = window.desktop?.cloudRequest;
    const response = desktopRequest
      ? await desktopRequest({ baseUrl: apiBase(), route, method, body })
      : await fetch(apiBase() + route, {
        method, credentials: 'include', cache: 'no-store',
        headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const result = desktopRequest ? response.data
      : response.headers.get('content-type')?.includes('application/json') ? await response.json() : null;
    if (!response.ok) {
      if (response.status === 401) {
        state.user = null;
        state.current = null;
        render();
      }
      const error = new Error(result?.error || `服务请求失败 (${response.status})`);
      error.status = response.status;
      error.currentRevision = result?.currentRevision;
      throw error;
    }
    return result;
  }

  function setStatus(message, isError = false) {
    status.textContent = message;
    status.dataset.state = isError ? 'error' : 'normal';
  }

  function render() {
    const signedIn = !!state.user;
    authSection.hidden = signedIn;
    memberSection.hidden = !signedIn;
    userLabel.textContent = signedIn ? `已登录：${state.user.username}` : '';
    currentFile.hidden = !state.current;
    saveButton.disabled = !state.current || state.busy;
    if (state.current) {
      document.getElementById('cloudCurrentName').textContent = state.current.name;
      document.getElementById('cloudCurrentRevision').textContent = `版本 ${state.current.revision}`;
    }
    fileList.replaceChildren();
    if (!signedIn) return;
    if (!state.files.length) {
      const empty = document.createElement('p');
      empty.textContent = '还没有可访问的云端地图。你可以把当前地图保存到个人空间或团队共享空间。';
      fileList.append(empty);
      return;
    }
    for (const file of state.files) {
      const item = document.createElement('article');
      item.className = 'cloud-file-item';
      const details = document.createElement('div');
      const title = document.createElement('strong');
      title.textContent = file.name;
      const meta = document.createElement('p');
      meta.textContent = `${file.visibility === 'shared' ? '团队共享 · 所有人可编辑' : '个人私有'} · ` +
        `${file.owner === state.user.username ? '我创建' : `创建者 ${file.owner}`} · 版本 ${file.revision}`;
      details.append(title, meta);
      const open = document.createElement('button');
      open.type = 'button';
      open.textContent = state.current?.id === file.id ? '重新载入' : '打开';
      open.disabled = state.busy;
      open.onclick = () => void openFile(file);
      item.append(details, open);
      if (file.ownedByMe) {
        const access = document.createElement('button');
        access.type = 'button';
        access.textContent = file.visibility === 'shared' ? '改为私有' : '分享给团队';
        access.disabled = state.busy;
        access.onclick = () => void changeVisibility(file);
        item.append(access);
      }
      fileList.append(item);
    }
  }

  async function loadFiles() {
    const result = await request('/api/files');
    state.files = result.files || [];
    render();
  }

  async function refreshSession() {
    state.busy = true;
    render();
    try {
      const result = await request('/api/auth/me');
      state.user = result.user;
      await loadFiles();
      setStatus('个人私有地图和团队共享地图已就绪。');
    } catch (error) {
      if (error.status === 401) setStatus('登录后可以访问你的私有地图和团队共享地图。');
      else setStatus(error.message, true);
    } finally {
      state.busy = false;
      render();
    }
  }

  async function openFile(summary) {
    state.busy = true;
    render();
    try {
      const result = await request(`/api/files/${encodeURIComponent(summary.id)}`);
      const accepted = await onOpen(structuredClone(result.file.project), result.file);
      if (!accepted) return;
      state.current = {
        id: result.file.id, name: result.file.name,
        revision: result.file.revision, visibility: result.file.visibility,
      };
      setStatus(`已打开“${state.current.name}”。保存时会检查版本，避免覆盖其他成员的新修改。`);
    } catch (error) { setStatus(error.message, true); }
    finally { state.busy = false; render(); }
  }

  async function saveCurrent() {
    if (!state.current || state.busy) return;
    state.busy = true;
    render();
    try {
      const snapshot = getProject();
      const result = await request(`/api/files/${encodeURIComponent(state.current.id)}`, {
        method: 'PUT',
        body: { baseRevision: state.current.revision, name: snapshot.project.name, project: snapshot.project },
      });
      state.current = { ...state.current, ...result.file };
      onSaved(snapshot.localRevision);
      setStatus(`已保存“${state.current.name}”的版本 ${state.current.revision}。`);
      await loadFiles();
    } catch (error) {
      if (error.status === 409) {
        setStatus(`保存冲突：服务器已有版本 ${error.currentRevision}。你的本地修改仍保留；请先重新载入，或另存为新地图。`, true);
        await loadFiles().catch(() => {});
      } else setStatus(error.message, true);
    } finally { state.busy = false; render(); }
  }

  async function changeVisibility(file) {
    if (state.busy) return;
    state.busy = true;
    render();
    const visibility = file.visibility === 'shared' ? 'private' : 'shared';
    try {
      const result = await request(`/api/files/${encodeURIComponent(file.id)}`, {
        method: 'PATCH', body: { baseRevision: file.revision, visibility },
      });
      if (state.current?.id === file.id) state.current = { ...state.current, ...result.file };
      setStatus(visibility === 'shared' ? '地图已分享给团队成员。' : '地图已改为个人私有。');
      await loadFiles();
    } catch (error) {
      setStatus(error.status === 409 ? '地图版本已变化，列表已刷新，请再试一次。' : error.message, true);
      await loadFiles().catch(() => {});
    } finally { state.busy = false; render(); }
  }

  signInForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (state.busy) return;
    const data = new FormData(signInForm);
    state.busy = true;
    render();
    try {
      const result = await request('/api/auth/login', {
        method: 'POST', body: { username: data.get('username'), password: data.get('password') },
      });
      state.user = result.user;
      signInForm.reset();
      await loadFiles();
      setStatus(`欢迎回来，${state.user.username}。`);
    } catch (error) { setStatus(error.message, true); }
    finally { state.busy = false; render(); }
  });

  registerForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (state.busy) return;
    const data = new FormData(registerForm);
    state.busy = true;
    render();
    try {
      const result = await request('/api/auth/register', {
        method: 'POST', body: {
          inviteCode: data.get('inviteCode'), username: data.get('username'), password: data.get('password'),
        },
      });
      registerForm.reset();
      if (result?.pending) {
        setStatus(result.message || '注册已提交，等待管理员审核通过后即可登录。');
        return;
      }
      state.user = result.user;
      await loadFiles();
      setStatus(`账号已创建，欢迎 ${state.user.username}。`);
    } catch (error) { setStatus(error.message, true); }
    finally { state.busy = false; render(); }
  });

  createForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (state.busy) return;
    const data = new FormData(createForm);
    state.busy = true;
    render();
    try {
      const snapshot = getProject();
      const result = await request('/api/files', {
        method: 'POST', body: {
          name: data.get('name') || snapshot.project.name,
          visibility: data.get('visibility'), project: snapshot.project,
        },
      });
      state.current = { ...result.file };
      onSaved(snapshot.localRevision);
      createForm.elements.name.value = '';
      await loadFiles();
      setStatus(`已保存“${state.current.name}”到${state.current.visibility === 'shared' ? '团队共享空间' : '个人私有空间'}。`);
    } catch (error) { setStatus(error.message, true); }
    finally { state.busy = false; render(); }
  });

  logoutButton.onclick = async () => {
    state.busy = true;
    render();
    let confirmed = true;
    try { await request('/api/auth/logout', { method: 'POST' }); }
    catch { confirmed = false; }
    state.user = null;
    state.files = [];
    state.current = null;
    setStatus(confirmed ? '已退出登录。' : '服务暂不可用，无法确认服务器会话已退出。');
    state.busy = false;
    render();
  };
  refreshButton.onclick = () => void refreshSession();
  saveButton.onclick = () => void saveCurrent();
  serverInput.addEventListener('change', () => {
    try { apiBase(); setStatus('服务地址已保存。'); }
    catch (error) { setStatus(error.message, true); }
  });
  document.getElementById('cloudFilesOpen').onclick = () => {
    dialog.showModal();
    void refreshSession();
  };
  return { refresh: refreshSession, getState: () => structuredClone(state) };
}
