import * as v from "valibot";
import {
  assertPasskey,
  type PasskeySignalResult,
  reauthenticate,
  registerSpare,
  signalPasskeyUserDetails,
  withSessionChange,
} from "@/application/account/passkeys.client";
import { type VaultAccountSession } from "@/application/account/vault-account-session.client";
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
  changePassword,
  enableDeviceKeyAccess,
  encryptAccountDisplayName,
  unlock,
  unwrapAccessKeyWithRecovery,
} from "@veylo/crypto";
import {
  accountDisplayNameSchema,
  type DeviceKeyGrant,
  type KeyBundle,
  type KeyResponse,
  keyResponseSchema,
  preservesRecoveryKeys,
  requireValue,
} from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";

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

  updateAccountDisplayName = async (displayName: string): Promise<PasskeySignalResult> => {
    const normalized = v.parse(accountDisplayNameSchema, displayName);
    await this.actions().requireKeyChangeCloud();
    const store = this.runtime.requireStore();
    const epoch = this.runtime.lockGeneration;
    const { bundle, session } = useVault.getState();
    if (!bundle || !session?.approved || session.userId !== bundle.id) {
      throw new Error("承認済みのクラウドアカウントで保管庫を開いてください");
    }
    const encrypted = await encryptAccountDisplayName(bundle, this.runtime.keys, normalized);
    this.actions().assertNotLocked(epoch);
    await api.v1.account.displayName.update({ encryptedDisplayName: encrypted });
    this.actions().assertNotLocked(epoch);
    await store.meta.put({ key: "encryptedDisplayName", value: encrypted });
    const latestSession = useVault.getState().session;
    set({
      accountDisplayName: normalized,
      ...(latestSession?.userId === bundle.id
        ? { session: { ...latestSession, encryptedDisplayName: encrypted } }
        : {}),
    });
    return signalPasskeyUserDetails({
      rpId: latestSession?.rpId ?? session.rpId,
      userId: bundle.id,
      displayName: normalized,
    });
  };

  addPasskey = async (recoveryKey?: string, passkeyName?: string) => {
    await this.actions().requireKeyChangeCloud();
    const store = this.runtime.requireStore();
    const bundle = requireValue(await store.bundle());
    const epoch = this.runtime.lockGeneration;
    const { accountDisplayName, session } = useVault.getState();
    const displayName = session?.userId === bundle.id ? accountDisplayName : undefined;
    await withSessionChange(async () => {
      await assertPasskey(false, store);
      if (!bundle.passkeyAccess) return registerSpare({ passkeyName, displayName });
      const vakBytes = await this.resolveVakForSpare(bundle, recoveryKey);
      let candidate: KeyBundle | undefined;
      try {
        const result = await registerSpare({
          passkeyName,
          displayName,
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
        if (result && candidate) await this.commitPasskeyBundle(store, candidate, result.version);
      } finally {
        vakBytes.fill(0);
      }
    });
  };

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
      await assertPasskey(false, this.runtime.store);
      const res = await api.v1.auth.passkeys.revoke(id);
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

  verifyMaster = async (password: string, recovery = false) => {
    const b = useVault.getState().bundle;
    if (!b) throw new Error("保管庫がありません");
    (await unlock(b, password, recovery)).clear();
  };

  private isRegisteredVault = async (store: LocalStore) => {
    const [userId, keyVersion, bundle] = await Promise.all([
      store.meta.get("userId"),
      store.meta.get("keyVersion"),
      store.bundle(),
    ]);
    return Boolean(userId?.value || keyVersion?.value || bundle?.passkeyAccess);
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

  updatePassword = async (old: string, password: string, recovery = false) => {
    const store = this.runtime.requireStore();
    const bundle = useVault.getState().bundle;
    if (!bundle) return;
    const cloud = await this.requireKeyChangeCloud();
    const next = await changePassword(bundle, old, password, recovery);
    let version: number | undefined;
    if (cloud) {
      await reauthenticate(store);
      const baseVersion = Number((await store.meta.get("keyVersion"))?.value ?? 0);
      const result = await api.v1.keys.update({ bundle: next, baseVersion });
      version = result.version;
    }
    await this.saveKeyBundle(store, next, { version });
    set({ bundle: next });
  };
}

function assertRecoveryPaths(local: KeyBundle, remote: KeyBundle) {
  if (local.passkeyAccess) {
    if (!remote.passkeyAccess)
      throw new Error("パスキー解除からパスワード解除への変更を拒否しました");
    if ((remote.passkeyAccess.keyVersion ?? 1) < (local.passkeyAccess.keyVersion ?? 1))
      throw new Error("鍵バージョンの巻き戻しを検出しました");
  }
  if (!preservesRecoveryKeys(local, remote))
    throw new Error("これまでの復旧キーで開ける鍵が同期データにありません");
}
