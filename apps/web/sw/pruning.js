const clientGenerations = new Map();

function isShellCacheName(name) {
  return /^veylo-shell-[0-9a-f]{16}$/.test(name);
}

function requestMessage(target, payload, timeoutMs) {
  if (
    !target ||
    typeof target.postMessage !== "function" ||
    typeof MessageChannel === "undefined"
  ) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      channel.port1.close();
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    channel.port1.addEventListener("message", (event) => finish(event.data ?? null), {
      once: true,
    });
    if (typeof channel.port1.start === "function") channel.port1.start();
    try {
      target.postMessage(payload, [channel.port2]);
    } catch {
      finish(null);
    }
  });
}

async function readCacheInstalledAt(name) {
  const cache = await caches.open(name);
  const root = await cache.match("/", { ignoreVary: true });
  const raw = root && root.headers.get("x-veylo-sw-installed-at");
  const parsed = raw ? Number(raw) : 0;
  return {
    name,
    cache,
    committed: Boolean(root && root.headers.get("x-veylo-sw-committed") === "1"),
    installedAt: Number.isFinite(parsed) ? parsed : 0,
    hasRoot: Boolean(root),
  };
}

async function protectWaitingCache(protectedSet) {
  let protectNewer = Boolean(self.registration && self.registration.installing);
  const waiting = self.registration && self.registration.waiting;
  if (!waiting) return protectNewer;
  const info = await requestMessage(waiting, { type: "VEYLO_SW_GET_INFO" }, 250);
  if (info && typeof info.cacheName === "string" && isShellCacheName(info.cacheName)) {
    protectedSet.add(info.cacheName);
  } else {
    protectNewer = true;
  }
  return protectNewer;
}

async function protectClientCaches(protectedSet) {
  const activeClients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const activeIds = new Set();
  let hasUnresponsive = false;
  for (const client of activeClients) {
    activeIds.add(client.id);
    const reply = await requestMessage(client, { type: "VEYLO_SW_QUERY_CLIENT" }, 300);
    if (reply && typeof reply.generation === "string" && /^[0-9a-f]{16}$/.test(reply.generation)) {
      clientGenerations.set(client.id, reply.generation);
      protectedSet.add(CACHE_PREFIX + reply.generation);
    } else if (clientGenerations.has(client.id)) {
      protectedSet.add(CACHE_PREFIX + clientGenerations.get(client.id));
    } else {
      hasUnresponsive = true;
    }
  }
  for (const id of clientGenerations.keys()) {
    if (!activeIds.has(id)) clientGenerations.delete(id);
  }
  return hasUnresponsive;
}

function protectFallbackCaches(entries, protectedSet) {
  let added = 0;
  for (const entry of entries) {
    if (added >= MAX_RETAINED_UNKNOWN_CACHES) break;
    if (entry.hasRoot || entry.name === CACHE) {
      protectedSet.add(entry.name);
      added++;
    }
  }
}

async function collectProtectedCaches(entries, myInstalledAt) {
  const protectedSet = new Set([CACHE]);
  if (await protectWaitingCache(protectedSet)) {
    for (const entry of entries) {
      if (!entry.committed || entry.installedAt >= myInstalledAt) protectedSet.add(entry.name);
    }
  }
  if (await protectClientCaches(protectedSet)) {
    protectFallbackCaches(entries, protectedSet);
  }
  return protectedSet;
}

async function deleteStagingCaches(names) {
  if (self.registration && self.registration.installing) return;
  for (const name of names) {
    if (name.startsWith(STAGING_PREFIX)) await caches.delete(name);
  }
}

async function pruneUnusedCaches() {
  const names = await caches.keys();
  await deleteStagingCaches(names);
  const shellNames = names.filter(isShellCacheName);
  const entries = (await Promise.all(shellNames.map(readCacheInstalledAt))).toSorted(
    (a, b) => b.installedAt - a.installedAt,
  );
  const ownEntry = entries.find((entry) => entry.name === CACHE);
  const protectedSet = await collectProtectedCaches(entries, ownEntry ? ownEntry.installedAt : 0);
  const keep = new Set([CACHE]);
  for (const entry of entries) {
    if (keep.size >= HARD_MAX_CACHES) break;
    if (protectedSet.has(entry.name)) keep.add(entry.name);
  }
  for (const name of shellNames) {
    if (!keep.has(name)) await caches.delete(name);
  }
}
