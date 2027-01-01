import * as v from "valibot";
import { cacheMigratedDisplayName } from "@/application/account/account-display-name.client";
import { lockedStateFromSnapshot, readKeyState } from "@/application/account/key-state.client";
import { assertLocalPasskey, loadLocalPasskeys } from "@/application/account/local-passkeys.client";
import { assertPasskey, withSessionChange } from "@/application/account/passkeys.client";
import { readPersonalHistory } from "@/application/account/personal-history.client";
import { sealRuntimeVak } from "@/application/devices/device-identity.client";
import { reconcilePqIdentity } from "@/application/devices/device-migration.client";
import {
  type RotationRecipients,
  completeRevocationRotation,
  requireCurrentRotationTargets,
  prepareRotationGrants,
  verifyRotationRecipients,
} from "@/application/devices/device-rotation.client";
import { type EditorLockLease } from "@/application/lifecycle/editor-lock.client";
import {
  PENDING_ROTATION_UNVERIFIED_MESSAGE,
  dispatchTrackedKeyUpdate,
  readPendingRotation,
} from "@/application/lifecycle/pending-rotation.client";
import { encryptPage } from "@/application/sync/vault-stream.client";
import { type VaultRotationDependencies } from "@/application/vault-dependencies.client";
import { type VaultRuntime, useVault } from "@/application/vault-state.client";
import { itemSchema } from "@veylo/core";
import {
  decryptItem,
  itemKey,
  type RotationRecovery,
  rotateVaultWithNewAccessKey,
  type Unlocked,
  unlockWithAccessKey,
} from "@veylo/crypto";
import { type KeyBundle, type LocalPasskeyRecord, requireValue } from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";

const set = useVault.setState;

export class VaultRotation {
  constructor(
    private runtime: VaultRuntime,
    private actions: VaultRotationDependencies,
    private lockVault: (keepEditor?: boolean, broadcast?: boolean) => Promise<void>,
  ) {}

  private canDispatchRotation(epoch: number, accountEpoch: number, signal: AbortSignal) {
    return (
      epoch === this.runtime.lockGeneration &&
      accountEpoch === this.runtime.accountGeneration &&
      this.runtime.editorLock.status === "held" &&
      this.runtime.editorLock.epoch === epoch &&
      !signal.aborted
    );
  }

  private async uploadSyncedRotation(params: {
    store: LocalStore;
    vaultId: string;
    opened: Unlocked;
    rotated: Awaited<ReturnType<typeof rotateVaultWithNewAccessKey>>;
    recoveryKey: RotationRecovery;
    confirmation: RotationRecipients;
    recipients: Awaited<ReturnType<typeof verifyRotationRecipients>>;
    epoch: number;
    accountEpoch: number;
    signal: AbortSignal;
  }) {
    const { store, vaultId, rotated, confirmation, recipients, epoch, accountEpoch, signal } =
      params;
    const baseVersion = await store.transaction("r", store.meta, async () => {
      if (JSON.stringify(await store.bundle()) !== JSON.stringify(useVault.getState().bundle)) {
        throw new Error("別の端末で鍵が更新されました。同期してからもう一度お試しください");
      }
      return Number((await store.meta.get("keyVersion"))?.value);
    });
    this.assertSameScope(epoch, accountEpoch);
    await requireCurrentRotationTargets(store, rotated.bundle.id, confirmation);
    this.assertSameScope(epoch, accountEpoch);
    const session = useVault.getState().session;
    const previous = session?.userId === rotated.bundle.id && session.encryptedDisplayName;
    const { grants, recoveryChange } = await prepareRotationGrants(store, recipients, rotated, {
      baseVersion,
      recoveryKey: params.recoveryKey,
      profile: previous ? { previous, keys: params.opened } : undefined,
    });
    this.assertSameScope(epoch, accountEpoch);
    await requireCurrentRotationTargets(store, rotated.bundle.id, confirmation);
    const nextVault = requireValue(rotated.bundle.vaults.find((entry) => entry.id === vaultId));
    const version = await dispatchTrackedKeyUpdate({
      store,
      pending: {
        baseVersion,
        vaultId,
        nextKeyVersion: nextVault.keyVersion,
        nextAccessKeyVersion: rotated.accessKeyVersion,
      },
      body: {
        bundle: rotated.bundle,
        baseVersion,
        nextAccessKeyVersion: rotated.accessKeyVersion,
        grants,
        recoveryChange,
      },
      signal,
      canDispatch: () => this.canDispatchRotation(epoch, accountEpoch, signal),
      trackStorageWork: (work) => this.runtime.trackStorageWork(work),
      onPersisted: () => {
        if (store.accountId) {
          this.runtime.lockChannel?.postMessage({
            type: "keys-updated",
            accountId: store.accountId,
          });
        }
      },
    });
    if (recipients.previous) {
      await reconcilePqIdentity(
        store,
        recipients.identity.deviceId,
        recipients.identity.fingerprint,
      );
      this.assertSameScope(epoch, accountEpoch);
      await cacheMigratedDisplayName(
        store,
        rotated.bundle.id,
        recoveryChange?.migrationDisplayName,
      );
    }
    return version;
  }

  private async publishSyncedRotation(params: {
    store: LocalStore;
    bundle: KeyBundle;
    vaultId: string;
    recoveryKey: RotationRecovery;
    confirmation: RotationRecipients;
    epoch: number;
    accountEpoch: number;
    signal: AbortSignal;
  }) {
    const { store, bundle, vaultId, recoveryKey, confirmation, epoch, accountEpoch, signal } =
      params;
    const prfKey = await withSessionChange(() => assertPasskey(true, store), signal);
    const recipients = await verifyRotationRecipients(store, bundle.id, confirmation);
    this.assertSameScope(epoch, accountEpoch);
    const rotated = await rotateVaultWithNewAccessKey(bundle, vaultId, recoveryKey, prfKey);
    let opened: Unlocked | undefined;
    try {
      opened = await unlockWithAccessKey(
        rotated.bundle,
        rotated.vakBytes,
        readPersonalHistory(store),
      );
      const sealedVak = await sealRuntimeVak(rotated.vakBytes, rotated.accessKeyVersion);
      this.assertSameScope(epoch, accountEpoch);
      const version = await this.uploadSyncedRotation({
        opened,
        store,
        vaultId,
        rotated,
        recoveryKey,
        confirmation,
        recipients,
        epoch,
        accountEpoch,
        signal,
      });
      this.assertSameScope(epoch, accountEpoch);
      return {
        next: rotated.bundle,
        version,
        opened,
        sealedVak,
        rotatedRecords: undefined as LocalPasskeyRecord[] | undefined,
      };
    } catch (error) {
      opened?.clear();
      throw error;
    } finally {
      rotated.vakBytes.fill(0);
    }
  }

  private async publishLocalRotation(params: {
    store: LocalStore;
    bundle: KeyBundle;
    vaultId: string;
    recoveryKey: RotationRecovery;
    epoch: number;
    accountEpoch: number;
  }) {
    const { store, bundle, vaultId, recoveryKey, epoch, accountEpoch } = params;
    const records = await loadLocalPasskeys(store);
    const verified = await assertLocalPasskey({
      vaultId: bundle.id,
      allowRecords: records,
      purpose: "local-rotate",
    });
    this.assertSameScope(epoch, accountEpoch);
    const rotated = await rotateVaultWithNewAccessKey(bundle, vaultId, recoveryKey, verified.key);
    let opened: Unlocked | undefined;
    try {
      opened = await unlockWithAccessKey(
        rotated.bundle,
        rotated.vakBytes,
        readPersonalHistory(store),
      );
      const sealedVak = await sealRuntimeVak(rotated.vakBytes, rotated.accessKeyVersion);
      const now = Date.now();
      const rotatedRecords = records
        .filter((entry) => entry.id === verified.id)
        .map((entry) => ({ ...entry, counter: verified.counter, lastUsedAt: now }));
      this.assertSameScope(epoch, accountEpoch);
      return {
        next: rotated.bundle,
        version: undefined,
        opened,
        sealedVak,
        rotatedRecords,
      };
    } catch (error) {
      opened?.clear();
      throw error;
    } finally {
      rotated.vakBytes.fill(0);
    }
  }

  private assertSameScope(epoch: number, accountEpoch: number) {
    this.actions.transition.assertNotLocked(epoch);
    if (accountEpoch !== this.runtime.accountGeneration) {
      throw new Error("保管庫はロックされています");
    }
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
      if (row.item.vaultId !== vaultId || row.item.navigation?.purged) continue;
      this.assertSameScope(epoch, accountEpoch);
      const value = await decryptItem(itemKey(opened, row.item), row.item);
      v.parse(itemSchema, value);
      await store.save(
        await encryptPage(
          requireValue(opened.get(vaultId)),
          { vaultId, keyVersion, id: row.id, deleted: row.item.deleted },
          value,
        ),
        row.item.revisionId,
      );
    }
  }

  private async prepareRotation(confirmation?: RotationRecipients) {
    const store = this.runtime.requireStore();
    const accountEpoch = this.runtime.accountGeneration;
    const epoch = this.runtime.lockGeneration;
    await this.runtime.syncDone?.catch(this.actions.sync.reportSyncFailure);
    this.assertSameScope(epoch, accountEpoch);
    if (await readPendingRotation(store)) throw new Error(PENDING_ROTATION_UNVERIFIED_MESSAGE);
    const state = useVault.getState();
    const bundle = requireValue(state.bundle);
    if (!bundle.passkeyAccess) throw new Error("先にパスキー形式へ移行してください");
    const cloud = await this.actions.keys.requireKeyChangeCloud();
    if (cloud && !confirmation) throw new Error("配布先を確認してください");
    await this.runtime.flushWrites();
    this.actions.documents.assertSaved();
    this.assertSameScope(epoch, accountEpoch);
    return { store, accountEpoch, epoch, bundle, followUp: state.revocationRotation, cloud };
  }

  rotate = async (
    vaultId: string,
    recoveryKey: RotationRecovery,
    confirmation?: RotationRecipients,
  ) => {
    if (typeof recoveryKey !== "string" && !import.meta.env.DEV) {
      throw new Error("復旧キーの再発行は利用できません");
    }
    const prep = await this.prepareRotation(confirmation);
    const { store, accountEpoch, bundle, followUp, cloud } = prep;
    const epoch = prep.epoch + 1;
    await this.lockVault(true);
    await this.actions.transition.runLifecycleTransition(
      epoch,
      async ({ signal }) => {
        this.assertSameScope(epoch, accountEpoch);
        let lockLease: EditorLockLease | null = null;
        let opened: Unlocked | undefined;
        try {
          lockLease = await this.actions.transition.acquireEditor(epoch);
          const snapshot = await readKeyState(store);
          this.assertSameScope(epoch, accountEpoch);
          if (snapshot.pendingRotation) throw new Error(PENDING_ROTATION_UNVERIFIED_MESSAGE);
          if (snapshot.pendingKeys) {
            set({ bundle: snapshot.bundle, pendingKeys: snapshot.pendingKeys });
            throw new Error("クラウドの鍵で保管庫を解除してから鍵を変更してください");
          }
          if (JSON.stringify(snapshot.bundle) !== JSON.stringify(bundle)) {
            throw new Error(
              "別のタブで鍵が更新されました。再度保管庫を開いてからやり直してください",
            );
          }
          set({ phase: "loading" });
          const rotation = { store, bundle, vaultId, recoveryKey, epoch, accountEpoch };
          const res = cloud
            ? await this.publishSyncedRotation({
                ...rotation,
                confirmation: requireValue(confirmation),
                signal,
              })
            : await this.publishLocalRotation(rotation);
          opened = res.opened;
          this.assertSameScope(epoch, accountEpoch);
          const vault = requireValue(res.next.vaults.find((entry) => entry.id === vaultId));
          await this.persistRotation({
            store,
            expectedBundle: bundle,
            migrating: cloud && confirmation?.migration === true,
            ...res,
            vaultId,
            keyVersion: vault.keyVersion,
            epoch,
            accountEpoch,
          });
          this.assertSameScope(epoch, accountEpoch);
          completeRevocationRotation(followUp, confirmation, vault.keyVersion);
          this.runtime.keys = opened;
          this.runtime.sealedVak = res.sealedVak;
          this.runtime.generation++;
          set({ bundle: res.next, phase: "open" });
          await this.actions.workspaces.loadWorkspaces();
          await this.actions.reading.refresh();
          await this.actions.sync.syncNow();
          this.assertSameScope(epoch, accountEpoch);
        } catch (error) {
          await this.clearFailedRotation({
            store,
            epoch,
            accountEpoch,
            opened,
            error,
            lockLease,
          });
          throw error;
        }
      },
      { mode: "committed", bundle, allowPendingRotation: true },
    );
  };

  private async persistRotation(params: {
    store: LocalStore;
    expectedBundle: KeyBundle;
    migrating: boolean;
    next: KeyBundle;
    version: number | undefined;
    rotatedRecords: LocalPasskeyRecord[] | undefined;
    vaultId: string;
    keyVersion: number;
    opened: Unlocked;
    epoch: number;
    accountEpoch: number;
  }) {
    const { store, expectedBundle, next, version, rotatedRecords } = params;
    await this.runtime.trackStorageWork(async () => {
      await this.actions.keys.saveKeyBundle(store, next, {
        version,
        expectedBundle,
        rotatedRecords,
        epoch: params.epoch,
        accountEpoch: params.accountEpoch,
      });
      // PQ migration also needs uncached heads and must resume after a lost response.
      if (!params.migrating) await this.reencryptVaultItems(params);
    });
  }

  private async clearFailedRotation(params: {
    store: LocalStore;
    epoch: number;
    accountEpoch: number;
    opened: Unlocked | undefined;
    error: unknown;
    lockLease: EditorLockLease | null;
  }) {
    const { store, epoch, accountEpoch, opened, error, lockLease } = params;
    opened?.clear();
    if (epoch !== this.runtime.lockGeneration) throw error;
    this.runtime.keys.clear();
    this.runtime.sealedVak = undefined;
    this.actions.documents.clearPages();
    this.runtime.generation++;
    if (lockLease) await this.actions.transition.releaseEditor(lockLease.owner);
    const snapshot =
      accountEpoch === this.runtime.accountGeneration ? await readKeyState(store) : undefined;
    if (epoch !== this.runtime.lockGeneration) throw error;
    set(
      lockedStateFromSnapshot(
        accountEpoch === this.runtime.accountGeneration ? snapshot : undefined,
      ),
    );
  }
}
