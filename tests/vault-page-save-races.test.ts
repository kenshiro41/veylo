import * as v from "valibot";
import { expect, it, vi } from "vite-plus/test";
import {
  editPage,
  loadPage,
  prepareBody,
  readPage,
  snapshotPage,
} from "@/application/pages/page-crdt.client";
import { movePage, pageDocument, save, syncNow, useVault } from "@/application/vault.client";
import { createItem, itemSchema, orderedPages } from "../packages/core/src/index";
import { decryptItem, encryptItem } from "../packages/crypto/src/index";
import {
  type KeyBundle,
  type SyncEvent,
  mutationSchema,
  recordSchema,
} from "../packages/shared/src/index";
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

function installCasMock(
  events: SyncEvent[],
  options: { shouldDrop?: () => boolean; bundle?: KeyBundle; bundleVersion?: number } = {},
) {
  let postAttempts = 0;
  const handlePost = (init?: RequestInit) => {
    postAttempts++;
    const mutation = v.parse(mutationSchema, jsonBody(init));
    const existing = events.find((e) => e.mutationId === mutation.id);
    const head = events.at(-1);
    const headVersion = head ? head.version : 0;
    if (!existing && headVersion !== mutation.baseVersion) {
      return Response.json(
        { item: requireValue(head).item, version: headVersion },
        { status: 409 },
      );
    }
    const event = existing ?? syncEvent(mutation.item, mutation.baseVersion + 1, events.length + 1);
    if (!existing) events.push(event);
    if (options.shouldDrop?.()) throw new TypeError("Simulated network drop after commit");
    return Response.json(event);
  };
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      if (path === "/api/keys") {
        return Promise.resolve(
          Response.json({
            bundle: options.bundle ?? initial.bundle,
            version: options.bundleVersion ?? 1,
          }),
        );
      }
      if (path === "/api/workspaces") return Promise.resolve(Response.json([]));
      if (path === "/api/sync" && init?.method === "POST") return Promise.resolve(handlePost(init));
      return Promise.resolve(syncPullResponse(path, events));
    }),
  );
  return () => postAttempts;
}

it("keeps remote additions across two queued local body snapshots", async () => {
  const vault = initial.bundle.vaults[0];
  const key = vaultKey(vault.id);
  const item = { ...createItem(), blocks: [paragraph("p1", "base")] };
  await save(item);
  prepareBody(pageDocument(item.id));
  await save(item);
  const events: SyncEvent[] = [];
  installCasMock(events);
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
  expect(persisted.blocks.map((block) => v.parse(recordSchema, block).id).sort()).toEqual([
    "local",
    "p1",
    "remote",
    "second",
  ]);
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
  const base = requireValue(await store.items.get(c.id));
  await store.queue.clear();
  await store.apply(syncEvent(base.item));
  const remote = loadPage(await decryptItem(key, base.item), base.item.revisionId);
  editPage(remote, { ...readPage(remote), blocks: [paragraph("remote", "remote body")] });
  const encrypted = await encryptItem(key, vault.id, 1, c.id, snapshotPage(remote));
  remote.doc.destroy();

  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const originalEncrypt = crypto.subtle.encrypt.bind(crypto.subtle);
  vi.spyOn(crypto.subtle, "encrypt").mockImplementationOnce(async (...args) => {
    started.resolve();
    await release.promise;
    return originalEncrypt(...args);
  });
  const moving = movePage(c.id, b.id, "before");
  await started.promise;
  try {
    await store.apply(syncEvent(encrypted, 2));
    expect(await store.queue.count()).toBe(0);
    expect(requireValue(await store.items.get(b.id)).item.revisionId).not.toBe(
      encrypted.revisionId,
    );
  } finally {
    release.resolve();
  }
  await moving;
  const items = orderedPages(useVault.getState().items);
  expect(items.map(({ id, order }) => ({ id, order }))).toEqual([
    { id: a.id, order: 0 },
    { id: c.id, order: 1 },
    { id: b.id, order: 2 },
  ]);
  const moved = requireValue(await store.items.get(c.id));
  const value = v.parse(itemSchema, await decryptItem(key, moved.item));
  expect(value.order).toBe(1);
  expect(blockText(value)).toBe("remote body");
  const queued = await store.queueByVault(vault.id);
  expect(queued.map(({ item }) => item.id).sort()).toEqual([b.id, c.id].sort());
  expect(queued.find(({ item }) => item.id === c.id)?.baseVersion).toBe(2);
});
