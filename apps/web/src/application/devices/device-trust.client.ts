import * as v from "valibot";
import { computeDeviceFingerprint, type DeviceKeyPair, encode } from "@veylo/crypto";
import {
  type Session,
  approvalRequestSchema,
  deviceTrustSchema,
  deviceEncryptionKeySchema,
  devicePublicKeySchema,
  idSchema,
} from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";

export type DevicePin = {
  id: string;
  signPublicKey: string;
  encryptPublicKey: string;
  keyFingerprint: string;
};

export type ApprovalRequest = v.InferOutput<typeof approvalRequestSchema>;

export type DeviceTrust = { pins: DevicePin[]; pendingPins?: DevicePin[]; revoked: string[] };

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

export async function loadDeviceTrust(store: LocalStore, userId: string): Promise<DeviceTrust> {
  return (
    v.parse(v.optional(deviceTrustSchema), (await store.meta.get(trustKey(userId)))?.value) ?? {
      pins: [],
      revoked: [],
    }
  );
}

export async function checkDevicePin(store: LocalStore, userId: string, pin: DevicePin) {
  const trust = await loadDeviceTrust(store, userId);
  if (trust.revoked.includes(pin.id)) throw new Error("失効済みの端末は照合できません");
  const existing = trust.pins.find(({ id }) => id === pin.id);
  const pending = trust.pendingPins?.find(({ id }) => id === pin.id);
  for (const known of [existing, pending]) {
    if (
      known &&
      (known.signPublicKey !== pin.signPublicKey ||
        known.encryptPublicKey !== pin.encryptPublicKey ||
        known.keyFingerprint !== pin.keyFingerprint)
    ) {
      throw new Error("照合済みの端末の公開鍵が一致しません");
    }
  }
  return { ...trust, existing, pending };
}

export function writeDeviceTrust(store: LocalStore, userId: string, trust: DeviceTrust) {
  const { pins, pendingPins, revoked } = trust;
  return store.meta.put({
    key: trustKey(userId),
    value: { pins, revoked, ...(pendingPins?.length ? { pendingPins } : {}) },
  });
}

export function saveDevicePin(
  store: LocalStore,
  userId: string,
  pin: DevicePin,
  directlyPaired = false,
) {
  return store.transaction("rw", store.meta, async () => {
    const trust = await checkDevicePin(store, userId, pin);
    if (trust.existing) return;
    if (trust.pending && !directlyPaired) throw new Error("未確定の端末承認を完了してください");
    await writeDeviceTrust(store, userId, {
      ...trust,
      pins: [...trust.pins, pin],
      pendingPins: trust.pendingPins?.filter(({ id }) => id !== pin.id),
    });
  });
}

// Persist authenticated keys separately until the approval operation succeeds.
export function stageDeviceApprovalPin(
  store: LocalStore,
  userId: string,
  pin: DevicePin,
  assertCurrent?: () => void,
) {
  return store.transaction("rw", store.meta, async () => {
    const trust = await checkDevicePin(store, userId, pin);
    assertCurrent?.();
    if (trust.existing || trust.pending) return;
    await writeDeviceTrust(store, userId, {
      ...trust,
      pendingPins: [...(trust.pendingPins ?? []), pin],
    });
  });
}

export function commitDeviceApprovalPin(store: LocalStore, userId: string, pin: DevicePin) {
  return store.transaction("rw", store.meta, async () => {
    const trust = await checkDevicePin(store, userId, pin);
    if (trust.existing) return;
    if (!trust.pending) throw new Error("端末承認が変更されました");
    await writeDeviceTrust(store, userId, {
      ...trust,
      pins: [...trust.pins, pin],
      pendingPins: trust.pendingPins?.filter(({ id }) => id !== pin.id),
    });
  });
}

function revokedTrust(trust: DeviceTrust, ids: string[]): DeviceTrust {
  const revoked = [...new Set([...trust.revoked, ...ids])];
  return {
    ...trust,
    revoked,
    pendingPins: trust.pendingPins?.filter(({ id }) => !revoked.includes(id)),
  };
}

// A local, explicit rejection is a deny decision, not evidence from a remote list.
export function rejectDeviceApprovalPin(
  store: LocalStore,
  userId: string,
  deviceId: string,
  pendingOnly = false,
) {
  return store.transaction("rw", store.meta, async () => {
    const trust = await loadDeviceTrust(store, userId);
    if (trust.pins.some(({ id }) => id === deviceId)) {
      throw new Error("照合済みの端末を取り消すには端末を失効させてください");
    }
    const uncertain = trust.pendingPins?.some(({ id }) => id === deviceId) ?? false;
    if (pendingOnly && !uncertain) throw new Error("未確定の端末承認がありません");
    await writeDeviceTrust(store, userId, revokedTrust(trust, [deviceId]));
    return uncertain;
  });
}

export function rememberRevokedDevices(store: LocalStore, userId: string, deviceIds: string[]) {
  if (!deviceIds.length) return Promise.resolve();
  return store.transaction("rw", store.meta, async () => {
    const trust = await loadDeviceTrust(store, userId);
    const next = revokedTrust(trust, deviceIds);
    if (next.revoked.length !== trust.revoked.length) await writeDeviceTrust(store, userId, next);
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

export async function loadApprovalRequest(
  store: LocalStore,
  session: Session,
): Promise<ApprovalRequest | undefined> {
  return v.parse(
    v.optional(approvalRequestSchema),
    (await store.meta.get(requestKey(session)))?.value,
  );
}

export function prepareApprovalRequest(
  store: LocalStore,
  session: Session,
  pair: DeviceKeyPair,
  action?: "renew" | "changed-identity",
) {
  return store.transaction("rw", store.meta, async () => {
    if (pair.deviceId !== session.deviceId) throw new Error("この端末の暗号鍵が一致しません");
    const existing = await loadApprovalRequest(store, session);
    if (action !== "renew" && existing?.fingerprint === pair.fingerprint) return existing;
    if (!action && !existing && session.approved && (await store.bundle())) return;
    const request: ApprovalRequest = {
      userId: session.userId,
      deviceId: session.deviceId,
      fingerprint: pair.fingerprint,
      nonce: encode(crypto.getRandomValues(new Uint8Array(32))),
    };
    if (action === "renew") request.manualSelected = true;
    await store.meta.put({ key: requestKey(request), value: request });
    return request;
  });
}

export async function consumeApprovalRequest(
  store: LocalStore,
  request: ApprovalRequest,
  pin?: DevicePin,
  assertCurrent?: () => void,
) {
  const key = requestKey(request);
  const active = v.parse(v.optional(approvalRequestSchema), (await store.meta.get(key))?.value);
  if (
    !active ||
    active.method !== request.method ||
    formatApprovalRequest(active) !== formatApprovalRequest(request)
  ) {
    throw new Error("端末の承認リクエストが変更されました。もう一度確認してください");
  }
  const { revoked } = await loadDeviceTrust(store, request.userId);
  if (revoked.includes(request.deviceId)) throw new Error("この端末は失効済みです");
  assertCurrent?.();
  if (pin) await saveDevicePin(store, request.userId, pin);
  assertCurrent?.();
  await store.meta.delete(key);
}

export async function persistOobApprovalRequest(
  store: LocalStore,
  session: Session,
  request: ApprovalRequest,
  automatic?: { nonce: string; assertCurrent: () => void },
) {
  return store.transaction("rw", store.meta, async () => {
    const existing = await loadApprovalRequest(store, session);
    if (!existing || session.userId !== request.userId || session.deviceId !== request.deviceId) {
      throw new Error("端末の承認リクエストが変更されました");
    }
    if (
      automatic &&
      (existing.method === "oob" || existing.manualSelected || existing.nonce !== automatic.nonce)
    ) {
      return false;
    }
    automatic?.assertCurrent();
    await store.meta.put({ key: requestKey(request), value: request });
    return true;
  });
}

export async function parsePeerDevicePin(input: string, session: Session): Promise<DevicePin> {
  const parts = input.trim().split(".");
  const [userId, id, signPublicKey, encryptPublicKey] = parts;
  if (
    parts.length !== 4 ||
    userId !== session.userId ||
    id === session.deviceId ||
    !v.safeParse(idSchema, id).success ||
    !v.safeParse(devicePublicKeySchema, signPublicKey).success ||
    !v.safeParse(deviceEncryptionKeySchema, encryptPublicKey).success
  ) {
    throw new Error("照合情報がこのアカウントの別端末と一致しません");
  }
  const keyFingerprint = await computeDeviceFingerprint(id, signPublicKey, encryptPublicKey);
  return { id, signPublicKey, encryptPublicKey, keyFingerprint };
}
