import * as v from "valibot";
import { api, ApiError, isApiErrorCode } from "@veylo/api-client";
import { encryptAttachment, itemKey, decryptAttachment, type Unlocked } from "@veylo/crypto";
import { equalRecords, idSchema, attachmentSchema, type Attachment } from "@veylo/shared";
import type { LocalStore } from "@veylo/storage";

export async function findRegisteredAttachment(id: string) {
  try {
    return await api.v1.files.get(id);
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 404) throw error;
  }
}

async function matchesAttachmentContents(keys: Unlocked, pending: Attachment, stored: Attachment) {
  if (stored.id !== pending.id || stored.vaultId !== pending.vaultId) {
    return false;
  }
  const left = await decryptAttachment(keys, pending);
  try {
    const right = await decryptAttachment(keys, stored);
    try {
      return left.length === right.length && left.every((byte, index) => byte === right[index]);
    } finally {
      right.fill(0);
    }
  } finally {
    left.fill(0);
  }
}

export async function recoverRegisteredAttachment(
  keys: Unlocked,
  { id, asset }: { id: string; asset: Attachment },
  version: number,
) {
  if (asset.id !== id || asset.keyVersion > version) {
    throw new Error("添付データの差し替えを検出しました");
  }
  const stored = await findRegisteredAttachment(id);
  if (!stored) return;
  // A historical upload can only be acknowledged verbatim in its original generation.
  // Another device may have registered the same file in any later authorized generation.
  if (
    stored.keyVersion === asset.keyVersion &&
    JSON.stringify(stored) === JSON.stringify(v.parse(attachmentSchema, asset))
  ) {
    return stored;
  }
  if (
    stored.keyVersion <= version &&
    (stored.keyVersion > asset.keyVersion || stored.keyVersion === version) &&
    (await matchesAttachmentContents(keys, asset, stored))
  ) {
    return stored;
  }
  throw new Error("添付データの差し替えを検出しました");
}

export async function putPendingAttachment(keys: Unlocked, asset: Attachment) {
  try {
    await api.v1.files.put(asset.id, asset);
    return asset;
  } catch (error) {
    if (!isApiErrorCode(error, "IMMUTABLE_FILE", 409)) throw error;
    const stored = await findRegisteredAttachment(asset.id);
    if (
      !stored ||
      stored.keyVersion !== asset.keyVersion ||
      !(await matchesAttachmentContents(keys, asset, stored))
    ) {
      throw error;
    }
    return stored;
  }
}

export async function migratePersonalFiles(
  store: LocalStore,
  keys: Unlocked,
  {
    vaultId,
    version,
    assertCurrent,
  }: { vaultId: string; version: number; assertCurrent: () => void },
) {
  const key = `pqFiles:${vaultId}:${version}`;
  let after = v.parse(v.optional(idSchema), (await store.meta.get(key))?.value);
  for (;;) {
    assertCurrent();
    const ids = await api.v1.files.migrationPage(vaultId, version, after);
    if (!ids.length) break;
    for (const id of ids) {
      assertCurrent();
      if (after && id <= after) throw new Error("添付一覧の順序が不正です");
      after = id;
      await migrateFile(store, keys, { id, vaultId, version, assertCurrent });
      assertCurrent();
      await store.meta.put({ key, value: id });
    }
  }
  // A download started before cutover may finish after the remote cursor passed its ID.
  const cached = await store.attachments
    .where("[asset.vaultId+uploaded]")
    .equals([vaultId, 1])
    .primaryKeys();
  for (const id of cached) {
    assertCurrent();
    const row = await store.attachments.get(id);
    if (
      !row ||
      row.uploaded !== 1 ||
      row.asset.vaultId !== vaultId ||
      row.asset.keyVersion >= version
    ) {
      continue;
    }
    const source = v.parse(attachmentSchema, row.asset);
    if (source.id !== id) throw new Error("添付データの差し替えを検出しました");
    const bytes = await decryptAttachment(keys, source);
    try {
      const asset = await encryptAttachment(
        itemKey(keys, { vaultId, keyVersion: version }),
        vaultId,
        version,
        bytes,
        id,
      );
      await replaceCachedFile(store, row.asset, asset, assertCurrent);
    } finally {
      bytes.fill(0);
    }
  }
}

async function replaceCachedFile(
  store: LocalStore,
  previous: Attachment,
  asset: Attachment,
  assertCurrent: () => void,
) {
  await store.transaction("rw", store.attachments, store.meta, async () => {
    const current = await store.attachments.get(asset.id);
    const vault = (await store.bundle())?.vaults.find((entry) => entry.id === asset.vaultId);
    if (vault?.keyVersion !== asset.keyVersion || (await store.meta.get("pendingKeys"))) {
      throw new Error("鍵が変更されました。同期してからもう一度お試しください");
    }
    assertCurrent();
    if (current?.uploaded === 1 && equalRecords(current.asset, previous)) {
      await store.attachments.put({ id: asset.id, asset, uploaded: 1 });
    }
  });
}

async function migrateFile(
  store: LocalStore,
  keys: Unlocked,
  {
    id,
    vaultId,
    version,
    assertCurrent,
  }: { id: string; vaultId: string; version: number; assertCurrent: () => void },
) {
  const source = await api.v1.files.get(id);
  if (source.id !== id || source.vaultId !== vaultId || source.keyVersion > version) {
    throw new Error("添付データの差し替えを検出しました");
  }
  const bytes = await decryptAttachment(keys, source);
  try {
    let asset = source;
    if (source.keyVersion < version) {
      asset = await encryptAttachment(
        itemKey(keys, { vaultId, keyVersion: version }),
        vaultId,
        version,
        bytes,
        id,
      );
      assertCurrent();
      await api.v1.files.replace(asset, source.content.iv);
    }
    assertCurrent();
    const cached = await store.attachments.get(id);
    if (cached?.uploaded === 1 && cached.asset.keyVersion < version) {
      if (!(await matchesAttachmentContents(keys, cached.asset, asset))) {
        throw new Error("添付データの差し替えを検出しました");
      }
      assertCurrent();
      await replaceCachedFile(store, cached.asset, asset, assertCurrent);
    }
  } finally {
    bytes.fill(0);
  }
}
