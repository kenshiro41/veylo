import * as v from "valibot";
import { updateCloudAccountDisplayName } from "@/application/account/account-display-name.client";
import {
  extractLocalPasskeyRecord,
  loadLocalPasskeys,
  saveLocalPasskeys,
} from "@/application/account/local-passkeys.client";
import { assertPasskey, withSessionChange } from "@/application/account/passkeys.client";
import {
  reconcilePostSpareDisplayName,
  registerSpareWithFreshDisplayName,
} from "@/application/account/spare-passkey-display-name.client";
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
  loadApprovalRequest,
} from "@/application/devices/device-trust.client";
import { type VaultActions } from "@/application/vault-actions.client";
import { type VaultRuntime, useVault } from "@/application/vault-state.client";
import { api } from "@veylo/api-client";
import {
  addPasskeyWrapWithAccessKey,
  enableDeviceKeyAccess,
  unlock,
  unwrapAccessKeyWithRecovery,
} from "@veylo/crypto";
import {
  type DeviceKeyGrant,
  type Envelope,
  type KeyBundle,
  type KeyResponse,
  keyResponseSchema,
  preservesRecoveryKeys,
  requireValue,
} from "@veylo/shared";
import { type LocalStore, readAccountRegistry } from "@veylo/storage";

const set = useVault.setState;

export class VaultAccountKeys {
  constructor(
    private runtime: VaultRuntime,
    private actions: () => VaultActions,
    private related: () => { session: VaultAccountSession },
  ) {}

  private async publishMigratedPasskeyBundle(params: {
    store: LocalStore;
    previous: KeyBundle;
    next: KeyBundle;
    vakBytes: Uint8Array;
    recoveryPublicKey: string;
  }) {
    const { store, previous, next, vakBytes, recoveryPublicKey } = params;
    const baseVersion = await this.keyBaseVersion(store, previous);
    const identity = await loadDeviceIdentity(store);
    const session = useVault.getState().session;
    const grants: DeviceKeyGrant[] = [];
    if (identity && session?.deviceId === identity.deviceId) {
      grants.push(
        await createSelfDeviceGrant(
          identity,
          next.id,
          vakBytes,
          next.passkeyAccess?.keyVersion ?? 1,
        ),
      );
    }
    const { version } = await api.v1.keys.update({
      bundle: next,
      baseVersion,
      recoveryPublicKey,
      ...(grants.length ? { grants } : {}),
    });
    this.runtime.sealedVak = await sealRuntimeVak(vakBytes, next.passkeyAccess?.keyVersion ?? 1);
    await this.commitPasskeyBundle(store, next, version);
  }

  migrateToPasskey = async (recoveryKey: string) => {
    await this.actions().requireKeyChangeCloud();
    const store = this.runtime.requireStore();
    const epoch = this.runtime.lockGeneration;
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

  private async resolveVakForSpare(bundle: KeyBundle, recoveryKey?: string) {
    if (this.runtime.sealedVak) return openRuntimeVak(this.runtime.sealedVak);
    if (!recoveryKey) throw new Error("復旧キーを入力してください");
    const vakBytes = await unwrapAccessKeyWithRecovery(bundle, recoveryKey);
    try {
      this.runtime.sealedVak = await sealRuntimeVak(
        vakBytes,
        bundle.passkeyAccess?.keyVersion ?? 1,
      );
      return vakBytes;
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
    const bundle = requireValue(await store.bundle());
    let postSpare: { bundle: KeyBundle; usedEnvelope: Envelope | null } | undefined;
    await withSessionChange(async () => {
      await assertPasskey(false, store);
      const base = {
        runtime: this.runtime,
        actions: this.actions(),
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
      const vakBytes = await this.resolveVakForSpare(bundle, recoveryKey);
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
            this.actions().assertNotLocked(epoch);
            return { bundle: candidate, baseVersion: await this.keyBaseVersion(store, bundle) };
          },
        });
        const result = registered?.result;
        if (result && candidate) {
          await this.commitPasskeyBundle(store, candidate, result.version);
          const localRecord = extractLocalPasskeyRecord(result.registration, passkeyName);
          if (localRecord) {
            const existing = await loadLocalPasskeys(store);
            await saveLocalPasskeys(store, [
              ...existing.filter((entry) => entry.id !== localRecord.id),
              localRecord,
            ]);
          }
        }
        if (registered)
          postSpare = { bundle: candidate ?? bundle, usedEnvelope: registered.usedEnvelope };
      } finally {
        vakBytes.fill(0);
      }
    });
    if (postSpare)
      reconcilePostSpareDisplayName({ runtime: this.runtime, store, ...postSpare }).catch(() => {});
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

  updateAccountDisplayName = (displayName: string) =>
    updateCloudAccountDisplayName(this.runtime, this.actions(), displayName);

  listLocalPasskeys = () => listStoredLocalPasskeys(this.runtime.requireStore());

  private async keyBaseVersion(store: LocalStore, previous: KeyBundle) {
    return store.transaction("r", store.meta, async () => {
      if (JSON.stringify(await store.bundle()) !== JSON.stringify(previous))
        throw new Error("別の端末で鍵が更新されました。同期してからもう一度お試しください");
      return Number((await store.meta.get("keyVersion"))?.value ?? 0);
    });
  }

  private async commitPasskeyBundle(store: LocalStore, next: KeyBundle, version: number) {
    await this.saveKeyBundle(store, next, { version });
    set({ bundle: next });
    this.runtime.lockChannel?.postMessage("session");
  }

  revokePasskey = (id: string) =>
    withSessionChange(async () => {
      const store = this.runtime.requireStore();
      if (!(await this.isRegisteredVault(store)) && !useVault.getState().session) {
        await revokeLocalPasskeyEntry(store, id);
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
    } = {},
  ) => {
    const { version, verified, approval } = options;
    await store.transaction("rw", store.meta, async () => {
      if (version !== undefined)
        await this.validateRemoteBundle(store, bundle, version, await store.bundle());
      if (verified && JSON.stringify(await this.pendingKeys(store)) !== JSON.stringify(verified))
        throw new Error("別のタブで鍵が更新されました。もう一度解除してください");
      if (approval) {
        if (approval.request.userId !== bundle.id) throw new Error("アカウントと鍵が一致しません");
        await this.assertApprovalSession(store, approval.request);
        await consumeApprovalRequest(store, approval.request, approval.pin);
      }
      await store.meta.put({ key: "bundle", value: bundle });
      if (version !== undefined) await store.meta.put({ key: "keyVersion", value: version });
      await store.meta.delete("pendingKeys");
    });
    set({ pendingKeys: undefined, ...(approval ? { approvalRequest: undefined } : {}) });
  };

  private async assertApprovalSession(store: LocalStore, request: ApprovalRequest) {
    const { session } = useVault.getState();
    const identity = await loadDeviceIdentity(store);
    if (
      !session?.approved ||
      session.userId !== request.userId ||
      session.deviceId !== request.deviceId ||
      identity?.deviceId !== request.deviceId ||
      identity.fingerprint !== request.fingerprint
    )
      throw new Error("端末の承認リクエストまたは鍵が変更されました");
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
    store
      ? v.parse(v.optional(keyResponseSchema), (await store.meta.get("pendingKeys"))?.value)
      : undefined;

  connectKeys = async () => {
    const store = this.runtime.store;
    if (!store) return;
    const accountEpoch = this.runtime.accountGeneration;
    const session = useVault.getState().session;
    const remote = await api.v1.keys.get();
    if (useVault.getState().session !== session || accountEpoch !== this.runtime.accountGeneration)
      return;
    const pending = await store.transaction("rw", store.meta, async () => {
      const bound = session?.userId ?? (await store.meta.get("userId"))?.value;
      if (bound && bound !== remote.bundle.id) throw new Error("アカウントと鍵が一致しません");
      const local = await store.bundle();
      const update = await this.validateRemoteBundle(store, remote.bundle, remote.version, local);
      const approval = session && (await loadApprovalRequest(store, session));
      if (!approval && JSON.stringify(local) === JSON.stringify(remote.bundle)) {
        if (update) await store.meta.put({ key: "keyVersion", value: remote.version });
        await store.meta.delete("pendingKeys");
        return;
      }
      await store.meta.put({ key: "pendingKeys", value: remote });
      return remote;
    });
    if (accountEpoch !== this.runtime.accountGeneration) return;
    if (!pending) {
      set((state) => ({
        bundle: remote.bundle,
        pendingKeys: undefined,
        phase: state.phase === "setup" ? "locked" : state.phase,
      }));
      return;
    }
    if (useVault.getState().phase === "open") await this.actions().lockVault();
    if (useVault.getState().session === session && accountEpoch === this.runtime.accountGeneration)
      set({ pendingKeys: pending, phase: "locked" });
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
    const entry = readAccountRegistry().accounts.find((item) => item.id === store.accountId);
    return Boolean(userId?.value || keyVersion?.value || identity || entry?.kind === "cloud");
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

function assertRecoveryPaths(local: KeyBundle, remote: KeyBundle) {
  if (local.passkeyAccess) {
    if (!remote.passkeyAccess) throw new Error("パスキー解除から旧形式への変更を拒否しました");
    if ((remote.passkeyAccess.keyVersion ?? 1) < (local.passkeyAccess.keyVersion ?? 1))
      throw new Error("鍵バージョンの巻き戻しを検出しました");
  }
  if (!preservesRecoveryKeys(local, remote))
    throw new Error("これまでの復旧キーで開ける鍵が同期データにありません");
}
