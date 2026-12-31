import { prepareNotionImport } from "@/application/notion-import/notion-import.client";
import { routeApi } from "./fixtures/http";
import { notionZip } from "./fixtures/notion-export";
import { testSession } from "./fixtures/session";
const failure = () => {
  throw new Error("storage unavailable");
};
import { expect, it, vi } from "vite-plus/test";
import { editPage, loadPage, snapshotPage } from "@/application/pages/page-crdt.client";
import {
  switchWorkspace,
  history,
  importNotion,
  initialize,
  lockVault,
  markPageDirty,
  openVault,
  remove,
  save,
  updatePage,
  retryLocalSaves,
  syncNow,
  useVault,
} from "@/application/vault.client";
import { createItem } from "../packages/core/src/index";
import { decryptItem, encryptItem } from "../packages/crypto/src/index";
import { syncEvent } from "./fixtures/encrypted";
import { requireValue } from "./fixtures/required";
import { currentDb, registerFixtureHooks, initial, mockApi } from "./vault.fixture";
registerFixtureHooks();
it("keeps pages created while a synchronization refresh reads older stored rows", async () => {
  const original = createItem();
  await save(original);
  mockApi(createSimpleSyncHandler(1, { events: [], cursor: 0, more: false }));
  let release!: () => void;
  const candidateBlocked6 = new Promise<void>((candidateResolve8) => {
    release = candidateResolve8;
  });
  const readRows = currentDb().itemsByIds.bind(currentDb());
  const read = vi.spyOn(currentDb(), "itemsByIds").mockImplementationOnce((ids) =>
    readRows(ids).then(async (rows) => {
      await candidateBlocked6;
      return rows;
    }),
  );
  useVault.setState({ session: testSession() });
  const syncing = syncNow();
  await expect.poll(() => read.mock.calls.length).toBe(1);
  const added = { ...createItem(), title: "Created during refresh" };
  await save(added);
  await updatePage(original.id, { title: "Edited during refresh" });
  release();
  await syncing;
  expect(useVault.getState().items).toStrictEqual([
    { ...original, title: "Edited during refresh" },
    added,
  ]);
  expect(useVault.getState().pending).toBe(2);
});
it("coalesces concurrent initialization without relocking an open vault", async () => {
  let release!: () => void;
  const candidateBlocked7 = new Promise<void>((candidateResolve9) => {
    release = candidateResolve9;
  });
  const fetch = mockApi(async () => {
    await candidateBlocked7;
    return { approved: false, userId: initial.bundle.id };
  });
  const first = initialize();
  const second = initialize();
  await expect.poll(() => fetch.mock.calls.length).toBeGreaterThan(0);
  release();
  await Promise.all([first, second]);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(useVault.getState().phase).toBe("open");
});
it("still locks and clears decrypted state after a local write failure", async () => {
  currentDb().queue.hook("creating", failure);
  try {
    await expect(save(createItem())).rejects.toThrow("storage unavailable");
  } finally {
    currentDb().queue.hook("creating").unsubscribe(failure);
  }
  await expect(lockVault()).resolves.toBeUndefined();
  expect(useVault.getState()).toMatchObject({ phase: "locked", items: [], selected: null });
  await openVault(initial.recoveryKey);
  await save(createItem());
  expect(await currentDb().items.count()).toBe(1);
});
it("does not publish a synced state between the local commit and the outbox count", async () => {
  useVault.setState({ session: testSession(), syncStatus: "同期済み", pending: 0 });
  const gate = Promise.withResolvers<number>();
  const count = vi.spyOn(currentDb(), "pendingCount").mockReturnValueOnce(gate.promise);
  const saving = save(createItem());
  try {
    await expect.poll(() => count.mock.calls.length).toBe(1);
    expect(useVault.getState().unsaved).toBe(1);
  } finally {
    gate.resolve(1);
    await saving;
  }
  expect(useVault.getState()).toMatchObject({ unsaved: 0, pending: 1 });
});

it("does not retry a committed revision when reading the outbox count fails", async () => {
  vi.spyOn(currentDb(), "pendingCount").mockRejectedValueOnce(new Error("count failed"));
  await save(createItem());
  expect(useVault.getState()).toMatchObject({ unsaved: 0, pending: 1, saveFailed: false });
  await retryLocalSaves();
  expect(await currentDb().revisions.count()).toBe(1);
});

it("syncs each imported revision and attachment once after a failed pending count", async () => {
  const data = await prepareNotionImport(new File([new Uint8Array(notionZip())], "notion.zip"));
  const db = currentDb();
  vi.spyOn(db, "pendingCount").mockRejectedValueOnce(new Error("count failed"));
  await importNotion(data);
  const counts = { uploads: 0, pushes: 0 };
  mockApi(createImportSyncHandler(counts));
  useVault.setState({ session: testSession() });
  await syncNow();
  await syncNow();
  expect(counts.pushes).toBe(data.pages.length);
  expect(counts.uploads).toBe(data.attachments.length);
  expect(await db.items.count()).toBe(data.pages.length);
  expect(await db.revisions.count()).toBe(data.pages.length);
  expect(await db.attachments.count()).toBe(data.attachments.length);
  expect(await db.pendingCount()).toBe(0);
  expect(useVault.getState().pending).toBe(0);
});

it("keeps a newer queued edit marked unsaved after an older write commits", async () => {
  const item = createItem();
  await save(item);
  let releaseFirst!: () => void;
  let releaseSecond!: () => void;
  const firstGate = new Promise<void>((done) => {
    releaseFirst = done;
  });
  const secondGate = new Promise<void>((done) => {
    releaseSecond = done;
  });
  const persist = currentDb().save.bind(currentDb());
  const saving = vi
    .spyOn(currentDb(), "save")
    .mockImplementationOnce(async (value) => {
      await firstGate;
      await persist(value);
    })
    .mockImplementationOnce(async (value) => {
      await secondGate;
      await persist(value);
    });
  const first = updatePage(item.id, { title: "first edit" });
  const second = updatePage(item.id, { title: "second edit" });
  try {
    await expect.poll(() => saving.mock.calls.length).toBe(1);
    expect(useVault.getState()).toMatchObject({ unsaved: 1, saveFailed: false });
    releaseFirst();
    await first;
    expect(useVault.getState()).toMatchObject({ unsaved: 1 });
  } finally {
    releaseFirst();
    releaseSecond();
    await Promise.all([first, second]);
  }
  expect(useVault.getState()).toMatchObject({ unsaved: 0, saveFailed: false });
});
it("retains a save failure warning through locking and prevents switching away from unsaved edits", async () => {
  const item = createItem();
  await save(item);
  vi.spyOn(currentDb(), "save").mockRejectedValueOnce(new Error("disk full"));
  await expect(updatePage(item.id, { title: "not persisted" })).rejects.toThrow("disk full");
  expect(useVault.getState()).toMatchObject({ unsaved: 1, saveFailed: true });
  await expect(switchWorkspace(initial.bundle.vaults[0].id)).rejects.toThrow("disk full");
  expect(useVault.getState().items[0].title).toBe("not persisted");
  await lockVault();
  expect(useVault.getState()).toMatchObject({ phase: "locked", unsaved: 0 });
  expect(useVault.getState().error).toContain("保存できていない変更");
});
it("retries failed local edits while offline without requiring another edit", async () => {
  const item = createItem();
  await save(item);
  vi.spyOn(currentDb(), "save").mockRejectedValueOnce(new Error("disk full"));
  await expect(updatePage(item.id, { title: "retry this title" })).rejects.toThrow("disk full");
  await retryLocalSaves();
  expect(useVault.getState()).toMatchObject({ unsaved: 0, saveFailed: false });
  await lockVault();
  await openVault(initial.recoveryKey);
  expect(useVault.getState().items[0].title).toBe("retry this title");
});
it("retains dirty editor state when body validation rejects a write before submission", async () => {
  const item = createItem();
  await save(item);
  const saving = vi.spyOn(currentDb(), "save");
  const oversized = Array.from({ length: 10_001 }, () => ({ type: "paragraph", content: [] }));

  // BlockNote marks local edits dirty before submitting its document to updatePage.
  markPageDirty(item.id);
  await expect(updatePage(item.id, { blocks: oversized })).rejects.toThrow(
    "入力データの形式が不正です",
  );
  expect(useVault.getState()).toMatchObject({ unsaved: 1, saveFailed: true });
  expect(useVault.getState().error).toContain("入力データの形式が不正です");
  expect(saving).not.toHaveBeenCalled();

  const corrected = [{ type: "paragraph", content: "corrected body" }];
  markPageDirty(item.id);
  await updatePage(item.id, { blocks: corrected });
  expect(useVault.getState()).toMatchObject({ unsaved: 0, saveFailed: false });
  expect(saving).toHaveBeenCalledTimes(1);

  await lockVault();
  await openVault(initial.recoveryKey);
  expect(JSON.stringify(useVault.getState().items[0].blocks)).toContain("corrected body");
});
it("rejects invalid metadata on a clean page without creating unsaved edits", async () => {
  const item = createItem();
  await save(item);
  const saving = vi.spyOn(currentDb(), "save");

  await expect(updatePage(item.id, { title: "a".repeat(301) })).rejects.toThrow(
    "入力データの形式が不正です",
  );
  expect(useVault.getState()).toMatchObject({ unsaved: 0, saveFailed: false });
  expect(useVault.getState().items[0].title).toBe(item.title);
  expect(saving).not.toHaveBeenCalled();
});
it("waits for writes appended while a lock is already waiting for storage", async () => {
  const item = createItem();
  await save(item);
  let releaseFirst!: () => void;
  let releaseSecond!: () => void;
  const firstGate = new Promise<void>((done) => {
    releaseFirst = done;
  });
  const secondGate = new Promise<void>((done) => {
    releaseSecond = done;
  });
  const persist = currentDb().save.bind(currentDb());
  const saving = vi
    .spyOn(currentDb(), "save")
    .mockImplementationOnce(async (value) => {
      await firstGate;
      await persist(value);
    })
    .mockImplementationOnce(async (value) => {
      await secondGate;
      await persist(value);
    });
  const first = updatePage(item.id, { title: "first edit" });
  let locked = false;
  const locking = lockVault().then(() => {
    return (locked = true);
  });
  const second = updatePage(item.id, { title: "edit while locking" });
  try {
    await expect.poll(() => saving.mock.calls.length).toBe(1);
    releaseFirst();
    await expect.poll(() => saving.mock.calls.length).toBe(2);
    expect(locked).toBe(false);
  } finally {
    releaseFirst();
    releaseSecond();
    await Promise.all([first, second, locking]);
  }
  await openVault(initial.recoveryKey);
  expect(useVault.getState().items[0].title).toBe("edit while locking");
});
it("rejects invalid page structure before persisting or changing UI state", async () => {
  const item = createItem();
  expect(() => save({ ...item, title: "A".repeat(301) })).toThrow("入力データの形式が不正です");
  expect(() => save({ ...item, parentId: item.id })).toThrow("循環");
  expect(await currentDb().items.count()).toBe(0);
  expect(useVault.getState().items).toStrictEqual([]);
});
it("reparents children before tombstoning their parent and keeps both revisions in history", async () => {
  const parent = createItem();
  const child = createItem(parent.id);
  await save(parent);
  await save(child);
  await remove(parent);
  expect(useVault.getState().items).toStrictEqual([{ ...child, parentId: null }]);
  expect(useVault.getState().selected).toBe(child.id);
  expect((await currentDb().items.get(parent.id))?.item.deleted).toBe(true);
  expect((await history(parent.id)).items.map((row) => row.item)).toStrictEqual([parent, parent]);
  await remove({ ...child, parentId: null });
  expect(useVault.getState().selected).toBeNull();
});
it("presents a deterministic editable tree after concurrent moves create a CRDT parent cycle", async () => {
  const a = { ...createItem(), id: "00000000-0000-4000-8000-000000000001" };
  const b = { ...createItem(), id: "00000000-0000-4000-8000-000000000002" };
  await save(a);
  await save(b);
  const vault = initial.bundle.vaults[0];
  const stored = requireValue(await currentDb().items.get(b.id)).item;
  const remotePage = loadPage(
    await decryptItem(requireValue(initial.keys.get(vault.id)), stored),
    stored.revisionId,
  );
  let remote;
  try {
    editPage(remotePage, { ...b, parentId: a.id });
    remote = await encryptItem(
      requireValue(initial.keys.get(vault.id)),
      vault.id,
      1,
      b.id,
      snapshotPage(remotePage),
    );
  } finally {
    remotePage.doc.destroy();
  }
  await currentDb().queue.clear();
  await currentDb().items.update(a.id, { version: 1 });
  await currentDb().items.update(b.id, { version: 1 });
  await updatePage(a.id, { parentId: b.id });
  mockApi(
    createSimpleSyncHandler(2, {
      events: [{ item: remote, mutationId: remote.revisionId, version: 2, cursor: 2 }],
      cursor: 2,
      more: false,
    }),
  );
  useVault.setState({ session: testSession() });
  await syncNow();
  expect(useVault.getState().items.find((item) => item.id === a.id)?.parentId).toBeNull();
  expect(useVault.getState().items.find((item) => item.id === b.id)?.parentId).toBe(a.id);
  await updatePage(b.id, { title: "still editable" });
  await lockVault();
  await openVault(initial.recoveryKey);
  expect(useVault.getState().items.find((item) => item.id === a.id)?.parentId).toBeNull();
  expect(useVault.getState().items.find((item) => item.id === b.id)?.title).toBe("still editable");
});
it("keeps history newest first and returns no revisions for an unknown page", async () => {
  const item = createItem();
  vi.spyOn(Date, "now").mockReturnValue(100);
  await save(item);
  vi.spyOn(Date, "now").mockReturnValue(200);
  await save({ ...item, title: "new title" });
  const { items: entries } = await history(item.id);
  expect(entries.map((entry) => [entry.date, entry.item.title])).toStrictEqual([
    [200, "new title"],
    [100, item.title],
  ]);
  expect(new Set(entries.map((entry) => entry.id)).size).toBe(2);
  expect(await history(crypto.randomUUID())).toStrictEqual({
    items: [],
    nextCursor: null,
    hasMore: false,
    reset: false,
  });
});
it.for([100, 200])(
  "keeps offline history in save order when the clock changes to %s",
  async (time) => {
    const item = createItem();
    const clock = vi.spyOn(Date, "now").mockReturnValue(200);
    await save(item);
    clock.mockReturnValue(time);
    await save({ ...item, title: "second save" });
    await lockVault();
    currentDb().close();
    await currentDb().open();
    await openVault(initial.recoveryKey);
    clock.mockReturnValue(50);
    await save({ ...item, title: "third save" });
    expect(
      (await history(item.id)).items.map((entry) => [entry.date, entry.item.title]),
    ).toStrictEqual([
      [50, "third save"],
      [time, "second save"],
      [200, item.title],
    ]);
  },
);
it("orders remote history by acknowledged version despite a backwards clock", async () => {
  const item = createItem();
  const vault = initial.bundle.vaults[0];
  const key = requireValue(initial.keys.get(vault.id));
  const clock = vi.spyOn(Date, "now").mockReturnValue(300);
  const first = await encryptItem(key, vault.id, 1, item.id, item);
  await currentDb().apply(syncEvent(first, 7));
  clock.mockReturnValue(100);
  const second = await encryptItem(key, vault.id, 1, item.id, { ...item, title: "remote edit" });
  await currentDb().apply(syncEvent(second, 8));
  expect((await history(item.id)).items.map((entry) => entry.item.title)).toStrictEqual([
    "remote edit",
    item.title,
  ]);
});

function createSimpleSyncHandler(version: number, pullResponse: unknown) {
  return routeApi(
    {
      "/api/keys": () => ({ bundle: initial.bundle, version: 1 }),
      "POST /api/sync": (_path, body) => ({
        item: body?.item,
        mutationId: body?.id,
        version,
        cursor: 1,
      }),
    },
    () => pullResponse,
  );
}

function createImportSyncHandler(counts: { uploads: number; pushes: number }) {
  return routeApi(
    {
      "/api/keys": () => ({ bundle: initial.bundle, version: 1 }),
      "POST /api/sync": (_path, body) => {
        counts.pushes++;
        return { item: body?.item, mutationId: body?.id, version: 1, cursor: counts.pushes };
      },
    },
    (path) => {
      if (path.startsWith("/api/files/")) {
        counts.uploads++;
        return { id: path.slice("/api/files/".length) };
      }
      return { events: [], cursor: 0, more: false };
    },
  );
}
