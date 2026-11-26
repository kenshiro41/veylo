import * as vb from "valibot";
import {
  loginWithPasskey,
  reauthenticate,
  withSessionChange,
} from "@/application/account/passkeys.client";
import { formatApprovalConfirmation } from "@/application/devices/device-approval.client";
import {
  buildDeviceProof,
  commitDeviceIdentity,
  loadDeviceIdentity,
  openRuntimeVak,
  prepareDeviceIdentity,
  storeSelfDeviceGrant,
} from "@/application/devices/device-identity.client";
import {
  type ApprovalRequest,
  type DevicePin,
  checkDevicePin,
  devicePin,
  loadDeviceTrust,
  parseApprovalRequest,
  rememberRevokedDevices,
  saveDevicePin,
} from "@/application/devices/device-trust.client";
import { type VaultActions } from "@/application/vault-actions.client";
import { type VaultRuntime, db, useVault } from "@/application/vault-state.client";
import { api, ApiError } from "@veylo/api-client";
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
  devicePublicKeySchema,
  idSchema,
  keyResponseSchema,
  recoveryRegistrationTranscript,
  requireValue,
} from "@veylo/shared";

export class VaultDevices {
  constructor(
    private runtime: VaultRuntime,
    private actions: () => VaultActions,
  ) {}

  approveDevice = async (
    target: Pick<Device, "id" | "status" | "signPublicKey" | "encryptPublicKey" | "keyFingerprint">,
    input: string,
  ) => {
    const { session, approvalRequest, phase, bundle } = useVault.getState();
    if (!session?.approved || approvalRequest || phase !== "open")
      throw new Error("承認済みの端末で保管庫を開いてください");
    if (!bundle?.passkeyAccess)
      throw new Error("パスキー解除へ移行してから新しい端末を承認してください");
    const { request, pin } = await this.verifiedApprovalTarget(session.userId, target, input);
    if (pin.id === session.deviceId) throw new Error("この端末は既に承認されています");
    await reauthenticate();
    return this.sendSignedApproval(session, target.status, request, pin);
  };

  private async verifiedApprovalTarget(
    userId: string,
    target: Pick<Device, "id" | "signPublicKey" | "encryptPublicKey" | "keyFingerprint">,
    input: string,
  ) {
    const request = parseApprovalRequest(input);
    if (!request || request.userId !== userId || request.deviceId !== target.id)
      throw new Error("承認リクエストがこのアカウントまたは端末と一致しません");
    if (!target.keyFingerprint || !target.signPublicKey || !target.encryptPublicKey)
      throw new Error("承認対象端末の公開鍵が登録されていません");
    const pin = {
      id: target.id,
      signPublicKey: target.signPublicKey,
      encryptPublicKey: target.encryptPublicKey,
      keyFingerprint: target.keyFingerprint,
    };
    const computed = await computeDeviceFingerprint(
      pin.id,
      pin.signPublicKey,
      pin.encryptPublicKey,
    );
    if (computed !== pin.keyFingerprint || computed !== request.fingerprint)
      throw new Error("承認対象端末の公開鍵と確認コードが一致しません");
    await checkDevicePin(userId, pin);
    return { request, pin };
  }

  private async approvalKeys(session: { userId: string; deviceId: string }, keyVersion: number) {
    const approver = await loadDeviceIdentity();
    if (!approver || approver.deviceId !== session.deviceId)
      throw new Error("この端末の暗号鍵が見つかりません");
    const keys = await db.transaction("r", db.meta, async () =>
      vb.parse(keyResponseSchema, {
        bundle: await db.bundle(),
        version: (await db.meta.get("keyVersion"))?.value,
      }),
    );
    const access = keys.bundle.passkeyAccess;
    if (!access || keys.bundle.id !== session.userId || keyVersion !== (access.keyVersion ?? 1))
      throw new Error("最新の鍵で保管庫を解除してから承認してください");
    return { approver, keys };
  }

  private async sendSignedApproval(
    session: { userId: string; deviceId: string },
    status: Device["status"],
    request: ApprovalRequest,
    target: DevicePin,
  ) {
    const { sealedVak } = this.runtime;
    const { phase, session: current } = useVault.getState();
    if (!sealedVak || phase !== "open" || current !== session)
      throw new Error("承認済みの端末で保管庫を開いてください");
    const { approver, keys } = await this.approvalKeys(session, sealedVak.keyVersion);
    const accessKeyVersion = sealedVak.keyVersion;
    const vakBytes = await openRuntimeVak(sealedVak);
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
      const confirmation = await formatApprovalConfirmation(
        request,
        devicePin(approver),
        grant,
        keys,
      );
      if (this.runtime.sealedVak !== sealedVak || useVault.getState().session !== session)
        throw new Error("保管庫やセッションが変更されました。もう一度承認してください");
      const { revoked } = await checkDevicePin(session.userId, target);
      if (revoked.includes(approver.deviceId)) throw new Error("この端末は失効済みです");
      await api.v1.devices.approve(target.id, {
        targetKeyFingerprint: target.keyFingerprint,
        expectedAccessKeyVersion: accessKeyVersion,
        ...(status === "approved" ? { renewApproval: true } : {}),
        grant,
      });
      await saveDevicePin(session.userId, target);
      return confirmation;
    } finally {
      vakBytes.fill(0);
    }
  }

  private async pairingIdentity() {
    const { session, approvalRequest, bundle } = useVault.getState();
    const pair = await loadDeviceIdentity();
    if (
      !session?.approved ||
      approvalRequest ||
      bundle?.id !== session.userId ||
      pair?.deviceId !== session.deviceId ||
      useVault.getState().session !== session
    )
      throw new Error("この端末のアカウントと公開鍵を確認できません");
    return { session, pair };
  }

  devicePairingCode = async () => {
    const { session, pair } = await this.pairingIdentity();
    return [session.userId, pair.deviceId, pair.signPublicKey, pair.encryptPublicKey].join(".");
  };

  pinPeerDevice = async (input: string) => {
    const { session } = await this.pairingIdentity();
    const parts = input.trim().split(".");
    const [userId, id, signPublicKey, encryptPublicKey] = parts;
    if (
      parts.length !== 4 ||
      userId !== session.userId ||
      id === session.deviceId ||
      !vb.safeParse(idSchema, id).success ||
      !vb.safeParse(devicePublicKeySchema, signPublicKey).success ||
      !vb.safeParse(devicePublicKeySchema, encryptPublicKey).success
    )
      throw new Error("照合情報がこのアカウントの別端末と一致しません");
    const keyFingerprint = await computeDeviceFingerprint(id, signPublicKey, encryptPublicKey);
    if (useVault.getState().session !== session)
      throw new Error("セッションが変更されました。もう一度照合してください");
    await saveDevicePin(userId, { id, signPublicKey, encryptPublicKey, keyFingerprint });
  };

  rejectDevice = async (deviceId: string) => {
    await reauthenticate();
    await api.v1.devices.reject(deviceId);
  };

  revokeDevice = async (deviceId: string) => {
    const { userId, deviceId: currentDeviceId } = requireValue(useVault.getState().session);
    await reauthenticate();
    if (useVault.getState().session?.deviceId === deviceId) {
      await this.revokeSelfDevice(deviceId);
      return;
    }
    await api.v1.devices.revoke(deviceId);
    try {
      await rememberRevokedDevices(userId, [deviceId]);
    } finally {
      useVault.setState({ revocationRotation: { userId, deviceId: currentDeviceId } });
    }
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
      const res = await loginWithPasskey(userId);
      if (res.session.userId !== userId)
        throw new Error("別のアカウントのパスキーです。この保管庫のパスキーを選び直してください", {
          cause: error,
        });
      useVault.setState({ session: res.session, deviceFingerprint: res.devicePair.fingerprint });
      return api.v1.devices.recover.options();
    }
  }

  recoverDevice = async (recoveryKey: string, revokeOtherDevices = false) => {
    const session = requireValue(useVault.getState().session);
    if (session.approved) throw new Error("この端末は既に承認されています");
    const recoveredDeviceId = await withSessionChange(async () => {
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
      const result = await api.v1.devices.recover.verify({
        deviceProof,
        recoverySignature,
        revokeOtherDevices,
      });
      if (revokeOtherDevices && result.revokedOtherDevices)
        useVault.setState({
          revocationRotation: { userId: session.userId, deviceId: nextPair.deviceId },
        });
      await commitDeviceIdentity(nextPair);
      this.runtime.stopWatchingDevices?.();
      this.runtime.sessionGeneration++;
      this.runtime.approvalCheck = undefined;
      return nextPair.deviceId;
    });
    await this.actions().refreshSession();
    if (revokeOtherDevices) {
      const { pins } = await loadDeviceTrust(session.userId);
      await rememberRevokedDevices(
        session.userId,
        pins.map(({ id }) => id).filter((id) => id !== recoveredDeviceId),
      );
    }
    this.runtime.lockChannel?.postMessage("session");
    await this.actions().syncNow();
    await this.actions().openVault(recoveryKey, true);
    this.actions().syncInBackground();
  };

  registerRecoveryKey = async (recoveryKey: string) => {
    if (useVault.getState().approvalRequest)
      throw new Error("この端末の承認確認を完了してください");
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
