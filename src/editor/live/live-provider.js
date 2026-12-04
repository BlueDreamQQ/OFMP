/**
 * Live presence client for workspaces backed by a collaboration server.
 *
 * The editor and the home page must keep working when no server is configured,
 * so every call resolves to an explicit offline result instead of throwing:
 *
 *   { connected: false, peers: [], maps: {} }
 *
 * When a server is reachable the same call returns its data, which means the UI
 * only has to branch on `connected` — no try/catch scattered through views.
 */

const DEFAULT_TIMEOUT_MS = 6000;
const ACTOR_STORAGE_KEY = 'ofmp.live.actor';

/** Stable per-install id; the server uses it to coalesce heartbeats. */
export function liveActorId(storage = globalThis.localStorage) {
  try {
    const existing = storage?.getItem(ACTOR_STORAGE_KEY);
    if (/^[A-Za-z0-9_-]{8,64}$/.test(existing || '')) return existing;
    const bytes = new Uint8Array(12);
    globalThis.crypto.getRandomValues(bytes);
    const id = `actor-${Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')}`;
    storage?.setItem(ACTOR_STORAGE_KEY, id);
    return id;
  } catch {
    return `actor-${Math.random().toString(36).slice(2).padEnd(12, '0').slice(0, 12)}`;
  }
}

function offline(reason = '') {
  return { connected: false, peers: [], maps: {}, reason };
}

export function createLiveProvider({
  getBaseUrl = () => '',
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  let lastError = '';
  let lastConnected = false;

  const base = () => String(getBaseUrl() || '').trim().replace(/\/+$/, '');
  const configured = () => /^https?:\/\//i.test(base());

  async function request(route, { method = 'GET', body } = {}) {
    if (!configured() || typeof fetchImpl !== 'function') return { ok: false, offline: true };
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      const response = await fetchImpl(base() + route, {
        method,
        cache: 'no-store',
        ...(controller ? { signal: controller.signal } : {}),
        ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      });
      if (!response.ok) {
        lastConnected = false;
        lastError = `服务返回 ${response.status}`;
        return { ok: false, offline: false, status: response.status };
      }
      lastConnected = true;
      lastError = '';
      return { ok: true, data: await response.json().catch(() => null) };
    } catch (error) {
      lastConnected = false;
      lastError = error?.name === 'AbortError' ? '连接超时' : (error?.message || '无法连接服务');
      return { ok: false, offline: true };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  return {
    get connected() { return lastConnected && configured(); },
    get configured() { return configured(); },
    get error() { return lastError; },

    /** Record that this client is editing `map` inside `workspace`. */
    async heartbeat({ workspace, map, actor, name }) {
      const result = await request('/api/presence', { method: 'POST', body: { workspace, map, actor, name } });
      return result.ok ? { connected: true, peers: result.data?.peers || [] } : offline(lastError);
    },

    /** Stop reporting this map (called on close or when switching maps). */
    async leave({ workspace, map, actor }) {
      const result = await request('/api/presence', { method: 'DELETE', body: { workspace, map, actor } });
      return result.ok ? { connected: true, peers: result.data?.peers || [] } : offline(lastError);
    },

    async peers({ workspace, map }) {
      const result = await request(
        `/api/presence?workspace=${encodeURIComponent(workspace)}&map=${encodeURIComponent(map)}`,
      );
      return result.ok ? { connected: true, peers: result.data?.peers || [] } : offline(lastError);
    },

    /** Per-map editor counts for the workspace list on the home page. */
    async overview({ workspace }) {
      const result = await request(`/api/presence/overview?workspace=${encodeURIComponent(workspace)}`);
      return result.ok
        ? { connected: true, maps: result.data?.maps || {} }
        : offline(lastError);
    },
  };
}
