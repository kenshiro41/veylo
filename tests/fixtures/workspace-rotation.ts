import {
  setupVault,
  generateRecoveryKey,
  generateDeviceKeyPair,
  newWorkspace,
  unlockWorkspaces,
  encryptItem,
  rotateWorkspaceForMembers,
  signWorkspaceCheckpoint,
} from "../../packages/crypto/src/index";
import {
  WORKSPACE_GRANT_SUITE,
  requireValue,
  type WorkspaceRecipientDevice,
} from "../../packages/shared/src/index";

export async function buildSignedRotationFixture() {
  const owner = await setupVault(generateRecoveryKey());
  const member = await setupVault(generateRecoveryKey());
  const ownerDevice = await generateDeviceKeyPair(crypto.randomUUID());
  const memberDevice = await generateDeviceKeyPair(crypto.randomUUID());
  const workspace = await newWorkspace(owner.bundle, owner.keys, "Team Vault");
  await unlockWorkspaces(owner.keys, owner.bundle, [workspace]);
  const oldItem = await encryptItem(
    requireValue(owner.keys.get(workspace.id)),
    workspace.id,
    1,
    crypto.randomUUID(),
    { title: "Before rotation" },
  );
  const { nextWorkspace, currentKeyBytes } = await rotateWorkspaceForMembers(
    owner.bundle,
    owner.keys,
    workspace,
  );
  const membershipId = crypto.randomUUID();
  const recipient: WorkspaceRecipientDevice = {
    membershipId,
    userId: member.bundle.id,
    role: "editor",
    deviceId: memberDevice.deviceId,
    keyFingerprint: memberDevice.fingerprint,
    signPublicKey: memberDevice.signPublicKey,
    encryptPublicKey: memberDevice.encryptPublicKey,
  };
  const body = {
    v: 1 as const,
    suite: WORKSPACE_GRANT_SUITE,
    workspaceId: workspace.id,
    ownerId: owner.bundle.id,
    ownerDeviceId: ownerDevice.deviceId,
    ownerSignPublicKey: ownerDevice.signPublicKey,
    ownerEncryptPublicKey: ownerDevice.encryptPublicKey,
    rotationId: crypto.randomUUID(),
    metadata: nextWorkspace.metadata,
    removedMembershipIds: [],
    ownerKeyFingerprint: ownerDevice.fingerprint,
    keyVersion: 2,
    historyDigest: nextWorkspace.history.head.digest,
    members: [{ membershipId, userId: member.bundle.id, role: "editor" as const }],
    recipients: [recipient],
    rotatedAt: Date.now(),
  };
  const checkpoint = await signWorkspaceCheckpoint(ownerDevice.signPrivateKey, body);
  return {
    owner,
    member,
    ownerDevice,
    memberDevice,
    workspace,
    nextWorkspace,
    currentKeyBytes,
    oldItem,
    membershipId,
    recipient,
    body,
    checkpoint,
  };
}
