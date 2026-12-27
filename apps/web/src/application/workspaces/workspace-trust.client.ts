import * as v from "valibot";
import { loadDeviceIdentity } from "@/application/devices/device-identity.client";
import { formatWorkspaceVerificationCode, parseWorkspaceVerificationCode } from "@veylo/crypto";
import {
  PQ_REVIEW,
  fingerprintSchema,
  idSchema,
  historicalCheckpointSchema,
  type WorkspaceCheckpoint,
  type WorkspaceRecipientDevice,
} from "@veylo/shared";
import { workspaceRotateSchema, type WorkspaceRotateBody } from "@veylo/shared/requests";
import { type LocalStore } from "@veylo/storage";

export const receiptKey = (workspaceId: string, membershipId: string) =>
  `workspace-admission:${workspaceId}:${membershipId}`;

const rotationKey = (workspaceId: string) => `workspace-rotation:${workspaceId}`;
const removalsKey = (workspaceId: string) => `workspace-rotation-removals:${workspaceId}`;

const revocationsSchema = v.object({
  membershipIds: v.array(idSchema),
  deviceIds: v.array(idSchema),
});
export type WorkspaceRevocations = v.InferOutput<typeof revocationsSchema>;

const mergeRevocations = (left: WorkspaceRevocations, right: WorkspaceRevocations) => ({
  membershipIds: [...new Set([...left.membershipIds, ...right.membershipIds])].toSorted(),
  deviceIds: [...new Set([...left.deviceIds, ...right.deviceIds])].toSorted(),
});

function checkpointRevocations(checkpoint: WorkspaceCheckpoint | undefined): WorkspaceRevocations {
  return {
    membershipIds: checkpoint?.removedMembershipIds ?? [],
    deviceIds: checkpoint?.retiredDeviceIds ?? [],
  };
}

export async function loadPendingWorkspaceRemovals(store: LocalStore, workspaceId: string) {
  const value = (await store.meta.get(removalsKey(workspaceId)))?.value;
  const persisted = v.parse(
    v.union([
      revocationsSchema,
      v.pipe(
        v.array(idSchema),
        v.transform((membershipIds) => ({ membershipIds, deviceIds: [] })),
      ),
    ]),
    value ?? { membershipIds: [], deviceIds: [] },
  );
  // Preserve approvals from staged candidates written before the unified record existed.
  const staged = await loadStagedWorkspaceRotation(store, workspaceId);
  return mergeRevocations(persisted, checkpointRevocations(staged?.checkpoint));
}

export function isRevokedWorkspaceRecipient(
  revocations: WorkspaceRevocations,
  recipient: Pick<WorkspaceRecipientDevice, "membershipId" | "deviceId">,
) {
  return (
    revocations.membershipIds.includes(recipient.membershipId) ||
    revocations.deviceIds.includes(recipient.deviceId)
  );
}

async function savePendingWorkspaceRemovals(
  store: LocalStore,
  workspaceId: string,
  revocations: WorkspaceRevocations,
) {
  if (revocations.membershipIds.length || revocations.deviceIds.length) {
    await store.meta.put({ key: removalsKey(workspaceId), value: revocations });
  } else {
    await store.meta.delete(removalsKey(workspaceId));
  }
}

export async function loadStagedWorkspaceRotation(store: LocalStore, workspaceId: string) {
  return v.parse(
    v.optional(workspaceRotateSchema),
    (await store.meta.get(rotationKey(workspaceId)))?.value,
  );
}

// An uncertain request is retried with the original signed body, never inferred to be committed.
export async function stageWorkspaceRotation(
  store: LocalStore,
  {
    previous,
    staged,
    pendingRemovals,
    payload,
  }: {
    previous: WorkspaceCheckpoint | undefined;
    staged: WorkspaceRotateBody | undefined;
    pendingRemovals: WorkspaceRevocations;
    payload: WorkspaceRotateBody;
  },
  assertScope: () => void,
) {
  const workspaceId = payload.checkpoint.workspaceId;
  await store.transaction("rw", store.meta, async () => {
    assertScope();
    const current = await loadStagedWorkspaceRotation(store, workspaceId);
    const confirmed = await loadConfirmedWorkspaceCheckpoint(store, workspaceId);
    const removals = await loadPendingWorkspaceRemovals(store, workspaceId);
    if (
      JSON.stringify(removals) !== JSON.stringify(pendingRemovals) ||
      JSON.stringify(current) !== JSON.stringify(staged) ||
      JSON.stringify(confirmed) !== JSON.stringify(previous)
    ) {
      throw new Error("共有鍵の配布状態が更新されました");
    }
    const approved = mergeRevocations(removals, checkpointRevocations(payload.checkpoint));
    if (
      approved.membershipIds.some((id) => !payload.removedMembershipIds.includes(id)) ||
      approved.deviceIds.some((id) => !payload.checkpoint.retiredDeviceIds?.includes(id)) ||
      payload.checkpoint.members.some((member) =>
        approved.membershipIds.includes(member.membershipId),
      ) ||
      payload.checkpoint.recipients.some((recipient) =>
        isRevokedWorkspaceRecipient(approved, recipient),
      )
    ) {
      throw new Error("承認済みの失効対象が更新候補に含まれていません");
    }
    await savePendingWorkspaceRemovals(store, workspaceId, approved);
    await store.meta.put({ key: rotationKey(workspaceId), value: payload });
    assertScope();
  });
}

const checkpointKey = (workspaceId: string) => `workspace-checkpoint:${workspaceId}`;

export async function loadConfirmedWorkspaceCheckpoint(store: LocalStore, workspaceId: string) {
  return v.parse(
    v.optional(historicalCheckpointSchema),
    (await store.meta.get(checkpointKey(workspaceId)))?.value,
  );
}

export type VerifiedWorkspaceCheckpoint = {
  previous: WorkspaceCheckpoint | undefined;
  next: WorkspaceCheckpoint;
  chain: WorkspaceCheckpoint[];
};

// Runs inside the same transaction that stores the verified key and history.
export async function commitVerifiedWorkspaceCheckpoint(
  store: LocalStore,
  { previous, next }: VerifiedWorkspaceCheckpoint,
) {
  const current = await loadConfirmedWorkspaceCheckpoint(store, next.workspaceId);
  if (JSON.stringify(current) !== JSON.stringify(previous)) {
    throw new Error("共有鍵の確定状態が更新されました");
  }
  await store.meta.put({ key: checkpointKey(next.workspaceId), value: next });
  const staged = await loadStagedWorkspaceRotation(store, next.workspaceId);
  if (!previous || next.keyVersion > previous.keyVersion) {
    const pending = await loadPendingWorkspaceRemovals(store, next.workspaceId);
    await savePendingWorkspaceRemovals(store, next.workspaceId, {
      membershipIds: pending.membershipIds.filter(
        (id) =>
          next.members.some((member) => member.membershipId === id) ||
          next.recipients.some((recipient) => recipient.membershipId === id),
      ),
      deviceIds: pending.deviceIds.filter(
        (id) =>
          !next.retiredDeviceIds?.includes(id) ||
          next.recipients.some((recipient) => recipient.deviceId === id),
      ),
    });
  }
  if (staged && staged.checkpoint.keyVersion <= next.keyVersion) {
    await store.meta.delete(rotationKey(next.workspaceId));
  }
}

export async function discardRejectedRotation(
  store: LocalStore,
  payload: WorkspaceRotateBody,
  assertScope: () => void,
) {
  await store.transaction("rw", store.meta, async () => {
    assertScope();
    const { workspaceId } = payload.checkpoint;
    const current = await loadStagedWorkspaceRotation(store, workspaceId);
    if (JSON.stringify(current) === JSON.stringify(payload)) {
      await savePendingWorkspaceRemovals(
        store,
        workspaceId,
        await loadPendingWorkspaceRemovals(store, workspaceId),
      );
      await store.meta.delete(rotationKey(workspaceId));
    }
    assertScope();
  });
}

const pinSchema = v.object({ userId: idSchema, keyFingerprint: fingerprintSchema });
const trustSchema = v.record(idSchema, pinSchema);

const trustKey = (workspaceId: string) =>
  PQ_REVIEW ? `workspace-trust-pq:${workspaceId}` : `workspace-trust:${workspaceId}`;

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
