function renderSwActiveCache(): string {
  return `
let activeCachePromise = null;
let optionalSeq = 0;
let optionalEvictQueue = Promise.resolve();
function openActiveCache() {
  if (!activeCachePromise) activeCachePromise = caches.open(CACHE);
  return activeCachePromise;
}
function resetActiveCache() {
  activeCachePromise = null;
}
// Optional chunk cache uses FIFO eviction ordered by insertion timestamp + monotonic counter.
async function evictOverflowOptional(cache) {
  const keys = (await cache.keys()).filter(req => OPTIONAL_ASSET_SET.has(new URL(req.url).pathname));
  if (keys.length <= MAX_OPTIONAL_CACHE_ENTRIES) return;
  const matches = await Promise.all(keys.map(async req => ({
    req,
    res: await cache.match(req, { ignoreVary: true }),
  })));
  const optionalEntries = [];
  for (const { req, res } of matches) {
    if (!res || res.headers.get('x-veylo-sw-optional') !== '1') continue;
    const at = Number(res.headers.get('x-veylo-sw-optional-at') || '0');
    optionalEntries.push({ req, at: Number.isFinite(at) ? at : 0 });
  }
  if (optionalEntries.length <= MAX_OPTIONAL_CACHE_ENTRIES) return;
  optionalEntries.sort((a, b) => a.at - b.at);
  const removeCount = optionalEntries.length - MAX_OPTIONAL_CACHE_ENTRIES;
  for (let i = 0; i < removeCount; i++) {
    await cache.delete(optionalEntries[i].req);
  }
}
function enqueueOptionalEviction(cache) {
  optionalEvictQueue = optionalEvictQueue
    .then(() => evictOverflowOptional(cache))
    .catch(() => {});
  return optionalEvictQueue;
}`;
}

function renderSwNavigateHandler(): string {
  return `
async function handleNavigateFetch(request, preloadResponse) {
  let cached = null;
  try {
    const cache = await openActiveCache();
    cached = (await cache.match('/', {ignoreVary: true})) ?? null;
    if (cached && cached.headers.get('x-veylo-sw-committed') === '1') {
      if (preloadResponse && typeof preloadResponse.catch === 'function') {
        preloadResponse.catch(() => {});
      }
      return cached;
    }
  } catch {
    resetActiveCache();
  }
  if (preloadResponse) {
    try {
      const preloaded = await preloadResponse;
      if (isValidBasicResponse(preloaded) && isValidContentType('/', preloaded.headers.get('content-type'))) {
        return preloaded;
      }
    } catch {
      // Fall through to normal network fetch if preload fails.
    }
  }
  try {
    const res = await fetch(request);
    if (isValidBasicResponse(res) && isValidContentType('/', res.headers.get('content-type'))) return res;
    return cached ?? Response.error();
  } catch {
    return cached ?? Response.error();
  }
}`;
}

function renderSwKnownAssetHandlers(): string {
  return `
async function handleKnownAssetFetch(pathname) {
  let cache = null;
  try {
    cache = await openActiveCache();
    const cached = await cache.match(pathname, {ignoreVary: true});
    if (cached) return cached;
  } catch {
    resetActiveCache();
    cache = null;
  }
  let entry;
  try {
    entry = await fetchValidatedAsset(pathname);
  } catch {
    return Response.error();
  }
  if (cache) {
    try {
      await cache.put(pathname, createResponse(entry.bytes, entry.headers));
    } catch {
      resetActiveCache();
    }
  }
  return createResponse(entry.bytes, entry.headers);
}
async function handleOptionalAssetFetch(pathname) {
  let cache = null;
  try {
    cache = await openActiveCache();
    const cached = await cache.match(pathname, {ignoreVary: true});
    if (cached) return cached;
  } catch {
    resetActiveCache();
    cache = null;
  }
  let entry;
  try {
    entry = await fetchValidatedAsset(pathname);
  } catch {
    return Response.error();
  }
  const headers = new Headers(entry.headers);
  headers.set('x-veylo-sw-optional', '1');
  headers.set('x-veylo-sw-optional-at', String(Date.now() * 1000 + (optionalSeq++ % 1000)));
  if (cache) {
    try {
      await cache.put(pathname, createResponse(entry.bytes, headers));
      enqueueOptionalEviction(cache);
    } catch {
      resetActiveCache();
    }
  }
  return createResponse(entry.bytes, headers);
}`;
}

function renderSwOtherAssetHandler(): string {
  return `
async function handleOtherAssetFetch(pathname, request) {
  try {
    const names = (await caches.keys()).filter(name => isShellCacheName(name) && name !== CACHE);
    for (const name of names) {
      const cache = await caches.open(name);
      const root = await cache.match('/', { ignoreVary: true });
      if (!root) continue;
      const hit = await cache.match(pathname, { ignoreVary: true });
      if (hit) return hit;
    }
  } catch {
    // Fall through to network when Cache Storage is unavailable.
  }
  try {
    const res = await fetch(request);
    if (isValidBasicResponse(res) && isValidContentType(pathname, res.headers.get('content-type'))) return res;
    return Response.error();
  } catch {
    return Response.error();
  }
}`;
}

function renderSwFetchListener(): string {
  return `
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || url.pathname === '/api' || url.pathname.startsWith('/api/')) return;
  // An approval URL must never boot the generic cached application shell.
  if (url.pathname === '/device-approval' || url.pathname.startsWith('/device-approval/')) return;
  if (url.pathname === '/sw.js') return;
  if (event.request.mode === 'navigate') {
    if (event.preloadResponse && typeof event.preloadResponse.catch === 'function') {
      event.waitUntil(event.preloadResponse.catch(() => {}));
    }
    event.respondWith(handleNavigateFetch(event.request, event.preloadResponse));
  } else if (ASSET_SET.has(url.pathname)) {
    event.respondWith(handleKnownAssetFetch(url.pathname));
  } else if (OPTIONAL_ASSET_SET.has(url.pathname)) {
    const responsePromise = handleOptionalAssetFetch(url.pathname);
    event.respondWith(responsePromise);
    event.waitUntil(responsePromise.then(() => optionalEvictQueue, () => {}));
  } else if (url.pathname.startsWith('/assets/')) {
    event.respondWith(handleOtherAssetFetch(url.pathname, event.request));
  }
});`;
}

export function renderSwFetch(): string {
  return [
    renderSwActiveCache(),
    renderSwNavigateHandler(),
    renderSwKnownAssetHandlers(),
    renderSwOtherAssetHandler(),
    renderSwFetchListener(),
  ].join("\n");
}
