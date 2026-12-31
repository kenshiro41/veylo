import { expect, it, vi } from "vite-plus/test";
import {
  attachmentUrl,
  backup,
  discardQuarantinedAttachment,
  lockVault,
  openVault,
  quarantinedAttachments,
  recoverQuarantinedAttachment,
  save,
  switchWorkspace,
  uploadAttachment,
} from "@/application/vault.client";
import { createItem } from "../packages/core/src/index";
import {
  encode,
  encryptAttachment,
  generateRecoveryKey,
  newWorkspace,
  rotateVaultWithNewAccessKey,
  setupVault,
  unlock,
  unlockWorkspaces,
} from "../packages/crypto/src/index";
import { requireValue } from "./fixtures/required";
import { currentDb, registerFixtureHooks, initial, mockApi } from "./vault.fixture";

registerFixtureHooks();

type EncryptedAtt = Awaited<ReturnType<typeof encryptAttachment>>;
it.for([
  {
    kind: "gcm",
    reason: "unauthenticated",
    message: "添付ファイルの認証に失敗しました",
    buildPoisoned: async (_key: CryptoKey, good: EncryptedAtt) => ({
      ...good,
      content: { ...good.content, data: encode(new Uint8Array(32)) },
    }),
  },
  {
    kind: "foreign-vault",
    reason: "foreign-vault",
    message: "添付ファイルの保管庫が一致しません",
    buildPoisoned: async (key: CryptoKey, good: EncryptedAtt) =>
      encryptAttachment(key, crypto.randomUUID(), 1, new Uint8Array([4]), good.id),
  },
  {
    kind: "corrupt",
    reason: "corrupt",
    message: "添付IDが不正です",
    buildPoisoned: async (_key: CryptoKey, _good: EncryptedAtt, remoteValid: EncryptedAtt) =>
      remoteValid,
  },
])(
  "SA-05: quarantines poisoned uploaded cache ($kind), prevents silent backup omission, and recovers",
  async ({ reason, message, buildPoisoned }) => {
    const vault = initial.bundle.vaults[0];
    const key = requireValue(initial.keys.get(vault.id));
    const good = await encryptAttachment(key, vault.id, 1, new Uint8Array([5, 6, 7]));
    const remoteValid = await encryptAttachment(key, vault.id, 1, new Uint8Array([8, 9]));
    const poisoned = await buildPoisoned(key, good, remoteValid);
    const localRef = await uploadAttachment(new File(["local"], "local.txt"), createItem());
    await currentDb().attachments.put({ id: remoteValid.id, asset: remoteValid, uploaded: 1 });
    await currentDb().attachments.put({ id: good.id, asset: poisoned, uploaded: 1 });
    await save({ ...createItem(), title: "unsent page" });
    const queue = await currentDb().queue.toArray();
    let served: unknown = poisoned;
    mockApi(() => served);
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:ok");

    await expect(attachmentUrl(`veylo-file:${good.id}`)).rejects.toThrow(message);
    expect(await quarantinedAttachments()).toMatchObject([{ id: good.id, reason }]);
    expect(await currentDb().attachments.get(good.id)).toBeUndefined();
    expect(await currentDb().attachments.count()).toBe(2);
    expect(await currentDb().queue.toArray()).toStrictEqual(queue);
    expect(await attachmentUrl(localRef)).toBe("blob:ok");
    expect(await attachmentUrl(`veylo-file:${remoteValid.id}`)).toBe("blob:ok");
    await expect(backup(initial.recoveryKey)).rejects.toThrow(message);

    served = good;
    const { text } = await backup(initial.recoveryKey);
    expect(text).toContain(good.id);
    expect(text).toContain(remoteValid.id);
    expect(await quarantinedAttachments()).toStrictEqual([]);
    expect(await currentDb().attachments.get(good.id)).toStrictEqual({
      id: good.id,
      asset: good,
      uploaded: 1,
    });
    expect(await currentDb().queue.toArray()).toStrictEqual(queue);
  },
);

it("SA-05: supports explicit quarantine recovery and discard without losing local state", async () => {
  const vault = initial.bundle.vaults[0];
  const key = requireValue(initial.keys.get(vault.id));
  const good = await encryptAttachment(key, vault.id, 1, new Uint8Array([10, 11]));
  const forged = { ...good, content: { ...good.content, data: encode(new Uint8Array(32)) } };
  await uploadAttachment(new File(["keep"], "keep.txt"), createItem());
  await save({
    ...createItem(),
    title: "unsent",
    blocks: [{ type: "paragraph", content: `veylo-file:${good.id}` }],
  });
  const queue = await currentDb().queue.toArray();
  await currentDb().attachments.put({ id: good.id, asset: forged, uploaded: 1 });
  let served = forged;
  mockApi(() => served);

  await expect(attachmentUrl(`veylo-file:${good.id}`)).rejects.toThrow(
    "添付ファイルの認証に失敗しました",
  );
  expect(await quarantinedAttachments()).toHaveLength(1);
  served = good;
  await recoverQuarantinedAttachment(good.id, vault.id);
  expect(await quarantinedAttachments()).toStrictEqual([]);
  expect(await currentDb().attachments.get(good.id)).toStrictEqual({
    id: good.id,
    asset: good,
    uploaded: 1,
  });

  await currentDb().attachments.put({ id: good.id, asset: forged, uploaded: 1 });
  served = forged;
  await expect(attachmentUrl(`veylo-file:${good.id}`)).rejects.toThrow(
    "添付ファイルの認証に失敗しました",
  );
  await discardQuarantinedAttachment(good.id);
  expect(await quarantinedAttachments()).toStrictEqual([]);
  expect(await currentDb().queue.toArray()).toStrictEqual(queue);
  expect(await currentDb().attachments.count()).toBe(1);
  await expect(backup(initial.recoveryKey)).rejects.toThrow("添付ファイルの認証に失敗しました");
});

it("SA-05: preserves newer keyVersion attachments and recovers after unlocking rotated keys", async () => {
  const vault = initial.bundle.vaults[0];
  const rotation = await rotateVaultWithNewAccessKey(initial.bundle, vault.id, initial.recoveryKey);
  rotation.vakBytes.fill(0);
  const rotated = rotation.bundle;
  const rotatedKeys = await unlock(rotated, initial.recoveryKey);
  const v2Asset = await encryptAttachment(
    requireValue(rotatedKeys.get(vault.id)),
    vault.id,
    2,
    new Uint8Array([21, 22]),
  );
  rotatedKeys.clear();
  mockApi(() => v2Asset);

  await expect(attachmentUrl(`veylo-file:${v2Asset.id}`)).rejects.toThrow("鍵の更新");
  expect(await currentDb().attachments.get(v2Asset.id)).toBeUndefined();
  expect(await quarantinedAttachments()).toStrictEqual([]);

  await currentDb().attachments.put({ id: v2Asset.id, asset: v2Asset, uploaded: 1 });
  await expect(attachmentUrl(`veylo-file:${v2Asset.id}`)).rejects.toThrow("鍵の更新");
  await expect(backup(initial.recoveryKey)).rejects.toThrow("鍵の更新");
  expect(await currentDb().attachments.get(v2Asset.id)).toStrictEqual({
    id: v2Asset.id,
    asset: v2Asset,
    uploaded: 1,
  });
  expect(await quarantinedAttachments()).toStrictEqual([]);

  await currentDb().meta.put({ key: "bundle", value: rotated });
  await lockVault();
  await openVault(initial.recoveryKey);
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:v2");
  expect(await attachmentUrl(`veylo-file:${v2Asset.id}`)).toBe("blob:v2");
  expect((await backup(initial.recoveryKey)).text).toContain(v2Asset.id);
});

it("SA-05: isolates attachments across workspaces and accounts without poisoning caches", async () => {
  const shared = await newWorkspace(initial.bundle, initial.keys, "Shared");
  const sharedKeys = new Map(initial.keys);
  await unlockWorkspaces(sharedKeys, initial.bundle, [shared]);
  const sharedAsset = await encryptAttachment(
    requireValue(sharedKeys.get(shared.id)),
    shared.id,
    1,
    new Uint8Array([31, 32]),
  );
  sharedKeys.clear();
  await currentDb().meta.put({ key: "workspaces", value: [shared] });
  await switchWorkspace(shared.id);
  await switchWorkspace(initial.bundle.vaults[0].id);

  mockApi(() => sharedAsset);
  await expect(attachmentUrl(`veylo-file:${sharedAsset.id}`)).rejects.toThrow("別のワークスペース");
  expect(await currentDb().attachments.get(sharedAsset.id)).toBeUndefined();

  await currentDb().attachments.put({ id: sharedAsset.id, asset: sharedAsset, uploaded: 1 });
  await expect(attachmentUrl(`veylo-file:${sharedAsset.id}`)).rejects.toThrow("別のワークスペース");
  expect(await currentDb().attachments.get(sharedAsset.id)).toStrictEqual({
    id: sharedAsset.id,
    asset: sharedAsset,
    uploaded: 1,
  });
  expect(await quarantinedAttachments()).toStrictEqual([]);

  await switchWorkspace(shared.id);
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:shared");
  expect(await attachmentUrl(`veylo-file:${sharedAsset.id}`)).toBe("blob:shared");

  const otherAccount = await setupVault(generateRecoveryKey());
  otherAccount.vakBytes.fill(0);
  const otherVault = otherAccount.bundle.vaults[0];
  const foreignAsset = await encryptAttachment(
    requireValue(otherAccount.keys.get(otherVault.id)),
    otherVault.id,
    1,
    new Uint8Array([41]),
  );
  otherAccount.keys.clear();
  mockApi(() => foreignAsset);
  await expect(attachmentUrl(`veylo-file:${foreignAsset.id}`)).rejects.toThrow("保管庫");
  expect(await currentDb().attachments.get(foreignAsset.id)).toBeUndefined();
});
