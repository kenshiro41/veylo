import { reauthenticate } from "@/application/account/passkeys.client";
import { buildDeviceProof, loadDeviceIdentity } from "@/application/devices/device-identity.client";
import { api, isApiErrorCode } from "@veylo/api-client";
import {
  computeDeviceFingerprint,
  createWorkspaceKeyGrants,
  rotateWorkspace,
  rotateWorkspaceForMembers,
  signWorkspaceCheckpoint,
  verifyWorkspaceCheckpoint,
  workspaceCheckpointDigest,
  retiredWorkspaceDevices,
  type Unlocked,
} from "@veylo/crypto";
import {
  type KeyBundle,
  requireValue,
  type Workspace,
  type WorkspaceMember,
  type WorkspaceCheckpoint,
  type WorkspaceRecipientDevice,
  WORKSPACE_GRANT_SUITE,
} from "@veylo/shared";
import { type WorkspaceRotateBody } from "@veylo/shared/requests";
import { type LocalStore } from "@veylo/storage";
import { publishWorkspace, responseMayHaveBeenLost } from "./workspace-publication.client";
import {
  loadStagedWorkspaceRotation,
  loadConfirmedWorkspaceCheckpoint,
  loadWorkspaceTrust,
  stageWorkspaceRotation,
  discardRejectedRotation,
} from "./workspace-trust.client";

type RotationRoster = Pick<WorkspaceRotateBody["checkpoint"], "members" | "recipients">;

function memberIdentity(member: RotationRoster["members"][number]) {
  return JSON.stringify([member.membershipId, member.userId, member.role]);
}

function recipientIdentity(recipient: WorkspaceRecipientDevice) {
  return JSON.stringify([memberIdentity(recipient), recipient.deviceId, recipient.keyFingerprint]);
}

function sameIdentities(left: string[], right: string[]) {
  return JSON.stringify(left.toSorted()) === JSON.stringify(right.toSorted());
}

function rosterMatches(checkpoint: RotationRoster, roster: RotationRoster, removedIds: string[]) {
  const retained = (entry: { membershipId: string }) => !removedIds.includes(entry.membershipId);
  return (
    removedIds.every((id) => checkpoint.members.some((member) => member.membershipId === id)) &&
    sameIdentities(
      checkpoint.members.filter(retained).map(memberIdentity),
      roster.members.map(memberIdentity),
    ) &&
    sameIdentities(
      checkpoint.recipients.filter(retained).map(recipientIdentity),
      roster.recipients.map(recipientIdentity),
    )
  );
}

function assertAuthorizedRoster(
  previous: WorkspaceCheckpoint | undefined,
  workspace: Workspace,
  roster: RotationRoster,
  removedIds: string[],
) {
  if (!previous && !workspace.grantRequired) return;
  if (!previous) throw new Error("検証済みの参加資格がありません");
  const checkpoint = previous;
  if (
    !workspace.grantRequired ||
    checkpoint.keyVersion !== workspace.keyVersion ||
    checkpoint.historyDigest !== workspace.history?.head.digest
  ) {
    throw new Error("検証済みの参加資格と鍵世代が一致しません");
  }
  if (!rosterMatches(checkpoint, roster, removedIds)) {
    throw new Error("検証済みの参加資格または配布先と一致しません");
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
        : previous?.recipients.find((device) => device.deviceId === recipient.deviceId) ??
          trust[recipient.deviceId];
    if (
      pin?.userId !== recipient.userId ||
      pin.keyFingerprint !== fingerprint ||
      fingerprint !== recipient.keyFingerprint
    ) {
      throw new Error(`アカウント ${recipient.userId} の承認済み端末を照合してください`);
    }
  }
}

async function workspaceRotationRoster(
  store: LocalStore,
  workspace: Workspace,
  identity: NonNullable<Awaited<ReturnType<typeof loadDeviceIdentity>>>,
  {
    ownerId,
    removedIds,
    previous,
  }: { ownerId: string; removedIds: string[]; previous: WorkspaceCheckpoint | undefined },
) {
  const [members, recipients] = await Promise.all([
    api.v1.workspaces.members.list(workspace.id),
    api.v1.workspaces.recipients(workspace.id),
  ]);
  // An explicitly excluded former member may already have departed on D1.
  // The prior signed roster, not a missing API row, authorizes that exclusion.
  const removable = [...members];
  for (const member of previous?.members ?? []) {
    if (!removable.some(({ id }) => id === member.membershipId)) {
      removable.push({ id: member.membershipId, userId: member.userId, role: member.role });
    }
  }
  validateRemovedMembers(removable, ownerId, removedIds);
  const retainedRecipients = recipients.filter((r) => !removedIds.includes(r.membershipId));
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
  const covered = new Set(retainedRecipients.map((r) => r.membershipId));
  if (retainedMembers.some((member) => !covered.has(member.membershipId))) {
    throw new Error("承認済み端末を確認できないメンバーがいます");
  }
  return { members: retainedMembers, recipients: retainedRecipients };
}

async function signAndStageRotation(params: {
  store: LocalStore;
  bundle: KeyBundle;
  keys: Unlocked;
  workspace: Workspace;
  identity: NonNullable<Awaited<ReturnType<typeof loadDeviceIdentity>>>;
  removedIds: string[];
  previous: WorkspaceCheckpoint | undefined;
  staged: WorkspaceRotateBody | undefined;
  assertScope: () => void;
}): Promise<WorkspaceRotateBody> {
  const { store, bundle, keys, workspace, identity, removedIds, previous, staged, assertScope } = params;
  const baseVersion = workspace.keyVersion ?? 1;
  const roster = await workspaceRotationRoster(store, workspace, identity, {
    ownerId: bundle.id,
    removedIds,
    previous,
  });
  assertAuthorizedRoster(previous, workspace, roster, removedIds);
  const rotationId = crypto.randomUUID();
  const { nextWorkspace, currentKeyBytes } = await rotateWorkspaceForMembers(
    bundle,
    keys,
    workspace,
  );
  try {
    const nextHistory = requireValue(nextWorkspace.history);
    const checkpoint = await signWorkspaceCheckpoint(identity.signPrivateKey, {
      v: 1,
      suite: WORKSPACE_GRANT_SUITE,
      workspaceId: workspace.id,
      ownerId: bundle.id,
      ownerDeviceId: identity.deviceId,
      ownerSignPublicKey: identity.signPublicKey,
      ownerEncryptPublicKey: identity.encryptPublicKey,
      ownerKeyFingerprint: identity.fingerprint,
      keyVersion: baseVersion + 1,
      historyDigest: nextHistory.head.digest,
      previousCheckpointDigest: previous ? await workspaceCheckpointDigest(previous) : null,
      retiredDeviceIds: previous ? retiredWorkspaceDevices(previous, roster.recipients) : [],
      rotationId,
      metadata: requireValue(nextWorkspace.metadata),
      removedMembershipIds: removedIds,
      ...roster,
      rotatedAt: Date.now(),
    });
    const grants = await createWorkspaceKeyGrants({
      workspaceKeyBytes: currentKeyBytes,
      checkpoint,
      approverDevice: identity,
      recipients: roster.recipients,
    });
    const payload: WorkspaceRotateBody = {
      rotationId,
      baseVersion,
      baseMetadata: workspace.metadata,
      metadata: requireValue(nextWorkspace.metadata),
      history: nextHistory,
      removedMembershipIds: removedIds,
      checkpoint,
      grants: grants.map(({ checkpoint: _checkpoint, ...grant }) => grant),
    };
    await stageWorkspaceRotation(store, staged, payload, assertScope);
    return payload;
  } finally {
    currentKeyBytes.fill(0);
  }
}

async function assertLocalRotation(
  checkpoint: WorkspaceRotateBody["checkpoint"],
  workspace: Workspace,
  identity: NonNullable<Awaited<ReturnType<typeof loadDeviceIdentity>>>,
) {
  if (
    checkpoint.workspaceId !== workspace.id ||
    checkpoint.ownerId !== workspace.ownerId ||
    !checkpoint.recipients.some(
      (device) =>
        device.userId === workspace.ownerId &&
        device.deviceId === identity.deviceId &&
        device.keyFingerprint === identity.fingerprint,
    ) ||
    !(await verifyWorkspaceCheckpoint(checkpoint))
  ) {
    throw new Error("検証済みの共有鍵配布状態が一致しません");
  }
}

async function buildOrReuseRotation(params: {
  store: LocalStore;
  bundle: KeyBundle;
  keys: Unlocked;
  workspace: Workspace;
  sessionDeviceId: string | undefined;
  removedIds: string[];
  assertScope: () => void;
}): Promise<WorkspaceRotateBody> {
  const { store, workspace, sessionDeviceId, removedIds } = params;
  const identity = await loadDeviceIdentity(store);
  if (!identity || identity.deviceId !== sessionDeviceId) {
    throw new Error("承認済み端末の鍵が見つかりません。この端末を再承認してください");
  }
  const baseVersion = workspace.keyVersion ?? 1;
  const previous = await loadConfirmedWorkspaceCheckpoint(store, workspace.id);
  if (previous) await assertLocalRotation(previous, workspace, identity);
  const staged = await loadStagedWorkspaceRotation(store, workspace.id);
  if (staged?.baseVersion === baseVersion) {
    if (
      staged.checkpoint.ownerDeviceId !== identity.deviceId ||
      staged.checkpoint.ownerKeyFingerprint !== identity.fingerprint ||
      JSON.stringify(staged.removedMembershipIds) !== JSON.stringify(removedIds) ||
      !(await verifyWorkspaceCheckpoint(staged.checkpoint))
    ) {
      throw new Error("未確定の共有鍵更新候補を確認してください");
    }
    params.assertScope();
    return staged;
  }
  return signAndStageRotation({ ...params, identity, previous, staged });
}

export async function stopSharedWorkspace(params: {
  store: LocalStore;
  bundle: KeyBundle;
  keys: Unlocked;
  workspace: Workspace | undefined;
  sessionDeviceId: string | undefined;
  assertScope: () => void;
}) {
  const { store, bundle, keys, workspace, assertScope } = params;
  if (!workspace?.access || workspace.ownerId !== bundle.id) {
    throw new Error("共有を停止できるのは所有者だけです");
  }
  if (workspace.grantRequired) {
    const previous = await loadConfirmedWorkspaceCheckpoint(store, workspace.id);
    if (!previous) throw new Error("検証済みの参加資格がありません");
    return rotateSharedWorkspace({
      ...params,
      workspace,
      removedMembershipIds: previous.members
        .filter((member) => member.userId !== bundle.id)
        .map((member) => member.membershipId),
    });
  }
  if (await loadConfirmedWorkspaceCheckpoint(store, workspace.id)) {
    throw new Error("署名済みの共有鍵配布状態を確認してください");
  }
  const next = await rotateWorkspace(bundle, keys, workspace);
  assertScope();
  await reauthenticate(store);
  return publishWorkspace(next, assertScope, () =>
    api.v1.workspaces.stopSharing(workspace.id, {
      access: next.access,
      metadata: next.metadata,
      baseVersion: workspace.keyVersion ?? 1,
      history: next.history,
    }),
  );
}

export async function rotateSharedWorkspace(params: {
  store: LocalStore;
  bundle: KeyBundle;
  keys: Unlocked;
  workspace: Workspace;
  sessionDeviceId: string | undefined;
  removedMembershipIds: string[];
  assertScope: () => void;
}) {
  const { store, bundle, keys, workspace, sessionDeviceId, removedMembershipIds, assertScope } =
    params;
  if (!workspace.access || workspace.ownerId !== bundle.id || workspace.keyPending) {
    throw new Error("共有鍵を更新できるのは所有者だけです");
  }
  const removedIds = [...new Set(removedMembershipIds)].toSorted();
  await reauthenticate(store);
  assertScope();
  const staged = await buildOrReuseRotation({
    store,
    bundle,
    keys,
    workspace,
    sessionDeviceId,
    removedIds,
    assertScope,
  });
  assertScope();
  return publishWorkspaceRotation(store, staged, assertScope);
}

async function confirmWorkspaceRotation(
  store: LocalStore,
  payload: WorkspaceRotateBody,
  assertScope: () => void,
) {
  const { workspaceId, ownerDeviceId } = payload.checkpoint;
  const identity = await loadDeviceIdentity(store);
  const expected = payload.grants.find((grant) => grant.targetDeviceId === ownerDeviceId);
  if (!identity || identity.deviceId !== ownerDeviceId || !expected) return false;
  assertScope();
  const { challenge } = await api.v1.workspaces.grantOptions(workspaceId);
  const deviceProof = await buildDeviceProof(identity, "workspace-grant", challenge);
  assertScope();
  const { grant } = await api.v1.workspaces.claimGrant(workspaceId, { deviceProof });
  const { checkpoint, ...received } = grant;
  const [actualDigest, expectedDigest] = await Promise.all([
    workspaceCheckpointDigest(checkpoint),
    workspaceCheckpointDigest(payload.checkpoint),
  ]);
  assertScope();
  return (
    actualDigest === expectedDigest &&
    checkpoint.signature === payload.checkpoint.signature &&
    JSON.stringify(received) === JSON.stringify(expected)
  );
}

async function publishWorkspaceRotation(
  store: LocalStore,
  payload: WorkspaceRotateBody,
  assertScope: () => void,
) {
  const { workspaceId } = payload.checkpoint;
  try {
    await api.v1.workspaces.rotate(workspaceId, payload);
  } catch (error) {
    const conflict = isApiErrorCode(error, "KEY_CONFLICT", 409);
    if (!conflict && !responseMayHaveBeenLost(error)) throw error;
    assertScope();
    const remote = await api.v1.workspaces.list().catch(() => null);
    assertScope();
    if (
      !remote?.some(
        (workspace) =>
          workspace.id === workspaceId &&
          workspace.ownerId === payload.checkpoint.ownerId &&
          workspace.grantRequired &&
          workspace.keyVersion === payload.checkpoint.keyVersion &&
          workspace.history?.head.digest === payload.checkpoint.historyDigest,
      )
    ) {
      if (conflict) await discardRejectedRotation(store, payload, assertScope);
      throw error;
    }
    if (!(await confirmWorkspaceRotation(store, payload, assertScope).catch(() => false))) {
      throw error;
    }
    return remote;
  }
}
