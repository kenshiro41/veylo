import { safeParse } from "valibot";
import { beforeAll, expect, it, vi } from "vite-plus/test";
import { workspaceInvitationPreviewSchema, workspaceSchema } from "@veylo/shared";
import { requireValue } from "../../../tests/fixtures/required";
import {
  generateRecoveryKey,
  setupVault,
  unlock,
  createBackup,
  verifyBackup,
  newWorkspace,
  unlockWorkspaces,
  workspaceKeyBytes,
  wrapWorkspaceKey,
  encryptWorkspaceInvitation,
  openWorkspaceInvitation,
  decryptWorkspaceName,
  encryptWorkspaceName,
  previousWorkspaceNameKeys,
  encryptItem,
  decryptItem,
  itemKey,
  encode,
  rotateVaultWithNewAccessKey,
  rotateWorkspace,
  encryptAttachment,
  decryptAttachment,
} from "./index";
import { sealKeyHistorySegment } from "./key-history";
import { aes, random } from "./primitives";
let owner: Awaited<ReturnType<typeof setupVault>>;
let member: Awaited<ReturnType<typeof setupVault>>;
beforeAll(async () => {
  owner = await setupVault(generateRecoveryKey());
  member = await setupVault(generateRecoveryKey());
});
it("rotates a shared key while retaining history and distributing all generations only on reinvitation", async () => {
  const original = await newWorkspace(owner.bundle, owner.keys, "Shared history");
  await unlockWorkspaces(owner.keys, owner.bundle, [original]);
  const oldKeys = new Map(owner.keys);
  const oldItem = await encryptItem(
    requireValue(oldKeys.get(original.id)),
    original.id,
    1,
    crypto.randomUUID(),
    { title: "before" },
  );
  const asset = await encryptAttachment(
    requireValue(oldKeys.get(original.id)),
    original.id,
    1,
    new Uint8Array([1, 2, 3]),
  );
  const next = await rotateWorkspace(owner.bundle, owner.keys, original);
  await unlockWorkspaces(owner.keys, owner.bundle, [next]);
  expect(next.keyVersion).toBe(2);
  expect(await decryptWorkspaceName(requireValue(owner.keys.get(next.id)), next)).toBe(
    "Shared history",
  );
  expect(await decryptItem(itemKey(owner.keys, oldItem), oldItem)).toStrictEqual({
    title: "before",
  });
  expect(await decryptAttachment(owner.keys, asset)).toStrictEqual(new Uint8Array([1, 2, 3]));
  const current = await encryptItem(requireValue(owner.keys.get(next.id)), next.id, 2, oldItem.id, {
    title: "after",
  });
  await expect(decryptItem(requireValue(oldKeys.get(next.id)), current)).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
  const raw = await workspaceKeyBytes(owner.keys, owner.bundle, next);
  const id = crypto.randomUUID();
  const secret = encode(crypto.getRandomValues(new Uint8Array(32)));
  try {
    const invitation = await encryptWorkspaceInvitation(raw, next.id, id, secret);
    const incoming = await openWorkspaceInvitation(invitation, next.id, id, secret);
    try {
      const joined = {
        ...next,
        access: await wrapWorkspaceKey(member.bundle, member.keys, next.id, incoming),
      };
      await unlockWorkspaces(member.keys, member.bundle, [joined]);
      expect(await decryptItem(itemKey(member.keys, current), current)).toStrictEqual({
        title: "after",
      });
      expect(await decryptAttachment(member.keys, asset)).toStrictEqual(new Uint8Array([1, 2, 3]));
    } finally {
      incoming.fill(0);
    }
  } finally {
    raw.fill(0);
  }
  await expect(
    unlockWorkspaces(owner.keys, owner.bundle, [{ ...next, keyVersion: 1 }]),
  ).rejects.toThrow("鍵が不正");
  const staleName = { ...next, metadata: original.metadata };
  const latest = await rotateWorkspace(owner.bundle, owner.keys, staleName);
  await unlockWorkspaces(owner.keys, owner.bundle, [latest]);
  expect(await decryptWorkspaceName(requireValue(owner.keys.get(next.id)), latest)).toBe(
    "Shared history",
  );
});
it("rotates the final inline generation and migrates all 101 keys into the first segment", async () => {
  const workspace = await newWorkspace(owner.bundle, owner.keys, "Final generation");
  const raw = new Uint8Array(32 * 100);
  const current = await workspaceKeyBytes(owner.keys, owner.bundle, workspace);
  raw.set(current, raw.length - current.length);
  current.fill(0);
  const keys = new Map(owner.keys);
  try {
    const previous = {
      ...workspace,
      keyVersion: 100,
      access: await wrapWorkspaceKey(owner.bundle, owner.keys, workspace.id, raw),
    };
    await unlockWorkspaces(keys, owner.bundle, [previous]);
    const next = await rotateWorkspace(owner.bundle, keys, previous);
    expect(next.keyVersion).toBe(101);
    await unlockWorkspaces(keys, owner.bundle, [next]);
    expect(await decryptWorkspaceName(requireValue(keys.get(next.id)), next)).toBe(
      "Final generation",
    );
    const invitationId = crypto.randomUUID();
    const secret = encode(crypto.getRandomValues(new Uint8Array(32)));
    const all = await workspaceKeyBytes(keys, owner.bundle, next);
    try {
      const encrypted = await encryptWorkspaceInvitation(all, next.id, invitationId, secret);
      const incoming = await openWorkspaceInvitation(encrypted, next.id, invitationId, secret);
      try {
        expect(incoming).toHaveLength(32 * 101);
        expect(incoming.subarray(0, raw.length)).toStrictEqual(raw);
      } finally {
        incoming.fill(0);
      }
    } finally {
      all.fill(0);
    }
    const before = structuredClone(next);
    const migrated = await rotateWorkspace(owner.bundle, keys, next);
    expect(migrated.keyVersion).toBe(102);
    const history = requireValue(migrated.history);
    expect(history.previous).toBeNull();
    expect(history.keyVersions).toStrictEqual(Array.from({ length: 101 }, (_, i) => i + 1));
    expect(migrated.access.wrappedKey.data).toHaveLength(64);
    await unlockWorkspaces(keys, owner.bundle, [migrated]);
    expect(await decryptWorkspaceName(requireValue(keys.get(next.id)), migrated)).toBe(
      "Final generation",
    );
    expect(next).toStrictEqual(before);
  } finally {
    raw.fill(0);
    keys.clear();
  }
});
it("joins a segmented workspace only after authenticating every generation", async () => {
  const workspace = await newWorkspace(owner.bundle, owner.keys, "Long history");
  const raw = crypto.getRandomValues(new Uint8Array(32 * 101));
  const keys = new Map(owner.keys);
  const id = workspace.id;
  const legacy = {
    ...workspace,
    keyVersion: 101,
    access: await wrapWorkspaceKey(owner.bundle, owner.keys, id, raw),
    metadata: null,
  };
  raw.fill(0);
  await unlockWorkspaces(keys, owner.bundle, [legacy]);
  const revoked = requireValue(keys.get(id));
  const oldAttachment = await encryptAttachment(
    itemKey(keys, { vaultId: id, keyVersion: 1 }),
    id,
    1,
    new Uint8Array([3, 1]),
  );
  const migrated = await rotateWorkspace(owner.bundle, keys, legacy);
  const root = requireValue(migrated.history);
  await unlockWorkspaces(keys, owner.bundle, [migrated]);
  const latest = await rotateWorkspace(owner.bundle, keys, migrated);
  const history = requireValue(latest.history);
  expect(history.previous).toStrictEqual(root.head);
  expect(history.keyVersions).toStrictEqual([102]);
  expect(safeParse(workspaceSchema, latest).success).toBe(true);
  expect(safeParse(workspaceSchema, { ...latest, history: undefined }).success).toBe(false);
  expect(safeParse(workspaceSchema, { ...latest, history: root }).success).toBe(false);
  const invitationId = crypto.randomUUID();
  const secret = encode(crypto.getRandomValues(new Uint8Array(32)));
  const vmk = await workspaceKeyBytes(keys, owner.bundle, latest);
  expect(vmk).toHaveLength(32);
  const invitation = await encryptWorkspaceInvitation(vmk, id, invitationId, secret, history);
  vmk.fill(0);
  expect(invitation.data).toHaveLength(64);
  expect(
    safeParse(workspaceInvitationPreviewSchema, { ...latest, encryptedKey: invitation }).success,
  ).toBe(true);
  await expect(openWorkspaceInvitation(invitation, id, invitationId, secret, root)).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
  await expect(openWorkspaceInvitation(invitation, id, invitationId, secret)).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
  const incoming = await openWorkspaceInvitation(invitation, id, invitationId, secret, history);
  const joined = {
    ...latest,
    access: await wrapWorkspaceKey(member.bundle, member.keys, id, incoming, history),
  };
  incoming.fill(0);
  const joinedKeys = new Map(member.keys);
  const originalKeys = new Map(joinedKeys);
  await expect(unlockWorkspaces(joinedKeys, member.bundle, [joined])).rejects.toThrow(
    "鍵履歴を取得できません",
  );
  expect(joinedKeys).toStrictEqual(originalKeys);
  const load = vi
    .fn(async () => root)
    .mockRejectedValueOnce(new Error("history fetch interrupted"));
  await expect(unlockWorkspaces(joinedKeys, member.bundle, [joined], load)).rejects.toThrow(
    "history fetch interrupted",
  );
  expect(joinedKeys).toStrictEqual(originalKeys);
  const modified = {
    ...root,
    envelope: { ...root.envelope, data: "A".repeat(root.envelope.data.length) },
  };
  await expect(
    unlockWorkspaces(joinedKeys, member.bundle, [joined], async () => modified),
  ).rejects.toThrow("鍵履歴が一致しません");
  expect(joinedKeys).toStrictEqual(originalKeys);
  await expect(
    unlockWorkspaces(keys, owner.bundle, [{ ...latest, access: legacy.access }], async () => root),
  ).rejects.toThrow(expect.objectContaining({ name: "OperationError" }));
  await unlockWorkspaces(joinedKeys, member.bundle, [joined], load);
  expect(load.mock.calls).toStrictEqual([
    [id, root.head],
    [id, root.head],
  ]);
  expect(await decryptAttachment(joinedKeys, oldAttachment)).toStrictEqual(new Uint8Array([3, 1]));
  const item = await encryptItem(requireValue(joinedKeys.get(id)), id, 103, crypto.randomUUID(), {
    title: "new",
  });
  expect(await decryptItem(itemKey(joinedKeys, item), item)).toStrictEqual({ title: "new" });
  await expect(decryptItem(revoked, item)).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
  const backup = await createBackup(
    member.bundle,
    joinedKeys,
    [item],
    [oldAttachment],
    [joined],
    undefined,
    undefined,
    [root],
  );
  expect(backup.version).toBe(2);
  const restored = await verifyBackup(backup, member.recoveryKey);
  expect(await decryptAttachment(restored.keys, oldAttachment)).toStrictEqual(
    new Uint8Array([3, 1]),
  );
  await expect(verifyBackup({ ...backup, history: [] }, member.recoveryKey)).rejects.toThrow(
    expect.objectContaining({ name: "ValiError" }),
  );
});
it("rejects mis-scoped segmented wraps and keeps the last representable generation readable", async () => {
  const workspace = await newWorkspace(owner.bundle, owner.keys, "Last generation");
  const keyVersion = Number.MAX_SAFE_INTEGER;
  const raw = random();
  const retired = random();
  try {
    const history = await sealKeyHistorySegment(
      await aes(raw),
      {
        kind: "workspace",
        vaultId: workspace.id,
        keyVersion,
        previous: { keyVersion: keyVersion - 1, digest: "A".repeat(43) },
      },
      new Map([[keyVersion - 1, retired]]),
    );
    const { id } = workspace;
    const access = await wrapWorkspaceKey(owner.bundle, owner.keys, id, raw, history);
    const current = { ...workspace, keyVersion, history, access };
    const opened = await workspaceKeyBytes(owner.keys, owner.bundle, current);
    expect(opened).toStrictEqual(raw);
    opened.fill(0);
    await expect(rotateWorkspace(owner.bundle, owner.keys, current)).rejects.toThrow(
      "ワークスペースの鍵世代が不正です",
    );
    for (const invalid of [
      { ...current, history: undefined },
      { ...current, keyVersion: 101 },
    ]) {
      await expect(workspaceKeyBytes(owner.keys, owner.bundle, invalid)).rejects.toThrow(
        "ワークスペースの鍵が不正です",
      );
    }
    await expect(
      wrapWorkspaceKey(owner.bundle, owner.keys, crypto.randomUUID(), raw, history),
    ).rejects.toThrow("ワークスペースの鍵履歴が不正です");
    const packedKeys = new Uint8Array(64);
    await expect(
      wrapWorkspaceKey(owner.bundle, owner.keys, id, packedKeys, history),
    ).rejects.toThrow("ワークスペースの鍵が不正です");
    await expect(
      encryptWorkspaceInvitation(packedKeys, id, crypto.randomUUID(), encode(raw), history),
    ).rejects.toThrow("招待コードが不正です");
  } finally {
    raw.fill(0);
    retired.fill(0);
  }
});
it.for([0, 31, 33, 32 * 102])(
  "rejects an authenticated workspace key with %i bytes",
  async (size) => {
    const id = crypto.randomUUID();
    const raw = new Uint8Array(size);
    raw.fill(7);
    const access = await wrapWorkspaceKey(owner.bundle, owner.keys, id, raw);
    const invitationId = crypto.randomUUID();
    const secret = encode(crypto.getRandomValues(new Uint8Array(32)));
    const encrypted = await encryptWorkspaceInvitation(raw, id, invitationId, secret);
    const buffers: Uint8Array[] = [];
    const decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
    const spy = vi.spyOn(crypto.subtle, "decrypt").mockImplementation(async (...args) => {
      const result = await decrypt(...args);
      buffers.push(new Uint8Array(result));
      return result;
    });
    try {
      await expect(
        workspaceKeyBytes(owner.keys, owner.bundle, {
          id,
          ownerId: owner.bundle.id,
          metadata: null,
          access,
        }),
      ).rejects.toThrow("ワークスペースの鍵が不正");
      await expect(openWorkspaceInvitation(encrypted, id, invitationId, secret)).rejects.toThrow(
        "招待コードが不正",
      );
    } finally {
      spy.mockRestore();
    }
    expect(buffers).toHaveLength(2);
    expect(buffers.every((buffer) => buffer.every((byte) => byte === 0))).toBe(true);
  },
);
it("rejects a shared workspace that would overwrite a personal vault key", async () => {
  const vault = owner.bundle.vaults[0];
  const original = owner.keys.get(vault.id);
  const access = await wrapWorkspaceKey(owner.bundle, owner.keys, vault.id, new Uint8Array(32));
  await expect(
    unlockWorkspaces(owner.keys, owner.bundle, [
      { id: vault.id, ownerId: owner.bundle.id, metadata: null, access },
    ]),
  ).rejects.toThrow("識別情報が不正");
  expect(owner.keys.get(vault.id)).toBe(original);
  const withoutAccess = { id: vault.id, ownerId: owner.bundle.id, metadata: null };
  await expect(
    unlockWorkspaces(owner.keys, owner.bundle, [withoutAccess]),
  ).resolves.toBeUndefined();
  expect(await decryptWorkspaceName(requireValue(owner.keys.get(vault.id)), withoutAccess)).toBe(
    "マイワークスペース",
  );
});
it("authenticates legacy personal names with retained keys and still rejects tampering", async () => {
  const vault = owner.bundle.vaults[0];
  const personal = {
    id: vault.id,
    ownerId: owner.bundle.id,
    metadata: await encryptWorkspaceName(
      requireValue(owner.keys.get(vault.id)),
      vault.id,
      "Personal name",
    ),
  };
  const { bundle: rotated, vakBytes } = await rotateVaultWithNewAccessKey(
    owner.bundle,
    vault.id,
    owner.recoveryKey,
  );
  vakBytes.fill(0);
  const keys = await unlock(rotated, owner.recoveryKey);
  const current = requireValue(keys.get(vault.id));
  const previous = previousWorkspaceNameKeys(keys, rotated, personal);
  await expect(decryptWorkspaceName(current, personal)).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
  expect(await decryptWorkspaceName(current, personal, previous)).toBe("Personal name");
  await expect(
    decryptWorkspaceName(current, { ...personal, id: crypto.randomUUID() }, previous),
  ).rejects.toThrow(expect.objectContaining({ name: "OperationError" }));
  await expect(
    decryptWorkspaceName(
      current,
      { ...personal, metadata: { ...personal.metadata, data: "AAAA" } },
      previous,
    ),
  ).rejects.toThrow(expect.objectContaining({ name: "OperationError" }));
});
it("shares only the invited workspace key and binds its ciphertext to the recipient", async () => {
  const workspace = await newWorkspace(owner.bundle, owner.keys, "Shared team");
  await unlockWorkspaces(owner.keys, owner.bundle, [workspace]);
  const raw = await workspaceKeyBytes(owner.keys, owner.bundle, workspace);
  const secret = encode(crypto.getRandomValues(new Uint8Array(32)));
  const id = crypto.randomUUID();
  const encrypted = await encryptWorkspaceInvitation(raw, workspace.id, id, secret);
  const incoming = await openWorkspaceInvitation(encrypted, workspace.id, id, secret);
  expect(incoming).toStrictEqual(raw);
  raw.fill(0);
  const membershipId = crypto.randomUUID();
  const joined = {
    ...workspace,
    membershipId,
    access: await wrapWorkspaceKey(
      member.bundle,
      member.keys,
      workspace.id,
      incoming,
      undefined,
      membershipId,
    ),
  };
  incoming.fill(0);
  await unlockWorkspaces(member.keys, member.bundle, [joined]);
  await expect(
    unlockWorkspaces(member.keys, member.bundle, [
      { ...joined, membershipId: crypto.randomUUID() },
    ]),
  ).rejects.toThrow("鍵が不正");
  await expect(
    workspaceKeyBytes(member.keys, member.bundle, { ...joined, access: undefined }),
  ).rejects.toThrow("鍵が不正");
  expect(await decryptWorkspaceName(requireValue(member.keys.get(workspace.id)), joined)).toBe(
    "Shared team",
  );
  const item = await encryptItem(
    requireValue(owner.keys.get(workspace.id)),
    workspace.id,
    1,
    crypto.randomUUID(),
    { title: "shared text" },
  );
  expect(await decryptItem(itemKey(member.keys, item), item)).toStrictEqual({
    title: "shared text",
  });
  expect(() => itemKey(member.keys, { vaultId: owner.bundle.vaults[0].id, keyVersion: 1 })).toThrow(
    "鍵の更新が必要です",
  );
  await expect(unlockWorkspaces(member.keys, member.bundle, [workspace])).rejects.toThrow(
    "ワークスペースの鍵が不正です",
  );
  await expect(openWorkspaceInvitation(encrypted, crypto.randomUUID(), id, secret)).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
  await expect(
    openWorkspaceInvitation(encrypted, workspace.id, id, encode(new Uint8Array(32))),
  ).rejects.toThrow(expect.objectContaining({ name: "OperationError" }));
  const { bundle: rotated, vakBytes } = await rotateVaultWithNewAccessKey(
    owner.bundle,
    owner.bundle.vaults[0].id,
    owner.recoveryKey,
  );
  vakBytes.fill(0);
  const reopened = await unlock(rotated, owner.recoveryKey);
  await unlockWorkspaces(reopened, rotated, [workspace]);
  expect(await decryptItem(itemKey(reopened, item), item)).toStrictEqual({ title: "shared text" });
});
