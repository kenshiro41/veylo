import * as v from "valibot";
import {
  hasNewerLocalEdit,
  hierarchyFieldsChanged,
  projectIncrementalNavigation,
  readDisplayedBase,
  resolveNavigationEntry,
  resolveVisibleRow,
  sameItemShape,
  sameStringSet,
} from "@/application/pages/page-documents.client";
import { navigationPrefix } from "@/application/sync/vault-stream.client";
import { isWorkspaceReadOnly, type VaultRuntime, useVault } from "@/application/vault-state.client";
import { pageHierarchy, type Item } from "@veylo/core";
import { type Unlocked } from "@veylo/crypto";
import { navigationEventSchema } from "@veylo/shared";
import { type LocalItem, type LocalStore } from "@veylo/storage";

const set = useVault.setState;

export type ReadScope = {
  epoch: number;
  accountEpoch: number;
  currentKeys: Unlocked;
  readSeq: number;
};

type RefreshDeps = {
  runtime: VaultRuntime;
  isStaleRead: (epoch: number, accountEpoch: number) => boolean;
  assertKnownVaultId: (vaultId: string, keys: Unlocked) => void;
  refreshPage: (row: LocalItem, epoch: number, keys: Unlocked, readSeq: number) => Promise<void>;
  ensurePageDocument: (id: string) => Promise<unknown>;
  awaitPendingCounts: () => Promise<{ pending: number; conflicts: number }>;
};

export async function navigationAhead(runtime: VaultRuntime, store: LocalStore, vaultId: string) {
  const updates = await store.meta.where("key").startsWith(navigationPrefix(vaultId)).toArray();
  if (!updates.length) return [];
  const pending = isWorkspaceReadOnly(useVault.getState())
    ? new Set<string>()
    : new Set((await store.queueByVault(vaultId)).map(({ item }) => item.id));
  return updates
    .map((row) => v.parse(navigationEventSchema, row.value))
    .filter(({ page, version }) => {
      if (page.vaultId !== vaultId) throw new Error("不正な保管庫のページ一覧です");
      return (
        !pending.has(page.id) &&
        !runtime.dirtyPages.has(page.id) &&
        (runtime.loadedPages.get(page.id)?.version ?? 0) < version
      );
    });
}

async function projectNavigation(
  runtime: VaultRuntime,
  target: { store: LocalStore; vaultId?: string },
  items: Item[],
  keys: Unlocked,
) {
  const uncachedPages = new Set<string>();
  if (!target.vaultId) return { items, uncachedPages };
  const updates = await navigationAhead(runtime, target.store, target.vaultId);
  const displayed = new Map(items.map((item) => [item.id, item]));
  for (const event of updates) {
    const metadata = await resolveNavigationEntry(runtime, event, keys);
    if (event.page.deleted) {
      displayed.delete(event.page.id);
      continue;
    }
    const cached = displayed.get(event.page.id);
    if (!cached) uncachedPages.add(event.page.id);
    displayed.set(event.page.id, { ...metadata, blocks: cached?.blocks ?? [] });
  }
  return { items: [...displayed.values()], uncachedPages };
}

async function visibleVaultRows(store: LocalStore, vaultId: string): Promise<LocalItem[]> {
  const state = useVault.getState();
  const rows = await store.itemsByVault(vaultId);
  if (!isWorkspaceReadOnly(state)) return rows;
  const pending = new Set((await store.queueByVault(vaultId)).map(({ item }) => item.id));
  const visible = await Promise.all(
    rows.map((row) => resolveVisibleRow(store, row, { state, vaultId, pendingIds: pending })),
  );
  return visible.filter((row): row is LocalItem => row !== undefined);
}

async function loadVaultRows(
  deps: RefreshDeps,
  store: LocalStore,
  vaultId: string | undefined,
  scope: ReadScope,
) {
  for (const storedVaultId of await store.itemVaultIds()) {
    deps.assertKnownVaultId(storedVaultId, scope.currentKeys);
  }
  if (deps.isStaleRead(scope.epoch, scope.accountEpoch)) return;
  const rows = vaultId ? await visibleVaultRows(store, vaultId) : [];
  const rowIds = new Set(rows.map((row) => row.id));
  for (const row of rows) {
    if (deps.isStaleRead(scope.epoch, scope.accountEpoch)) return;
    await deps.refreshPage(row, scope.epoch, scope.currentKeys, scope.readSeq);
  }
  for (const id of deps.runtime.loadedPages.keys()) {
    if (!rowIds.has(id) && !hasNewerLocalEdit(deps.runtime, id, scope.readSeq)) {
      deps.runtime.loadedPages.delete(id);
    }
  }
  return rowIds;
}

async function ensureSelected(
  deps: RefreshDeps,
  nextSelected: string | null,
  uncached: Set<string>,
) {
  if (
    !nextSelected ||
    uncached.has(nextSelected) ||
    !deps.runtime.displayedItems.has(nextSelected) ||
    deps.runtime.pageDocuments.has(nextSelected)
  ) {
    return;
  }
  await deps.ensurePageDocument(nextSelected);
}

const pickSelected = (ordered: Item[]) => useVault.getState().selected ?? ordered.at(0)?.id ?? null;

export async function runFullRefresh(
  deps: RefreshDeps,
  target: { store: LocalStore; vaultId?: string; scope: ReadScope },
  readBase: (id: string) => Item | undefined,
) {
  const { store, vaultId, scope } = target;
  const rowIds = await loadVaultRows(deps, store, vaultId, scope);
  if (!rowIds) return;
  const { pending, conflicts } = await deps.awaitPendingCounts();
  if (deps.isStaleRead(scope.epoch, scope.accountEpoch)) return;
  const ids = new Set([
    ...rowIds,
    ...deps.runtime.pageDocuments.keys(),
    ...deps.runtime.loadedPages.keys(),
  ]);
  const items = [...ids].flatMap((id) => {
    const item = readBase(id);
    return item ? [item] : [];
  });
  const displayed = await projectNavigation(
    deps.runtime,
    { store, vaultId },
    items,
    scope.currentKeys,
  );
  if (deps.isStaleRead(scope.epoch, scope.accountEpoch)) return;
  deps.runtime.displayedItems = new Map(displayed.items.map((item) => [item.id, item]));
  deps.runtime.pageSearchIndex.prune(deps.runtime.displayedItems);
  deps.runtime.pageBacklinkIndex.prune(deps.runtime.displayedItems);
  deps.runtime.loadedVaultId = vaultId ?? null;
  deps.runtime.loadedGeneration = scope.epoch;
  deps.runtime.loadedAccountGeneration = scope.accountEpoch;
  const ordered = pageHierarchy(displayed.items);
  if (vaultId) await ensureSelected(deps, pickSelected(ordered), displayed.uncachedPages);
  if (deps.isStaleRead(scope.epoch, scope.accountEpoch)) return;
  set({
    items: ordered,
    uncachedPages: displayed.uncachedPages,
    selected: pickSelected(ordered),
    pending,
    conflicts,
  });
}

async function pendingIdsForIncremental(
  store: LocalStore,
  vaultId: string,
  rawRows: (LocalItem | undefined)[],
  navRows: ({ key: string; value: unknown } | undefined)[],
) {
  const readOnly = isWorkspaceReadOnly(useVault.getState());
  const needed = readOnly
    ? rawRows.some((row) => row?.item.vaultId === vaultId)
    : navRows.some(Boolean);
  if (!needed) return new Set<string>();
  return new Set((await store.queueByVault(vaultId)).map(({ item }) => item.id));
}

async function refreshIncrementalRow(
  deps: RefreshDeps,
  id: string,
  rawRow: LocalItem | undefined,
  context: {
    store: LocalStore;
    vaultId: string;
    pendingIds: ReadonlySet<string>;
    scope: ReadScope;
  },
) {
  const { store, vaultId, pendingIds, scope } = context;
  if (rawRow && rawRow.item.vaultId !== vaultId) {
    deps.assertKnownVaultId(rawRow.item.vaultId, scope.currentKeys);
  }
  const row =
    rawRow && rawRow.item.vaultId === vaultId
      ? await resolveVisibleRow(store, rawRow, { state: useVault.getState(), vaultId, pendingIds })
      : undefined;
  if (deps.isStaleRead(scope.epoch, scope.accountEpoch)) return false;
  if (row) await deps.refreshPage(row, scope.epoch, scope.currentKeys, scope.readSeq);
  else if (!hasNewerLocalEdit(deps.runtime, id, scope.readSeq)) deps.runtime.loadedPages.delete(id);
  return true;
}

type IncrementalChanges = {
  itemsChanged: boolean;
  hierarchyChanged: boolean;
  updatedMap: Map<string, Item>;
  uncachedChanges: Map<string, boolean>;
};

function recordProjectedChange(
  runtime: VaultRuntime,
  id: string,
  projected: { item: Item | undefined; uncached: boolean },
  changes: IncrementalChanges,
) {
  const prevItem = runtime.displayedItems.get(id);
  if (!sameItemShape(prevItem, projected.item)) {
    changes.itemsChanged = true;
    if (hierarchyFieldsChanged(prevItem, projected.item)) changes.hierarchyChanged = true;
    if (projected.item) changes.updatedMap.set(id, projected.item);
  }
  if (projected.item) {
    runtime.displayedItems.set(id, projected.item);
  } else {
    runtime.displayedItems.delete(id);
    runtime.pageSearchIndex.delete(id);
    runtime.pageBacklinkIndex.delete(id);
  }
  changes.uncachedChanges.set(id, projected.uncached);
}

async function applyIncrementalIds(
  deps: RefreshDeps,
  params: {
    store: LocalStore;
    vaultId: string;
    ids: string[];
    rawRows: (LocalItem | undefined)[];
    navRows: ({ key: string; value: unknown } | undefined)[];
    pendingIds: ReadonlySet<string>;
    readOnly: boolean;
  },
  scope: ReadScope,
) {
  const { store, vaultId, ids, rawRows, navRows, pendingIds, readOnly } = params;
  const changes: IncrementalChanges = {
    itemsChanged: false,
    hierarchyChanged: false,
    updatedMap: new Map<string, Item>(),
    uncachedChanges: new Map<string, boolean>(),
  };
  for (let index = 0; index < ids.length; index++) {
    const id = ids[index];
    const ok = await refreshIncrementalRow(deps, id, rawRows[index], {
      store,
      vaultId,
      pendingIds,
      scope,
    });
    if (!ok) return;
    const projected = await projectIncrementalNavigation({
      runtime: deps.runtime,
      vaultId,
      base: readDisplayedBase(deps.runtime, id),
      navValue: navRows[index]?.value,
      pendingIds,
      readOnly,
      keys: scope.currentKeys,
    });
    if (hasNewerLocalEdit(deps.runtime, id, scope.readSeq)) continue;
    recordProjectedChange(deps.runtime, id, projected, changes);
  }
  return changes;
}

function applyUncachedChanges(
  current: ReadonlySet<string>,
  changes: Map<string, boolean>,
  runtime: VaultRuntime,
  readSeq: number,
) {
  const next = new Set(current);
  for (const [id, uncached] of changes) {
    if (hasNewerLocalEdit(runtime, id, readSeq)) continue;
    if (uncached) next.add(id);
    else next.delete(id);
  }
  return next;
}

function nextIncrementalItems(
  runtime: VaultRuntime,
  currentItems: Item[],
  changes: { itemsChanged: boolean; hierarchyChanged: boolean; updatedMap: Map<string, Item> },
  readSeq: number,
) {
  if (!changes.itemsChanged) return currentItems;
  if (changes.hierarchyChanged) return pageHierarchy([...runtime.displayedItems.values()]);
  return currentItems.map((item) =>
    hasNewerLocalEdit(runtime, item.id, readSeq) ? item : (changes.updatedMap.get(item.id) ?? item),
  );
}

function commitIncrementalState(
  runtime: VaultRuntime,
  changes: IncrementalChanges,
  counts: { readSeq: number; pending: number; conflicts: number },
) {
  const state = useVault.getState();
  const nextUncached = applyUncachedChanges(
    state.uncachedPages,
    changes.uncachedChanges,
    runtime,
    counts.readSeq,
  );
  const selected = state.selected ?? runtime.displayedItems.values().next().value?.id ?? null;
  const uncachedChanged = !sameStringSet(state.uncachedPages, nextUncached);
  if (changes.itemsChanged || uncachedChanged || selected !== state.selected) {
    set({
      items: nextIncrementalItems(runtime, state.items, changes, counts.readSeq),
      ...(uncachedChanged ? { uncachedPages: nextUncached } : {}),
      selected,
      pending: counts.pending,
      conflicts: counts.conflicts,
    });
    return;
  }
  if (counts.pending !== state.pending || counts.conflicts !== state.conflicts) {
    set({ pending: counts.pending, conflicts: counts.conflicts });
  }
}

async function refreshCountsOnly(deps: RefreshDeps, scope: ReadScope) {
  const { pending, conflicts } = await deps.awaitPendingCounts();
  if (deps.isStaleRead(scope.epoch, scope.accountEpoch)) return;
  const state = useVault.getState();
  if (pending !== state.pending || conflicts !== state.conflicts) set({ pending, conflicts });
}

async function fetchIncrementalInputs(
  deps: RefreshDeps,
  target: { store: LocalStore; vaultId: string; scope: ReadScope },
  ids: string[],
) {
  const { store, vaultId, scope } = target;
  const [rawRows, navRows] = await Promise.all([
    store.itemsByIds(ids),
    store.meta.bulkGet(ids.map((id) => `${navigationPrefix(vaultId)}${id}`)),
  ]);
  if (deps.isStaleRead(scope.epoch, scope.accountEpoch)) return;
  const pendingIds = await pendingIdsForIncremental(store, vaultId, rawRows, navRows);
  if (deps.isStaleRead(scope.epoch, scope.accountEpoch)) return;
  return { rawRows, navRows, pendingIds };
}

export async function runIncrementalRefresh(
  deps: RefreshDeps,
  target: { store: LocalStore; vaultId: string; scope: ReadScope },
  ids: string[],
) {
  const { scope } = target;
  if (!ids.length) {
    await refreshCountsOnly(deps, scope);
    return;
  }
  const inputs = await fetchIncrementalInputs(deps, target, ids);
  if (!inputs) return;
  const changes = await applyIncrementalIds(
    deps,
    {
      store: target.store,
      vaultId: target.vaultId,
      ids,
      ...inputs,
      readOnly: isWorkspaceReadOnly(useVault.getState()),
    },
    scope,
  );
  if (!changes || deps.isStaleRead(scope.epoch, scope.accountEpoch)) return;
  const selected =
    useVault.getState().selected ?? deps.runtime.displayedItems.values().next().value?.id ?? null;
  await ensureSelected(
    deps,
    selected,
    applyUncachedChanges(
      useVault.getState().uncachedPages,
      changes.uncachedChanges,
      deps.runtime,
      scope.readSeq,
    ),
  );
  const { pending, conflicts } = await deps.awaitPendingCounts();
  if (deps.isStaleRead(scope.epoch, scope.accountEpoch)) return;
  commitIncrementalState(deps.runtime, changes, {
    readSeq: scope.readSeq,
    pending,
    conflicts,
  });
}
