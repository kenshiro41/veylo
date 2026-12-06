import * as v from "valibot";
import {
  normalizeRegisterDisplayName,
  persistRegisteredDisplayName,
} from "@/application/account/account-display-name.client";
import { saveLocalPasskeys } from "@/application/account/local-passkeys.client";
import {
  assertPasskey,
  loginWithPasskey,
  withSessionChange,
  type PasskeyKey,
} from "@/application/account/passkeys.client";
import { APPROVAL_CONFIRMATION_REQUIRED } from "@/application/account/vault-account-approval.client";
import { type VaultAccountKeys } from "@/application/account/vault-account-keys.client";
import { type VaultAccountSession } from "@/application/account/vault-account-session.client";
import {
  type RegisteredCloudAccount,
  registerExistingVaultAccount,
} from "@/application/account/vault-cloud-register.client";
import {
  unlockLocalPasskeyVault,
  unlockOfflineSyncedVault,
} from "@/application/account/vault-local-passkey-auth.client";
import {
  maybeUploadSelfGrant,
  unwrapWithPrfOrGrant,
} from "@/application/account/vault-passkey-grants.client";
import {
  commitDeviceIdentity,
  loadDeviceIdentity,
  peekAccountDeviceIdentity,
} from "@/application/devices/device-identity.client";
import { loadApprovalRequest } from "@/application/devices/device-trust.client";
import { type VaultActions } from "@/application/vault-actions.client";
import { isDeviceRevokedError, isReauthRequiredError } from "@/application/vault-core.client";
import { type VaultRuntime, useVault } from "@/application/vault-state.client";
import { ApiError, api } from "@veylo/api-client";
import { type DeviceKeyPair } from "@veylo/crypto";
import { type KeyBundle, type Session, idSchema } from "@veylo/shared";
import {
  type LocalStore,
  readAccountRegistry,
  registerAccount,
  setPendingLogout,
} from "@veylo/storage";

const set = useVault.setState;

type ConnectedAccountResult = Omit<RegisteredCloudAccount, "bundle"> & {
  key?: PasskeyKey;
  bundle?: KeyBundle;
};

const MISSING_GRANT_MESSAGE =
  "この端末の鍵共有データがありません。復旧キーで保管庫を開いてください（次回からパスキーで開けます）";

type ConnectedAccountPayload = ConnectedAccountResult & {
  store: LocalStore;
  mode: "register" | "login";
  epoch: number;
  accountEpoch: number;
  existingStore: LocalStore | null;
  priorIdentity?: DeviceKeyPair;
};

export class VaultAccountAuth {
  constructor(
    private runtime: VaultRuntime,
    private actions: () => VaultActions,
    private related: () => {
      session: VaultAccountSession;
      keys: VaultAccountKeys;
    },
  ) {}

  connect = async (
    mode: "register" | "login",
    recoveryKey?: string,
    passkeyName?: string,
    displayName?: string,
  ) => {
    await this.runtime.initializing;
    await this.runtime.syncDone?.catch(this.actions().reportSyncFailure);
    if (!navigator.onLine) throw new Error("パスキーで開くにはインターネット接続が必要です");
    if (mode === "login" && this.runtime.pendingPasskey && useVault.getState().session?.approved) {
      await this.finishLogin();
      return;
    }
    const normalizedDisplayName = normalizeRegisterDisplayName(mode, displayName);
    const epoch = this.runtime.lockGeneration;
    const connected = await withSessionChange(() =>
      this.establishCloudSession({
        mode,
        recoveryKey,
        passkeyName,
        displayName: normalizedDisplayName,
        epoch,
      }),
    );
    if (!connected.approved) return;
    if (mode === "login") await this.finishLogin();
    else await this.actions().syncNow();
  };

  private async reauthenticateAndSyncKeys(store: LocalStore, epoch: number) {
    const credential = await assertPasskey(true, store);
    this.actions().assertNotLocked(epoch);
    await this.actions().connectKeys();
    return credential;
  }

  private async unlockApprovedSession(epoch: number) {
    const store = this.runtime.requireStore();
    const accountEpoch = this.runtime.accountGeneration;
    const session = useVault.getState().session;
    if (!session?.approved) throw new Error("同期にはパスキーでログインしてください");
    if (await this.requiresApproval(store, session)) {
      throw new Error(APPROVAL_CONFIRMATION_REQUIRED);
    }
    const credential = await this.reauthenticateAndSyncKeys(store, epoch);
    this.actions().assertNotLocked(epoch);
    if (accountEpoch !== this.runtime.accountGeneration) {
      throw new Error("保管庫はロックされています");
    }
    const { pendingKeys, bundle } = useVault.getState();
    const target = pendingKeys?.bundle ?? bundle;
    if (!target?.passkeyAccess) throw new Error("パスキー解除に対応していない保管庫です");
    const vakBytes = await unwrapWithPrfOrGrant({
      store,
      target,
      credential,
      session,
      localBundle: bundle,
    });
    if (!vakBytes) throw new Error(MISSING_GRANT_MESSAGE);
    try {
      this.actions().assertNotLocked(epoch);
      await this.actions().openWithAccessKey(vakBytes, epoch, pendingKeys);
      await maybeUploadSelfGrant(store, session, vakBytes, {
        accessKeyVersion: target.passkeyAccess.keyVersion,
      });
    } finally {
      vakBytes.fill(0);
    }
  }

  unlockWithPasskey = async () => {
    await this.runtime.initializing;
    await this.runtime.syncDone?.catch(this.actions().reportSyncFailure);
    const store = this.runtime.requireStore();
    const epoch = this.runtime.lockGeneration;
    const isCloud =
      (await this.related().keys.isRegisteredVault(store)) || Boolean(useVault.getState().session);
    if (!isCloud) {
      await withSessionChange(() =>
        unlockLocalPasskeyVault({ runtime: this.runtime, store, epoch, actions: this.actions() }),
      );
      return;
    }
    if (!navigator.onLine) {
      await withSessionChange(() =>
        unlockOfflineSyncedVault({
          runtime: this.runtime,
          store,
          epoch,
          actions: this.actions(),
          loadPending: this.related().keys.pendingKeys,
        }),
      );
      return;
    }
    if (await this.resumePendingUnlock()) return;
    try {
      await withSessionChange(() => this.unlockApprovedSession(epoch));
    } catch (error) {
      if (isDeviceRevokedError(error)) {
        await this.related().session.lockRevokedDevice(true);
      } else if (error instanceof ApiError && error.status === 401) {
        this.related().session.clearCloudSession();
      }
      throw error;
    }
    this.actions().syncInBackground();
  };

  private async resumePendingUnlock() {
    const store = this.runtime.store;
    const { session } = useVault.getState();
    if (!store || !this.runtime.pendingPasskey || !session?.approved) return false;
    if (await this.requiresApproval(store, session)) {
      throw new Error(APPROVAL_CONFIRMATION_REQUIRED);
    }
    await this.finishLogin();
    return true;
  }

  private openDisplayNamePatch(
    store: LocalStore,
    epoch: number,
    accountEpoch: number,
    accountDisplayName?: string,
  ) {
    const canPublish =
      epoch === this.runtime.lockGeneration &&
      accountEpoch === this.runtime.accountGeneration &&
      this.runtime.store === store &&
      useVault.getState().phase === "open";
    return canPublish ? { accountDisplayName } : {};
  }

  private async syncBoundAccountState(store: LocalStore, session: Session) {
    const [storedBundle, storedPendingKeys] = await Promise.all([
      store.bundle(),
      this.related().keys.pendingKeys(store),
    ]);
    set({
      bundle: storedBundle,
      pendingKeys: storedPendingKeys,
      accountId: session.userId,
      accountKind: "cloud",
      pendingLogout: false,
      hasLocalVault: readAccountRegistry().accounts.some((entry) => entry.kind === "local"),
      phase: storedBundle || storedPendingKeys ? "locked" : "setup",
    });
  }

  private async persistConnectedBundle(p: ConnectedAccountPayload, bundle: KeyBundle) {
    await this.related().keys.saveKeyBundle(p.store, bundle, {
      version: 1,
      epoch: p.epoch,
      accountEpoch: p.accountEpoch,
      sealedVak: p.sealedVak,
    });
    if (p.mode === "register") {
      await saveLocalPasskeys(p.store, p.localRecord ? [p.localRecord] : []);
    }
    await persistRegisteredDisplayName(p.store, p.encryptedDisplayName);
    if (p.accountEpoch === this.runtime.accountGeneration) {
      set({
        accountKind: "cloud",
        ...this.openDisplayNamePatch(p.store, p.epoch, p.accountEpoch, p.accountDisplayName),
      });
    }
  }

  private async commitConnectedCloudAccount(p: ConnectedAccountPayload) {
    await commitDeviceIdentity(p.store, p.devicePair);
    registerAccount(p.session.userId, "cloud", true);
    setPendingLogout(null);
    this.runtime.serverSessionConfirmedEnded = false;
    if (!p.existingStore) await this.syncBoundAccountState(p.store, p.session);
    if (p.bundle?.passkeyAccess) await this.persistConnectedBundle(p, p.bundle);
    const approvalRequest =
      p.mode === "login"
        ? (await this.related().session.sessionApproval(p.store, p.session, p.priorIdentity))
            .request
        : undefined;
    this.related().session.applyConnectedSession(
      p.session,
      p.devicePair.fingerprint,
      approvalRequest,
    );
    if (p.mode === "login" && p.epoch === this.runtime.lockGeneration) {
      this.related().session.rememberPendingUnlock(p.session, p.epoch, p.key);
    }
    this.runtime.lockChannel?.postMessage("session");
    return p.session;
  }

  private async establishCloudSession(params: {
    mode: "register" | "login";
    recoveryKey: string | undefined;
    passkeyName: string | undefined;
    displayName: string | undefined;
    epoch: number;
  }) {
    const { mode, epoch } = params;
    this.related().session.clearPendingPasskey();
    const existingStore = this.runtime.store;
    const {
      session,
      key,
      bundle,
      devicePair,
      localRecord,
      sealedVak,
      accountDisplayName,
      encryptedDisplayName,
    } = await this.authenticateVault({ ...params, existingStore });
    const store = existingStore ?? (await this.runtime.openStore(session.userId));
    const accountEpoch = this.runtime.accountGeneration;
    const priorIdentity = mode === "login" ? await loadDeviceIdentity(store) : undefined;
    if (!(await this.related().session.acceptSession(store, session))) {
      if (!existingStore) this.runtime.closeStore();
      this.related().session.clearCloudSession();
      await api.v1.logout();
      this.runtime.lockChannel?.postMessage("session");
      throw new Error("このローカル保管庫は別のアカウントに接続されています");
    }
    return this.commitConnectedCloudAccount({
      store,
      session,
      key,
      bundle,
      devicePair,
      localRecord,
      sealedVak,
      mode,
      epoch,
      accountEpoch,
      existingStore,
      priorIdentity,
      accountDisplayName,
      encryptedDisplayName,
    });
  }

  private async loginCloudPasskey(existingStore: LocalStore | null) {
    const local = existingStore ? await existingStore.bundle() : undefined;
    const expectedUserId = existingStore
      ? (local?.id ??
        v.parse(v.optional(idSchema), (await existingStore.meta.get("userId"))?.value))
      : undefined;
    const res = await loginWithPasskey({
      expectedUserId,
      store: existingStore,
      peekLocalDevice: existingStore ? undefined : peekAccountDeviceIdentity,
    });
    return { session: res.session, key: res.key, devicePair: res.devicePair };
  }

  private async authenticateVault(params: {
    mode: "register" | "login";
    recoveryKey: string | undefined;
    passkeyName: string | undefined;
    displayName: string | undefined;
    epoch: number;
    existingStore: LocalStore | null;
  }): Promise<ConnectedAccountResult> {
    if (params.mode === "login") return this.loginCloudPasskey(params.existingStore);
    return registerExistingVaultAccount({
      runtime: this.runtime,
      actions: this.actions(),
      existingStore: params.existingStore,
      recoveryKey: params.recoveryKey,
      passkeyName: params.passkeyName,
      displayName: params.displayName,
      epoch: params.epoch,
    });
  }

  private async finishLogin() {
    await this.actions().syncNow();
    await this.continuePasskeyOpen(true);
  }

  private async unwrapForAutoOpen(
    store: LocalStore,
    ready: NonNullable<ReturnType<VaultAccountAuth["canAutoOpen"]>>,
    explicit: boolean,
    localBundle?: KeyBundle,
  ) {
    try {
      return await unwrapWithPrfOrGrant({
        store,
        target: ready.target,
        credential: ready.proof.credential,
        session: ready.session,
        localBundle,
      });
    } catch (error) {
      if (!explicit && isReauthRequiredError(error)) return;
      throw error;
    }
  }

  private async requiresApproval(store: LocalStore, session: Session) {
    return Boolean((await loadApprovalRequest(store, session)) || !(await store.bundle()));
  }

  async continuePasskeyOpen(explicit = false) {
    const store = this.runtime.store;
    const { session } = useVault.getState();
    if (!store || !session || (await this.requiresApproval(store, session))) return;
    const proof = this.runtime.pendingPasskey;
    this.related().session.clearPendingPasskey();
    const state = useVault.getState();
    const ready = this.canAutoOpen(state, proof);
    if (!ready) return;
    this.actions().assertNotLocked(ready.proof.epoch);
    const vakBytes = await this.unwrapForAutoOpen(store, ready, explicit, state.bundle);
    if (!vakBytes) {
      if (explicit) throw new Error(MISSING_GRANT_MESSAGE);
      return;
    }
    try {
      this.actions().assertNotLocked(ready.proof.epoch);
      await this.actions().openWithAccessKey(vakBytes, ready.proof.epoch, state.pendingKeys);
      await maybeUploadSelfGrant(store, ready.session, vakBytes, {
        accessKeyVersion: ready.target.passkeyAccess?.keyVersion,
      });
    } finally {
      vakBytes.fill(0);
    }
    this.actions().syncInBackground();
  }

  private canAutoOpen(
    state: ReturnType<typeof useVault.getState>,
    proof: VaultRuntime["pendingPasskey"],
  ) {
    if (state.phase !== "locked" || !proof) return;
    const session = state.session;
    if (!session || !session.approved) return;
    const target = state.pendingKeys ? state.pendingKeys.bundle : state.bundle;
    if (!target || !target.passkeyAccess) return;
    if (proof.session.deviceId !== session.deviceId || proof.session.userId !== session.userId) {
      return;
    }
    return { proof, session, target };
  }
}
