import * as v from "valibot";
import { assertPasskey, reauthenticate } from "@/application/account/passkeys.client";
import {
  createGrantsForDevices,
  sealRuntimeVak,
} from "@/application/devices/device-identity.client";
import {
  type RotationRecipients,
  completeRevocationRotation,
  requireCurrentRotationTargets,
  verifyRotationRecipients,
} from "@/application/devices/device-rotation.client";
import { encryptPage } from "@/application/sync/vault-stream.client";
import { type VaultActions } from "@/application/vault-actions.client";
import { type VaultRuntime, useVault } from "@/application/vault-state.client";
import { api } from "@veylo/api-client";
import { itemSchema } from "@veylo/core";
import {
  decryptItem,
  itemKey,
  rotateVault,
  rotateVaultWithNewAccessKey,
  type Unlocked,
  unlock,
  unlockWithAccessKey,
} from "@veylo/crypto";
import { type KeyBundle, requireValue } from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";

const set = useVault.setState;

export class VaultRotation {
  constructor(
    private runtime: VaultRuntime,
    private actions: () => VaultActions,
    private lockVault: (keepEditor?: boolean, broadcast?: boolean) => Promise<void>,
  ) {}

  private async uploadSyncedRotation(
    store: LocalStore,
    rotated: Awaited<ReturnType<typeof rotateVaultWithNewAccessKey>>,
    confirmation: RotationRecipients,
    recipients: Awaited<ReturnType<typeof verifyRotationRecipients>>,
  ) {
    const baseVersion = await store.transaction("r", store.meta, async () => {
      if (JSON.stringify(await store.bundle()) !== JSON.stringify(useVault.getState().bundle))
        throw new Error("別の端末で鍵が更新されました。同期してからもう一度お試しください");
      return Number((await store.meta.get("keyVersion"))?.value);
    });
    await requireCurrentRotationTargets(store, rotated.bundle.id, confirmation);
    const grants = await createGrantsForDevices({
      vakBytes: rotated.vakBytes,
      userId: rotated.bundle.id,
      approver: recipients.identity,
      targets: recipients.targets,
      accessKeyVersion: rotated.accessKeyVersion,
    });
    await requireCurrentRotationTargets(store, rotated.bundle.id, confirmation);
    const result = await api.v1.keys.update({
      bundle: rotated.bundle,
      baseVersion,
      nextAccessKeyVersion: rotated.accessKeyVersion,
      grants,
    });
    return result.version;
  }

  private async publishSyncedRotation(params: {
    store: LocalStore;
    bundle: KeyBundle;
    vaultId: string;
    recoveryKey: string;
    confirmation: RotationRecipients;
    epoch: number;
    accountEpoch: number;
  }) {
    const { store, bundle, vaultId, recoveryKey, confirmation, epoch, accountEpoch } = params;
    const prfKey = await assertPasskey(true, store);
    const recipients = await verifyRotationRecipients(store, bundle.id, confirmation);
    this.assertSameScope(epoch, accountEpoch);
    const rotated = await rotateVaultWithNewAccessKey(bundle, vaultId, recoveryKey, prfKey);
    let opened: Unlocked | undefined;
    try {
      opened = await unlockWithAccessKey(rotated.bundle, rotated.vakBytes);
      const sealedVak = await sealRuntimeVak(rotated.vakBytes, rotated.accessKeyVersion);
      this.assertSameScope(epoch, accountEpoch);
      const version = await this.uploadSyncedRotation(store, rotated, confirmation, recipients);
      this.assertSameScope(epoch, accountEpoch);
      return { next: rotated.bundle, version, opened, sealedVak };
    } catch (error) {
      opened?.clear();
      throw error;
    } finally {
      rotated.vakBytes.fill(0);
    }
  }

  private assertSameScope(epoch: number, accountEpoch: number) {
    this.actions().assertNotLocked(epoch);
    if (accountEpoch !== this.runtime.accountGeneration)
      throw new Error("保管庫はロックされています");
  }

  private async reencryptVaultItems(params: {
    store: LocalStore;
    vaultId: string;
    keyVersion: number;
    opened: Unlocked;
    epoch: number;
    accountEpoch: number;
  }) {
    const { store, vaultId, keyVersion, opened, epoch, accountEpoch } = params;
    for (const row of await store.itemsByVault(vaultId)) {
      if (row.item.vaultId !== vaultId) continue;
      this.assertSameScope(epoch, accountEpoch);
      const value = await decryptItem(itemKey(opened, row.item), row.item);
      v.parse(itemSchema, value);
      await store.save(
        await encryptPage(
          requireValue(opened.get(vaultId)),
          { vaultId, keyVersion, id: row.id, deleted: row.item.deleted },
          value,
        ),
      );
    }
  }

  private async executeRotationStep(params: {
    store: LocalStore;
    bundle: KeyBundle;
    vaultId: string;
    password: string;
    recoveryKey: string;
    confirmation?: RotationRecipients;
    cloud: boolean;
    epoch: number;
    accountEpoch: number;
  }) {
    const {
      store,
      bundle,
      vaultId,
      password,
      recoveryKey,
      confirmation,
      cloud,
      epoch,
      accountEpoch,
    } = params;
    if (bundle.passkeyAccess) {
      return this.publishSyncedRotation({
        store,
        bundle,
        vaultId,
        recoveryKey,
        confirmation: requireValue(confirmation),
        epoch,
        accountEpoch,
      });
    }
    const next = await rotateVault(bundle, vaultId, password, recoveryKey);
    this.assertSameScope(epoch, accountEpoch);
    let version: number | undefined;
    if (cloud) {
      await reauthenticate(store);
      const baseVersion = Number((await store.meta.get("keyVersion"))?.value);
      version = (await api.v1.keys.update({ bundle: next, baseVersion })).version;
    }
    const opened = await unlock(next, password, false);
    return { next, version, opened, sealedVak: undefined };
  }

  rotate = async (
    vaultId: string,
    password: string,
    recoveryKey: string,
    confirmation?: RotationRecipients,
  ) => {
    const store = this.runtime.requireStore();
    const accountEpoch = this.runtime.accountGeneration;
    let epoch = this.runtime.lockGeneration;
    await this.runtime.syncDone?.catch(this.actions().reportSyncFailure);
    this.assertSameScope(epoch, accountEpoch);
    const state = useVault.getState();
    const bundle = requireValue(state.bundle);
    const followUp = state.revocationRotation;
    const cloud = await this.actions().requireKeyChangeCloud();
    if (bundle.passkeyAccess && !confirmation) throw new Error("配布先を確認してください");
    window.dispatchEvent(new Event("veylo:flush"));
    await this.runtime.writes;
    this.actions().assertSaved();
    this.assertSameScope(epoch, accountEpoch);
    epoch++;
    await this.lockVault(true);
    this.assertSameScope(epoch, accountEpoch);
    set({ phase: "loading" });
    let opened: Unlocked | undefined;
    try {
      const res = await this.executeRotationStep({
        store,
        bundle,
        vaultId,
        password,
        recoveryKey,
        confirmation,
        cloud,
        epoch,
        accountEpoch,
      });
      opened = res.opened;
      this.assertSameScope(epoch, accountEpoch);
      await this.actions().saveKeyBundle(store, res.next, { version: res.version });
      const vault = requireValue(res.next.vaults.find((entry) => entry.id === vaultId));
      await this.reencryptVaultItems({
        store,
        vaultId,
        keyVersion: vault.keyVersion,
        opened,
        epoch,
        accountEpoch,
      });
      this.assertSameScope(epoch, accountEpoch);
      completeRevocationRotation(followUp, confirmation, vault.keyVersion);
      this.runtime.keys = opened;
      this.runtime.sealedVak = res.sealedVak;
      this.runtime.generation++;
      set({ bundle: res.next, phase: "open" });
      await this.actions().loadWorkspaces();
      await this.actions().refresh();
      await this.actions().syncNow();
      this.assertSameScope(epoch, accountEpoch);
    } catch (error) {
      this.clearFailedRotation(epoch, opened, error);
      set({
        bundle: accountEpoch === this.runtime.accountGeneration ? await store.bundle() : undefined,
        phase: accountEpoch === this.runtime.accountGeneration ? "locked" : "setup",
        items: [],
        selected: null,
        workspaces: [],
        workspaceId: null,
      });
      throw error;
    }
  };

  private clearFailedRotation(epoch: number, opened: Unlocked | undefined, error: unknown) {
    opened?.clear();
    if (epoch !== this.runtime.lockGeneration) throw error;
    this.runtime.keys.clear();
    this.runtime.sealedVak = undefined;
    this.actions().clearPages();
    this.runtime.generation++;
    this.actions().releaseEditor();
  }
}
