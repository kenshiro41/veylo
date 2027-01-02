function formatInstallError(error) {
  const msg = error && typeof error.message === "string" ? error.message : "";
  if (
    /^(?:HTML_[A-Z_]+|ASSET_VALIDATION_FAILED:\/[A-Za-z0-9._/-]+|STAGING_MISSING:\/[A-Za-z0-9._/-]*)$/.test(
      msg,
    )
  ) {
    return msg;
  }
  const name =
    error && typeof error.name === "string" && /^[A-Za-z0-9_]+$/.test(error.name)
      ? error.name
      : "INSTALL_ERROR";
  return name;
}

async function notifyInstallFailure(error) {
  try {
    const reason = formatInstallError(error);
    const activeClients = await self.clients.matchAll({
      type: "window",
      includeUncontrolled: true,
    });
    for (const client of activeClients) {
      try {
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Service Worker Client.postMessage does not accept targetOrigin
        client.postMessage({ type: "VEYLO_SW_INSTALL_ERROR", generation: GENERATION, reason });
      } catch {
        // Ignore detached clients during navigation.
      }
    }
  } catch {
    // Never mask the original install failure.
  }
}

async function committedShellCaches() {
  const names = await caches.keys().catch(() => []);
  const shells = await Promise.all(
    names.filter(isShellCacheName).map((name) => readCacheInstalledAt(name).catch(() => null)),
  );
  return shells
    .filter((shell) => shell?.committed)
    .toSorted((a, b) => b.installedAt - a.installedAt)
    .map((shell) => shell.cache);
}

async function loadInstallAsset(pathname, shells) {
  if (pathname.startsWith("/assets/")) {
    for (const cache of shells) {
      const entry = await cache
        .match(pathname, { ignoreVary: true })
        .then((res) => validateAssetResponse(pathname, res))
        .catch(() => null);
      if (entry) return entry;
    }
  }
  return fetchValidatedAsset(pathname);
}

async function installGeneration() {
  const stagingName =
    STAGING_PREFIX + GENERATION + "-" + Date.now() + "-" + Math.random().toString(16).slice(2, 10);
  let staging = null;
  try {
    staging = await caches.open(stagingName);
    const htmlEntry = await fetchValidatedHtml();
    await staging.put("/", createResponse(htmlEntry.bytes, htmlEntry.headers));
    const shells = await committedShellCaches();
    await runBounded(ASSETS, 6, async (pathname) => {
      const entry = await loadInstallAsset(pathname, shells);
      await staging.put(pathname, createResponse(entry.bytes, entry.headers));
    });
    const target = await caches.open(CACHE);
    await runBounded(ASSETS, 6, async (pathname) => {
      const staged = await staging.match(pathname, { ignoreVary: true });
      if (!staged) throw new Error("STAGING_MISSING:" + pathname);
      await target.put(pathname, staged);
    });
    const stagedRoot = await staging.match("/", { ignoreVary: true });
    if (!stagedRoot) throw new Error("STAGING_MISSING:/");
    const commitHeaders = new Headers(stagedRoot.headers);
    commitHeaders.set("x-veylo-sw-committed", "1");
    commitHeaders.set("x-veylo-sw-gen", GENERATION);
    commitHeaders.set("x-veylo-sw-installed-at", String(Date.now()));
    const rootBytes = await stagedRoot.arrayBuffer();
    await target.put(
      "/",
      createResponse(rootBytes, cleanHeaders(commitHeaders, rootBytes.byteLength)),
    );
  } catch (error) {
    await notifyInstallFailure(error);
    throw error;
  } finally {
    if (staging) await caches.delete(stagingName).catch(() => {});
  }
}

function handleActivateMessage(event, data, port) {
  if (data.expectedGeneration === GENERATION) {
    event.waitUntil(self.skipWaiting());
    if (port) port.postMessage({ ok: true, generation: GENERATION });
  } else if (port) {
    port.postMessage({ ok: false, generation: GENERATION });
  }
}

function handleClientReadyMessage(event, data) {
  if (
    typeof data.generation === "string" &&
    /^[0-9a-f]{16}$/.test(data.generation) &&
    event.source &&
    event.source.id
  ) {
    clientGenerations.set(event.source.id, data.generation);
  }
  event.waitUntil(pruneUnusedCaches());
}

self.addEventListener("install", (event) => event.waitUntil(installGeneration()));

self.addEventListener("activate", (event) =>
  event.waitUntil(
    (async () => {
      const preload = self.registration && self.registration.navigationPreload;
      if (preload && typeof preload.disable === "function") {
        await preload.disable().catch(() => {});
      }
      await self.clients.claim();
      await pruneUnusedCaches();
    })(),
  ),
);

self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || typeof data !== "object") return;
  const port = event.ports.at(0);
  if (data.type === "VEYLO_SW_GET_INFO") {
    if (port) port.postMessage({ type: "VEYLO_SW_INFO", generation: GENERATION, cacheName: CACHE });
    return;
  }
  if (data.type === "VEYLO_SW_ACTIVATE") {
    handleActivateMessage(event, data, port);
    return;
  }
  if (data.type === "VEYLO_SW_CLIENT_READY") {
    handleClientReadyMessage(event, data);
    return;
  }
  if (data.type === "VEYLO_SW_PRUNE") {
    event.waitUntil(pruneUnusedCaches());
  }
});
