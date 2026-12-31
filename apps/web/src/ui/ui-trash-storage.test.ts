import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { collectTrash } from "@/application/pages/trash-collection.client";
import { VaultTrash } from "@/application/pages/vault-trash.client";
import { encryptPage, navigationPrefix } from "@/application/sync/vault-stream.client";
import { VaultScope } from "@/application/vault-scope.client";
import { VaultRuntime } from "@/application/vault-state.client";
import {
  openAccountStore,
  listTrash,
  purgeTrash,
  lockVault,
  openVault,
  remove,
  restoreTrash,
  useVault,
} from "@/application/vault.client";
import { currentDb, initial, registerFixtureHooks, workspace } from "@/ui/ui.fixture";
import { api } from "@veylo/api-client";
import { createItem } from "@veylo/core";
import { encryptItem, encryptPageMetadata } from "@veylo/crypto";
import { navigationEvent, requireValue } from "@veylo/shared";
import { syncEvent } from "../../../../tests/fixtures/encrypted";
import { testSession } from "../../../../tests/fixtures/session";

registerFixtureHooks();

it("restores the observed deletion as a durable revision without reclaiming children", async () => {
  const { a, b } = await workspace();
  await remove(a);
  const entry = requireValue((await listTrash())[0]);
  expect(entry).toMatchObject({ id: a.id, title: a.title });
  expect(entry.deletedAt).toBeGreaterThan(0);
  await restoreTrash(entry);
  expect(await listTrash()).toStrictEqual([]);
  const db = currentDb();
  const restored = requireValue(await db.items.get(a.id)).item;
  expect(restored.deleted).toBe(false);
  expect(restored.revisionId).not.toBe(entry.revisionId);
  expect(await db.queue.get(restored.revisionId)).toMatchObject({ item: restored });
  await lockVault();
  await openVault(initial.recoveryKey);
  expect(useVault.getState().items).toStrictEqual(
    expect.arrayContaining([a, { ...b, parentId: null }]),
  );
  await remove(a);
  await expect(restoreTrash(entry)).rejects.toThrow("削除したページが変更されました");
  await expect(purgeTrash([entry])).rejects.toThrow("削除したページが変更されました");
  expect((await listTrash())[0].revisionId).not.toBe(entry.revisionId);
});

it("falls back to root for a deleted parent, preserving the deletion on failed storage", async () => {
  const { a, b } = await workspace();
  await remove(b);
  await remove(a);
  const entry = requireValue((await listTrash()).find((item) => item.id === b.id));
  const db = currentDb();
  vi.spyOn(db, "save").mockRejectedValueOnce(new Error("disk full"));
  await expect(restoreTrash(entry)).rejects.toThrow("disk full");
  expect((await db.items.get(b.id))?.item.deleted).toBe(true);
  await restoreTrash(entry);
  expect(useVault.getState().items).toStrictEqual([{ ...b, parentId: null }]);
});

it("rejects a viewer, a missing body and a locked vault", async () => {
  const { a } = await workspace();
  await remove(a);
  const entry = requireValue((await listTrash())[0]);
  const { workspaces, workspaceId } = useVault.getState();
  const id = requireValue(workspaceId);
  useVault.setState({
    workspaces: [{ id, ownerId: id, role: "viewer", metadata: null, name: "Viewer" }],
  });
  await expect(purgeTrash([entry])).rejects.toThrow("閲覧のみ");
  await expect(restoreTrash(entry)).rejects.toThrow("閲覧のみ");
  useVault.setState({ workspaces });
  const db = currentDb();
  const row = requireValue(await db.items.get(a.id));
  await db.items.put({ ...row, item: { ...row.item, keyVersion: 99 } });
  await expect(restoreTrash(entry)).rejects.toThrow("鍵");
  await db.items.delete(a.id);
  await expect(restoreTrash(entry)).rejects.toThrow("削除したページが変更されました");
  await lockVault();
  await expect(listTrash()).rejects.toThrow("保管庫はロックされています");
  await expect(restoreTrash(entry)).rejects.toThrow("保管庫はロックされています");
});

it.for([
  {
    change: "account",
    expectedError: "削除したページが変更されました",
    mutate: () => useVault.setState({ accountId: crypto.randomUUID() }),
  },
  {
    change: "permission",
    expectedError: "このワークスペースは閲覧のみです",
    mutate: () => {
      const { workspaces } = useVault.getState();
      useVault.setState({
        workspaces: workspaces.map((w) => ({ ...w, role: "viewer" })),
      });
    },
  },
])("aborts restore if $change changes before commit", async ({ mutate, expectedError }) => {
  const { a } = await workspace();
  await remove(a);
  const entry = requireValue((await listTrash())[0]);
  const db = currentDb();
  const original = db.save.bind(db);
  const { accountId, workspaces } = useVault.getState();
  onTestFinished(() => useVault.setState({ accountId, workspaces }));
  vi.spyOn(db, "save").mockImplementationOnce(async (item, expected) => {
    await original(item, expected);
    mutate();
  });
  await expect(restoreTrash(entry)).rejects.toThrow(expectedError);
  expect((await db.items.get(a.id))?.item.revisionId).toBe(entry.revisionId);
  expect(await db.queue.get(entry.revisionId)).toBeDefined();
});

it("reloads trash in place when the local entry becomes readable again", async () => {
  const { b } = await workspace();
  await remove(b);
  const db = currentDb();
  const row = requireValue(await db.items.get(b.id));
  await db.items.put({ ...row, item: { ...row.item, keyVersion: 99 } });
  await page.getByRole("button", { name: "ゴミ箱", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "ゴミ箱" });
  await expect.element(dialog.getByRole("alert")).toHaveTextContent("ゴミ箱を読み込めません。");
  await db.items.put(row);
  await dialog.getByRole("button", { name: "再試行" }).click();
  await expect.element(dialog.getByRole("button", { name: "復元", exact: true })).toBeVisible();
  await expect.element(dialog.getByRole("alert")).not.toBeInTheDocument();
});

it("keeps a cancelled page in trash and restores it under its live parent", async () => {
  const { a, b } = await workspace();
  await remove(b);
  await page.getByRole("button", { name: "ゴミ箱", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "ゴミ箱" });
  const restore = dialog.getByRole("button", { name: "復元", exact: true });
  await restore.click();
  await dialog.getByRole("button", { name: "キャンセル" }).click();
  expect((await listTrash()).map((entry) => entry.id)).toStrictEqual([b.id]);
  await restore.click();
  await dialog.getByRole("button", { name: "復元する" }).click();
  await expect.element(dialog.getByText("ゴミ箱は空です")).toBeVisible();
  expect(useVault.getState().items.find((item) => item.id === b.id)?.parentId).toBe(a.id);
});

it("permanently removes only confirmed local trash and its revision and outbox records", async () => {
  const { a, b } = await workspace();
  await remove(b);
  await remove(a);
  const entries = await listTrash();
  expect(entries).toHaveLength(2);
  await page.getByRole("button", { name: "ゴミ箱", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "ゴミ箱" });
  await dialog.getByRole("button", { name: "完全削除", exact: true }).first().click();
  await dialog.getByRole("button", { name: "キャンセル" }).click();
  await dialog.getByRole("button", { name: "ゴミ箱を空にする" }).click();
  await dialog.getByRole("button", { name: "完全に削除する" }).click();
  await expect.element(dialog.getByText("ゴミ箱は空です")).toBeVisible();
  expect(await listTrash()).toStrictEqual([]);
  const db = currentDb();
  for (const { id } of entries) {
    expect(await db.items.get(id)).toBeUndefined();
    expect(await db.queue.where("item.id").equals(id).count()).toBe(0);
    expect(await db.revisions.where("itemId").equals(id).count()).toBe(0);
  }
  await expect(restoreTrash(entries[0])).rejects.toThrow("削除したページが変更されました");
});

it("collects only references exclusive to purged pages across paginated authenticated history", async () => {
  const store = await openAccountStore(initial.bundle.id);
  const runtime = new VaultRuntime();
  runtime.store = store;
  runtime.keys = initial.keys;
  const vaultId = initial.bundle.vaults[0].id;
  const key = requireValue(initial.keys.get(vaultId));
  const shared = crypto.randomUUID();
  const exclusive = crypto.randomUUID();
  const a = createItem();
  const b = createItem();
  const history = async (
    note: typeof a,
    refs: string[],
    { version, cursor, purged }: { version: number; cursor: number; purged?: true },
  ) => {
    const value = { ...note, blocks: refs.map((id) => ({ url: `veylo-file:${id}` })) };
    const navigation = await encryptPageMetadata(
      key,
      { id: note.id, vaultId, keyVersion: 1, deleted: !!purged },
      value,
      purged,
    );
    const item = await encryptItem(key, vaultId, 1, note.id, value, purged, {
      ...navigation,
      purged,
    });
    return { item, mutationId: item.revisionId, version, cursor };
  };
  const first = [
    await history(a, [exclusive, shared], { version: 1, cursor: 1 }),
    await history(b, [shared], { version: 1, cursor: 2 }),
  ];
  const second = [
    await history(b, [], { version: 2, cursor: 3 }),
    await history(a, [], { version: 2, cursor: 4, purged: true }),
  ];
  for (const event of [...first, ...second]) await store.apply(event);
  const pull = vi
    .spyOn(api.v1.sync, "pull")
    .mockResolvedValueOnce({ events: first, cursor: 2, more: true })
    .mockResolvedValue({ events: second, cursor: 4, more: false });
  const collect = vi.spyOn(api.v1.files, "collect").mockResolvedValue({ removed: [exclusive] });
  await collectTrash(runtime, vaultId, () => {});
  expect(collect).toHaveBeenCalledWith({ vaultId, cursor: 4, ids: [exclusive] });
  expect(await store.revisions.where("itemId").equals(a.id).count()).toBe(1);
  const complete = { events: [...first, ...second], cursor: 4, more: false };
  pull
    .mockResolvedValueOnce({ ...complete, cursor: 5 })
    .mockResolvedValueOnce({ ...complete, events: [...first, ...first] });
  await collectTrash(runtime, vaultId, () => {});
  await collectTrash(runtime, vaultId, () => {});
  pull.mockResolvedValue(complete);
  runtime.dirtyPages.set(b.id, 1);
  await collectTrash(runtime, vaultId, () => {});
  runtime.dirtyPages.clear();
  await store.items.update(b.id, { version: 1 });
  await collectTrash(runtime, vaultId, () => {});
  await store.items.update(b.id, { version: 2 });
  await store.meta.put({ key: `purged-draft:${vaultId}:${a.id}`, value: first[0].item });
  await collectTrash(runtime, vaultId, () => {});
  await store.meta.delete(`purged-draft:${vaultId}:${a.id}`);
  await store.save(
    await encryptItem(key, vaultId, 1, b.id, { ...b, blocks: [{ href: `#file=${exclusive}` }] }),
  );
  await collectTrash(runtime, vaultId, () => {});
  pull.mockResolvedValue({ events: second, cursor: 4, more: false });
  await expect(collectTrash(runtime, vaultId, () => {})).rejects.toThrow(
    "ページ履歴が連続していません",
  );
  expect(collect).toHaveBeenCalledTimes(1);
});

it("requires an approved owner and a matching hydrated trash version and ACK before retiring a cloud page", async () => {
  const store = await openAccountStore(initial.bundle.id);
  const runtime = new VaultRuntime();
  runtime.crdt = await import("@/application/pages/page-crdt.client");
  runtime.store = store;
  runtime.keys = initial.keys;
  const note = createItem();
  const vaultId = initial.bundle.vaults[0].id;
  const session = { ...testSession(), userId: initial.bundle.id };
  useVault.setState({
    accountKind: "cloud",
    accountId: session.userId,
    bundle: initial.bundle,
    workspaceId: vaultId,
    session,
  });
  const item = await encryptPage(
    requireValue(initial.keys.get(vaultId)),
    { id: note.id, vaultId, keyVersion: 1, deleted: true },
    note,
  );
  const event = syncEvent(item);
  await store.meta.put({ key: navigationPrefix(vaultId) + note.id, value: navigationEvent(event) });
  const active = createItem();
  const live = await encryptPage(
    requireValue(initial.keys.get(vaultId)),
    { id: active.id, vaultId, keyVersion: 1, deleted: false },
    active,
  );
  await store.meta.put({
    key: navigationPrefix(vaultId) + active.id,
    value: navigationEvent(syncEvent(live, 1, 2)),
  });
  const trash = new VaultTrash(runtime, {
    scope: new VaultScope(runtime),
    transition: { assertOpenGeneration: () => {}, assertNotLocked: () => {} },
    documents: { assertSaved: () => {} },
    reading: { refresh: async () => {}, assertPageIdentity: () => {} },
    sync: {
      syncNow: async () => {},
      hydratePages: async () => store.apply(event),
      syncInBackground: () => {},
    },
  });
  const entries = await trash.listTrash();
  expect(entries).toMatchObject([{ id: note.id }]);
  const push = vi
    .spyOn(api.v1.sync, "push")
    .mockResolvedValueOnce(event)
    .mockImplementation(async (mutation) => syncEvent(mutation.item, 2));
  vi.spyOn(api.v1.sync, "pull").mockResolvedValue({ events: [event], cursor: 1, more: false });
  useVault.setState({ session: null });
  await expect(trash.purgeTrash(entries)).rejects.toThrow("削除したページが変更されました");
  useVault.setState({ session });
  await expect(trash.purgeTrash([{ id: note.id, revisionId: "nav:stale" }])).rejects.toThrow(
    "削除したページが変更されました",
  );
  expect(push).not.toHaveBeenCalled();
  await expect(trash.purgeTrash(entries)).rejects.toThrow("削除したページが変更されました");
  expect((await store.items.get(note.id))?.item).toStrictEqual(item);
  await trash.purgeTrash([{ id: note.id, revisionId: item.revisionId }]);
  expect((await store.items.get(note.id))?.item.navigation?.purged).toBe(true);
  expect(await trash.listTrash()).toStrictEqual([]);
  await expect(trash.restoreTrash(entries[0])).rejects.toThrow("削除したページが変更されました");
});

it("keeps a failed local purge recoverable and disables destructive actions after a role change", async () => {
  const { b } = await workspace();
  await remove(b);
  const db = currentDb();
  const { workspaces, workspaceId } = useVault.getState();
  const id = requireValue(workspaceId);
  await page.getByRole("button", { name: "ゴミ箱", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "ゴミ箱" });
  const purge = dialog.getByRole("button", { name: "完全削除", exact: true });
  await purge.click();
  vi.spyOn(db.items, "delete").mockRejectedValueOnce(new Error("disk full"));
  await dialog.getByRole("button", { name: "完全に削除する" }).click();
  await expect.element(dialog.getByRole("alert")).toBeVisible();
  expect((await db.items.get(b.id))?.item.deleted).toBe(true);
  expect(await db.queue.where("item.id").equals(b.id).count()).toBe(1);
  useVault.setState({
    workspaces: [
      { id, ownerId: crypto.randomUUID(), role: "viewer", name: "Shared", metadata: null },
    ],
  });
  await expect.element(purge).toBeDisabled();
  await expect.element(dialog.getByRole("button", { name: "復元", exact: true })).toBeDisabled();
  useVault.setState({ workspaces, accountKind: "cloud" });
  const offline = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  window.dispatchEvent(new Event("offline"));
  await expect.element(dialog.getByText(/オフラインでは完全削除/)).toBeVisible();
  await expect.element(purge).toBeDisabled();
  offline.mockRestore();
  useVault.setState({ accountKind: "local" });
});

it("refuses an editor's purge and rechecks workspace membership during confirmation", async () => {
  const store = await openAccountStore(initial.bundle.id);
  const runtime = new VaultRuntime();
  runtime.store = store;
  runtime.keys = initial.keys;
  const id = crypto.randomUUID();
  const session = testSession();
  const shared = {
    id,
    ownerId: crypto.randomUUID(),
    role: "editor" as const,
    name: "team",
    metadata: null,
    grantRequired: true,
  };
  useVault.setState({
    accountKind: "cloud",
    accountId: session.userId,
    bundle: initial.bundle,
    workspaceId: id,
    workspaces: [shared],
    session,
  });
  const syncNow = vi.fn(async () =>
    useVault.setState({ workspaces: [{ ...shared, revoked: true }] }),
  );
  const trash = new VaultTrash(runtime, {
    scope: new VaultScope(runtime),
    transition: { assertOpenGeneration: () => {}, assertNotLocked: () => {} },
    documents: { assertSaved: () => {} },
    reading: { refresh: async () => {}, assertPageIdentity: () => {} },
    sync: { syncNow, hydratePages: async () => {}, syncInBackground: () => {} },
  });
  const entry = { id: crypto.randomUUID(), revisionId: crypto.randomUUID() };
  await expect(trash.purgeTrash([entry])).rejects.toThrow("削除したページが変更されました");
  expect(syncNow).not.toHaveBeenCalled();
  useVault.setState({ workspaces: [{ ...shared, ownerId: session.userId }] });
  await expect(trash.purgeTrash([entry])).rejects.toThrow("削除したページが変更されました");
  expect(syncNow).toHaveBeenCalledTimes(1);
});

it("ignores other vaults in the personal stream and fails closed on a mismatched encrypted page identity", async () => {
  const runtime = new VaultRuntime();
  runtime.store = await openAccountStore(initial.bundle.id);
  runtime.keys = initial.keys;
  const vaultId = initial.bundle.vaults[0].id;
  const mismatched = await encryptItem(
    requireValue(initial.keys.get(vaultId)),
    vaultId,
    1,
    crypto.randomUUID(),
    createItem(),
  );
  const foreign = { ...mismatched, vaultId: crypto.randomUUID() };
  vi.spyOn(api.v1.sync, "pull").mockResolvedValue({
    events: [syncEvent(foreign), syncEvent(mismatched, 1, 2)],
    cursor: 2,
    more: false,
  });
  const collect = vi.spyOn(api.v1.files, "collect");
  await expect(collectTrash(runtime, vaultId, () => {})).rejects.toThrow("識別情報");
  expect(collect).not.toHaveBeenCalled();
});
