import * as v from "valibot";
import { loadDeviceIdentity } from "@/application/devices/device-identity.client";
import { formatWorkspaceVerificationCode, parseWorkspaceVerificationCode } from "@veylo/crypto";
import { fingerprintSchema, idSchema, type WorkspaceRecipientDevice } from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";

const pinSchema = v.object({ userId: idSchema, keyFingerprint: fingerprintSchema });
const trustSchema = v.record(idSchema, pinSchema);

const trustKey = (workspaceId: string) => `workspace-trust:${workspaceId}`;

export async function loadWorkspaceTrust(
  store: LocalStore,
  workspaceId: string,
): Promise<Partial<Record<string, v.InferOutput<typeof pinSchema>>>> {
  return (
    v.parse(v.optional(trustSchema), (await store.meta.get(trustKey(workspaceId)))?.value) ?? {}
  );
}

export async function currentWorkspaceVerificationCode(
  store: LocalStore,
  userId: string,
  workspaceId: string,
  sessionDeviceId: string | undefined,
): Promise<string> {
  const identity = await loadDeviceIdentity(store);
  if (!identity || identity.deviceId !== sessionDeviceId) {
    throw new Error("承認済み端末の鍵が見つかりません");
  }
  return formatWorkspaceVerificationCode({
    workspaceId,
    userId,
    deviceId: identity.deviceId,
    keyFingerprint: identity.fingerprint,
  });
}

export async function verifyWorkspaceMemberCode(params: {
  store: LocalStore;
  workspaceId: string;
  peerUserId: string;
  code: string;
  expectedDevices?: WorkspaceRecipientDevice[];
  assertScope: () => void;
}) {
  const { store, workspaceId, peerUserId, code, expectedDevices, assertScope } = params;
  const parsed = parseWorkspaceVerificationCode(code);
  if (!parsed || parsed.workspaceId !== workspaceId || parsed.userId !== peerUserId) {
    throw new Error("照合コードがこのワークスペースと相手のアカウントに一致しません");
  }
  if (
    expectedDevices &&
    !expectedDevices.some(
      ({ deviceId, userId, keyFingerprint }) =>
        deviceId === parsed.deviceId &&
        userId === parsed.userId &&
        keyFingerprint === parsed.keyFingerprint,
    )
  ) {
    throw new Error("照合コードに一致する承認済み端末が見つかりません");
  }
  await store.transaction("rw", store.meta, async () => {
    assertScope();
    const trust = await loadWorkspaceTrust(store, workspaceId);
    const pin = trust[parsed.deviceId];
    if (pin && (pin.userId !== parsed.userId || pin.keyFingerprint !== parsed.keyFingerprint)) {
      throw new Error("以前に照合した端末の鍵と一致しません");
    }
    await store.meta.put({
      key: trustKey(workspaceId),
      value: {
        ...trust,
        [parsed.deviceId]: { userId: parsed.userId, keyFingerprint: parsed.keyFingerprint },
      },
    });
    assertScope();
  });
}
