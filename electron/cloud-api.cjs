const MAX_REQUEST_BYTES = 16 * 1024 * 1024 + 64 * 1024;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const SESSION_COOKIE_NAMES = new Set(['ofmp_session', '__Host-ofmp_session']);
const ROUTE_METHODS = new Map([
  ['/api/auth/register', new Set(['POST'])],
  ['/api/auth/login', new Set(['POST'])],
  ['/api/auth/me', new Set(['GET'])],
  ['/api/auth/logout', new Set(['POST'])],
  ['/api/files', new Set(['GET', 'POST'])],
]);

function serviceTarget(baseValue, routeValue, methodValue) {
  const base = new URL(String(baseValue || ''));
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash)
    throw new TypeError('服务地址必须是有效的 HTTP 或 HTTPS 地址');
  if (base.protocol === 'http:' && !LOCAL_HOSTS.has(base.hostname))
    throw new TypeError('公网账号与地图服务必须使用 HTTPS');
  const prefix = base.pathname.replace(/\/+$/, '');
  if (prefix !== '' && prefix !== '/ofmp') throw new TypeError('桌面版服务路径只能是网站根路径或 /ofmp');

  const route = String(routeValue || '');
  const routePath = /^\/api\/files\/([a-f0-9]{24})$/.exec(route)?.[0] || route;
  const method = String(methodValue || 'GET').toUpperCase();
  let methods = ROUTE_METHODS.get(routePath);
  if (routePath.startsWith('/api/files/') && /^\/api\/files\/[a-f0-9]{24}$/.test(routePath))
    methods = new Set(['GET', 'PUT', 'PATCH', 'DELETE']);
  if (!methods?.has(method)) throw new TypeError('桌面版不允许此账号或地图接口操作');

  const url = new URL(`${base.origin}${prefix}${route}`);
  if (url.origin !== base.origin || !url.pathname.startsWith(`${prefix}/api/`))
    throw new TypeError('地图服务请求路径无效');
  return { url, cookieKey: `${base.origin}${prefix}`, method };
}

function updateSessionCookie(headers, cookieKey, sessions) {
  const values = typeof headers.getSetCookie === 'function'
    ? headers.getSetCookie() : [headers.get('set-cookie')].filter(Boolean);
  for (const value of values) {
    const pair = value.split(';', 1)[0];
    const separator = pair.indexOf('=');
    if (separator < 1) continue;
    const name = pair.slice(0, separator);
    if (!SESSION_COOKIE_NAMES.has(name)) continue;
    const token = pair.slice(separator + 1);
    if (token) sessions.set(cookieKey, pair);
    else sessions.delete(cookieKey);
  }
}

function createCloudApiRequest(fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== 'function') throw new TypeError('当前运行环境不支持网络请求');
  const sessions = new Map();

  return async ({ baseUrl, route, method = 'GET', body } = {}) => {
    const { url, cookieKey, method: safeMethod } = serviceTarget(baseUrl, route, method);
    const headers = { Accept: 'application/json' };
    let serialized;
    if (body !== undefined) {
      serialized = JSON.stringify(body);
      if (Buffer.byteLength(serialized) > MAX_REQUEST_BYTES) throw new RangeError('请求内容超过大小限制');
      headers['Content-Type'] = 'application/json';
    }
    const cookie = sessions.get(cookieKey);
    if (cookie) headers.Cookie = cookie;

    const response = await fetchImpl(url, {
      method: safeMethod, headers, cache: 'no-store', redirect: 'manual',
      ...(serialized === undefined ? {} : { body: serialized }),
    });
    updateSessionCookie(response.headers, cookieKey, sessions);
    if (response.status === 401 || route === '/api/auth/logout') sessions.delete(cookieKey);
    const type = response.headers.get('content-type') || '';
    const data = type.includes('application/json') ? await response.json() : null;
    return { ok: response.ok, status: response.status, data };
  };
}

module.exports = { createCloudApiRequest };
