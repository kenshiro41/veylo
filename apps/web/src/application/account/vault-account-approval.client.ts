import {
  assertPasskey,
  withSessionChange,
  type PasskeyKey,
} from "@/application/account/passkeys.client";
import { type VaultAccountAuth } from "@/application/account/vault-account-auth.client";
import { type VaultAccountKeys } from "@/application/account/vault-account-keys.client";
import { type VaultAccountSession } from "@/application/account/vault-account-session.client";
import { maybeUploadSelfGrant } from "@/application/account/vault-passkey-grants.client";
import { verifyApprovalConfirmation } from "@/application/devices/device-approval.client";
import { claimDeviceGrant, loadDeviceIdentity } from "@/application/devices/device-identity.client";
import {
  assertApprovalFresh,
  startOobApproval,
  switchToManualApproval,
  verifyOobConfirmation,
} from "@/application/devices/device-oob.client";
import {
  type ApprovalRequest,
  loadApprovalRequest,
} from "@/application/devices/device-trust.client";
import { type VaultActions } from "@/application/vault-actions.client";
import { isDeviceRevokedError, isReauthRequiredError } from "@/application/vault-core.client";
import {
  type ApprovalCheckOutcome,
  type VaultRuntime,
  useVault,
} from "@/application/vault-state.client";
import { unwrapAccessKeyWithPasskey, unwrapVaultAccessKeyForDevice } from "@veylo/crypto";
import { type KeyBundle, type Session, requireValue } from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";

const set = useVault.setState;

const APPROVAL_INVALID_NOTICE =
  "この端末の承認リクエストは拒否されたか、無効になりました。もう一度ログインしてください。";
export const APPROVAL_CONFIRMATION_REQUIRED =
  "承認済み端末から受け取った承認確認情報を入力してください";
const APPROVED_PASSKEY_NOTICE =
  "この端末が承認されました。パスキーで再認証して保管庫を解除してください。";
const APPROVED_MISSING_GRANT_NOTICE =
  "この端末が承認されました。鍵共有がまだ保存されていないため、パスキーで再認証するか、復旧キーで保管庫を解除してください。";

export class VaultAccountApproval {
  constructor(
    private runtime: VaultRuntime,
    private actions: () => VaultActions,
    private related: () => {
      session: VaultAccountSession;
      keys: VaultAccountKeys;
      auth: VaultAccountAuth;
    },
  ) {}

  renewDeviceApproval = () => switchToManualApproval(this.runtime);
  startOobApproval = async (automatic = false) => {
    if (automatic) {
      const { session, approvalRequest } = useVault.getState();
      if (!session || session.approved || !approvalRequest) return;
      const proof = this.related().session.pendingUnlockProof(session, this.runtime.lockGeneration);
      if (!proof || proof.approvalStarted) return;
      proof.approvalStarted = true;
    }
    await startOobApproval(this.runtime, automatic);
  };

  confirmDeviceApproval = async (confirmation: string) => {
    if (!confirmation.trim() && !this.runtime.oobApproval) {
      throw new Error(APPROVAL_CONFIRMATION_REQUIRED);
    }
    const { sessionGeneration, lockGeneration } = this.runtime;
    await this.related().session.refreshSession();
    if (sessionGeneration !== this.runtime.sessionGeneration) {
      throw new Error("端末またはセッションが変更されました");
    }
    this.actions().assertNotLocked(lockGeneration);
    const { session } = useVault.getState();
    if (!session?.approved) throw new Error("承認済みの端末でこの端末を承認してください");
    await this.unlockApprovedDevice(session, confirmation);
  };

  private async unlockApprovedDevice(session: Session, confirmation?: string) {
    const { accountGeneration, lockGeneration: epoch } = this.runtime;
    const store = this.runtime.requireStore(session.userId);
    try {
      const opened = await withSessionChange(async () => {
        this.assertApprovalSession(session, epoch);
        const request = await loadApprovalRequest(store, session);
        this.assertApprovalSession(session, epoch);
        const active = this.runtime.oobApproval;
        const proof = this.related().session.pendingUnlockProof(session, epoch);
        if (confirmation === undefined && !this.canAutoConfirm(request, active, proof)) {
          return false;
        }
        if (!request) throw new Error("この端末の承認リクエストは確認済みか、有効ではありません");
        const credential = proof ? proof.credential : await assertPasskey(true, store);
        await this.openConfirmedDevice({
          store,
          session,
          request,
          epoch,
          active,
          credential,
          confirmation,
          assertProof:
            confirmation === undefined
              ? () => {
                  if (this.related().session.pendingUnlockProof(session, epoch) !== proof) {
                    throw new Error("承認されました。パスキーで開いてください。");
                  }
                }
              : undefined,
        });
        return true;
      });
      if (opened) this.actions().syncInBackground();
    } catch (error) {
      if (
        useVault.getState().session !== session ||
        this.runtime.accountGeneration !== accountGeneration ||
        this.runtime.store !== store
      ) {
        throw error;
      }
      if (isDeviceRevokedError(error)) await this.related().session.lockRevokedDevice(true);
      if (isReauthRequiredError(error)) {
        this.related().session.clearPendingPasskey();
        if (confirmation === undefined) return;
      }
      throw error;
    }
  }

  private canAutoConfirm(
    request: ApprovalRequest | undefined,
    active: VaultRuntime["oobApproval"],
    proof: VaultRuntime["pendingPasskey"],
  ) {
    return Boolean(
      proof &&
      request?.method === "oob" &&
      active?.payload.requestId === request.nonce &&
      useVault.getState().phase !== "open",
    );
  }

  private async openConfirmedDevice({
    store,
    session,
    request,
    epoch,
    active,
    credential,
    confirmation,
    assertProof,
  }: {
    store: LocalStore;
    session: Session;
    request: ApprovalRequest;
    epoch: number;
    active: VaultRuntime["oobApproval"];
    credential?: PasskeyKey;
    confirmation?: string;
    assertProof?: () => void;
  }) {
    this.actions().assertNotLocked(epoch);
    await this.actions().connectKeys();
    this.actions().assertNotLocked(epoch);
    const { keys, identity } = await this.confirmationTarget(store, session, request);
    const keyVersion = requireValue(keys.bundle.passkeyAccess).keyVersion ?? 1;
    const claimed = await claimDeviceGrant(identity, keyVersion);
    const pin =
      request.method === "oob"
        ? await verifyOobConfirmation({
            store,
            marker: request,
            active: requireValue(active),
            claimed,
            keys,
          })
        : await verifyApprovalConfirmation({
            store,
            request,
            confirmation: requireValue(confirmation),
            claimed,
            keys,
          });
    const assertCurrent = () => {
      this.assertApprovalSession(session, epoch);
      this.assertCurrentApproval(request, active);
      assertProof?.();
    };
    assertCurrent();
    const vakBytes = await unwrapVaultAccessKeyForDevice({
      grant: claimed.grant,
      userId: request.userId,
      approverPublicKey: pin.signPublicKey,
      targetDevice: identity,
      expectedAccessKeyVersion: keyVersion,
    });
    try {
      if (credential) await this.verifyApprovalPrf(keys.bundle, credential, vakBytes);
      this.actions().assertNotLocked(epoch);
      assertCurrent();
      await this.actions().openWithAccessKey(vakBytes, epoch, keys, {
        request,
        pin,
        assertCurrent,
      });
      if (this.runtime.oobApproval === active) this.runtime.clearOobApproval();
      await maybeUploadSelfGrant(store, session, vakBytes, {
        accessKeyVersion: claimed.grant.accessKeyVersion,
        replace: true,
      });
    } finally {
      vakBytes.fill(0);
    }
  }

  private assertApprovalSession(session: Session, epoch: number) {
    this.actions().assertNotLocked(epoch);
    if (useVault.getState().session !== session) {
      throw new Error("端末の承認リクエストまたは鍵が変更されました");
    }
  }

  private assertCurrentApproval(request: ApprovalRequest, active: VaultRuntime["oobApproval"]) {
    if (request.method !== "oob") return;
    if (!active || this.runtime.oobApproval !== active) {
      throw new Error("端末の承認リクエストが変更されました");
    }
    assertApprovalFresh(active.request, active.deadline);
  }

  private async confirmationTarget(store: LocalStore, session: Session, request: ApprovalRequest) {
    const keys = await this.related().keys.pendingKeys(store);
    const identity = await loadDeviceIdentity(store);
    if (
      !keys ||
      identity?.deviceId !== request.deviceId ||
      identity.fingerprint !== request.fingerprint ||
      useVault.getState().session !== session
    ) {
      throw new Error("端末の承認リクエストまたは鍵が変更されました");
    }
    return { keys, identity };
  }

  private async verifyApprovalPrf(bundle: KeyBundle, credential: PasskeyKey, vakBytes: Uint8Array) {
    const prfVak = await unwrapAccessKeyWithPasskey(bundle, credential).catch(() => null);
    if (!prfVak) return; // A passkey without a wrap for this generation uses the verified Grant.
    try {
      if (!prfVak.every((value, index) => value === vakBytes[index])) {
        throw new Error("パスキーと端末の鍵共有が一致しません");
      }
    } finally {
      prfVak.fill(0);
    }
  }

  private noticeAfterApproval(wasPending: boolean, session: Session) {
    const state = useVault.getState();
    if (state.phase === "open") {
      if (state.approvalNotice) set({ approvalNotice: undefined });
      return;
    }
    if (state.approvalRequest) {
      set({
        approvalNotice:
          state.approvalRequest.method === "oob" ? undefined : APPROVAL_CONFIRMATION_REQUIRED,
      });
      return;
    }
    if (wasPending) {
      set({ approvalNotice: approvedUnlockNotice(state, session) });
      return;
    }
    if (session.hasGrant && state.approvalNotice === APPROVED_MISSING_GRANT_NOTICE) {
      set({ approvalNotice: APPROVED_PASSKEY_NOTICE });
    }
  }

  private clearPendingNotice(wasPending: boolean) {
    if (wasPending && useVault.getState().approvalNotice) set({ approvalNotice: undefined });
  }

  private async completeApprovedCheck(
    wasPending: boolean,
    session: Session,
    reportUnlockError: boolean,
  ) {
    const current = useVault.getState();
    try {
      if (current.approvalRequest?.method === "oob") {
        if (current.session?.approved && this.runtime.oobApproval) {
          await this.unlockApprovedDevice(current.session);
        }
      } else {
        await this.actions().syncNow();
        await this.related().auth.continuePasskeyOpen();
      }
    } catch (error) {
      if (useVault.getState().session !== current.session) return;
      if (!reportUnlockError) throw error;
      this.actions().reportSyncFailure(error);
    }
    if (useVault.getState().session === current.session) {
      this.noticeAfterApproval(wasPending, session);
    }
  }

  private async runCheckApproval(
    treatAsPending: boolean,
    reportUnlockError: boolean,
  ): Promise<ApprovalCheckOutcome> {
    const wasPending = treatAsPending || useVault.getState().session?.approved === false;
    const { sessionGeneration, lockGeneration } = this.runtime;
    const result = await this.related().session.refreshSessionStatus();
    if (result.status === "stale") return "stale";
    if (result.status === "pending") {
      this.clearPendingNotice(wasPending);
      return "pending";
    }
    if (result.status === "expired") {
      if (wasPending) set({ approvalNotice: APPROVAL_INVALID_NOTICE });
      return "expired";
    }
    if (
      sessionGeneration !== this.runtime.sessionGeneration ||
      lockGeneration !== this.runtime.lockGeneration
    ) {
      return "stale";
    }
    await this.completeApprovedCheck(wasPending, result.session, reportUnlockError);
    return "confirmed";
  }

  private checkApprovalStatus(
    treatAsPending = false,
    reportUnlockError = false,
  ): Promise<ApprovalCheckOutcome> {
    const epoch = this.runtime.sessionGeneration;
    if (this.runtime.approvalCheck?.epoch === epoch) return this.runtime.approvalCheck.promise;
    const promise = this.runCheckApproval(treatAsPending, reportUnlockError).finally(() => {
      if (this.runtime.approvalCheck?.promise === promise) this.runtime.approvalCheck = undefined;
    });
    this.runtime.approvalCheck = { epoch, promise };
    return promise;
  }

  checkApproval = async () => {
    const outcome = await this.checkApprovalStatus();
    if (outcome === "confirmed") return true;
    if (outcome === "stale") return Boolean(useVault.getState().session?.approved);
    return false;
  };

  handlePendingApprovalOutcome = async (
    _status: "approved" | "rejected" | "revoked",
  ): Promise<"confirmed" | "pending" | "expired"> => {
    const outcome = await this.checkApprovalStatus(true, true);
    return outcome === "stale" ? "confirmed" : outcome;
  };
}

function approvedUnlockNotice(_state: ReturnType<typeof useVault.getState>, session: Session) {
  return session.hasGrant === false ? APPROVED_MISSING_GRANT_NOTICE : APPROVED_PASSKEY_NOTICE;
}
