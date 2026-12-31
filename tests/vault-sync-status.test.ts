import * as v from "valibot";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { runtime } from "@/application/vault-runtime.client";
import {
  backup,
  lockVault,
  markPageDirty,
  updatePage,
  save,
  switchWorkspace,
  syncNow,
  syncStatus,
  useVault,
  watchVault,
} from "@/application/vault.client";
import {
  pendingWorkspaceAttachments,
  workspaceDraftScope,
} from "@/application/workspaces/workspace-drafts.client";
import { createItem, pageMetadata } from "../packages/core/src/index";
import {
  decryptItem,
  encryptAttachment,
  encryptItem,
  encryptPageMetadata,
  newWorkspace,
  rotateWorkspace,
  unlockWorkspaces,
} from "../packages/crypto/src/index";
import {
  keyBundleSchema,
  mutationSchema,
  type SyncEvent,
  navigationEvent,
  streamRequestSchema,
  syncFingerprint,
  syncStatusSchema,
  workspaceFingerprint,
  type Workspace,
} from "../packages/shared/src/index";
import { syncEvent, syncPullResponse } from "./fixtures/encrypted";
import { jsonBody, routeFetch } from "./fixtures/http";
import { requireValue } from "./fixtures/required";
import { testSession } from "./fixtures/session";
import { currentDb, initial, registerFixtureHooks } from "./vault.fixture";

registerFixtureHooks();

function personalWorkspace(): Workspace {
  return { id: initial.bundle.vaults[0].id, ownerId: initial.bundle.id, metadata: null };
}

async function status(cursor: number, workspaces: Workspace[], version = 1) {
  return {
    type: "status",
    cursor,
    keys: await syncFingerprint([version, v.parse(keyBundleSchema, initial.bundle)]),
    workspaces: await workspaceFingerprint(workspaces),
  };
}

function watch(onSend?: (data: string) => void) {
  let deliver: ((event: { data: string }) => void) | undefined;
  vi.stubGlobal(
    "WebSocket",
    class {
      static OPEN = 1;
      readyState = onSend ? 1 : 0;
      send(data: string) {
        onSend?.(data);
      }
      addEventListener(type: string, handler: typeof deliver) {
        if (type === "message") deliver = handler;
      }
      close() {}
    },
  );
  const stop = requireValue(watchVault());
  return {
    stop,
    send: (message: unknown) => requireValue(deliver)({ data: JSON.stringify(message) }),
  };
}

it("applies encrypted navigation, recovers reversed body updates and ignores duplicates over WS", async () => {
  const local = createItem();
  await save(local);
  await currentDb().queue.clear();
  await cloud();
  useVault.setState({ selected: local.id });
  const vaultId = personalWorkspace().id;
  const remote = { ...createItem(), title: "From another page" };
  const key = requireValue(initial.keys.get(vaultId));
  const ref = { id: remote.id, vaultId, keyVersion: 1, deleted: false };
  const navigation = await encryptPageMetadata(key, ref, v.parse(pageMetadata, remote));
  const events = await Promise.all(
    [1, 2, 3].map(async (version) =>
      syncEvent(
        await encryptItem(
          key,
          vaultId,
          1,
          remote.id,
          { ...remote, blocks: [{ type: "paragraph", content: String(version) }] },
          false,
          navigation,
        ),
        version,
        version,
      ),
    ),
  );
  const headState = { remoteHead: 1 };
  const fetch = vi.fn(async () => Response.json({}, { status: 500 }));
  vi.stubGlobal("fetch", fetch);
  const socket = watchPageHistorySocket(remote.id, events, headState);
  try {
    socket.send({ type: "update", event: navigationEvent(events[0]), previous: 0 });
    await expect
      .poll(() => useVault.getState().items.find((item) => item.id === remote.id)?.title)
      .toBe(remote.title);
    expect(useVault.getState().uncachedPages.has(remote.id)).toBe(true);
    expect(await currentDb().items.get(remote.id)).toBeUndefined();
    useVault.setState({ selected: remote.id });
    await expect.poll(async () => (await currentDb().items.get(remote.id))?.version).toBe(1);
    headState.remoteHead = 3;
    for (const event of [events[2], events[1], events[2]]) socket.send({ type: "update", event });
    await expect.poll(async () => (await currentDb().items.get(remote.id))?.version).toBe(3);
    expect(await currentDb().revisions.where("itemId").equals(remote.id).count()).toBe(3);
    expect(useVault.getState().uncachedPages.has(remote.id)).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    socket.stop();
  }
});

it("keeps page availability after empty selection history when backup receives body", async () => {
  const { local, remote, cursors, stop } = await setupEmptySelectionHistoryCase(true);
  onTestFinished(stop);
  await backup(initial.recoveryKey);
  expect(useVault.getState().selected).toBe(local.id);
  expect(useVault.getState().items.find(({ id }) => id === local.id)?.title).toBe("Local edit");
  expect((await currentDb().items.get(remote.id))?.version).toBe(1);
  useVault.setState({ selected: remote.id });
  await expect.poll(() => cursors).toContain(1);
  await runtime.syncDone;
  expect(useVault.getState().uncachedPages.has(remote.id)).toBe(false);
  expect(useVault.getState().items.find(({ id }) => id === remote.id)?.blocks).toStrictEqual(
    remote.blocks,
  );
});

it("keeps page availability after empty selection history when backup misses body", async () => {
  const { local, remote, cursors, stop } = await setupEmptySelectionHistoryCase(false);
  onTestFinished(stop);
  await expect(backup(initial.recoveryKey)).rejects.toThrow("ページ本文を同期");
  expect(useVault.getState().selected).toBe(local.id);
  expect(useVault.getState().items.find(({ id }) => id === local.id)?.title).toBe("Local edit");
  expect((await currentDb().items.get(remote.id))?.version).toBeUndefined();
  useVault.setState({ selected: remote.id });
  await expect.poll(() => cursors).toContain(0);
  await runtime.syncDone;
  expect(useVault.getState().uncachedPages.has(remote.id)).toBe(true);
  expect(useVault.getState().items.find(({ id }) => id === remote.id)?.blocks).toStrictEqual([]);
});

it("stops backup when the vault locks during the last pull", async () => {
  await cloud();
  const previous = watch();
  const socket = watch();
  previous.stop();
  expect(runtime.stopWatching).toBe(socket.stop);
  vi.stubGlobal("fetch", async (path: string) => {
    await lockVault();
    return syncPullResponse(path, []);
  });
  try {
    await expect(backup(initial.recoveryKey)).rejects.toThrow("保管庫はロックされています");
    expect(useVault.getState().items).toStrictEqual([]);
    expect(runtime.socket).toBeUndefined();
    expect(runtime.stopWatching).toBeUndefined();
  } finally {
    socket.stop();
  }
});

async function cloud(workspaces = [personalWorkspace()]) {
  await currentDb().meta.bulkPut([
    { key: "keyVersion", value: 1 },
    { key: "workspaces", value: workspaces },
  ]);
  useVault.setState({ session: testSession() });
}

it("pulls durable history for changes missed by notifications and ignores older or duplicate hints", async () => {
  await cloud();
  const vaultId = personalWorkspace().id;
  const item = { ...createItem(), title: "Another page" };
  const ciphertext = await encryptItem(
    requireValue(initial.keys.get(vaultId)),
    vaultId,
    1,
    item.id,
    item,
  );
  const fetch = vi.fn(async (path: string) =>
    syncPullResponse(path, [syncEvent(ciphertext, 1, 4)]),
  );
  vi.stubGlobal("fetch", fetch);
  const { send, stop } = watch();
  try {
    send(await status(4, [personalWorkspace()]));
    await expect.poll(() => useVault.getState().items).toStrictEqual([item]);
    send({ type: "sync", pageId: item.id, cursor: 4 });
    send({ type: "sync", pageId: item.id, cursor: 2 });
    send(await status(4, [personalWorkspace()]));
    await expect.poll(async () => (await currentDb().meta.get("cursor"))?.value).toBe(4);
    expect(fetch.mock.calls.map(([path]) => path)).toStrictEqual(["/api/sync?cursor=0"]);
  } finally {
    stop();
  }
});

it("refreshes only the changed key bundle and rejects a later key-version rollback", async () => {
  await cloud();
  let version = 2;
  const fetch = createKeyVersionedFetch(() => version);
  vi.stubGlobal("fetch", fetch);
  const { send, stop } = watch();
  try {
    send(await status(0, [personalWorkspace()], 2));
    await expect.poll(async () => (await currentDb().meta.get("keyVersion"))?.value).toBe(2);
    version = 1;
    send(await status(0, [personalWorkspace()]));
    await expect.poll(() => useVault.getState().error).toContain("巻き戻し");
    expect((await currentDb().meta.get("keyVersion"))?.value).toBe(2);
    expect(fetch.mock.calls.map(([path]) => path)).toStrictEqual(["/api/keys", "/api/keys"]);
    version = 2;
    await syncNow();
  } finally {
    stop();
  }
});

it("flushes before revocation without sending the draft", async () => {
  const { workspace, key, fetch, send, cleanup } = await setupRevocationFlushCase(false);
  onTestFinished(cleanup);
  send(await status(0, [personalWorkspace()]));
  await expect.poll(() => useVault.getState().workspaceId).toBe(personalWorkspace().id);
  expect(useVault.getState().workspaces.map((entry) => entry.id)).toStrictEqual([
    personalWorkspace().id,
  ]);
  expect(useVault.getState().items).toStrictEqual([]);
  const queue = await currentDb().queue.toArray();
  expect(queue).toHaveLength(1);
  expect(queue[0].item.vaultId).toBe(workspace.id);
  expect(await decryptItem(key, queue[0].item)).toMatchObject({ title: "Offline draft" });
  expect(fetch.mock.calls.map(([path]) => path)).toStrictEqual(["/api/workspaces"]);
});

it("flushes before revocation without sending the draft on quota failure", async () => {
  const { previous, fetch, send, cleanup } = await setupRevocationFlushCase(true);
  onTestFinished(cleanup);
  send(await status(0, [personalWorkspace()]));
  await expect.poll(() => useVault.getState().workspaceId).toBe(personalWorkspace().id);
  expect(useVault.getState().workspaces.map((entry) => entry.id)).toStrictEqual([
    personalWorkspace().id,
  ]);
  expect(useVault.getState().items).toStrictEqual([]);
  const queue = await currentDb().queue.toArray();
  expect(queue).toStrictEqual(previous);
  expect(useVault.getState().error).toContain("破棄");
  expect(fetch.mock.calls.map(([path]) => path)).toStrictEqual(["/api/workspaces"]);
});

it("checks history when a saved ACK is newer than the server head and the pull cursor", async () => {
  await cloud();
  const vaultId = personalWorkspace().id;
  await currentDb().meta.put({ key: `sync-head:${vaultId}`, value: 4 });
  const fetch = vi.fn(async (path: string) => syncPullResponse(path, []));
  vi.stubGlobal("fetch", fetch);
  const { send, stop } = watch();
  try {
    send(await status(0, [personalWorkspace()]));
    await expect.poll(() => useVault.getState().error).toContain("同期履歴の欠落");
    expect(await currentDb().meta.get("cursor")).toBeUndefined();
    expect(fetch.mock.calls.map(([path]) => path)).toStrictEqual(["/api/sync?cursor=0"]);
  } finally {
    stop();
  }
});

it.for([false, true])(
  "triggers sync on WS status when db.queue is empty but an unuploaded attachment exists (selective=%s)",
  async (selective) => {
    const onlineSpy = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    await cloud();
    const vaultId = personalWorkspace().id;
    const key = requireValue(initial.keys.get(vaultId));
    const asset = await encryptAttachment(key, vaultId, 1, new Uint8Array([1, 2, 3]));
    await currentDb().attachments.put({ id: asset.id, asset, uploaded: 0 });
    expect(await currentDb().queue.count()).toBe(0);

    const uploaded: string[] = [];
    const fetch = createAttachmentPutFetch(asset.id, uploaded);
    vi.stubGlobal("fetch", fetch);

    const { send, stop } = watch();
    try {
      const base = await status(0, [personalWorkspace()]);
      send(withSelectiveFlag(base, selective));
      await expect
        .poll(async () => (await currentDb().attachments.get(asset.id))?.uploaded)
        .toBe(1);
      expect(uploaded).toStrictEqual([`/api/files/${asset.id}`]);
      await expect.poll(() => useVault.getState().pending).toBe(0);
    } finally {
      stop();
      onlineSpy.mockRestore();
    }
  },
);

it.for([false, true])(
  "does not trigger WS status sync for non-writable uploaded=0 attachments, and uploads them once write role is restored (selective=%s)",
  async (selective) => {
    const onlineSpy = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    const viewer = {
      ...(await newWorkspace(initial.bundle, initial.keys, "Shared")),
      role: "viewer" as const,
    };
    const revoked = {
      ...(await newWorkspace(initial.bundle, initial.keys, "Revoked")),
      role: "editor" as const,
      revoked: true,
    };
    const keys = new Map(initial.keys);
    await unlockWorkspaces(keys, initial.bundle, [viewer, revoked]);
    const viewerAsset = await encryptAttachment(
      requireValue(keys.get(viewer.id)),
      viewer.id,
      1,
      new Uint8Array([4, 5]),
    );
    const revokedAsset = await encryptAttachment(
      requireValue(keys.get(revoked.id)),
      revoked.id,
      1,
      new Uint8Array([6, 7]),
    );
    await currentDb().attachments.bulkPut([
      { id: viewerAsset.id, asset: viewerAsset, uploaded: 0 },
      { id: revokedAsset.id, asset: revokedAsset, uploaded: 0 },
    ]);
    await cloud([personalWorkspace(), viewer, revoked]);

    const uploaded: string[] = [];
    let remoteWorkspaces: Workspace[] = [personalWorkspace(), viewer];
    const fetch = createRoleRestoredAttachmentFetch(
      () => remoteWorkspaces,
      viewerAsset.id,
      uploaded,
    );
    vi.stubGlobal("fetch", fetch);

    const { send, stop } = watch();
    try {
      const unchanged = await status(0, [personalWorkspace(), viewer, revoked]);
      await syncStatus(
        v.parse(syncStatusSchema, withSelectiveFlag(unchanged, selective)),
        personalWorkspace().id,
      );
      expect(runtime.syncDone).toBeUndefined();
      expect(fetch).not.toHaveBeenCalled();
      expect((await currentDb().attachments.get(viewerAsset.id))?.uploaded).toBe(0);

      // Promote viewer -> editor: WS status workspace fingerprint changes -> sync runs and uploads viewerAsset.
      const promoted: Workspace = { ...viewer, role: "editor" };
      remoteWorkspaces = [personalWorkspace(), promoted];
      const updated = await status(0, remoteWorkspaces);
      send(withSelectiveFlag(updated, selective));
      await expect
        .poll(async () => (await currentDb().attachments.get(viewerAsset.id))?.uploaded)
        .toBe(1);
      expect(uploaded).toStrictEqual([`/api/files/${viewerAsset.id}`]);
      expect((await currentDb().attachments.get(revokedAsset.id))?.uploaded).toBe(0);
    } finally {
      stop();
      onlineSpy.mockRestore();
    }
  },
);

it.for([false, true])(
  "does not retry held drafts on unchanged WS status and syncs new edits (selective=%s)",
  async (selective) => {
    const created = await newWorkspace(initial.bundle, initial.keys, "Shared");
    const workspace = { ...created, role: "editor" as const, ownerId: crypto.randomUUID() };
    await unlockWorkspaces(initial.keys, initial.bundle, [workspace]);
    const oldKey = requireValue(initial.keys.get(workspace.id));
    const old = createItem();
    const draft = await encryptItem(oldKey, workspace.id, 1, old.id, old);
    await currentDb().save(draft);
    const asset = await encryptAttachment(oldKey, workspace.id, 1, new Uint8Array([1]));
    await currentDb().attachments.put({ id: asset.id, asset, uploaded: 0 });
    const current = await rotateWorkspace(initial.bundle, initial.keys, workspace);
    const list = [personalWorkspace(), current];
    await currentDb().meta.put({ key: "workspaces", value: list });
    await switchWorkspace(current.id);
    await cloud(list);
    const events: SyncEvent[] = [];
    const fetch = createHeldDraftStatusFetch(list, asset.id, events);
    vi.stubGlobal("fetch", fetch);
    await syncNow();
    expect(fetch.mock.calls.filter(([path]) => path === `/api/files/${asset.id}`)).toHaveLength(1);
    expect(await currentDb().queueByVault(workspace.id)).toHaveLength(1);

    const base = await status(0, list);
    const heartbeat = v.parse(syncStatusSchema, withSelectiveFlag(base, selective));
    useVault.setState({ selected: null });
    fetch.mockClear();
    await syncStatus(heartbeat, current.id, current.id);
    await syncStatus(heartbeat, current.id, current.id);
    expect(runtime.syncDone).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();

    const fresh = createItem();
    await save(fresh);
    await syncStatus(heartbeat, current.id, current.id);
    await runtime.syncDone;
    expect(events.map(({ item }) => item.id)).toStrictEqual([fresh.id]);
    expect(fetch.mock.calls.filter(([path]) => path === `/api/files/${asset.id}`)).toHaveLength(0);
    expect((await currentDb().queueByVault(workspace.id)).map(({ item }) => item.id)).toStrictEqual(
      [old.id],
    );
    expect((await currentDb().attachments.get(asset.id))?.uploaded).toBe(0);
    const newScope = workspaceDraftScope(
      { ...current, membershipId: crypto.randomUUID() },
      initial.bundle.id,
    );
    expect(await pendingWorkspaceAttachments(currentDb(), current.id, newScope)).toStrictEqual([
      { id: asset.id, asset, uploaded: 0 },
    ]);
  },
);

function watchPageHistorySocket(
  remoteId: string,
  events: SyncEvent[],
  headState: { remoteHead: number },
) {
  const socket = watch((message) => {
    const read = v.parse(streamRequestSchema, JSON.parse(message));
    const eventsForPage =
      read.pageId === remoteId ? events.slice(read.cursor, headState.remoteHead) : [];
    socket.send({
      type: "history",
      id: read.id,
      history: {
        events: eventsForPage,
        cursor: eventsForPage.at(-1)?.version ?? read.cursor,
        more: false,
      },
    });
  });
  return socket;
}

async function setupEmptySelectionHistoryCase(received: boolean) {
  const local = createItem();
  await save(local);
  await updatePage(local.id, { title: "Local edit" });
  await currentDb().queue.clear();
  await cloud();
  useVault.setState({ selected: local.id });
  const vaultId = personalWorkspace().id;
  const key = requireValue(initial.keys.get(vaultId));
  const remote = { ...createItem(), blocks: [{ type: "paragraph", content: "From backup" }] };
  const ref = { id: remote.id, vaultId, keyVersion: 1, deleted: false };
  const metadata = await encryptPageMetadata(key, ref, v.parse(pageMetadata, remote));
  const event = syncEvent(
    await encryptItem(key, vaultId, 1, remote.id, remote, false, metadata),
    1,
    1,
  );
  vi.stubGlobal("fetch", (path: string) => syncPullResponse(path, received ? [event] : []));
  const cursors: number[] = [];
  const socket = watch((message) => {
    const read = v.parse(streamRequestSchema, JSON.parse(message));
    if (read.pageId === remote.id) cursors.push(read.cursor);
    socket.send({
      type: "history",
      id: read.id,
      history: { events: [], cursor: read.cursor, more: false },
    });
  });
  socket.send({ type: "update", event: navigationEvent(event), previous: 0 });
  await expect.poll(() => useVault.getState().uncachedPages.has(remote.id)).toBe(true);
  return { local, remote, cursors, stop: socket.stop };
}

function createKeyVersionedFetch(getVersion: () => number) {
  return routeFetch(
    {
      "/api/workspaces": () => Response.json([personalWorkspace()]),
      "GET /api/sync": (path) => syncPullResponse(path, []),
    },
    () => Response.json({ bundle: initial.bundle, version: getVersion() }),
  );
}

async function setupRevocationFlushCase(failed: boolean) {
  const workspace = await newWorkspace(initial.bundle, initial.keys, "Shared");
  await currentDb().meta.put({ key: "workspaces", value: [personalWorkspace(), workspace] });
  await switchWorkspace(workspace.id);
  const item = createItem();
  await save(item);
  const previous = await currentDb().queue.toArray();
  const key = requireValue(runtime.keys.get(workspace.id));
  await cloud([personalWorkspace(), workspace]);
  const fetch = routeFetch(
    {
      "/api/keys": () => Response.json({ bundle: initial.bundle, version: 1 }),
      "/api/workspaces": () => Response.json([personalWorkspace()]),
    },
    (path) => syncPullResponse(path, []),
  );
  vi.stubGlobal("fetch", fetch);
  const { send, stop } = watch();
  const flush = () => {
    updatePage(item.id, { title: "Offline draft" }).catch(() => {});
  };
  markPageDirty(item.id);
  if (failed) {
    vi.spyOn(currentDb(), "save").mockRejectedValueOnce(
      new DOMException("full", "QuotaExceededError"),
    );
  }
  window.addEventListener("veylo:flush", flush, { once: true });
  return {
    workspace,
    previous,
    key,
    fetch,
    send,
    cleanup: () => {
      window.removeEventListener("veylo:flush", flush);
      stop();
    },
  };
}

function withSelectiveFlag<T extends Record<string, unknown>>(frame: T, selective: boolean) {
  return selective ? { ...frame, selective: true } : frame;
}

function createAttachmentPutFetch(assetId: string, uploaded: string[]) {
  return routeFetch(
    {
      [`PUT /api/files/${assetId}`]: (path) => {
        uploaded.push(path);
        return Response.json({ ok: true });
      },
      "GET /api/sync": (path) => syncPullResponse(path, []),
    },
    () => Response.json({}, { status: 404 }),
  );
}

function createRoleRestoredAttachmentFetch(
  getWorkspaces: () => Workspace[],
  viewerAssetId: string,
  uploaded: string[],
) {
  return routeFetch(
    {
      "/api/workspaces": () => Response.json(getWorkspaces()),
      [`PUT /api/files/${viewerAssetId}`]: (path) => {
        uploaded.push(path);
        return Response.json({ id: viewerAssetId });
      },
      "GET /api/sync": (path) => syncPullResponse(path, []),
    },
    () => Response.json({}, { status: 404 }),
  );
}

function createHeldDraftStatusFetch(list: Workspace[], assetId: string, events: SyncEvent[]) {
  return routeFetch(
    {
      "/api/keys": () => Response.json({ bundle: initial.bundle, version: 1 }),
      "/api/workspaces": () => Response.json(list),
      [`/api/files/${assetId}`]: () => Response.json({}, { status: 404 }),
      "POST /api/sync": (_path, init) => {
        const { item, baseVersion } = v.parse(mutationSchema, jsonBody(init));
        const event = syncEvent(item, baseVersion + 1, events.length + 1);
        events.push(event);
        return Response.json(event);
      },
    },
    (path) => syncPullResponse(path, events),
  );
}
