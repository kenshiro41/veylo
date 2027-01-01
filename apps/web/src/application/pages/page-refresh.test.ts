import { afterEach, expect, it, vi } from "vite-plus/test";
import { navigationAhead, runFullRefresh } from "@/application/pages/page-refresh.client";
import { navigationPrefix } from "@/application/sync/vault-stream.client";
import { VaultRuntime, useVault } from "@/application/vault-state.client";
import { createItem, type Item } from "@veylo/core";
import { encryptPageMetadata } from "@veylo/crypto";
import { LocalStore, type LocalItem } from "@veylo/storage";
import { encryptedItem } from "../../../../../tests/fixtures/encrypted";
import { deleteOwnedTestStore } from "../../../../../tests/fixtures/storage";

const vaultId = crypto.randomUUID();
const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
  "encrypt",
  "decrypt",
]);
let store: LocalStore;
afterEach(async () => {
  useVault.reset();
  await deleteOwnedTestStore(store);
});

function setup() {
  store = new LocalStore(crypto.randomUUID());
  const runtime = new VaultRuntime();
  const scope = { epoch: 0, accountEpoch: 0, currentKeys: new Map([[vaultId, key]]), readSeq: 1 };
  const deps = {
    runtime,
    isStaleRead: (epoch: number) => runtime.generation !== epoch,
    assertKnownVaultId: vi.fn(),
    refreshPage: vi.fn(async (_row: LocalItem) => {}),
    ensurePageDocument: vi.fn(async () => {}),
    awaitPendingCounts: async () => ({ pending: 0, conflicts: 0 }),
  };
  const refresh = (readBase: (id: string) => Item | undefined = () => undefined) =>
    runFullRefresh(deps, { store, vaultId, scope }, readBase);
  return { ...deps, refresh };
}

async function navigation(item: Item, deleted = false, source: string = vaultId) {
  const ref = { id: item.id, vaultId: source, keyVersion: 1, deleted };
  const page = { ...ref, navigation: await encryptPageMetadata(key, ref, item) };
  await store.meta.put({
    key: navigationPrefix(vaultId) + item.id,
    value: { cursor: 2, version: 2, page },
  });
}

function row(item: Item) {
  return { id: item.id, item: encryptedItem({ id: item.id, vaultId }), version: 1, localOrder: 1 };
}

it("rejects navigation from a different vault even under the current prefix", async () => {
  const { runtime } = setup();
  await navigation(createItem(), false, crypto.randomUUID());
  await expect(navigationAhead(runtime, store, vaultId)).rejects.toThrow(
    "不正な保管庫のページ一覧です",
  );
});

it("only advances versions beyond loaded pages without pending or dirty edits", async () => {
  const { runtime } = setup();
  const pending = createItem(),
    dirty = createItem(),
    current = createItem(),
    ahead = createItem();
  for (const item of [pending, dirty, current, ahead]) await navigation(item);
  await store.save(row(pending).item);
  runtime.dirtyPages.set(dirty.id, 1);
  for (const [item, version] of [
    [current, 2],
    [ahead, 1],
  ] as const) {
    runtime.loadedPages.set(item.id, {
      item,
      version,
      storedRevision: crypto.randomUUID(),
      updatedAt: Date.now(),
      deleted: false,
    });
  }
  expect(
    (await navigationAhead(runtime, store, vaultId)).map((event) => event.page.id),
  ).toStrictEqual([ahead.id]);
});

it("removes deleted pages and displays metadata-only pages without loading their bodies", async () => {
  const { refresh, ensurePageDocument } = setup();
  const removed = createItem(),
    added = createItem();
  await store.items.put(row(removed));
  await navigation(removed, true);
  await navigation(added);
  await refresh(() => removed);
  expect(useVault.getState().items).toMatchObject([{ id: added.id, blocks: [] }]);
  expect(useVault.getState().uncachedPages).toStrictEqual(new Set([added.id]));
  expect(ensurePageDocument).not.toHaveBeenCalled();
});

it("hides unconfirmed viewer drafts without deleting the outbox", async () => {
  const { refresh, refreshPage } = setup();
  useVault.setState({
    workspaceId: vaultId,
    workspaces: [
      { id: vaultId, ownerId: crypto.randomUUID(), name: "Shared", metadata: null, role: "viewer" },
    ],
  });
  const confirmed = row(createItem());
  await store.items.put(confirmed);
  await store.save(row(createItem()).item);
  await refresh();
  expect(refreshPage.mock.calls.map(([entry]) => entry.id)).toStrictEqual([confirmed.id]);
  expect(await store.queueByVault(vaultId)).toHaveLength(1);
});

it("stops between rows when the read scope expires", async () => {
  const { refresh, runtime, refreshPage } = setup();
  await store.items.bulkPut([row(createItem()), row(createItem())]);
  refreshPage.mockImplementationOnce(async () => {
    runtime.generation++;
  });
  await refresh();
  expect(refreshPage).toHaveBeenCalledTimes(1);
  expect(runtime.loadedVaultId).not.toBe(vaultId);
});

it("prunes absent pages only through the sequence observed at read start", async () => {
  const { runtime, refresh } = setup();
  const removed = createItem(),
    kept = createItem();
  for (const [item, localSequence] of [
    [removed, 1],
    [kept, 2],
  ] as const) {
    runtime.loadedPages.set(item.id, {
      item,
      version: 1,
      storedRevision: crypto.randomUUID(),
      updatedAt: Date.now(),
      deleted: false,
      localSequence,
    });
  }
  await refresh();
  expect([...runtime.loadedPages.keys()]).toStrictEqual([kept.id]);
});
