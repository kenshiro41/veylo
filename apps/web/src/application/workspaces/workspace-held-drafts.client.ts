import * as v from "valibot";
import { readKeyHistory } from "@/application/key-history.client";
import { type VaultTransitions } from "@/application/lifecycle/vault-transitions.client";
import { loadPage, pageDeleted, snapshotPage } from "@/application/pages/page-crdt.client";
import { parseInternalPageTarget } from "@/application/pages/page-links-model";
import { type VaultReading } from "@/application/pages/vault-reading.client";
import { encryptPage } from "@/application/sync/vault-stream.client";
import { type VaultSync } from "@/application/sync/vault-sync.client";
import { type VaultRuntime, useVault } from "@/application/vault-state.client";
import { itemSchema, type Item } from "@veylo/core";
import {
  decryptItem,
  decryptWorkspaceName,
  itemKey,
  previousWorkspaceNameKeys,
  type Unlocked,
  unlockWorkspaces,
} from "@veylo/crypto";
import {
  type EncryptedItem,
  isRecord,
  type KeyBundle,
  type Mutation,
  type Workspace,
  requireValue,
} from "@veylo/shared";
import { pendingDraftKeyVersion, type LocalStore } from "@veylo/storage";
import { workspaceAllowsWrites, workspaceDraftFloor } from "./workspace-drafts.client";
import {
  copyHeldAssetsToPersonal,
  prepareHeldAssetsForPublish,
  type HeldAttachmentRow,
} from "./workspace-held-attachments.client";
import { cachedWorkspaceList } from "./workspace-publication.client";

type Dependencies = {
  reading: Pick<VaultReading, "refresh">;
  sync: Pick<VaultSync, "syncInBackground">;
  transition: Pick<VaultTransitions, "assertOpenGeneration">;
};

export interface HeldWorkspaceDraftSummary {
  workspaceId: string;
  workspaceName: string;
  revoked: boolean;
  canPublish: boolean;
  draftCount: number;
  attachmentCount: number;
  pages: { id: string; title: string }[];
}

const heldAttachmentKey = (id: string) => `held-attachment:${id}`;

function rewritePageLinks(value: unknown, pageIds: ReadonlyMap<string, string>): void {
  if (Array.isArray(value)) {
    for (const entry of value) rewritePageLinks(entry, pageIds);
    return;
  }
  if (!isRecord(value) || value.type === "codeBlock") return;
  if (value.type === "link" && typeof value.href === "string" && value.href.startsWith("#")) {
    const target = parseInternalPageTarget(value.href);
    const copy = target && pageIds.get(target);
    if (copy) value.href = `#page=${copy}`;
  }
  for (const field of [value.content, value.children, value.rows, value.cells]) {
    rewritePageLinks(field, pageIds);
  }
}

function rewriteAttachmentRefs(value: Item, replacements: Map<string, string>): Item {
  if (!replacements.size) return value;
  const serialized = JSON.stringify(value);
  let next = serialized;
  for (const [oldId, newId] of replacements) {
    next = next
      .replaceAll(`veylo-file:${oldId}`, `veylo-file:${newId}`)
      .replaceAll(`#file=${oldId}`, `#file=${newId}`);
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
    return { drafts: [] as Mutation[], attachments: [] as HeldAttachmentRow[] };
  }
  const attachments = await findHeldAttachments(store, w, floor);
  const heldAssetIds = new Set(attachments.map((row) => row.id));
  const queued = await store.queueByVault(w.id);
  const drafts: Mutation[] = [];
  for (const entry of queued) {
    if (await isHeldQueuedItem(store, entry.item, { revoked, floor, heldAssetIds, keys })) {
      drafts.push(entry);
    }
  }
  return { drafts, attachments };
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
      const { drafts, attachments } = await collectHeldDrafts(store, bundle, localKeys, w);
      const items = drafts.map(({ item }) => item);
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

const unchanged = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

type RecoverySnapshot = Awaited<ReturnType<typeof collectHeldDrafts>>;

async function assertRecoverySnapshot(
  store: LocalStore,
  workspace: Workspace,
  { drafts, attachments }: RecoverySnapshot,
) {
  const current = (await cachedWorkspaceList(store)).find(({ id }) => id === workspace.id);
  if (!unchanged(current, workspace)) throw new Error("ワークスペースの参加状態が変わりました");
  for (const draft of drafts) {
    const [record, queued] = await Promise.all([
      store.items.get(draft.item.id),
      store.queue.get(draft.id),
    ]);
    if (record?.item.revisionId !== draft.id || !unchanged(queued, draft)) {
      throw new Error("下書きが更新されました。内容を確認してやり直してください");
    }
  }
  for (const row of attachments) {
    if (!unchanged(await store.attachments.get(row.id), row)) {
      throw new Error("添付が更新されました。内容を確認してやり直してください");
    }
  }
}

type RecoveryContext = {
  store: LocalStore;
  bundle: KeyBundle;
  keys: Unlocked;
  workspaceId: string;
  assertOpen: () => void;
};

async function readDraft(keys: Unlocked, item: EncryptedItem) {
  const value = await decryptItem(itemKey(keys, item), item);
  const page = loadPage(value, item.revisionId, item.deleted);
  try {
    if (page.id !== item.id || pageDeleted(page) !== item.deleted) {
      throw new Error("下書きのページ ID または削除状態が一致しません");
    }
    return snapshotPage(page);
  } finally {
    page.doc.destroy();
  }
}

export async function copyHeldWorkspaceDraftsToPersonal(params: RecoveryContext) {
  const { store, bundle, keys, workspaceId, assertOpen } = params;
  const workspace = (await cachedWorkspaceList(store)).find(
    (entry) => entry.id === workspaceId && entry.access,
  );
  if (!workspace) return { copiedPages: 0, copiedAttachments: 0 };
  const { id, keyVersion } = requireValue(bundle.vaults.find((vault) => vault.kind === "notes"));
  const personal = { id, keyVersion, key: itemKey(keys, { vaultId: id, keyVersion }) };
  const localKeys = await resolveWorkspaceKeys(store, bundle, keys, workspace);
  try {
    const snapshot = await collectHeldDrafts(store, bundle, localKeys, workspace);
    const pages = await Promise.all(
      snapshot.drafts
        .filter(({ item }) => !item.deleted)
        .map(async ({ item }) => v.parse(itemSchema, await readDraft(localKeys, item))),
    );
    const { replacements, rows, checked } = await copyHeldAssetsToPersonal({
      store,
      keys: localKeys,
      sourceId: workspaceId,
      attachments: snapshot.attachments,
      items: pages,
      destination: personal,
    });
    const pageIds = new Map(pages.map((page) => [page.id, crypto.randomUUID()]));
    const copies: EncryptedItem[] = [];
    for (const page of pages) {
      const newId = requireValue(pageIds.get(page.id));
      // Each page is a freshly decrypted draft, detached from the source queue.
      rewritePageLinks(page.blocks, pageIds);
      copies.push(
        await encryptPage(
          personal.key,
          { id: newId, vaultId: id, keyVersion, deleted: false },
          rewriteAttachmentRefs(
            {
              ...page,
              id: newId,
              parentId: page.parentId ? (pageIds.get(page.parentId) ?? null) : null,
            },
            replacements,
          ),
        ),
      );
    }
    await store.transaction(
      "rw",
      [store.items, store.queue, store.revisions, store.attachments, store.meta],
      async () => {
        await assertRecoverySnapshot(store, workspace, { ...snapshot, attachments: checked });
        assertOpen();
        for (const item of copies) await store.save(item);
        await store.attachments.bulkAdd(rows);
        assertOpen();
      },
    );
    return { copiedPages: copies.length, copiedAttachments: rows.length };
  } finally {
    localKeys.clear();
  }
}

export async function publishHeldWorkspaceDrafts(params: RecoveryContext) {
  const { store, bundle, keys, workspaceId, assertOpen } = params;
  const workspace = (await cachedWorkspaceList(store)).find(
    (entry) => entry.id === workspaceId && entry.access,
  );
  if (!workspace || !workspaceAllowsWrites(workspace)) {
    throw new Error("このワークスペースへ下書きを再暗号化して送信できません");
  }
  const version = workspace.keyVersion ?? 1;
  const workspaceKey = requireValue(keys.get(workspace.id));
  const snapshot = await collectHeldDrafts(store, bundle, keys, workspace);
  const assets = await prepareHeldAssetsForPublish(keys, snapshot.attachments, {
    id: workspaceId,
    keyVersion: version,
    key: workspaceKey,
  });
  const items: EncryptedItem[] = [];
  for (const { item } of snapshot.drafts) {
    items.push(
      await encryptPage(
        workspaceKey,
        { id: item.id, vaultId: workspaceId, keyVersion: version, deleted: item.deleted },
        await readDraft(keys, item),
        item,
      ),
    );
  }
  await store.transaction(
    "rw",
    [store.items, store.queue, store.revisions, store.attachments, store.meta],
    async () => {
      await assertRecoverySnapshot(store, workspace, snapshot);
      assertOpen();
      for (const row of assets) {
        await store.attachments.put(row);
        await store.meta.delete(heldAttachmentKey(row.id));
      }
      for (const item of items) {
        await store.save(item);
        await store.revisions.update(item.revisionId, { draftKeyVersion: version });
      }
      assertOpen();
    },
  );
  return { publishedPages: items.length, publishedAttachments: assets.length };
}

export async function recoverHeldWorkspaceDrafts<T>(
  runtime: VaultRuntime,
  actions: Dependencies,
  workspaceId: string,
  recover: (context: RecoveryContext) => Promise<T>,
) {
  const store = runtime.requireStore();
  const epoch = runtime.generation;
  const accountEpoch = runtime.accountGeneration;
  const sessionEpoch = runtime.sessionGeneration;
  const bundle = requireValue(useVault.getState().bundle);
  const assertOpen = () => {
    actions.transition.assertOpenGeneration(epoch);
    if (runtime.accountGeneration !== accountEpoch || runtime.sessionGeneration !== sessionEpoch) {
      throw new Error("クラウドセッションが切り替わりました");
    }
  };
  window.dispatchEvent(new Event("veylo:flush"));
  const write = runtime.writes
    .catch(() => {})
    .then(() => {
      assertOpen();
      return recover({ store, bundle, keys: runtime.keys, workspaceId, assertOpen });
    });
  runtime.writes = write.then(
    () => {
      return;
    },
    () => {
      return;
    },
  );
  const result = await write;
  assertOpen();
  await actions.reading.refresh();
  actions.sync.syncInBackground();
  return result;
}
