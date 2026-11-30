import * as v from "valibot";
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
  registerVerifiedRecoveryPublicKey,
  storeSelfDeviceGrant,
} from "@/application/devices/device-identity.client";
import { assertApprovalFresh, verifyOobTarget } from "@/application/devices/device-oob.client";
import {
  type ApprovalRequest,
  type DevicePin,
  checkDevicePin,
  commitDeviceApprovalPin,
  devicePin,
  loadDeviceTrust,
  parseApprovalRequest,
  rejectDeviceApprovalPin,
  rememberRevokedDevices,
  saveDevicePin,
  stageDeviceApprovalPin,
} from "@/application/devices/device-trust.client";
import { type VaultActions } from "@/application/vault-actions.client";
import { type VaultRuntime, useVault } from "@/application/vault-state.client";
import { api, ApiError } from "@veylo/api-client";
import {
  computeDeviceFingerprint,
  signApprovalConfirmation,
  signRecoveryChallenge,
  unwrapAccessKeyWithRecovery,
  wrapVaultAccessKeyForDevice,
} from "@veylo/crypto";
import {
  type Device,
  type DeviceKeyGrant,
  type KeyResponse,
  type OobApprovalPayload,
  type OobApprovalRequest,
  deviceRecoveryTranscript,
  devicePublicKeySchema,
  idSchema,
  keyResponseSchema,
  requireValue,
} from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";

type OobAuthorization = { request: OobApprovalRequest; secret: string; deadline: number };

async function approvalConfirmation(input: {
  request: ApprovalRequest;
  approver: DevicePin;
  grant: DeviceKeyGrant;
  keys: KeyResponse;
  oob?: OobAuthorization;
}) {
  const { request, approver, grant, keys, oob } = input;
  if (!oob)
    return { confirmation: await formatApprovalConfirmation(request, approver, grant, keys) };
  return {
    confirmation: "",
    receipt: {
      requestId: oob.request.requestId,
      confirmationMac: await signApprovalConfirmation(oob.secret, {
        request: oob.request,
        approver,
        grant,
        keys,
      }),
      approverEncryptPublicKey: approver.encryptPublicKey,
      bundleVersion: keys.version,
    },
  };
}

export class VaultDevices {
  constructor(
    private runtime: VaultRuntime,
    private actions: () => VaultActions,
  ) {}

  approveDevice = async (
    target: Pick<Device, "id" | "status" | "signPublicKey" | "encryptPublicKey" | "keyFingerprint">,
    input: string | OobApprovalPayload,
  ) => {
    const store = this.runtime.requireStore();
    const { session, approvalRequest, phase, bundle } = useVault.getState();
    if (!session?.approved || approvalRequest || phase !== "open")
      throw new Error("承認済みの端末で保管庫を開いてください");
    if (!bundle?.passkeyAccess)
      throw new Error("パスキー解除へ移行してから新しい端末を承認してください");
    const epoch = this.runtime.lockGeneration;
    const { request, pin, oob } = await this.verifiedApprovalTarget({
      store,
      userId: session.userId,
      target,
      input,
    });
    if (pin.id === session.deviceId) throw new Error("この端末は既に承認されています");
    await reauthenticate(store);
    this.actions().assertNotLocked(epoch);
    return this.sendSignedApproval({
      store,
      session,
      status: target.status,
      request,
      target: pin,
      oob,
    });
  };

  private async verifiedApprovalTarget(params: {
    store: LocalStore;
    userId: string;
    target: Pick<Device, "id" | "signPublicKey" | "encryptPublicKey" | "keyFingerprint">;
    input: string | OobApprovalPayload;
  }) {
    const { store, userId, target, input } = params;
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
    if (computed !== pin.keyFingerprint)
      throw new Error("承認対象端末の公開鍵と確認コードが一致しません");
    if (typeof input !== "string") {
      const oob = await verifyOobTarget({ store, userId, pin, payload: input });
      return {
        request: { userId, deviceId: pin.id, fingerprint: computed, nonce: oob.request.requestId },
        pin,
        oob,
      };
    }
    const request = parseApprovalRequest(input);
    if (!request || request.userId !== userId || request.deviceId !== target.id)
      throw new Error("承認リクエストがこのアカウントまたは端末と一致しません");
    if (computed !== request.fingerprint)
      throw new Error("承認対象端末の公開鍵と確認コードが一致しません");
    await checkDevicePin(store, userId, pin);
    return { request, pin, oob: undefined };
  }

  private async approvalKeys(
    store: LocalStore,
    session: { userId: string; deviceId: string },
    keyVersion: number,
  ) {
    const approver = await loadDeviceIdentity(store);
    if (!approver || approver.deviceId !== session.deviceId)
      throw new Error("この端末の暗号鍵が見つかりません");
    const keys = await store.transaction("r", store.meta, async () =>
      v.parse(keyResponseSchema, {
        bundle: await store.bundle(),
        version: (await store.meta.get("keyVersion"))?.value,
      }),
    );
    const access = keys.bundle.passkeyAccess;
    if (!access || keys.bundle.id !== session.userId || keyVersion !== (access.keyVersion ?? 1))
      throw new Error("最新の鍵で保管庫を解除してから承認してください");
    return { approver, keys };
  }

  private async sendSignedApproval(params: {
    store: LocalStore;
    session: { userId: string; deviceId: string };
    status: Device["status"];
    request: ApprovalRequest;
    target: DevicePin;
    oob?: OobAuthorization;
  }) {
    const { store, session, status, request, target, oob } = params;
    const { sealedVak } = this.runtime;
    const { phase, session: current } = useVault.getState();
    if (!sealedVak || phase !== "open" || current !== session)
      throw new Error("承認済みの端末で保管庫を開いてください");
    const { approver, keys } = await this.approvalKeys(store, session, sealedVak.keyVersion);
    const accessKeyVersion = sealedVak.keyVersion;
    const assertCurrent = () => {
      if (
        this.runtime.sealedVak !== sealedVak ||
        useVault.getState().session !== session ||
        this.runtime.store !== store
      )
        throw new Error("保管庫やセッションが変更されました。もう一度承認してください");
    };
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
      const { confirmation, receipt } = await approvalConfirmation({
        request,
        approver: devicePin(approver),
        grant,
        keys,
        oob,
      });
      assertCurrent();
      // Persist the directly authenticated target before publishing its signed grant.
      // A committed approval can outlive a lost HTTP response or this browser.
      await stageDeviceApprovalPin(store, session.userId, target);
      const { revoked } = await checkDevicePin(store, session.userId, target);
      if (revoked.includes(approver.deviceId)) throw new Error("この端末は失効済みです");
      assertCurrent();
      if (oob) assertApprovalFresh(oob.request, oob.deadline);
      await api.v1.devices.approve(target.id, {
        targetKeyFingerprint: target.keyFingerprint,
        expectedAccessKeyVersion: accessKeyVersion,
        ...(status === "approved" ? { renewApproval: true } : {}),
        grant,
        ...(receipt ? { oob: receipt } : {}),
      });
      await commitDeviceApprovalPin(store, session.userId, target);
      return confirmation;
    } finally {
      vakBytes.fill(0);
    }
  }

  private async pairingIdentity(store: LocalStore) {
    const { session, approvalRequest, bundle } = useVault.getState();
    const pair = await loadDeviceIdentity(store);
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
    const store = this.runtime.requireStore();
    const { session, pair } = await this.pairingIdentity(store);
    return [session.userId, pair.deviceId, pair.signPublicKey, pair.encryptPublicKey].join(".");
  };

  pinPeerDevice = async (input: string) => {
    const store = this.runtime.requireStore();
    const { session } = await this.pairingIdentity(store);
    const parts = input.trim().split(".");
    const [userId, id, signPublicKey, encryptPublicKey] = parts;
    if (
      parts.length !== 4 ||
      userId !== session.userId ||
      id === session.deviceId ||
      !v.safeParse(idSchema, id).success ||
      !v.safeParse(devicePublicKeySchema, signPublicKey).success ||
      !v.safeParse(devicePublicKeySchema, encryptPublicKey).success
    )
      throw new Error("照合情報がこのアカウントの別端末と一致しません");
    const keyFingerprint = await computeDeviceFingerprint(id, signPublicKey, encryptPublicKey);
    if (useVault.getState().session !== session)
      throw new Error("セッションが変更されました。もう一度照合してください");
    await saveDevicePin(store, userId, { id, signPublicKey, encryptPublicKey, keyFingerprint });
  };

  rejectDevice = async (deviceId: string) => {
    const store = this.runtime.requireStore();
    const session = requireValue(useVault.getState().session);
    await reauthenticate(store);
    if (this.runtime.store !== store || useVault.getState().session !== session)
      throw new Error("セッションが変更されました");
    const uncertain = await rejectDeviceApprovalPin(store, session.userId, deviceId);
    if (this.runtime.store !== store || useVault.getState().session !== session)
      throw new Error("セッションが変更されました");
    if (uncertain)
      useVault.setState({
        revocationRotation: { userId: session.userId, deviceId: session.deviceId },
      });
    await api.v1.devices.reject(deviceId);
  };

  revokeDevice = async (deviceId: string) => {
    const store = this.runtime.requireStore();
    const { userId, deviceId: currentDeviceId } = requireValue(useVault.getState().session);
    await reauthenticate(store);
    if (useVault.getState().session?.deviceId === deviceId) {
      await this.revokeSelfDevice(deviceId);
      return;
    }
    await api.v1.devices.revoke(deviceId);
    try {
      await rememberRevokedDevices(store, userId, [deviceId]);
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

  private async requestRecoveryChallenge(store: LocalStore, userId: string) {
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
      const res = await loginWithPasskey({ expectedUserId: userId, store });
      if (res.session.userId !== userId)
        throw new Error("別のアカウントのパスキーです。この保管庫のパスキーを選び直してください", {
          cause: error,
        });
      await commitDeviceIdentity(store, res.devicePair);
      useVault.setState({ session: res.session, deviceFingerprint: res.devicePair.fingerprint });
      return api.v1.devices.recover.options();
    }
  }

  recoverDevice = async (recoveryKey: string, revokeOtherDevices = false) => {
    const store = this.runtime.requireStore();
    const session = requireValue(useVault.getState().session);
    if (session.approved) throw new Error("この端末は既に承認されています");
    const recoveredDeviceId = await withSessionChange(async () => {
      const opts = await this.requestRecoveryChallenge(store, session.userId);
      const nextPair = await prepareDeviceIdentity(store, opts.deviceId);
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
      await commitDeviceIdentity(store, nextPair);
      this.runtime.stopWatchingDevices?.();
      this.runtime.sessionGeneration++;
      this.runtime.approvalCheck = undefined;
      return nextPair.deviceId;
    });
    await this.actions().refreshSession();
    if (revokeOtherDevices) {
      const { pins, pendingPins } = await loadDeviceTrust(store, session.userId);
      await rememberRevokedDevices(
        store,
        session.userId,
        [...pins, ...(pendingPins ?? [])]
          .map(({ id }) => id)
          .filter((id) => id !== recoveredDeviceId),
      );
    }
    this.runtime.lockChannel?.postMessage("session");
    await this.actions().syncNow();
    await this.actions().openVault(recoveryKey);
    this.actions().syncInBackground();
  };

  registerRecoveryKey = async (recoveryKey: string) => {
    const store = this.runtime.requireStore();
    if (useVault.getState().approvalRequest)
      throw new Error("この端末の承認確認を完了してください");
    const bundle = requireValue(useVault.getState().bundle);
    const session = requireValue(useVault.getState().session);
    const pair = requireValue(await loadDeviceIdentity(store));
    const vakBytes = await unwrapAccessKeyWithRecovery(bundle, recoveryKey);
    try {
      await reauthenticate(store);
      await registerVerifiedRecoveryPublicKey(pair, session.userId, recoveryKey);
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
