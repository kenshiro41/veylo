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
  compressBytes,
  decodeItemPayload,
  decompressBytes,
  encodeItemPayload,
  MAX_ITEM_PLAINTEXT_BYTES,
} from "./payload";
import {
  encoder,
  encode,
  random,
  aes,
  seal,
  open,
  derive,
  itemKey,
  type Unlocked,
} from "./primitives";
import {
  accessAAD,
  accessKeyBytes,
  type PasskeyKey,
  recoveryWrappingKey,
  rewrapVaults,
  unlockWithKey,
  unwrapVaultKey,
  verifyKeysMatch,
  wrapAAD,
} from "./vault-helpers";
import { unlockWorkspaces } from "./workspaces";
export { encode, decode, seal, open, derive, itemKey, type Unlocked } from "./primitives";
export { compressBytes, decompressBytes, encodeItemPayload, MAX_ITEM_PLAINTEXT_BYTES };
export * from "./workspaces";
export * from "./device-keys";
export * from "./vault-access";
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

export async function unlockWithPasskey(bundle: KeyBundle, credential: PasskeyKey) {
  const access = bundle.passkeyAccess;
  const wrap = access?.credentials.find(({ id }) => id === credential.id);
  if (!access || !wrap)
    throw new Error("このパスキーでは保管庫を開けません。別のパスキーか復旧キーを使ってください");
  let raw: Uint8Array;
  try {
    raw = await accessKeyBytes(credential.key, wrap.key, {
      bundleId: bundle.id,
      credentialId: credential.id,
      keyVersion: access.keyVersion ?? 1,
    });
  } catch {
    throw new Error("パスキーと保管庫の鍵が一致しません。別のパスキーか復旧キーを使ってください");
  }
  try {
    return await unlockWithKey(bundle, await aes(raw));
  } finally {
    raw.fill(0);
  }
}

async function nextPasskeyAccess(
  bundle: KeyBundle,
  recovery: CryptoKey,
  raw: Uint8Array,
  credential: PasskeyKey,
) {
  const access = bundle.passkeyAccess;
  const keyVersion = access?.keyVersion ?? 1;
  const key = await seal(credential.key, raw, accessAAD(bundle.id, credential.id, keyVersion));
  return {
    v: 1 as const,
    ...(access?.keyVersion !== undefined ? { keyVersion: access.keyVersion } : {}),
    recovery:
      access?.recovery ?? (await seal(recovery, raw, accessAAD(bundle.id, null, keyVersion))),
    credentials: [
      ...(access?.credentials.filter(({ id }) => id !== credential.id) ?? []),
      { id: credential.id, key },
    ],
  };
}

export async function enablePasskeyAccess(
  bundle: KeyBundle,
  recoveryKey: string,
  credential: PasskeyKey,
  current: Unlocked,
) {
  const recovery = await recoveryWrappingKey(recoveryKey);
  const access = bundle.passkeyAccess;
  const raw = access
    ? await accessKeyBytes(recovery, access.recovery, {
        bundleId: bundle.id,
        credentialId: null,
        keyVersion: access.keyVersion ?? 1,
      })
    : random();
  try {
    const next = keyBundleSchema.parse({
      ...bundle,
      kdf: null,
      vaults: access ? bundle.vaults : await rewrapVaults(bundle, recovery, await aes(raw)),
      passkeyAccess: await nextPasskeyAccess(bundle, recovery, raw, credential),
    });
    const keys = await unlockWithPasskey(next, credential);
    try {
      await verifyKeysMatch(next, keys, current, itemKey);
    } finally {
      keys.clear();
    }
    return next;
  } finally {
    raw.fill(0);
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
  let payload: Uint8Array | undefined;
  try {
    const key = await aes(raw);
    payload = encodeItemPayload(value);
    return encryptedItemSchema.parse({
      ...meta,
      ...(navigation ? { navigation } : {}),
      wrappedKey: await seal(vmk, raw, itemAAD(meta, "item-key")),
      content: await seal(key, payload, itemAAD(meta, "content")),
    });
  } finally {
    raw.fill(0);
    payload?.fill(0);
  }
}
export async function decryptItem(vmk: CryptoKey, input: unknown): Promise<unknown> {
  const e = encryptedItemSchema.parse(input);
  const raw = await open(vmk, e.wrappedKey, itemAAD(e, "item-key"));
  try {
    const decrypted = await open(await aes(raw), e.content, itemAAD(e, "content"));
    try {
      return decodeItemPayload(decrypted);
    } finally {
      decrypted.fill(0);
    }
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
  const raw = await accessKeyBytes(recovery, envelope, {
    bundleId: bundle.id,
    credentialId: null,
    keyVersion: bundle.passkeyAccess?.keyVersion ?? 1,
  });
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
