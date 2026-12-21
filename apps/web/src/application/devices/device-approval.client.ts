import * as v from "valibot";
import {
  type ApprovalRequest,
  type DevicePin,
  formatApprovalRequest,
  checkDevicePin,
} from "@/application/devices/device-trust.client";
import { computeDeviceFingerprint, encode, signApprovalConfirmation } from "@veylo/crypto";
import {
  type DeviceGrantClaimResponse,
  type DeviceKeyGrant,
  type KeyResponse,
  type OobApprovalRequest,
  deviceKeyGrantSchema,
  deviceEncryptionKeySchema,
  devicePublicKeySchema,
  fingerprintSchema,
  idSchema,
  keyResponseSchema,
} from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";

async function approvalDigest(
  request: ApprovalRequest,
  approver: DevicePin,
  grant: DeviceKeyGrant,
  keys: KeyResponse,
) {
  // The schemas normalize object properties in a fixed order before hashing.
  const transcript = [
    "veylo:device-approval:1",
    formatApprovalRequest(request),
    approver.id,
    approver.keyFingerprint,
    v.parse(deviceKeyGrantSchema, grant),
    v.parse(keyResponseSchema, keys),
  ];
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(transcript)),
  );
  return encode(new Uint8Array(digest));
}

export type ApprovalCommit = {
  request: ApprovalRequest;
  pin?: DevicePin;
  assertCurrent?: () => void;
};

export async function formatApprovalConfirmation(
  request: ApprovalRequest,
  approver: DevicePin,
  grant: DeviceKeyGrant,
  keys: KeyResponse,
) {
  const digest = await approvalDigest(request, approver, grant, keys);
  return [approver.id, approver.signPublicKey, approver.encryptPublicKey, digest].join(".");
}

function parseConfirmation(confirmation: string) {
  const parts = confirmation.trim().split(".");
  const [id, signPublicKey, encryptPublicKey, digest] = parts;
  if (
    parts.length !== 4 ||
    !v.safeParse(idSchema, id).success ||
    !v.safeParse(devicePublicKeySchema, signPublicKey).success ||
    !v.safeParse(deviceEncryptionKeySchema, encryptPublicKey).success ||
    !v.safeParse(fingerprintSchema, digest).success
  ) {
    throw new Error("承認確認情報の形式が一致しません");
  }
  return { id, signPublicKey, encryptPublicKey, digest };
}

function accessKeyVersion({ bundle }: KeyResponse) {
  if (bundle.passkeyAccess) return bundle.passkeyAccess.keyVersion ?? 1;
}

export async function verifyApprovalConfirmation(params: {
  store: LocalStore;
  request: ApprovalRequest;
  confirmation: string;
  claimed: DeviceGrantClaimResponse;
  keys: KeyResponse;
}): Promise<DevicePin> {
  const { store, request, confirmation, claimed, keys } = params;
  const { id, signPublicKey, encryptPublicKey, digest } = parseConfirmation(confirmation);
  const { grant } = claimed;
  if (
    id === request.deviceId ||
    grant.approverDeviceId !== id ||
    grant.approverKind !== "device" ||
    grant.targetDeviceId !== request.deviceId ||
    claimed.approverSignPublicKey !== signPublicKey ||
    keys.bundle.id !== request.userId
  ) {
    throw new Error("承認確認情報が一致しません。承認済みの端末でやり直してください");
  }
  if (accessKeyVersion(keys) !== grant.accessKeyVersion) {
    throw new Error("端末の鍵共有世代が一致しません");
  }
  const keyFingerprint = await computeDeviceFingerprint(id, signPublicKey, encryptPublicKey);
  const pin = { id, signPublicKey, encryptPublicKey, keyFingerprint };
  const { revoked } = await checkDevicePin(store, request.userId, pin);
  if (revoked.includes(request.deviceId)) throw new Error("この端末は失効済みです");
  if ((await approvalDigest(request, pin, grant, keys)) !== digest) {
    throw new Error("承認確認情報が古いか一致しません。承認済みの端末でやり直してください");
  }
  return pin;
}

export type OobAuthorization = {
  request: OobApprovalRequest;
  secret: string;
  deadline: number;
  assertOwned: () => void;
};

export async function approvalConfirmation(input: {
  request: ApprovalRequest;
  approver: DevicePin;
  grant: DeviceKeyGrant;
  keys: KeyResponse;
  oob?: OobAuthorization;
}) {
  const { request, approver, grant, keys, oob } = input;
  if (!oob) {
    return { confirmation: await formatApprovalConfirmation(request, approver, grant, keys) };
  }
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
