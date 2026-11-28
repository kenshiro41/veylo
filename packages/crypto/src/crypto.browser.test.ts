import { parse } from "valibot";
import { expect, it, vi } from "vite-plus/test";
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
  decode,
  seal,
  open,
} from "./index";
registerFixtureHooks();
it.each(["success", "setup", "unlock", "item", "wrapping", "rotation"] as const)(
  "clears temporary key buffers after %s, including Web Crypto inputs",
  async (operation) => {
    const buffers: Uint8Array[] = [];
    const generated: string[] = [];
    const getRandomValues = crypto.getRandomValues.bind(crypto);
    const importKey = crypto.subtle.importKey.bind(crypto.subtle);
    const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
    const decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
    let imports = 0;
    const failAt =
      operation === "setup" || operation === "unlock" ? 2 : operation === "item" ? 1 : 0;
    const failure = new Error("key import failed");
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
      if (imports === failAt) throw failure;
      return importKey(...args);
    });
    vi.spyOn(crypto.subtle, "encrypt").mockImplementation(async (...args) => {
      if (args[2] instanceof Uint8Array) buffers.push(args[2]);
      if (operation === "wrapping") throw failure;
      return encrypt(...args);
    });
    vi.spyOn(crypto.subtle, "decrypt").mockImplementation(async (...args) => {
      const result = await decrypt(...args); // Only key unwrapping runs here; these are the caller's original buffers.
      buffers.push(new Uint8Array(result));
      return result;
    });
    try {
      const vault = initial.bundle.vaults[0];
      if (operation === "success") {
        const created = await setupVault(generateRecoveryKey());
        const keys = await unlock(created.bundle, created.recoveryKey);
        const key = requireValue(keys.get(created.bundle.vaults[0].id));
        expect(key.extractable).toBe(false);
        await expect(crypto.subtle.exportKey("raw", key)).rejects.toThrow();
        const item = await encryptItem(
          key,
          created.bundle.vaults[0].id,
          1,
          crypto.randomUUID(),
          "secret",
        );
        const serialized = JSON.stringify({ bundle: created.bundle, item });
        expect(generated.every((raw) => !serialized.includes(raw))).toBe(true);
      } else if (operation === "setup") {
        await expect(setupVault(generateRecoveryKey())).rejects.toBe(failure);
      } else if (operation === "unlock") {
        await expect(unlock(initial.bundle, initial.recoveryKey)).rejects.toBe(failure);
      } else if (operation === "item" || operation === "wrapping") {
        await expect(
          encryptItem(
            requireValue(initial.keys.get(vault.id)),
            vault.id,
            1,
            crypto.randomUUID(),
            "secret",
          ),
        ).rejects.toBe(failure);
      } else {
        await expect(
          rotateVaultWithNewAccessKey(initial.bundle, vault.id, encode(new Uint8Array(32))),
        ).rejects.toThrow();
      }
    } finally {
      vi.restoreAllMocks();
    }
    expect(buffers.length).toBeGreaterThan(0);
    expect(buffers.every((buffer) => buffer.every((byte) => byte === 0))).toBe(true);
  },
);
it("round-trips every byte through unpadded URL-safe base64 including empty input", () => {
  for (const bytes of [
    new Uint8Array(),
    new Uint8Array([255]),
    new Uint8Array([251, 255]),
    Uint8Array.from({ length: 256 }, (_, i) => i),
  ]) {
    expect(encode(bytes)).toMatch(/^[A-Za-z0-9_-]*$/);
    expect(decode(encode(bytes))).toEqual(bytes);
  }
  expect(encode(new Uint8Array([251, 255]))).toBe("-_8");
});
it.each(["Zg==", "Zg\n", "+/8", "Zh", "Zm9", "A"])("rejects noncanonical base64url: %j", (value) =>
  expect(() => decode(value)).toThrow(),
);
it("rejects alternate encodings of authenticated envelopes", async () => {
  const key = requireValue(initial.keys.get(initial.bundle.vaults[0].id));
  const envelope = await seal(key, new Uint8Array(), "canonical encoding");
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const alias =
    envelope.data.slice(0, -1) + alphabet[alphabet.indexOf(requireValue(envelope.data.at(-1))) + 1];
  for (const changed of [
    { ...envelope, iv: `${envelope.iv}\n` },
    { ...envelope, data: `${envelope.data}==` },
    { ...envelope, data: alias },
  ])
    await expect(open(key, changed, "canonical encoding")).rejects.toThrow();
});
it.each(["unlock", "rotateVault"] as const)(
  "rejects an unsupported bundle version before cryptographic work in %s",
  async (operation) => {
    const bundle = { ...initial.bundle, v: 2 };
    const spy = vi.spyOn(crypto.subtle, "importKey");
    try {
      const result =
        operation === "unlock"
          ? unlock(bundle, initial.recoveryKey)
          : rotateVaultWithNewAccessKey(bundle, bundle.vaults[0].id, initial.recoveryKey);
      await expect(result).rejects.toThrow();
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  },
);
it("preserves fixed v1 ciphertext when unlock reads a bundle without key history", async () => {
  const bundle = structuredClone(legacyBackup.bundle);
  for (const vault of bundle.vaults) Reflect.deleteProperty(vault, "previous");
  const before = structuredClone(bundle);
  const keys = await unlock(bundle, legacyRecoveryKey);
  expect(bundle).toEqual(before);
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
  expect(bundle).toEqual(before);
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
  expect(nextRetired.recovery).toEqual(retired.recovery);
  expect(next.vaults.find((v) => v.id === notes.id)?.keyVersion).toBe(notes.keyVersion + 1);
  const keys = await unlock(next, legacyRecoveryKey);
  try {
    for (const item of legacyBackup.items)
      await expect(decryptItem(itemKey(keys, item), item)).resolves.toBeDefined();
  } finally {
    keys.clear();
  }
});
