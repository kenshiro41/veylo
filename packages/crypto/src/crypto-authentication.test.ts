import { expect, it } from "vite-plus/test";
import legacyBackup from "../../../tests/fixtures/legacy-backup.json";
import { requireValue } from "../../../tests/fixtures/required";
import { registerFixtureHooks, initial, legacyRecoveryKey } from "./crypto.fixture";
import {
  unlock,
  encryptItem,
  decryptItem,
  itemKey,
  enableDeviceKeyAccess,
  rotateVaultWithNewAccessKey,
  createBackup,
  verifyBackup,
  encryptAttachment,
  decryptAttachment,
  encode,
} from "./index";
registerFixtureHooks();
it("rejects an unsupported item crypto version", async () => {
  const vault = initial.bundle.vaults[0];
  const key = requireValue(initial.keys.get(vault.id));
  const item = await encryptItem(key, vault.id, 1, crypto.randomUUID(), "secret");
  await expect(decryptItem(key, { ...item, cryptoVersion: 2 })).rejects.toThrow(
    expect.objectContaining({ name: "ValiError" }),
  );
});
it.for([
  [
    "purged",
    (a: Awaited<ReturnType<typeof encryptItem>>) => ({
      ...a,
      navigation: { ...a.wrappedKey, purged: true },
    }),
  ],
  ["deleted", (a: Awaited<ReturnType<typeof encryptItem>>) => ({ ...a, deleted: true })],
  ["id", (a: Awaited<ReturnType<typeof encryptItem>>) => ({ ...a, id: crypto.randomUUID() })],
  ["keyVersion", (a: Awaited<ReturnType<typeof encryptItem>>) => ({ ...a, keyVersion: 2 })],

  [
    "updatedAt",
    (a: Awaited<ReturnType<typeof encryptItem>>) => ({ ...a, updatedAt: a.updatedAt + 1 }),
  ],
  [
    "content.data",
    (a: Awaited<ReturnType<typeof encryptItem>>) => ({
      ...a,
      content: {
        ...a.content,
        data: flipFirstChar(a.content.data),
      },
    }),
  ],
] as const)(
  "authenticates ciphertext, AAD and tombstones: tampered %s",
  async ([_field, mutate]) => {
    const v = initial.bundle.vaults[0];
    const key = requireValue(initial.keys.get(v.id));
    const a = await encryptItem(key, v.id, 1, crypto.randomUUID(), "secret");
    await expect(decryptItem(key, mutate(a))).rejects.toThrow(
      expect.objectContaining({ name: "OperationError" }),
    );
  },
);
it("checks recovery key length and accepts whitespace surrounding a pasted key", async () => {
  await expect(unlock(initial.bundle, "short-recovery-key")).rejects.toThrow("復旧キー");
  await expect(unlock(initial.bundle, encode(new Uint8Array(32)))).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
  await expect(unlock(initial.bundle, ` ${initial.recoveryKey}\n`)).resolves.toBeInstanceOf(Map);
});
it("rotates VMKs while keeping encrypted history decryptable", async () => {
  const v = initial.bundle.vaults[0];
  const item = await encryptItem(
    requireValue(initial.keys.get(v.id)),
    v.id,
    1,
    crypto.randomUUID(),
    "history",
  );
  const { bundle: next, vakBytes } = await rotateVaultWithNewAccessKey(
    initial.bundle,
    v.id,
    initial.recoveryKey,
  );
  vakBytes.fill(0);
  const keys = await unlock(next, initial.recoveryKey);
  expect(next.vaults[0].keyVersion).toBe(2);
  expect(await decryptItem(itemKey(keys, item), item)).toBe("history");
});
it("rejects a valid backup manifest with an undecryptable attachment in a later batch", async () => {
  const vault = initial.bundle.vaults[0];
  const key = requireValue(initial.keys.get(vault.id));
  const assets = await Promise.all(
    Array.from({ length: 5 }, () => encryptAttachment(key, vault.id, 1, new Uint8Array([1]))),
  );
  assets[4].content = assets[0].content;
  const backup = await createBackup(initial.bundle, initial.keys, [], assets);
  await expect(verifyBackup(backup, initial.recoveryKey)).rejects.toMatchObject({
    name: "OperationError",
  });
});

it("authenticates a complete backup including encrypted attachments", async () => {
  const v = initial.bundle.vaults[0];
  const key = requireValue(initial.keys.get(v.id));
  const item = await encryptItem(key, v.id, 1, crypto.randomUUID(), "backup");
  const asset = await encryptAttachment(key, v.id, 1, new Uint8Array([1, 2, 3]));
  expect(await decryptAttachment(initial.keys, asset)).toStrictEqual(new Uint8Array([1, 2, 3]));
  const confirmed = await encryptItem(key, v.id, 1, item.id, "confirmed");
  const synced = await encryptItem(key, v.id, 1, crypto.randomUUID(), "synced");
  const unsynced = await encryptItem(key, v.id, 1, crypto.randomUUID(), "unsynced");
  const pendingPages = [
    { id: item.revisionId, baseVersion: 3, confirmed: { item: confirmed, version: 3 } },
    { id: unsynced.revisionId, baseVersion: 0, initialBaseVersion: 0 },
  ];
  const confirmedVersions = [{ id: synced.revisionId, version: 2 }];
  const backup = await createBackup(
    initial.bundle,
    initial.keys,
    [item, synced, unsynced],
    [asset],
    [],
    pendingPages,
    confirmedVersions,
  );
  const verified = await verifyBackup(JSON.parse(JSON.stringify(backup)), initial.recoveryKey);
  expect(verified.keys).toBeInstanceOf(Map);
  expect(verified.backup.pendingPages).toStrictEqual(pendingPages);
  expect(verified.backup.confirmedVersions).toStrictEqual(confirmedVersions);
  await expect(verifyBackup({ ...backup, items: [] }, initial.recoveryKey)).rejects.toThrow(
    "バックアップの改ざんを検出しました",
  );
  await expect(
    verifyBackup(
      { ...backup, pendingPages: [{ id: item.revisionId, baseVersion: 3 }, pendingPages[1]] },
      initial.recoveryKey,
    ),
  ).rejects.toThrow("改ざん");
  await expect(
    verifyBackup(
      {
        ...backup,
        pendingPages: [
          { ...pendingPages[0], confirmed: { item: confirmed, version: 2 } },
          pendingPages[1],
        ],
      },
      initial.recoveryKey,
    ),
  ).rejects.toThrow("改ざん");
  await expect(verifyBackup({ ...backup, pendingPages: [] }, initial.recoveryKey)).rejects.toThrow(
    "改ざん",
  );
  await expect(
    verifyBackup(
      { ...backup, pendingPages: [{ ...pendingPages[0], baseVersion: 0 }, pendingPages[1]] },
      initial.recoveryKey,
    ),
  ).rejects.toThrow("改ざん");
  await expect(
    verifyBackup(
      { ...backup, confirmedVersions: [{ id: synced.revisionId, version: 3 }] },
      initial.recoveryKey,
    ),
  ).rejects.toThrow("改ざん");
  await expect(
    verifyBackup({ ...backup, confirmedVersions: [] }, initial.recoveryKey),
  ).rejects.toThrow("改ざん");
  await expect(
    createBackup(
      initial.bundle,
      initial.keys,
      [item],
      [asset],
      [],
      [{ id: crypto.randomUUID(), baseVersion: 0 }],
    ),
  ).rejects.toThrow("未送信ページ情報");
  await expect(
    createBackup(
      initial.bundle,
      initial.keys,
      [item, synced, unsynced],
      [asset],
      [],
      [...pendingPages, pendingPages[0]],
    ),
  ).rejects.toThrow("未送信ページ情報");
  await expect(
    createBackup(
      initial.bundle,
      initial.keys,
      [item],
      [asset],
      [],
      [
        {
          id: item.revisionId,
          baseVersion: 3,
          confirmed: { item: { ...confirmed, id: crypto.randomUUID() }, version: 3 },
        },
      ],
    ),
  ).rejects.toThrow("確定ページ情報");
  for (const changed of [
    { ...item, updatedAt: item.updatedAt + 1 },
    { ...item, content: confirmed.content },
    { ...item, wrappedKey: confirmed.wrappedKey },
    { ...item, navigation: { ...item.wrappedKey, purged: true as const } },
  ]) {
    await expect(
      createBackup(
        initial.bundle,
        initial.keys,
        [item],
        [asset],
        [],
        [{ id: item.revisionId, baseVersion: 3, confirmed: { item: changed, version: 3 } }],
      ),
    ).rejects.toThrow("確定ページ情報");
  }
  await expect(
    createBackup(
      initial.bundle,
      initial.keys,
      [item],
      [asset],
      [],
      [{ id: item.revisionId, baseVersion: 2, initialBaseVersion: 3 }],
    ),
  ).rejects.toThrow("未送信ページ情報");
  for (const invalidConfirmedVersions of [
    [{ id: crypto.randomUUID(), version: 1 }],
    [{ id: item.revisionId, version: 1 }],
    [
      { id: synced.revisionId, version: 2 },
      { id: synced.revisionId, version: 2 },
    ],
  ]) {
    await expect(
      createBackup(
        initial.bundle,
        initial.keys,
        [item, synced],
        [asset],
        [],
        [{ id: item.revisionId, baseVersion: 0 }],
        invalidConfirmedVersions,
      ),
    ).rejects.toThrow("確定ページ情報");
  }
});
it("authenticates pending draft key provenance and rejects impossible generations", async () => {
  const vault = initial.bundle.vaults[0];
  const key = requireValue(initial.keys.get(vault.id));
  const item = await encryptItem(key, vault.id, 1, crypto.randomUUID(), "draft");
  const entry = { id: item.revisionId, baseVersion: 0, draftKeyVersion: 1 };
  const backup = await createBackup(initial.bundle, initial.keys, [item], [], [], [entry]);
  const verified = await verifyBackup(backup, initial.recoveryKey);
  expect(verified.backup.pendingPages).toStrictEqual([entry]);
  await expect(
    verifyBackup(
      { ...backup, pendingPages: [{ id: entry.id, baseVersion: entry.baseVersion }] },
      initial.recoveryKey,
    ),
  ).rejects.toThrow("改ざん");
  await expect(
    createBackup(initial.bundle, initial.keys, [item], [], [], [{ ...entry, draftKeyVersion: 2 }]),
  ).rejects.toThrow("未送信ページ情報");
});
it("preserves existing two-vault encrypted backups and recovery migration to passkey-first format", async () => {
  const { backup, keys } = await verifyBackup(legacyBackup, legacyRecoveryKey);
  expect(backup.bundle.vaults).toHaveLength(2);
  expect(backup.items).toHaveLength(2);
  const values = await Promise.all(
    backup.items.map((item) => decryptItem(itemKey(keys, item), item)),
  );
  expect(values).toContainEqual(expect.objectContaining({ title: "旧メモ" }) as unknown);
  const migrated = await enableDeviceKeyAccess(backup.bundle, legacyRecoveryKey, keys);
  migrated.vakBytes.fill(0);
  const reopened = await unlock(migrated.bundle, legacyRecoveryKey);
  for (let i = 0; i < backup.items.length; i++) {
    expect(await decryptItem(itemKey(reopened, backup.items[i]), backup.items[i])).toStrictEqual(
      values[i],
    );
  }
});

function flipFirstChar(data: string) {
  return `${data[0] === "A" ? "B" : "A"}${data.slice(1)}`;
}
