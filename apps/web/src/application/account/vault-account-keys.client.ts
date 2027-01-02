import {
  removeCloudAccountAvatar,
  updateCloudAccountAvatar,
} from "@/application/account/account-avatar.client";
import { updateCloudAccountDisplayName } from "@/application/account/account-display-name.client";
import type { AvatarCrop } from "@/application/account/avatar-crop";
import {
  assertKeyCommitAllowed,
  assertRecoveryPaths,
  requireCloudForKeyChange,
  isRegisteredCloudVault,
  mergeRemoteKeys,
  parsePendingKeys,
  publishCommittedKeyBundle,
  reconcilePublishedKeyState,
} from "@/application/account/key-state.client";
import {
  rememberActiveLocalPasskey,
  saveLocalPasskeys,
  removeLocalPasskey,
} from "@/application/account/local-passkeys.client";
import { assertPasskey, withSessionChange } from "@/application/account/passkeys.client";
import {
  readPersonalHistory,
  writePersonalHistory,
} from "@/application/account/personal-history.client";
import {
  reconcilePostSpareDisplayName,
  registerSpareWithFreshDisplayName,
} from "@/application/account/spare-passkey-display-name.client";
import {
  addLocalPasskeyEntry,
  listStoredLocalPasskeys,
  migrateLocalLegacyStore,
  revokeLocalPasskeyEntry,
} from "@/application/account/vault-local-keys.client";
import { migrateCloudPasskey } from "@/application/account/vault-passkey-migration.client";
import { type ApprovalCommit } from "@/application/devices/device-approval.client";
import {
  loadDeviceIdentity,
  openRuntimeVak,
  sealRuntimeVak,
} from "@/application/devices/device-identity.client";
import {
  type ApprovalRequest,
  consumeApprovalRequest,
} from "@/application/devices/device-trust.client";
import { type VaultAccountKeysDependencies } from "@/application/vault-dependencies.client";
import { type SealedVak, type VaultRuntime, useVault } from "@/application/vault-state.client";
import { syncWorkspaceProfiles } from "@/application/workspaces/workspace-profile-sync.client";
import { api } from "@veylo/api-client";
import { addPasskeyWrapWithAccessKey, unlock, unwrapAccessKeyWithRecovery } from "@veylo/crypto";
import {
  type Envelope,
  type KeyBundle,
  type KeyResponse,
  type LocalPasskeyRecord,
  requireValue,
} from "@veylo/shared";
import { type KeyHistorySegment } from "@veylo/shared/key-history";
import { type LocalStore } from "@veylo/storage";

export class VaultAccountKeys {
  constructor(
    private runtime: VaultRuntime,
    private actions: VaultAccountKeysDependencies,
  ) {}

  private broadcastKeysUpdated(accountId: string | undefined) {
    if (accountId) this.runtime.lockChannel?.postMessage({ type: "keys-updated", accountId });
  }

  migrateToPasskey = (recoveryKey: string) =>
    migrateCloudPasskey({
      runtime: this.runtime,
      actions: { keys: this, session: this.actions.session, transition: this.actions.transition },
      recoveryKey,
      keyBaseVersion: (store, bundle) => this.keyBaseVersion(store, bundle),
      commitBundle: (store, bundle, options) => this.commitPasskeyBundle(store, bundle, options),
    });

  migrateLegacyLocalVault = async (
    recoveryKey: string,
    passkeyName?: string,
    accountLabel?: string,
  ) => {
    const store = this.runtime.requireStore();
    if ((await this.isRegisteredVault(store)) || useVault.getState().session) {
      throw new Error(
        "クラウド同期アカウントは「設定とセキュリティ → アカウントと端末」から移行してください",
      );
    }
    await migrateLocalLegacyStore({
      runtime: this.runtime,
      store,
      epoch: this.runtime.lockGeneration,
      actions: this.actions,
      recoveryKey,
      passkeyName,
      accountLabel,
    });
  };

  private async resolveVakForSpare(
    bundle: KeyBundle,
    recoveryKey?: string,
  ): Promise<{ vakBytes: Uint8Array; sealedVak?: SealedVak }> {
    if (this.runtime.sealedVak) return { vakBytes: await openRuntimeVak(this.runtime.sealedVak) };
    if (!recoveryKey) throw new Error("復旧キーを入力してください");
    const vakBytes = await unwrapAccessKeyWithRecovery(bundle, recoveryKey);
    try {
      const sealedVak = await sealRuntimeVak(vakBytes, bundle.passkeyAccess?.keyVersion ?? 1);
      return { vakBytes, sealedVak };
    } catch (error) {
      vakBytes.fill(0);
      throw error;
    }
  }

  private async addCloudPasskey(
    store: LocalStore,
    epoch: number,
    recoveryKey?: string,
    passkeyName?: string,
  ) {
    await this.requireKeyChangeCloud();
    const accountEpoch = this.runtime.accountGeneration;
    const bundle = requireValue(await store.bundle());
    let postSpare: { bundle: KeyBundle; usedEnvelope: Envelope | null } | undefined;
    await withSessionChange(async () => {
      await assertPasskey(false, store);
      const base = {
        runtime: this.runtime,
        actions: { transition: this.actions.transition },
        store,
        bundle,
        lockEpoch: epoch,
        passkeyName,
      };
      if (!bundle.passkeyAccess) {
        const registered = await registerSpareWithFreshDisplayName(base);
        if (registered) postSpare = { bundle, usedEnvelope: registered.usedEnvelope };
        return;
      }
      const { vakBytes, sealedVak } = await this.resolveVakForSpare(bundle, recoveryKey);
      let candidate: KeyBundle | undefined;
      try {
        const registered = await registerSpareWithFreshDisplayName({
          ...base,
          prepareUnlock: async (credential) => {
            candidate = await addPasskeyWrapWithAccessKey(
              bundle,
              vakBytes,
              credential,
              this.runtime.keys,
            );
            this.actions.transition.assertNotLocked(epoch);
            return { bundle: candidate, baseVersion: await this.keyBaseVersion(store, bundle) };
          },
        });
        const result = registered?.result;
        if (result && candidate) {
          await this.commitPasskeyBundle(store, candidate, {
            version: result.version,
            epoch,
            accountEpoch,
            sealedVak,
          });
          await rememberActiveLocalPasskey({
            runtime: this.runtime,
            store,
            accountEpoch,
            registration: result.registration,
            passkeyName,
          });
        }
        if (registered) {
          postSpare = { bundle: candidate ?? bundle, usedEnvelope: registered.usedEnvelope };
        }
      } finally {
        vakBytes.fill(0);
      }
    });
    if (postSpare) {
      reconcilePostSpareDisplayName({ runtime: this.runtime, store, ...postSpare }).catch(() => {});
    }
  }

  addPasskey = async (recoveryKey?: string, passkeyName?: string) => {
    const store = this.runtime.requireStore();
    const epoch = this.runtime.lockGeneration;
    if ((await this.isRegisteredVault(store)) || useVault.getState().session) {
      await this.addCloudPasskey(store, epoch, recoveryKey, passkeyName);
      return;
    }
    await addLocalPasskeyEntry({
      runtime: this.runtime,
      store,
      epoch,
      recoveryKey,
      passkeyName,
    });
  };

  updateAccountDisplayName = async (displayName: string) => {
    const result = await updateCloudAccountDisplayName(
      this.runtime,
      { keys: this, transition: this.actions.transition },
      displayName,
    );
    syncWorkspaceProfiles(this.runtime).catch(() => {});
    return result;
  };

  updateAccountAvatar = async (file: File, crop?: AvatarCrop) => {
    await updateCloudAccountAvatar(
      this.runtime,
      { keys: this, transition: this.actions.transition },
      file,
      crop,
    );
    syncWorkspaceProfiles(this.runtime).catch(() => {});
  };

  removeAccountAvatar = async () => {
    await removeCloudAccountAvatar(this.runtime, {
      keys: this,
      transition: this.actions.transition,
    });
    syncWorkspaceProfiles(this.runtime).catch(() => {});
  };

  listLocalPasskeys = () => listStoredLocalPasskeys(this.runtime.requireStore());

  private async keyBaseVersion(store: LocalStore, previous: KeyBundle) {
    return store.transaction("r", store.meta, async () => {
      if (JSON.stringify(await store.bundle()) !== JSON.stringify(previous)) {
        throw new Error("別の端末で鍵が更新されました。同期してからもう一度お試しください");
      }
      return Number((await store.meta.get("keyVersion"))?.value ?? 0);
    });
  }

  private async commitPasskeyBundle(
    store: LocalStore,
    next: KeyBundle,
    options: { version: number; epoch: number; accountEpoch: number; sealedVak?: SealedVak },
  ) {
    await this.saveKeyBundle(store, next, options);
    this.runtime.lockChannel?.postMessage("session");
  }

  revokePasskey = (id: string) =>
    withSessionChange(async () => {
      const store = this.runtime.requireStore();
      if (!(await this.isRegisteredVault(store)) && !useVault.getState().session) {
        await revokeLocalPasskeyEntry(this.runtime, store, id);
        return;
      }
      await assertPasskey(false, store);
      const res = await api.v1.auth.passkeys.revoke(id);
      await removeLocalPasskey(store, id);
      if (res.sessionEnded !== false) {
        this.actions.session.clearCloudSession();
        this.runtime.lockChannel?.postMessage("session");
        await this.actions.lifecycle.lockVault();
        return;
      }
      await this.actions.sync.syncNow();
    });

  saveKeyBundle = async (
    store: LocalStore,
    bundle: KeyBundle,
    options: {
      version?: number;
      verified?: KeyResponse;
      approval?: ApprovalCommit;
      expectedBundle?: KeyBundle;
      rotatedRecords?: LocalPasskeyRecord[];
      epoch?: number;
      accountEpoch?: number;
      sealedVak?: SealedVak;
      history?: readonly KeyHistorySegment[];
    } = {},
  ) => {
    const { version, verified, approval, expectedBundle, epoch, sealedVak, history = [] } = options;
    const accountEpoch = options.accountEpoch ?? this.runtime.accountGeneration;
    const published = await this.runtime.trackStorageWork(async () => {
      if (accountEpoch !== this.runtime.accountGeneration || this.runtime.store !== store) {
        throw new Error("保管庫はロックされています");
      }
      await store.transaction("rw", store.meta, async () => {
        const currentBundle = await store.bundle();
        if (expectedBundle && JSON.stringify(currentBundle) !== JSON.stringify(expectedBundle)) {
          throw new Error("別のタブで鍵が更新されました。再度保管庫を開いてからやり直してください");
        }
        if (version !== undefined) {
          await this.validateRemoteBundle(store, bundle, version, currentBundle);
        }
        await assertKeyCommitAllowed({ store, bundle, version, verified });
        if (approval) {
          if (approval.request.userId !== bundle.id) {
            throw new Error("アカウントと鍵が一致しません");
          }
          await this.assertApprovalSession(store, approval.request);
          await consumeApprovalRequest(
            store,
            approval.request,
            approval.pin,
            approval.assertCurrent,
          );
        }
        await writePersonalHistory(store, bundle, history);
        if (options.rotatedRecords) await saveLocalPasskeys(store, options.rotatedRecords);
        await store.meta.put({ key: "bundle", value: bundle });
        if (version !== undefined) await store.meta.put({ key: "keyVersion", value: version });
        await store.meta.delete("pendingKeys");
        approval?.assertCurrent?.();
      });
      return publishCommittedKeyBundle({
        runtime: this.runtime,
        store,
        accountEpoch,
        lockEpoch: epoch,
        bundle,
        sealedVak,
        clearApproval: Boolean(approval),
      });
    });
    this.broadcastKeysUpdated(store.accountId);
    if (!published) await this.handleRemoteKeysUpdated();
  };

  private async assertApprovalSession(store: LocalStore, request: ApprovalRequest) {
    const { session } = useVault.getState();
    const identity = await loadDeviceIdentity(store);
    const valid =
      session?.approved &&
      session.userId === request.userId &&
      session.deviceId === request.deviceId &&
      identity?.deviceId === request.deviceId &&
      identity.fingerprint === request.fingerprint;
    if (!valid) throw new Error("端末の承認リクエストまたは鍵が変更されました");
  }

  pendingKeys = async (store = this.runtime.store) =>
    store ? parsePendingKeys((await store.meta.get("pendingKeys"))?.value) : undefined;

  connectKeys = async (prefetched?: KeyResponse) => {
    const store = this.runtime.store;
    if (!store) return;
    const accountEpoch = this.runtime.accountGeneration;
    const session = useVault.getState().session;
    const remote = prefetched ?? (await api.v1.keys.get());
    if (
      useVault.getState().session !== session ||
      accountEpoch !== this.runtime.accountGeneration
    ) {
      return;
    }
    const changed = await this.runtime.trackStorageWork(() =>
      store.transaction("rw", store.meta, () =>
        mergeRemoteKeys({
          store,
          session,
          remote,
          validateRemoteBundle: (target, bundle, version, local) =>
            this.validateRemoteBundle(target, bundle, version, local),
        }),
      ),
    );
    if (accountEpoch !== this.runtime.accountGeneration) return;
    if (changed) this.broadcastKeysUpdated(store.accountId);
    await this.handleRemoteKeysUpdated();
  };

  handleRemoteKeysUpdated = async (accountId?: string) => {
    await reconcilePublishedKeyState({
      runtime: this.runtime,
      lockVault: () => this.actions.lifecycle.lockVault(false, false),
      expectedAccountId: accountId,
    });
  };

  verifyMaster = async (recoveryKey: string) => {
    const b = useVault.getState().bundle;
    if (!b) throw new Error("保管庫がありません");
    (await unlock(b, recoveryKey, readPersonalHistory(this.runtime.requireStore()))).clear();
  };

  isRegisteredVault = isRegisteredCloudVault;

  private async validateRemoteBundle(
    store: LocalStore,
    bundle: KeyBundle,
    version: number,
    local: KeyBundle | undefined,
  ) {
    const storedVersion = (await store.meta.get("keyVersion"))?.value;
    const localVersion = Number(storedVersion ?? 0);
    if (version < localVersion) throw new Error("鍵バージョンの巻き戻しを検出しました");
    if (!local) return true;
    if (bundle.id !== local.id) {
      throw new Error(
        "クラウドには別の保管庫があります。新しいブラウザプロファイルでログインしてください",
      );
    }
    if (JSON.stringify(local) === JSON.stringify(bundle)) return storedVersion !== version;
    if (localVersion > 0 && version === localVersion) {
      throw new Error("鍵データの差し替えを検出しました");
    }
    assertRecoveryPaths(local, bundle);
    return true;
  }

  requireKeyChangeCloud = () => requireCloudForKeyChange(this.runtime.requireStore());
}
