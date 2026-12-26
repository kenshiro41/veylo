import { withSessionChange } from "@/application/account/passkeys.client";
import { incomingApproval } from "@/application/devices/approval-secret.client";
import { createOobApprovalPayload } from "@/application/devices/device-approval-payload.client";
import { buildDeviceProof, loadDeviceIdentity } from "@/application/devices/device-identity.client";
import {
  type ApprovalRequest,
  type DevicePin,
  checkDevicePin,
  loadApprovalRequest,
  persistOobApprovalRequest,
  prepareApprovalRequest,
} from "@/application/devices/device-trust.client";
import { type VaultRuntime, useVault } from "@/application/vault-state.client";
import { api } from "@veylo/api-client";
import {
  computeDeviceFingerprint,
  signApprovalRequest,
  verifyApprovalRequestMac,
  verifyApprovalConfirmationMac,
} from "@veylo/crypto";
import {
  approvalCancellationChallenge,
  approvalLifetimeMs,
  approvalRegistrationChallenge,
  type DeviceGrantClaimResponse,
  type KeyResponse,
  type OobApprovalPayload,
  type OobApprovalRequest,
  type OobApprovalReceipt,
  requireValue,
} from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";

export type ActiveOobApproval = {
  payload: OobApprovalPayload;
  request: OobApprovalRequest;
  deadline: number;
};

export function assertApprovalFresh(request: OobApprovalRequest, deadline = Infinity) {
  const now = Date.now();
  if (now < request.issuedAt || now >= request.expiresAt || performance.now() >= deadline) {
    throw new Error("承認リクエストの有効期限が切れました");
  }
}

function targetScope(runtime: VaultRuntime) {
  const session = requireValue(useVault.getState().session);
  const store = runtime.requireStore(session.userId);
  const epoch = runtime.lockGeneration;
  const accountEpoch = runtime.accountGeneration;
  const assertCurrent = () => {
    if (
      runtime.lockGeneration !== epoch ||
      runtime.accountGeneration !== accountEpoch ||
      runtime.store !== store ||
      useVault.getState().session !== session
    ) {
      throw new Error("端末またはセッションが変更されました");
    }
  };
  return { session, store, assertCurrent };
}

export async function startOobApproval(runtime: VaultRuntime, automatic = false) {
  const { session, store, assertCurrent } = targetScope(runtime);
  const existing = useVault.getState().approvalRequest;
  if (
    automatic &&
    (session.approved || !existing || existing.method === "oob" || existing.manualSelected)
  ) {
    return;
  }
  await withSessionChange(async () => {
    assertCurrent();
    const identity = requireValue(await loadDeviceIdentity(store));
    if (identity.deviceId !== session.deviceId) throw new Error("端末の暗号鍵が一致しません");
    const payload = createOobApprovalPayload();
    const issuedAt = Date.now();
    const deadline = performance.now() + approvalLifetimeMs;
    const request: OobApprovalRequest = {
      version: 2,
      method: "oob",
      requestId: payload.requestId,
      userId: session.userId,
      targetDeviceId: session.deviceId,
      targetSignPublicKey: identity.signPublicKey,
      targetEncryptPublicKey: identity.encryptPublicKey,
      targetFingerprint: identity.fingerprint,
      issuedAt,
      expiresAt: issuedAt + approvalLifetimeMs,
    };
    const marker: ApprovalRequest = {
      userId: session.userId,
      deviceId: session.deviceId,
      fingerprint: identity.fingerprint,
      nonce: payload.requestId,
      method: "oob",
    };
    assertCurrent();
    const saved = await persistOobApprovalRequest(
      store,
      session,
      marker,
      automatic && existing ? { nonce: existing.nonce, assertCurrent } : undefined,
    );
    if (!saved) return;
    assertCurrent();
    runtime.clearOobApproval();
    useVault.setState({ approvalRequest: marker, approvalNotice: undefined });
    const assertMarkerIsCurrent = async () => {
      const stored = await loadApprovalRequest(store, session);
      assertCurrent();
      if (stored?.nonce !== marker.nonce || stored.method !== "oob") {
        throw new Error("端末の承認リクエストが変更されました");
      }
    };
    const opts = await api.v1.devices.approval.options();
    if (opts.deviceId !== identity.deviceId) throw new Error("端末が変更されました");
    const input = {
      previousRequestId: opts.previousRequestId,
      request,
      requestMac: await signApprovalRequest(payload.secret, request),
    };
    const deviceProof = await buildDeviceProof(
      identity,
      "device-approval-request",
      approvalRegistrationChallenge(opts.challenge, input),
    );
    await assertMarkerIsCurrent();
    await api.v1.devices.approval.register({ ...input, deviceProof });
    await assertMarkerIsCurrent();
    assertApprovalFresh(request, deadline);
    runtime.setOobApproval({ payload, request, deadline });
  });
}

export function switchToManualApproval(runtime: VaultRuntime) {
  return withSessionChange(async () => {
    const { session, store, assertCurrent } = targetScope(runtime);
    const identity = requireValue(await loadDeviceIdentity(store));
    runtime.clearOobApproval();
    const marker = await loadApprovalRequest(store, session);
    if (!marker) throw new Error("端末の承認リクエストがありません");
    if (marker.method === "oob") {
      const opts = await api.v1.devices.approval.options();
      if (opts.deviceId !== identity.deviceId) throw new Error("端末が変更されました");
      if (opts.previousRequestId) {
        const deviceProof = await buildDeviceProof(
          identity,
          "device-approval-request",
          approvalCancellationChallenge(opts.challenge, opts.previousRequestId),
        );
        assertCurrent();
        await api.v1.devices.approval.cancel({ requestId: opts.previousRequestId, deviceProof });
      }
    }
    assertCurrent();
    const approvalRequest = await prepareApprovalRequest(store, session, identity, "renew");
    assertCurrent();
    useVault.setState({ approvalRequest, approvalNotice: undefined });
  });
}

export async function verifyOobTarget(input: {
  store: LocalStore;
  userId: string;
  pin: DevicePin;
  payload: OobApprovalPayload;
}) {
  const { store, userId, pin, payload } = input;
  const owner = incomingApproval.current();
  if (owner?.payload !== payload) throw new Error("承認リクエストが変更されました");
  const record = await api.v1.devices.approval.read(payload.requestId);
  const { request } = record;
  assertApprovalFresh(request);
  const deadline = Math.min(
    owner.deadline,
    performance.now() + Math.min(approvalLifetimeMs, request.expiresAt - Date.now()),
  );
  if (
    request.userId !== userId ||
    request.targetDeviceId !== pin.id ||
    request.requestId !== payload.requestId ||
    request.targetFingerprint !== pin.keyFingerprint ||
    request.targetSignPublicKey !== pin.signPublicKey ||
    request.targetEncryptPublicKey !== pin.encryptPublicKey
  ) {
    throw new Error("承認対象端末の公開鍵が一致しません");
  }
  if (!(await verifyApprovalRequestMac(payload.secret, request, record.requestMac))) {
    throw new Error("承認リクエストを照合できません");
  }
  await checkDevicePin(store, userId, pin);
  const assertOwned = () => {
    if (incomingApproval.current()?.payload !== payload) {
      throw new Error("承認リクエストが変更されました");
    }
    assertApprovalFresh(request, deadline);
  };
  assertOwned();
  return { request, secret: payload.secret, deadline, assertOwned };
}

function assertConfirmationMarker(marker: ApprovalRequest, active: ActiveOobApproval) {
  const { request, deadline } = active;
  assertApprovalFresh(request, deadline);
  if (
    marker.method !== "oob" ||
    marker.nonce !== request.requestId ||
    marker.userId !== request.userId ||
    marker.deviceId !== request.targetDeviceId ||
    marker.fingerprint !== request.targetFingerprint
  ) {
    throw new Error("端末の承認リクエストが変更されました");
  }
}

function assertConfirmationReceipt(input: {
  receipt: OobApprovalReceipt;
  request: OobApprovalRequest;
  claimed: DeviceGrantClaimResponse;
  keys: KeyResponse;
}) {
  const { receipt, request, claimed, keys } = input;
  if (
    receipt.requestId !== request.requestId ||
    receipt.grantId !== claimed.grant.id ||
    receipt.bundleVersion !== keys.version ||
    claimed.targetSignPublicKey !== request.targetSignPublicKey ||
    claimed.targetEncryptPublicKey !== request.targetEncryptPublicKey
  ) {
    throw new Error("承認確認情報が一致しません");
  }
}

export async function verifyOobConfirmation(input: {
  store: LocalStore;
  marker: ApprovalRequest;
  active: ActiveOobApproval;
  claimed: DeviceGrantClaimResponse;
  keys: KeyResponse;
}) {
  const { store, marker, active, claimed, keys } = input;
  const { request, payload, deadline } = active;
  assertConfirmationMarker(marker, active);
  const receipt = await api.v1.devices.approval.receipt(request.requestId);
  const signPublicKey = requireValue(claimed.approverSignPublicKey);
  const id = claimed.grant.approverDeviceId;
  const encryptPublicKey = receipt.approverEncryptPublicKey;
  const pin = {
    id,
    signPublicKey,
    encryptPublicKey,
    keyFingerprint: await computeDeviceFingerprint(id, signPublicKey, encryptPublicKey),
  };
  assertConfirmationReceipt({ receipt, request, claimed, keys });
  if (
    !(await verifyApprovalConfirmationMac(
      payload.secret,
      { request, approver: pin, grant: claimed.grant, keys },
      receipt.confirmationMac,
    ))
  ) {
    throw new Error("承認確認情報が一致しません");
  }
  const { revoked } = await checkDevicePin(store, marker.userId, pin);
  if (revoked.includes(marker.deviceId)) throw new Error("この端末は失効済みです");
  assertApprovalFresh(request, deadline);
  return pin;
}
