/**
 * Home screen: recent files, account state and the workspace (team + personal).
 *
 * The screen must appear instantly, so it renders from local data first and
 * refreshes remote data afterwards. Anything that needs the collaboration server
 * comes from createLiveProvider(), which reports `connected: false` instead of
 * throwing, so the "加入" affordance can stay visible but disabled until a
 * server answers.
 */
import { createLiveProvider } from '../live/live-provider.js';

const LIVE_SERVER_KEY = 'ofmp.live.server';
const TEAM_KEY = 'ofmp.teams';

const html = value => String(value ?? '').replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));

/** Electron wraps IPC failures; show only the useful part. */
function describe(error) {
  const text = String(error?.message || error || '未知错误');
  return text.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '');
}

function relativeTime(value) {
  const time = Number(value) || 0;
  if (!time) return '';
  const diff = Date.now() - time;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.round(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.round(diff / 3_600_000)} 小时前`;
  if (diff < 7 * 86_400_000) return `${Math.round(diff / 86_400_000)} 天前`;
  return new Date(time).toLocaleDateString('zh-CN');
}

export function installHomePage({ load, open, openPath, loadRecovered = null } = {}) {
  const root = document.querySelector('.start-screen');
  if (!root) return null;
  const desktop = window.desktop;

  const state = {
    recent: [],
    account: { saved: false, login: '' },
    teams: [],
    personal: null,
    presence: { connected: false, maps: {} },
    maps: new Map(),        // teamRepo -> { loading, maps, error }
    recovery: null,
    tab: 'team',
  };

  const live = createLiveProvider({ getBaseUrl: () => localStorage.getItem(LIVE_SERVER_KEY) || '' });

  // ---------------------------------------------------------------- markup
  root.insertAdjacentHTML('beforeend', `
    <div class="home" hidden>
      <header class="home-top">
        <div class="home-brand"><strong>OFMP</strong><span>Desktop</span></div>
        <div class="home-actions">
          <button type="button" data-home="new-map" class="primary">＋ 新建地图</button>
          <button type="button" data-home="new-planet">新建星球</button>
          <button type="button" data-home="open">打开文件…</button>
        </div>
        <div class="home-spacer"></div>
        <div class="home-account" data-home="account"></div>
      </header>
      <div class="home-scroll">
        <section class="home-block" data-block="recovery" hidden>
          <div class="home-recovery">
            <div>
              <strong>检测到上次未保存的修改</strong>
              <p data-recovery-detail></p>
            </div>
            <div class="home-recovery-actions">
              <button type="button" class="primary" data-home="resume">继续上次编辑</button>
              <button type="button" data-home="discard">忽略</button>
            </div>
          </div>
        </section>

        <section class="home-block">
          <div class="home-block-head">
            <h2>最近打开</h2><span class="home-hint">本机</span>
          </div>
          <div class="home-cards" data-home="recent"></div>
        </section>

        <section class="home-block">
          <div class="home-block-head">
            <h2>工作区</h2>
            <div class="home-tabs" role="tablist">
              <button type="button" role="tab" data-tab="team" aria-selected="true">团队</button>
              <button type="button" role="tab" data-tab="personal" aria-selected="false">个人</button>
            </div>
            <button type="button" class="home-link" data-home="manage">管理团队</button>
          </div>
          <div data-panel="team"></div>
          <div data-panel="personal" hidden></div>
        </section>
      </div>
      <footer class="home-foot">
        <span class="home-live" data-live></span>
        <span class="home-foot-right" data-foot></span>
      </footer>
    </div>
  `);

  const home = root.querySelector('.home');
  const recentBox = home.querySelector('[data-home="recent"]');
  const accountBox = home.querySelector('[data-home="account"]');
  const teamPanel = home.querySelector('[data-panel="team"]');
  const personalPanel = home.querySelector('[data-panel="personal"]');
  const liveLabel = home.querySelector('[data-live]');
  const footLabel = home.querySelector('[data-foot]');
  const recoveryBlock = home.querySelector('[data-block="recovery"]');

  // ---------------------------------------------------------------- actions
  const call = (name, detail) => home.dispatchEvent(new CustomEvent(name, { detail }));

  home.querySelector('[data-home="new-map"]').onclick = () => call('home-new-map');
  home.querySelector('[data-home="new-planet"]').onclick = () => call('home-new-planet');
  home.querySelector('[data-home="open"]').onclick = () => call('home-open');
  home.querySelector('[data-home="resume"]').onclick = () => {
    if (state.recovery && loadRecovered) {
      const data = state.recovery;
      state.recovery = null;
      renderRecovery();
      loadRecovered(data);
    }
  };
  home.querySelector('[data-home="discard"]').onclick = () => {
    state.recovery = null;
    renderRecovery();
  };
  home.querySelector('[data-home="manage"]').onclick = () => manageTeam();
  home.querySelector('[data-home="account"]').onclick = () => call('home-account');

  for (const tab of home.querySelectorAll('[data-tab]')) {
    tab.onclick = () => {
      state.tab = tab.dataset.tab;
      for (const other of home.querySelectorAll('[data-tab]'))
        other.setAttribute('aria-selected', String(other === tab));
      teamPanel.hidden = state.tab !== 'team';
      personalPanel.hidden = state.tab !== 'personal';
      if (state.tab === 'personal') void refreshPersonal();
    };
  }

  // app.js registers these so the home screen stays free of editor internals.
  const handlers = { 'home-new-map': null, 'home-new-planet': null, 'home-open': null, 'home-account': null };
  for (const name of Object.keys(handlers))
    home.addEventListener(name, () => handlers[name]?.());
  home.addEventListener('home-open-path', event => openPath?.(event.detail));

  // ---------------------------------------------------------------- render
  function renderAccount() {
    if (!state.account.saved) {
      accountBox.className = 'home-account off';
      accountBox.innerHTML = '<span class="home-avatar">?</span><span>未登录</span>';
      return;
    }
    accountBox.className = 'home-account';
    const name = state.account.login || '已登录';
    accountBox.innerHTML = `<span class="home-avatar">${html(name.slice(0, 1).toUpperCase())}</span><span>${html(name)}</span>`;
  }

  function renderRecovery() {
    recoveryBlock.hidden = !state.recovery;
    if (!state.recovery) return;
    const detail = recoveryBlock.querySelector('[data-recovery-detail]');
    const when = state.recovery.time ? new Date(state.recovery.time).toLocaleString('zh-CN') : '';
    const where = state.recovery.path ? ` · ${state.recovery.path}` : '';
    detail.textContent = `${when}${where}`;
  }

  function renderRecent() {
    recentBox.replaceChildren();
    for (const file of state.recent.slice(0, 8)) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'home-card';
      const title = String(file.name || '').replace(/\.(ofmp|json)$/i, '');
      card.innerHTML = `
        <span class="home-thumb"><span class="home-badge">本地文件</span></span>
        <span class="home-card-body"><strong>${html(title)}</strong><span>${html(relativeTime(file.time))}</span></span>`;
      card.onclick = () => home.dispatchEvent(new CustomEvent('home-open-path', { detail: file.path }));
      recentBox.append(card);
    }
    const create = document.createElement('button');
    create.type = 'button';
    create.className = 'home-card new';
    create.innerHTML = '<span class="home-plus">＋</span><span>新建地图</span>';
    create.onclick = () => call('home-new-map');
    recentBox.append(create);
  }

  function mapRow(map, { joinable }) {
    const peers = state.presence.maps[map.path] || [];
    const online = state.presence.connected && peers.length > 0;
    const row = document.createElement('li');
    row.className = 'home-map';

    const names = peers.map(peer => peer.name).filter(Boolean);
    const presence = !state.presence.connected
      ? '<span class="home-dot"></span>未连接'
      : online
        ? `<span class="home-dot on"></span>${names.length} 人在编辑<span class="home-avatars">${names.slice(0, 3).map(name => `<i>${html(name.slice(0, 1))}</i>`).join('')}</span>`
        : '<span class="home-dot"></span>无人在编辑';

    row.innerHTML = `
      <div class="home-map-main">
        <div class="home-map-title">${html(map.name || map.path)}
          <span class="home-tag ${joinable ? 'shared' : 'private'}">${joinable ? '共享' : '私有'}</span>
        </div>
        <div class="home-map-sub">${html(map.author || '')}${map.updated ? ' · ' + html(map.updated) : ''}</div>
      </div>
      <div class="home-presence">${presence}</div>
      <button type="button" class="home-small" data-open="${html(map.path)}">打开</button>
      <button type="button" class="home-small primary" data-join="${html(map.path)}"
        ${live.connected ? '' : 'disabled title="需要连接协作服务"'}
      >${live.connected ? '加入' : '加入'}</button>`;

    row.querySelector('[data-open]').onclick = () => openWorkspaceMap(map);
    row.querySelector('[data-join]').onclick = () => {
      if (!live.connected) return;
      openWorkspaceMap(map);
      call('home-join', { map: map.path });
    };
    return row;
  }

  function openWorkspaceMap(map) {
    const team = state.teams.find(candidate => candidate.repo === map.workspace);
    const options = {
      repo: map.workspace,
      branch: team?.branch || 'main',
      dir: team?.dir || 'shared-maps',
      path: map.path,
      useToken: Boolean(state.account.saved),
    };
    setFoot(`正在下载「${map.name || map.path}」…`);
    desktop.repoRead(options)
      .then(project => { setFoot(''); load?.(project, { repo: map.workspace, path: map.path }); })
      .catch(error => setFoot(`下载失败：${describe(error)}`));
  }

  function teamCard(team) {
    const entry = state.maps.get(team.repo) || { loading: true, maps: [], error: '' };
    const card = document.createElement('article');
    card.className = 'home-team';
    const rows = entry.loading
      ? '<p class="home-muted">正在读取共享地图…</p>'
      : entry.error
        ? `<p class="home-muted">读取失败：${html(entry.error)}</p>`
        : entry.maps.length
          ? ''
          : '<p class="home-muted">这个团队还没有共享地图。</p>';
    card.innerHTML = `
      <div class="home-team-head">
        <div class="home-team-icon">◈</div>
        <div>
          <div class="home-team-name">${html(team.name || team.repo)}</div>
          <div class="home-team-meta">${html(team.repo)}${team.branch && team.branch !== 'main' ? ' · ' + html(team.branch) : ''}</div>
        </div>
        <span class="home-count">${entry.loading ? '…' : entry.error ? '—' : entry.maps.length + ' 张共享地图'}</span>
      </div>
      <ul class="home-maps"></ul>`;
    const list = card.querySelector('.home-maps');
    if (rows) {
      const note = document.createElement('li');
      note.className = 'home-map-empty';
      note.innerHTML = rows;
      if (entry.error) {
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'home-small';
        retry.textContent = '重试';
        retry.style.marginTop = '8px';
        retry.onclick = () => { void refreshTeamMaps(team); };
        note.append(retry);
      }
      list.append(note);
    } else {
      for (const map of entry.maps) list.append(mapRow({ ...map, workspace: team.repo }, { joinable: true }));
    }
    return card;
  }

  function personalCard() {
    const entry = state.personal || { loading: false, maps: [], error: '', repo: '' };
    const card = document.createElement('article');
    card.className = 'home-team';
    const rows = entry.loading
      ? '<p class="home-muted">正在读取私有地图…</p>'
      : entry.error
        ? `<p class="home-muted">${html(entry.error)}</p>`
        : entry.maps.length ? '' : '<p class="home-muted">私有空间还是空的。保存地图时选择「私有」就会出现在这里。</p>';
    card.innerHTML = `
      <div class="home-team-head">
        <div class="home-team-icon personal">◇</div>
        <div>
          <div class="home-team-name">我的私有空间</div>
          <div class="home-team-meta">${html(entry.repo || '尚未配置')} · 仅自己可见</div>
        </div>
        <span class="home-count">${entry.loading ? '…' : entry.error ? '—' : entry.maps.length + ' 张地图'}</span>
      </div>
      <ul class="home-maps"></ul>`;
    const list = card.querySelector('.home-maps');
    if (rows) {
      const note = document.createElement('li');
      note.className = 'home-map-empty';
      note.innerHTML = rows;
      list.append(note);
    } else {
      for (const map of entry.maps) list.append(mapRow({ ...map, workspace: entry.repo }, { joinable: false }));
    }
    return card;
  }

  function renderWorkspace() {
    teamPanel.replaceChildren();
    if (!state.teams.length) {
      teamPanel.innerHTML = `
        <div class="home-empty">
          <h3>还没有加入任何团队</h3>
          <p>输入团队仓库地址即可加入，例如 <code>BlueDreamQQ/ofmp-map</code>。</p>
          <div class="home-joinline">
            <input data-team-input placeholder="用户名/仓库名" />
            <button type="button" class="primary" data-team-add>加入团队</button>
          </div>
        </div>`;
      teamPanel.querySelector('[data-team-add]').onclick = () => {
        const input = teamPanel.querySelector('[data-team-input]');
        void addTeam(input.value);
      };
    } else {
      for (const team of state.teams) teamPanel.append(teamCard(team));
      teamPanel.insertAdjacentHTML('beforeend',
        '<button type="button" class="home-add-team" data-team-add>＋ 加入团队</button>');
      teamPanel.querySelector('[data-team-add]').onclick = () => manageTeam();
    }
    personalPanel.replaceChildren(personalCard());
  }

  function renderLive() {
    liveLabel.textContent = live.connected ? '● 已连接协作服务' : '● 在线状态未连接 · 需要协作服务才能实时同步';
    liveLabel.className = 'home-live' + (live.connected ? ' on' : '');
    footLabel.textContent = `${state.recent.length} 个本地文件 · ${state.teams.length} 个团队`;
  }

  const setFoot = text => { footLabel.textContent = text; };

  // ---------------------------------------------------------------- data
  async function refreshRecent() {
    try {
      state.recent = (await desktop?.recentFiles?.()) || [];
    } catch { state.recent = []; }
    renderRecent();
    renderLive();
  }

  async function refreshAccount() {
    try {
      const status = await desktop?.repoTokenStatus?.();
      state.account.saved = Boolean(status?.saved);
      if (state.account.saved && desktop?.repoWhoami) {
        try { state.account.login = (await desktop.repoWhoami()).login || ''; }
        catch { state.account.saved = false; }
      }
    } catch { state.account = { saved: false, login: '' }; }
    renderAccount();
  }

  function readLegacyTeams() {
    try {
      const raw = JSON.parse(localStorage.getItem(TEAM_KEY) || '[]');
      if (Array.isArray(raw)) return raw.filter(team => team && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(team.repo || ''));
    } catch { /* ignore */ }
    return [];
  }

  async function refreshTeams() {
    state.teams = readLegacyTeams();
    renderWorkspace();
    renderLive();
    for (const team of state.teams) void refreshTeamMaps(team);
  }

  async function refreshTeamMaps(team) {
    state.maps.set(team.repo, { loading: true, maps: [], error: '' });
    renderWorkspace();
    try {
      const result = await desktop.repoList({
        repo: team.repo, branch: team.branch || 'main', dir: team.dir || 'shared-maps',
        // Public team repositories read anonymously; a saved token also unlocks private ones.
        useToken: Boolean(state.account.saved),
      });
      state.maps.set(team.repo, { loading: false, maps: result.maps || [], error: '' });
    } catch (error) {
      state.maps.set(team.repo, { loading: false, maps: [], error: describe(error) });
    }
    renderWorkspace();
  }

  async function refreshPersonal() {
    const repo = state.account.login ? `${state.account.login}/ofmp-private` : '';
    if (!repo) {
      state.personal = { loading: false, maps: [], error: '配置访问令牌后可用', repo: '' };
      renderWorkspace();
      return;
    }
    state.personal = { loading: true, maps: [], error: '', repo };
    renderWorkspace();
    try {
      const result = await desktop.repoList({ repo, branch: 'main', dir: 'shared-maps', useToken: true });
      state.personal = { loading: false, maps: result.maps || [], error: '', repo };
    } catch (error) {
      state.personal = { loading: false, maps: [], error: describe(error), repo };
    }
    renderWorkspace();
  }

  async function refreshPresence() {
    if (!state.teams.length) { state.presence = { connected: false, maps: {} }; return; }
    const merged = {};
    let connected = false;
    for (const team of state.teams) {
      const result = await live.overview({ workspace: team.repo });
      connected = connected || result.connected;
      for (const [path, peers] of Object.entries(result.maps || {})) merged[path] = peers;
    }
    state.presence = { connected, maps: merged };
    renderWorkspace();
    renderLive();
  }

  async function addTeam(value) {
    const repo = String(value || '').trim().replace(/^https?:\/\/gitee\.com\//i, '').replace(/\/+$/, '');
    if (!/^[A-Za-z0-9_.-]{1,64}\/[A-Za-z0-9_.-]{1,64}$/.test(repo)) {
      setFoot('团队地址应形如 用户名/仓库名');
      return;
    }
    if (state.teams.some(team => team.repo === repo)) { setFoot('这个团队已经加入了'); return; }
    state.teams.push({ repo, name: repo.split('/')[1], branch: 'main', dir: 'shared-maps' });
    persistTeams();
    renderWorkspace();
    renderLive();
    await refreshTeamMaps(state.teams.at(-1));
  }

  function manageTeam() {
    const value = window.prompt('加入团队：输入 Gitee 仓库地址（用户名/仓库名）', '');
    if (value === null) return;
    void addTeam(value);
  }

  function persistTeams() {
    try { localStorage.setItem(TEAM_KEY, JSON.stringify(state.teams)); } catch { /* optional */ }
  }

  // ---------------------------------------------------------------- lifecycle
  const splash = root.querySelector('.welcome-slides');
  const mark = root.querySelector('.welcome-mark');
  const progress = root.querySelector('.welcome-progress');
  // The home can be opened again after a project loads, so it is hidden rather
  // than destroyed.
  let visible = false;

  return {
    // "active" means the start screen still owns the window. At startup it is
    // connected and visible before show() is ever called, so visibility must be
    // judged by the display flag we set in close(), not by `visible`.
    active: () => root.isConnected && root.style.display !== 'none',
    handlers,
    loading(message) {
      if (!root.isConnected) return;
      root.dataset.loading = '';
      if (progress) progress.textContent = message;
    },
    show() {
      if (!root.isConnected) return;
      delete root.dataset.loading;
      splash?.setAttribute('hidden', '');
      mark?.setAttribute('hidden', '');
      progress?.setAttribute('hidden', '');
      root.hidden = false;
      root.style.display = '';
      home.hidden = false;
      visible = true;
      document.body.classList.add('home-open');
      // The editor window starts hidden behind the splash window.
      void window.desktop?.revealEditorWindow?.();
      renderRecovery();
      renderAccount();
      renderRecent();
      renderWorkspace();
      renderLive();
      void refreshRecent();
      void refreshAccount().then(() => { renderWorkspace(); void refreshPersonal(); });
      void refreshTeams();
      void refreshPresence();
    },
    recover(saved) {
      state.recovery = saved || null;
      renderRecovery();
    },
    close() {
      void window.desktop?.revealEditorWindow?.();
      home.hidden = true;
      root.style.display = 'none';
      visible = false;
      document.body.classList.remove('welcome-open');
      document.body.classList.remove('home-open');
    },
  };
}
