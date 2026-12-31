import { expect, it } from "vite-plus/test";
import {
  decryptAccountAvatar,
  decryptAccountAvatarRef,
  decryptAccountDisplayName,
  decryptWorkspaceMemberAvatar,
  decryptWorkspaceMemberProfile,
  encryptAccountAvatar,
  encryptAccountAvatarRef,
  encryptAccountDisplayName,
  encryptWorkspaceMemberAvatar,
  encryptWorkspaceMemberProfile,
  generateRecoveryKey,
  newWorkspace,
  rotateVaultWithNewAccessKey,
  rotateWorkspace,
  setupVault,
  unlockWithAccessKey,
  unlockWorkspaces,
  workspaceProfileKeySlot,
} from "./index";

it("encrypts and decrypts the account display name bound to the account ID", async () => {
  const first = await setupVault(generateRecoveryKey());
  const second = await setupVault(generateRecoveryKey());
  const encrypted = await encryptAccountDisplayName(
    first.bundle,
    first.keys,
    "  仕事用アカウント  ",
  );
  expect(await decryptAccountDisplayName(first.bundle, first.keys, encrypted)).toBe(
    "仕事用アカウント",
  );
  expect(await decryptAccountDisplayName(first.bundle, first.keys, null)).toBeUndefined();
  expect(await decryptAccountDisplayName(first.bundle, first.keys, undefined)).toBeUndefined();
  // Cross-account decryption must fail due to both different VMK and AAD account ID binding.
  await expect(decryptAccountDisplayName(second.bundle, second.keys, encrypted)).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
  await expect(
    decryptAccountDisplayName({ ...first.bundle, id: second.bundle.id }, first.keys, encrypted),
  ).rejects.toThrow(expect.objectContaining({ name: "OperationError" }));
  // Invalid display names are rejected before encryption.
  await expect(encryptAccountDisplayName(first.bundle, first.keys, "   ")).rejects.toThrow(
    "アカウント表示名を入力してください",
  );
  await expect(encryptAccountDisplayName(first.bundle, first.keys, "alice\nbob")).rejects.toThrow(
    "アカウント表示名に制御文字は使用できません",
  );
});

it("decrypts an existing encrypted display name after personal VMK rotation", async () => {
  const recoveryKey = generateRecoveryKey();
  const initial = await setupVault(recoveryKey);
  const encrypted = await encryptAccountDisplayName(initial.bundle, initial.keys, "個人用");
  const rotated = await rotateVaultWithNewAccessKey(
    initial.bundle,
    initial.bundle.vaults[0].id,
    recoveryKey,
  );
  const unlocked = await unlockWithAccessKey(rotated.bundle, rotated.vakBytes);
  try {
    expect(await decryptAccountDisplayName(rotated.bundle, unlocked, encrypted)).toBe("個人用");
  } finally {
    rotated.vakBytes.fill(0);
    initial.vakBytes.fill(0);
  }
});

it("encrypts and decrypts personal avatar ref and binary with account and size boundaries", async () => {
  const first = await setupVault(generateRecoveryKey());
  const second = await setupVault(generateRecoveryKey());
  const avatarBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
  const avatarId = crypto.randomUUID();
  const ref = await encryptAccountAvatarRef(first.bundle, first.keys, {
    avatarId,
    mimeType: "image/png",
    revision: 1,
  });
  expect(await decryptAccountAvatarRef(first.bundle, first.keys, ref)).toStrictEqual({
    avatarId,
    mimeType: "image/png",
    revision: 1,
  });
  await expect(decryptAccountAvatarRef(second.bundle, second.keys, ref)).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );

  const asset = await encryptAccountAvatar(first.bundle, first.keys, avatarBytes, avatarId);
  expect(await decryptAccountAvatar(first.bundle, first.keys, asset)).toStrictEqual(avatarBytes);
  await expect(decryptAccountAvatar(second.bundle, second.keys, asset)).rejects.toThrow(
    "アバターの保管庫が一致しません",
  );
  await expect(
    decryptAccountAvatar({ ...first.bundle, id: second.bundle.id }, first.keys, asset),
  ).rejects.toThrow(expect.objectContaining({ name: "OperationError" }));
  await expect(
    encryptAccountAvatar(first.bundle, first.keys, new Uint8Array(128 * 1024 + 1)),
  ).rejects.toThrow("アバター画像は128KB以内の有効な画像にしてください");
  first.vakBytes.fill(0);
  second.vakBytes.fill(0);
});

it("derives purpose-separated workspace profile keys and rejects cross-workspace, impersonation, and stale generation replay", async () => {
  const owner = await setupVault(generateRecoveryKey());
  const otherUser = crypto.randomUUID();
  const ws1 = await newWorkspace(owner.bundle, owner.keys, "Team A");
  const ws2 = await newWorkspace(owner.bundle, owner.keys, "Team B");
  await unlockWorkspaces(owner.keys, owner.bundle, [ws1, ws2]);

  expect(owner.keys.has(workspaceProfileKeySlot(ws1.id, 1))).toBe(true);
  expect(owner.keys.has(workspaceProfileKeySlot(ws2.id, 1))).toBe(true);

  const avatarId = crypto.randomUUID();
  const avatarBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 9, 8, 7]);
  const ciphertext = await encryptWorkspaceMemberProfile(
    owner.keys,
    { workspaceId: ws1.id, userId: owner.bundle.id, keyVersion: 1, revision: 1 },
    { displayName: "田中 太郎", avatarId, avatarMime: "image/png" },
  );
  const avatarAsset = await encryptWorkspaceMemberAvatar(
    owner.keys,
    { workspaceId: ws1.id, userId: owner.bundle.id, keyVersion: 1, revision: 1 },
    avatarBytes,
    avatarId,
  );

  expect(
    await decryptWorkspaceMemberProfile(
      owner.keys,
      { workspaceId: ws1.id, userId: owner.bundle.id, keyVersion: 1, revision: 1, ciphertext },
      1,
    ),
  ).toStrictEqual({ displayName: "田中 太郎", avatarId, avatarMime: "image/png" });

  expect(
    await decryptWorkspaceMemberAvatar(
      owner.keys,
      {
        workspaceId: ws1.id,
        userId: owner.bundle.id,
        expectedKeyVersion: 1,
        revision: 1,
        expectedAvatarId: avatarId,
      },
      avatarAsset,
    ),
  ).toStrictEqual(avatarBytes);

  // Cross-workspace replay rejected
  await expect(
    decryptWorkspaceMemberProfile(
      owner.keys,
      { workspaceId: ws2.id, userId: owner.bundle.id, keyVersion: 1, revision: 1, ciphertext },
      1,
    ),
  ).rejects.toThrow(expect.objectContaining({ name: "OperationError" }));

  // Impersonation (substituting userId) rejected
  await expect(
    decryptWorkspaceMemberProfile(
      owner.keys,
      { workspaceId: ws1.id, userId: otherUser, keyVersion: 1, revision: 1, ciphertext },
      1,
    ),
  ).rejects.toThrow(expect.objectContaining({ name: "OperationError" }));
  await expect(
    decryptWorkspaceMemberAvatar(
      owner.keys,
      {
        workspaceId: ws1.id,
        userId: otherUser,
        expectedKeyVersion: 1,
        revision: 1,
        expectedAvatarId: avatarId,
      },
      avatarAsset,
    ),
  ).rejects.toThrow(expect.objectContaining({ name: "OperationError" }));

  // Revision replay rejected
  await expect(
    decryptWorkspaceMemberProfile(
      owner.keys,
      { workspaceId: ws1.id, userId: owner.bundle.id, keyVersion: 1, revision: 2, ciphertext },
      1,
    ),
  ).rejects.toThrow(expect.objectContaining({ name: "OperationError" }));

  // After workspace key rotation, old generation profile is rejected and old profile subkey is not derived
  const rotatedWs1 = await rotateWorkspace(owner.bundle, owner.keys, ws1);
  const rotatedKeys = new Map(owner.keys);
  rotatedKeys.delete(workspaceProfileKeySlot(ws1.id, 1));
  await unlockWorkspaces(rotatedKeys, owner.bundle, [rotatedWs1]);
  expect(rotatedKeys.has(workspaceProfileKeySlot(ws1.id, 1))).toBe(false);
  expect(rotatedKeys.has(workspaceProfileKeySlot(ws1.id, 2))).toBe(true);
  await expect(
    decryptWorkspaceMemberProfile(
      rotatedKeys,
      { workspaceId: ws1.id, userId: owner.bundle.id, keyVersion: 1, revision: 1, ciphertext },
      2,
    ),
  ).rejects.toThrow("旧世代の共有プロフィールは復号できません");
  await expect(
    decryptWorkspaceMemberProfile(
      rotatedKeys,
      { workspaceId: ws1.id, userId: owner.bundle.id, keyVersion: 2, revision: 1, ciphertext },
      2,
    ),
  ).rejects.toThrow(expect.objectContaining({ name: "OperationError" }));
  owner.vakBytes.fill(0);
});
