import {
  assertKeyCommitAllowed,
  assertRecoveryPaths,
  mergeRemoteKeys,
  parsePendingKeys,
  publishCommittedKeyBundle,
  reconcilePublishedKeyState,
} from "@/application/account/key-state.client";
import {
  extractLocalPasskeyRecord,
  loadLocalPasskeys,
  saveLocalPasskeys,
} from "@/application/account/local-passkeys.client";
import {
  assertPasskey,
  registerSpare,
  withSessionChange,
} from "@/application/account/passkeys.client";
import { type VaultAccountSession } from "@/application/account/vault-account-session.client";
import {
  addLocalPasskeyEntry,
  listStoredLocalPasskeys,
  migrateLocalLegacyStore,
  revokeLocalPasskeyEntry,
} from "@/application/account/vault-local-keys.client";
import { type ApprovalCommit } from "@/application/devices/device-approval.client";
import {
  createSelfDeviceGrant,
  loadDeviceIdentity,
  openRuntimeVak,
  sealRuntimeVak,
} from "@/application/devices/device-identity.client";
import {
  type ApprovalRequest,
  consumeApprovalRequest,
} from "@/application/devices/device-trust.client";
import { type VaultActions } from "@/application/vault-actions.client";
import { type SealedVak, type VaultRuntime, useVault } from "@/application/vault-state.client";
import { api } from "@veylo/api-client";
import {
  addPasskeyWrapWithAccessKey,
  enableDeviceKeyAccess,
  unlock,
  unwrapAccessKeyWithRecovery,
} from "@veylo/crypto";
import { type DeviceKeyGrant, type KeyBundle, type KeyResponse, requireValue } from "@veylo/shared";
import { type LocalStore, readAccountRegistry } from "@veylo/storage";

export class VaultAccountKeys {
  constructor(
    private runtime: VaultRuntime,
    private actions: () => VaultActions,
    private related: () => { session: VaultAccountSession },
  ) {}

  private broadcastKeysUpdated(accountId: string | undefined) {
    if (accountId) this.runtime.lockChannel?.postMessage({ type: "keys-updated", accountId });
  }

  private async publishMigratedPasskeyBundle(params: {
    store: LocalStore;
    previous: KeyBundle;
    next: KeyBundle;
    vakBytes: Uint8Array;
    recoveryPublicKey: string;
    epoch: number;
    accountEpoch: number;
  }) {
    const { store, previous, next, vakBytes, recoveryPublicKey, epoch, accountEpoch } = params;
    const baseVersion = await this.keyBaseVersion(store, previous);
    const identity = await loadDeviceIdentity(store);
    const session = useVault.getState().session;
    const grants: DeviceKeyGrant[] = [];
    const akv = next.passkeyAccess?.keyVersion ?? 1;
    if (identity && session?.deviceId === identity.deviceId)
      grants.push(await createSelfDeviceGrant(identity, next.id, vakBytes, akv));
    const sealedVak = await sealRuntimeVak(vakBytes, akv);
    const { version } = await api.v1.keys.update({
      bundle: next,
      baseVersion,
      recoveryPublicKey,
      ...(grants.length ? { grants } : {}),
    });
    await this.commitPasskeyBundle(store, next, { version, epoch, accountEpoch, sealedVak });
  }

  migrateToPasskey = async (recoveryKey: string) => {
    await this.actions().requireKeyChangeCloud();
    const store = this.runtime.requireStore();
    const epoch = this.runtime.lockGeneration;
    const accountEpoch = this.runtime.accountGeneration;
    const bundle = requireValue(await store.bundle());
    await withSessionChange(async () => {
      const credential = await assertPasskey(true, store);
      if (credential && bundle.passkeyAccess?.credentials.some(({ id }) => id === credential.id))
        return;
      const {
        bundle: next,
        vakBytes,
        recoveryPublicKey,
      } = await enableDeviceKeyAccess(bundle, recoveryKey, this.runtime.keys, credential);
      try {
        this.actions().assertNotLocked(epoch);
        await this.publishMigratedPasskeyBundle({
          store,
          previous: bundle,
          next,
          vakBytes,
          recoveryPublicKey,
          epoch,
          accountEpoch,
        });
      } finally {
        vakBytes.fill(0);
      }
    });
  };

  migrateLegacyLocalVault = async (
    recoveryKey: string,
    passkeyName?: string,
    accountLabel?: string,
  ) => {
    const store = this.runtime.requireStore();
    if ((await this.isRegisteredVault(store)) || useVault.getState().session) {
      throw new Error("クラウド同期アカウントは端末設定から移行してください");
    }
    await migrateLocalLegacyStore({
      runtime: this.runtime,
      store,
      epoch: this.runtime.lockGeneration,
      actions: this.actions(),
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
    await this.actions().requireKeyChangeCloud();
    const accountEpoch = this.runtime.accountGeneration;
    const bundle = requireValue(await store.bundle());
    await withSessionChange(async () => {
      await assertPasskey(false, store);
      if (!bundle.passkeyAccess) return registerSpare({ passkeyName });
      const { vakBytes, sealedVak } = await this.resolveVakForSpare(bundle, recoveryKey);
      let candidate: KeyBundle | undefined;
      try {
        const result = await registerSpare({
          passkeyName,
          prepareUnlock: async (credential) => {
            candidate = await addPasskeyWrapWithAccessKey(
              bundle,
              vakBytes,
              credential,
              this.runtime.keys,
            );
            this.actions().assertNotLocked(epoch);
            return { bundle: candidate, baseVersion: await this.keyBaseVersion(store, bundle) };
          },
        });
        if (result && candidate) {
          await this.commitPasskeyBundle(store, candidate, {
            version: result.version,
            epoch,
            accountEpoch,
            sealedVak,
          });
          const localRecord = extractLocalPasskeyRecord(result.registration, passkeyName);
          if (
            localRecord &&
            accountEpoch === this.runtime.accountGeneration &&
            this.runtime.store === store
          ) {
            const existing = await loadLocalPasskeys(store);
            await saveLocalPasskeys(store, [
              ...existing.filter((entry) => entry.id !== localRecord.id),
              localRecord,
            ]);
          }
        }
      } finally {
        vakBytes.fill(0);
      }
    });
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
      actions: this.actions(),
      recoveryKey,
      passkeyName,
    });
  };

  listLocalPasskeys = () => listStoredLocalPasskeys(this.runtime.requireStore());

  private async keyBaseVersion(store: LocalStore, previous: KeyBundle) {
    return store.transaction("r", store.meta, async () => {
      if (JSON.stringify(await store.bundle()) !== JSON.stringify(previous))
        throw new Error("別の端末で鍵が更新されました。同期してからもう一度お試しください");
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
      const existing = await loadLocalPasskeys(store);
      if (existing.some((entry) => entry.id === id)) {
        await saveLocalPasskeys(
          store,
          existing.filter((entry) => entry.id !== id),
        );
      }
      if (res.sessionEnded !== false) {
        this.related().session.clearCloudSession();
        this.runtime.lockChannel?.postMessage("session");
        await this.actions().lockVault();
        return;
      }
      await this.actions().syncNow();
    });

  saveKeyBundle = async (
    store: LocalStore,
    bundle: KeyBundle,
    options: {
      version?: number;
      verified?: KeyResponse;
      approval?: ApprovalCommit;
      expectedBundle?: KeyBundle;
      epoch?: number;
      accountEpoch?: number;
      sealedVak?: SealedVak;
    } = {},
  ) => {
    const { version, verified, approval, expectedBundle, epoch, sealedVak } = options;
    const accountEpoch = options.accountEpoch ?? this.runtime.accountGeneration;
    const published = await this.runtime.trackStorageWork(async () => {
      if (accountEpoch !== this.runtime.accountGeneration || this.runtime.store !== store)
        throw new Error("保管庫はロックされています");
      await store.transaction("rw", store.meta, async () => {
        const currentBundle = await store.bundle();
        if (expectedBundle && JSON.stringify(currentBundle) !== JSON.stringify(expectedBundle))
          throw new Error("別のタブで鍵が更新されました。再度保管庫を開いてからやり直してください");
        if (version !== undefined)
          await this.validateRemoteBundle(store, bundle, version, currentBundle);
        await assertKeyCommitAllowed({ store, bundle, version, verified });
        if (approval) {
          if (approval.request.userId !== bundle.id)
            throw new Error("アカウントと鍵が一致しません");
          await this.assertApprovalSession(store, approval.request);
          await consumeApprovalRequest(store, approval.request, approval.pin);
        }
        await store.meta.put({ key: "bundle", value: bundle });
        if (version !== undefined) await store.meta.put({ key: "keyVersion", value: version });
        await store.meta.delete("pendingKeys");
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
    if (bundle.id !== local.id)
      throw new Error(
        "クラウドには別の保管庫があります。新しいブラウザプロファイルでログインしてください",
      );
    if (JSON.stringify(local) === JSON.stringify(bundle)) return storedVersion !== version;
    if (localVersion > 0 && version === localVersion)
      throw new Error("鍵データの差し替えを検出しました");
    assertRecoveryPaths(local, bundle);
    return true;
  }

  pendingKeys = async (store = this.runtime.store) =>
    store ? parsePendingKeys((await store.meta.get("pendingKeys"))?.value) : undefined;

  connectKeys = async (prefetched?: KeyResponse) => {
    const store = this.runtime.store;
    if (!store) return;
    const accountEpoch = this.runtime.accountGeneration;
    const session = useVault.getState().session;
    const remote = prefetched ?? (await api.v1.keys.get());
    if (useVault.getState().session !== session || accountEpoch !== this.runtime.accountGeneration)
      return;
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
      lockVault: () => this.actions().lockVault(false, false),
      expectedAccountId: accountId,
    });
  };

  verifyMaster = async (recoveryKey: string) => {
    const b = useVault.getState().bundle;
    if (!b) throw new Error("保管庫がありません");
    (await unlock(b, recoveryKey)).clear();
  };

  isRegisteredVault = async (store: LocalStore) => {
    const [userId, keyVersion, identity] = await Promise.all([
      store.meta.get("userId"),
      store.meta.get("keyVersion"),
      loadDeviceIdentity(store),
    ]);
    return Boolean(
      userId?.value ||
      keyVersion?.value ||
      identity ||
      readAccountRegistry().accounts.some(
        (item) => item.id === store.accountId && item.kind === "cloud",
      ),
    );
  };

  requireKeyChangeCloud = async () => {
    const store = this.runtime.requireStore();
    const registered = await this.isRegisteredVault(store);
    const { session } = useVault.getState();
    if ((registered || session) && (!session?.approved || !navigator.onLine))
      throw new Error(
        "クラウド登録済みの保管庫の鍵変更には、端末管理でログイン・端末承認を行い、オンラインで操作してください",
      );
    if (useVault.getState().pendingKeys)
      throw new Error("クラウドの鍵で保管庫を解除してから鍵を変更してください");
    return !!session;
  };
}
