import { expect, it } from "vite-plus/test";
import {
  MAX_AWARENESS_UPDATE_BYTES,
  decryptPageAwareness,
  encryptPageAwareness,
  type PageAwarenessContext,
} from "./index";
import { aes, random, type Unlocked } from "./primitives";

async function setup() {
  const vaultId = crypto.randomUUID();
  const pageId = crypto.randomUUID();
  const senderId = crypto.randomUUID();
  const firstKey = await aes(random());
  const keys: Unlocked = new Map();
  keys.set(`${vaultId}:1`, firstKey);
  keys.set(vaultId, firstKey);
  keys.set(`${vaultId}:2`, await aes(random()));
  const context: PageAwarenessContext = { vaultId, pageId, senderId, keyVersion: 1 };
  return { keys, context, firstKey };
}

it("round-trips workspace awareness including rotated keys and binary update bytes", async () => {
  const { keys, context } = await setup();
  const update = new Uint8Array([0, 1, 2, 127, 128, 254, 255]);
  const envelope = await encryptPageAwareness(keys, context, { update });
  const decrypted = await decryptPageAwareness(
    keys,
    { ...context, expectedKeyVersion: 1 },
    envelope,
  );
  expect(decrypted).toStrictEqual({ update, requestState: false });
  expect(decrypted.update).toStrictEqual(update);

  const rotatedEnvelope = await encryptPageAwareness(
    keys,
    { ...context, keyVersion: 2 },
    { update: new Uint8Array(MAX_AWARENESS_UPDATE_BYTES), requestState: true },
  );
  const rotated = await decryptPageAwareness(
    keys,
    { ...context, keyVersion: 2, expectedKeyVersion: 2 },
    rotatedEnvelope,
  );
  expect(rotated.requestState).toBe(true);
  expect(rotated.update).toHaveLength(MAX_AWARENESS_UPDATE_BYTES);
});

it("rejects awareness whose AAD context or key generation was tampered with", async () => {
  const { keys, context, firstKey } = await setup();
  const otherVaultId = crypto.randomUUID();
  keys.set(`${otherVaultId}:1`, firstKey);
  const envelope = await encryptPageAwareness(keys, context, { update: new Uint8Array([1]) });
  const decrypt = (override: Partial<PageAwarenessContext & { expectedKeyVersion: number }>) =>
    decryptPageAwareness(keys, { ...context, expectedKeyVersion: 1, ...override }, envelope);
  await expect(decrypt({ vaultId: otherVaultId })).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
  await expect(decrypt({ pageId: crypto.randomUUID() })).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
  await expect(decrypt({ senderId: crypto.randomUUID() })).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
  await expect(decrypt({ keyVersion: 2, expectedKeyVersion: 2 })).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
  await expect(decrypt({ keyVersion: 1, expectedKeyVersion: 2 })).rejects.toThrow(
    "旧世代のプレゼンス情報は復号できません",
  );
  await expect(decrypt({ keyVersion: 2, expectedKeyVersion: 1 })).rejects.toThrow(
    "旧世代のプレゼンス情報は復号できません",
  );
});

it("rejects empty and oversized awareness updates before encryption", async () => {
  const { keys, context } = await setup();
  await expect(encryptPageAwareness(keys, context, { update: new Uint8Array() })).rejects.toThrow(
    "プレゼンス情報のサイズが不正です",
  );
  await expect(
    encryptPageAwareness(keys, context, {
      update: new Uint8Array(MAX_AWARENESS_UPDATE_BYTES + 1),
    }),
  ).rejects.toThrow("プレゼンス情報のサイズが不正です");
});
