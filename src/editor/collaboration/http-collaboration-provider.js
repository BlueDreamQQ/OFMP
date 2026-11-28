const normalizeBaseUrl = value => {
  const url = new URL(String(value || ''));
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new TypeError('协作服务地址必须是有效的 HTTP 或 HTTPS 地址');
  if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    throw new TypeError('公网协作服务必须使用 HTTPS');
  return url.href.replace(/\/$/, '');
};

export class HttpCollaborationProvider {
  constructor({ bridge, fetchImpl = globalThis.fetch, onInitialProject = async () => {},
    onRemoteTransaction = async () => {}, onState = () => {} } = {}) {
    if (!bridge || typeof bridge.subscribeLocalTransactions !== 'function' ||
        typeof bridge.setSessionContext !== 'function')
      throw new TypeError('协作事务桥接器无效');
    if (typeof fetchImpl !== 'function') throw new TypeError('当前环境不支持网络请求');
    this.bridge = bridge;
    this.fetch = fetchImpl;
    this.onInitialProject = onInitialProject;
    this.onRemoteTransaction = onRemoteTransaction;
    this.onStateChange = onState;
    this.session = null;
    this.unsubscribe = null;
    this.streamAbort = null;
    this.streamTask = null;
    this.pendingTransactions = [];
    this.sending = false;
    this.flushGeneration = 0;
    this.closed = true;
    this.state = { status: 'offline', roomId: null, revision: 0, members: [], error: null };
  }

  publish(patch = {}) {
    this.state = { ...this.state, ...patch };
    try { this.onStateChange({ ...structuredClone(this.state), pendingTransactions: this.pendingTransactions.length }); }
    catch (error) { console.error('OFMP collaboration state listener failed', error); }
  }

  async request(path, { method = 'GET', body, token, signal } = {}) {
    const headers = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await this.fetch(this.session.baseUrl + path, {
      method, headers, signal,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const data = response.headers.get('content-type')?.includes('application/json')
      ? await response.json() : null;
    if (!response.ok) {
      const error = new Error(data?.error || `协作服务请求失败 (${response.status})`);
      error.status = response.status;
      error.data = data;
      throw error;
    }
    return data;
  }

  async createRoom({ baseUrl, project, displayName = '' } = {}) {
    await this.leave();
    const endpoint = normalizeBaseUrl(baseUrl);
    this.session = { baseUrl: endpoint, roomId: '', accessToken: '', actorId: '', inviteCode: '' };
    const created = await this.request('/api/collaboration/rooms', {
      method: 'POST', body: { project, displayName },
    });
    this.session = {
      baseUrl: endpoint,
      roomId: created.roomId,
      accessToken: created.accessToken,
      actorId: created.actorId,
      inviteCode: created.inviteCode,
    };
    await this.activate(created);
    return { roomId: created.roomId, inviteCode: created.inviteCode, revision: created.revision };
  }

  async joinRoom({ baseUrl, roomId, inviteCode, displayName = '' } = {}) {
    await this.leave();
    const endpoint = normalizeBaseUrl(baseUrl);
    this.session = { baseUrl: endpoint, roomId, accessToken: '', actorId: '', inviteCode: '' };
    const joined = await this.request(`/api/collaboration/rooms/${encodeURIComponent(roomId)}/join`, {
      method: 'POST', body: { inviteCode: String(inviteCode || '').trim(), displayName },
    });
    await this.onInitialProject(structuredClone(joined.project), joined.revision);
    this.session.accessToken = joined.accessToken;
    this.session.actorId = joined.actorId;
    await this.activate(joined);
    return { roomId: joined.roomId, revision: joined.revision };
  }

  async activate(initial) {
    this.closed = false;
    this.state = {
      status: 'connecting', roomId: initial.roomId,
      revision: initial.revision, members: [], error: null,
    };
    this.bridge.setSessionContext({ actorId: this.session.actorId, baseRevision: initial.revision });
    this.unsubscribe = this.bridge.subscribeLocalTransactions(event => {
      if (event.type === 'local-transaction') this.enqueueTransaction(event.transaction);
      else if (event.type === 'unsupported-edit') this.publish({
        lastNotice: `此操作暂不支持协作：${event.reason}`,
      });
    });
    let snapshot = initial;
    try {
      snapshot = await this.request(`/api/collaboration/rooms/${this.session.roomId}`, {
        token: this.session.accessToken,
      });
    } catch (error) {
      this.publish({ status: 'reconnecting', error: error.message });
    }
    this.publish({ status: 'online', revision: snapshot.revision, members: snapshot.members, error: null });
    this.bridge.setSessionContext({ actorId: this.session.actorId, baseRevision: snapshot.revision });
    this.streamTask = this.consumeEvents(snapshot.revision);
  }

  enqueueTransaction(transaction) {
    if (!this.session || this.closed) return;
    this.pendingTransactions.push({ session: this.session, transaction });
    void this.flushTransactions();
  }

  async flushTransactions() {
    if (this.sending || this.closed || ['conflict', 'error'].includes(this.state.status)) return;
    this.sending = true;
    const generation = this.flushGeneration;
    try {
      while (this.pendingTransactions.length && !this.closed && generation === this.flushGeneration) {
        const item = this.pendingTransactions[0];
        const { session, transaction } = item;
        if (session !== this.session) {
          this.pendingTransactions.shift();
          continue;
        }
        const baseRevision = this.state.revision;
        const send = { ...transaction, baseRevision };
        this.publish({ status: 'syncing', error: null, lastNotice: null });
        try {
          const result = await this.request(`/api/collaboration/rooms/${session.roomId}/transactions`, {
            method: 'POST', token: session.accessToken, body: { transaction: send },
          });
          if (this.closed || this.session !== session || generation !== this.flushGeneration) break;
          this.pendingTransactions.shift();
          const revision = Math.max(this.state.revision, result.revision);
          this.bridge.setSessionContext({ actorId: session.actorId, baseRevision: revision });
          this.publish({ status: 'online', revision, error: null });
        } catch (error) {
          if (this.closed || this.session !== session || generation !== this.flushGeneration) break;
          if (error.status === 409) {
            this.publish({ status: 'conflict', error: error.message });
            break;
          }
          if (error.status && error.status < 500) {
            this.publish({ status: 'error', error: error.message });
            break;
          }
          this.publish({ status: 'reconnecting', error: error.message });
          await new Promise(resolve => setTimeout(resolve, 1500));
        }
      }
    } finally {
      if (generation === this.flushGeneration) this.sending = false;
    }
  }

  async consumeEvents(afterRevision) {
    let cursor = afterRevision;
    while (!this.closed && this.session) {
      const controller = new AbortController();
      this.streamAbort = controller;
      try {
        const response = await this.fetch(
          `${this.session.baseUrl}/api/collaboration/rooms/${this.session.roomId}/events?after=${cursor}`,
          { headers: { Authorization: `Bearer ${this.session.accessToken}` }, signal: controller.signal },
        );
        if (!response.ok || !response.body) throw new Error(`实时连接失败 (${response.status})`);
        this.publish({ status: 'online', error: null });
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (!this.closed) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true }).replace(/\r/g, '');
          let boundary;
          while ((boundary = buffer.indexOf('\n\n')) >= 0) {
            const block = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            const dataLine = block.split('\n').find(line => line.startsWith('data:'));
            if (!dataLine) continue;
            const event = JSON.parse(dataLine.slice(5).trim());
            if (Number.isSafeInteger(event.revision)) cursor = Math.max(cursor, event.revision);
            await this.receiveEvent(event);
          }
        }
      } catch (error) {
        if (this.closed || error.name === 'AbortError') break;
        this.publish({ status: 'reconnecting', error: error.message });
        await new Promise(resolve => setTimeout(resolve, 1200));
      }
    }
  }

  async receiveEvent(event) {
    if (event.type === 'presence') {
      const members = this.state.members.filter(member => member.actorId !== event.member?.actorId);
      if (event.action === 'joined' && event.member) members.push(event.member);
      this.publish({ members });
      return;
    }
    if (event.type !== 'transaction' || !event.transaction) return;
    if (event.actorId === this.session?.actorId) {
      const revision = Math.max(this.state.revision, event.revision);
      this.bridge.setSessionContext({ actorId: this.session.actorId, baseRevision: revision });
      this.publish({ revision });
      return;
    }
    if (event.revision <= this.state.revision) return;
    if (event.revision !== this.state.revision + 1) {
      this.publish({ status: 'conflict', error: '实时更新缺少版本，请重新加入房间以获取最新地图' });
      return;
    }
    try {
      await this.onRemoteTransaction(event.transaction, event.revision);
      this.bridge.setSessionContext({ actorId: this.session.actorId, baseRevision: event.revision });
      this.publish({ status: 'online', revision: event.revision, error: null });
    } catch (error) {
      this.publish({ status: 'conflict', error: error.message || '无法应用远端地图修改' });
    }
  }

  async leave() {
    this.closed = true;
    this.streamAbort?.abort();
    this.streamAbort = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.bridge.clearSessionContext();
    this.session = null;
    this.flushGeneration++;
    this.pendingTransactions = [];
    this.sending = false;
    this.publish({ status: 'offline', roomId: null, revision: 0, members: [], error: null });
  }

  getState() { return { ...structuredClone(this.state), pendingTransactions: this.pendingTransactions.length }; }
}
