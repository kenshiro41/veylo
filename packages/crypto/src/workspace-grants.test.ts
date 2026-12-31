import { describe, expect, it } from "vite-plus/test";
import { requireValue } from "@veylo/shared";
import { buildSignedRotationFixture } from "../../../tests/fixtures/workspace-rotation";
import {
  computeDeviceFingerprint,
  createWorkspaceKeyGrants,
  decryptItem,
  decryptWorkspaceName,
  encryptItem,
  formatWorkspaceVerificationCode,
  generateDeviceKeyPair,
  generateRecoveryKey,
  itemKey,
  openWorkspaceKeyGrant,
  openOwnerWorkspaceRecovery,
  recoverOwnerWorkspaceForRotation,
  sealOwnerWorkspaceRecovery,
  rewrapOwnerWorkspaceRecovery,
  rotateVaultWithNewAccessKey,
  parseWorkspaceVerificationCode,
  rotateWorkspaceForMembers,
  signWorkspaceCheckpoint,
  unlockWorkspaces,
  verifyWorkspaceCheckpoint,
  workspaceCheckpointDigest,
  workspaceKeyBytes,
  wrapWorkspaceKey,
} from "./index";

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
      await expect(
        sealOwnerWorkspaceRecovery(
          { ...params, confirmedDigest: "A".repeat(43) },
          f.currentKeyBytes,
        ),
      ).rejects.toThrow("所有者または共有鍵の確認情報が一致しません");
      const wrapped = await sealOwnerWorkspaceRecovery(params, f.currentKeyBytes);
      await expect(sealOwnerWorkspaceRecovery(params, f.currentKeyBytes.slice(1))).rejects.toThrow(
        "共有鍵の長さが不正です",
      );
      await expect(sealOwnerWorkspaceRecovery(params, new Uint8Array(32))).rejects.toThrow(
        expect.objectContaining({ name: "OperationError" }),
      );
      await expect(
        sealOwnerWorkspaceRecovery({ ...params, recoveryKey: nextRecoveryKey }, f.currentKeyBytes),
      ).rejects.toThrow(expect.objectContaining({ name: "OperationError" }));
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
      expect(await decryptItem(itemKey(restored, f.oldItem), f.oldItem)).toStrictEqual({
        title: "Before rotation",
      });
      expect(await decryptItem(itemKey(restored, currentItem), currentItem)).toStrictEqual({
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
      ).rejects.toThrow("所有者または共有鍵の確認情報が一致しません");
      await expect(
        openOwnerWorkspaceRecovery({ ...params, confirmedDigest: "A".repeat(43) }, wrapped, load),
      ).rejects.toThrow("所有者または共有鍵の確認情報が一致しません");
      await expect(
        openOwnerWorkspaceRecovery(params, wrapped, async () => ({
          ...f.nextWorkspace.history,
          envelope: wrapped,
        })),
      ).rejects.toThrow("鍵履歴が一致しません");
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
      ).rejects.toThrow(expect.objectContaining({ name: "OperationError" }));
      const next = await rotateVaultWithNewAccessKey(bundle, bundle.vaults[0].id, {
        recoveryKey,
        nextRecoveryKey,
      });
      next.vakBytes.fill(0);
      const changed = { ...params, bundle: next.bundle, recoveryKey: nextRecoveryKey };
      await expect(openOwnerWorkspaceRecovery(changed, wrapped, load)).rejects.toThrow(
        expect.objectContaining({ name: "OperationError" }),
      );
      await expect(rewrapOwnerWorkspaceRecovery(params, wrapped, params)).rejects.toThrow(
        "所有者の復旧キーの世代が一致しません",
      );
      await expect(
        rewrapOwnerWorkspaceRecovery(params, wrapped, {
          ...changed,
          recoveryKey: ` ${recoveryKey} `,
        }),
      ).rejects.toThrow("所有者の復旧キーの世代が一致しません");
      const replacement = await rewrapOwnerWorkspaceRecovery(params, wrapped, changed);
      await expect(openOwnerWorkspaceRecovery(params, replacement, load)).rejects.toThrow(
        expect.objectContaining({ name: "OperationError" }),
      );
      const migrated = await openOwnerWorkspaceRecovery(changed, replacement, load);
      expect(await decryptItem(itemKey(migrated, f.oldItem), f.oldItem)).toStrictEqual({
        title: "Before rotation",
      });
    } finally {
      f.currentKeyBytes.fill(0);
    }
  });

  it("restores the workspace access wrap and every historical key for owner rotation", async () => {
    const f = await buildSignedRotationFixture();
    try {
      const membershipId = crypto.randomUUID();
      const checkpoint = await signWorkspaceCheckpoint(f.ownerDevice.signPrivateKey, {
        ...f.body,
        members: [{ membershipId, userId: f.owner.bundle.id, role: "editor" }],
        recipients: [],
      });
      const params = {
        bundle: f.owner.bundle,
        recoveryKey: f.owner.recoveryKey,
        checkpoint,
        confirmedDigest: await workspaceCheckpointDigest(checkpoint),
      };
      const workspace = { ...f.nextWorkspace, membershipId, role: "editor" as const };
      const personalKeys = new Map(f.owner.keys);
      personalKeys.delete(workspace.id);
      personalKeys.delete(`${workspace.id}:1`);
      const wrapped = await sealOwnerWorkspaceRecovery(params, f.currentKeyBytes);
      const recover = (target = workspace, proof = params, envelope = wrapped) =>
        recoverOwnerWorkspaceForRotation(proof, envelope, async () => f.nextWorkspace.history, {
          workspace: target,
          personalKeys,
        });
      const restored = await recover();
      expect(restored.workspace.access.membershipId).toBe(membershipId);
      const raw = await workspaceKeyBytes(restored.keys, params.bundle, restored.workspace);
      try {
        expect(raw).toStrictEqual(f.currentKeyBytes);
      } finally {
        raw.fill(0);
      }
      expect(requireValue(restored.keys.get(workspace.id))).toBe(
        restored.keys.get(`${workspace.id}:2`),
      );
      expect(await decryptItem(itemKey(restored.keys, f.oldItem), f.oldItem)).toStrictEqual({
        title: "Before rotation",
      });
      const history = workspace.history;
      for (const mismatch of [
        { id: crypto.randomUUID() },
        { ownerId: crypto.randomUUID() },
        { membershipId: crypto.randomUUID() },
        { keyVersion: 1 },
        { history: { ...history, head: { ...history.head, digest: "A".repeat(43) } } },
      ]) {
        await expect(recover({ ...workspace, ...mismatch })).rejects.toThrow(
          "復旧対象が一致しません",
        );
      }
      for (const members of [
        [],
        [{ membershipId, userId: params.bundle.id, role: "viewer" as const }],
      ]) {
        const other = await signWorkspaceCheckpoint(f.ownerDevice.signPrivateKey, {
          ...f.body,
          members,
          recipients: [],
        });
        const proof = {
          ...params,
          checkpoint: other,
          confirmedDigest: await workspaceCheckpointDigest(other),
        };
        await expect(
          recover(workspace, proof, await sealOwnerWorkspaceRecovery(proof, f.currentKeyBytes)),
        ).rejects.toThrow("復旧対象が一致しません");
      }
      await expect(
        recover(workspace, { ...params, confirmedDigest: "A".repeat(43) }),
      ).rejects.toThrow("所有者または共有鍵の確認情報が一致しません");
      const { data } = await sealOwnerWorkspaceRecovery(params, f.currentKeyBytes);
      await expect(recover(workspace, params, { ...wrapped, data })).rejects.toThrow(
        expect.objectContaining({ name: "OperationError" }),
      );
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
        expect(await decryptItem(itemKey(f.member.keys, f.oldItem), f.oldItem)).toStrictEqual({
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
        expect(await decryptItem(itemKey(f.owner.keys, v2Item), v2Item)).toStrictEqual({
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
      const recipients = [f.recipient];
      for (let i = 0; i < 4; i++) {
        const deviceId = crypto.randomUUID();
        const keyFingerprint = await computeDeviceFingerprint(
          deviceId,
          f.recipient.signPublicKey,
          f.recipient.encryptPublicKey,
        );
        recipients.push({ ...f.recipient, deviceId, keyFingerprint });
      }
      const sign = () =>
        signWorkspaceCheckpoint(f.ownerDevice.signPrivateKey, { ...f.body, recipients });
      expect(await verifyWorkspaceCheckpoint(await sign())).toBe(true);
      recipients[4].keyFingerprint = outsider.fingerprint;
      expect(await verifyWorkspaceCheckpoint(await sign())).toBe(false);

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
    expect(parseWorkspaceVerificationCode(`  ${code}  `)).toStrictEqual({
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
