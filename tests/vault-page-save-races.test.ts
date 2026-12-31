import * as v from "valibot";
import { expect, it, vi } from "vite-plus/test";
import {
  editPage,
  loadPage,
  prepareBody,
  readPage,
  snapshotPage,
} from "@/application/pages/page-crdt.client";
import { runtime } from "@/application/vault-runtime.client";
import {
  ensurePageDocument,
  movePage,
  pageDocument,
  remove,
  retryLocalSaves,
  save,
  saveEditorBody,
  switchWorkspace,
  syncNow,
  updatePage,
  uploadAttachment,
  useVault,
} from "@/application/vault.client";
import { createItem, itemSchema, orderedPages } from "../packages/core/src/index";
import {
  decryptItem,
  encryptItem,
  newWorkspace,
  unlockWorkspaces,
} from "../packages/crypto/src/index";
import { type SyncEvent, mutationSchema, recordSchema } from "../packages/shared/src/index";
import { syncEvent, syncPullResponse } from "./fixtures/encrypted";
import { jsonBody, routeFetch } from "./fixtures/http";
import { requireValue } from "./fixtures/required";
import { testSession } from "./fixtures/session";
import { currentDb, initial, registerFixtureHooks } from "./vault.fixture";

registerFixtureHooks();

function vaultKey(vaultId = initial.bundle.vaults[0].id) {
  return requireValue(initial.keys.get(vaultId));
}

function paragraph(id: string, text: string) {
  return {
    id,
    type: "paragraph",
    props: { textColor: "default", backgroundColor: "default", textAlignment: "left" },
    content: [{ type: "text", text, styles: {} }],
    children: [],
  };
}

function blockText(item: ReturnType<typeof createItem>) {
  const first = v.parse(recordSchema, item.blocks[0]);
  const content = Array.isArray(first.content) ? first.content : [];
  const span = v.parse(recordSchema, content[0]);
  return typeof span.text === "string" ? span.text : "";
}

it("reuses a direct editor snapshot until the persisted revision diverges", async () => {
  const item = { ...createItem(), blocks: [paragraph("p1", "base")] };
  await save(item);
  const page = pageDocument(item.id);
  prepareBody(page);
  const original = requireValue(runtime.crdt);
  const load = vi.fn(original.loadPage);
  runtime.crdt = { ...original, loadPage: load };
  try {
    await saveEditorBody(item.id, page.doc);
    expect(load).not.toHaveBeenCalled();
  } finally {
    runtime.crdt = original;
  }

  const store = currentDb();
  const base = requireValue(await store.items.get(item.id));
  const remote = loadPage(await decryptItem(vaultKey(), base.item), base.item.revisionId);
  try {
    editPage(remote, { ...readPage(remote), title: "remote" });
    const encrypted = await encryptItem(
      vaultKey(),
      base.item.vaultId,
      1,
      item.id,
      snapshotPage(remote),
    );
    await store.save(encrypted, base.item.revisionId);
  } finally {
    remote.doc.destroy();
  }
  editPage(page, { ...readPage(page), blocks: [paragraph("p1", "local")] });
  await saveEditorBody(item.id, page.doc);
  const saved = requireValue(await store.items.get(item.id));
  const merged = v.parse(itemSchema, await decryptItem(vaultKey(), saved.item));
  expect(merged.title).toBe("remote");
  expect(blockText(merged)).toBe("local");
  expect(readPage(page)).toStrictEqual(merged);
});

it("keeps remote additions across two queued local body snapshots", async () => {
  const vault = initial.bundle.vaults[0];
  const key = vaultKey(vault.id);
  const item = { ...createItem(), blocks: [paragraph("p1", "base")] };
  await save(item);
  prepareBody(pageDocument(item.id));
  await save(item);
  const events: SyncEvent[] = [];
  const versionChecks: { baseVersion: number; expected: number }[] = [];
  vi.stubGlobal("fetch", createSequentialSyncFetch(events, versionChecks));
  useVault.setState({ session: testSession() });
  await syncNow();
  const base = requireValue(events[0]);
  const remote = loadPage(await decryptItem(key, base.item), base.item.revisionId);
  editPage(remote, {
    ...readPage(remote),
    blocks: [...item.blocks, paragraph("remote", "remote append")],
  });
  const remoteItem = await encryptItem(key, vault.id, 1, item.id, snapshotPage(remote));
  remote.doc.destroy();
  const remoteEvent = syncEvent(remoteItem, 2, 2);
  events.push(remoteEvent);

  const store = currentDb();
  const originalSave = store.save.bind(store);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  vi.spyOn(store, "save").mockImplementationOnce(async (encrypted, expectedRevision) => {
    started.resolve();
    await release.promise;
    await originalSave(encrypted, expectedRevision);
  });
  const first = { ...item, blocks: [...item.blocks, paragraph("local", "local append")] };
  const writing = save(first);
  await started.promise;
  const second = save({
    ...first,
    blocks: [...first.blocks, paragraph("second", "second append")],
  });
  try {
    await store.apply(remoteEvent);
  } finally {
    release.resolve();
  }
  await Promise.all([writing, second]);
  const queued = requireValue((await store.queueByVault(vault.id))[0]);
  expect(queued.baseVersion).toBe(2);
  const persisted = v.parse(itemSchema, await decryptItem(key, queued.item));
  expect(
    persisted.blocks
      .map((block) => v.parse(v.string(), v.parse(recordSchema, block).id))
      .toSorted(),
  ).toStrictEqual(["local", "p1", "remote", "second"]);
  await syncNow();
  expect(await store.queue.count()).toBe(0);
  expect(await store.conflicts.count()).toBe(0);
  expect(versionChecks).toStrictEqual([
    { baseVersion: 0, expected: 0 },
    { baseVersion: 2, expected: 2 },
  ]);
  expect(events.at(-1)?.version).toBe(3);
  expect(
    v.parse(itemSchema, await decryptItem(key, requireValue(events.at(-1)).item)),
  ).toStrictEqual(persisted);
  expect(useVault.getState().items.find(({ id }) => id === item.id)).toStrictEqual(persisted);
});

it("retains a concurrently confirmed unrelated history as an explicit conflict", async () => {
  const vault = initial.bundle.vaults[0];
  const key = vaultKey(vault.id);
  const item = { ...createItem(), title: "original" };
  await save(item);
  const store = currentDb();
  const base = requireValue(await store.items.get(item.id));
  await store.queue.clear();
  await store.apply(syncEvent(base.item));
  const unrelated = await encryptItem(key, vault.id, 1, item.id, { ...item, title: "remote" });
  const originalSave = store.save.bind(store);
  vi.spyOn(store, "save").mockImplementationOnce(async (encrypted, expectedRevision) => {
    await store.apply(syncEvent(unrelated, 2));
    await originalSave(encrypted, expectedRevision);
  });
  await save({ ...item, title: "local draft" });
  const local = requireValue(await store.items.get(item.id));
  expect(await store.conflicts.get(item.id)).toStrictEqual({
    id: item.id,
    local: local.item,
    remote: unrelated,
    version: 2,
  });
  expect(v.parse(itemSchema, await decryptItem(key, local.item)).title).toBe("local draft");
  expect(v.parse(itemSchema, await decryptItem(key, unrelated)).title).toBe("remote");
  expect(await store.revisions.get(unrelated.revisionId)).toMatchObject({ version: 2 });
  expect(await store.queue.count()).toBe(1);
});

it("retries a multi-page move without losing a remote body or committing a partial reorder", async () => {
  const vault = initial.bundle.vaults[0];
  const key = vaultKey(vault.id);
  const a = { ...createItem(), id: "00000000-0000-4000-8000-000000000001", order: 0 };
  const b = { ...createItem(), id: "00000000-0000-4000-8000-000000000002", order: 0 };
  const c = { ...createItem(), id: "00000000-0000-4000-8000-000000000003", order: 0 };
  await save(a);
  await save(b);
  await save(c);
  const store = currentDb();
  const first = requireValue(await store.items.get(c.id));
  const base = requireValue(await store.items.get(b.id));
  await store.queue.clear();
  await store.apply(syncEvent(base.item));
  const remote = loadPage(await decryptItem(key, base.item), base.item.revisionId);
  editPage(remote, { ...readPage(remote), blocks: [paragraph("remote", "remote body")] });
  const encrypted = await encryptItem(key, vault.id, 1, b.id, snapshotPage(remote));
  remote.doc.destroy();

  const rollbackProbe = installMoveRollbackProbe(store, b.id, c.id);
  const moving = movePage(c.id, b.id, "before");
  await rollbackProbe.started;
  try {
    await store.apply(syncEvent(encrypted, 2));
    expect(await store.queue.count()).toBe(0);
    expect(await store.items.get(c.id)).toStrictEqual(first);
  } finally {
    rollbackProbe.release();
  }
  await moving;
  expect(rollbackProbe.snapshot()).toStrictEqual({ item: first, queueCount: 0 });
  const items = orderedPages(useVault.getState().items);
  expect(items.map(({ id, order }) => ({ id, order }))).toStrictEqual([
    { id: a.id, order: 0 },
    { id: c.id, order: 1 },
    { id: b.id, order: 2 },
  ]);
  const moved = requireValue(await store.items.get(b.id));
  const value = v.parse(itemSchema, await decryptItem(key, moved.item));
  expect(value.order).toBe(2);
  expect(blockText(value)).toBe("remote body");
  const queued = await store.queueByVault(vault.id);
  expect(queued.map(({ item }) => item.id).toSorted()).toStrictEqual([b.id, c.id]);
  expect(queued.find(({ item }) => item.id === b.id)?.baseVersion).toBe(2);
});

it("retains queued metadata edits when the first document read fails", async () => {
  const item = { ...createItem(), title: "original" };
  await save(item);
  const store = currentDb();
  pageDocument(item.id).doc.destroy();
  runtime.pageDocuments.delete(item.id);
  const failure = new Error("temporary read failure");
  vi.spyOn(store.items, "get").mockRejectedValueOnce(failure);

  const first = updatePage(item.id, { title: "first edit" });
  const second = updatePage(item.id, { icon: "test" });
  await Promise.all([
    expect(first).rejects.toThrow(failure.message),
    expect(second).rejects.toThrow(failure.message),
  ]);
  expect(useVault.getState().unsaved).toBe(1);
  expect(useVault.getState().saveFailed).toBe(true);

  await retryLocalSaves();

  const row = requireValue(await store.items.get(item.id));
  const persisted = v.parse(itemSchema, await decryptItem(vaultKey(), row.item));
  expect(persisted.title).toBe("first edit");
  expect(persisted.icon).toBe("test");
  expect(useVault.getState().unsaved).toBe(0);
  expect(useVault.getState().saveFailed).toBe(false);
});

it.for(["viewer", "keyPending"] as const)(
  "recovers a failed local edit into encrypted outbox after %s transition without pushing or deadlocking",
  async (transition) => {
    const personalId = requireValue(useVault.getState().workspaceId);
    const shared = {
      ...(await newWorkspace(initial.bundle, initial.keys, "Shared")),
      role: "editor" as const,
    };
    await unlockWorkspaces(initial.keys, initial.bundle, [shared]);
    const sharedKeyV1 = requireValue(initial.keys.get(shared.id));
    await currentDb().meta.put({ key: "workspaces", value: [shared] });

    const confirmedPage = { ...createItem(), title: "Confirmed server snapshot" };
    const confirmedCipher = await encryptItem(
      sharedKeyV1,
      shared.id,
      1,
      confirmedPage.id,
      confirmedPage,
    );
    await currentDb().apply(syncEvent(confirmedCipher, 1, 1));
    await switchWorkspace(shared.id);

    vi.spyOn(currentDb(), "save").mockRejectedValueOnce(
      new DOMException("full", "QuotaExceededError"),
    );
    await expect(
      updatePage(confirmedPage.id, { title: "Pre-downgrade offline draft" }),
    ).rejects.toThrow("full");
    expect(useVault.getState()).toMatchObject({ unsaved: 1, saveFailed: true });

    const pushed: unknown[] = [];
    const remoteWorkspace = buildDowngradedWorkspace(shared, transition);
    vi.stubGlobal(
      "fetch",
      createDowngradedWorkspaceFetch(remoteWorkspace, pushed, [syncEvent(confirmedCipher, 1, 1)]),
    );
    useVault.setState({ session: testSession() });
    await syncNow();

    expect(useVault.getState()).toMatchObject({ unsaved: 1, saveFailed: true });
    await retryLocalSaves();

    expect(useVault.getState()).toMatchObject({
      unsaved: 0,
      saveFailed: false,
      selected: confirmedPage.id,
    });
    expect(useVault.getState().items.find(({ id }) => id === confirmedPage.id)?.title).toBe(
      "Confirmed server snapshot",
    );
    expect(pushed).toStrictEqual([]);

    const queued = await currentDb().queueByVault(shared.id);
    expect(queued).toHaveLength(1);
    expect(queued[0].item.keyVersion).toBe(1);
    expect(v.parse(itemSchema, await decryptItem(sharedKeyV1, queued[0].item)).title).toBe(
      "Pre-downgrade offline draft",
    );

    await switchWorkspace(personalId);
    expect(useVault.getState().workspaceId).toBe(personalId);
  },
);

it("keeps cached shared pages readable when an editor workspace enters keyPending and tracks interrupted attachments in pending", async () => {
  const shared = {
    ...(await newWorkspace(initial.bundle, initial.keys, "Team")),
    role: "editor" as const,
  };
  await unlockWorkspaces(initial.keys, initial.bundle, [shared]);
  const sharedKey = requireValue(initial.keys.get(shared.id));
  await currentDb().meta.put({ key: "workspaces", value: [shared] });
  const item = { ...createItem(), title: "Cached confirmed note" };
  const second = { ...createItem(), title: "Second note" };
  const confirmed = await encryptItem(sharedKey, shared.id, 1, item.id, item);
  const confirmedSecond = await encryptItem(sharedKey, shared.id, 1, second.id, second);
  await currentDb().apply(syncEvent(confirmed, 1, 1));
  await currentDb().apply(syncEvent(confirmedSecond, 2, 2));
  await switchWorkspace(shared.id);
  useVault.setState({ selected: item.id });
  const doc = await ensurePageDocument(item.id);

  const table = currentDb().attachments;
  const switchSelection = () => {
    useVault.setState({ selected: second.id });
  };
  table.hook("creating", switchSelection);
  try {
    await expect(uploadAttachment(new File(["bytes"], "note.txt"), doc)).rejects.toThrow(
      "対象のページが変更されました",
    );
  } finally {
    table.hook("creating").unsubscribe(switchSelection);
  }
  expect(useVault.getState().pending).toBe(1);

  vi.stubGlobal(
    "fetch",
    createDowngradedWorkspaceFetch(
      { ...shared, access: undefined, grantRequired: true, keyVersion: 2 },
      [],
      [],
    ),
  );
  useVault.setState({ session: testSession(), selected: item.id });
  await syncNow();

  expect(useVault.getState().workspaces.find(({ id }) => id === shared.id)?.keyPending).toBe(true);
  expect(useVault.getState().items.map(({ title }) => title)).toContain("Cached confirmed note");
  expect(useVault.getState().selected).toBe(item.id);
});

it.for([
  { target: "second child", selectId: (_parentId: string, secondId: string) => secondId },
  { target: "parent", selectId: (parentId: string) => parentId },
])("retries the entire deletion after a failure saving the $target", async ({ selectId }) => {
  const store = currentDb();
  const parent = createItem();
  const first = { ...createItem(parent.id), blocks: [paragraph("p1", "keep this body")] };
  const second = createItem(parent.id);
  for (const item of [parent, first, second]) await save(item);
  await store.queue.clear();
  const snapshot = async () => ({
    items: await store.items.toArray(),
    queue: await store.queue.toArray(),
    revisions: await store.revisions.toArray(),
    conflicts: await store.conflicts.toArray(),
  });
  const before = await snapshot();
  const fail = createFailOnItemHook(selectId(parent.id, second.id));
  store.queue.hook("creating", fail);
  try {
    await expect(remove(parent)).rejects.toThrow("disk full");
  } finally {
    store.queue.hook("creating").unsubscribe(fail);
  }
  expect(await snapshot()).toStrictEqual(before);
  expect(useVault.getState()).toMatchObject({ unsaved: 3, saveFailed: true });
  await expect(updatePage(first.id, { title: "edited after failure" })).rejects.toThrow("再試行");
  expect(await snapshot()).toStrictEqual(before);
  await retryLocalSaves();
  expect(useVault.getState()).toMatchObject({
    unsaved: 0,
    saveFailed: false,
    selected: first.id,
  });
  expect((await store.items.get(parent.id))?.item.deleted).toBe(true);
  expect(await store.queue.count()).toBe(3);
  const firstRow = requireValue(await store.items.get(first.id));
  const firstValue = v.parse(itemSchema, await decryptItem(vaultKey(), firstRow.item));
  expect(firstValue.parentId).toBeNull();
  expect(firstValue.title).toBe("edited after failure");
  expect(blockText(firstValue)).toBe("keep this body");
  const secondRow = requireValue(await store.items.get(second.id));
  const secondValue = v.parse(itemSchema, await decryptItem(vaultKey(), secondRow.item));
  expect(secondValue.parentId).toBeNull();
});

function createSequentialSyncFetch(
  events: SyncEvent[],
  versionChecks: { baseVersion: number; expected: number }[],
) {
  return vi.fn(async (path: string, init?: RequestInit) => {
    if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
    if (path === "/api/workspaces") return Response.json([]);
    if (path === "/api/sync" && init?.method === "POST") {
      const mutation = v.parse(mutationSchema, jsonBody(init));
      const version = events.at(-1)?.version ?? 0;
      versionChecks.push({ baseVersion: mutation.baseVersion, expected: version });
      const event = syncEvent(mutation.item, version + 1, events.length + 1);
      events.push(event);
      return Response.json(event);
    }
    return syncPullResponse(path, events);
  });
}

function installMoveRollbackProbe(
  store: ReturnType<typeof currentDb>,
  blockId: string,
  checkId: string,
) {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const originalEncrypt = crypto.subtle.encrypt.bind(crypto.subtle);
  let blocked = false;
  let checkedSnapshot: { item: unknown; queueCount: number } | undefined;
  const encrypt = vi.spyOn(crypto.subtle, "encrypt").mockImplementation(async (...args) => {
    const [algorithm] = args;
    const aad =
      typeof algorithm !== "string" &&
      "additionalData" in algorithm &&
      algorithm.additionalData instanceof Uint8Array
        ? new TextDecoder().decode(algorithm.additionalData)
        : "";
    if (!blocked && aad.includes(blockId)) {
      blocked = true;
      started.resolve();
      await release.promise;
    } else if (blocked && !checkedSnapshot && aad.includes(checkId)) {
      checkedSnapshot = {
        item: await store.items.get(checkId),
        queueCount: await store.queue.count(),
      };
      encrypt.mockRestore();
    }
    return originalEncrypt(...args);
  });
  return {
    started: started.promise,
    release: () => release.resolve(),
    snapshot: () => checkedSnapshot,
  };
}

function buildDowngradedWorkspace<T extends Record<string, unknown>>(
  shared: T,
  transition: "viewer" | "keyPending",
) {
  return transition === "viewer"
    ? { ...shared, role: "viewer" as const }
    : {
        ...shared,
        access: undefined,
        grantRequired: true,
        keyVersion: 2,
      };
}

function createDowngradedWorkspaceFetch(
  remoteWorkspace: unknown,
  pushed: unknown[],
  events: SyncEvent[],
) {
  return routeFetch(
    {
      "/api/keys": () => Response.json({ bundle: initial.bundle, version: 1 }),
      "/api/workspaces": () => Response.json([remoteWorkspace]),
      "POST /api/sync": (_path, init) => {
        pushed.push(jsonBody(init));
        return Response.json({}, { status: 403 });
      },
    },
    (url) =>
      url.includes("/grant")
        ? Response.json({ error: "NOT_READY" }, { status: 404 })
        : syncPullResponse(url, events),
  );
}

function createFailOnItemHook(failId: string) {
  return (_key: unknown, row: { item: { id: string } }) => {
    if (row.item.id === failId) throw new Error("disk full");
  };
}
