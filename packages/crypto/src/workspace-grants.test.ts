import { describe, expect, it } from "vite-plus/test";
import { WORKSPACE_GRANT_SUITE, requireValue, type WorkspaceRecipientDevice } from "@veylo/shared";
import {
  createWorkspaceKeyGrants,
  decryptItem,
  decryptWorkspaceName,
  encryptItem,
  formatWorkspaceVerificationCode,
  generateDeviceKeyPair,
  generateRecoveryKey,
  itemKey,
  newWorkspace,
  openWorkspaceKeyGrant,
  openOwnerWorkspaceRecovery,
  sealOwnerWorkspaceRecovery,
  rewrapOwnerWorkspaceRecovery,
  rotateVaultWithNewAccessKey,
  parseWorkspaceVerificationCode,
  rotateWorkspaceForMembers,
  setupVault,
  signWorkspaceCheckpoint,
  unlockWorkspaces,
  verifyWorkspaceCheckpoint,
  workspaceCheckpointDigest,
  workspaceKeyBytes,
  wrapWorkspaceKey,
} from "./index";

async function buildSignedRotationFixture() {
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

describe("workspace-grants crypto", () => {
  it("recovers signed workspace history without an owner device and binds the recovery generation", async () => {
    const f = await buildSignedRotationFixture();
    const { bundle, recoveryKey } = f.owner;
    const params = {
      bundle,
      recoveryKey,
      checkpoint: f.checkpoint,
      confirmedDigest: await workspaceCheckpointDigest(f.checkpoint),
    };
    const load = async () => f.nextWorkspace.history;
    const nextRecoveryKey = generateRecoveryKey();
    try {
      const wrapped = await sealOwnerWorkspaceRecovery(params, f.currentKeyBytes);
      await expect(sealOwnerWorkspaceRecovery(params, new Uint8Array(32))).rejects.toThrow();
      await expect(
        sealOwnerWorkspaceRecovery({ ...params, recoveryKey: nextRecoveryKey }, f.currentKeyBytes),
      ).rejects.toThrow();
      await unlockWorkspaces(f.owner.keys, bundle, [f.nextWorkspace]);
      const currentItem = await encryptItem(
        requireValue(f.owner.keys.get(f.workspace.id)),
        f.workspace.id,
        2,
        f.oldItem.id,
        { title: "New version" },
      );
      f.currentKeyBytes.fill(0);
      f.owner.keys.clear();
      const restored = await openOwnerWorkspaceRecovery(params, wrapped, load);
      expect(await decryptItem(itemKey(restored, f.oldItem), f.oldItem)).toEqual({
        title: "Before rotation",
      });
      expect(await decryptItem(itemKey(restored, currentItem), currentItem)).toEqual({
        title: "New version",
      });
      expect(requireValue(restored.get(f.workspace.id)).extractable).toBe(false);
      expect(restored.has(bundle.vaults[0].id)).toBe(false);
      await expect(
        openOwnerWorkspaceRecovery(
          { ...params, bundle: f.member.bundle, recoveryKey: f.member.recoveryKey },
          wrapped,
          load,
        ),
      ).rejects.toThrow();
      await expect(
        openOwnerWorkspaceRecovery({ ...params, confirmedDigest: "A".repeat(43) }, wrapped, load),
      ).rejects.toThrow();
      await expect(
        openOwnerWorkspaceRecovery(params, wrapped, async () => ({
          ...f.nextWorkspace.history,
          envelope: wrapped,
        })),
      ).rejects.toThrow();
      const fork = await signWorkspaceCheckpoint(f.ownerDevice.signPrivateKey, {
        ...f.body,
        rotationId: crypto.randomUUID(),
      });
      await expect(
        openOwnerWorkspaceRecovery(
          { ...params, checkpoint: fork, confirmedDigest: await workspaceCheckpointDigest(fork) },
          wrapped,
          load,
        ),
      ).rejects.toThrow();
      const next = await rotateVaultWithNewAccessKey(bundle, bundle.vaults[0].id, {
        recoveryKey,
        nextRecoveryKey,
      });
      next.vakBytes.fill(0);
      const changed = { ...params, bundle: next.bundle, recoveryKey: nextRecoveryKey };
      await expect(openOwnerWorkspaceRecovery(changed, wrapped, load)).rejects.toThrow();
      await expect(rewrapOwnerWorkspaceRecovery(params, wrapped, params)).rejects.toThrow();
      const replacement = await rewrapOwnerWorkspaceRecovery(params, wrapped, changed);
      await expect(openOwnerWorkspaceRecovery(params, replacement, load)).rejects.toThrow();
      const migrated = await openOwnerWorkspaceRecovery(changed, replacement, load);
      expect(await decryptItem(itemKey(migrated, f.oldItem), f.oldItem)).toEqual({
        title: "Before rotation",
      });
    } finally {
      f.currentKeyBytes.fill(0);
    }
  });
  it("rotates keys, signs checkpoints, delivers E2E grants, and unlocks prior + current versions", async () => {
    const f = await buildSignedRotationFixture();
    try {
      expect(await workspaceCheckpointDigest(f.body)).toHaveLength(43);
      expect(await verifyWorkspaceCheckpoint(f.checkpoint)).toBe(true);
      const grants = await createWorkspaceKeyGrants({
        workspaceKeyBytes: f.currentKeyBytes,
        checkpoint: f.checkpoint,
        approverDevice: f.ownerDevice,
        recipients: [f.recipient],
      });
      expect(grants).toHaveLength(1);
      const opened = await openWorkspaceKeyGrant({
        grant: grants[0],
        targetUserId: f.member.bundle.id,
        targetDevice: f.memberDevice,
        pinnedOwnerKeyFingerprint: f.ownerDevice.fingerprint,
      });
      try {
        expect(opened.membershipId).toBe(f.membershipId);
        expect(opened.role).toBe("editor");
        expect(opened.ownerKeyFingerprint).toBe(f.ownerDevice.fingerprint);
        const access = await wrapWorkspaceKey(
          f.member.bundle,
          f.member.keys,
          f.workspace.id,
          opened.rawKey,
          f.nextWorkspace.history,
          f.membershipId,
        );
        const joinedNext = { ...f.nextWorkspace, membershipId: f.membershipId, access };
        await unlockWorkspaces(f.member.keys, f.member.bundle, [joinedNext]);
        expect(
          await decryptWorkspaceName(requireValue(f.member.keys.get(f.workspace.id)), joinedNext),
        ).toBe("Team Vault");
        expect(await decryptItem(itemKey(f.member.keys, f.oldItem), f.oldItem)).toEqual({
          title: "Before rotation",
        });
        const v2Item = await encryptItem(
          requireValue(f.member.keys.get(f.workspace.id)),
          f.workspace.id,
          2,
          f.oldItem.id,
          { title: "After rotation" },
        );
        await unlockWorkspaces(f.owner.keys, f.owner.bundle, [f.nextWorkspace]);
        expect(await decryptItem(itemKey(f.owner.keys, v2Item), v2Item)).toEqual({
          title: "After rotation",
        });
      } finally {
        opened.rawKey.fill(0);
      }

      // Subsequent rotation using segment history
      const second = await rotateWorkspaceForMembers(f.owner.bundle, f.owner.keys, f.nextWorkspace);
      try {
        expect(second.nextWorkspace.keyVersion).toBe(3);
        const bytes = await workspaceKeyBytes(f.owner.keys, f.owner.bundle, second.nextWorkspace);
        bytes.fill(0);
      } finally {
        second.currentKeyBytes.fill(0);
      }
    } finally {
      f.currentKeyBytes.fill(0);
    }
  });

  it("rejects tampered checkpoints, wrong recipients, forged signatures, and unpinned owner keys", async () => {
    const f = await buildSignedRotationFixture();
    try {
      const grants = await createWorkspaceKeyGrants({
        workspaceKeyBytes: f.currentKeyBytes,
        checkpoint: f.checkpoint,
        approverDevice: f.ownerDevice,
        recipients: [f.recipient],
      });
      const grant = grants[0];
      const outsider = await generateDeviceKeyPair(crypto.randomUUID());

      const substituted = await signWorkspaceCheckpoint(outsider.signPrivateKey, {
        ...f.body,
        ownerSignPublicKey: outsider.signPublicKey,
        ownerEncryptPublicKey: outsider.encryptPublicKey,
      });
      expect(await verifyWorkspaceCheckpoint(substituted)).toBe(false);
      expect(
        await verifyWorkspaceCheckpoint({
          ...f.checkpoint,
          signature: "A".repeat(grant.signature.length),
        }),
      ).toBe(false);
      expect(
        await verifyWorkspaceCheckpoint({
          ...f.checkpoint,
          members: [...f.checkpoint.members, f.checkpoint.members[0]],
        }),
      ).toBe(false);
      expect(
        await verifyWorkspaceCheckpoint({
          ...f.checkpoint,
          recipients: [{ ...f.recipient, membershipId: crypto.randomUUID() }],
        }),
      ).toBe(false);
      expect(
        await verifyWorkspaceCheckpoint({
          ...f.checkpoint,
          recipients: [{ ...f.recipient, keyFingerprint: outsider.fingerprint }],
        }),
      ).toBe(false);

      await expect(
        openWorkspaceKeyGrant({
          grant,
          targetUserId: crypto.randomUUID(),
          targetDevice: f.memberDevice,
          pinnedOwnerKeyFingerprint: f.ownerDevice.fingerprint,
        }),
      ).rejects.toThrow("この端末向け");
      await expect(
        openWorkspaceKeyGrant({
          grant,
          targetUserId: f.member.bundle.id,
          targetDevice: outsider,
          pinnedOwnerKeyFingerprint: f.ownerDevice.fingerprint,
        }),
      ).rejects.toThrow("この端末向け");
      await expect(
        openWorkspaceKeyGrant({
          grant: { ...grant, keyVersion: 3 },
          targetUserId: f.member.bundle.id,
          targetDevice: f.memberDevice,
          pinnedOwnerKeyFingerprint: f.ownerDevice.fingerprint,
        }),
      ).rejects.toThrow("チェックポイントが一致");
      await expect(
        openWorkspaceKeyGrant({
          grant,
          targetUserId: f.member.bundle.id,
          targetDevice: f.memberDevice,
          pinnedOwnerKeyFingerprint: outsider.fingerprint,
        }),
      ).rejects.toThrow("端末鍵ピン");
      await expect(
        openWorkspaceKeyGrant({
          grant: { ...grant, signature: "A".repeat(grant.signature.length) },
          targetUserId: f.member.bundle.id,
          targetDevice: f.memberDevice,
          pinnedOwnerKeyFingerprint: f.ownerDevice.fingerprint,
        }),
      ).rejects.toThrow("署名を検証できません");
      await expect(
        createWorkspaceKeyGrants({
          workspaceKeyBytes: new Uint8Array(16),
          checkpoint: f.checkpoint,
          approverDevice: f.ownerDevice,
          recipients: [f.recipient],
        }),
      ).rejects.toThrow("鍵が不正");
    } finally {
      f.currentKeyBytes.fill(0);
    }
  });

  it("formats and parses workspace verification codes cleanly", () => {
    const workspaceId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    const deviceId = crypto.randomUUID();
    const keyFingerprint = "A".repeat(43);
    const code = formatWorkspaceVerificationCode({
      workspaceId,
      userId,
      deviceId,
      keyFingerprint,
    });
    expect(parseWorkspaceVerificationCode(`  ${code}  `)).toEqual({
      workspaceId,
      userId,
      deviceId,
      keyFingerprint,
    });
    expect(parseWorkspaceVerificationCode("invalid")).toBeNull();
    expect(
      parseWorkspaceVerificationCode(`wsverify1.${workspaceId}.${userId}.${deviceId}.bad`),
    ).toBeNull();
  });
});
