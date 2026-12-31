import { afterEach, expect, it, vi } from "vite-plus/test";
import * as crdt from "@/application/pages/page-crdt.client";
import { VaultSyncConflicts } from "@/application/sync/vault-sync-conflicts.client";
import { VaultRuntime, useVault } from "@/application/vault-state.client";
import { createItem } from "@veylo/core";
import { encryptItem } from "@veylo/crypto";
import { LocalStore } from "@veylo/storage";
import { deleteOwnedTestStore } from "../../../../../tests/fixtures/storage";

const afterEncrypt = vi.hoisted(() => vi.fn<() => Promise<void>>());
vi.mock(import("@/application/sync/vault-stream.client"), async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    async encryptPage(...args: Parameters<typeof original.encryptPage>) {
      const result = await original.encryptPage(...args);
      await afterEncrypt();
      return result;
    },
  };
});

let store: LocalStore;
afterEach(async () => {
  afterEncrypt.mockReset();
  useVault.reset();
  await deleteOwnedTestStore(store);
});

async function setup(legacy = false, keyVersion = 1) {
  store = new LocalStore(crypto.randomUUID());
  const runtime = new VaultRuntime();
  runtime.store = store;
  runtime.crdt = crdt;
  const vault = { id: crypto.randomUUID(), kind: "notes" as const, keyVersion };
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
  runtime.keys.set(vault.id, key);
  runtime.keys.set(`${vault.id}:${keyVersion}`, key);
  const item = createItem();
  const page = crdt.loadPage(item, crypto.randomUUID());
  const snapshot = crdt.snapshotPage(page);
  page.doc.destroy();
  const local = await encryptItem(key, vault.id, keyVersion, item.id, snapshot);
  const remote = await encryptItem(key, vault.id, keyVersion, item.id, legacy ? item : snapshot);
  const conflict = { id: item.id, local, remote, version: 1 };
  await store.save(local);
  await store.conflicts.put(conflict);
  useVault.reset({ phase: "open" });
  const request = vi.fn();
  const conflicts = new VaultSyncConflicts(
    runtime,
    {
      reading: { assertPageIdentity: vi.fn() },
      scope: { notesVault: () => vault },
      transition: { isOpenGeneration: (epoch) => runtime.generation === epoch },
    },
    request,
  );
  const unchanged = async () => {
    expect((await store.items.get(item.id))?.item).toStrictEqual(local);
    expect((await store.queueByVault(vault.id)).map((m) => m.id)).toStrictEqual([local.revisionId]);
    expect(request).not.toHaveBeenCalled();
    expect(runtime.syncAgain).toBe(false);
  };
  return { conflicts, runtime, vault, conflict, request, unchanged };
}

it("replaces a compatible conflict with a mutation based on the remote version", async () => {
  const { conflicts, conflict, request, vault } = await setup();
  expect(await conflicts.mergeConflicts()).toStrictEqual(new Set([conflict.id]));
  expect(await store.conflicts.count()).toBe(0);
  expect(await store.queueByVault(vault.id)).toMatchObject([
    { baseVersion: 1, item: { id: conflict.id } },
  ]);
  expect(request).toHaveBeenCalledWith({ push: true });
});

it.for(["generation", "accountGeneration"] as const)(
  "discards a merged page if %s changes during encryption",
  async (field) => {
    const { conflicts, conflict, runtime, unchanged } = await setup();
    afterEncrypt.mockImplementationOnce(async () => {
      runtime[field]++;
    });
    await conflicts.mergeConflicts();
    expect(runtime[field]).toBe(1);
    expect(await store.conflicts.get(conflict.id)).toStrictEqual(conflict);
    await unchanged();
  },
);

it.for([
  { field: "version", message: "巻き戻し" },
  { field: "revision", message: "差し替え" },
] as const)(
  "preserves a replacement conflict when its $field changes during encryption",
  async ({ field, message }) => {
    const { conflicts, conflict, unchanged } = await setup();
    const replacements = {
      version: { ...conflict, version: 2 },
      revision: { ...conflict, remote: { ...conflict.remote, revisionId: crypto.randomUUID() } },
    };
    const replacement = replacements[field];
    afterEncrypt.mockImplementationOnce(async () => {
      await store.conflicts.put(replacement);
    });
    await expect(conflicts.mergeConflicts()).rejects.toThrow(message);
    expect(await store.conflicts.get(conflict.id)).toStrictEqual(replacement);
    await unchanged();
  },
);

it("leaves a legacy snapshot for explicit conflict recovery", async () => {
  const { conflicts, conflict, unchanged } = await setup(true);
  expect(await conflicts.mergeConflicts()).toStrictEqual(new Set([conflict.id]));
  expect(await store.conflicts.get(conflict.id)).toStrictEqual(conflict);
  await unchanged();
});

it.for([
  { role: "viewer", floor: 1 },
  { role: "editor", floor: 2 },
] as const)("skips $role drafts with a membership floor of $floor", async ({ role, floor }) => {
  const { conflicts, conflict, vault, unchanged } = await setup(false, floor);
  // Re-encryption must not elevate a draft created before membership.
  await store.revisions.update(conflict.local.revisionId, { draftKeyVersion: 1 });
  useVault.setState({
    workspaces: [
      {
        id: vault.id,
        name: "Shared",
        metadata: null,
        ownerId: crypto.randomUUID(),
        role,
        keyVersion: floor,
        joinedKeyVersion: floor,
      },
    ],
  });
  expect(await conflicts.mergeConflicts()).toStrictEqual(new Set());
  await unchanged();
});
