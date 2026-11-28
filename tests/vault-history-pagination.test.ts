import { expect, it, vi } from "vite-plus/test";
import { history, lockVault, openVault, resolve, save } from "@/application/vault.client";
import { createItem } from "../packages/core/src/index";
import { encryptItem } from "../packages/crypto/src/index";
import { type Mutation, type SyncEvent } from "../packages/shared/src/index";
import { withHistoryOrder } from "../packages/storage/src/index";
import { synchronize } from "../packages/sync/src/index";
import { syncEvent } from "./fixtures/encrypted";
import { requireValue } from "./fixtures/required";
import { currentDb, initial, registerFixtureHooks } from "./vault.fixture";

registerFixtureHooks();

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
    expect(page1.items.map((entry) => entry.item.title)).toEqual(["draft-3", "draft-2", "draft-1"]);
    // Each revision decrypts wrappedKey + content = 2 calls => 3 revisions = 6 calls.
    expect(decryptSpy).toHaveBeenCalledTimes(6);

    decryptSpy.mockClear();
    const page2 = await history(item.id, { limit: 3, cursor: page1.nextCursor ?? undefined });
    expect(page2.hasMore).toBe(true);
    expect(page2.reset).toBe(false);
    expect(page2.items.map((entry) => entry.item.title)).toEqual([
      "confirmed-v3",
      "confirmed-v2",
      "confirmed-v1",
    ]);
    expect(decryptSpy).toHaveBeenCalledTimes(6);

    decryptSpy.mockClear();
    const page3 = await history(item.id, { limit: 3, cursor: page2.nextCursor ?? undefined });
    expect(page3.hasMore).toBe(false);
    expect(page3.reset).toBe(false);
    expect(page3.nextCursor).toBeNull();
    expect(page3.items.map((entry) => entry.item.title)).toEqual(["legacy-2", "legacy-1"]);
    expect(decryptSpy).toHaveBeenCalledTimes(4);

    // Restoring an older entry from page 2 creates a new newest revision with its content.
    const restoredTarget = requireValue(page2.items[1]);
    await save(restoredTarget.item);
    const afterRestore = await history(item.id, { limit: 2 });
    expect(afterRestore.items.map((entry) => entry.item.title)).toEqual([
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
  let pushes = 0;
  const events: SyncEvent[] = [];
  const transport = {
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
  await synchronize(currentDb(), transport);
  await synchronize(currentDb(), transport);

  const firstPage = await history(item.id, { limit: 2 });
  expect(firstPage.hasMore).toBe(true);
  expect(firstPage.items.map((entry) => entry.item.title)).toEqual(["in-flight-4", "offline-3"]);
  const secondPage = await history(item.id, {
    limit: 2,
    cursor: firstPage.nextCursor ?? undefined,
  });
  expect(secondPage.hasMore).toBe(false);
  expect(secondPage.items.map((entry) => entry.item.title)).toEqual(["offline-2", "offline-1"]);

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
  expect(postConflict.items.map((entry) => entry.item.title)).toEqual([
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

  const events: SyncEvent[] = [];
  const transport = {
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

  // Hold push of rev-A in flight while saving rev-B and rev-C.
  const syncing = synchronize(currentDb(), transport);
  await started;
  await save({ ...item, title: "rev-B" });
  await save({ ...item, title: "rev-C" });

  // Read page 1 (limit=1) before ACK completes -> gets rev-C with epoch 0 cursor.
  const page1 = await history(item.id, { limit: 1 });
  expect(page1.reset).toBe(false);
  expect(page1.hasMore).toBe(true);
  expect(page1.items.map((entry) => entry.item.title)).toEqual(["rev-C"]);
  const staleCursor = requireValue(page1.nextCursor);

  // Release ACK for rev-A (version=1), rebasing rev-B and rev-C to baseVersion=1.
  releaseAck();
  await syncing;

  // Requesting the next page with the stale cursor resets to page 1 under the new epoch.
  const afterAck1 = await history(item.id, { limit: 1, cursor: staleCursor });
  expect(afterAck1.reset).toBe(true);
  expect(afterAck1.hasMore).toBe(true);
  expect(afterAck1.items.map((entry) => entry.item.title)).toEqual(["rev-C"]);

  const afterAck2 = await history(item.id, {
    limit: 1,
    cursor: requireValue(afterAck1.nextCursor),
  });
  expect(afterAck2.reset).toBe(false);
  expect(afterAck2.hasMore).toBe(true);
  expect(afterAck2.items.map((entry) => entry.item.title)).toEqual(["rev-B"]);

  const afterAck3 = await history(item.id, {
    limit: 1,
    cursor: requireValue(afterAck2.nextCursor),
  });
  expect(afterAck3.reset).toBe(false);
  expect(afterAck3.hasMore).toBe(false);
  expect(afterAck3.items.map((entry) => entry.item.title)).toEqual(["rev-A"]);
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
  const origDecrypt = crypto.subtle.decrypt.bind(crypto.subtle);
  let stopped = false;
  const decryptMidSpy = vi.spyOn(crypto.subtle, "decrypt").mockImplementation(async (...args) => {
    const bytes = await origDecrypt(...args);
    if (!stopped) {
      stopped = true;
      await decryptGate;
    }
    return bytes;
  });
  const pendingDecrypt = history(item.id, { limit: 2, cursor }).then(
    () => null,
    (error: unknown) => error,
  );
  try {
    await expect.poll(() => stopped).toBe(true);
    await lockVault();
  } finally {
    releaseDecrypt();
    decryptMidSpy.mockRestore();
  }
  expect(await pendingDecrypt).toBeInstanceOf(Error);
});
