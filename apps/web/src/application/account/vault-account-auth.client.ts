import * as v from "valibot";
import {
  assertPasskey,
  loginWithPasskey,
  registerPasskey,
  withSessionChange,
  type PasskeyKey,
} from "@/application/account/passkeys.client";
import { APPROVAL_CONFIRMATION_REQUIRED } from "@/application/account/vault-account-approval.client";
import { type VaultAccountKeys } from "@/application/account/vault-account-keys.client";
import { type VaultAccountSession } from "@/application/account/vault-account-session.client";
import {
  maybeUploadSelfGrant,
  unwrapWithPrfOrGrant,
} from "@/application/account/vault-passkey-grants.client";
import {
  commitDeviceIdentity,
  createSelfDeviceGrant,
  loadDeviceIdentity,
  peekAccountDeviceIdentity,
  sealRuntimeVak,
} from "@/application/devices/device-identity.client";
import { loadApprovalRequest } from "@/application/devices/device-trust.client";
import { type VaultActions } from "@/application/vault-actions.client";
import { isDeviceRevokedError, isReauthRequiredError } from "@/application/vault-core.client";
import { type SealedVak, type VaultRuntime, useVault } from "@/application/vault-state.client";
import { ApiError, api } from "@veylo/api-client";
import {
  type DeviceKeyPair,
  enableDeviceKeyAccess,
  encryptAccountDisplayName,
} from "@veylo/crypto";
import {
  accountDisplayNameSchema,
  type Envelope,
  type KeyBundle,
  type KeyResponse,
  type Session,
  idSchema,
} from "@veylo/shared";
import {
  type LocalStore,
  readAccountRegistry,
  registerAccount,
  setPendingLogout,
} from "@veylo/storage";

const set = useVault.setState;

const MISSING_GRANT_MESSAGE =
  "この端末の鍵共有がまだありません。復旧キーで保管庫を開いてください（解除後はパスキーだけで開けます）";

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
    if (await this.requiresApproval(store, session))
      throw new Error(APPROVAL_CONFIRMATION_REQUIRED);
    const credential = await this.reauthenticateAndSyncKeys(store, epoch);
    this.actions().assertNotLocked(epoch);
    if (accountEpoch !== this.runtime.accountGeneration)
      throw new Error("保管庫はロックされています");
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
    if (!navigator.onLine) throw new Error("パスキーで解除するにはインターネット接続が必要です");
    if (await this.resumePendingUnlock()) return;
    const epoch = this.runtime.lockGeneration;
    try {
      await withSessionChange(() => this.unlockApprovedSession(epoch));
    } catch (error) {
      if (isDeviceRevokedError(error)) await this.related().session.lockRevokedDevice(true);
      else if (error instanceof ApiError && error.status === 401)
        this.related().session.clearCloudSession();
      throw error;
    }
    this.actions().syncInBackground();
  };

  private async resumePendingUnlock() {
    const store = this.runtime.store;
    const { session } = useVault.getState();
    if (!store || !this.runtime.pendingPasskey || !session?.approved) return false;
    if (await this.requiresApproval(store, session))
      throw new Error(APPROVAL_CONFIRMATION_REQUIRED);
    await this.finishLogin();
    return true;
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
      pendingLogout: false,
      hasLocalVault: readAccountRegistry().accounts.some((entry) => entry.kind === "local"),
      phase: storedBundle || storedPendingKeys ? "locked" : "setup",
    });
  }

  private async commitConnectedCloudAccount(params: {
    store: LocalStore;
    session: Session;
    key?: PasskeyKey;
    bundle?: KeyBundle;
    devicePair: DeviceKeyPair;
    mode: "register" | "login";
    epoch: number;
    existingStore: LocalStore | null;
    priorIdentity?: DeviceKeyPair;
    accountDisplayName?: string;
    encryptedDisplayName?: Envelope;
  }) {
    const { store, session, key, bundle, devicePair, mode, epoch, existingStore, priorIdentity } =
      params;
    const { accountDisplayName, encryptedDisplayName } = params;
    await commitDeviceIdentity(store, devicePair);
    registerAccount(session.userId, "cloud", true);
    setPendingLogout(null);
    this.runtime.serverSessionConfirmedEnded = false;
    if (!existingStore) await this.syncBoundAccountState(store, session);
    if (bundle?.passkeyAccess) {
      await this.related().keys.saveKeyBundle(store, bundle, { version: 1 });
      if (encryptedDisplayName) {
        await store.meta.put({ key: "encryptedDisplayName", value: encryptedDisplayName });
      }
      set({ bundle, ...(accountDisplayName ? { accountDisplayName } : {}) });
    }
    const approvalRequest =
      mode === "login"
        ? (await this.related().session.sessionApproval(store, session, priorIdentity)).request
        : undefined;
    this.related().session.applyConnectedSession(session, devicePair.fingerprint, approvalRequest);
    if (mode === "login" && epoch === this.runtime.lockGeneration)
      this.related().session.rememberPendingUnlock(session, epoch, key);
    this.runtime.lockChannel?.postMessage("session");
    return session;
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
    const { session, key, bundle, devicePair, accountDisplayName, encryptedDisplayName } =
      await this.authenticateVault({ ...params, existingStore });
    const store = existingStore ?? (await this.runtime.openStore(session.userId));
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
      mode,
      epoch,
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
  }): Promise<{
    session: Session;
    key?: PasskeyKey;
    bundle?: KeyBundle;
    devicePair: DeviceKeyPair;
    accountDisplayName?: string;
    encryptedDisplayName?: Envelope;
  }> {
    const { mode, recoveryKey, passkeyName, displayName, epoch, existingStore } = params;
    if (mode === "login") return this.loginCloudPasskey(existingStore);
    const local = existingStore ? await existingStore.bundle() : undefined;
    if (!existingStore || !local) throw new Error("先にこの端末で保管庫を作成してください");
    if (!recoveryKey) throw new Error("同期を設定するには復旧キーを入力してください");
    let nextSealedVak: SealedVak | undefined;
    let encryptedDisplayName: Envelope | undefined;
    const res = await registerPasskey(
      local,
      async (credential, devicePair) => {
        const {
          bundle: next,
          vakBytes,
          recoveryPublicKey,
        } = await enableDeviceKeyAccess(local, recoveryKey, this.runtime.keys, credential);
        try {
          this.actions().assertNotLocked(epoch);
          const accessKeyVersion = next.passkeyAccess?.keyVersion ?? 1;
          const deviceGrant = await createSelfDeviceGrant(
            devicePair,
            next.id,
            vakBytes,
            accessKeyVersion,
          );
          encryptedDisplayName = displayName
            ? await encryptAccountDisplayName(next, this.runtime.keys, displayName)
            : undefined;
          nextSealedVak = await sealRuntimeVak(vakBytes, accessKeyVersion);
          return {
            bundle: next,
            recoveryPublicKey,
            deviceGrant,
            ...(encryptedDisplayName ? { encryptedDisplayName } : {}),
          };
        } finally {
          vakBytes.fill(0);
        }
      },
      { passkeyName, store: existingStore, accountDisplayName: displayName },
    );
    this.runtime.sealedVak = nextSealedVak;
    return {
      session: res.session,
      bundle: res.bundle,
      devicePair: res.devicePair,
      accountDisplayName: displayName,
      encryptedDisplayName,
    };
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
    if (state.phase !== "locked" || !state.session?.approved || !proof) return;
    if (!currentPasskeyAccess(state.bundle, state.pendingKeys)) return;
    return this.matchAutoOpenTarget(
      proof,
      state.session,
      state.pendingKeys?.bundle ?? state.bundle,
    );
  }

  private matchAutoOpenTarget(
    proof: NonNullable<VaultRuntime["pendingPasskey"]>,
    session: Session,
    target: KeyBundle | undefined,
  ) {
    if (
      !target ||
      proof.session.deviceId !== session.deviceId ||
      proof.session.userId !== session.userId
    )
      return;
    return { proof, session, target };
  }
}

function currentPasskeyAccess(bundle: KeyBundle | undefined, pending: KeyResponse | undefined) {
  return (pending?.bundle ?? bundle)?.passkeyAccess;
}

function normalizeRegisterDisplayName(mode: "register" | "login", displayName?: string) {
  return mode === "register" && displayName !== undefined
    ? v.parse(accountDisplayNameSchema, displayName)
    : undefined;
}
