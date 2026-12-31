import { parse } from "valibot";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { keyBundleSchema } from "@veylo/shared";
import legacyBackup from "../../../tests/fixtures/legacy-backup.json";
import { requireValue } from "../../../tests/fixtures/required";
import { registerFixtureHooks, initial, legacyRecoveryKey } from "./crypto.fixture";
import {
  setupVault,
  generateRecoveryKey,
  enableDeviceKeyAccess,
  rotateVaultWithNewAccessKey,
  unlock,
  encryptItem,
  decryptItem,
  itemKey,
  encode,
  seal,
  open,
} from "./index";
registerFixtureHooks();
function spyKeyBuffers(options: { failImportAt?: number; failEncrypt?: boolean; failure?: Error }) {
  const buffers: Uint8Array[] = [];
  const generated: string[] = [];
  const getRandomValues = crypto.getRandomValues.bind(crypto);
  const importKey = crypto.subtle.importKey.bind(crypto.subtle);
  const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
  const decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
  let imports = 0;
  vi.spyOn(crypto, "getRandomValues").mockImplementation((array) => {
    const result = getRandomValues(array);
    if (result instanceof Uint8Array && result.length === 32) {
      buffers.push(result);
      generated.push(encode(result));
    }
    return result;
  });
  vi.spyOn(crypto.subtle, "importKey").mockImplementation(async (...args) => {
    if (args[1] instanceof Uint8Array) buffers.push(args[1]);
    imports++;
    if (imports === options.failImportAt && options.failure) throw options.failure;
    return importKey(...args);
  });
  vi.spyOn(crypto.subtle, "encrypt").mockImplementation(async (...args) => {
    if (args[2] instanceof Uint8Array) buffers.push(args[2]);
    if (options.failEncrypt && options.failure) throw options.failure;
    return encrypt(...args);
  });
  vi.spyOn(crypto.subtle, "decrypt").mockImplementation(async (...args) => {
    const result = await decrypt(...args); // Only key unwrapping runs here; these are the caller's original buffers.
    buffers.push(new Uint8Array(result));
    return result;
  });
  return { buffers, generated };
}

it("clears temporary key buffers after success, including Web Crypto inputs", async () => {
  const { buffers, generated } = spyKeyBuffers({});
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const created = await setupVault(generateRecoveryKey());
  const keys = await unlock(created.bundle, created.recoveryKey);
  const key = requireValue(keys.get(created.bundle.vaults[0].id));
  expect(key.extractable).toBe(false);
  await expect(crypto.subtle.exportKey("raw", key)).rejects.toThrow(
    expect.objectContaining({ name: "InvalidAccessError" }),
  );
  const item = await encryptItem(
    key,
    created.bundle.vaults[0].id,
    1,
    crypto.randomUUID(),
    "secret",
  );
  const serialized = JSON.stringify({ bundle: created.bundle, item });
  expect(generated.every((raw) => !serialized.includes(raw))).toBe(true);
  expect(buffers.length).toBeGreaterThan(0);
  expect(buffers.every((buffer) => buffer.every((byte) => byte === 0))).toBe(true);
});

it.for([
  {
    name: "setup",
    failImportAt: 2,
    failEncrypt: false,
    run: () => setupVault(generateRecoveryKey()),
  },
  {
    name: "unlock",
    failImportAt: 2,
    failEncrypt: false,
    run: () => unlock(initial.bundle, initial.recoveryKey),
  },
  {
    name: "item",
    failImportAt: 1,
    failEncrypt: false,
    run: () => {
      const vault = initial.bundle.vaults[0];
      return encryptItem(
        requireValue(initial.keys.get(vault.id)),
        vault.id,
        1,
        crypto.randomUUID(),
        "secret",
      );
    },
  },
  {
    name: "wrapping",
    failImportAt: 0,
    failEncrypt: true,
    run: () => {
      const vault = initial.bundle.vaults[0];
      return encryptItem(
        requireValue(initial.keys.get(vault.id)),
        vault.id,
        1,
        crypto.randomUUID(),
        "secret",
      );
    },
  },
])(
  "clears temporary key buffers after $name failure, including Web Crypto inputs",
  async ({ failImportAt, failEncrypt, run }) => {
    const failure = new Error("key import failed");
    const { buffers } = spyKeyBuffers({ failImportAt, failEncrypt, failure });
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    await expect(run()).rejects.toBe(failure);
    expect(buffers.length).toBeGreaterThan(0);
    expect(buffers.every((buffer) => buffer.every((byte) => byte === 0))).toBe(true);
  },
);

it("clears temporary key buffers after rotation failure, including Web Crypto inputs", async () => {
  const { buffers } = spyKeyBuffers({});
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const vault = initial.bundle.vaults[0];
  await expect(
    rotateVaultWithNewAccessKey(initial.bundle, vault.id, encode(new Uint8Array(32))),
  ).rejects.toThrow(expect.objectContaining({ name: "OperationError" }));
  expect(buffers.length).toBeGreaterThan(0);
  expect(buffers.every((buffer) => buffer.every((byte) => byte === 0))).toBe(true);
});
it("rejects alternate encodings of authenticated envelopes", async () => {
  const key = requireValue(initial.keys.get(initial.bundle.vaults[0].id));
  const envelope = await seal(key, new Uint8Array(), "canonical encoding");
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const alias =
    envelope.data.slice(0, -1) + alphabet[alphabet.indexOf(requireValue(envelope.data.at(-1))) + 1];
  await expect(open(key, { ...envelope, data: alias }, "canonical encoding")).rejects.toThrow(
    "Base64url 形式が不正です",
  );
  for (const changed of [
    { ...envelope, iv: `${envelope.iv}\n` },
    { ...envelope, data: `${envelope.data}==` },
  ]) {
    await expect(open(key, changed, "canonical encoding")).rejects.toThrow("暗号形式が不正です");
  }
});
it.for([
  ["unlock", (bundle: typeof initial.bundle) => unlock(bundle, initial.recoveryKey)],
  [
    "rotateVault",
    (bundle: typeof initial.bundle) =>
      rotateVaultWithNewAccessKey(bundle, bundle.vaults[0].id, initial.recoveryKey),
  ],
] as const)(
  "rejects an unsupported bundle version before cryptographic work in %s",
  async ([_operation, run]) => {
    const bundle = structuredClone(initial.bundle);
    Reflect.set(bundle, "v", 2);
    const spy = vi.spyOn(crypto.subtle, "importKey");
    onTestFinished(() => spy.mockRestore());
    await expect(run(bundle)).rejects.toThrow(expect.objectContaining({ name: "ValiError" }));
    expect(spy).not.toHaveBeenCalled();
  },
);
it("preserves fixed v1 ciphertext when unlock reads a bundle without key history", async () => {
  const bundle = structuredClone(legacyBackup.bundle);
  for (const vault of bundle.vaults) Reflect.deleteProperty(vault, "previous");
  const before = structuredClone(bundle);
  const keys = await unlock(bundle, legacyRecoveryKey);
  expect(bundle).toStrictEqual(before);
  const values = await Promise.all(
    legacyBackup.items.map((item) => decryptItem(itemKey(keys, item), item)),
  );
  expect(values).toContainEqual(expect.objectContaining({ title: "旧メモ" }) as unknown);
});
it("rotates a v1 bundle without key history and preserves an offline device's old-key writes", async () => {
  const bundle = structuredClone(initial.bundle);
  const vault = bundle.vaults[0];
  Reflect.deleteProperty(vault, "previous");
  const before = structuredClone(bundle);
  const { bundle: next, vakBytes } = await rotateVaultWithNewAccessKey(
    bundle,
    vault.id,
    initial.recoveryKey,
  );
  vakBytes.fill(0);
  const offline = await encryptItem(
    requireValue(initial.keys.get(vault.id)),
    vault.id,
    1,
    crypto.randomUUID(),
    "offline",
  );
  const keys = await unlock(next, initial.recoveryKey);
  expect(await decryptItem(itemKey(keys, offline), offline)).toBe("offline");
  expect(next.vaults[0].keyVersion).toBe(2);
  expect(bundle).toStrictEqual(before);
});
it("preserves the retired vault and its fixed ciphertext when migrating and rotating legacy notes", async () => {
  const bundle = parse(keyBundleSchema, legacyBackup.bundle);
  const legacyKeys = await unlock(bundle, legacyRecoveryKey);
  const notes = requireValue(bundle.vaults.find((v) => v.kind === "notes"));
  const retired = requireValue(bundle.vaults.find((v) => v.kind === "passwords"));
  const migrated = await enableDeviceKeyAccess(bundle, legacyRecoveryKey, legacyKeys);
  migrated.vakBytes.fill(0);
  legacyKeys.clear();
  const { bundle: next, vakBytes } = await rotateVaultWithNewAccessKey(
    migrated.bundle,
    notes.id,
    legacyRecoveryKey,
  );
  vakBytes.fill(0);
  const nextRetired = requireValue(next.vaults.find((v) => v.id === retired.id));
  expect(nextRetired.id).toBe(retired.id);
  expect(nextRetired.recovery).toStrictEqual(retired.recovery);
  expect(next.vaults.find((v) => v.id === notes.id)?.keyVersion).toBe(notes.keyVersion + 1);
  const keys = await unlock(next, legacyRecoveryKey);
  try {
    for (const item of legacyBackup.items) {
      await expect(decryptItem(itemKey(keys, item), item)).resolves.toBeDefined();
    }
  } finally {
    keys.clear();
  }
});
