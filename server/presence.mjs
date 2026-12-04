/**
 * Presence: who is currently editing which map inside a workspace.
 *
 * Workspaces are repositories ("owner/name"); a map is a path inside one. The
 * editor heartbeats while a map is open and the server answers with the other
 * editors of that same map. Records expire on their own, so a crash or a lost
 * connection disappears without any cleanup protocol.
 *
 * This is deliberately identity-light: an actor id plus a display name that the
 * client chose. Presence is not a permission check — reads and writes are still
 * governed by the repository.
 */
const DEFAULT_TTL_MS = 60_000;

export function createPresenceStore({ clock = () => Date.now(), ttl = DEFAULT_TTL_MS } = {}) {
  /** workspace -> map -> actor -> { actor, name, since, seen } */
  const workspaces = new Map();

  const workspaceKey = value => {
    const text = String(value || '').trim().replace(/^\/+|\/+$/g, '');
    if (!/^[A-Za-z0-9_.-]{1,64}\/[A-Za-z0-9_.-]{1,64}$/.test(text))
      throw Object.assign(new Error('工作区格式应为 用户名/仓库名'), { status: 400 });
    return text;
  };
  const mapKey = value => {
    const text = String(value || '').trim().replace(/^\/+/, '');
    if (!text || text.length > 200 || text.split('/').includes('..'))
      throw Object.assign(new Error('地图路径无效'), { status: 400 });
    return text;
  };
  const actorKey = value => {
    const text = String(value || '').trim();
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(text))
      throw Object.assign(new Error('编辑者标识无效'), { status: 400 });
    return text;
  };
  const displayName = value => {
    const text = String(value || '').trim().replace(/[\u0000-\u001f\u007f]/g, '');
    return text.slice(0, 40) || '匿名编辑者';
  };

  const live = entry => clock() - entry.seen < ttl;

  function sweep(workspace) {
    const bucket = workspaces.get(workspace);
    if (!bucket) return null;
    for (const [map, actors] of bucket) {
      for (const [actor, entry] of actors) if (!live(entry)) actors.delete(actor);
      if (actors.size === 0) bucket.delete(map);
    }
    if (bucket.size === 0) workspaces.delete(workspace);
    return bucket;
  }

  function peers(workspace, map) {
    const bucket = sweep(workspace);
    const actors = bucket?.get(map);
    if (!actors?.size) return [];
    return [...actors.values()]
      .sort((left, right) => left.since - right.since)
      .map(entry => ({ actor: entry.actor, name: entry.name, since: entry.since }));
  }

  return {
    /** Record a heartbeat and return everyone currently on that map. */
    touch({ workspace, map, actor, name }) {
      const key = workspaceKey(workspace);
      const mapPath = mapKey(map);
      const id = actorKey(actor);
      let bucket = workspaces.get(key);
      if (!bucket) { bucket = new Map(); workspaces.set(key, bucket); }
      let actors = bucket.get(mapPath);
      if (!actors) { actors = new Map(); bucket.set(mapPath, actors); }
      const previous = actors.get(id);
      actors.set(id, {
        actor: id,
        name: displayName(name ?? previous?.name),
        since: previous?.since ?? clock(),
        seen: clock(),
      });
      return { peers: peers(key, mapPath) };
    },
    list({ workspace, map }) {
      return { peers: peers(workspaceKey(workspace), mapKey(map)) };
    },
    leave({ workspace, map, actor }) {
      const key = workspaceKey(workspace);
      const mapPath = mapKey(map);
      const id = actorKey(actor);
      const bucket = workspaces.get(key);
      bucket?.get(mapPath)?.delete(id);
      sweep(key);
      return { peers: peers(key, mapPath) };
    },
    /** Every map with someone editing it, for the home workspace list. */
    overview({ workspace }) {
      const key = workspaceKey(workspace);
      const bucket = sweep(key);
      const maps = {};
      if (bucket) {
        for (const [map, actors] of bucket) {
          if (actors.size) maps[map] = [...actors.values()].map(entry => ({ actor: entry.actor, name: entry.name, since: entry.since }));
        }
      }
      return { workspace: key, maps };
    },
    stats() {
      for (const workspace of [...workspaces.keys()]) sweep(workspace);
      let maps = 0, actors = 0;
      for (const bucket of workspaces.values())
        for (const entries of bucket.values()) { maps++; actors += entries.size; }
      return { workspaces: workspaces.size, maps, actors };
    },
  };
}
