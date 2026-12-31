import { afterEach, expect, it, vi } from "vite-plus/test";
import { VaultSyncTransport } from "@/application/sync/vault-sync-transport.client";
import { VaultRuntime, useVault } from "@/application/vault-state.client";
import { api } from "@veylo/api-client";
import { type Workspace } from "@veylo/shared";
import { LocalStore } from "@veylo/storage";
import { encryptedItem, syncEvent } from "../../../../../tests/fixtures/encrypted";
import { deleteOwnedTestStore } from "../../../../../tests/fixtures/storage";

const wrapped = encryptedItem().wrappedKey;
const personal = {
  id: crypto.randomUUID(),
  kind: "notes" as const,
  keyVersion: 1,
  master: wrapped,
  recovery: wrapped,
  previous: [],
};
const viewer: Workspace = {
  id: crypto.randomUUID(),
  ownerId: crypto.randomUUID(),
  metadata: null,
  role: "viewer",
};
viewer.access = { vaultId: viewer.id, keyVersion: 1, wrappedKey: wrapped };
let store: LocalStore;

afterEach(async () => {
  vi.restoreAllMocks();
  useVault.reset();
  await deleteOwnedTestStore(store);
});

function setup() {
  store = new LocalStore(crypto.randomUUID());
  const runtime = new VaultRuntime();
  runtime.store = store;
  useVault.reset({ workspaces: [{ ...viewer, name: "Viewer" }] });
  const transport = new VaultSyncTransport(runtime, {
    reading: { refresh: async () => {}, validateIncomingItem: async () => {} },
    scope: { personalVault: () => personal, notesVault: () => personal },
    transition: { assertOpenGeneration: vi.fn() },
    workspaces: { cachedWorkspaces: async () => [viewer] },
  });
  return (vaultId: string, pull: boolean) =>
    transport.syncVault(
      vaultId,
      { store, currentVaultId: personal.id, workspaces: [viewer], pull },
      vi.fn(),
    );
}

it("propagates a failed push and retries only the unacknowledged mutation on the next sync", async () => {
  const sync = setup();
  const vaultId = personal.id;
  await store.save(encryptedItem({ vaultId }));
  await store.save(encryptedItem({ vaultId }));
  const failure = new TypeError("offline");
  const push = vi
    .spyOn(api.v1.sync, "push")
    .mockImplementationOnce(async ({ item }) => syncEvent(item))
    .mockRejectedValueOnce(failure)
    .mockImplementation(async ({ item }) => syncEvent(item, 1, 2));
  const pull = vi.spyOn(api.v1.sync, "pull").mockRejectedValue(new Error("unexpected pull"));
  await expect(sync(vaultId, false)).rejects.toBe(failure);
  const pending = await store.queueByVault(vaultId);
  expect(pending).toHaveLength(1);
  expect(push).toHaveBeenCalledTimes(2);
  expect(push).toHaveBeenLastCalledWith(pending[0]);
  expect(await sync(vaultId, false)).toStrictEqual(new Set(pending.map(({ item }) => item.id)));
  expect(await store.queueByVault(vaultId)).toStrictEqual([]);
  expect(push).toHaveBeenCalledTimes(3);
  expect(pull).not.toHaveBeenCalled();
});

it("resumes paginated viewer pulls from the committed workspace cursor without pushing drafts", async () => {
  const sync = setup();
  const vaultId = viewer.id;
  await store.save(encryptedItem({ vaultId }));
  const first = encryptedItem({ vaultId });
  const second = encryptedItem({ vaultId });
  const failure = new TypeError("offline");
  const push = vi.spyOn(api.v1.sync, "push").mockRejectedValue(new Error("unexpected push"));
  const pull = vi
    .spyOn(api.v1.sync, "pull")
    .mockResolvedValueOnce({ cursor: 1, more: true, events: [syncEvent(first)] })
    .mockRejectedValueOnce(failure)
    .mockResolvedValueOnce({ cursor: 2, more: false, events: [syncEvent(second, 1, 2)] });
  await expect(sync(vaultId, true)).rejects.toBe(failure);
  expect((await store.items.get(first.id))?.item).toStrictEqual(first);
  expect(await sync(vaultId, true)).toStrictEqual(new Set([second.id]));
  expect(pull.mock.calls).toStrictEqual([
    [0, vaultId],
    [1, vaultId],
    [1, vaultId],
  ]);
  expect(push).not.toHaveBeenCalled();
  expect(await store.queueByVault(vaultId)).toHaveLength(1);
});

it("rejects a newer key version without advancing the pull checkpoint", async () => {
  const sync = setup();
  const vaultId = viewer.id;
  vi.spyOn(api.v1.sync, "pull").mockResolvedValue({
    cursor: 1,
    more: false,
    events: [syncEvent(encryptedItem({ vaultId, keyVersion: 2 }))],
  });
  await expect(sync(vaultId, true)).rejects.toMatchObject({
    status: 422,
    code: "KEY_REFRESH_REQUIRED",
  });
  expect(await store.meta.get(`cursor:${vaultId}`)).toBeUndefined();
  expect(await store.items.count()).toBe(0);
});
