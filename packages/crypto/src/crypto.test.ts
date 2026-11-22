import { registerFixtureHooks, initial, password } from "./crypto.fixture";
import { requireValue } from "../../../tests/fixtures/required";
import { expect, it, vi } from "vite-plus/test";
import legacyBackup from "../../../tests/fixtures/legacy-backup.json";
import {
  setup,
  unlock,
  encryptItem,
  decryptItem,
  itemKey,
  changePassword,
  rotateVault,
  derive,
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
        const created = await setup(password);
        const keys = await unlock(created.bundle, created.recoveryKey, true);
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
        await expect(setup(password)).rejects.toBe(failure);
      } else if (operation === "unlock") {
        await expect(unlock(initial.bundle, initial.recoveryKey, true)).rejects.toBe(failure);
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
          rotateVault(initial.bundle, vault.id, password, encode(new Uint8Array(32))),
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
it.each(["unlock", "changePassword", "rotateVault"] as const)(
  "rejects an unsupported bundle version before cryptographic work in %s",
  async (operation) => {
    const bundle = { ...initial.bundle, v: 2 };
    const spy = vi.spyOn(crypto.subtle, "importKey");
    try {
      const result =
        operation === "unlock"
          ? unlock(bundle, initial.recoveryKey, true)
          : operation === "changePassword"
            ? changePassword(bundle, initial.recoveryKey, password, true)
            : rotateVault(bundle, bundle.vaults[0].id, password, initial.recoveryKey);
      await expect(result).rejects.toThrow();
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  },
);
it.each(["unlock", "changePassword"] as const)(
  "preserves fixed v1 ciphertext when %s reads a bundle without key history",
  async (operation) => {
    const bundle = structuredClone(legacyBackup.bundle);
    for (const vault of bundle.vaults) Reflect.deleteProperty(vault, "previous");
    const before = structuredClone(bundle);
    const legacyPassword = "legacy test master password";
    const next =
      operation === "unlock" ? bundle : await changePassword(bundle, legacyPassword, password);
    const keys = await unlock(next, operation === "changePassword" ? password : legacyPassword);
    expect(bundle).toEqual(before);
    const values = await Promise.all(
      legacyBackup.items.map((item) => decryptItem(itemKey(keys, item), item)),
    );
    expect(values).toContainEqual(expect.objectContaining({ title: "旧メモ" }) as unknown);
  },
);
it("rotates a v1 bundle without key history and preserves an offline device's old-key writes", async () => {
  const bundle = structuredClone(initial.bundle);
  const vault = bundle.vaults[0];
  Reflect.deleteProperty(vault, "previous");
  const before = structuredClone(bundle);
  const next = await rotateVault(bundle, vault.id, password, initial.recoveryKey);
  const offline = await encryptItem(
    requireValue(initial.keys.get(vault.id)),
    vault.id,
    1,
    crypto.randomUUID(),
    "offline",
  );
  for (const keys of [await unlock(next, password), await unlock(next, initial.recoveryKey, true)])
    expect(await decryptItem(itemKey(keys, offline), offline)).toBe("offline");
  expect(next.vaults[0].keyVersion).toBe(2);
  expect(bundle).toEqual(before);
});
it("preserves the retired vault and its fixed ciphertext when rotating legacy notes", async () => {
  const legacyPassword = "legacy test master password";
  const bundle = structuredClone(legacyBackup.bundle);
  const notes = requireValue(bundle.vaults.find((v) => v.kind === "notes"));
  const retired = requireValue(bundle.vaults.find((v) => v.kind === "passwords"));
  const aad = (purpose: string) =>
    JSON.stringify(["veylo", 1, "vmk", bundle.id, notes.id, notes.keyVersion, purpose]);
  const raw = await open(await derive(legacyPassword, bundle.kdf), notes.master, aad("master")); // Give the fixed fixture a known recovery credential without replacing its ciphertext.
  const recovery = new Uint8Array(32);
  try {
    const key = await crypto.subtle.importKey("raw", recovery, "AES-GCM", false, ["encrypt"]);
    notes.recovery = await seal(key, raw, aad("recovery"));
  } finally {
    raw.fill(0);
  }
  const next = await rotateVault(bundle, notes.id, legacyPassword, encode(recovery));
  expect(next.vaults.find((v) => v.id === retired.id)).toEqual(retired);
  expect(next.vaults.find((v) => v.id === notes.id)?.keyVersion).toBe(notes.keyVersion + 1);
  const keys = await unlock(next, legacyPassword);
  try {
    for (const item of legacyBackup.items)
      await expect(decryptItem(itemKey(keys, item), item)).resolves.toBeDefined();
  } finally {
    keys.clear();
  }
});
it.each([
  { algorithm: "argon2i" },
  { memory: 65535 },
  { memory: 65537 },
  { iterations: 2 },
  { parallelism: 2 },
  { salt: encode(new Uint8Array(15)) },
  { salt: encode(new Uint8Array(17)) },
])("rejects altered KDF parameters before deriving a key: %j", async (change) => {
  await expect(derive(password, { ...initial.bundle.kdf, ...change })).rejects.toThrow("KDF");
});
it("enforces the 12-character password boundary for setup and rewrapping", async () => {
  for (const invalid of ["", "a".repeat(11)]) {
    await expect(setup(invalid)).rejects.toThrow("12文字");
    await expect(changePassword(initial.bundle, password, invalid)).rejects.toThrow("12文字");
  }
  const boundaryPassword = "n7!Qm2$Vx9@L";
  const boundary = await setup(boundaryPassword);
  const item = await encryptItem(
    requireValue(boundary.keys.get(boundary.bundle.vaults[0].id)),
    boundary.bundle.vaults[0].id,
    1,
    crypto.randomUUID(),
    null,
  );
  expect(
    await decryptItem(itemKey(await unlock(boundary.bundle, boundaryPassword), item), item),
  ).toBeNull();
});
it.each(["aaaaaaaaaaaa", "password123456", "qwertyuiopasdfgh", "😀".repeat(6)])(
  "rejects guessable new master passwords during setup, change, and recovery: %s",
  async (weak) => {
    await expect(setup(weak)).rejects.toThrow("推測されやすい");
    await expect(changePassword(initial.bundle, password, weak)).rejects.toThrow("推測されやすい");
    await expect(changePassword(initial.bundle, initial.recoveryKey, weak, true)).rejects.toThrow(
      "推測されやすい",
    );
    await expect(unlock(initial.bundle, password)).resolves.toBeInstanceOf(Map);
  },
);
it("derives different keys from fresh salts for the same password", async () => {
  const other = await setup(password);
  expect(decode(other.bundle.kdf.salt)).toHaveLength(16);
  expect(other.bundle.kdf.salt).not.toBe(initial.bundle.kdf.salt);
  const key = await derive(password, initial.bundle.kdf);
  const otherKey = await derive(password, other.bundle.kdf);
  const envelope = await seal(key, new Uint8Array([1, 2, 3]), "salt isolation");
  await expect(open(otherKey, envelope, "salt isolation")).rejects.toThrow();
  const changed = await changePassword(initial.bundle, password, password);
  expect(changed.kdf.salt).not.toBe(initial.bundle.kdf.salt);
  await expect(unlock(changed, password)).resolves.toBeInstanceOf(Map);
});
