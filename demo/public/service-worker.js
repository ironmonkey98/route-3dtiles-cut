/* 3D Tiles Cache First Service Worker.
 * 只拦截稳定 URL 的二进制/纹理 Tile,不接管 tileset.json,也不删除旧版本缓存。
 */
const TILE_CONTENT = /\.(?:b3dm|glb|gltf|ktx2|jpe?g|png|webp|bin|subtree)$/i;
const cacheRoutes = new Map();

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'REGISTER_CACHE' && data.prefix && data.cacheName) {
    cacheRoutes.set(String(data.prefix), String(data.cacheName));
  }
});

function cacheNameFor(url) {
  let selected = null;
  for (const [prefix, cacheName] of cacheRoutes) {
    if (url.pathname.startsWith(prefix) && (!selected || prefix.length > selected.prefix.length)) {
      selected = { prefix, cacheName };
    }
  }
  return selected?.cacheName || null;
}

function isTileRequest(request) {
  return request.method === 'GET' && new URL(request.url).origin === self.location.origin
    && TILE_CONTENT.test(new URL(request.url).pathname);
}

self.addEventListener('fetch', (event) => {
  if (!isTileRequest(event.request)) return;
  const cacheName = cacheNameFor(new URL(event.request.url));
  if (!cacheName) return;
  event.respondWith((async () => {
    const cache = await caches.open(cacheName);
    const cached = await cache.match(event.request);
    if (cached) {
      event.waitUntil(self.clients.matchAll().then((clients) => clients.forEach((client) =>
        client.postMessage({ type: 'CACHE_METRIC', metric: 'hit', url: event.request.url }))));
      return cached;
    }
    try {
      const response = await fetch(event.request);
      if (response.ok && response.type !== 'opaque') await cache.put(event.request, response.clone());
      event.waitUntil(self.clients.matchAll().then((clients) => clients.forEach((client) =>
        client.postMessage({ type: 'CACHE_METRIC', metric: 'miss', url: event.request.url }))));
      return response;
    } catch (error) {
      event.waitUntil(self.clients.matchAll().then((clients) => clients.forEach((client) =>
        client.postMessage({ type: 'CACHE_ERROR', url: event.request.url, message: String(error) }))));
      throw error;
    }
  })());
});
