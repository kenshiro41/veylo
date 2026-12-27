import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import {
  listTrash,
  lockVault,
  openVault,
  remove,
  restoreTrash,
  useVault,
} from "@/application/vault.client";
import { currentDb, initial, registerFixtureHooks, workspace } from "@/ui/ui.fixture";
import { requireValue } from "@veylo/shared";

registerFixtureHooks();

it("restores the observed deletion as a durable revision without reclaiming children", async () => {
  const { a, b } = await workspace();
  await remove(a);
  const entry = requireValue((await listTrash())[0]);
  expect(entry).toMatchObject({ id: a.id, title: a.title });
  expect(entry.deletedAt).toBeGreaterThan(0);
  await restoreTrash(entry);
  expect(await listTrash()).toEqual([]);
  const db = currentDb();
  const restored = requireValue(await db.items.get(a.id)).item;
  expect(restored.deleted).toBe(false);
  expect(restored.revisionId).not.toBe(entry.revisionId);
  expect(await db.queue.get(restored.revisionId)).toMatchObject({ item: restored });
  await lockVault();
  await openVault(initial.recoveryKey);
  expect(useVault.getState().items).toEqual(expect.arrayContaining([a, { ...b, parentId: null }]));
  await remove(a);
  await expect(restoreTrash(entry)).rejects.toThrow();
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
  expect(useVault.getState().items).toEqual([{ ...b, parentId: null }]);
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
  await expect(restoreTrash(entry)).rejects.toThrow("閲覧のみ");
  useVault.setState({ workspaces });
  const db = currentDb();
  const row = requireValue(await db.items.get(a.id));
  await db.items.put({ ...row, item: { ...row.item, keyVersion: 99 } });
  await expect(restoreTrash(entry)).rejects.toThrow("鍵");
  await db.items.delete(a.id);
  await expect(restoreTrash(entry)).rejects.toThrow();
  await lockVault();
  await expect(listTrash()).rejects.toThrow();
  await expect(restoreTrash(entry)).rejects.toThrow();
});

it.for([
  {
    change: "account",
    mutate: () => useVault.setState({ accountId: crypto.randomUUID() }),
  },
  {
    change: "permission",
    mutate: () => {
      const { workspaces } = useVault.getState();
      useVault.setState({
        workspaces: workspaces.map((w) => ({ ...w, role: "viewer" })),
      });
    },
  },
])("aborts restore if $change changes before commit", async ({ mutate }) => {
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
  await expect(restoreTrash(entry)).rejects.toThrow();
  expect((await db.items.get(a.id))?.item.revisionId).toBe(entry.revisionId);
  expect(await db.queue.get(entry.revisionId)).toBeDefined();
});

it("keeps a cancelled page in trash and restores it under its live parent", async () => {
  const { a, b } = await workspace();
  await remove(b);
  await page.getByRole("button", { name: "ゴミ箱", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "ゴミ箱" });
  const restore = dialog.getByRole("button", { name: "復元", exact: true });
  await restore.click();
  await dialog.getByRole("button", { name: "キャンセル" }).click();
  expect((await listTrash()).map((entry) => entry.id)).toEqual([b.id]);
  await restore.click();
  await dialog.getByRole("button", { name: "復元する" }).click();
  await expect.element(dialog.getByText("ゴミ箱は空です")).toBeVisible();
  expect(useVault.getState().items.find((item) => item.id === b.id)?.parentId).toBe(a.id);
});
