import * as v from "valibot";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { editPage, loadPage, snapshotPage } from "@/application/pages/page-crdt.client";
import {
  report,
  backup,
  switchWorkspace,
  lockVault,
  remove,
  restore,
  save,
  updatePage,
  watchVault,
  syncNow,
  uploadAttachment,
  useVault,
} from "@/application/vault.client";
import { createItem } from "../packages/core/src/index";
import {
  decryptItem,
  encryptAttachment,
  encryptItem,
  itemKey,
  unlockWorkspaces,
  verifyBackup,
  newWorkspace,
  rotateWorkspace,
} from "../packages/crypto/src/index";
import { type EncryptedItem, mutationSchema } from "../packages/shared/src/index";
import { syncPullResponse, syncEvent } from "./fixtures/encrypted";
import { jsonBody } from "./fixtures/http";
import { requireValue } from "./fixtures/required";
import { testSession } from "./fixtures/session";
import { currentDb, registerFixtureHooks, initial, mockApi } from "./vault.fixture";
registerFixtureHooks();
it("SA-02: preserves pending shared edits and merges a valid repair after key rotation", async () => {
  const sharedKeys = new Map(initial.keys);
  const { workspace, rotated } = await rotateTeam(sharedKeys);
  const page = { ...createItem(), title: "original" };
  const remotePage = loadPage(page, crypto.randomUUID());
  const first = await encryptItem(
    requireValue(sharedKeys.get(`${workspace.id}:1`)),
    workspace.id,
    1,
    page.id,
    snapshotPage(remotePage),
  );
  await currentDb().apply(syncEvent(first, 1, 1));
  await switchWorkspace(workspace.id);
  await save({ ...page, title: "pending local edit" });
  const before = await currentDb().items.get(page.id);
  const queued = await currentDb().queue.toArray();
  const forged = { ...first, revisionId: crypto.randomUUID() };
  const other = createItem();
  const key = requireValue(sharedKeys.get(workspace.id));
  const later = await encryptItem(key, workspace.id, 2, other.id, other);
  const events = [syncEvent(first, 1, 1), syncEvent(forged, 2, 2), syncEvent(later, 1, 3)];
  vi.stubGlobal("fetch", createSharedWorkspaceCasFetch(rotated, page.id, events));
  useVault.setState({ session: testSession() });
  try {
    await syncNow();
    expect(await currentDb().items.get(page.id)).toEqual(before);
    expect(await currentDb().queue.toArray()).toEqual(queued);
    expect((await currentDb().items.get(other.id))?.item).toEqual(later);
    editPage(remotePage, { ...page, favorite: true });
    const repaired = await encryptItem(key, workspace.id, 2, page.id, snapshotPage(remotePage));
    events.push(syncEvent(repaired, 3, 4));
    await syncNow();
    expect(await currentDb().queue.count()).toBe(0);
    expect(await currentDb().conflicts.count()).toBe(0);
    expect(useVault.getState().items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: page.id,
          title: "pending local edit",
          favorite: true,
        }) as unknown,
        other,
      ]) as unknown,
    );
    expect(await decryptItem(key, requireValue(events.at(-1)).item)).toMatchObject({
      title: "pending local edit",
      favorite: true,
    });
    expect(useVault.getState().syncStatus).toContain("未認証");
  } finally {
    remotePage.doc.destroy();
    sharedKeys.clear();
  }
});
it("SA-02: does not isolate an update or advance receipt when locking during GCM authentication", async () => {
  const vault = initial.bundle.vaults[0];
  const item = createItem();
  const first = await encryptItem(
    requireValue(initial.keys.get(vault.id)),
    vault.id,
    1,
    item.id,
    item,
  );
  const forged = { ...first, revisionId: crypto.randomUUID() };
  const events = [syncEvent(forged)];
  vi.stubGlobal("fetch", createPullOnlyFetch(events));
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
  vi.spyOn(crypto.subtle, "decrypt").mockImplementationOnce(async (...args) => {
    entered.resolve();
    await gate.promise;
    return decrypt(...args);
  });
  useVault.setState({ session: testSession() });
  const syncing = expect(syncNow()).rejects.toThrow("ロック");
  try {
    await entered.promise;
    await lockVault();
  } finally {
    gate.resolve();
    await syncing;
  }
  expect(await currentDb().items.count()).toBe(0);
  expect(await currentDb().meta.get("cursor")).toBeUndefined();
  expect(await currentDb().meta.where("key").startsWith("unverified:").count()).toBe(0);
});
it("rejects an authenticated shared page colliding with a personal page ID", async () => {
  const personal = { ...createItem(), title: "Personal page" };
  await save(personal);
  await currentDb().queue.clear();
  const before = await currentDb().items.toArray();
  const revisions = await currentDb().revisions.toArray();
  const shared = await newWorkspace(initial.bundle, initial.keys, "Team");
  const sharedKeys = new Map(initial.keys);
  await unlockWorkspaces(sharedKeys, initial.bundle, [shared]);
  await currentDb().meta.put({ key: "workspaces", value: [shared] });
  await switchWorkspace(shared.id);
  const page = loadPage({ ...personal, title: "Shared collision" }, crypto.randomUUID());
  let remote: EncryptedItem;
  try {
    remote = await encryptItem(
      requireValue(sharedKeys.get(shared.id)),
      shared.id,
      1,
      personal.id,
      snapshotPage(page),
    );
  } finally {
    page.doc.destroy();
    sharedKeys.clear();
  }
  const event = syncEvent(remote, 2);
  mockApi(createSingleEventRecoveryHandler(() => event));
  useVault.setState({ session: testSession() });
  await expect(syncNow()).rejects.toThrow("保管庫が一致しません");
  expect(await currentDb().items.toArray()).toEqual(before);
  expect(await currentDb().revisions.toArray()).toEqual(revisions);
  expect(await currentDb().conflicts.count()).toBe(0);
  expect(await currentDb().meta.get(`cursor:${shared.id}`)).toBeUndefined();
  expect(await currentDb().meta.get(`sync-head:${shared.id}`)).toBeUndefined();
  useVault.setState({ session: null });
  await switchWorkspace(initial.bundle.vaults[0].id);
  expect(useVault.getState().items).toEqual([personal]);
});
it("accepts authenticated shared CRDT updates and preserves them after a forged update", async () => {
  const shared = await newWorkspace(initial.bundle, initial.keys, "Team");
  const sharedKeys = new Map(initial.keys);
  await unlockWorkspaces(sharedKeys, initial.bundle, [shared]);
  const key = requireValue(sharedKeys.get(shared.id));
  await currentDb().meta.put({ key: "workspaces", value: [shared] });
  await switchWorkspace(shared.id);
  const item = createItem();
  await save(item);
  await currentDb().queue.clear();
  const stored = requireValue(await currentDb().items.get(item.id)).item;
  const page = loadPage(await decryptItem(key, stored), stored.revisionId);
  let remote: EncryptedItem;
  try {
    editPage(page, { ...item, title: "Shared edit" });
    remote = await encryptItem(key, shared.id, 1, item.id, snapshotPage(page));
  } finally {
    page.doc.destroy();
  }
  let event = syncEvent(remote);
  mockApi(createSingleEventRecoveryHandler(() => event));
  useVault.setState({ session: testSession() });
  await syncNow();
  expect(useVault.getState().items).toMatchObject([{ title: "Shared edit" }]);
  const before = await currentDb().items.toArray();
  const revisions = await currentDb().revisions.toArray();
  event = syncEvent({ ...remote, revisionId: crypto.randomUUID() }, 2);
  await syncNow();
  expect(await currentDb().items.toArray()).toEqual(before);
  expect(await currentDb().revisions.toArray()).toEqual(revisions);
  expect((await currentDb().meta.get(`cursor:${shared.id}`))?.value).toBe(2);
  expect(await currentDb().meta.get("cursor")).toBeUndefined();
  expect(useVault.getState().items).toMatchObject([{ title: "Shared edit" }]);
});
it("does not advance local history based on a realtime hint", async () => {
  const item = createItem();
  await save(item);
  await currentDb().queue.clear();
  const before = await currentDb().items.toArray();
  const remote = structuredClone(before[0].item);
  remote.revisionId = crypto.randomUUID();
  const receive = stubMessageSocket();
  mockApi(createEmptySyncRecoveryHandler());
  useVault.setState({ session: testSession() });
  const stop = requireValue(watchVault());
  onTestFinished(stop);
  await expect.poll(() => typeof receive()).toBe("function");
  requireValue(receive())({ data: JSON.stringify({ type: "sync", pageId: remote.id, cursor: 1 }) });
  await syncNow();
  expect(await currentDb().items.toArray()).toEqual(before);
  expect(await currentDb().revisions.count()).toBe(1);
  expect((await currentDb().meta.get("cursor"))?.value).toBe(0);
  expect(await currentDb().meta.get(`sync-head:${remote.vaultId}`)).toBeUndefined();
  expect(await currentDb().meta.get(`unverified:${remote.vaultId}:${remote.id}`)).toBeUndefined();
  expect(useVault.getState().items).toEqual([item]);
});
it("exports a complete encrypted backup and never overwrites newer edits when restoring", async () => {
  const item = createItem();
  await save(item);
  await uploadAttachment(new File(["secret bytes"], "secret.txt"), item);
  const { text } = await backup(initial.recoveryKey);
  expect(text).not.toContain("secret bytes");
  const verified = await verifyBackup(JSON.parse(text), initial.recoveryKey);
  expect(verified.backup.items).toHaveLength(1);
  expect(verified.backup.attachments).toHaveLength(1);
  await save({ ...item, title: "newer edit" });
  const newer = await currentDb().items.get(item.id);
  await restore(text, initial.recoveryKey);
  expect(await currentDb().items.get(item.id)).toEqual(newer);
  expect(useVault.getState().items[0].title).toBe("newer edit");
  expect(await currentDb().items.count()).toBe(1);
});
it("flushes pending editor changes before backup", async () => {
  await registerPendingEditorFlush();
  const { text } = await backup(initial.recoveryKey);
  const { backup: data, keys } = await verifyBackup(JSON.parse(text), initial.recoveryKey);
  expect(await decryptItem(itemKey(keys, data.items[0]), data.items[0])).toMatchObject({
    title: "Pending editor change",
  });
});
it("flushes pending editor changes before delete", async () => {
  const item = await registerPendingEditorFlush();
  await remove(item);
  const row = requireValue(await currentDb().items.get(item.id));
  expect(row.item.deleted).toBe(true);
  expect(await decryptItem(itemKey(initial.keys, row.item), row.item)).toMatchObject({
    title: "Pending editor change",
  });
});
it("downloads linked remote files before creating a complete offline backup", async () => {
  const vault = initial.bundle.vaults[0];
  const asset = await encryptAttachment(
    requireValue(initial.keys.get(vault.id)),
    vault.id,
    1,
    new TextEncoder().encode("remote PDF bytes"),
  );
  const item = {
    ...createItem(),
    blocks: [
      {
        type: "paragraph",
        content: [
          {
            type: "link",
            href: `#file=${asset.id}`,
            content: [{ type: "text", text: "manual.pdf", styles: {} }],
          },
        ],
      },
    ],
  };
  await save(item);
  const fetch = mockApi(() => asset);
  const { text } = await backup(initial.recoveryKey);
  const verified = await verifyBackup(JSON.parse(text), initial.recoveryKey);
  expect(verified.backup.attachments).toEqual([asset]);
  expect(fetch).toHaveBeenCalledWith(
    `/api/files/${asset.id}`,
    expect.objectContaining({ method: "GET" }) as unknown,
  );
});

async function rotateTeam(sharedKeys: typeof initial.keys) {
  const workspace = await newWorkspace(initial.bundle, sharedKeys, "Team");
  await unlockWorkspaces(sharedKeys, initial.bundle, [workspace]);
  const rotated = await rotateWorkspace(initial.bundle, sharedKeys, workspace);
  await unlockWorkspaces(sharedKeys, initial.bundle, [rotated]);
  await currentDb().meta.put({ key: "workspaces", value: [rotated] });
  return { workspace, rotated };
}
it("retains the encrypted outbox and retries its original ID after the hourly budget resets", async () => {
  await save(createItem());
  const queued = await currentDb().queue.toArray();
  expect(queued).toHaveLength(1);
  const history: ReturnType<typeof syncEvent>[] = [];
  const limitState = { limited: true };
  const ids: string[] = [];
  vi.stubGlobal("fetch", createRateLimitedFetch(limitState, ids, history));
  useVault.setState({ session: testSession() });
  await syncNow().catch(report);
  expect(useVault.getState().error).toContain("未送信");
  expect(await currentDb().queue.toArray()).toEqual(queued);
  limitState.limited = false;
  await syncNow();
  expect(ids).toEqual([queued[0].id, queued[0].id]);
  expect(await currentDb().queue.count()).toBe(0);
});

function createSharedWorkspaceCasFetch(
  rotated: Awaited<ReturnType<typeof rotateWorkspace>>,
  pageId: string,
  events: ReturnType<typeof syncEvent>[],
) {
  return vi.fn(async (path: string, init?: RequestInit) => {
    if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
    if (path === "/api/workspaces") return Response.json([rotated]);
    if (init?.method === "POST") {
      const mutation = v.parse(mutationSchema, jsonBody(init));
      const head = requireValue(events.filter((event) => event.item.id === pageId).at(-1));
      if (mutation.baseVersion !== head.version) {
        return Response.json({ item: head.item, version: head.version }, { status: 409 });
      }
      const event = syncEvent(mutation.item, head.version + 1, events.length + 1);
      events.push(event);
      return Response.json(event);
    }
    return syncPullResponse(path, events);
  });
}

function createPullOnlyFetch(events: ReturnType<typeof syncEvent>[]) {
  return vi.fn(async (path: string) => {
    if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
    if (path === "/api/workspaces") return Response.json([]);
    return syncPullResponse(path, events);
  });
}

function createSingleEventRecoveryHandler(getEvent: () => ReturnType<typeof syncEvent>) {
  return (path: string) => {
    if (path === "/api/keys") return { bundle: initial.bundle, version: 1 };
    const event = getEvent();
    return { events: [event], cursor: event.cursor, more: false };
  };
}

function createEmptySyncRecoveryHandler() {
  return (path: string) =>
    path === "/api/keys"
      ? { bundle: initial.bundle, version: 1 }
      : { events: [], cursor: 0, more: false };
}

function stubMessageSocket() {
  let receive: ((event: { data: string }) => void) | undefined;
  vi.stubGlobal(
    "WebSocket",
    class {
      addEventListener(type: string, handler: (event: { data: string }) => void) {
        if (type === "message") receive = handler;
      }
      close() {}
    },
  );
  return () => receive;
}

async function registerPendingEditorFlush() {
  const item = createItem();
  await save(item);
  const flush = () => {
    updatePage(item.id, { title: "Pending editor change" }).catch(report);
  };
  window.addEventListener("veylo:flush", flush, { once: true });
  onTestFinished(() => window.removeEventListener("veylo:flush", flush));
  return item;
}

function createRateLimitedFetch(
  state: { limited: boolean },
  ids: string[],
  history: ReturnType<typeof syncEvent>[],
) {
  return async (path: string, init?: RequestInit) => {
    if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
    if (path === "/api/workspaces") return Response.json([]);
    if (init?.method === "POST") {
      const change = v.parse(mutationSchema, jsonBody(init));
      ids.push(change.id);
      if (state.limited) return Response.json({ error: "WRITE_BUDGET_EXCEEDED" }, { status: 429 });
      const event = { ...syncEvent(change.item), mutationId: change.id };
      history.push(event);
      return Response.json(event);
    }
    return syncPullResponse(path, history);
  };
}
