import {
  computeDeviceFingerprint,
  deriveRecoveryPublicKey,
  signRecoveryChallenge,
  unwrapAccessKeyWithRecovery,
  wrapVaultAccessKeyForDevice,
} from "@veylo/crypto";
import {
  type Device,
  deviceRecoveryTranscript,
  formatVerificationCode,
  normalizeVerificationCode,
  recoveryRegistrationTranscript,
  requireValue,
} from "@veylo/shared";
import { api, ApiError } from "@veylo/api-client";
import { type VaultActions } from "./vault-actions.client";
import { type VaultRuntime, useVault } from "./vault-state.client";
import {
  buildDeviceProof,
  loadDeviceIdentity,
  openRuntimeVak,
  prepareDeviceIdentity,
  storeSelfDeviceGrant,
} from "./device-identity.client";
import { loginWithPasskey, reauthenticate, withSessionChange } from "./passkeys.client";

export class VaultDevices {
  constructor(
    private runtime: VaultRuntime,
    private actions: () => VaultActions,
  ) {}

  approveDevice = async (
    target: Pick<Device, "id" | "signPublicKey" | "encryptPublicKey" | "keyFingerprint">,
    verificationCode: string,
    expectedFingerprint?: string,
  ) => {
    const session = requireValue(useVault.getState().session);
    if (!session.approved) throw new Error("この端末はまだ承認されていません");
    if (!target.keyFingerprint || !target.signPublicKey || !target.encryptPublicKey)
      throw new Error("承認対象端末の公開鍵が登録されていません");
    const verifiedTarget = await this.verifyEnrolledTarget(
      {
        id: target.id,
        signPublicKey: target.signPublicKey,
        encryptPublicKey: target.encryptPublicKey,
        keyFingerprint: target.keyFingerprint,
      },
      verificationCode,
      expectedFingerprint,
    );
    const bundle = useVault.getState().bundle;
    if (!bundle || useVault.getState().phase !== "open")
      throw new Error("新しい端末を承認するには保管庫を開いてください");
    if (!bundle.passkeyAccess)
      throw new Error("パスキー解除へ移行してから新しい端末を承認してください");
    await reauthenticate();
    await this.sendSignedApproval(session, verifiedTarget);
  };

  private async verifyEnrolledTarget(
    target: { id: string; signPublicKey: string; encryptPublicKey: string; keyFingerprint: string },
    verificationCode: string | undefined,
    expectedFingerprint: string | undefined,
  ) {
    const computedFingerprint = await computeDeviceFingerprint(
      target.id,
      target.signPublicKey,
      target.encryptPublicKey,
    );
    if (computedFingerprint !== target.keyFingerprint)
      throw new Error("承認対象端末の公開鍵とフィンガープリントが一致しません");
    if (expectedFingerprint && computedFingerprint !== expectedFingerprint)
      throw new Error(
        "確認コードが一致しません。新しい端末に表示されているコードを確認してください",
      );
    this.assertVerificationCode(computedFingerprint, verificationCode);
    return { ...target, keyFingerprint: computedFingerprint };
  }

  private assertVerificationCode(fingerprint: string, input: string | undefined) {
    const expectedCode = formatVerificationCode(fingerprint);
    if (!input || normalizeVerificationCode(input) !== normalizeVerificationCode(expectedCode))
      throw new Error(
        "確認コードが一致しません。新しい端末に表示されているコードを確認してください",
      );
  }

  private async sendSignedApproval(
    session: { userId: string; deviceId: string },
    target: { id: string; signPublicKey: string; encryptPublicKey: string; keyFingerprint: string },
  ) {
    const sealed = this.runtime.sealedVak;
    if (!sealed) throw new Error("新しい端末を承認するには保管庫を開いてください");
    const approver = await loadDeviceIdentity();
    if (!approver || approver.deviceId !== session.deviceId)
      throw new Error("この端末の暗号鍵が見つかりません");
    const bundle = requireValue(useVault.getState().bundle);
    const accessKeyVersion = bundle.passkeyAccess?.keyVersion ?? sealed.keyVersion;
    const vakBytes = await openRuntimeVak(sealed);
    try {
      const grant = await wrapVaultAccessKeyForDevice({
        vakBytes,
        userId: session.userId,
        approverDeviceId: approver.deviceId,
        approverSignKey: approver.signPrivateKey,
        approverSignPublicKey: approver.signPublicKey,
        targetDeviceId: target.id,
        targetSignPublicKey: target.signPublicKey,
        targetEncryptPublicKey: target.encryptPublicKey,
        accessKeyVersion,
      });
      await api.v1.devices.approve(target.id, {
        targetKeyFingerprint: target.keyFingerprint,
        expectedAccessKeyVersion: accessKeyVersion,
        grant,
      });
    } finally {
      vakBytes.fill(0);
    }
  }

  rejectDevice = async (deviceId: string) => {
    await reauthenticate();
    await api.v1.devices.reject(deviceId);
  };

  revokeDevice = async (deviceId: string) => {
    await reauthenticate();
    if (useVault.getState().session?.deviceId === deviceId) {
      await this.revokeSelfDevice(deviceId);
      return;
    }
    await api.v1.devices.revoke(deviceId);
  };

  private consumeDeferredSelfRevocation(revoked: boolean) {
    const deferred = !revoked && this.runtime.selfRevokedPending;
    this.runtime.ignoringDeviceExpiry = false;
    this.runtime.selfRevokedPending = false;
    return deferred;
  }

  private async revokeSelfDevice(deviceId: string) {
    this.runtime.ignoringDeviceExpiry = true;
    this.runtime.selfRevokedPending = false;
    let revoked = false;
    try {
      await api.v1.devices.revoke(deviceId);
      revoked = true;
      this.runtime.stopWatchingDevices?.();
      await api.v1.logout().catch(() => {});
      await this.actions().lockRevokedDevice(true);
    } finally {
      if (this.consumeDeferredSelfRevocation(revoked)) await this.actions().lockRevokedDevice(true);
    }
  }

  private async requestRecoveryChallenge(userId: string) {
    try {
      return await api.v1.devices.recover.options();
    } catch (error) {
      const isReauth =
        error instanceof ApiError &&
        error.status === 403 &&
        typeof error.data === "object" &&
        error.data !== null &&
        (error.data as { error?: unknown }).error === "REAUTH_REQUIRED";
      if (!isReauth) throw error;
      await loginWithPasskey(userId);
      return api.v1.devices.recover.options();
    }
  }

  recoverDevice = async (recoveryKey: string, revokeOtherDevices = false) => {
    const session = requireValue(useVault.getState().session);
    if (session.approved) throw new Error("この端末は既に承認されています");
    const pair = await withSessionChange(async () => {
      const opts = await this.requestRecoveryChallenge(session.userId);
      const nextPair = await prepareDeviceIdentity(opts.deviceId);
      const deviceProof = await buildDeviceProof(nextPair, "device-recover", opts.challenge);
      const recoverySignature = await signRecoveryChallenge(
        recoveryKey,
        session.userId,
        deviceRecoveryTranscript({
          challenge: opts.challenge,
          userId: session.userId,
          deviceId: nextPair.deviceId,
          signPublicKey: nextPair.signPublicKey,
          encryptPublicKey: nextPair.encryptPublicKey,
          revokeOtherDevices,
        }),
      );
      await api.v1.devices.recover.verify({
        deviceProof,
        recoverySignature,
        revokeOtherDevices,
      });
      this.runtime.stopWatchingDevices?.();
      this.runtime.sessionGeneration++;
      this.runtime.approvalCheck = undefined;
      return nextPair;
    });
    await this.actions().refreshSession();
    this.runtime.lockChannel?.postMessage("session");
    await this.actions().syncNow();
    await this.actions().openVault(recoveryKey, true);
    if (this.runtime.sealedVak) {
      const vakBytes = await openRuntimeVak(this.runtime.sealedVak);
      try {
        await storeSelfDeviceGrant(
          pair,
          session.userId,
          vakBytes,
          this.runtime.sealedVak.keyVersion,
        );
        await this.actions().refreshSession();
        this.runtime.lockChannel?.postMessage("session");
      } finally {
        vakBytes.fill(0);
      }
    }
  };

  registerRecoveryKey = async (recoveryKey: string) => {
    const bundle = requireValue(useVault.getState().bundle);
    const session = requireValue(useVault.getState().session);
    const pair = requireValue(await loadDeviceIdentity());
    const vakBytes = await unwrapAccessKeyWithRecovery(bundle, recoveryKey);
    try {
      await reauthenticate();
      const opts = await api.v1.account.recoveryKey.options();
      const recoveryPublicKey = await deriveRecoveryPublicKey(recoveryKey, session.userId);
      const deviceProof = await buildDeviceProof(pair, "register-recovery", opts.challenge);
      const recoverySignature = await signRecoveryChallenge(
        recoveryKey,
        session.userId,
        recoveryRegistrationTranscript({
          challenge: opts.challenge,
          userId: session.userId,
          deviceId: pair.deviceId,
          recoveryPublicKey,
        }),
      );
      await api.v1.account.recoveryKey.verify({
        recoveryPublicKey,
        deviceProof,
        recoverySignature,
      });
      if (!session.hasGrant) {
        await storeSelfDeviceGrant(
          pair,
          session.userId,
          vakBytes,
          bundle.passkeyAccess?.keyVersion ?? 1,
        );
      }
      await this.actions().refreshSession();
    } finally {
      vakBytes.fill(0);
    }
  };
}
