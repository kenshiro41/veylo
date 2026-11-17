import { beforeAll, describe, expect, it, vi } from "vitest";
import legacyBackup from "../../../tests/fixtures/legacy-backup.json";
import {
  setup,
  unlock,
  encryptItem,
  decryptItem,
  itemKey,
  changePassword,
  rotateVault,
  createBackup,
  verifyBackup,
  encryptAttachment,
  decryptAttachment,
  derive,
  encode,
  decode,
  seal,
  open,
} from "./index";

describe("vault encryption", () => {
  let initial: Awaited<ReturnType<typeof setup>>;
  const password = "my very private master password";
  beforeAll(async () => {
    initial = await setup(password);
  });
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
        const result = await decrypt(...args);
        // Only key unwrapping runs here; these are the caller's original buffers.
        buffers.push(new Uint8Array(result));
        return result;
      });
      try {
        const vault = initial.bundle.vaults[0];
        if (operation === "success") {
          const created = await setup(password);
          const keys = await unlock(created.bundle, created.recoveryKey, true);
          const key = keys.get(created.bundle.vaults[0].id)!;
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
            encryptItem(initial.keys.get(vault.id)!, vault.id, 1, crypto.randomUUID(), "secret"),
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

  it.each(["Zg==", "Zg\n", "+/8", "Zh", "Zm9", "A"])(
    "rejects noncanonical base64url: %j",
    (value) => expect(() => decode(value)).toThrow(),
  );

  it("rejects alternate encodings of authenticated envelopes", async () => {
    const key = initial.keys.get(initial.bundle.vaults[0].id)!;
    const envelope = await seal(key, new Uint8Array(), "canonical encoding");
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const alias =
      envelope.data.slice(0, -1) + alphabet[alphabet.indexOf(envelope.data.at(-1)!) + 1];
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
      const bundle = { ...initial.bundle, v: 2 as 1 };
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
      const bundle = structuredClone(legacyBackup.bundle) as typeof initial.bundle;
      for (const vault of bundle.vaults) Reflect.deleteProperty(vault, "previous");
      const before = structuredClone(bundle);
      const legacyPassword = "legacy test master password";
      const next =
        operation === "unlock" ? bundle : await changePassword(bundle, legacyPassword, password);
      const keys = await unlock(next, operation === "changePassword" ? password : legacyPassword);
      expect(bundle).toEqual(before);
      const values = await Promise.all(
        legacyBackup.items.map((item) =>
          decryptItem(itemKey(keys, item), item as Parameters<typeof decryptItem>[1]),
        ),
      );
      expect(values).toContainEqual(expect.objectContaining({ title: "旧メモ" }));
    },
  );

  it("rotates a v1 bundle without key history and preserves an offline device's old-key writes", async () => {
    const bundle = structuredClone(initial.bundle);
    const vault = bundle.vaults[0];
    Reflect.deleteProperty(vault, "previous");
    const before = structuredClone(bundle);
    const next = await rotateVault(bundle, vault.id, password, initial.recoveryKey);
    const offline = await encryptItem(
      initial.keys.get(vault.id)!,
      vault.id,
      1,
      crypto.randomUUID(),
      "offline",
    );
    for (const keys of [
      await unlock(next, password),
      await unlock(next, initial.recoveryKey, true),
    ])
      expect(await decryptItem(itemKey(keys, offline), offline)).toBe("offline");
    expect(next.vaults[0].keyVersion).toBe(2);
    expect(bundle).toEqual(before);
  });

  it("preserves the retired vault and its fixed ciphertext when rotating legacy notes", async () => {
    const legacyPassword = "legacy test master password";
    const bundle = structuredClone(legacyBackup.bundle) as Parameters<typeof rotateVault>[0];
    const notes = bundle.vaults.find((v) => v.kind === "notes")!;
    const retired = bundle.vaults.find((v) => v.kind === "passwords")!;
    const aad = (purpose: string) =>
      JSON.stringify(["veylo", 1, "vmk", bundle.id, notes.id, notes.keyVersion, purpose]);
    const raw = await open(await derive(legacyPassword, bundle.kdf), notes.master, aad("master"));
    // Give the fixed fixture a known recovery credential without replacing its ciphertext.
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
        await expect(
          decryptItem(itemKey(keys, item), item as Parameters<typeof decryptItem>[1]),
        ).resolves.toBeDefined();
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
    await expect(
      derive(password, { ...initial.bundle.kdf, ...change } as Parameters<typeof derive>[1]),
    ).rejects.toThrow("KDF");
  });

  it("enforces the 12-character password boundary for setup and rewrapping", async () => {
    for (const invalid of ["", "a".repeat(11)]) {
      await expect(setup(invalid)).rejects.toThrow("12文字");
      await expect(changePassword(initial.bundle, password, invalid)).rejects.toThrow("12文字");
    }
    const boundaryPassword = "n7!Qm2$Vx9@L";
    const boundary = await setup(boundaryPassword);
    const item = await encryptItem(
      boundary.keys.get(boundary.bundle.vaults[0].id)!,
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
      await expect(changePassword(initial.bundle, password, weak)).rejects.toThrow(
        "推測されやすい",
      );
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

  it("still unlocks weak legacy passwords and upgrades them without changing item keys", async () => {
    const vault = initial.bundle.vaults[0];
    const aad = JSON.stringify(["veylo", 1, "vmk", initial.bundle.id, vault.id, 1, "master"]);
    const raw = await open(await derive(password, initial.bundle.kdf), vault.master, aad);
    const legacy = {
      ...initial.bundle,
      vaults: [
        {
          ...vault,
          master: await seal(await derive("aaaaaaaaaaaa", initial.bundle.kdf), raw, aad),
        },
      ],
    };
    raw.fill(0);
    const item = await encryptItem(
      initial.keys.get(vault.id)!,
      vault.id,
      1,
      crypto.randomUUID(),
      "legacy",
    );
    const backup = await createBackup(legacy, initial.keys, [item], []);
    await expect(verifyBackup(backup, "aaaaaaaaaaaa")).resolves.toHaveProperty("keys");
    const changed = await changePassword(legacy, "aaaaaaaaaaaa", password);
    expect(await decryptItem(itemKey(await unlock(changed, password), item), item)).toBe("legacy");
    await expect(unlock(changed, "aaaaaaaaaaaa")).rejects.toThrow();
  });

  it("rejects unsupported envelope versions, invalid IVs, and mismatched AAD", async () => {
    const key = initial.keys.get(initial.bundle.vaults[0].id)!;
    const envelope = await seal(key, new Uint8Array(), "purpose A");
    expect(await open(key, envelope, "purpose A")).toEqual(new Uint8Array());
    await expect(open(key, { ...envelope, v: 2 as 1 }, "purpose A")).rejects.toThrow("暗号形式");
    await expect(
      open(key, { ...envelope, iv: encode(new Uint8Array(11)) }, "purpose A"),
    ).rejects.toThrow("暗号形式");
    await expect(open(key, envelope, "purpose B")).rejects.toThrow();
  });

  it("selects a versioned key before the legacy key and refuses unknown key versions", async () => {
    const v = initial.bundle.vaults[0];
    const legacy = initial.keys.get(v.id)!;
    const versioned = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ]);
    const keys = new Map([
      [v.id, legacy],
      [`${v.id}:1`, versioned],
    ]);
    expect(itemKey(keys, { vaultId: v.id, keyVersion: 1 })).toBe(versioned);
    expect(itemKey(initial.keys, { vaultId: v.id, keyVersion: 1 })).toBe(legacy);
    expect(() => itemKey(keys, { vaultId: v.id, keyVersion: 2 })).toThrow("鍵の更新");
    expect(() => itemKey(keys, { vaultId: crypto.randomUUID(), keyVersion: 1 })).toThrow(
      "鍵の更新",
    );
  });

  it("authenticates vault/revision identity, wrapped item keys, and attachment identity", async () => {
    const v = initial.bundle.vaults[0];
    const key = initial.keys.get(v.id)!;
    const item = await encryptItem(
      key,
      v.id,
      1,
      crypto.randomUUID(),
      { empty: "", list: [], value: null },
      true,
    );
    expect(await decryptItem(key, item)).toEqual({ empty: "", list: [], value: null });
    const other = await encryptItem(key, v.id, 1, crypto.randomUUID(), "other");
    for (const changed of [
      { ...item, vaultId: crypto.randomUUID() },
      { ...item, revisionId: crypto.randomUUID() },
      { ...item, wrappedKey: other.wrappedKey },
      { ...item, content: other.content },
    ])
      await expect(decryptItem(key, changed)).rejects.toThrow();
    const asset = await encryptAttachment(key, v.id, 1, new Uint8Array([0, 255]));
    for (const changed of [
      { ...asset, id: crypto.randomUUID() },
      { ...asset, keyVersion: 2 },
      { ...asset, vaultId: crypto.randomUUID() },
      { ...asset, content: { ...asset.content, data: "AAAA" } },
    ])
      await expect(decryptAttachment(initial.keys, changed)).rejects.toThrow();
  });

  it("round-trips empty and exactly 5MiB attachments and rejects one byte above the limit", async () => {
    const v = initial.bundle.vaults[0];
    const key = initial.keys.get(v.id)!;
    for (const bytes of [new Uint8Array(), new Uint8Array(5 * 1024 * 1024).fill(254)]) {
      const asset = await encryptAttachment(key, v.id, 1, bytes);
      expect(await decryptAttachment(initial.keys, asset)).toEqual(bytes);
    }
    await expect(
      encryptAttachment(key, v.id, 1, new Uint8Array(5 * 1024 * 1024 + 1)),
    ).rejects.toThrow("5MB");
  });

  it("rejects rotations for missing vaults or either incorrect credential", async () => {
    const v = initial.bundle.vaults[0];
    await expect(
      rotateVault(initial.bundle, crypto.randomUUID(), password, initial.recoveryKey),
    ).rejects.toThrow("見つかりません");
    await expect(
      rotateVault(initial.bundle, v.id, "wrong master password", initial.recoveryKey),
    ).rejects.toThrow();
    await expect(
      rotateVault(initial.bundle, v.id, password, encode(new Uint8Array(32))),
    ).rejects.toThrow();
  });

  it("rejects a forged digest of the wrong length and corrupted authenticated backup contents", async () => {
    const v = initial.bundle.vaults[0];
    const key = initial.keys.get(v.id)!;
    const backup = await createBackup(initial.bundle, initial.keys, [], []);
    const manifest = await seal(key, new Uint8Array(31), `veylo:backup:1:${initial.bundle.id}`);
    await expect(verifyBackup({ ...backup, manifest }, initial.recoveryKey, true)).rejects.toThrow(
      "改ざん",
    );
    const invalidItem = await encryptItem(key, v.id, 1, crypto.randomUUID(), "damaged");
    invalidItem.content.data = "AAAA";
    const invalidAsset = await encryptAttachment(key, v.id, 1, new Uint8Array([1]));
    invalidAsset.content.data = "AAAA";
    for (const [items, attachments] of [
      [[invalidItem], []],
      [[], [invalidAsset]],
    ] as const) {
      const authenticated = await createBackup(
        initial.bundle,
        initial.keys,
        [...items],
        [...attachments],
      );
      await expect(verifyBackup(authenticated, initial.recoveryKey, true)).rejects.toThrow();
    }
  });
  it("creates only a notes vault with independent item keys and random IVs", async () => {
    expect(initial.bundle.vaults.map((v) => v.kind)).toEqual(["notes"]);
    const v = initial.bundle.vaults[0];
    const key = initial.keys.get(v.id)!;
    const id = crypto.randomUUID();
    const a = await encryptItem(key, v.id, 1, id, { title: "secret" });
    const b = await encryptItem(key, v.id, 1, id, { title: "secret" });
    expect(await decryptItem(key, a)).toEqual({ title: "secret" });
    expect(a.content).not.toEqual(b.content);
    const foreignKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ]);
    await expect(decryptItem(foreignKey, a)).rejects.toThrow();
  });
  it("authenticates ciphertext, AAD and tombstones", async () => {
    const v = initial.bundle.vaults[0];
    const key = initial.keys.get(v.id)!;
    const a = await encryptItem(key, v.id, 1, crypto.randomUUID(), "secret");
    for (const changed of [
      { ...a, deleted: true },
      { ...a, id: crypto.randomUUID() },
      { ...a, keyVersion: 2 },
      { ...a, cryptoVersion: 2 as 1 },
      { ...a, updatedAt: a.updatedAt + 1 },
      {
        ...a,
        content: {
          ...a.content,
          data: `${a.content.data[0] === "A" ? "B" : "A"}${a.content.data.slice(1)}`,
        },
      },
    ])
      await expect(decryptItem(key, changed)).rejects.toThrow();
  });
  it("rejects a wrong password and KDF downgrade", async () => {
    await expect(unlock(initial.bundle, "wrong password")).rejects.toThrow();
    await expect(
      unlock(
        { ...initial.bundle, kdf: { ...initial.bundle.kdf, memory: 1024 as 65536 } },
        password,
      ),
    ).rejects.toThrow();
  });
  it("rewraps keys on master change and recovers with an independent key", async () => {
    const changed = await changePassword(initial.bundle, password, "a new and strong password");
    await expect(unlock(changed, password)).rejects.toThrow();
    expect((await unlock(changed, "a new and strong password")).has(changed.vaults[0].id)).toBe(
      true,
    );
    expect((await unlock(changed, initial.recoveryKey, true)).has(changed.vaults[0].id)).toBe(true);
    const recovered = await changePassword(changed, initial.recoveryKey, password, true);
    await expect(unlock(recovered, password)).resolves.toBeInstanceOf(Map);
  });
  it("rotates VMKs while keeping encrypted history decryptable", async () => {
    const v = initial.bundle.vaults[0];
    const item = await encryptItem(
      initial.keys.get(v.id)!,
      v.id,
      1,
      crypto.randomUUID(),
      "history",
    );
    const next = await rotateVault(initial.bundle, v.id, password, initial.recoveryKey);
    const keys = await unlock(next, password);
    expect(next.vaults[0].keyVersion).toBe(2);
    expect(await decryptItem(itemKey(keys, item), item)).toBe("history");
    const rewrapped = await changePassword(next, password, "rotated master password");
    const reopened = await unlock(rewrapped, "rotated master password");
    expect(await decryptItem(itemKey(reopened, item), item)).toBe("history");
  });
  it("authenticates a complete backup including encrypted attachments", async () => {
    const v = initial.bundle.vaults[0];
    const key = initial.keys.get(v.id)!;
    const item = await encryptItem(key, v.id, 1, crypto.randomUUID(), "backup");
    const asset = await encryptAttachment(key, v.id, 1, new Uint8Array([1, 2, 3]));
    expect(await decryptAttachment(initial.keys, asset)).toEqual(new Uint8Array([1, 2, 3]));
    const backup = await createBackup(initial.bundle, initial.keys, [item], [asset]);
    await expect(
      verifyBackup(JSON.parse(JSON.stringify(backup)), password),
    ).resolves.toHaveProperty("keys");
    await expect(verifyBackup({ ...backup, items: [] }, password)).rejects.toThrow();
    await expect(verifyBackup(backup, initial.recoveryKey, true)).resolves.toHaveProperty("keys");
  });
  it("preserves existing two-vault encrypted backups and key rewrapping", async () => {
    const { backup, keys } = await verifyBackup(legacyBackup, "legacy test master password");
    expect(backup.bundle.vaults).toHaveLength(2);
    expect(backup.items).toHaveLength(2);
    const values = await Promise.all(
      backup.items.map((item) => decryptItem(itemKey(keys, item), item)),
    );
    expect(values).toContainEqual(expect.objectContaining({ title: "旧メモ" }));
    const changed = await changePassword(
      backup.bundle,
      "legacy test master password",
      "new legacy master password",
    );
    const reopened = await unlock(changed, "new legacy master password");
    for (let i = 0; i < backup.items.length; i++)
      expect(await decryptItem(itemKey(reopened, backup.items[i]), backup.items[i])).toEqual(
        values[i],
      );
  });
});
