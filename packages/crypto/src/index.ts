import {
  requireValue,
  keyBundleSchema,
  encryptedItemSchema,
  backupSchema,
  type KeyBundle,
  type Envelope,
  type Backup,
  type EncryptedItem,
  type Attachment,
  type Workspace,
} from "@veylo/shared";
import {
  encoder,
  encode,
  decode,
  random,
  aes,
  seal,
  open,
  derive,
  itemKey,
  type Unlocked,
} from "./primitives";
import { unlockWorkspaces } from "./workspaces";
export { encode, decode, seal, open, derive, itemKey, type Unlocked } from "./primitives";
export * from "./workspaces";
const wrapAAD = (bundleId: string, vaultId: string, version: number, purpose: string) =>
  JSON.stringify(["veylo", 1, "vmk", bundleId, vaultId, version, purpose]);
async function recoveryWrappingKey(secret: string) {
  const normalized = secret.trim();
  if (!/^[A-Za-z0-9_-]{43}$/.test(normalized)) throw new Error("復旧キーの形式を確認してください");
  const raw = decode(normalized);
  try {
    return await aes(raw);
  } finally {
    raw.fill(0);
  }
}

async function unwrapVaultKey(
  key: CryptoKey,
  { bundleId, vaultId }: { bundleId: string; vaultId: string },
  wrapped: KeyBundle["vaults"][number]["previous"][number],
  purpose: "master" | "recovery",
) {
  const raw = await open(
    key,
    wrapped[purpose],
    wrapAAD(bundleId, vaultId, wrapped.keyVersion, purpose),
  );
  if (raw.length === 32) return raw;
  raw.fill(0);
  throw new Error("保管庫の鍵の長さが不正です");
}
async function validateNewPassword(password: string) {
  if (password.length < 12) throw new Error("マスターパスワードは12文字以上にしてください");
  const [{ ZxcvbnFactory }, common, en] = await Promise.all([
    import("@zxcvbn-ts/core"),
    import("@zxcvbn-ts/language-common"),
    import("@zxcvbn-ts/language-en"),
  ]);
  const strength = new ZxcvbnFactory({
    graphs: common.adjacencyGraphs,
    dictionary: { ...common.dictionary, ...en.dictionary },
  }).check(password, ["veylo"]);
  if (strength.score < 3)
    throw new Error(
      "推測されやすいパスワードです。複数の無関係な単語を組み合わせるか、パスワード生成機能を使ってください。",
    );
}
export function generateRecoveryKey() {
  const recoveryRaw = random();
  const recoveryKey = encode(recoveryRaw);
  recoveryRaw.fill(0);
  return recoveryKey;
}
export async function setup(password: string, recoveryKey = generateRecoveryKey()) {
  await validateNewPassword(password);
  const id = crypto.randomUUID();
  const kdf: KeyBundle["kdf"] = {
    algorithm: "argon2id",
    salt: encode(random(16)),
    memory: 65536,
    iterations: 3,
    parallelism: 1,
  };
  const kek = await derive(password, kdf);
  const rk = await recoveryWrappingKey(recoveryKey);
  const vid = crypto.randomUUID();
  const raw = random();
  try {
    const vault = {
      id: vid,
      kind: "notes" as const,
      keyVersion: 1,
      previous: [],
      master: await seal(kek, raw, wrapAAD(id, vid, 1, "master")),
      recovery: await seal(rk, raw, wrapAAD(id, vid, 1, "recovery")),
    };
    const keys: Unlocked = new Map([[vid, await aes(raw)]]);
    return { bundle: { v: 1, id, kdf, vaults: [vault] } satisfies KeyBundle, keys, recoveryKey };
  } finally {
    raw.fill(0);
  }
}
async function unlockVaultKeys(
  keys: Unlocked,
  { bundleId, key, recovery }: { bundleId: string; key: CryptoKey; recovery: boolean },
  vault: KeyBundle["vaults"][number],
) {
  for (const wrapped of [...vault.previous, vault]) {
    const raw = await unwrapVaultKey(
      key,
      { bundleId, vaultId: vault.id },
      wrapped,
      recovery ? "recovery" : "master",
    );
    try {
      const vmk = await aes(raw);
      keys.set(`${vault.id}:${wrapped.keyVersion}`, vmk);
      if (wrapped.keyVersion === vault.keyVersion) keys.set(vault.id, vmk);
    } finally {
      raw.fill(0);
    }
  }
}
export async function unlock(
  input: unknown,
  password: string,
  recovery = false,
): Promise<Unlocked> {
  const bundle = keyBundleSchema.parse(input);
  if (!recovery && !bundle.kdf) throw new Error("パスキーまたは復旧キーで開いてください");
  const key = recovery ? await recoveryWrappingKey(password) : await derive(password, bundle.kdf);
  return unlockWithKey(bundle, key, recovery);
}
async function unlockWithKey(bundle: KeyBundle, key: CryptoKey, recovery = false) {
  const keys: Unlocked = new Map();
  try {
    for (const vault of bundle.vaults)
      await unlockVaultKeys(keys, { bundleId: bundle.id, key, recovery }, vault);
    return keys;
  } catch (error) {
    keys.clear();
    throw error;
  }
}

const accessAAD = (bundleId: string, credentialId: string | null) =>
  JSON.stringify(["veylo", 1, "vault-access", bundleId, credentialId]);

export async function derivePasskeyKey(prf: Uint8Array<ArrayBuffer>, credentialId: string) {
  if (prf.length !== 32) throw new Error("パスキーの解除用の応答が不正です");
  const source = await crypto.subtle.importKey("raw", prf, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: encoder.encode("veylo:webauthn-prf:1"),
      info: encoder.encode(JSON.stringify(["vault-access", credentialId])),
    },
    source,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

type PasskeyKey = { id: string; key: CryptoKey };

async function accessKeyBytes(
  key: CryptoKey,
  envelope: Envelope,
  bundleId: string,
  credentialId: string | null,
) {
  const raw = await open(key, envelope, accessAAD(bundleId, credentialId));
  if (raw.length === 32) return raw;
  raw.fill(0);
  throw new Error("保管庫の解除鍵の長さが不正です");
}

export async function unlockWithPasskey(bundle: KeyBundle, credential: PasskeyKey) {
  const wrap = bundle.passkeyAccess?.credentials.find(({ id }) => id === credential.id);
  if (!wrap)
    throw new Error("このパスキーでは保管庫を開けません。別のパスキーか復旧キーを使ってください");
  let raw: Uint8Array;
  try {
    raw = await accessKeyBytes(credential.key, wrap.key, bundle.id, credential.id);
  } catch {
    throw new Error("パスキーと保管庫の鍵が一致しません。別のパスキーか復旧キーを使ってください");
  }
  try {
    return await unlockWithKey(bundle, await aes(raw));
  } finally {
    raw.fill(0);
  }
}

async function rewrapVaults(bundle: KeyBundle, recovery: CryptoKey, next: CryptoKey) {
  return Promise.all(
    bundle.vaults.map(async (vault) => {
      const rewrap = async (wrapped: (typeof vault.previous)[number]) => {
        const raw = await unwrapVaultKey(
          recovery,
          { bundleId: bundle.id, vaultId: vault.id },
          wrapped,
          "recovery",
        );
        try {
          return {
            ...wrapped,
            master: await seal(
              next,
              raw,
              wrapAAD(bundle.id, vault.id, wrapped.keyVersion, "master"),
            ),
          };
        } finally {
          raw.fill(0);
        }
      };
      return {
        ...vault,
        ...(await rewrap(vault)),
        previous: await Promise.all(vault.previous.map(rewrap)),
      };
    }),
  );
}

export async function enablePasskeyAccess(
  bundle: KeyBundle,
  recoveryKey: string,
  credential: PasskeyKey,
  current: Unlocked,
) {
  const recovery = await recoveryWrappingKey(recoveryKey);
  const access = bundle.passkeyAccess;
  const raw = access ? await accessKeyBytes(recovery, access.recovery, bundle.id, null) : random();
  try {
    const key = await seal(credential.key, raw, accessAAD(bundle.id, credential.id));
    const next = keyBundleSchema.parse({
      ...bundle,
      kdf: null,
      vaults: access ? bundle.vaults : await rewrapVaults(bundle, recovery, await aes(raw)),
      passkeyAccess: {
        v: 1,
        recovery: access?.recovery ?? (await seal(recovery, raw, accessAAD(bundle.id, null))),
        credentials: [
          ...(access?.credentials.filter(({ id }) => id !== credential.id) ?? []),
          { id: credential.id, key },
        ],
      },
    });
    await verifyPasskeyAccess(next, credential, current);
    return next;
  } finally {
    raw.fill(0);
  }
}
async function verifyPasskeyAccess(bundle: KeyBundle, credential: PasskeyKey, current: Unlocked) {
  const keys = await unlockWithPasskey(bundle, credential);
  try {
    for (const vault of bundle.vaults) {
      for (const { keyVersion } of [...vault.previous, vault]) {
        const ref = { vaultId: vault.id, keyVersion };
        const test = await seal(itemKey(current, ref), new Uint8Array(0), "veylo:access-test");
        await open(itemKey(keys, ref), test, "veylo:access-test");
      }
    }
  } finally {
    keys.clear();
  }
}

export async function changePassword(
  input: unknown,
  old: string,
  password: string,
  recovery = false,
) {
  const bundle = keyBundleSchema.parse(input);
  if (!bundle.kdf) throw new Error("パスキーを使用する保管庫のパスワードは変更できません");
  await validateNewPassword(password);
  const oldKey = recovery ? await recoveryWrappingKey(old) : await derive(old, bundle.kdf);
  const kdf = { ...bundle.kdf, salt: encode(random(16)) };
  const next = await derive(password, kdf);
  const vaults = [];
  for (const v of bundle.vaults) {
    const rewrap = async (wrapped: (typeof v.previous)[number]) => {
      const raw = await unwrapVaultKey(
        oldKey,
        { bundleId: bundle.id, vaultId: v.id },
        wrapped,
        recovery ? "recovery" : "master",
      );
      try {
        return {
          ...wrapped,
          master: await seal(next, raw, wrapAAD(bundle.id, v.id, wrapped.keyVersion, "master")),
        };
      } finally {
        raw.fill(0);
      }
    };
    vaults.push({
      ...v,
      ...(await rewrap(v)),
      previous: await Promise.all(v.previous.map(rewrap)),
    });
  }
  return { ...bundle, kdf, vaults };
}
const itemAAD = (
  e: Pick<EncryptedItem, "id" | "vaultId" | "revisionId" | "keyVersion" | "updatedAt" | "deleted">,
  purpose: string,
) =>
  JSON.stringify([
    "veylo",
    1,
    purpose,
    e.vaultId,
    e.id,
    e.revisionId,
    e.keyVersion,
    e.updatedAt,
    e.deleted,
  ]);
type PageMetadataRef = Pick<EncryptedItem, "id" | "vaultId" | "keyVersion" | "deleted">;
const pageMetadataAAD = (e: PageMetadataRef) =>
  JSON.stringify(["veylo", 1, "page-navigation", e.vaultId, e.id, e.keyVersion, e.deleted]);
export function encryptPageMetadata(key: CryptoKey, ref: PageMetadataRef, value: unknown) {
  return seal(key, encoder.encode(JSON.stringify(value)), pageMetadataAAD(ref));
}
export async function decryptPageMetadata(
  key: CryptoKey,
  ref: PageMetadataRef & { navigation: Envelope },
): Promise<unknown> {
  return JSON.parse(
    new TextDecoder().decode(await open(key, ref.navigation, pageMetadataAAD(ref))),
  );
}
export async function encryptItem(
  vmk: CryptoKey,
  ...[vaultId, keyVersion, id, value, deleted = false, navigation]: [
    vaultId: string,
    keyVersion: number,
    id: string,
    value: unknown,
    deleted?: boolean,
    navigation?: Envelope,
  ]
): Promise<EncryptedItem> {
  const meta = {
    id,
    vaultId,
    revisionId: crypto.randomUUID(),
    cryptoVersion: 1 as const,
    keyVersion,
    updatedAt: Date.now(),
    deleted,
  };
  const raw = random();
  try {
    const key = await aes(raw);
    return encryptedItemSchema.parse({
      ...meta,
      ...(navigation ? { navigation } : {}),
      wrappedKey: await seal(vmk, raw, itemAAD(meta, "item-key")),
      content: await seal(key, encoder.encode(JSON.stringify(value)), itemAAD(meta, "content")),
    });
  } finally {
    raw.fill(0);
  }
}
export async function decryptItem(vmk: CryptoKey, input: unknown): Promise<unknown> {
  const e = encryptedItemSchema.parse(input);
  const raw = await open(vmk, e.wrappedKey, itemAAD(e, "item-key"));
  try {
    return JSON.parse(
      new TextDecoder().decode(await open(await aes(raw), e.content, itemAAD(e, "content"))),
    );
  } finally {
    raw.fill(0);
  }
}
export async function rotateVault(
  input: unknown,
  vaultId: string,
  password: string,
  recoveryKey: string,
) {
  const bundle = keyBundleSchema.parse(input);
  const rk = await recoveryWrappingKey(recoveryKey);
  const kek = bundle.passkeyAccess
    ? await recoverAccessKey(bundle, rk, bundle.passkeyAccess.recovery)
    : await derive(password, bundle.kdf);
  const vault = bundle.vaults.find((v) => v.id === vaultId);
  if (!vault) throw new Error("Vault が見つかりません");
  const identity = { bundleId: bundle.id, vaultId };
  const old = await unwrapVaultKey(kek, identity, vault, "master");
  try {
    const recovered = await unwrapVaultKey(rk, identity, vault, "recovery");
    const matches = recovered.every((byte, i) => byte === old[i]);
    recovered.fill(0);
    if (!matches) throw new Error("マスターパスワードと復旧キーの鍵が一致しません");
  } finally {
    old.fill(0);
  }
  const raw = random();
  const keyVersion = vault.keyVersion + 1;
  try {
    const next = {
      ...vault,
      keyVersion,
      master: await seal(kek, raw, wrapAAD(bundle.id, vaultId, keyVersion, "master")),
      recovery: await seal(rk, raw, wrapAAD(bundle.id, vaultId, keyVersion, "recovery")),
      previous: [
        ...vault.previous,
        { keyVersion: vault.keyVersion, master: vault.master, recovery: vault.recovery },
      ],
    };
    return keyBundleSchema.parse({
      ...bundle,
      vaults: bundle.vaults.map((v) => (v.id === vaultId ? next : v)),
    });
  } finally {
    raw.fill(0);
  }
}
async function recoverAccessKey(bundle: KeyBundle, recovery: CryptoKey, envelope: Envelope) {
  const raw = await accessKeyBytes(recovery, envelope, bundle.id, null);
  try {
    return await aes(raw);
  } finally {
    raw.fill(0);
  }
}
const assetAAD = (a: Pick<Attachment, "id" | "vaultId" | "keyVersion">, purpose: string) =>
  JSON.stringify(["veylo", 1, purpose, a.vaultId, a.id, a.keyVersion]);
export async function encryptAttachment(
  vmk: CryptoKey,
  ...[vaultId, keyVersion, bytes, id = crypto.randomUUID()]: [
    vaultId: string,
    keyVersion: number,
    bytes: Uint8Array,
    id?: string,
  ]
): Promise<Attachment> {
  if (bytes.length > 5 * 1024 * 1024) throw new Error("添付は5MBまでです");
  const meta = { id, vaultId, keyVersion };
  const raw = random();
  try {
    return {
      ...meta,
      wrappedKey: await seal(vmk, raw, assetAAD(meta, "file-key")),
      content: await seal(await aes(raw), bytes, assetAAD(meta, "file")),
    };
  } finally {
    raw.fill(0);
  }
}
export async function decryptAttachment(keys: Unlocked, asset: Attachment) {
  const raw = await open(itemKey(keys, asset), asset.wrappedKey, assetAAD(asset, "file-key"));
  try {
    return await open(await aes(raw), asset.content, assetAAD(asset, "file"));
  } finally {
    raw.fill(0);
  }
}
export async function createBackup(
  bundle: KeyBundle,
  keys: Unlocked,
  ...[items, attachments, workspaces]: [
    items: EncryptedItem[],
    attachments: Attachment[],
    workspaces?: Workspace[],
  ]
): Promise<Backup> {
  const body = backupSchema.omit({ manifest: true }).parse({
    format: "veylo-backup",
    version: 1,
    bundle,
    items,
    attachments,
    ...(workspaces?.length ? { workspaces } : {}),
  });
  const vault = requireValue(bundle.vaults.find((v) => v.kind === "notes"));
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify(body))),
  );
  return {
    ...body,
    manifest: await seal(
      itemKey(keys, { vaultId: vault.id, keyVersion: vault.keyVersion }),
      digest,
      `veylo:backup:1:${bundle.id}`,
    ),
  };
}
export async function verifyBackup(input: unknown, password: string, recovery = false) {
  const backup = backupSchema.parse(input);
  const keys = await unlock(backup.bundle, password, recovery);
  await unlockWorkspaces(keys, backup.bundle, backup.workspaces ?? []);
  const { manifest, ...body } = backup;
  const vault = requireValue(backup.bundle.vaults.find((v) => v.kind === "notes"));
  const expected = await open(
    itemKey(keys, { vaultId: vault.id, keyVersion: vault.keyVersion }),
    manifest,
    `veylo:backup:1:${backup.bundle.id}`,
  );
  const actual = new Uint8Array(
    await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify(body))),
  );
  if (expected.length !== actual.length || expected.some((n, i) => n !== actual[i]))
    throw new Error("バックアップの改ざんを検出しました");
  for (const item of backup.items) await decryptItem(itemKey(keys, item), item);
  for (const asset of backup.attachments) (await decryptAttachment(keys, asset)).fill(0);
  return { backup, keys };
}
