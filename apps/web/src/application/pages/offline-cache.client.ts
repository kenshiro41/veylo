import * as v from "valibot";
import { navigationPrefix, openNavigation } from "@/application/sync/vault-stream.client";
import { isCloudAccount, useVault, type VaultRuntime } from "@/application/vault-state.client";
import { equalRecords, navigationEventSchema } from "@veylo/shared";
import { type LocalStore, type LocalItem } from "@veylo/storage";

function attachmentId(field: string, value: unknown) {
  if ((field !== "url" && field !== "href") || typeof value !== "string") return;
  return /^(?:veylo-file:|#file=)([0-9a-f-]{36})$/u.exec(value)?.[1];
}

export function attachmentIds(blocks: unknown[]) {
  const ids = new Set<string>();
  const pending = [...blocks];
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== "object") continue;
    for (const [field, child] of Object.entries(value)) {
      if (typeof child === "object" && child !== null) pending.push(child);
      const id = attachmentId(field, child);
      if (id) ids.add(id);
    }
  }
  return ids;
}

type Scope = { store: LocalStore; vaultId: string; assertCurrent: () => void };
type Entry = { id: string; bytes: number; reason?: string };

function editing(runtime: VaultRuntime, id: string) {
  return runtime.dirtyPages.has(id) || runtime.pendingPageEdits.has(id);
}

async function protection(
  runtime: VaultRuntime,
  scope: Scope,
  row: LocalItem,
  verified?: Map<string, unknown>,
) {
  const { store, vaultId } = scope;
  const { id, item, version } = row;
  if (editing(runtime, id)) return "未保存の変更があります";
  if (await store.queue.where("item.id").equals(id).count()) return "未送信の変更があります";
  if (await store.conflicts.get(id)) return "競合を解決してください";
  if (useVault.getState().selected === id) return "編集中のページです";
  const prefix = navigationPrefix(vaultId);
  const [nav, receipt, quarantine] = await store.meta.bulkGet([
    prefix + id,
    `body-receipt:${vaultId}:${id}`,
    `quarantine:${vaultId}:${id}`,
  ]);
  const event = v.safeParse(navigationEventSchema, nav?.value);
  if (
    !event.success ||
    event.output.page.id !== id ||
    event.output.page.vaultId !== vaultId ||
    event.output.page.deleted ||
    (event.output.version < version &&
      !equalRecords(event.output.page.navigation, item.navigation)) ||
    receipt ||
    quarantine ||
    (verified && !equalRecords(verified.get(id), nav?.value))
  ) {
    return "一覧の同期が必要です";
  }
  const revision = await store.revisions.get(item.revisionId);
  if (
    !version ||
    revision?.version !== version ||
    revision.itemId !== id ||
    !equalRecords(revision.item, item)
  ) {
    return "同期を確認できません";
  }
}

async function verifyNavigation(runtime: VaultRuntime, scope: Scope, ids: Set<string>) {
  const verified = new Map<string, unknown>();
  for (const id of ids) {
    scope.assertCurrent();
    const nav = await scope.store.meta.get(navigationPrefix(scope.vaultId) + id);
    const event = v.safeParse(navigationEventSchema, nav?.value);
    if (
      !event.success ||
      event.output.page.vaultId !== scope.vaultId ||
      event.output.page.id !== id
    ) {
      continue;
    }
    await openNavigation(runtime.keys, event.output.page);
    verified.set(id, nav?.value);
  }
  return verified;
}

function pageReferences(runtime: VaultRuntime, rows: LocalItem[]) {
  const refs = new Map<string, Set<string>>();
  for (const { id, item } of rows) {
    const loaded = runtime.loadedPages.get(id);
    if (loaded?.storedRevision === item.revisionId) refs.set(id, attachmentIds(loaded.item.blocks));
  }
  return refs;
}

async function inspectAssets(scope: Scope, refs: Map<string, Set<string>>) {
  const sizes = new Map<string, number>();
  const pending = new Set<string>();
  for (const ids of refs.values()) {
    for (const id of ids) {
      if (sizes.has(id)) continue;
      const row = await scope.store.attachments.get(id);
      if (!row || row.asset.id !== id || row.asset.vaultId !== scope.vaultId) continue;
      sizes.set(id, row.asset.content.data.length);
      if (row.uploaded !== 1) pending.add(id);
    }
  }
  return { sizes, pending };
}

async function removeEntries(
  runtime: VaultRuntime,
  scope: Scope,
  entries: Entry[],
  assets: Set<string>,
) {
  const { store, vaultId } = scope;
  const ids = new Set(entries.map((entry) => entry.id));
  if (assets.size && !(await store.conflictCountByVault(vaultId)) && !runtime.dirtyPages.size) {
    await store.attachments.bulkDelete([...assets]);
  }
  await store.items.bulkDelete([...ids]);
  scope.assertCurrent();
  if (
    ids.has(useVault.getState().selected ?? "") ||
    entries.some(({ id }) => editing(runtime, id))
  ) {
    throw new Error("ページが変更されました");
  }
}

async function cacheEntries(
  runtime: VaultRuntime,
  scope: Scope,
  rows: LocalItem[],
  context: {
    refs: Map<string, Set<string>>;
    sizes: Map<string, number>;
    pending: Set<string>;
    verified?: Map<string, unknown>;
    release?: Set<string>;
  },
) {
  const { refs, sizes, pending, verified, release } = context;
  const state = useVault.getState();
  const visible = new Set(state.items.map((item) => item.id));
  const entries: Entry[] = [];
  for (const row of rows) {
    const { id, item } = row;
    if (!visible.has(id) || item.deleted || item.id !== id || (release && !release.has(id))) {
      continue;
    }
    const assets = [...(refs.get(id) ?? [])];
    let reason = await protection(runtime, scope, row, verified);
    if (!isCloudAccount(state) || !refs.has(id)) reason ??= "同期を確認できません";
    if (assets.some((asset) => pending.has(asset))) reason ??= "未送信の添付があります";
    const bytes = assets.reduce(
      (sum, asset) => sum + (sizes.get(asset) ?? 0),
      item.content.data.length,
    );
    if (!release || !reason) entries.push({ id, bytes, reason });
  }
  return entries;
}

export async function offlineCache(runtime: VaultRuntime, scope: Scope, release?: Set<string>) {
  const { store, vaultId } = scope;
  scope.assertCurrent();
  const verified = release && (await verifyNavigation(runtime, scope, release));
  const tables = [
    store.items,
    store.meta,
    store.queue,
    store.conflicts,
    store.revisions,
    store.attachments,
  ];
  return store.transaction(release ? "rw" : "r", tables, async () => {
    scope.assertCurrent();
    const rows = await store.itemsByVault(vaultId);
    const refs = pageReferences(runtime, rows);
    const { sizes, pending } = await inspectAssets(scope, refs);
    const entries = await cacheEntries(runtime, scope, rows, {
      refs,
      sizes,
      pending,
      verified,
      release,
    });
    scope.assertCurrent();
    if (release && entries.length) {
      // Only matching vault assets whose every cached owner is being released are disposable.
      const assets = new Set(refs.size === rows.length ? sizes.keys() : []);
      const released = new Set(entries.map(({ id }) => id));
      for (const [id, references] of refs) {
        if (released.has(id)) continue;
        for (const asset of references) assets.delete(asset);
      }
      await removeEntries(runtime, scope, entries, assets);
    }
    return entries;
  });
}
