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
import { isDeviceRevokedError } from "@/application/vault-core.client";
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
  startOobApproval = () => startOobApproval(this.runtime);

  confirmDeviceApproval = async (confirmation: string) => {
    if (!confirmation.trim() && !this.runtime.oobApproval)
      throw new Error(APPROVAL_CONFIRMATION_REQUIRED);
    await this.related().session.refreshSession();
    const { session } = useVault.getState();
    if (!session?.approved) throw new Error("承認済みの端末でこの端末を承認してください");
    const epoch = this.runtime.lockGeneration;
    try {
      await withSessionChange(() => this.openConfirmedDevice(session, confirmation, epoch));
      this.actions().syncInBackground();
    } catch (error) {
      if (isDeviceRevokedError(error)) await this.related().session.lockRevokedDevice(true);
      throw error;
    }
  };

  private async openConfirmedDevice(session: Session, confirmation: string, epoch: number) {
    const store = this.runtime.requireStore();
    const request = await loadApprovalRequest(store, session);
    if (!request) throw new Error("この端末の承認リクエストは確認済みか、有効ではありません");
    const credential = await this.approvalCredential(store, session, epoch);
    this.actions().assertNotLocked(epoch);
    await this.actions().connectKeys();
    this.actions().assertNotLocked(epoch);
    const { keys, identity } = await this.confirmationTarget(store, session, request);
    const keyVersion = requireValue(keys.bundle.passkeyAccess).keyVersion ?? 1;
    const claimed = await claimDeviceGrant(identity, keyVersion);
    const active = this.runtime.oobApproval;
    const pin =
      request.method === "oob"
        ? await verifyOobConfirmation({
            store,
            marker: request,
            active: requireValue(active),
            claimed,
            keys,
          })
        : await verifyApprovalConfirmation({ store, request, confirmation, claimed, keys });
    const assertCurrent = () => this.assertCurrentApproval(request, active);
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

  private assertCurrentApproval(request: ApprovalRequest, active: VaultRuntime["oobApproval"]) {
    if (request.method !== "oob") return;
    if (!active || this.runtime.oobApproval !== active)
      throw new Error("端末の承認リクエストが変更されました");
    assertApprovalFresh(active.request, active.deadline);
  }

  private async approvalCredential(store: LocalStore, session: Session, epoch: number) {
    const proof = this.runtime.pendingPasskey;
    if (
      proof?.epoch === epoch &&
      proof.session.deviceId === session.deviceId &&
      proof.session.userId === session.userId
    )
      return proof.credential;
    return assertPasskey(true, store);
  }

  private async confirmationTarget(store: LocalStore, session: Session, request: ApprovalRequest) {
    const keys = await this.related().keys.pendingKeys(store);
    const identity = await loadDeviceIdentity(store);
    if (
      !keys ||
      identity?.deviceId !== request.deviceId ||
      identity.fingerprint !== request.fingerprint ||
      useVault.getState().session !== session
    )
      throw new Error("端末の承認リクエストまたは鍵が変更されました");
    return { keys, identity };
  }

  private async verifyApprovalPrf(bundle: KeyBundle, credential: PasskeyKey, vakBytes: Uint8Array) {
    const prfVak = await unwrapAccessKeyWithPasskey(bundle, credential).catch(() => null);
    if (!prfVak) return; // A passkey without a wrap for this generation uses the verified Grant.
    try {
      if (!prfVak.every((value, index) => value === vakBytes[index]))
        throw new Error("パスキーと端末の鍵共有が一致しません");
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
      set({ approvalNotice: APPROVAL_CONFIRMATION_REQUIRED });
      return;
    }
    if (wasPending) {
      set({ approvalNotice: approvedUnlockNotice(state, session) });
      return;
    }
    if (session.hasGrant && state.approvalNotice === APPROVED_MISSING_GRANT_NOTICE)
      set({ approvalNotice: APPROVED_PASSKEY_NOTICE });
  }

  private clearPendingNotice(wasPending: boolean) {
    if (wasPending && useVault.getState().approvalNotice) set({ approvalNotice: undefined });
  }

  private async completeApprovedCheck(
    wasPending: boolean,
    session: Session,
    reportUnlockError: boolean,
  ) {
    await this.actions().syncNow();
    try {
      await this.related().auth.continuePasskeyOpen();
    } catch (error) {
      if (!reportUnlockError) throw error;
      this.actions().reportSyncFailure(error);
    }
    this.noticeAfterApproval(wasPending, session);
  }

  private async runCheckApproval(
    treatAsPending: boolean,
    reportUnlockError: boolean,
  ): Promise<ApprovalCheckOutcome> {
    const wasPending = treatAsPending || useVault.getState().session?.approved === false;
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
