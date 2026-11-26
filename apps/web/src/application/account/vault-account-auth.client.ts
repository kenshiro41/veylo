import * as vb from "valibot";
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
  createSelfDeviceGrant,
  loadDeviceIdentity,
  sealRuntimeVak,
} from "@/application/devices/device-identity.client";
import { loadApprovalRequest } from "@/application/devices/device-trust.client";
import { type VaultActions } from "@/application/vault-actions.client";
import { isDeviceRevokedError, isReauthRequiredError } from "@/application/vault-core.client";
import { type SealedVak, type VaultRuntime, db, useVault } from "@/application/vault-state.client";
import { ApiError, api } from "@veylo/api-client";
import { enableDeviceKeyAccess } from "@veylo/crypto";
import { type KeyBundle, type KeyResponse, type Session, idSchema } from "@veylo/shared";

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

  connect = async (mode: "register" | "login", recoveryKey?: string, passkeyName?: string) => {
    await this.runtime.initializing;
    await this.runtime.syncDone?.catch(this.actions().reportSyncFailure);
    if (!navigator.onLine) throw new Error("パスキーで開くにはインターネット接続が必要です");
    if (mode === "login" && this.runtime.pendingPasskey && useVault.getState().session?.approved) {
      await this.finishLogin();
      return;
    }
    const epoch = this.runtime.lockGeneration;
    const connected = await withSessionChange(() =>
      this.establishCloudSession(mode, recoveryKey, passkeyName, epoch),
    );
    if (!connected.approved) return;
    if (mode === "login") await this.finishLogin();
    else await this.actions().syncNow();
  };

  private async reauthenticateAndSyncKeys(epoch: number) {
    const credential = await assertPasskey(true);
    this.actions().assertNotLocked(epoch);
    await this.actions().connectKeys();
    return credential;
  }

  private async unlockApprovedSession(epoch: number) {
    const session = useVault.getState().session;
    if (!session?.approved) throw new Error("同期にはパスキーでログインしてください");
    if (await this.requiresApproval(session)) throw new Error(APPROVAL_CONFIRMATION_REQUIRED);
    const credential = await this.reauthenticateAndSyncKeys(epoch);
    this.actions().assertNotLocked(epoch);
    const { pendingKeys, bundle } = useVault.getState();
    const target = pendingKeys?.bundle ?? bundle;
    if (!target?.passkeyAccess) throw new Error("パスキー解除に対応していない保管庫です");
    const vakBytes = await unwrapWithPrfOrGrant(target, credential, session, bundle);
    if (!vakBytes) throw new Error(MISSING_GRANT_MESSAGE);
    try {
      this.actions().assertNotLocked(epoch);
      await this.actions().openWithAccessKey(vakBytes, epoch, pendingKeys);
      await maybeUploadSelfGrant(session, vakBytes, target.passkeyAccess.keyVersion);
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
    const { session } = useVault.getState();
    if (!this.runtime.pendingPasskey || !session?.approved) return false;
    if (await this.requiresApproval(session)) throw new Error(APPROVAL_CONFIRMATION_REQUIRED);
    await this.finishLogin();
    return true;
  }

  private async establishCloudSession(
    mode: "register" | "login",
    recoveryKey: string | undefined,
    passkeyName: string | undefined,
    epoch: number,
  ) {
    this.related().session.clearPendingPasskey();
    const priorIdentity = mode === "login" ? await loadDeviceIdentity() : undefined;
    const { session, key, bundle, deviceFingerprint } = await this.authenticateVault(
      mode,
      recoveryKey,
      passkeyName,
      epoch,
    );
    if (!(await this.related().session.acceptSession(session))) {
      this.related().session.clearCloudSession();
      await api.v1.logout();
      this.runtime.lockChannel?.postMessage("session");
      throw new Error("このローカル保管庫は別のアカウントに接続されています");
    }
    if (bundle?.passkeyAccess) {
      await this.related().keys.saveKeyBundle(bundle, 1);
      set({ bundle });
    }
    const approvalRequest =
      mode === "login"
        ? (await this.related().session.sessionApproval(session, priorIdentity)).request
        : undefined;
    this.related().session.applyConnectedSession(session, deviceFingerprint, approvalRequest);
    if (mode === "login" && epoch === this.runtime.lockGeneration)
      this.related().session.rememberPendingUnlock(session, epoch, key);
    this.runtime.lockChannel?.postMessage("session");
    return session;
  }

  private async authenticateVault(
    mode: "register" | "login",
    recoveryKey: string | undefined,
    passkeyName: string | undefined,
    epoch: number,
  ): Promise<{
    session: Session;
    key?: PasskeyKey;
    bundle?: KeyBundle;
    deviceFingerprint?: string;
  }> {
    const local = await db.bundle();
    if (mode === "login") {
      const expectedUserId =
        local?.id ?? vb.parse(vb.optional(idSchema), (await db.meta.get("userId"))?.value);
      const res = await loginWithPasskey(expectedUserId);
      return { session: res.session, key: res.key, deviceFingerprint: res.devicePair.fingerprint };
    }
    if (!local) throw new Error("先にこの端末で保管庫を作成してください");
    if (!recoveryKey) throw new Error("同期を設定するには復旧キーを入力してください");
    let nextSealedVak: SealedVak | undefined;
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
          nextSealedVak = await sealRuntimeVak(vakBytes, accessKeyVersion);
          return { bundle: next, recoveryPublicKey, deviceGrant };
        } finally {
          vakBytes.fill(0);
        }
      },
      passkeyName,
    );
    this.runtime.sealedVak = nextSealedVak;
    return {
      session: res.session,
      bundle: res.bundle,
      deviceFingerprint: res.devicePair.fingerprint,
    };
  }

  private async finishLogin() {
    await this.actions().syncNow();
    await this.continuePasskeyOpen(true);
  }

  private async unwrapForAutoOpen(
    ready: NonNullable<ReturnType<VaultAccountAuth["canAutoOpen"]>>,
    explicit: boolean,
    localBundle?: KeyBundle,
  ) {
    try {
      return await unwrapWithPrfOrGrant(
        ready.target,
        ready.proof.credential,
        ready.session,
        localBundle,
      );
    } catch (error) {
      if (!explicit && isReauthRequiredError(error)) return;
      throw error;
    }
  }

  private async requiresApproval(session: Session) {
    return Boolean((await loadApprovalRequest(session)) || !(await db.bundle()));
  }

  async continuePasskeyOpen(explicit = false) {
    const { session } = useVault.getState();
    if (!session || (await this.requiresApproval(session))) return;
    const proof = this.runtime.pendingPasskey;
    this.related().session.clearPendingPasskey();
    const state = useVault.getState();
    const ready = this.canAutoOpen(state, proof);
    if (!ready) return;
    this.actions().assertNotLocked(ready.proof.epoch);
    const vakBytes = await this.unwrapForAutoOpen(ready, explicit, state.bundle);
    if (!vakBytes) {
      if (explicit) throw new Error(MISSING_GRANT_MESSAGE);
      return;
    }
    try {
      this.actions().assertNotLocked(ready.proof.epoch);
      await this.actions().openWithAccessKey(vakBytes, ready.proof.epoch, state.pendingKeys);
      await maybeUploadSelfGrant(ready.session, vakBytes, ready.target.passkeyAccess?.keyVersion);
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
