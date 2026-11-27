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
import { type SealedVak, type VaultRuntime, db, useVault } from "@/application/vault-state.client";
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

const set = useVault.setState;

export class VaultRotation {
  constructor(
    private runtime: VaultRuntime,
    private actions: () => VaultActions,
    private lockVault: (keepEditor?: boolean, broadcast?: boolean) => Promise<void>,
  ) {}

  private async uploadSyncedRotation(
    rotated: Awaited<ReturnType<typeof rotateVaultWithNewAccessKey>>,
    confirmation: RotationRecipients,
    recipients: Awaited<ReturnType<typeof verifyRotationRecipients>>,
    { epoch, previous }: { epoch: number; previous: KeyBundle },
  ) {
    const baseVersion = await db.transaction("r", db.meta, async () => {
      if (JSON.stringify(await db.bundle()) !== JSON.stringify(previous))
        throw new Error("別の端末で鍵が更新されました。同期してからもう一度お試しください");
      return Number((await db.meta.get("keyVersion"))?.value);
    });
    await requireCurrentRotationTargets(rotated.bundle.id, confirmation);
    this.actions().assertNotLocked(epoch);
    const grants = await createGrantsForDevices({
      vakBytes: rotated.vakBytes,
      userId: rotated.bundle.id,
      approver: recipients.identity,
      targets: recipients.targets,
      accessKeyVersion: rotated.accessKeyVersion,
    });
    await requireCurrentRotationTargets(rotated.bundle.id, confirmation);
    this.actions().assertNotLocked(epoch);
    const result = await api.v1.keys.update({
      bundle: rotated.bundle,
      baseVersion,
      nextAccessKeyVersion: rotated.accessKeyVersion,
      grants,
    });
    return result.version;
  }

  private async publishSyncedRotation(params: {
    bundle: KeyBundle;
    vaultId: string;
    recoveryKey: string;
    confirmation: RotationRecipients;
    epoch: number;
  }) {
    const { bundle, vaultId, recoveryKey, confirmation, epoch } = params;
    const prfKey = await assertPasskey(true);
    const recipients = await verifyRotationRecipients(bundle.id, confirmation);
    this.actions().assertNotLocked(epoch);
    const rotated = await rotateVaultWithNewAccessKey(bundle, vaultId, recoveryKey, prfKey);
    let opened: Unlocked | undefined;
    try {
      opened = await unlockWithAccessKey(rotated.bundle, rotated.vakBytes);
      const sealedVak = await sealRuntimeVak(rotated.vakBytes, rotated.accessKeyVersion);
      this.actions().assertNotLocked(epoch);
      const version = await this.uploadSyncedRotation(rotated, confirmation, recipients, {
        epoch,
        previous: bundle,
      });
      return { next: rotated.bundle, version, opened, sealedVak };
    } catch (error) {
      opened?.clear();
      throw error;
    } finally {
      rotated.vakBytes.fill(0);
    }
  }

  private async reencryptVaultItems(
    vaultId: string,
    keyVersion: number,
    opened: Unlocked,
    epoch: number,
  ) {
    for (const row of await db.items.toArray()) {
      if (row.item.vaultId !== vaultId) continue;
      this.actions().assertNotLocked(epoch);
      const value = await decryptItem(itemKey(opened, row.item), row.item);
      v.parse(itemSchema, value);
      await db.save(
        await encryptPage(
          requireValue(opened.get(vaultId)),
          { vaultId, keyVersion, id: row.id, deleted: row.item.deleted },
          value,
        ),
      );
    }
  }

  rotate = async (
    vaultId: string,
    password: string,
    recoveryKey: string,
    confirmation?: RotationRecipients,
  ) => {
    let epoch = this.runtime.lockGeneration;
    await this.runtime.syncDone?.catch(this.actions().reportSyncFailure);
    this.actions().assertNotLocked(epoch);
    const state = useVault.getState();
    const bundle = requireValue(state.bundle);
    const followUp = state.revocationRotation;
    const cloud = await this.actions().requireKeyChangeCloud();
    if (bundle.passkeyAccess && !confirmation) throw new Error("配布先を確認してください");
    window.dispatchEvent(new Event("veylo:flush"));
    await this.runtime.writes;
    this.actions().assertSaved();
    this.actions().assertNotLocked(epoch);
    epoch++;
    await this.lockVault(true);
    this.actions().assertNotLocked(epoch);
    set({ phase: "loading" });
    let opened: Unlocked | undefined;
    try {
      let next: KeyBundle;
      let version: number | undefined;
      let sealedVak: SealedVak | undefined;
      if (bundle.passkeyAccess) {
        const res = await this.publishSyncedRotation({
          bundle,
          vaultId,
          recoveryKey,
          confirmation: requireValue(confirmation),
          epoch,
        });
        next = res.next;
        version = res.version;
        opened = res.opened;
        sealedVak = res.sealedVak;
      } else {
        next = await rotateVault(bundle, vaultId, password, recoveryKey);
        this.actions().assertNotLocked(epoch);
        if (cloud) {
          await reauthenticate();
          const baseVersion = Number((await db.meta.get("keyVersion"))?.value);
          version = (await api.v1.keys.update({ bundle: next, baseVersion })).version;
        }
        opened = await unlock(next, password, false);
      }
      this.actions().assertNotLocked(epoch);
      await this.actions().saveKeyBundle(next, version);
      const vault = requireValue(next.vaults.find((entry) => entry.id === vaultId));
      await this.reencryptVaultItems(vaultId, vault.keyVersion, opened, epoch);
      this.actions().assertNotLocked(epoch);
      completeRevocationRotation(followUp, confirmation, vault.keyVersion);
      this.runtime.keys = opened;
      this.runtime.sealedVak = sealedVak;
      this.runtime.generation++;
      set({ bundle: next, phase: "open" });
      await this.actions().loadWorkspaces();
      await this.actions().refresh();
      await this.actions().syncNow();
      this.actions().assertNotLocked(epoch);
    } catch (error) {
      this.clearFailedRotation(epoch, opened, error);
      set({
        bundle: await db.bundle(),
        phase: "locked",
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
