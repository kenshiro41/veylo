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
  movePage,
  pageDocument,
  retryLocalSaves,
  save,
  syncNow,
  updatePage,
  useVault,
} from "@/application/vault.client";
import { createItem, itemSchema, orderedPages } from "../packages/core/src/index";
import { decryptItem, encryptItem } from "../packages/crypto/src/index";
import { type SyncEvent, mutationSchema, recordSchema } from "../packages/shared/src/index";
import { syncEvent, syncPullResponse } from "./fixtures/encrypted";
import { jsonBody } from "./fixtures/http";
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

it("keeps remote additions across two queued local body snapshots", async () => {
  const vault = initial.bundle.vaults[0];
  const key = vaultKey(vault.id);
  const item = { ...createItem(), blocks: [paragraph("p1", "base")] };
  await save(item);
  prepareBody(pageDocument(item.id));
  await save(item);
  const events: SyncEvent[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
      if (path === "/api/workspaces") return Response.json([]);
      if (path === "/api/sync" && init?.method === "POST") {
        const mutation = v.parse(mutationSchema, jsonBody(init));
        const version = events.at(-1)?.version ?? 0;
        expect(mutation.baseVersion).toBe(version);
        const event = syncEvent(mutation.item, version + 1, events.length + 1);
        events.push(event);
        return Response.json(event);
      }
      return syncPullResponse(path, events);
    }),
  );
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
  ).toEqual(["local", "p1", "remote", "second"]);
  await syncNow();
  expect(await store.queue.count()).toBe(0);
  expect(await store.conflicts.count()).toBe(0);
  expect(events.at(-1)?.version).toBe(3);
  expect(v.parse(itemSchema, await decryptItem(key, requireValue(events.at(-1)).item))).toEqual(
    persisted,
  );
  expect(useVault.getState().items.find(({ id }) => id === item.id)).toEqual(persisted);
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
  expect(await store.conflicts.get(item.id)).toEqual({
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

  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const originalEncrypt = crypto.subtle.encrypt.bind(crypto.subtle);
  let blocked = false;
  let checkedRollback = false;
  const encrypt = vi.spyOn(crypto.subtle, "encrypt").mockImplementation(async (...args) => {
    const [algorithm] = args;
    const aad =
      typeof algorithm !== "string" &&
      "additionalData" in algorithm &&
      algorithm.additionalData instanceof Uint8Array
        ? new TextDecoder().decode(algorithm.additionalData)
        : "";
    if (!blocked && aad.includes(b.id)) {
      blocked = true;
      started.resolve();
      await release.promise;
    } else if (blocked && !checkedRollback && aad.includes(c.id)) {
      checkedRollback = true;
      expect(await store.items.get(c.id)).toEqual(first);
      expect(await store.queue.count()).toBe(0);
      encrypt.mockRestore();
    }
    return originalEncrypt(...args);
  });
  const moving = movePage(c.id, b.id, "before");
  await started.promise;
  try {
    await store.apply(syncEvent(encrypted, 2));
    expect(await store.queue.count()).toBe(0);
    expect(await store.items.get(c.id)).toEqual(first);
  } finally {
    release.resolve();
  }
  await moving;
  expect(checkedRollback).toBe(true);
  const items = orderedPages(useVault.getState().items);
  expect(items.map(({ id, order }) => ({ id, order }))).toEqual([
    { id: a.id, order: 0 },
    { id: c.id, order: 1 },
    { id: b.id, order: 2 },
  ]);
  const moved = requireValue(await store.items.get(b.id));
  const value = v.parse(itemSchema, await decryptItem(key, moved.item));
  expect(value.order).toBe(2);
  expect(blockText(value)).toBe("remote body");
  const queued = await store.queueByVault(vault.id);
  expect(queued.map(({ item }) => item.id).toSorted()).toEqual([b.id, c.id]);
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
