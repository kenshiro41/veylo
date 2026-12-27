import { loadDeviceIdentity } from "@/application/devices/device-identity.client";
import { api } from "@veylo/api-client";
import {
  offerCurrent,
  computeDeviceFingerprint,
  retiredWorkspaceDevices,
  workspaceCheckpointDigest,
} from "@veylo/crypto";
import {
  WORKSPACE_GRANT_SUITE,
  requireValue,
  admissionResponses,
  type WorkspaceAdmission,
  type Workspace,
  type WorkspaceCheckpoint,
  type WorkspaceMember,
  type WorkspaceRecipientDevice,
  type WorkspaceRole,
} from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";
import {
  isRevokedWorkspaceRecipient,
  loadConfirmedWorkspaceCheckpoint,
  loadPendingWorkspaceRemovals,
  loadWorkspaceTrust,
  type WorkspaceRevocations,
} from "./workspace-trust.client";

export type RotationRoster = Pick<WorkspaceCheckpoint, "members" | "recipients">;
export type WorkspaceRoleChange = { membershipId: string; role: WorkspaceRole };
export type WorkspaceRosterApproval = {
  admission?: WorkspaceAdmission;
  roleChange?: WorkspaceRoleChange;
  baseDigest: string;
  removedIds: string[];
  roster: RotationRoster;
};

function memberIdentity(member: RotationRoster["members"][number]) {
  return JSON.stringify([member.membershipId, member.userId, member.role]);
}

function recipientIdentity(recipient: WorkspaceRecipientDevice) {
  return JSON.stringify([memberIdentity(recipient), recipient.deviceId, recipient.keyFingerprint]);
}

function sameIdentities(left: string[], right: string[]) {
  return JSON.stringify(left.toSorted()) === JSON.stringify(right.toSorted());
}

function rosterMatches(
  checkpoint: RotationRoster,
  roster: RotationRoster,
  removedIds: string[],
  pendingDeviceIds: string[] = [],
) {
  const retained = (entry: { membershipId: string }) => !removedIds.includes(entry.membershipId);
  const revocations = { membershipIds: removedIds, deviceIds: pendingDeviceIds };
  return (
    removedIds.every((id) => checkpoint.members.some((member) => member.membershipId === id)) &&
    sameIdentities(
      checkpoint.members.filter(retained).map(memberIdentity),
      roster.members.map(memberIdentity),
    ) &&
    sameIdentities(
      checkpoint.recipients
        .filter((device) => !isRevokedWorkspaceRecipient(revocations, device))
        .map(recipientIdentity),
      roster.recipients.map(recipientIdentity),
    )
  );
}

function sameMemberships(
  previous: WorkspaceCheckpoint,
  roster: RotationRoster,
  removedIds: string[],
) {
  const identity = ({ membershipId, userId }: RotationRoster["members"][number]) =>
    JSON.stringify([membershipId, userId]);
  return (
    removedIds.every((id) =>
      previous.members.some(
        (member) => member.membershipId === id && member.userId !== previous.ownerId,
      ),
    ) &&
    sameIdentities(
      previous.members.filter((member) => !removedIds.includes(member.membershipId)).map(identity),
      roster.members.map(identity),
    )
  );
}

function assertRosterTransition(
  previous: WorkspaceCheckpoint,
  roster: RotationRoster,
  removedIds: string[],
) {
  if (!sameMemberships(previous, roster, removedIds)) {
    throw new Error("検証済みの参加資格と一致しません");
  }
  const retired = retiredWorkspaceDevices(previous, roster.recipients);
  if (roster.recipients.some((device) => retired.includes(device.deviceId))) {
    throw new Error("失効済みの配布先は復活できません");
  }
}

async function approvalBase(workspace: Workspace, previous: WorkspaceCheckpoint | undefined) {
  if (previous) return workspaceCheckpointDigest(previous);
  return JSON.stringify([
    "initial-workspace-rotation",
    workspace.id,
    workspace.ownerId,
    workspace.keyVersion ?? 1,
    workspace.history?.head.digest ?? null,
    workspace.metadata,
  ]);
}

function assertRosterApproval(
  baseDigest: string,
  roster: RotationRoster,
  removedIds: string[],
  approval: WorkspaceRosterApproval | undefined,
) {
  if (
    !approval ||
    approval.baseDigest !== baseDigest ||
    !sameIdentities(approval.removedIds, removedIds) ||
    !rosterMatches(approval.roster, roster, [])
  ) {
    throw new Error("検証済みの参加資格または配布先の変更を確認してください");
  }
}

export async function assertAuthorizedRoster(
  previous: WorkspaceCheckpoint | undefined,
  workspace: Workspace,
  roster: RotationRoster,
  options: { removedIds: string[]; pendingDeviceIds: string[]; approval?: WorkspaceRosterApproval },
) {
  const { removedIds, pendingDeviceIds, approval } = options;
  const revocations = { membershipIds: removedIds, deviceIds: pendingDeviceIds };
  if (roster.recipients.some((device) => isRevokedWorkspaceRecipient(revocations, device))) {
    throw new Error("承認済みの失効対象は配布先に含められません");
  }
  assertRosterBase(workspace, previous);
  if (previous) {
    assertRosterTransition(previous, roster, removedIds);
    if (!approval?.roleChange && rosterMatches(previous, roster, removedIds, pendingDeviceIds)) {
      return;
    }
  }
  assertRosterApproval(await approvalBase(workspace, previous), roster, removedIds, approval);
}

function assertRosterBase(workspace: Workspace, previous: WorkspaceCheckpoint | undefined) {
  if (!previous && !workspace.grantRequired) return;
  if (
    !previous ||
    !workspace.grantRequired ||
    previous.workspaceId !== workspace.id ||
    previous.ownerId !== workspace.ownerId ||
    previous.keyVersion !== workspace.keyVersion ||
    previous.historyDigest !== workspace.history?.head.digest
  ) {
    throw new Error("検証済みの参加資格と鍵世代が一致しません");
  }
}

function validateRemovedMembers(members: WorkspaceMember[], ownerId: string, removedIds: string[]) {
  for (const id of removedIds) {
    const member = members.find((entry) => entry.id === id);
    if (!member || member.userId === ownerId) {
      throw new Error("削除対象のメンバーが見つからないか、所有者は削除できません");
    }
  }
}

async function assertRecipientsVerified(
  trust: Awaited<ReturnType<typeof loadWorkspaceTrust>>,
  recipients: WorkspaceRecipientDevice[],
  identity: NonNullable<Awaited<ReturnType<typeof loadDeviceIdentity>>>,
  previous: WorkspaceCheckpoint | undefined,
) {
  for (const recipient of recipients) {
    const fingerprint = await computeDeviceFingerprint(
      recipient.deviceId,
      recipient.signPublicKey,
      recipient.encryptPublicKey,
    );
    const pin =
      recipient.deviceId === identity.deviceId
        ? { userId: recipient.userId, keyFingerprint: identity.fingerprint }
        : ((previous?.suite === WORKSPACE_GRANT_SUITE
            ? previous.recipients.find((device) => device.deviceId === recipient.deviceId)
            : undefined) ?? trust[recipient.deviceId]);
    if (
      pin?.userId !== recipient.userId ||
      pin.keyFingerprint !== fingerprint ||
      fingerprint !== recipient.keyFingerprint
    ) {
      throw new Error(`アカウント ${recipient.userId} の承認済み端末を照合してください`);
    }
  }
}

function resolveRemovedIds(
  members: WorkspaceMember[],
  ownerId: string,
  {
    requestedRemovals,
    previous,
    pendingRemovals,
  }: {
    requestedRemovals?: string[];
    previous: WorkspaceCheckpoint | undefined;
    pendingRemovals: string[];
  },
) {
  const present = new Set(members.map((member) => member.id));
  const removedIds =
    requestedRemovals ??
    [
      ...new Set([
        ...pendingRemovals,
        ...(previous?.members ?? [])
          .filter((member) => member.userId !== ownerId && !present.has(member.membershipId))
          .map((member) => member.membershipId),
      ]),
    ].toSorted();
  // An explicitly excluded former member may already have departed on D1.
  // The prior signed roster, not a missing API row, authorizes that exclusion.
  const removable = [...members];
  for (const member of previous?.members ?? []) {
    if (!removable.some(({ id }) => id === member.membershipId)) {
      removable.push({ id: member.membershipId, userId: member.userId, role: member.role });
    }
  }
  validateRemovedMembers(removable, ownerId, removedIds);
  return removedIds;
}

function assertCoveredRoster(
  retainedMembers: RotationRoster["members"],
  retainedRecipients: WorkspaceRecipientDevice[],
) {
  const covered = new Set(retainedRecipients.map(memberIdentity));
  const retained = new Set(retainedMembers.map(memberIdentity));
  if (
    retained.size !== retainedMembers.length ||
    new Set(retainedRecipients.map((device) => device.deviceId)).size !==
      retainedRecipients.length ||
    !sameIdentities([...retained], [...covered])
  ) {
    throw new Error("承認済み端末を確認できないメンバーがいます");
  }
}

export async function workspaceRotationRoster(
  store: LocalStore,
  workspace: Workspace,
  identity: NonNullable<Awaited<ReturnType<typeof loadDeviceIdentity>>>,
  {
    ownerId,
    removedIds: requestedRemovals,
    previous,
    pendingRemovals,
    roleChange,
  }: {
    roleChange?: WorkspaceRoleChange;
    ownerId: string;
    removedIds?: string[];
    previous: WorkspaceCheckpoint | undefined;
    pendingRemovals: WorkspaceRevocations;
  },
) {
  const [members, recipients] = await Promise.all([
    api.v1.workspaces.members.list(workspace.id),
    api.v1.workspaces.recipients(workspace.id),
  ]);
  const removedIds = resolveRemovedIds(members, ownerId, {
    requestedRemovals,
    previous,
    pendingRemovals: pendingRemovals.membershipIds,
  });
  const revocations = { membershipIds: removedIds, deviceIds: pendingRemovals.deviceIds };
  const retainedRecipients = recipients.filter(
    (device) => !isRevokedWorkspaceRecipient(revocations, device),
  );
  const owner = retainedRecipients.find(
    (r) => r.deviceId === identity.deviceId && r.userId === ownerId,
  );
  if (!owner || owner.keyFingerprint !== identity.fingerprint) {
    throw new Error("所有者の承認済み端末を確認できません");
  }
  await assertRecipientsVerified(
    await loadWorkspaceTrust(store, workspace.id),
    retainedRecipients,
    identity,
    previous,
  );
  const retainedMembers = [
    ...members,
    { id: owner.membershipId, userId: owner.userId, role: owner.role },
  ]
    .filter((m) => m.id && !removedIds.includes(m.id))
    .map((m) => ({ membershipId: requireValue(m.id), userId: m.userId, role: m.role }));
  assertCoveredRoster(retainedMembers, retainedRecipients);
  const roster = { members: retainedMembers, recipients: retainedRecipients };
  return { roster: applyRoleChange(roster, ownerId, roleChange), removedIds };
}

function applyRoleChange(
  roster: RotationRoster,
  ownerId: string,
  change?: WorkspaceRoleChange,
): RotationRoster {
  if (!change) return roster;
  if (
    !roster.members.some(
      (member) => member.membershipId === change.membershipId && member.userId !== ownerId,
    )
  ) {
    throw new Error("権限変更の対象メンバーを確認できません");
  }
  return {
    members: roster.members.map((member) =>
      member.membershipId === change.membershipId ? { ...member, role: change.role } : member,
    ),
    recipients: roster.recipients.map((device) =>
      device.membershipId === change.membershipId ? { ...device, role: change.role } : device,
    ),
  };
}

export async function previewWorkspaceRosterChange(
  store: LocalStore,
  workspace: Workspace,
  options: {
    sessionDeviceId: string | undefined;
    assertScope: () => void;
    roleChange?: WorkspaceRoleChange;
    removedIds?: string[];
  },
) {
  const { sessionDeviceId, assertScope, roleChange } = options;
  const previous = await loadConfirmedWorkspaceCheckpoint(store, workspace.id);
  const identity = await loadDeviceIdentity(store);
  if (!identity || identity.deviceId !== sessionDeviceId) {
    throw new Error("検証済みの参加資格がありません");
  }
  assertRosterBase(workspace, previous);
  const pendingRemovals = await loadPendingWorkspaceRemovals(store, workspace.id);
  const requestedRemovals = options.removedIds
    ? [...new Set([...options.removedIds, ...pendingRemovals.membershipIds])].toSorted()
    : undefined;
  const { roster, removedIds } = await workspaceRotationRoster(store, workspace, identity, {
    ownerId: workspace.ownerId,
    previous,
    pendingRemovals,
    roleChange,
    removedIds: requestedRemovals,
  });
  const approval = {
    baseDigest: await approvalBase(workspace, previous),
    removedIds,
    roster,
    roleChange,
  };
  await assertAuthorizedRoster(previous, workspace, roster, {
    removedIds,
    approval,
    pendingDeviceIds: pendingRemovals.deviceIds,
  });
  assertScope();
  return { previous, approval };
}

export function appendAdmission(
  roster: RotationRoster,
  workspace: Workspace,
  {
    previous,
    removedIds,
    admission,
  }: { previous?: WorkspaceCheckpoint; removedIds: string[]; admission?: WorkspaceAdmission },
) {
  if (admission) {
    if (
      !previous ||
      workspace.rotationPending ||
      removedIds.length ||
      !offerCurrent(admission.offer, Date.now())
    ) {
      throw new Error("参加要求を更新してください");
    }
    const { membershipId, userId, role } = admission.recipient;
    roster.members.push({ membershipId, userId, role });
    roster.recipients.push(...admissionResponses(admission).map((r) => r.recipient));
  }
}
