import { argon2id } from "hash-wasm";
import {
  keyBundleSchema,
  encryptedItemSchema,
  backupSchema,
  type Backup,
  type KeyBundle,
  type Envelope,
  type EncryptedItem,
  type Attachment,
  type Workspace,
  workspaceNameSchema,
} from "@veylo/shared";

const encoder = new TextEncoder();
export const encode = (bytes: Uint8Array) =>
  btoa(Array.from(bytes, (c) => String.fromCharCode(c)).join(""))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
export const decode = (value: string) => {
  const bytes = Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (c) =>
    c.charCodeAt(0),
  );
  if (encode(bytes) !== value) {
    bytes.fill(0);
    throw new Error("Base64url 形式が不正です");
  }
  return bytes;
};
const random = (length = 32) => crypto.getRandomValues(new Uint8Array(length));
async function aes(bytes: Uint8Array | string) {
  const raw = typeof bytes === "string" ? decode(bytes) : new Uint8Array(bytes);
  try {
    return await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
  } finally {
    raw.fill(0);
  }
}
export async function seal(key: CryptoKey, bytes: Uint8Array, aad: string): Promise<Envelope> {
  const iv = random(12);
  const plaintext = new Uint8Array(bytes);
  try {
    return {
      v: 1,
      iv: encode(iv),
      data: encode(
        new Uint8Array(
          await crypto.subtle.encrypt(
            { name: "AES-GCM", iv, additionalData: encoder.encode(aad), tagLength: 128 },
            key,
            plaintext,
          ),
        ),
      ),
    };
  } finally {
    plaintext.fill(0);
  }
}
export async function open(key: CryptoKey, envelope: Envelope, aad: string) {
  if (envelope.v !== 1 || decode(envelope.iv).length !== 12) throw new Error("暗号形式が不正です");
  return new Uint8Array(
    await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: decode(envelope.iv),
        additionalData: encoder.encode(aad),
        tagLength: 128,
      },
      key,
      decode(envelope.data),
    ),
  );
}
export async function derive(password: string, kdf: KeyBundle["kdf"]) {
  if (
    kdf.algorithm !== "argon2id" ||
    kdf.memory !== 65536 ||
    kdf.iterations !== 3 ||
    kdf.parallelism !== 1 ||
    decode(kdf.salt).length !== 16
  )
    throw new Error("KDF パラメータが不正です");
  const raw = await argon2id({
    password,
    salt: decode(kdf.salt),
    memorySize: kdf.memory,
    iterations: kdf.iterations,
    parallelism: kdf.parallelism,
    hashLength: 32,
    outputType: "binary",
  });
  try {
    return await aes(raw);
  } finally {
    raw.fill(0);
  }
}
const wrapAAD = (bundleId: string, vaultId: string, version: number, purpose: string) =>
  JSON.stringify(["veylo", 1, "vmk", bundleId, vaultId, version, purpose]);
export type Unlocked = Map<string, CryptoKey>;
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
export async function setup(password: string) {
  await validateNewPassword(password);
  const id = crypto.randomUUID();
  const recoveryRaw = random();
  const recoveryKey = encode(recoveryRaw);
  recoveryRaw.fill(0);
  const kdf: KeyBundle["kdf"] = {
    algorithm: "argon2id",
    salt: encode(random(16)),
    memory: 65536,
    iterations: 3,
    parallelism: 1,
  };
  const kek = await derive(password, kdf);
  const rk = await aes(recoveryKey);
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
  bundleId: string,
  key: CryptoKey,
  vault: KeyBundle["vaults"][number],
  recovery: boolean,
) {
  for (const wrapped of [...vault.previous, vault]) {
    const raw = await open(
      key,
      recovery ? wrapped.recovery : wrapped.master,
      wrapAAD(bundleId, vault.id, wrapped.keyVersion, recovery ? "recovery" : "master"),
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
  bundle: KeyBundle,
  password: string,
  recovery = false,
): Promise<Unlocked> {
  bundle = keyBundleSchema.parse(bundle);
  const key = recovery ? await aes(password) : await derive(password, bundle.kdf);
  const keys: Unlocked = new Map();
  for (const vault of bundle.vaults) {
    await unlockVaultKeys(keys, bundle.id, key, vault, recovery);
  }
  return keys;
}
export async function changePassword(
  bundle: KeyBundle,
  old: string,
  password: string,
  recovery = false,
): Promise<KeyBundle> {
  bundle = keyBundleSchema.parse(bundle);
  await validateNewPassword(password);
  const oldKey = recovery ? await aes(old) : await derive(old, bundle.kdf);
  const kdf = { ...bundle.kdf, salt: encode(random(16)) };
  const next = await derive(password, kdf);
  const vaults = [];
  for (const v of bundle.vaults) {
    const rewrap = async (wrapped: (typeof v.previous)[number]) => {
      const raw = await open(
        oldKey,
        recovery ? wrapped.recovery : wrapped.master,
        wrapAAD(bundle.id, v.id, wrapped.keyVersion, recovery ? "recovery" : "master"),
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
export async function encryptItem(
  vmk: CryptoKey,
  vaultId: string,
  keyVersion: number,
  id: string,
  value: unknown,
  deleted = false,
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
      wrappedKey: await seal(vmk, raw, itemAAD(meta, "item-key")),
      content: await seal(key, encoder.encode(JSON.stringify(value)), itemAAD(meta, "content")),
    });
  } finally {
    raw.fill(0);
  }
}
export async function decryptItem(vmk: CryptoKey, e: EncryptedItem): Promise<unknown> {
  encryptedItemSchema.parse(e);
  const raw = await open(vmk, e.wrappedKey, itemAAD(e, "item-key"));
  try {
    return JSON.parse(
      new TextDecoder().decode(await open(await aes(raw), e.content, itemAAD(e, "content"))),
    );
  } finally {
    raw.fill(0);
  }
}
export function itemKey(keys: Unlocked, item: Pick<EncryptedItem, "vaultId" | "keyVersion">) {
  const key =
    keys.get(`${item.vaultId}:${item.keyVersion}`) ??
    (item.keyVersion === 1 ? keys.get(item.vaultId) : undefined);
  if (!key) throw new Error("鍵の更新が必要です。同期後に保管庫を解除してください。");
  return key;
}

export async function rotateVault(
  bundle: KeyBundle,
  vaultId: string,
  password: string,
  recoveryKey: string,
) {
  bundle = keyBundleSchema.parse(bundle);
  const kek = await derive(password, bundle.kdf);
  const rk = await aes(recoveryKey);
  const vault = bundle.vaults.find((v) => v.id === vaultId);
  if (!vault) throw new Error("Vault が見つかりません");
  const old = await open(
    kek,
    vault.master,
    wrapAAD(bundle.id, vault.id, vault.keyVersion, "master"),
  );
  old.fill(0);
  const recovered = await open(
    rk,
    vault.recovery,
    wrapAAD(bundle.id, vault.id, vault.keyVersion, "recovery"),
  );
  recovered.fill(0);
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

const assetAAD = (a: Pick<Attachment, "id" | "vaultId" | "keyVersion">, purpose: string) =>
  JSON.stringify(["veylo", 1, purpose, a.vaultId, a.id, a.keyVersion]);
export async function encryptAttachment(
  vmk: CryptoKey,
  vaultId: string,
  keyVersion: number,
  bytes: Uint8Array,
  id: string = crypto.randomUUID(),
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
  items: EncryptedItem[],
  attachments: Attachment[],
  workspaces?: Workspace[],
): Promise<Backup> {
  const body = backupSchema.omit({ manifest: true }).parse({
    format: "veylo-backup",
    version: 1,
    bundle,
    items,
    attachments,
    ...(workspaces?.length ? { workspaces } : {}),
  });
  const vault = bundle.vaults.find((v) => v.kind === "notes")!;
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
  const vault = backup.bundle.vaults.find((v) => v.kind === "notes")!;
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
  for (const asset of backup.attachments) await decryptAttachment(keys, asset);
  return { backup, keys };
}

const workspaceAAD = (id: string, purpose: string) => `veylo:workspace:1:${id}:${purpose}`;
export async function wrapWorkspaceKey(
  bundle: KeyBundle,
  keys: Unlocked,
  id: string,
  raw: Uint8Array,
) {
  const vault = bundle.vaults.find((v) => v.kind === "notes")!;
  return {
    vaultId: vault.id,
    keyVersion: vault.keyVersion,
    wrappedKey: await seal(
      itemKey(keys, { vaultId: vault.id, keyVersion: vault.keyVersion }),
      raw,
      workspaceAAD(id, `member:${bundle.id}`),
    ),
  };
}
export async function workspaceKeyBytes(keys: Unlocked, bundle: KeyBundle, workspace: Workspace) {
  if (!workspace.access || !bundle.vaults.some((v) => v.id === workspace.access!.vaultId))
    throw new Error("ワークスペースの鍵が不正です");
  const raw = await open(
    itemKey(keys, workspace.access),
    workspace.access.wrappedKey,
    workspaceAAD(workspace.id, `member:${bundle.id}`),
  );
  if (raw.length !== 32 * (workspace.keyVersion ?? 1)) {
    raw.fill(0);
    throw new Error("ワークスペースの鍵が不正です");
  }
  return raw;
}
async function importWorkspaceKeys(keys: Unlocked, id: string, raw: Uint8Array) {
  for (let offset = 0; offset < raw.length; offset += 32) {
    const key = await aes(raw.subarray(offset, offset + 32));
    keys.set(`${id}:${offset / 32 + 1}`, key);
    if (offset + 32 === raw.length) keys.set(id, key);
  }
}
export async function unlockWorkspaces(keys: Unlocked, bundle: KeyBundle, workspaces: Workspace[]) {
  for (const workspace of workspaces) {
    if (!workspace.access) continue;
    if (bundle.vaults.some((v) => v.id === workspace.id))
      throw new Error("ワークスペースの識別情報が不正です");
    const raw = await workspaceKeyBytes(keys, bundle, workspace);
    try {
      await importWorkspaceKeys(keys, workspace.id, raw);
    } finally {
      raw.fill(0);
    }
  }
}
export async function encryptWorkspaceName(key: CryptoKey, id: string, name: string) {
  return seal(key, encoder.encode(workspaceNameSchema.parse(name)), workspaceAAD(id, "name"));
}
export async function decryptWorkspaceName(
  key: CryptoKey,
  workspace: Workspace,
  previous: CryptoKey[] = [],
) {
  if (!workspace.metadata) return "マイワークスペース";
  // v1 names have no keyVersion; retained VMKs also recover names made before rotation.
  for (let index = 0; ; index++) {
    try {
      return workspaceNameSchema.parse(
        new TextDecoder().decode(
          await open(
            index === 0 ? key : previous[index - 1],
            workspace.metadata,
            workspaceAAD(workspace.id, "name"),
          ),
        ),
      );
    } catch (error) {
      if (
        !(error instanceof DOMException) ||
        error.name !== "OperationError" ||
        index === previous.length
      )
        throw error;
    }
  }
}
export async function newWorkspace(
  bundle: KeyBundle,
  keys: Unlocked,
  name: string,
): Promise<Workspace> {
  const id = crypto.randomUUID();
  const raw = random();
  try {
    return {
      id,
      ownerId: bundle.id,
      metadata: await encryptWorkspaceName(await aes(raw), id, name),
      access: await wrapWorkspaceKey(bundle, keys, id, raw),
    };
  } finally {
    raw.fill(0);
  }
}
export async function rotateWorkspace(bundle: KeyBundle, keys: Unlocked, workspace: Workspace) {
  const version = workspace.keyVersion ?? 1;
  if (version >= 101) throw new Error("ワークスペースの鍵の更新上限に達しました");
  const previous = await workspaceKeyBytes(keys, bundle, workspace);
  const raw = new Uint8Array(previous.length + 32);
  const next = random();
  try {
    raw.set(previous);
    raw.set(next, previous.length);
    const name = await decryptWorkspaceName(keys.get(workspace.id)!, workspace);
    return {
      ...workspace,
      keyVersion: version + 1,
      metadata: await encryptWorkspaceName(await aes(next), workspace.id, name),
      access: await wrapWorkspaceKey(bundle, keys, workspace.id, raw),
    };
  } finally {
    previous.fill(0);
    next.fill(0);
    raw.fill(0);
  }
}
export async function encryptWorkspaceInvitation(
  raw: Uint8Array,
  id: string,
  invitationId: string,
  secret: string,
) {
  return seal(await aes(secret), raw, workspaceAAD(id, `invite:${invitationId}`));
}
export async function openWorkspaceInvitation(
  encrypted: Envelope,
  id: string,
  invitationId: string,
  secret: string,
) {
  const raw = await open(await aes(secret), encrypted, workspaceAAD(id, `invite:${invitationId}`));
  if (raw.length < 32 || raw.length > 32 * 101 || raw.length % 32 !== 0) {
    raw.fill(0);
    throw new Error("招待コードが不正です");
  }
  return raw;
}
