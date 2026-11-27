import * as v from "valibot";
import { db } from "@/application/vault-state.client";
import { type DeviceKeyPair, encode } from "@veylo/crypto";
import { type Session, approvalRequestSchema, deviceTrustSchema } from "@veylo/shared";

export type DevicePin = {
  id: string;
  signPublicKey: string;
  encryptPublicKey: string;
  keyFingerprint: string;
};

export type ApprovalRequest = {
  userId: string;
  deviceId: string;
  fingerprint: string;
  nonce: string;
};

export type DeviceTrust = { pins: DevicePin[]; revoked: string[] };

const trustKey = (userId: string) => `deviceTrust:${userId}`;
const requestKey = ({ userId, deviceId }: Pick<ApprovalRequest, "userId" | "deviceId">) =>
  `deviceApproval:${userId}:${deviceId}`;

export function devicePin(pair: DeviceKeyPair): DevicePin {
  return {
    id: pair.deviceId,
    signPublicKey: pair.signPublicKey,
    encryptPublicKey: pair.encryptPublicKey,
    keyFingerprint: pair.fingerprint,
  };
}

export async function loadDeviceTrust(userId: string): Promise<DeviceTrust> {
  return (
    v.parse(v.optional(deviceTrustSchema), (await db.meta.get(trustKey(userId)))?.value) ?? {
      pins: [],
      revoked: [],
    }
  );
}

export async function checkDevicePin(userId: string, pin: DevicePin) {
  const trust = await loadDeviceTrust(userId);
  if (trust.revoked.includes(pin.id)) throw new Error("失効済みの端末は照合できません");
  const existing = trust.pins.find(({ id }) => id === pin.id);
  if (
    existing &&
    (existing.signPublicKey !== pin.signPublicKey ||
      existing.encryptPublicKey !== pin.encryptPublicKey ||
      existing.keyFingerprint !== pin.keyFingerprint)
  )
    throw new Error("照合済みの端末の公開鍵が一致しません");
  return { ...trust, existing };
}

export function saveDevicePin(userId: string, pin: DevicePin) {
  return db.transaction("rw", db.meta, async () => {
    const { pins, revoked, existing } = await checkDevicePin(userId, pin);
    if (existing) return;
    await db.meta.put({ key: trustKey(userId), value: { pins: [...pins, pin], revoked } });
  });
}

export function rememberRevokedDevices(userId: string, deviceIds: string[]) {
  if (!deviceIds.length) return Promise.resolve();
  return db.transaction("rw", db.meta, async () => {
    const { pins, revoked } = await loadDeviceTrust(userId);
    const next = [...new Set([...revoked, ...deviceIds])];
    if (next.length !== revoked.length)
      await db.meta.put({ key: trustKey(userId), value: { pins, revoked: next } });
  });
}

export function formatApprovalRequest(request: ApprovalRequest) {
  return [request.userId, request.deviceId, request.fingerprint, request.nonce].join(".");
}

export function parseApprovalRequest(input: string): ApprovalRequest | undefined {
  const parts = input.trim().split(".");
  if (parts.length !== 4) return;
  const [userId, deviceId, fingerprint, nonce] = parts;
  const parsed = v.safeParse(approvalRequestSchema, { userId, deviceId, fingerprint, nonce });
  return parsed.success ? parsed.output : undefined;
}

export async function loadApprovalRequest(session: Session): Promise<ApprovalRequest | undefined> {
  return v.parse(
    v.optional(approvalRequestSchema),
    (await db.meta.get(requestKey(session)))?.value,
  );
}

export function prepareApprovalRequest(
  session: Session,
  pair: DeviceKeyPair,
  action?: "renew" | "changed-identity",
) {
  return db.transaction("rw", db.meta, async () => {
    if (pair.deviceId !== session.deviceId) throw new Error("この端末の暗号鍵が一致しません");
    const existing = await loadApprovalRequest(session);
    if (action !== "renew" && existing?.fingerprint === pair.fingerprint) return existing;
    if (!action && !existing && session.approved && (await db.bundle())) return;
    const request: ApprovalRequest = {
      userId: session.userId,
      deviceId: session.deviceId,
      fingerprint: pair.fingerprint,
      nonce: encode(crypto.getRandomValues(new Uint8Array(32))),
    };
    await db.meta.put({ key: requestKey(request), value: request });
    return request;
  });
}

export async function consumeApprovalRequest(request: ApprovalRequest, pin?: DevicePin) {
  const key = requestKey(request);
  const active = v.parse(v.optional(approvalRequestSchema), (await db.meta.get(key))?.value);
  if (!active || formatApprovalRequest(active) !== formatApprovalRequest(request))
    throw new Error("端末の承認リクエストが変更されました。もう一度確認してください");
  const { revoked } = await loadDeviceTrust(request.userId);
  if (revoked.includes(request.deviceId)) throw new Error("この端末は失効済みです");
  if (pin) await saveDevicePin(request.userId, pin);
  await db.meta.delete(key);
}
