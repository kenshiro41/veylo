import * as v from "valibot";
import { type PageDocument } from "@/application/pages/page-crdt.client";
import { openNavigation } from "@/application/sync/vault-stream.client";
import {
  type VaultRuntime,
  type VaultState,
  isWorkspaceReadOnly,
  useVault,
} from "@/application/vault-state.client";
import { type Item } from "@veylo/core";
import { type Unlocked } from "@veylo/crypto";
import { type NavigationEvent, navigationEventSchema, requireValue } from "@veylo/shared";
import { type LocalItem, type LocalStore } from "@veylo/storage";

export const MAX_IDLE_PAGE_DOCUMENTS = 8;

export function navigationFingerprint(page: NavigationEvent["page"]) {
  return `${page.navigation.iv}:${page.navigation.data}`;
}

export function touchPageDocument(runtime: VaultRuntime, id: string, page: PageDocument) {
  runtime.pageDocuments.delete(id);
  runtime.pageDocuments.set(id, page);
}

export function isLoadedVaultScope(
  runtime: VaultRuntime,
  vaultId: string,
  epoch: number,
  accountEpoch: number,
) {
  return (
    runtime.loadedVaultId === vaultId &&
    runtime.loadedGeneration === epoch &&
    runtime.loadedAccountGeneration === accountEpoch
  );
}

export async function evictIdleDocuments(
  runtime: VaultRuntime,
  store: LocalStore,
  vaultId: string,
  scope: { epoch: number; accountEpoch: number },
) {
  if (runtime.pageDocuments.size <= MAX_IDLE_PAGE_DOCUMENTS) return;
  const conflicts = await store.conflictsByVault(vaultId);
  if (scope.epoch !== runtime.generation || scope.accountEpoch !== runtime.accountGeneration)
    return;
  const selected = useVault.getState().selected;
  const conflicted = new Set(conflicts.map((conflict) => conflict.id));
  const idleIds = [...runtime.pageDocuments.keys()].filter(
    (id) => id !== selected && !runtime.dirtyPages.has(id) && !conflicted.has(id),
  );
  let excess = idleIds.length - MAX_IDLE_PAGE_DOCUMENTS;
  for (const id of idleIds) {
    if (excess <= 0) break;
    runtime.pageDocuments.get(id)?.doc.destroy();
    runtime.pageDocuments.delete(id);
    excess--;
  }
}

export async function resolveVisibleRow(
  store: LocalStore,
  row: LocalItem,
  options: {
    state: Pick<VaultState, "workspaceId" | "workspaces">;
    vaultId: string;
    pendingIds?: ReadonlySet<string>;
  },
): Promise<LocalItem | undefined> {
  const { state, vaultId, pendingIds } = options;
  if (!isWorkspaceReadOnly(state) || row.item.vaultId !== state.workspaceId) return row;
  const isPending = pendingIds
    ? pendingIds.has(row.id)
    : (await store.queue.where("item.id").equals(row.id).count()) > 0;
  if (!isPending) return row;
  // Keep drafts in the outbox while presenting the latest confirmed snapshot to viewers.
  const revisions = await store.revisions
    .where("itemId")
    .equals(row.id)
    .filter((revision) => revision.version !== undefined && revision.item.vaultId === vaultId)
    .sortBy("version");
  const confirmed = revisions.at(-1);
  if (confirmed?.version !== undefined)
    return {
      id: row.id,
      item: confirmed.item,
      version: confirmed.version,
      localOrder: row.localOrder,
    };
}

export function sameItemShape(previous: Item | undefined, next: Item | undefined) {
  if (previous === next) return true;
  if (!previous || !next) return false;
  return JSON.stringify(previous) === JSON.stringify(next);
}

export function hierarchyFieldsChanged(previous: Item | undefined, next: Item | undefined) {
  if (!previous || !next) return previous !== next;
  return previous.parentId !== next.parentId || previous.order !== next.order;
}

export function sameStringSet(a: ReadonlySet<string>, b: ReadonlySet<string>) {
  if (a.size !== b.size) return false;
  for (const entry of a) {
    if (!b.has(entry)) return false;
  }
  return true;
}

export async function resolveNavigationEntry(
  runtime: VaultRuntime,
  event: NavigationEvent,
  keys: Unlocked,
): Promise<Omit<Item, "blocks">> {
  const cached = runtime.loadedNavigation.get(event.page.id);
  const fingerprint = navigationFingerprint(event.page);
  if (
    cached &&
    cached.version === event.version &&
    cached.keyVersion === event.page.keyVersion &&
    cached.deleted === event.page.deleted &&
    cached.fingerprint === fingerprint
  ) {
    return cached.metadata;
  }
  const metadata = await openNavigation(keys, event.page);
  runtime.loadedNavigation.set(event.page.id, {
    version: event.version,
    keyVersion: event.page.keyVersion,
    deleted: event.page.deleted,
    fingerprint,
    metadata,
  });
  return metadata;
}

function isNavigationAhead(
  runtime: VaultRuntime,
  event: NavigationEvent,
  pendingIds: ReadonlySet<string>,
  readOnly: boolean,
) {
  const id = event.page.id;
  if (!readOnly && pendingIds.has(id)) return false;
  if (runtime.dirtyPages.has(id)) return false;
  return (runtime.loadedPages.get(id)?.version ?? 0) < event.version;
}

export async function projectIncrementalNavigation(params: {
  runtime: VaultRuntime;
  vaultId: string;
  base: Item | undefined;
  navValue: unknown;
  pendingIds: ReadonlySet<string>;
  readOnly: boolean;
  keys: Unlocked;
}): Promise<{ item: Item | undefined; uncached: boolean }> {
  const { runtime, vaultId, base, navValue, pendingIds, readOnly, keys } = params;
  if (navValue === undefined) return { item: base, uncached: false };
  const event = v.parse(navigationEventSchema, navValue);
  if (event.page.vaultId !== vaultId) throw new Error("不正な保管庫のページ一覧です");
  if (!isNavigationAhead(runtime, event, pendingIds, readOnly))
    return { item: base, uncached: false };
  const metadata = await resolveNavigationEntry(runtime, event, keys);
  if (event.page.deleted) return { item: undefined, uncached: false };
  return {
    item: { ...metadata, blocks: base?.blocks ?? [] },
    uncached: !base,
  };
}

export function readDisplayedBase(runtime: VaultRuntime, id: string): Item | undefined {
  const page = runtime.pageDocuments.get(id);
  if (page && !requireValue(runtime.crdt).pageDeleted(page)) {
    return requireValue(runtime.crdt).readPage(page);
  }
  if (page) return undefined;
  const loaded = runtime.loadedPages.get(id);
  return loaded && !loaded.deleted ? loaded.item : undefined;
}

export function syncLoadedFromDoc(
  runtime: VaultRuntime,
  page: PageDocument,
  version: number,
  localSequence?: number,
) {
  const crdt = requireValue(runtime.crdt);
  runtime.loadedPages.set(page.id, {
    item: crdt.readPage(page),
    storedRevision: page.storedRevision ?? page.base,
    version,
    deleted: crdt.pageDeleted(page),
    ...(localSequence !== undefined ? { localSequence } : {}),
  });
}

export function hasNewerLocalEdit(runtime: VaultRuntime, id: string, readSeq: number) {
  const sequence = runtime.loadedPages.get(id)?.localSequence;
  return sequence !== undefined && sequence > readSeq;
}
