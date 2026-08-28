(function () {
  'use strict';

  const CACHE_PREFIX = '3dtiles:';
  const DEFAULT_GROUP = 'L23-L24';
  const DEFAULT_CONCURRENCY = 6;
  const MAX_RETRIES = 3;
  const TWO_GB = 2 * 1024 * 1024 * 1024;

  function cacheName(manifest) {
    return `${CACHE_PREFIX}${manifest.datasetId}:${manifest.datasetVersion}:${manifest.group}`;
  }

  function absoluteUrl(url) {
    return new URL(url, location.href).toString();
  }

  async function initStorage() {
    const supported = 'storage' in navigator && typeof navigator.storage?.estimate === 'function';
    if (!supported) return { supported: false, persistent: false, usage: null, quota: null };
    let persistent = false;
    if (typeof navigator.storage.persist === 'function') {
      try { persistent = await navigator.storage.persist(); } catch (_) { persistent = false; }
    }
    const estimate = await navigator.storage.estimate();
    return { supported: true, persistent, usage: estimate.usage ?? 0, quota: estimate.quota ?? 0 };
  }

  async function openMetaDb() {
    if (!('indexedDB' in window)) return null;
    return new Promise((resolve) => {
      const request = indexedDB.open('3dtiles-cache-meta', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('state');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
    });
  }

  async function saveMeta(manifest, state) {
    const db = await openMetaDb();
    if (!db) return;
    await new Promise((resolve) => {
      const tx = db.transaction('state', 'readwrite');
      tx.objectStore('state').put({ ...state, datasetId: manifest.datasetId, datasetVersion: manifest.datasetVersion, group: manifest.group }, cacheName(manifest));
      tx.oncomplete = resolve;
      tx.onerror = resolve;
    });
    db.close();
  }

  async function registerCache(manifest) {
    if (!('serviceWorker' in navigator)) return false;
    const registration = await navigator.serviceWorker.register('/service-worker.js', { scope: '/' });
    const send = (worker) => worker?.postMessage({
      type: 'REGISTER_CACHE',
      prefix: manifest.datasetId === '__all__' ? '/3dtiles/' : `/3dtiles/${encodeURIComponent(manifest.datasetId)}/content/`,
      cacheName: cacheName(manifest),
    });
    send(registration.active);
    if (registration.installing) registration.installing.addEventListener('statechange', () => send(registration.active));
    if (navigator.serviceWorker.controller) send(navigator.serviceWorker.controller);
    return true;
  }

  async function seedFromPreviousVersions(manifest, cache, missing) {
    const active = cacheName(manifest);
    const prefix = `${CACHE_PREFIX}${manifest.datasetId}:`;
    const previousNames = (await caches.keys()).filter((name) => name.startsWith(prefix) && name !== active);
    if (!previousNames.length) return missing;
    const remaining = [];
    for (const tile of missing) {
      let copied = false;
      for (const name of previousNames) {
        const oldCache = await caches.open(name);
        const response = await oldCache.match(absoluteUrl(tile.url));
        if (response && await matchesCachedTile(response, tile)) {
          await cache.put(absoluteUrl(tile.url), response.clone());
          copied = true;
          break;
        }
      }
      if (!copied) remaining.push(tile);
    }
    return remaining;
  }

  async function getCacheStatus(manifest) {
    const cache = await caches.open(cacheName(manifest));
    let cachedTiles = 0;
    let cachedBytes = 0;
    for (const tile of manifest.tiles) {
      const response = await cache.match(absoluteUrl(tile.url));
      if (response && await matchesCachedTile(response, tile)) { cachedTiles += 1; cachedBytes += tile.size; }
    }
    const storage = await initStorage();
    return {
      ...storage,
      datasetId: manifest.datasetId,
      version: manifest.datasetVersion,
      group: manifest.group,
      status: cachedTiles === manifest.totalCount ? 'COMPLETED' : cachedTiles ? 'PARTIAL' : 'IDLE',
      totalTiles: manifest.totalCount,
      cachedTiles,
      failedTiles: 0,
      totalBytes: manifest.totalBytes,
      cachedBytes,
      progress: manifest.totalBytes ? cachedBytes / manifest.totalBytes : 0,
    };
  }

  async function matchesCachedTile(response, tile) {
    if (!response || !response.ok) return false;
    const bytes = await response.clone().arrayBuffer();
    if (bytes.byteLength !== tile.size) return false;
    if (tile.hash) {
      const expected = String(tile.hash).replace(/^sha256:/i, '').toLowerCase();
      const actual = await sha256(bytes);
      if (actual && actual !== expected) return false;
    }
    return true;
  }

  function retryable(response) {
    return !response || response.status === 408 || response.status === 429 || response.status >= 500;
  }

  async function sha256(bytes) {
    if (!crypto?.subtle) return null;
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(digest)].map((v) => v.toString(16).padStart(2, '0')).join('');
  }

  class PreloadManager {
    constructor(options = {}) {
      this.concurrency = Math.max(2, Math.min(12, options.concurrency ?? DEFAULT_CONCURRENCY));
      this.safetyReserveBytes = options.safetyReserveBytes ?? TWO_GB;
      this.safetyReserveRatio = options.safetyReserveRatio ?? 0.10;
      this.onProgress = options.onProgress || (() => {});
      this.paused = false;
      this.cancelled = false;
      this.resumeWaiters = [];
      this.controllers = new Set();
      this.metrics = { cacheHit: 0, cacheMiss: 0, remoteBytes: 0, localCacheBytes: 0 };
      this.state = null;
    }

    async getStatus(manifest) { await registerCache(manifest); return getCacheStatus(manifest); }
    pause() { this.paused = true; if (this.state) { this.state.status = 'PAUSED'; this.onProgress({ ...this.state }); } }
    resume() { this.paused = false; if (this.state && this.state.status === 'PAUSED') { this.state.status = 'DOWNLOADING'; this.onProgress({ ...this.state }); } this.resumeWaiters.splice(0).forEach((resolve) => resolve()); }
    cancel() { this.cancelled = true; this.controllers.forEach((controller) => controller.abort()); this.resume(); }

    async waitIfPaused() {
      if (!this.paused) return;
      await new Promise((resolve) => this.resumeWaiters.push(resolve));
    }

    async fetchTile(tile, cache) {
      const request = new Request(absoluteUrl(tile.url), { cache: 'no-store' });
      for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
        if (this.cancelled) throw new Error('CANCELLED');
        const controller = new AbortController();
        this.controllers.add(controller);
        try {
          const response = await fetch(request, { signal: controller.signal });
          if (response.ok) {
            const bytes = await response.arrayBuffer();
            if (bytes.byteLength !== tile.size) throw new Error(`SIZE_MISMATCH:${tile.url}:${bytes.byteLength}/${tile.size}`);
            if (tile.hash) {
              const expected = String(tile.hash).replace(/^sha256:/i, '').toLowerCase();
              const actual = await sha256(bytes);
              if (actual && actual !== expected) throw new Error(`HASH_MISMATCH:${tile.url}`);
            }
            await cache.put(request, new Response(bytes, { status: 200, headers: response.headers }));
            this.metrics.remoteBytes += bytes.byteLength;
            return;
          }
          if (!retryable(response) || attempt === MAX_RETRIES) throw new Error(`HTTP_${response.status}:${tile.url}`);
        } catch (error) {
          if (String(error?.message || error) === 'CANCELLED') throw error;
          if (attempt === MAX_RETRIES) throw error;
        } finally { this.controllers.delete(controller); }
        await new Promise((resolve) => setTimeout(resolve, 1000 * (2 ** attempt)));
      }
    }

    async start(manifest) {
      this.cancelled = false;
      await registerCache(manifest);
      const cache = await caches.open(cacheName(manifest));
      const missing = [];
      let cachedBytes = 0;
      for (const tile of manifest.tiles) {
        const response = await cache.match(absoluteUrl(tile.url));
        if (response && await matchesCachedTile(response, tile)) { cachedBytes += tile.size; this.metrics.localCacheBytes += tile.size; }
        else missing.push(tile);
      }
      const missingBeforeSeed = missing.length;
      const remaining = await seedFromPreviousVersions(manifest, cache, missing);
      if (remaining.length !== missingBeforeSeed) {
        const copiedBytes = missing.reduce((sum, tile) => sum + tile.size, 0) - remaining.reduce((sum, tile) => sum + tile.size, 0);
        cachedBytes += copiedBytes;
        missing.splice(0, missing.length, ...remaining);
      }
      const storage = await initStorage();
      const available = Math.max(0, (storage.quota ?? 0) - (storage.usage ?? 0));
      const safetyReserve = Math.max((storage.quota ?? 0) * this.safetyReserveRatio, this.safetyReserveBytes);
      const requiredBytes = missing.reduce((sum, tile) => sum + tile.size, 0);
      if (storage.supported && available < requiredBytes + safetyReserve) {
        const result = { ...storage, status: 'INSUFFICIENT_STORAGE', requiredBytes, availableBytes: available, recommendedAction: 'CACHE_PARTIAL_OR_CLEAR' };
        await saveMeta(manifest, result); this.onProgress(result); return result;
      }
      const state = { ...storage, status: missing.length ? 'DOWNLOADING' : 'COMPLETED', totalTiles: manifest.totalCount, cachedTiles: manifest.totalCount - missing.length, failedTiles: 0, totalBytes: manifest.totalBytes, cachedBytes, progress: manifest.totalBytes ? cachedBytes / manifest.totalBytes : 1 };
      this.state = state;
      this.onProgress(state);
      const queue = [...missing];
      const worker = async () => {
        while (queue.length && !this.cancelled) {
          await this.waitIfPaused();
          const tile = queue.shift();
          if (!tile) return;
          try {
            await this.fetchTile(tile, cache);
            state.cachedTiles += 1; state.cachedBytes += tile.size; state.progress = manifest.totalBytes ? state.cachedBytes / manifest.totalBytes : 1;
          } catch (error) {
            state.failedTiles += 1; state.status = 'PARTIAL'; state.lastError = String(error?.message || error);
          }
          state.status = this.cancelled ? 'CANCELLED' : state.failedTiles ? 'PARTIAL' : state.cachedTiles === manifest.totalCount ? 'COMPLETED' : 'DOWNLOADING';
          this.onProgress({ ...state });
          await saveMeta(manifest, state);
        }
      };
      await Promise.all(Array.from({ length: Math.min(this.concurrency, Math.max(1, missing.length)) }, worker));
      if (this.cancelled) state.status = 'CANCELLED';
      else if (state.failedTiles) state.status = 'PARTIAL';
      else state.status = 'COMPLETED';
      if (state.status === 'COMPLETED') {
        const active = cacheName(manifest);
        const prefix = `${CACHE_PREFIX}${manifest.datasetId}:`;
        for (const name of await caches.keys()) {
          if (name.startsWith(prefix) && name !== active) await caches.delete(name);
        }
      }
      await saveMeta(manifest, state); this.onProgress({ ...state }); return state;
    }

    async clear(manifest) { await caches.delete(cacheName(manifest)); return getCacheStatus(manifest); }
    async clearAll() { for (const name of await caches.keys()) if (name.startsWith(CACHE_PREFIX)) await caches.delete(name); }
    getMetrics() { return { ...this.metrics }; }
  }

  window.TileCache = {
    DEFAULT_GROUP,
    cacheName,
    initStorage,
    getCacheStatus,
    registerCache,
    clearAll3DTilesCache: async () => {
      for (const name of await caches.keys()) if (name.startsWith(CACHE_PREFIX)) await caches.delete(name);
    },
    PreloadManager,
  };
})();
