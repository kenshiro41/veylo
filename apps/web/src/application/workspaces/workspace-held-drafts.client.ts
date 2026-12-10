import * as v from "valibot";
import { readKeyHistory } from "@/application/key-history.client";
import { encryptPage } from "@/application/sync/vault-stream.client";
import { itemSchema, type Item } from "@veylo/core";
import {
  decryptAttachment,
  decryptItem,
  decryptWorkspaceName,
  encryptAttachment,
  itemKey,
  previousWorkspaceNameKeys,
  type Unlocked,
  unlockWorkspaces,
} from "@veylo/crypto";
import {
  type Attachment,
  type EncryptedItem,
  type KeyBundle,
  type Workspace,
  requireValue,
} from "@veylo/shared";
import { latestConfirmedRevision, pendingDraftKeyVersion, type LocalStore } from "@veylo/storage";
import { workspaceAllowsWrites, workspaceDraftFloor } from "./workspace-drafts.client";
import { cachedWorkspaceList } from "./workspace-publication.client";

export interface HeldWorkspaceDraftSummary {
  workspaceId: string;
  workspaceName: string;
  revoked: boolean;
  canPublish: boolean;
  draftCount: number;
  attachmentCount: number;
  pages: { id: string; title: string }[];
}

type PendingAttachmentRow = { id: string; asset: Attachment; uploaded: number };

const heldAttachmentKey = (id: string) => `held-attachment:${id}`;

function rewriteAttachmentRefs(value: Item, replacements: Map<string, string>): Item {
  if (!replacements.size) return value;
  const serialized = JSON.stringify(value);
  let next = serialized;
  for (const [oldId, newId] of replacements) {
    next = next.replaceAll(`veylo-file:${oldId}`, `veylo-file:${newId}`);
  }
  return v.parse(itemSchema, JSON.parse(next));
}

async function resolveWorkspaceKeys(
  store: LocalStore,
  bundle: KeyBundle,
  keys: Unlocked,
  w: Workspace,
) {
  const localKeys = new Map(keys);
  if (!localKeys.has(w.id) && w.access) {
    try {
      await unlockWorkspaces(localKeys, bundle, [w], readKeyHistory(store));
    } catch {
      return localKeys;
    }
  }
  return localKeys;
}

async function resolveWorkspaceName(localKeys: Unlocked, bundle: KeyBundle, w: Workspace) {
  const key = localKeys.get(w.id);
  if (!key) return "共有ワークスペース";
  try {
    return await decryptWorkspaceName(key, w, previousWorkspaceNameKeys(localKeys, bundle, w));
  } catch {
    return "共有ワークスペース";
  }
}

async function findHeldAttachments(store: LocalStore, w: Workspace, floor: number) {
  const rows = await store.attachments
    .where("[asset.vaultId+uploaded]")
    .equals([w.id, 0])
    .toArray();
  return w.revoked ? rows : rows.filter(({ asset }) => asset.keyVersion < floor);
}

async function isHeldQueuedItem(
  store: LocalStore,
  item: EncryptedItem,
  opts: { revoked: boolean; floor: number; heldAssetIds: Set<string>; keys: Unlocked },
) {
  if (opts.revoked) return true;
  if ((await pendingDraftKeyVersion(store.revisions, item)) < opts.floor) return true;
  if (!opts.heldAssetIds.size || !opts.keys.has(item.vaultId)) return false;
  const value = JSON.stringify(await decryptItem(itemKey(opts.keys, item), item));
  for (const id of opts.heldAssetIds) {
    if (value.includes(id)) return true;
  }
  return false;
}

async function collectHeldDrafts(
  store: LocalStore,
  bundle: KeyBundle,
  keys: Unlocked,
  w: Workspace,
) {
  const floor = workspaceDraftFloor(w, bundle.id);
  const revoked = Boolean(w.revoked);
  if (!revoked && floor <= 1) {
    return { items: [] as EncryptedItem[], attachments: [] as PendingAttachmentRow[] };
  }
  const attachments = await findHeldAttachments(store, w, floor);
  const heldAssetIds = new Set(attachments.map((row) => row.id));
  const queued = await store.queueByVault(w.id);
  const items: EncryptedItem[] = [];
  for (const entry of queued) {
    if (await isHeldQueuedItem(store, entry.item, { revoked, floor, heldAssetIds, keys })) {
      items.push(entry.item);
    }
  }
  return { items, attachments };
}

async function readItemTitle(keys: Unlocked, item: EncryptedItem) {
  if (!keys.has(item.vaultId)) return "無題のページ";
  try {
    const parsed = v.parse(itemSchema, await decryptItem(itemKey(keys, item), item));
    return parsed.title;
  } catch {
    return "無題のページ";
  }
}

export async function listHeldWorkspaceDrafts(params: {
  store: LocalStore;
  bundle: KeyBundle;
  keys: Unlocked;
}): Promise<HeldWorkspaceDraftSummary[]> {
  const { store, bundle, keys } = params;
  const cached = await cachedWorkspaceList(store);
  const summaries: HeldWorkspaceDraftSummary[] = [];
  for (const w of cached) {
    if (!w.access) continue;
    const localKeys = await resolveWorkspaceKeys(store, bundle, keys, w);
    try {
      const { items, attachments } = await collectHeldDrafts(store, bundle, localKeys, w);
      if (!items.length && !attachments.length) continue;
      const pages = await Promise.all(
        items.map(async (item) => ({ id: item.id, title: await readItemTitle(localKeys, item) })),
      );
      summaries.push({
        workspaceId: w.id,
        workspaceName: await resolveWorkspaceName(localKeys, bundle, w),
        revoked: Boolean(w.revoked),
        canPublish: !w.revoked && workspaceAllowsWrites(w),
        draftCount: items.length,
        attachmentCount: attachments.length,
        pages,
      });
    } finally {
      localKeys.clear();
    }
  }
  return summaries;
}

async function copyHeldAssetsToPersonal(
  localKeys: Unlocked,
  attachments: PendingAttachmentRow[],
  personal: { id: string; keyVersion: number; key: CryptoKey },
) {
  const replacements = new Map<string, string>();
  const rows: PendingAttachmentRow[] = [];
  for (const row of attachments) {
    const bytes = await decryptAttachment(localKeys, row.asset);
    try {
      const asset = await encryptAttachment(personal.key, personal.id, personal.keyVersion, bytes);
      replacements.set(row.id, asset.id);
      rows.push({ id: asset.id, asset, uploaded: 0 });
    } finally {
      bytes.fill(0);
    }
  }
  return { replacements, rows };
}

async function retireHeldWorkspaceItem(store: LocalStore, item: EncryptedItem) {
  const confirmed = await latestConfirmedRevision(store.revisions, item);
  await store.revisions
    .where("itemId")
    .equals(item.id)
    .filter((rev) => rev.version === undefined)
    .delete();
  await store.queue.where("item.id").equals(item.id).delete();
  await store.conflicts.delete(item.id);
  if (confirmed) {
    await store.items.put({
      id: item.id,
      item: confirmed.item,
      version: confirmed.version ?? 0,
      localOrder: confirmed.localOrder ?? 0,
    });
    return;
  }
  await store.items.delete(item.id);
}

export async function copyHeldWorkspaceDraftsToPersonal(params: {
  store: LocalStore;
  bundle: KeyBundle;
  keys: Unlocked;
  workspaceId: string;
  assertOpen: () => void;
}) {
  const { store, bundle, keys, workspaceId, assertOpen } = params;
  const cached = await cachedWorkspaceList(store);
  const workspace = cached.find((entry) => entry.id === workspaceId && entry.access);
  if (!workspace) return { copiedPages: 0, copiedAttachments: 0 };
  const personalVault = requireValue(bundle.vaults.find((vault) => vault.kind === "notes"));
  const personalKey = itemKey(keys, {
    vaultId: personalVault.id,
    keyVersion: personalVault.keyVersion,
  });
  const localKeys = await resolveWorkspaceKeys(store, bundle, keys, workspace);
  try {
    const { items, attachments } = await collectHeldDrafts(store, bundle, localKeys, workspace);
    if (!items.length && !attachments.length) return { copiedPages: 0, copiedAttachments: 0 };
    const { replacements, rows } = await copyHeldAssetsToPersonal(localKeys, attachments, {
      id: personalVault.id,
      keyVersion: personalVault.keyVersion,
      key: personalKey,
    });
    const pageIdMap = new Map(items.map((item) => [item.id, crypto.randomUUID()]));
    const personalItems: EncryptedItem[] = [];
    for (const item of items) {
      const parsed = v.parse(itemSchema, await decryptItem(itemKey(localKeys, item), item));
      const newId = requireValue(pageIdMap.get(item.id));
      const nextValue = rewriteAttachmentRefs(
        {
          ...parsed,
          id: newId,
          parentId: parsed.parentId ? (pageIdMap.get(parsed.parentId) ?? null) : null,
        },
        replacements,
      );
      personalItems.push(
        await encryptPage(
          personalKey,
          {
            id: newId,
            vaultId: personalVault.id,
            keyVersion: personalVault.keyVersion,
            deleted: false,
          },
          nextValue,
        ),
      );
    }
    assertOpen();
    await store.transaction(
      "rw",
      [store.items, store.queue, store.revisions, store.conflicts, store.attachments, store.meta],
      async () => {
        for (const personalItem of personalItems) await store.save(personalItem);
        if (rows.length) await store.attachments.bulkPut(rows);
        for (const row of attachments) {
          await store.attachments.delete(row.id);
          await store.meta.delete(heldAttachmentKey(row.id));
        }
        for (const held of items) await retireHeldWorkspaceItem(store, held);
      },
    );
    return { copiedPages: personalItems.length, copiedAttachments: rows.length };
  } finally {
    localKeys.clear();
  }
}

export async function publishHeldWorkspaceDrafts(params: {
  store: LocalStore;
  bundle: KeyBundle;
  keys: Unlocked;
  workspaceId: string;
  assertOpen: () => void;
}) {
  const { store, bundle, keys, workspaceId, assertOpen } = params;
  const cached = await cachedWorkspaceList(store);
  const workspace = cached.find((entry) => entry.id === workspaceId && entry.access);
  if (!workspace || workspace.revoked || !workspaceAllowsWrites(workspace)) {
    throw new Error("このワークスペースへ下書きを再暗号化して送信できません");
  }
  const version = workspace.keyVersion ?? 1;
  const workspaceKey = requireValue(keys.get(workspace.id));
  const { items, attachments } = await collectHeldDrafts(store, bundle, keys, workspace);
  const updatedAssets: PendingAttachmentRow[] = [];
  for (const row of attachments) {
    const bytes = await decryptAttachment(keys, row.asset);
    try {
      const asset = await encryptAttachment(workspaceKey, workspace.id, version, bytes, row.id);
      updatedAssets.push({ id: row.id, asset, uploaded: 0 });
    } finally {
      bytes.fill(0);
    }
  }
  const updatedItems: EncryptedItem[] = [];
  for (const item of items) {
    const parsed = v.parse(itemSchema, await decryptItem(itemKey(keys, item), item));
    updatedItems.push(
      await encryptPage(
        workspaceKey,
        { id: item.id, vaultId: workspace.id, keyVersion: version, deleted: item.deleted },
        parsed,
        item,
      ),
    );
  }
  assertOpen();
  await store.transaction(
    "rw",
    [store.items, store.queue, store.revisions, store.attachments, store.meta],
    async () => {
      for (const assetRow of updatedAssets) {
        await store.attachments.put(assetRow);
        await store.meta.delete(heldAttachmentKey(assetRow.id));
      }
      for (const nextItem of updatedItems) {
        await store.revisions
          .where("itemId")
          .equals(nextItem.id)
          .filter((rev) => rev.version === undefined)
          .modify((rev) => {
            rev.draftKeyVersion = version;
          });
        await store.save(nextItem);
      }
    },
  );
  return { publishedPages: updatedItems.length, publishedAttachments: updatedAssets.length };
}
