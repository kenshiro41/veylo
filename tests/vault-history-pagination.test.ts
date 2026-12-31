import * as v from "valibot";
import { assert, expect, it, vi } from "vite-plus/test";
import {
  editPage,
  readPage,
  snapshotPage,
  clonePage,
  prepareBody,
} from "@/application/pages/page-crdt.client";
import {
  history,
  ensurePageDocument,
  lockVault,
  openVault,
  resolve,
  restoreRevision,
  retryLocalSaves,
  markPageDirty,
  updatePage,
  save,
  syncNow,
  useVault,
} from "@/application/vault.client";
import { ApiError } from "../packages/api-client/src/index";
import { createItem, itemSchema } from "../packages/core/src/index";
import { decryptItem, encryptItem } from "../packages/crypto/src/index";
import { mutationSchema, type Mutation, type SyncEvent } from "../packages/shared/src/index";
import { withHistoryOrder } from "../packages/storage/src/index";
import { synchronize } from "../packages/sync/src/index";
import { syncEvent, syncPullResponse } from "./fixtures/encrypted";
import { jsonBody, routeFetch } from "./fixtures/http";
import { requireValue } from "./fixtures/required";
import { testSession } from "./fixtures/session";
import { currentDb, initial, registerFixtureHooks } from "./vault.fixture";

registerFixtureHooks();

const failAutomaticMerge = () => {
  throw new Error("disk full during automatic merge");
};

it("paginates mixed confirmed, local, and legacy history in order and decrypts only the requested page", async () => {
  const item = createItem();
  const vault = initial.bundle.vaults[0];
  const key = requireValue(initial.keys.get(vault.id));
  const clock = vi.spyOn(Date, "now");

  // Legacy rows without version/baseVersion/localOrder rely on updatedAt fallback.
  clock.mockReturnValue(100);
  const legacyOld = await encryptItem(key, vault.id, 1, item.id, { ...item, title: "legacy-1" });
  clock.mockReturnValue(250);
  const legacyNew = await encryptItem(key, vault.id, 1, item.id, { ...item, title: "legacy-2" });
  await currentDb().revisions.bulkPut([
    withHistoryOrder({ id: legacyOld.revisionId, itemId: item.id, item: legacyOld }),
    withHistoryOrder({ id: legacyNew.revisionId, itemId: item.id, item: legacyNew }),
  ]);

  // Confirmed remote revisions v1..v3 (with backwards timestamps).
  for (const version of [1, 2, 3]) {
    clock.mockReturnValue(1000 - version * 10);
    const remote = await encryptItem(key, vault.id, 1, item.id, {
      ...item,
      title: `confirmed-v${version}`,
    });
    await currentDb().apply(syncEvent(remote, version));
  }

  // Local pending saves on top of v3 (with backwards timestamps).
  for (const index of [1, 2, 3]) {
    clock.mockReturnValue(50 - index);
    await save({ ...item, title: `draft-${index}` });
  }

  const decryptSpy = vi.spyOn(crypto.subtle, "decrypt");
  try {
    const page1 = await history(item.id, { limit: 3 });
    expect(page1.hasMore).toBe(true);
    expect(page1.reset).toBe(false);
    expect(page1.nextCursor).not.toBeNull();
    expect(page1.items.map((entry) => entry.item.title)).toStrictEqual([
      "draft-3",
      "draft-2",
      "draft-1",
    ]);
    // Each revision decrypts wrappedKey + content = 2 calls => 3 revisions = 6 calls.
    expect(decryptSpy).toHaveBeenCalledTimes(6);

    decryptSpy.mockClear();
    const page2 = await history(item.id, { limit: 3, cursor: requireValue(page1.nextCursor) });
    expect(page2.hasMore).toBe(true);
    expect(page2.reset).toBe(false);
    expect(page2.items.map((entry) => entry.item.title)).toStrictEqual([
      "confirmed-v3",
      "confirmed-v2",
      "confirmed-v1",
    ]);
    expect(decryptSpy).toHaveBeenCalledTimes(6);

    decryptSpy.mockClear();
    const page3 = await history(item.id, { limit: 3, cursor: requireValue(page2.nextCursor) });
    expect(page3.hasMore).toBe(false);
    expect(page3.reset).toBe(false);
    expect(page3.nextCursor).toBeNull();
    expect(page3.items.map((entry) => entry.item.title)).toStrictEqual(["legacy-2", "legacy-1"]);
    expect(decryptSpy).toHaveBeenCalledTimes(4);

    // Restoring an older entry from page 2 creates a new newest revision with its content.
    const restoredTarget = requireValue(page2.items[1]);
    await save(restoredTarget.item);
    const afterRestore = await history(item.id, { limit: 2 });
    expect(afterRestore.items.map((entry) => entry.item.title)).toStrictEqual([
      "confirmed-v2",
      "draft-3",
    ]);
  } finally {
    decryptSpy.mockRestore();
  }
});

it("maintains paged history order across offline edits, restart, ACK with in-flight saves, and conflict resolution", async () => {
  const item = createItem();
  const clock = vi.spyOn(Date, "now");
  clock.mockReturnValue(300);
  await save({ ...item, title: "offline-1" });
  clock.mockReturnValue(200);
  await save({ ...item, title: "offline-2" });

  // Simulate app restart (lock, close/reopen IDB, unlock).
  await lockVault();
  currentDb().close();
  await currentDb().open();
  await openVault(initial.recoveryKey);

  clock.mockReturnValue(100);
  await save({ ...item, title: "offline-3" });

  // Synchronize with an in-flight local edit occurring during push.
  const transport = createInFlightSaveTransport(item, clock);
  await synchronize(currentDb(), transport);
  await synchronize(currentDb(), transport);

  const firstPage = await history(item.id, { limit: 2 });
  expect(firstPage.hasMore).toBe(true);
  expect(firstPage.items.map((entry) => entry.item.title)).toStrictEqual([
    "in-flight-4",
    "offline-3",
  ]);
  const secondPage = await history(item.id, {
    limit: 2,
    cursor: requireValue(firstPage.nextCursor),
  });
  expect(secondPage.hasMore).toBe(false);
  expect(secondPage.items.map((entry) => entry.item.title)).toStrictEqual([
    "offline-2",
    "offline-1",
  ]);

  // Introduce a conflict on top of v2 and resolve keeping local.
  const vault = initial.bundle.vaults[0];
  const key = requireValue(initial.keys.get(vault.id));
  await save({ ...item, title: "local-conflict-branch" });
  const remote = await encryptItem(key, vault.id, 1, item.id, {
    ...item,
    title: "remote-conflict-branch",
  });
  await currentDb().apply(syncEvent(remote, 3));
  await resolve(item.id, "local");

  const postConflict = await history(item.id, { limit: 3 });
  expect(postConflict.items.map((entry) => entry.item.title)).toStrictEqual([
    "local-conflict-branch",
    "remote-conflict-branch",
    "local-conflict-branch",
  ]);
});

it("detects stale cursor and resets pagination without losing revisions when an ACK reorders history mid-paging", async () => {
  const item = createItem();
  await save({ ...item, title: "rev-A" });

  let pushStarted!: () => void;
  const started = new Promise<void>((resolveStarted) => {
    pushStarted = resolveStarted;
  });
  let releaseAck!: () => void;
  const ackGate = new Promise<void>((resolveGate) => {
    releaseAck = resolveGate;
  });

  const transport = createGatedAckTransport(pushStarted, ackGate);

  // Hold push of rev-A in flight while saving rev-B and rev-C.
  const syncing = synchronize(currentDb(), transport);
  await started;
  await save({ ...item, title: "rev-B" });
  await save({ ...item, title: "rev-C" });

  // Read page 1 (limit=1) before ACK completes -> gets rev-C with epoch 0 cursor.
  const page1 = await history(item.id, { limit: 1 });
  expect(page1.reset).toBe(false);
  expect(page1.hasMore).toBe(true);
  expect(page1.items.map((entry) => entry.item.title)).toStrictEqual(["rev-C"]);
  const staleCursor = requireValue(page1.nextCursor);

  // Release ACK for rev-A (version=1), rebasing rev-B and rev-C to baseVersion=1.
  releaseAck();
  await syncing;

  // Requesting the next page with the stale cursor resets to page 1 under the new epoch.
  const afterAck1 = await history(item.id, { limit: 1, cursor: staleCursor });
  expect(afterAck1.reset).toBe(true);
  expect(afterAck1.hasMore).toBe(true);
  expect(afterAck1.items.map((entry) => entry.item.title)).toStrictEqual(["rev-C"]);

  const afterAck2 = await history(item.id, {
    limit: 1,
    cursor: requireValue(afterAck1.nextCursor),
  });
  expect(afterAck2.reset).toBe(false);
  expect(afterAck2.hasMore).toBe(true);
  expect(afterAck2.items.map((entry) => entry.item.title)).toStrictEqual(["rev-B"]);

  const afterAck3 = await history(item.id, {
    limit: 1,
    cursor: requireValue(afterAck2.nextCursor),
  });
  expect(afterAck3.reset).toBe(false);
  expect(afterAck3.hasMore).toBe(false);
  expect(afterAck3.items.map((entry) => entry.item.title)).toStrictEqual(["rev-A"]);
});

it("discards in-flight paginated history results when locked during IDB read or decryption", async () => {
  const item = createItem();
  for (let i = 1; i <= 4; i++) {
    await save({ ...item, title: `rev-${i}` });
  }
  const page1 = await history(item.id, { limit: 2 });
  expect(page1.hasMore).toBe(true);
  const cursor = requireValue(page1.nextCursor);

  // Case 1: Locked while IDB revisionsPage is pending.
  let releaseRead!: () => void;
  const readGate = new Promise<void>((resolveGate) => {
    releaseRead = resolveGate;
  });
  const origPage = currentDb().revisionsPage.bind(currentDb());
  const readSpy = vi.spyOn(currentDb(), "revisionsPage").mockImplementationOnce(async (...args) => {
    const result = await origPage(...args);
    await readGate;
    return result;
  });
  const decryptSpy = vi.spyOn(crypto.subtle, "decrypt");
  const pendingRead = history(item.id, { limit: 2, cursor }).then(
    () => null,
    (error: unknown) => error,
  );
  try {
    await expect.poll(() => readSpy.mock.calls.length).toBe(1);
    await lockVault();
  } finally {
    releaseRead();
    readSpy.mockRestore();
  }
  expect(await pendingRead).toBeInstanceOf(Error);
  expect(decryptSpy).not.toHaveBeenCalled();
  decryptSpy.mockRestore();

  // Case 2: Locked mid-decryption of page 2.
  await openVault(initial.recoveryKey);
  let releaseDecrypt!: () => void;
  const decryptGate = new Promise<void>((resolveGate) => {
    releaseDecrypt = resolveGate;
  });
  const midGate = pauseFirstDecrypt(decryptGate);
  const pendingDecrypt = history(item.id, { limit: 2, cursor }).then(
    () => null,
    (error: unknown) => error,
  );
  try {
    await expect.poll(midGate.isStopped).toBe(true);
    await lockVault();
  } finally {
    releaseDecrypt();
    midGate.restore();
  }
  expect(await pendingDecrypt).toBeInstanceOf(Error);
});

it("resets stale history cursor and preserves localOrder/baseVersion when manual conflict resolution confirms an existing draft after lost ACK", async () => {
  const item = createItem();
  await save({ ...item, title: "draft-A" });
  const revA = requireValue(await currentDb().items.get(item.id)).item;
  await save({ ...item, title: "draft-B" });

  // Simulate lost ACK for draft-A: pushing draft-B receives 409 with remote = draft-A (v1).
  const transport = {
    async push() {
      throw new ApiError(409, { item: revA, version: 1 });
    },
  };
  await synchronize(currentDb(), transport);
  expect(await currentDb().conflicts.get(item.id)).toBeDefined();

  // Read page 1 before conflict resolution -> gets draft-B with epoch 0 cursor.
  const page1 = await history(item.id, { limit: 1 });
  expect(page1.reset).toBe(false);
  expect(page1.hasMore).toBe(true);
  expect(page1.items.map((entry) => entry.item.title)).toStrictEqual(["draft-B"]);
  const staleCursor = requireValue(page1.nextCursor);

  // Manual conflict resolution confirms draft-A at version=1 (moving it above staleCursor).
  await resolve(item.id, "remote");

  const confirmedA = await currentDb().revisions.get(revA.revisionId);
  expect(confirmedA).toMatchObject({ version: 1, baseVersion: 0, localOrder: 1 });

  // Next page with stale cursor must reset so draft-A is never lost.
  const after1 = await history(item.id, { limit: 1, cursor: staleCursor });
  expect(after1.reset).toBe(true);
  expect(after1.hasMore).toBe(true);
  expect(after1.items.map((entry) => entry.item.title)).toStrictEqual(["draft-A"]);

  const after2 = await history(item.id, { limit: 1, cursor: requireValue(after1.nextCursor) });
  expect(after2.reset).toBe(false);
  expect(after2.hasMore).toBe(false);
  expect(after2.items.map((entry) => entry.item.title)).toStrictEqual(["draft-B"]);
});

it("resets stale history cursor and preserves localOrder/baseVersion when production automatic conflict merge confirms an existing draft", async () => {
  const item = createItem();
  await save({ ...item, title: "draft-A" });
  const revA = requireValue(await currentDb().items.get(item.id)).item;
  await save({ ...item, title: "draft-B" });

  // Read page 1 before automatic merge -> gets draft-B with epoch 0 cursor.
  const page1 = await history(item.id, { limit: 1 });
  expect(page1.reset).toBe(false);
  expect(page1.items.map((entry) => entry.item.title)).toStrictEqual(["draft-B"]);
  const staleCursor = requireValue(page1.nextCursor);

  // Trigger real production syncNow() -> 409 with remote = existing draft-A (v1) -> mergeConflict -> saveMergedConflict.
  // Fail the retry push (baseVersion=1) with 503 so acknowledge() never runs and epoch bump comes strictly from saveMergedConflict.
  const onlineSpy = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  useVault.setState({ session: testSession() });
  const pushState = { count: 0 };
  vi.stubGlobal("fetch", createConflictThen503Fetch(revA, pushState));
  try {
    await expect(syncNow()).rejects.toThrow(expect.objectContaining({ code: "temporary" }));
  } finally {
    onlineSpy.mockRestore();
  }

  expect(pushState.count).toBe(2);
  expect(await currentDb().conflicts.count()).toBe(0);
  expect(await currentDb().revisions.get(revA.revisionId)).toMatchObject({
    version: 1,
    baseVersion: 0,
    localOrder: 1,
  });

  // Walk all pages starting from the stale cursor: page 1 resets and every revision is reachable without loss.
  const reset1 = await history(item.id, { limit: 1, cursor: staleCursor });
  expect(reset1.reset).toBe(true);
  expect(reset1.hasMore).toBe(true);
  expect(reset1.items[0].item.title).toBe("draft-B");

  const reset2 = await history(item.id, { limit: 1, cursor: requireValue(reset1.nextCursor) });
  expect(reset2.reset).toBe(false);
  expect(reset2.hasMore).toBe(true);
  expect(reset2.items[0].id).toBe(revA.revisionId);
  expect(reset2.items[0].item.title).toBe("draft-A");

  const reset3 = await history(item.id, { limit: 1, cursor: requireValue(reset2.nextCursor) });
  expect(reset3.reset).toBe(false);
  expect(reset3.hasMore).toBe(false);
  expect(reset3.items[0].item.title).toBe("draft-B");
});

it.for(["storage failure", "changed conflict"] as const)(
  "keeps live CRDT and subsequent saves unchanged on automatic merge %s",
  async (failure) => {
    const item = createItem();
    await save({ ...item, title: "Local" });
    const live = await ensurePageDocument(item.id);
    const before = snapshotPage(live);
    const branch = clonePage(live);
    const vault = initial.bundle.vaults[0];
    const key = requireValue(initial.keys.get(vault.id));
    let remote;
    try {
      const page = readPage(branch);
      editPage(branch, { ...page, title: "Remote" }, page);
      remote = await encryptItem(key, vault.id, 1, item.id, snapshotPage(branch));
    } finally {
      branch.doc.destroy();
    }
    const db = currentDb();
    const row = requireValue(await db.items.get(item.id));
    const queue = await db.queue.toArray();
    const revisions = await db.revisions.toArray();
    const conflict = { id: item.id, local: row.item, remote, version: 1 };
    await db.conflicts.put(conflict);
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    useVault.setState({ session: testSession() });
    vi.stubGlobal("fetch", createEmptyHistoryFetch());
    const newerConflict = { ...conflict, version: 2 };
    const { expectedError, expectedConflict } = setupAutoMergeFailure(
      failure,
      db,
      conflict,
      newerConflict,
    );
    try {
      await expect(syncNow()).rejects.toThrow(expectedError);
    } finally {
      db.queue.hook("creating").unsubscribe(failAutomaticMerge);
      online.mockReturnValue(false);
    }
    expect(await db.conflicts.get(item.id)).toStrictEqual(expectedConflict);
    expect(await db.items.get(item.id)).toStrictEqual(row);
    expect(await db.queue.toArray()).toStrictEqual(queue);
    expect(await db.revisions.toArray()).toStrictEqual(revisions);
    expect(await ensurePageDocument(item.id)).toBe(live);
    expect(snapshotPage(live)).toStrictEqual(before);

    await save({ ...readPage(live), title: "Next local edit" });
    const saved = requireValue((await db.queue.toArray())[0]);
    const expected = snapshotPage(live);
    expect(await decryptItem(key, saved.item)).toStrictEqual(expected);
    expect(expected.title).toBe("Next local edit");
  },
);

it("restores the selected revision into the live CRDT and encrypted storage with pending autosave", async () => {
  const { item, document, selected } = await setupRevisionRestoreCase({});
  markPageDirty(item.id);
  const autosave = startPendingAutosaveFlush(item.id, document);
  try {
    const restored = restoreRevision(selected);
    vi.advanceTimersByTime(450);
    vi.useRealTimers();
    await restored;
    const submitted = autosave.getSubmitted();
    assert(submitted, "Expected pending autosave to submit on flush");
    await submitted;
  } finally {
    autosave.cleanup();
  }
  expect(
    (await history(item.id)).items.some((entry) =>
      JSON.stringify(entry.item.blocks).includes("Unsubmitted body"),
    ),
  ).toBe(true);
  await expectRestoredRevisionPersisted(item.id, document, selected);
});

it("restores the selected revision into the live CRDT and encrypted storage with diverged document", async () => {
  const { item, document, selected } = await setupRevisionRestoreCase({
    title: "Different title",
    icon: "X",
    tags: [],
    favorite: false,
    parentId: null,
    order: 1,
  });
  await restoreRevision(selected);
  expect(readPage(document)).toStrictEqual(selected);
  await expectRestoredRevisionPersisted(item.id, document, selected);
});

it("rejects restoration after a failed preceding autosave and preserves the edit through retry", async () => {
  const item = {
    ...createItem(),
    blocks: [{ id: "paragraph", type: "paragraph", content: "Saved body" }],
  };
  await save(item);
  const live = await ensurePageDocument(item.id);
  prepareBody(live);
  await updatePage(item.id, { blocks: readPage(live).blocks });
  const selected = requireValue((await history(item.id)).items[0]).item;
  editPage(live, {
    ...selected,
    blocks: [{ id: "paragraph", type: "paragraph", content: "Pending edit" }],
  });
  const pending = readPage(live);
  markPageDirty(item.id);
  const db = currentDb();
  const original = requireValue(await db.items.get(item.id));
  const saveSpy = vi.spyOn(db, "save").mockRejectedValueOnce(new Error("disk full"));
  const flush = () => {
    updatePage(item.id, { blocks: pending.blocks }).catch(() => {});
  };
  window.addEventListener("veylo:flush", flush, { once: true });
  try {
    await expect(restoreRevision(selected)).rejects.toThrow("disk full");
    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(readPage(live)).toStrictEqual(pending);
    expect(useVault.getState().items.find((entry) => entry.id === item.id)).toStrictEqual(pending);
    expect(useVault.getState()).toMatchObject({ unsaved: 1, saveFailed: true });
    expect(await db.items.get(item.id)).toStrictEqual(original);
    await expect(restoreRevision(selected)).rejects.toThrow("disk full");
    await retryLocalSaves();
    expect(useVault.getState()).toMatchObject({ unsaved: 0, saveFailed: false });
    expect(
      (await history(item.id)).items.some((entry) =>
        JSON.stringify(entry.item.blocks).includes("Pending edit"),
      ),
    ).toBe(true);
    await restoreRevision(selected);
    expect(readPage(live)).toStrictEqual(selected);
    const row = requireValue(await db.items.get(item.id)).item;
    expect(
      v.parse(itemSchema, await decryptItem(requireValue(initial.keys.get(row.vaultId)), row)),
    ).toStrictEqual(selected);
    await lockVault();
    await openVault(initial.recoveryKey);
    expect(useVault.getState().items.find((entry) => entry.id === item.id)).toStrictEqual(selected);
  } finally {
    window.removeEventListener("veylo:flush", flush);
    saveSpy.mockRestore();
  }
});

it.for([
  {
    change: "page",
    expectedError: "対象のページが変更されました",
    interrupt: async () => {
      useVault.setState({ selected: null });
    },
    restoreState: () => {},
  },
  {
    change: "permission",
    expectedError: "このワークスペースは閲覧のみです",
    interrupt: async (before: ReturnType<typeof useVault.getState>) => {
      useVault.setState({
        workspaces: before.workspaces.map((workspace) => ({ ...workspace, role: "viewer" })),
      });
    },
    restoreState: (before: ReturnType<typeof useVault.getState>) => {
      useVault.setState({ workspaces: before.workspaces });
    },
  },
  {
    change: "lock",
    expectedError: "保管庫はロックされています",
    interrupt: async () => lockVault(),
    restoreState: () => {},
  },
  {
    change: "dirty",
    expectedError: "この端末に保存できていない変更があります",
    interrupt: async (_before: ReturnType<typeof useVault.getState>, itemId: string) => {
      markPageDirty(itemId);
    },
    restoreState: () => {},
  },
])(
  "rejects a waiting restore when its $change precondition changes",
  async ({ interrupt, restoreState, expectedError }) => {
    const item = createItem();
    await save(item);
    useVault.setState({ selected: item.id });
    const selected = requireValue((await history(item.id)).items[0]).item;
    const db = currentDb();
    const persist = db.save.bind(db);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const spy = vi.spyOn(db, "save").mockImplementationOnce(async (encrypted) => {
      started.resolve();
      await release.promise;
      return persist(encrypted);
    });
    const write = updatePage(item.id, { title: "Pending save" });
    await started.promise;
    const restore = restoreRevision(selected);
    const rejected = expect(restore).rejects.toThrow(expectedError);
    const before = useVault.getState();
    try {
      const locking = interrupt(before, item.id);
      release.resolve();
      await write;
      await rejected;
      await locking;
      expect(spy).toHaveBeenCalledTimes(1);
      const row = requireValue(await db.items.get(item.id)).item;
      expect(
        v.parse(itemSchema, await decryptItem(requireValue(initial.keys.get(row.vaultId)), row))
          .title,
      ).toBe("Pending save");
    } finally {
      release.resolve();
      restoreState(before);
      spy.mockRestore();
    }
  },
);

function createInFlightSaveTransport(
  item: ReturnType<typeof createItem>,
  clock: { mockReturnValue(value: number): unknown },
) {
  let pushes = 0;
  const events: SyncEvent[] = [];
  return {
    async push(mutation: Mutation) {
      if (++pushes === 1) {
        clock.mockReturnValue(50);
        await save({ ...item, title: "in-flight-4" });
      }
      const event = syncEvent(mutation.item, mutation.baseVersion + 1);
      events.push(event);
      return event;
    },
    async pull(cursor: number) {
      const page = events.filter((e) => e.cursor > cursor);
      return { events: page, cursor: page.at(-1)?.cursor ?? cursor, more: false };
    },
  };
}

function createGatedAckTransport(pushStarted: () => void, ackGate: Promise<void>) {
  const events: SyncEvent[] = [];
  return {
    async push(mutation: Mutation) {
      pushStarted();
      await ackGate;
      const event = syncEvent(mutation.item, mutation.baseVersion + 1);
      events.push(event);
      return event;
    },
    async pull(cursor: number) {
      const page = events.filter((e) => e.cursor > cursor);
      return { events: page, cursor: page.at(-1)?.cursor ?? cursor, more: false };
    },
  };
}

function pauseFirstDecrypt(decryptGate: Promise<void>) {
  const origDecrypt = crypto.subtle.decrypt.bind(crypto.subtle);
  let stopped = false;
  const spy = vi.spyOn(crypto.subtle, "decrypt").mockImplementation(async (...args) => {
    const bytes = await origDecrypt(...args);
    if (!stopped) {
      stopped = true;
      await decryptGate;
    }
    return bytes;
  });
  return {
    isStopped: () => stopped,
    restore: () => spy.mockRestore(),
  };
}

function createConflictThen503Fetch(revA: SyncEvent["item"], pushState: { count: number }) {
  return routeFetch(
    {
      "/api/keys": () => Response.json({ bundle: initial.bundle, version: 1 }),
      "/api/workspaces": () => Response.json([]),
      "POST /api/sync": (_path, init) => {
        pushState.count++;
        const mutation = v.parse(mutationSchema, jsonBody(init));
        if (mutation.baseVersion === 0) {
          return Response.json({ item: revA, version: 1 }, { status: 409 });
        }
        return Response.json({ error: "temporary" }, { status: 503 });
      },
    },
    (path) => syncPullResponse(path, []),
  );
}

function createEmptyHistoryFetch() {
  return routeFetch(
    {
      "/api/keys": () => Response.json({ bundle: initial.bundle, version: 1 }),
      "/api/workspaces": () => Response.json([]),
    },
    (path) => syncPullResponse(path, []),
  );
}

function setupAutoMergeFailure(
  failure: string,
  db: ReturnType<typeof currentDb>,
  conflict: Parameters<ReturnType<typeof currentDb>["conflicts"]["put"]>[0],
  newerConflict: Parameters<ReturnType<typeof currentDb>["conflicts"]["put"]>[0],
) {
  if (failure === "storage failure") {
    db.queue.hook("creating", failAutomaticMerge);
    return { expectedError: "disk full", expectedConflict: conflict };
  }
  const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
  vi.spyOn(crypto.subtle, "encrypt").mockImplementationOnce(async (...args) => {
    await db.conflicts.put(newerConflict);
    return encrypt(...args);
  });
  return { expectedError: "巻き戻し", expectedConflict: newerConflict };
}

async function setupRevisionRestoreCase(patch: Partial<ReturnType<typeof createItem>>) {
  const parent = createItem();
  await save(parent);
  const item = {
    ...createItem(parent.id),
    title: "Selected version",
    tags: ["仕事、個人"],
    favorite: true,
    order: 3,
    blocks: [{ id: "paragraph", type: "paragraph", content: "Selected body" }],
  };
  await save(item);
  const document = await ensurePageDocument(item.id);
  prepareBody(document);
  await updatePage(item.id, { blocks: readPage(document).blocks });
  const selected = requireValue((await history(item.id)).items[0]).item;
  editPage(document, {
    ...selected,
    ...patch,
    blocks: [{ id: "paragraph", type: "paragraph", content: "Unsubmitted body" }],
  });
  expect(readPage(document).blocks).not.toStrictEqual(selected.blocks);
  expect(useVault.getState().items.find((entry) => entry.id === item.id)).toStrictEqual(selected);
  return { item, document, selected };
}

function startPendingAutosaveFlush(
  itemId: string,
  document: Awaited<ReturnType<typeof ensurePageDocument>>,
) {
  let submitted: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
    submitted = updatePage(itemId, { blocks: readPage(document).blocks });
  };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  timer = setTimeout(flush, 450);
  window.addEventListener("veylo:flush", flush);
  return {
    getSubmitted: () => submitted,
    cleanup: () => {
      window.removeEventListener("veylo:flush", flush);
      if (timer !== undefined) clearTimeout(timer);
      vi.useRealTimers();
    },
  };
}

async function expectRestoredRevisionPersisted(
  itemId: string,
  document: Awaited<ReturnType<typeof ensurePageDocument>>,
  selected: ReturnType<typeof createItem>,
) {
  expect(readPage(document)).toStrictEqual(selected);
  expect(useVault.getState().items.find((entry) => entry.id === itemId)).toStrictEqual(selected);
  const encrypted = requireValue(await currentDb().items.get(itemId)).item;
  const key = requireValue(initial.keys.get(encrypted.vaultId));
  expect(v.parse(itemSchema, await decryptItem(key, encrypted))).toStrictEqual(selected);
  expect(useVault.getState().unsaved).toBe(0);
  await lockVault();
  await openVault(initial.recoveryKey);
  expect(useVault.getState().items.find((entry) => entry.id === itemId)).toStrictEqual(selected);
  expect(readPage(await ensurePageDocument(itemId))).toStrictEqual(selected);
}
