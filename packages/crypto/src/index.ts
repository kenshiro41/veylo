import * as v from "valibot";
import {
  requireValue,
  keyBundleSchema,
  backupSchema,
  type KeyBundle,
  type Backup,
  type EncryptedItem,
  type Attachment,
  type Envelope,
  type Workspace,
} from "@veylo/shared";
import { checkedObject } from "@veylo/shared/validation";
import { decryptItem } from "./items";
import { openKeyHistory } from "./key-history";
import {
  compressBytes,
  decompressBytes,
  encodeItemPayload,
  MAX_ITEM_PLAINTEXT_BYTES,
} from "./payload";
import {
  decoder,
  openEnvelope,
  encoder,
  encode,
  random,
  aes,
  seal,
  open,
  itemKey,
  type Unlocked,
} from "./primitives";
import {
  accessKeyBytes,
  type PasskeyKey,
  type PersonalHistoryReader,
  recoveryWrappingKey,
  unlockWithKey,
} from "./vault-helpers";
import { unlockWorkspaces } from "./workspaces";
export {
  encryptItem,
  reencryptRevision,
  decryptItem,
  encryptPageMetadata,
  decryptPageMetadata,
} from "./items";
export { encode, decode, seal, open, itemKey, type Unlocked } from "./primitives";
export { compressBytes, decompressBytes, encodeItemPayload, MAX_ITEM_PLAINTEXT_BYTES };
export * from "./workspaces";
export * from "./workspace-grants";
export * from "./workspace-recovery";
export * from "./workspace-transitions";
export * from "./workspace-admission";
export * from "./device-keys";
export * from "./device-approval";
export { encryptPush, validatePushKeys, vapidAuthorization } from "./web-push";
export * from "./account-profile";
export * from "./vault-access";
export { type PersonalHistoryReader } from "./vault-helpers";
export { keyHistoryDigestMatches } from "./key-history";

export function generateRecoveryKey() {
  const recoveryRaw = random();
  const recoveryKey = encode(recoveryRaw);
  recoveryRaw.fill(0);
  return recoveryKey;
}

export async function unlock(
  input: unknown,
  recoveryKey: string,
  load?: PersonalHistoryReader,
): Promise<Unlocked> {
  const bundle = v.parse(keyBundleSchema, input);
  const key = await recoveryWrappingKey(recoveryKey);
  return unlockWithKey(bundle, key, true, load);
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

export async function unlockWithPasskey(
  bundle: KeyBundle,
  credential: PasskeyKey,
  load?: PersonalHistoryReader,
) {
  const access = bundle.passkeyAccess;
  const wrap = access?.credentials.find(({ id }) => id === credential.id);
  if (!access || !wrap) {
    throw new Error("このパスキーでは保管庫を開けません。別のパスキーか復旧キーを使ってください");
  }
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
    return await unlockWithKey(bundle, await aes(raw), false, load);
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
  if (bytes.length > 5 * 1024 * 1024) throw new Error("添付ファイルは5MBまでです");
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
function sameEnvelope(a?: Envelope, b?: Envelope) {
  return a?.v === b?.v && a?.iv === b?.iv && a?.data === b?.data;
}

function assertBackupConfirmedPage(draft: EncryptedItem, confirmed: EncryptedItem) {
  if (confirmed.id !== draft.id || confirmed.vaultId !== draft.vaultId) {
    throw new Error("バックアップの確定ページ情報が不正です");
  }
  if (
    confirmed.revisionId === draft.revisionId &&
    (confirmed.keyVersion !== draft.keyVersion ||
      confirmed.updatedAt !== draft.updatedAt ||
      confirmed.deleted !== draft.deleted ||
      confirmed.navigation?.purged !== draft.navigation?.purged ||
      !sameEnvelope(confirmed.navigation, draft.navigation) ||
      !sameEnvelope(confirmed.wrappedKey, draft.wrappedKey) ||
      !sameEnvelope(confirmed.content, draft.content))
  ) {
    throw new Error("バックアップの確定ページ情報が不正です");
  }
}

function assertBackupInitialBase(
  initialBaseVersion: number | null | undefined,
  baseVersion: number,
) {
  if (typeof initialBaseVersion === "number" && initialBaseVersion > baseVersion) {
    throw new Error("バックアップの未送信ページ情報が不正です");
  }
}

function assertBackupPendingPages(
  backup: Pick<Backup, "items" | "pendingPages" | "confirmedVersions">,
) {
  const revisions = new Map(backup.items.map((item) => [item.revisionId, item]));
  const pending = new Set<string>();
  for (const entry of backup.pendingPages ?? []) {
    const { id, confirmed, baseVersion, initialBaseVersion, draftKeyVersion } = entry;
    const draft = revisions.get(id);
    if (!draft || pending.has(id)) throw new Error("バックアップの未送信ページ情報が不正です");
    assertBackupInitialBase(initialBaseVersion, baseVersion);
    if (draftKeyVersion !== undefined && draftKeyVersion > draft.keyVersion) {
      throw new Error("バックアップの未送信ページ情報が不正です");
    }
    if (confirmed) assertBackupConfirmedPage(draft, confirmed.item);
    pending.add(id);
  }
  assertBackupConfirmedVersions(backup.confirmedVersions, revisions, pending);
}

function assertBackupConfirmedVersions(
  versions: Backup["confirmedVersions"],
  revisions: ReadonlyMap<string, EncryptedItem>,
  pending: ReadonlySet<string>,
) {
  const seen = new Set<string>();
  for (const { id } of versions ?? []) {
    if (!revisions.has(id) || pending.has(id) || seen.has(id)) {
      throw new Error("バックアップの確定ページ情報が不正です");
    }
    seen.add(id);
  }
}

export async function createBackup(
  bundle: KeyBundle,
  keys: Unlocked,
  ...[items, attachments, workspaces, pendingPages, confirmedVersions, history]: [
    items: EncryptedItem[],
    attachments: Attachment[],
    workspaces?: Workspace[],
    pendingPages?: Backup["pendingPages"],
    confirmedVersions?: Backup["confirmedVersions"],
    history?: Backup["history"],
  ]
): Promise<Backup> {
  const extended = [...bundle.vaults, ...(workspaces ?? [])].some((vault) => vault.history);
  const body = v.parse(checkedObject(v.omit(backupSchema.pipe[0].pipe[1], ["manifest"]).entries), {
    format: "veylo-backup",
    version: extended ? 2 : 1,
    bundle,
    items,
    attachments,
    ...(workspaces?.length ? { workspaces } : {}),
    ...(pendingPages === undefined ? {} : { pendingPages }),
    ...(confirmedVersions === undefined ? {} : { confirmedVersions }),
    ...(extended ? { history: history ?? [] } : {}),
  });
  assertBackupPendingPages(body);
  await verifyBackupHistory(body, keys);
  const vault = requireValue(bundle.vaults.find((entry) => entry.kind === "notes"));
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify(body))),
  );
  return {
    ...body,
    manifest: await seal(
      itemKey(keys, { vaultId: vault.id, keyVersion: vault.keyVersion }),
      digest,
      `veylo:backup:${body.version}:${bundle.id}`,
    ),
  };
}
async function verifyBackupHistory(body: Omit<Backup, "manifest">, keys: Unlocked) {
  const archive = backupArchive(body.history);
  for (const vault of [...body.bundle.vaults, ...(body.workspaces ?? [])]) {
    if (!vault.history) continue;
    const head = vault.history;
    const key = itemKey(keys, { vaultId: vault.id, keyVersion: head.head.keyVersion });
    await openKeyHistory(key, { vaultId: vault.id, kind: head.kind }, head.head, async (ref) =>
      ref.keyVersion === head.head.keyVersion ? head : archive.load(vault.id, ref),
    );
  }
  archive.assertComplete();
}
function backupArchive(segments: Backup["history"]) {
  const unused = new Set<string>();
  const archive = new Map(
    (segments ?? []).map((segment) => {
      const id = `${segment.vaultId}:${segment.head.keyVersion}`;
      unused.add(id);
      return [id, segment];
    }),
  );
  if (archive.size !== (segments?.length ?? 0)) {
    throw new Error("バックアップの鍵履歴が重複しています");
  }
  const load: PersonalHistoryReader = async (vaultId, head) => {
    const id = `${vaultId}:${head.keyVersion}`;
    unused.delete(id);
    return archive.get(id);
  };
  return {
    load,
    assertComplete() {
      if (unused.size) throw new Error("バックアップの鍵履歴の参照が不正です");
    },
  };
}
const BACKUP_BATCH_SIZE = 4;

async function verifyBatches<T>(entries: T[], verify: (entry: T) => Promise<void>) {
  for (let i = 0; i < entries.length; i += BACKUP_BATCH_SIZE) {
    // Wait for every in-flight decryption to finish its cleanup before rejecting.
    const results = await Promise.allSettled(entries.slice(i, i + BACKUP_BATCH_SIZE).map(verify));
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
    }
  }
}

const backupAAD = "veylo:sealed-backup:1";
const sealedBackupSchema = v.strictObject({
  format: v.literal("veylo-sealed-backup"),
  version: v.literal(1),
  payload: v.strictObject({
    v: v.literal(1),
    iv: v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{16}$/)),
    data: v.pipe(
      v.string(),
      v.minLength(22),
      v.maxLength(64 * 1024 * 1024),
      v.regex(/^[A-Za-z0-9_-]+$/),
    ),
  }),
});

export async function sealBackup(backup: Backup, recoveryKey: string) {
  // The bundle may have changed since the user confirmed the recovery key.
  const archive = backupArchive(backup.history);
  (await unlock(backup.bundle, recoveryKey, archive.load)).clear();
  const bytes = encoder.encode(JSON.stringify(backup));
  try {
    const payload = await seal(await recoveryWrappingKey(recoveryKey), bytes, backupAAD);
    return { format: "veylo-sealed-backup", version: 1, payload };
  } finally {
    bytes.fill(0);
  }
}

async function parseBackup(input: unknown, recoveryKey: string) {
  if (
    !input ||
    typeof input !== "object" ||
    !("format" in input) ||
    input.format !== "veylo-sealed-backup"
  ) {
    return v.parse(backupSchema, input);
  }
  const { payload } = v.parse(sealedBackupSchema, input);
  const bytes = await openEnvelope(await recoveryWrappingKey(recoveryKey), payload, backupAAD);
  try {
    return v.parse(backupSchema, JSON.parse(decoder.decode(bytes)));
  } finally {
    bytes.fill(0);
  }
}

export async function verifyBackup(input: unknown, recoveryKey: string) {
  const backup = await parseBackup(input, recoveryKey);
  const archive = backupArchive(backup.history);
  const keys = await unlock(backup.bundle, recoveryKey, archive.load);
  await unlockWorkspaces(keys, backup.bundle, backup.workspaces ?? [], archive.load);
  archive.assertComplete();
  const { manifest, ...body } = backup;
  const vault = requireValue(backup.bundle.vaults.find((entry) => entry.kind === "notes"));
  const expected = await open(
    itemKey(keys, { vaultId: vault.id, keyVersion: vault.keyVersion }),
    manifest,
    `veylo:backup:${backup.version}:${backup.bundle.id}`,
  );
  const actual = new Uint8Array(
    await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify(body))),
  );
  if (expected.length !== actual.length || expected.some((n, i) => n !== actual[i])) {
    throw new Error("バックアップの改ざんを検出しました");
  }
  assertBackupPendingPages(backup);
  await verifyBatches(backup.items, async (item) => {
    await decryptItem(itemKey(keys, item), item);
  });
  await verifyBatches(backup.pendingPages ?? [], async ({ confirmed }) => {
    if (confirmed) await decryptItem(itemKey(keys, confirmed.item), confirmed.item);
  });
  await verifyBatches(backup.attachments, async (asset) => {
    (await decryptAttachment(keys, asset)).fill(0);
  });
  return { backup, keys };
}
export * from "./device-migration";
export {
  MAX_AWARENESS_UPDATE_BYTES,
  encryptPageAwareness,
  decryptPageAwareness,
  type PageAwarenessContext,
} from "./awareness";
export { encryptShare, decryptShare } from "./share";
