import { assert, expect, it, vi } from "vite-plus/test";
import {
  openPersonalHistory,
  writePersonalHistory,
} from "@/application/account/personal-history.client";
import { api } from "@veylo/api-client";
import {
  decryptItem,
  encryptItem,
  itemKey,
  rotateVaultWithNewAccessKey,
  unlock,
} from "@veylo/crypto";
import { requireValue } from "@veylo/shared";
import { LocalStore } from "@veylo/storage";
import { fullLegacyVault } from "../../../../../tests/fixtures/personal-key-history";
import { deleteOwnedTestStore } from "../../../../../tests/fixtures/storage";

it("retains offline data when a downloaded history is incomplete and opens it after retry", async () => {
  const { recoveryKey, bundle, vault, vakBytes } = await fullLegacyVault();
  const store = new LocalStore(`personal-history-${crypto.randomUUID()}`);
  const legacy = await unlock(bundle, recoveryKey);
  const first = await rotateVaultWithNewAccessKey(bundle, vault.id, recoveryKey);
  const second = await rotateVaultWithNewAccessKey(first.bundle, vault.id, recoveryKey);
  const root = requireValue(first.bundle.vaults[0].history);
  const draft = await encryptItem(
    itemKey(legacy, { vaultId: vault.id, keyVersion: 1 }),
    vault.id,
    1,
    crypto.randomUUID(),
    { title: "offline draft" },
  );
  const history = vi
    .spyOn(api.v1.keys, "history")
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([root]);
  try {
    await store.meta.put({ key: "bundle", value: bundle });
    await store.save(draft);
    const original = await store.queue.toArray();
    const attempt = () =>
      openPersonalHistory(
        store,
        { local: bundle, next: second.bundle, pending: true },
        async (load) => ({ opened: await unlock(second.bundle, recoveryKey, load) }),
      );
    await expect(attempt()).rejects.toThrow(expect.objectContaining({ name: "ValiError" }));
    expect(await store.bundle()).toStrictEqual(bundle);
    expect(await store.queue.toArray()).toStrictEqual(original);
    expect(await store.meta.where("key").startsWith("keyHistory:").count()).toBe(0);

    const received = await attempt();
    expect(history).toHaveBeenLastCalledWith(vault.id, 102);
    const { history: receivedHistory } = received;
    assert(receivedHistory);
    await store.transaction("rw", store.meta, async () => {
      await writePersonalHistory(store, second.bundle, receivedHistory);
      await store.meta.put({ key: "bundle", value: second.bundle });
    });
    const committed = requireValue(await store.bundle());
    const offline = await openPersonalHistory(
      store,
      { local: committed, next: committed, pending: false },
      async (load) => ({ opened: await unlock(committed, recoveryKey, load) }),
    );
    expect(await decryptItem(itemKey(offline.opened, draft), draft)).toStrictEqual({
      title: "offline draft",
    });
    expect(await store.queue.toArray()).toStrictEqual(original);
    expect(history).toHaveBeenCalledTimes(2);
  } finally {
    history.mockRestore();
    vakBytes.fill(0);
    first.vakBytes.fill(0);
    second.vakBytes.fill(0);
    await deleteOwnedTestStore(store);
  }
});
