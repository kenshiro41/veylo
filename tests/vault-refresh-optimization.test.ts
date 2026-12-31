import * as v from "valibot";
import { expect, it, vi } from "vite-plus/test";
import { loadPage, snapshotPage } from "@/application/pages/page-crdt.client";
import { MAX_IDLE_PAGE_DOCUMENTS } from "@/application/pages/page-documents.client";
import { matchesPageSearch } from "@/application/pages/page-search.client";
import {
  ensurePageDocument,
  hasPageDocument,
  lockVault,
  markPageDirty,
  movePage,
  openVault,
  pageDocument,
  save,
  switchWorkspace,
  syncNow,
  updatePage,
  useVault,
} from "@/application/vault.client";
import { createItem, pageMetadata, type Item } from "../packages/core/src/index";
import {
  decryptItem,
  encryptItem,
  encryptPageMetadata,
  newWorkspace,
  unlockWorkspaces,
} from "../packages/crypto/src/index";
import { navigationEvent, type SyncEvent } from "../packages/shared/src/index";
import { syncEvent } from "./fixtures/encrypted";
import { routeApi } from "./fixtures/http";
import { requireValue } from "./fixtures/required";
import { testSession } from "./fixtures/session";
import { currentDb, initial, mockApi, registerFixtureHooks } from "./vault.fixture";

registerFixtureHooks();

it("reads only the active vault on refresh and still rejects unknown-vault items on unlock", async () => {
  const personalId = requireValue(useVault.getState().workspaceId);
  const shared = await newWorkspace(initial.bundle, initial.keys, "Team Vault");
  await unlockWorkspaces(initial.keys, initial.bundle, [shared]);
  await currentDb().meta.put({ key: "workspaces", value: [shared] });

  const personalPages = Array.from({ length: 5 }, (_, index) => ({
    ...createItem(),
    title: `Personal ${index}`,
    order: index,
    blocks: [{ type: "paragraph", content: `Personal search token ${index}` }],
  }));
  for (const item of personalPages) await save(item);

  await switchWorkspace(shared.id);
  const sharedPage = { ...createItem(), title: "Shared Only Page" };
  await save(sharedPage);

  await lockVault();
  const byVaultSpy = vi.spyOn(currentDb(), "itemsByVault");
  const fullScanSpy = vi.spyOn(currentDb().items, "toArray");
  await openVault(initial.recoveryKey);

  expect(byVaultSpy).toHaveBeenCalledWith(shared.id);
  expect(byVaultSpy).not.toHaveBeenCalledWith(personalId);
  expect(fullScanSpy).not.toHaveBeenCalled();
  expect(useVault.getState().items).toStrictEqual([sharedPage]);

  // Switch back to personal vault and verify offline search finds non-selected pages without Y.Docs
  await switchWorkspace(personalId);
  expect(useVault.getState().items).toHaveLength(5);
  const selectedId = requireValue(useVault.getState().selected);
  expect(hasPageDocument(selectedId)).toBe(true);
  const searchTarget = requireValue(personalPages.find((item) => item.id !== selectedId));
  expect(hasPageDocument(searchTarget.id)).toBe(false);
  const targetIndex = personalPages.indexOf(searchTarget);
  const searchable = useVault
    .getState()
    .items.filter((item) => matchesPageSearch(item, `personal search token ${targetIndex}`));
  expect(searchable.map((item) => item.id)).toStrictEqual([searchTarget.id]);

  // Unknown-vault item in IDB is still rejected on unlock via itemVaultIds()
  const rogue = createItem();
  const rogueEncrypted = await encryptItem(
    requireValue(initial.keys.get(personalId)),
    crypto.randomUUID(),
    1,
    rogue.id,
    rogue,
  );
  await currentDb().items.put({ id: rogue.id, item: rogueEncrypted, version: 1, localOrder: 0 });
  await lockVault();
  await expect(openVault(initial.recoveryKey)).rejects.toThrow("不正な保管庫");
});

it("refreshes only changed IDs on single-page sync without re-decrypting untouched pages or navigation", async () => {
  const personalId = requireValue(useVault.getState().workspaceId);
  const key = requireValue(initial.keys.get(personalId));
  const pages: Item[] = Array.from({ length: 25 }, (_, index) => ({
    ...createItem(),
    title: `Page ${index}`,
    order: index,
    blocks: [{ type: "paragraph", content: `Body ${index}` }],
  }));
  for (const page of pages) {
    const encrypted = await encryptItem(key, personalId, 1, page.id, page);
    await currentDb().apply(syncEvent(encrypted, 1, pages.indexOf(page) + 1));
  }
  // Also seed 10 navigation-ahead entries in meta
  const navIds: string[] = [];
  for (let i = 0; i < 10; i++) {
    const navPage = { ...createItem(), title: `Nav Ahead ${i}`, order: 100 + i };
    navIds.push(navPage.id);
    const nav = await encryptPageMetadata(
      key,
      { id: navPage.id, vaultId: personalId, keyVersion: 1, deleted: false },
      v.parse(pageMetadata, navPage),
    );
    const ev = navigationEvent(
      syncEvent(await encryptItem(key, personalId, 1, navPage.id, navPage, false, nav), 1, 30 + i),
    );
    await currentDb().meta.put({ key: `navigation:${personalId}:${navPage.id}`, value: ev });
  }
  await currentDb().meta.put({ key: "cursor", value: 39 });
  await lockVault();
  await openVault(initial.recoveryKey);
  expect(useVault.getState().items).toHaveLength(35);

  const byVaultSpy = vi.spyOn(currentDb(), "itemsByVault");
  const byIdsSpy = vi.spyOn(currentDb(), "itemsByIds");
  const decryptSpy = vi.spyOn(crypto.subtle, "decrypt");
  const target = requireValue(pages.find((entry) => entry.id !== useVault.getState().selected));
  const updatedTarget: Item = { ...target, title: "Updated Page 5" };
  const remoteEncrypted = await encryptItem(key, personalId, 1, target.id, updatedTarget);
  const remoteEvent: SyncEvent = syncEvent(remoteEncrypted, 2, 40);
  mockApi(createSingleEventSyncHandler(remoteEvent, 40));
  useVault.setState({ session: testSession() });
  await syncNow();

  expect(byVaultSpy).not.toHaveBeenCalled();
  expect(byIdsSpy).toHaveBeenCalledWith([target.id]);
  // 4 decrypts in validateIncomingItem (stored CRDT candidate + remote item) + 2 decrypts in refreshPage = 6
  expect(decryptSpy).toHaveBeenCalledTimes(6);
  expect(useVault.getState().items.find((entry) => entry.id === target.id)?.title).toBe(
    "Updated Page 5",
  );
  // Offline search works on non-selected untouched pages without Y.Docs
  const untouched = requireValue(findUntouchedPage(pages, target.id, useVault.getState().selected));
  const untouchedIndex = pages.indexOf(untouched);
  expect(hasPageDocument(untouched.id)).toBe(false);
  expect(
    useVault
      .getState()
      .items.filter((entry) => matchesPageSearch(entry, `body ${untouchedIndex}`))
      .map((entry) => entry.id),
  ).toStrictEqual([untouched.id]);
});

function movePositionForReorder(
  movingId: string,
  orderedPages: readonly Item[],
): "before" | "after" {
  return movingId === orderedPages.at(-1)?.id ? "before" : "after";
}

it("bounds live Y.Doc instances, pins dirty/selected/conflicted docs, and preserves CRDT base on reopen", async () => {
  const personalId = requireValue(useVault.getState().workspaceId);
  const key = requireValue(initial.keys.get(personalId));
  const pages: Item[] = [];
  for (let i = 0; i < 16; i++) {
    const item = {
      ...createItem(),
      title: `Bounded ${i}`,
      order: i,
      blocks: [{ type: "paragraph", content: `Content ${i}` }],
    };
    const doc = loadPage(item, item.id);
    const snap = snapshotPage(doc);
    doc.doc.destroy();
    const encrypted = await encryptItem(key, personalId, 1, item.id, snap);
    await currentDb().apply(syncEvent(encrypted, 1, i + 1));
    pages.push(item);
  }
  await lockVault();
  await openVault(initial.recoveryKey);

  // Only selected page has a live Y.Doc after unlock
  const selectedId = requireValue(useVault.getState().selected);
  const rest = pages.filter((entry) => entry.id !== selectedId);
  expect(hasPageDocument(selectedId)).toBe(true);
  expect(hasPageDocument(rest[0].id)).toBe(false);

  // Pin rest[0] as dirty and rest[1] as conflicted
  const pinnedDirty = rest[0];
  const pinnedConflict = rest[1];
  await ensurePageDocument(pinnedDirty.id);
  markPageDirty(pinnedDirty.id);
  await ensurePageDocument(pinnedConflict.id);
  const storedConflict = requireValue(await currentDb().items.get(pinnedConflict.id)).item;
  await currentDb().conflicts.put({
    id: pinnedConflict.id,
    local: storedConflict,
    remote: storedConflict,
    version: 2,
  });

  const trackedDocs = new Map<string, ReturnType<typeof pageDocument>["doc"]>([
    [selectedId, pageDocument(selectedId).doc],
    [pinnedDirty.id, pageDocument(pinnedDirty.id).doc],
    [pinnedConflict.id, pageDocument(pinnedConflict.id).doc],
  ]);

  // Sequentially open remaining 13 pages and track their docs
  const loopPages = rest.slice(2);
  for (const item of loopPages) {
    useVault.setState({ selected: item.id });
    const loaded = await ensurePageDocument(item.id);
    trackedDocs.set(item.id, loaded.doc);
  }

  // Selected (1) + dirty (1) + conflicted (1) + up to MAX_IDLE_PAGE_DOCUMENTS (8) = at most 11
  const maxAllowed = MAX_IDLE_PAGE_DOCUMENTS + 3;
  const activeDocs = [...trackedDocs.entries()].filter(([, doc]) => !doc.isDestroyed);
  const lastOpened = requireValue(loopPages.at(-1));
  expect(activeDocs.length).toBeLessThanOrEqual(maxAllowed);
  expect(trackedDocs.get(pinnedDirty.id)?.isDestroyed).toBe(false);
  expect(trackedDocs.get(pinnedConflict.id)?.isDestroyed).toBe(false);
  expect(trackedDocs.get(lastOpened.id)?.isDestroyed).toBe(false);
  expect(trackedDocs.get(selectedId)?.isDestroyed).toBe(true);

  // Re-opening & moving an evicted page (selectedId) changes order, preserves CRDT base, and queues an update
  const oldDecrypted = v.parse(
    v.object({ crdt: v.object({ base: v.string() }), order: v.number() }),
    await decryptItem(key, requireValue(await currentDb().items.get(selectedId)).item),
  );
  const movePosition = movePositionForReorder(selectedId, pages);
  await movePage(selectedId, lastOpened.id, movePosition);
  const movedDecrypted = v.parse(
    v.object({ crdt: v.object({ base: v.string() }), order: v.number() }),
    await decryptItem(key, requireValue(await currentDb().items.get(selectedId)).item),
  );
  expect(movedDecrypted.order).not.toBe(oldDecrypted.order);
  expect(movedDecrypted.crdt.base).toBe(oldDecrypted.crdt.base);
  expect(await currentDb().queue.where("item.id").equals(selectedId).count()).toBe(1);

  // Editing an evicted page preserves offline durability across lock/unlock
  const editedEvicted = loopPages[0];
  expect(trackedDocs.get(editedEvicted.id)?.isDestroyed).toBe(true);
  await updatePage(editedEvicted.id, { title: "Edited Evicted Page" });
  await lockVault();
  for (const doc of trackedDocs.values()) expect(doc.isDestroyed).toBe(true);
  await openVault(initial.recoveryKey);
  expect(useVault.getState().items.find((entry) => entry.id === editedEvicted.id)?.title).toBe(
    "Edited Evicted Page",
  );
});

function createSingleEventSyncHandler(remoteEvent: SyncEvent, cursor: number) {
  return routeApi(
    {
      "/api/keys": () => ({ bundle: initial.bundle, version: 1 }),
      "GET /api/sync": () => ({ events: [remoteEvent], cursor, more: false }),
    },
    () => ({ events: [], cursor, more: false }),
  );
}

function findUntouchedPage(pages: readonly Item[], targetId: string, selectedId: string | null) {
  return pages.find(
    (entry, index) => index >= 10 && entry.id !== targetId && entry.id !== selectedId,
  );
}
