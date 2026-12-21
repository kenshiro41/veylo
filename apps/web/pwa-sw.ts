function renderSwValidation(): string {
  return `
function cleanHeaders(headers, byteLength) {
  const next = new Headers(headers);
  next.delete('content-encoding');
  next.delete('transfer-encoding');
  next.delete('set-cookie');
  next.set('content-length', String(byteLength));
  return next;
}
function isValidBasicResponse(res) {
  return Boolean(res && res.ok && res.status === 200 && !res.redirected && (res.type === 'basic' || res.type === 'default'));
}
function normalizeMime(contentType) {
  return (contentType || '').split(';', 1)[0].trim().toLowerCase();
}
function isValidContentType(pathname, contentType) {
  const mime = normalizeMime(contentType);
  if (pathname === '/') return mime === 'text/html';
  if (mime === 'text/html') return false;
  if (pathname.endsWith('.js')) return mime === 'application/javascript' || mime === 'text/javascript' || mime === 'application/x-javascript';
  if (pathname.endsWith('.css')) return mime === 'text/css';
  if (pathname.endsWith('.woff2')) return mime === 'font/woff2' || mime === 'application/font-woff2' || mime === 'application/octet-stream';
  if (pathname.endsWith('.svg')) return mime === 'image/svg+xml';
  if (pathname.endsWith('.webmanifest')) return mime === 'application/manifest+json' || mime === 'application/json';
  return true;
}
async function sha256Base64(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const view = new Uint8Array(digest);
  let binary = '';
  for (let i = 0; i < view.length; i++) binary += String.fromCharCode(view[i]);
  return btoa(binary);
}
function matchesExpectedGeneration(text, expected) {
  const escaped = expected.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&');
  const first = new RegExp('<meta\\\\s+[^>]*name=["\\']veylo-generation["\\'][^>]*content=["\\']' + escaped + '["\\'][^>]*>', 'i');
  const second = new RegExp('<meta\\\\s+[^>]*content=["\\']' + escaped + '["\\'][^>]*name=["\\']veylo-generation["\\'][^>]*>', 'i');
  return first.test(text) || second.test(text);
}`;
}

function renderSwFetchers(): string {
  return `
async function validateHtml(text, bytes) {
  if (!/<!doctype\\s+html/i.test(text) || !/<\\/html>/i.test(text)) return false;
  if (EXPECTED_META_GENERATION && !matchesExpectedGeneration(text, EXPECTED_META_GENERATION)) return false;
  for (const ref of SHELL_ASSETS) {
    if (!text.includes(ref)) return false;
  }
  const refs = text.matchAll(/\\b(?:src|href)=["'](\\/assets\\/[^"'?#]+)["']/gi);
  for (const match of refs) {
    if (match[1] && !ASSET_SET.has(match[1])) return false;
  }
  const inlineBodies = [];
  for (const match of text.matchAll(/<script\\b[^>]*>([\\s\\S]*?)<\\/script>/gi)) {
    if (match[1]) inlineBodies.push(match[1]);
  }
  if (inlineBodies.length !== INLINE_SCRIPT_HASHES.length) return false;
  const encoder = new TextEncoder();
  for (let i = 0; i < inlineBodies.length; i++) {
    if ((await sha256Base64(encoder.encode(inlineBodies[i]))) !== INLINE_SCRIPT_HASHES[i]) return false;
  }
  if (SHELL_ASSETS.length === 0 && !EXPECTED_META_GENERATION) {
    return (await sha256Base64(bytes)) === HTML_HASH;
  }
  return true;
}
async function fetchValidatedAssetOnce(pathname, cacheMode) {
  const res = await fetch(new Request(new URL(pathname, self.location.origin).href, { cache: cacheMode }));
  if (!isValidBasicResponse(res)) return null;
  if (!isValidContentType(pathname, res.headers.get('content-type'))) return null;
  const bytes = await res.arrayBuffer();
  const expected = ASSET_HASHES[pathname];
  if (!expected || (await sha256Base64(bytes)) !== expected) return null;
  return { pathname, bytes, headers: cleanHeaders(res.headers, bytes.byteLength) };
}
async function fetchValidatedAsset(pathname) {
  const isImmutable = pathname.startsWith('/assets/');
  const first = await fetchValidatedAssetOnce(pathname, isImmutable ? 'default' : 'reload');
  if (first) return first;
  if (isImmutable) {
    const retried = await fetchValidatedAssetOnce(pathname, 'reload');
    if (retried) return retried;
  }
  throw new Error('ASSET_VALIDATION_FAILED:' + pathname);
}
async function fetchValidatedHtml() {
  const res = await fetch(new Request(new URL('/', self.location.origin).href, { cache: 'reload' }));
  if (!isValidBasicResponse(res)) throw new Error('HTML_FETCH_FAILED');
  if (!isValidContentType('/', res.headers.get('content-type'))) throw new Error('HTML_TYPE_FAILED');
  const bytes = await res.arrayBuffer();
  const text = new TextDecoder().decode(bytes);
  if (!(await validateHtml(text, bytes))) throw new Error('HTML_VALIDATION_FAILED');
  return { bytes, headers: cleanHeaders(res.headers, bytes.byteLength) };
}
function createResponse(bytes, headers) {
  return new Response(bytes.slice(0), { status: 200, statusText: 'OK', headers });
}
async function runBounded(items, limit, worker) {
  let index = 0;
  const runners = [];
  const count = Math.min(limit, items.length);
  for (let i = 0; i < count; i++) {
    runners.push((async () => {
      while (index < items.length) {
        const current = index++;
        await worker(items[current]);
      }
    })());
  }
  await Promise.all(runners);
}`;
}

function renderSwClientTracking(): string {
  return `
const clientGenerations = new Map();
function isShellCacheName(name) {
  return /^veylo-shell-[0-9a-f]{16}$/.test(name);
}
function requestMessage(target, payload, timeoutMs) {
  if (!target || typeof target.postMessage !== 'function' || typeof MessageChannel === 'undefined') {
    return Promise.resolve(null);
  }
  return new Promise(resolve => {
    const channel = new MessageChannel();
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      channel.port1.close();
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    channel.port1.addEventListener('message', event => finish(event.data ?? null), { once: true });
    if (typeof channel.port1.start === 'function') channel.port1.start();
    try {
      target.postMessage(payload, [channel.port2]);
    } catch {
      finish(null);
    }
  });
}
async function readCacheInstalledAt(name) {
  const cache = await caches.open(name);
  const root = await cache.match('/', { ignoreVary: true });
  const raw = root && root.headers.get('x-veylo-sw-installed-at');
  const parsed = raw ? Number(raw) : 0;
  return {
    name,
    committed: Boolean(root && root.headers.get('x-veylo-sw-committed') === '1'),
    installedAt: Number.isFinite(parsed) ? parsed : 0,
    hasRoot: Boolean(root),
  };
}`;
}

function renderSwPruning(): string {
  return `
async function collectProtectedCaches(entries, myInstalledAt) {
  const protectedSet = new Set([CACHE]);
  let protectNewer = Boolean(self.registration && self.registration.installing);
  const waiting = self.registration && self.registration.waiting;
  if (waiting) {
    const info = await requestMessage(waiting, { type: 'VEYLO_SW_GET_INFO' }, 250);
    if (info && typeof info.cacheName === 'string' && isShellCacheName(info.cacheName)) {
      protectedSet.add(info.cacheName);
    } else {
      protectNewer = true;
    }
  }
  if (protectNewer) {
    for (const entry of entries) {
      if (!entry.committed || entry.installedAt >= myInstalledAt) protectedSet.add(entry.name);
    }
  }
  const activeClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const activeIds = new Set();
  let hasUnresponsive = false;
  for (const client of activeClients) {
    activeIds.add(client.id);
    const reply = await requestMessage(client, { type: 'VEYLO_SW_QUERY_CLIENT' }, 300);
    if (reply && typeof reply.generation === 'string' && /^[0-9a-f]{16}$/.test(reply.generation)) {
      clientGenerations.set(client.id, reply.generation);
      protectedSet.add(CACHE_PREFIX + reply.generation);
    } else if (clientGenerations.has(client.id)) {
      protectedSet.add(CACHE_PREFIX + clientGenerations.get(client.id));
    } else {
      hasUnresponsive = true;
    }
  }
  for (const id of [...clientGenerations.keys()]) {
    if (!activeIds.has(id)) clientGenerations.delete(id);
  }
  if (hasUnresponsive) {
    let added = 0;
    for (const entry of entries) {
      if (added >= MAX_RETAINED_UNKNOWN_CACHES) break;
      if (entry.hasRoot || entry.name === CACHE) {
        protectedSet.add(entry.name);
        added++;
      }
    }
  }
  return protectedSet;
}
async function pruneUnusedCaches() {
  const names = await caches.keys();
  if (!(self.registration && self.registration.installing)) {
    for (const name of names) {
      if (name.startsWith(STAGING_PREFIX)) await caches.delete(name);
    }
  }
  const shellNames = names.filter(isShellCacheName);
  const entries = (await Promise.all(shellNames.map(readCacheInstalledAt)))
    .sort((a, b) => b.installedAt - a.installedAt);
  const ownEntry = entries.find(entry => entry.name === CACHE);
  const protectedSet = await collectProtectedCaches(entries, ownEntry ? ownEntry.installedAt : 0);
  const keep = new Set([CACHE]);
  for (const entry of entries) {
    if (keep.size >= HARD_MAX_CACHES) break;
    if (protectedSet.has(entry.name)) keep.add(entry.name);
  }
  for (const name of shellNames) {
    if (!keep.has(name)) await caches.delete(name);
  }
}`;
}

function renderSwEvents(): string {
  return `
async function installGeneration() {
  const stagingName = STAGING_PREFIX + GENERATION + '-' + Date.now() + '-' + Math.random().toString(16).slice(2, 10);
  const staging = await caches.open(stagingName);
  try {
    const htmlEntry = await fetchValidatedHtml();
    await staging.put('/', createResponse(htmlEntry.bytes, htmlEntry.headers));
    await runBounded(ASSETS, 6, async pathname => {
      const entry = await fetchValidatedAsset(pathname);
      await staging.put(pathname, createResponse(entry.bytes, entry.headers));
    });
    const target = await caches.open(CACHE);
    for (const pathname of ASSETS) {
      const staged = await staging.match(pathname, { ignoreVary: true });
      if (!staged) throw new Error('STAGING_MISSING:' + pathname);
      await target.put(pathname, staged);
    }
    const stagedRoot = await staging.match('/', { ignoreVary: true });
    if (!stagedRoot) throw new Error('STAGING_MISSING:/');
    const commitHeaders = new Headers(stagedRoot.headers);
    commitHeaders.set('x-veylo-sw-committed', '1');
    commitHeaders.set('x-veylo-sw-gen', GENERATION);
    commitHeaders.set('x-veylo-sw-installed-at', String(Date.now()));
    const rootBytes = await stagedRoot.arrayBuffer();
    await target.put('/', createResponse(rootBytes, cleanHeaders(commitHeaders, rootBytes.byteLength)));
  } finally {
    await caches.delete(stagingName);
  }
}
self.addEventListener('install', event => event.waitUntil(installGeneration()));
self.addEventListener('activate', event => event.waitUntil((async () => {
  await self.clients.claim();
  await pruneUnusedCaches();
})()));
self.addEventListener('message', event => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;
  const port = event.ports && event.ports[0];
  if (data.type === 'VEYLO_SW_GET_INFO') {
    if (port) port.postMessage({ type: 'VEYLO_SW_INFO', generation: GENERATION, cacheName: CACHE });
    return;
  }
  if (data.type === 'VEYLO_SW_ACTIVATE') {
    if (data.expectedGeneration === GENERATION) {
      event.waitUntil(self.skipWaiting());
      if (port) port.postMessage({ ok: true, generation: GENERATION });
    } else if (port) {
      port.postMessage({ ok: false, generation: GENERATION });
    }
    return;
  }
  if (data.type === 'VEYLO_SW_CLIENT_READY') {
    if (typeof data.generation === 'string' && /^[0-9a-f]{16}$/.test(data.generation) && event.source && event.source.id) {
      clientGenerations.set(event.source.id, data.generation);
    }
    event.waitUntil(pruneUnusedCaches());
    return;
  }
  if (data.type === 'VEYLO_SW_PRUNE') {
    event.waitUntil(pruneUnusedCaches());
  }
});`;
}

function renderSwFetch(): string {
  return `
async function handleNavigateFetch(request) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match('/', {ignoreVary: true});
  if (cached && cached.headers.get('x-veylo-sw-committed') === '1') return cached;
  try {
    const res = await fetch(request);
    if (isValidBasicResponse(res) && isValidContentType('/', res.headers.get('content-type'))) return res;
    return cached ?? Response.error();
  } catch {
    return cached ?? Response.error();
  }
}
async function handleKnownAssetFetch(pathname) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(pathname, {ignoreVary: true});
  if (cached) return cached;
  try {
    const entry = await fetchValidatedAsset(pathname);
    await cache.put(pathname, createResponse(entry.bytes, entry.headers));
    return createResponse(entry.bytes, entry.headers);
  } catch {
    return Response.error();
  }
}
async function handleOtherAssetFetch(pathname, request) {
  const names = (await caches.keys()).filter(name => isShellCacheName(name) && name !== CACHE);
  for (const name of names) {
    const cache = await caches.open(name);
    const root = await cache.match('/', { ignoreVary: true });
    if (!root) continue;
    const hit = await cache.match(pathname, { ignoreVary: true });
    if (hit) return hit;
  }
  try {
    const res = await fetch(request);
    if (isValidBasicResponse(res) && isValidContentType(pathname, res.headers.get('content-type'))) return res;
    return Response.error();
  } catch {
    return Response.error();
  }
}
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || url.pathname === '/api' || url.pathname.startsWith('/api/')) return;
  // An approval URL must never boot the generic cached application shell.
  if (url.pathname === '/device-approval' || url.pathname.startsWith('/device-approval/')) return;
  if (url.pathname === '/sw.js') return;
  if (event.request.mode === 'navigate') {
    event.respondWith(handleNavigateFetch(event.request));
  } else if (ASSET_SET.has(url.pathname)) {
    event.respondWith(handleKnownAssetFetch(url.pathname));
  } else if (url.pathname.startsWith('/assets/')) {
    event.respondWith(handleOtherAssetFetch(url.pathname, event.request));
  }
});`;
}

export function renderServiceWorkerBody(): string {
  return [
    renderSwValidation(),
    renderSwFetchers(),
    renderSwClientTracking(),
    renderSwPruning(),
    renderSwEvents(),
    renderSwFetch(),
  ].join("\n");
}
