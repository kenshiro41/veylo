import * as v from "valibot";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { editPage, loadPage, snapshotPage } from "@/application/pages/page-crdt.client";
import { pqNotesKey } from "@/application/sync/pq-notes.client";
import {
  switchWorkspace,
  history,
  lockVault,
  openVault,
  save,
  watchVault,
  syncNow,
  useVault,
} from "@/application/vault.client";
import { createItem } from "../packages/core/src/index";
import {
  decryptItem,
  rotateVaultWithNewAccessKey,
  unlockWithAccessKey,
  encryptItem,
  unlockWorkspaces,
  newWorkspace,
  open,
  seal,
} from "../packages/crypto/src/index";
import {
  PQ_REVIEW,
  eventSchema,
  recordSchema,
  type EncryptedItem,
  mutationSchema,
} from "../packages/shared/src/index";
import { syncPullResponse, syncEvent } from "./fixtures/encrypted";
import { jsonBody } from "./fixtures/http";
import { requireValue } from "./fixtures/required";
import { testSession } from "./fixtures/session";
import { currentDb, registerFixtureHooks, initial, mockApi } from "./vault.fixture";
registerFixtureHooks();
it("automatically merges encrypted CRDT conflicts and retries from the remote version", async () => {
  const item = createItem();
  await save(item);
  const original = requireValue(await currentDb().items.get(item.id)).item;
  const vault = initial.bundle.vaults[0];
  const key = requireValue(initial.keys.get(vault.id));
  const remotePage = loadPage(await decryptItem(key, original), original.revisionId);
  editPage(remotePage, { ...item, favorite: true });
  let remote = await encryptItem(key, vault.id, 1, item.id, snapshotPage(remotePage));
  remotePage.doc.destroy();
  const syncState = { remote, version: 1 };
  const events = [{ item: remote, mutationId: remote.revisionId, version: 1, cursor: 1 }];
  await save({ ...item, title: "local title" });
  useVault.setState({ session: testSession() });
  vi.stubGlobal("fetch", createCasFetch(syncState, events, false));
  await syncNow();
  await expect.poll(() => useVault.getState().pending).toBe(0);
  expect(useVault.getState().items).toMatchObject([{ title: "local title", favorite: true }]);
  expect(await currentDb().conflicts.count()).toBe(0);
  expect(await decryptItem(key, syncState.remote)).toMatchObject({
    title: "local title",
    favorite: true,
    crdt: { v: 2 },
  });
  expect(JSON.stringify(await currentDb().items.toArray())).not.toContain("local title");
});
type UnauthenticChange = "ciphertext" | "document" | "vault" | "revision" | "key-generation";

async function prepareUnauthenticUpdate(change: UnauthenticChange) {
  const item = createItem();
  await save(item);
  await currentDb().queue.clear();
  const before = await currentDb().items.toArray();
  const revisions = await currentDb().revisions.toArray();
  const vault = initial.bundle.vaults[0];
  const value = await decryptItem(requireValue(initial.keys.get(vault.id)), before[0].item);
  const remote = await encryptItem(
    requireValue(initial.keys.get(vault.id)),
    vault.id,
    1,
    item.id,
    value,
  );
  if (change === "ciphertext") remote.content.data = "AAAA";
  if (change === "document") remote.id = crypto.randomUUID();
  if (change === "vault") remote.vaultId = crypto.randomUUID();
  if (change === "revision") remote.revisionId = crypto.randomUUID();
  if (change === "key-generation") remote.keyVersion = 2;
  const event = syncEvent(remote);
  mockApi((path) =>
    path === "/api/keys"
      ? { bundle: initial.bundle, version: 1 }
      : { events: [event], cursor: event.cursor, more: false },
  );
  useVault.setState({ session: testSession() });
  return { item, before, revisions, remote, event };
}

async function expectLocalPagePreserved(
  item: ReturnType<typeof createItem>,
  before: Awaited<ReturnType<ReturnType<typeof currentDb>["items"]["toArray"]>>,
  revisions: Awaited<ReturnType<ReturnType<typeof currentDb>["revisions"]["toArray"]>>,
) {
  expect(await currentDb().items.toArray()).toStrictEqual(before);
  expect(await currentDb().revisions.toArray()).toStrictEqual(revisions);
  expect(await currentDb().conflicts.count()).toBe(0);
  expect(useVault.getState().items).toStrictEqual([item]);
  await lockVault();
  await openVault(initial.recoveryKey);
  expect(useVault.getState().items).toStrictEqual([item]);
}

it.for([
  ["vault", { message: "不正な同期イベント" }],
  ["key-generation", { code: "KEY_REFRESH_REQUIRED" }],
] as const)(
  "rejects an unauthentic %s update without advancing cursor or storing unverified entry",
  async ([change, expectedError]) => {
    const { item, before, revisions } = await prepareUnauthenticUpdate(change);
    await expect(syncNow()).rejects.toMatchObject(expectedError);
    expect(await currentDb().meta.get("cursor")).toBeUndefined();
    expect(await currentDb().meta.where("key").startsWith("unverified:").count()).toBe(0);
    await expectLocalPagePreserved(item, before, revisions);
  },
);

it.for(["ciphertext", "document", "revision"] as const)(
  "quarantines an unauthentic %s update and preserves saved CRDT data",
  async (change) => {
    const { item, before, revisions, remote, event } = await prepareUnauthenticUpdate(change);
    await syncNow();
    expect((await currentDb().meta.get("cursor"))?.value).toBe(event.cursor);
    expect(
      (await currentDb().meta.get(`unverified:${remote.vaultId}:${remote.id}`))?.value,
    ).toMatchObject({ item: remote });
    await expectLocalPagePreserved(item, before, revisions);
  },
);
const clearQueue = () => currentDb().queue.clear();
const keepQueue = async () => {};
const skipRealtime = async () => () => {};
const deliverRealtime = async (
  receive: () => ((event: { data: string }) => void) | undefined,
  pageId: string,
  cursor: number,
) => {
  const stop = requireValue(watchVault());
  await expect.poll(() => typeof receive()).toBe("function");
  requireValue(receive())({
    data: JSON.stringify({ type: "sync", pageId, cursor }),
  });
  return stop;
};

it.for([
  { channel: "pull", invalid: "crdt", prepareQueue: clearQueue, deliver: skipRealtime },
  { channel: "conflict", invalid: "crdt", prepareQueue: keepQueue, deliver: skipRealtime },
  { channel: "realtime", invalid: "crdt", prepareQueue: clearQueue, deliver: deliverRealtime },
  { channel: "pull", invalid: "payload-id", prepareQueue: clearQueue, deliver: skipRealtime },
  { channel: "pull", invalid: "tombstone", prepareQueue: clearQueue, deliver: skipRealtime },
  { channel: "pull", invalid: "schema", prepareQueue: clearQueue, deliver: skipRealtime },
  { channel: "pull", invalid: "json", prepareQueue: clearQueue, deliver: skipRealtime },
])(
  "isolates an authenticated $channel update with invalid $invalid, syncs later pages, and restores good history",
  async ({ invalid, prepareQueue, deliver }) => {
    const item = createItem();
    await save(item);
    await prepareQueue();
    const good = requireValue(await currentDb().items.get(item.id)).item;
    const vault = initial.bundle.vaults[0];
    const key = requireValue(initial.keys.get(vault.id));
    const bad = await invalidPageSnapshot(key, good, invalid);
    const otherItem = { ...createItem(), title: "healthy page" };
    const otherPage = loadPage(otherItem, otherItem.id);
    let other: EncryptedItem;
    try {
      other = await encryptItem(key, vault.id, 1, otherItem.id, snapshotPage(otherPage));
    } finally {
      otherPage.doc.destroy();
    }
    const syncState = { remote: bad, version: 1 };
    const events = [syncEvent(bad), syncEvent(other, 2)];
    const receive = stubRealtimeUpdates();
    vi.stubGlobal("fetch", createCasFetch(syncState, events, true));
    useVault.setState({ session: testSession() });
    const stop = await deliver(receive, bad.id, events[0].cursor);
    onTestFinished(stop);
    await syncNow();
    expect((await currentDb().items.get(item.id))?.item).toStrictEqual(good);
    expect(useVault.getState().items).toStrictEqual(
      expect.arrayContaining([item, otherItem]) as unknown,
    );
    expect(useVault.getState().error).toContain("隔離");
    expect((await currentDb().meta.get("cursor"))?.value).toBe(2);
    expect(await currentDb().revisions.get(bad.revisionId)).toBeUndefined();
    expect(await currentDb().conflicts.count()).toBe(0);
    expect((await history(item.id)).items.some((r) => r.id === good.revisionId)).toBe(true);
    await lockVault();
    await openVault(initial.recoveryKey);
    expect(useVault.getState().items).toStrictEqual(
      expect.arrayContaining([item, otherItem]) as unknown,
    );
    await save(
      requireValue((await history(item.id)).items.find((r) => r.id === good.revisionId)).item,
    );
    await syncNow();
    expect(await currentDb().queue.count()).toBe(0);
    expect(await decryptItem(key, syncState.remote)).toMatchObject(item);
    expect(await currentDb().meta.get(`quarantine:${vault.id}:${item.id}`)).toBeUndefined();
  },
);
it("isolates an unauthentic conflict without trusting its version or losing the pending edit", async () => {
  const item = createItem();
  await save(item);
  const before = await currentDb().items.toArray();
  const queued = await currentDb().queue.toArray();
  const remote = structuredClone(before[0].item);
  remote.revisionId = crypto.randomUUID();
  vi.stubGlobal("fetch", createForgedConflictFetch(remote));
  useVault.setState({ session: testSession() });
  await syncNow();
  expect(await currentDb().conflicts.count()).toBe(0);
  expect(await currentDb().items.toArray()).toStrictEqual(before);
  expect(await currentDb().queue.toArray()).toStrictEqual(queued);
  expect(await currentDb().revisions.count()).toBe(1);
  expect(await currentDb().meta.get(`sync-head:${remote.vaultId}`)).toBeUndefined();
  expect(
    (await currentDb().meta.get(`unverified:${remote.vaultId}:${remote.id}`))?.value,
  ).toMatchObject({
    item: remote,
  });
  expect(useVault.getState().syncStatus).toContain("未認証");
});
it.for([false, true])(
  "SA-02: isolates invalid GCM and accepts authenticated repair across a pull boundary: %s",
  async (boundary) => {
    const workspace = await newWorkspace(initial.bundle, initial.keys, "audit shared workspace");
    await currentDb().meta.put({ key: "workspaces", value: [workspace] });
    await lockVault();
    await openVault(initial.recoveryKey);
    await switchWorkspace(workspace.id);
    const sharedKeys = new Map(initial.keys);
    await unlockWorkspaces(sharedKeys, initial.bundle, [workspace]);
    const key = requireValue(sharedKeys.get(workspace.id));
    const page = { ...createItem(), title: "good shared page" };
    const first = await encryptItem(key, workspace.id, 1, page.id, page);
    const forged = { ...first, revisionId: crypto.randomUUID() };
    const laterPage = { ...createItem(), title: "unrelated later page" };
    const later = await encryptItem(key, workspace.id, 1, laterPage.id, laterPage);
    const events = [syncEvent(first, 1, 1), syncEvent(forged, 999, 2), syncEvent(later, 1, 3)];
    mockApi(createPagedSyncHandler(events, boundary));
    useVault.setState({ session: testSession() });
    await syncNow();
    expect((await currentDb().items.get(first.id))?.item).toStrictEqual(first);
    expect((await currentDb().items.get(first.id))?.version).toBe(1);
    expect((await currentDb().items.get(later.id))?.item).toStrictEqual(later);
    expect(await currentDb().meta.get(`quarantine:${workspace.id}:${first.id}`)).toBeUndefined();
    expect(
      (await currentDb().meta.get(`unverified:${workspace.id}:${first.id}`))?.value,
    ).toMatchObject({
      item: forged,
    });
    expect((await currentDb().meta.get(`cursor:${workspace.id}`))?.value).toBe(3);
    expect(await currentDb().revisions.get(forged.revisionId)).toBeUndefined();
    expect(useVault.getState().error).toContain("隔離");
    expect(useVault.getState().syncStatus).toContain("未認証");
    const repaired = await encryptItem(key, workspace.id, 1, page.id, {
      ...page,
      title: "repaired",
    });
    events.push(syncEvent(repaired, 3, 4));
    await syncNow();
    expect((await currentDb().items.get(first.id))?.item).toStrictEqual(repaired);
    expect((await currentDb().items.get(first.id))?.version).toBe(3);
    expect((await currentDb().items.get(later.id))?.item).toStrictEqual(later);
    expect((await currentDb().meta.get(`cursor:${workspace.id}`))?.value).toBe(4);
    expect((await history(page.id)).items.some((r) => r.id === first.revisionId)).toBe(true);
    await lockVault();
    await openVault(initial.recoveryKey);
    await syncNow();
    expect(useVault.getState().syncStatus).toContain("未認証");
    sharedKeys.clear();
  },
);

async function invalidPageSnapshot(key: CryptoKey, good: EncryptedItem, invalid: string) {
  const value = v.parse(recordSchema, await decryptItem(key, good));
  if (invalid === "crdt") value.crdt = { ...v.parse(recordSchema, value.crdt), state: "AAAA" };
  if (invalid === "payload-id") value.id = crypto.randomUUID();
  if (invalid === "schema") value.title = 123;
  const bad = await encryptItem(
    key,
    good.vaultId,
    good.keyVersion,
    good.id,
    value,
    invalid === "tombstone",
  );
  if (invalid === "json") {
    const aad = (purpose: string) =>
      JSON.stringify([
        "veylo",
        1,
        purpose,
        bad.vaultId,
        bad.id,
        bad.revisionId,
        bad.keyVersion,
        bad.updatedAt,
        bad.deleted,
      ]);
    const raw = await open(key, bad.wrappedKey, aad("item-key"));
    try {
      const contentKey = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt"]);
      bad.content = await seal(contentKey, new TextEncoder().encode("{"), aad("content"));
    } finally {
      raw.fill(0);
    }
  }
  return bad;
}

function stubRealtimeUpdates() {
  let receive!: (event: { data: string }) => void;
  vi.stubGlobal(
    "WebSocket",
    class {
      addEventListener(type: string, handler: typeof receive) {
        if (type === "message") receive = handler;
      }
      close() {}
    },
  );
  return () => receive;
}

it.runIf(PQ_REVIEW)(
  "migrates an uncached CRDT page after reopening the committed vault",
  async () => {
    const store = currentDb();
    const { id: vaultId } = initial.bundle.vaults[0];
    const oldKey = requireValue(initial.keys.get(vaultId));
    const page = createItem();
    const doc = loadPage(page, crypto.randomUUID());
    const snapshot = snapshotPage(doc);
    doc.doc.destroy();
    const original = await encryptItem(oldKey, vaultId, 1, page.id, snapshot);
    const originalEvent = syncEvent(original);
    const events = [originalEvent];
    await lockVault();
    const next = await rotateVaultWithNewAccessKey(initial.bundle, vaultId, initial.recoveryKey);
    const key = requireValue((await unlockWithAccessKey(next.bundle, next.vakBytes)).get(vaultId));
    await store.meta.bulkPut([
      { key: "bundle", value: next.bundle },
      { key: "keyVersion", value: 2 },
      { key: pqNotesKey(vaultId), value: 2 },
    ]);
    await openVault(initial.recoveryKey);
    useVault.setState({ session: testSession() });
    vi.stubGlobal("fetch", createRotatedMigrationFetch(next.bundle, events));
    await syncNow();
    expect(events).toHaveLength(2);
    const migrated = events[1].item;
    expect(migrated.navigation).toBeDefined();
    expect(await decryptItem(key, migrated)).toStrictEqual(snapshot);
    await expect(decryptItem(oldKey, migrated)).rejects.toThrow(
      expect.objectContaining({ name: "OperationError" }),
    );
    const historical = events[0];
    expect(historical).toMatchObject({
      cursor: originalEvent.cursor,
      mutationId: originalEvent.mutationId,
      version: originalEvent.version,
      item: {
        id: original.id,
        vaultId: original.vaultId,
        revisionId: original.revisionId,
        updatedAt: original.updatedAt,
        deleted: original.deleted,
        keyVersion: 2,
      },
    });
    expect(historical.item.navigation).toBeUndefined();
    expect(historical.item.wrappedKey).not.toStrictEqual(original.wrappedKey);
    expect(historical.item.content).not.toStrictEqual(original.content);
    expect(await decryptItem(key, historical.item)).toStrictEqual(snapshot);
    await expect(decryptItem(oldKey, historical.item)).rejects.toThrow(
      expect.objectContaining({ name: "OperationError" }),
    );
    expect(await store.meta.get(pqNotesKey(vaultId))).toBeUndefined();
  },
);

function createCasFetch(
  state: { remote: EncryptedItem; version: number },
  events: ReturnType<typeof syncEvent>[],
  includeTurnstile: boolean,
) {
  return vi.fn(async (path: string, init?: RequestInit) => {
    if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
    if (path === "/api/workspaces") return Response.json([]);
    if (includeTurnstile && path === "/api/turnstile/status") return Response.json({ ok: true });
    if (path === "/api/sync") {
      const mutation = v.parse(mutationSchema, jsonBody(init));
      if (mutation.baseVersion !== state.version) {
        return Response.json({ item: state.remote, version: state.version }, { status: 409 });
      }
      state.remote = mutation.item;
      state.version++;
      const event = includeTurnstile
        ? { ...syncEvent(state.remote, events.length + 1), version: state.version }
        : {
            item: state.remote,
            mutationId: mutation.id,
            version: state.version,
            cursor: state.version,
          };
      events.push(event);
      return Response.json(event);
    }
    return syncPullResponse(path, events);
  });
}

function createForgedConflictFetch(remote: EncryptedItem) {
  return vi.fn(async (path: string) => {
    if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
    if (path === "/api/workspaces") return Response.json([]);
    if (path === "/api/sync") {
      return Response.json({ item: remote, version: 999 }, { status: 409 });
    }
    return syncPullResponse(path, [syncEvent(remote, 999)]);
  });
}

function createPagedSyncHandler(events: ReturnType<typeof syncEvent>[], boundary: boolean) {
  return (path: string) => {
    if (path === "/api/keys") return { bundle: initial.bundle, version: 1 };
    const cursor = Number(new URL(path, location.origin).searchParams.get("cursor"));
    const remaining = events.filter((event) => event.cursor > cursor);
    const candidatePage = boundary ? remaining.slice(0, 1) : remaining;
    return {
      events: candidatePage,
      cursor: candidatePage.at(-1)?.cursor ?? cursor,
      more: remaining.length > candidatePage.length,
    };
  };
}

function replaceHistoricalEvent(events: ReturnType<typeof syncEvent>[], init?: RequestInit) {
  const { event, previous } = v.parse(
    v.strictObject({
      event: eventSchema,
      previous: v.strictObject({
        keyVersion: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
        iv: v.pipe(v.string(), v.length(16)),
      }),
    }),
    jsonBody(init),
  );
  const first = events[0];
  expect(previous).toStrictEqual({
    keyVersion: first.item.keyVersion,
    iv: first.item.content.iv,
  });
  events[0] = event;
  return event.cursor;
}

function createRotatedMigrationFetch(
  bundle: typeof initial.bundle,
  events: ReturnType<typeof syncEvent>[],
) {
  return vi.fn(async (path: string, init?: RequestInit) => {
    if (path === "/api/keys") return Response.json({ bundle, version: 2 });
    if (path === "/api/workspaces") return Response.json([]);
    if (path.startsWith("/api/files?")) return Response.json([]);
    if (path === "/api/sync" && init?.method === "PUT") {
      return Response.json(replaceHistoricalEvent(events, init));
    }
    if (path === "/api/sync") {
      const mutation = v.parse(mutationSchema, jsonBody(init));
      const event = syncEvent(mutation.item, mutation.baseVersion + 1, events.length + 1);
      events.push(event);
      return Response.json(event);
    }
    return syncPullResponse(path, events);
  });
}
