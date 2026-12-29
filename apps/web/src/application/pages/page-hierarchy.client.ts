import * as v from "valibot";
import {
  type PageEditStaging,
  type PendingPageEdit,
  type VaultTarget,
} from "@/application/pages/page-save.client";
import { type PageSession } from "@/application/pages/page-session.client";
import { type VaultReading } from "@/application/pages/vault-reading.client";
import { errorMessage } from "@/application/vault-error.client";
import { useVault, type VaultRuntime } from "@/application/vault-state.client";
import { createItem, assertParent, itemSchema, type Item } from "@veylo/core";
import { requireValue } from "@veylo/shared";

type Dependencies = {
  documents: Pick<PageSession, "markPageDirty">;
  reading: Pick<VaultReading, "ensurePageDocument">;
};

export function newSibling(parentId: string | null) {
  const siblings = useVault.getState().items.filter((page) => page.parentId === parentId);
  return {
    ...createItem(parentId),
    order: Math.max(-1, ...siblings.map((page) => page.order)) + 1,
  };
}

export function duplicateSelectedPage(runtime: VaultRuntime, id: string) {
  const state = useVault.getState();
  const page = runtime.pageDocuments.get(id);
  if (state.selected !== id || state.uncachedPages.has(id) || !page) {
    throw new Error("ページ本文を読み込んでから複製してください");
  }
  const source = requireValue(runtime.crdt).readPage(page);
  const suffix = "のコピー";
  const title = source.title.slice(0, 300 - suffix.length).replace(/[\uD800-\uDBFF]$/, "");
  return {
    ...newSibling(source.parentId),
    title: title + suffix,
    icon: source.icon,
    tags: source.tags,
    blocks: source.blocks,
  };
}

export function nextItemsList(items: Item[], item: Item, deleted: boolean) {
  if (deleted) return items.filter((entry) => entry.id !== item.id);
  const exists = items.some((entry) => entry.id === item.id);
  return exists ? items.map((entry) => (entry.id === item.id ? item : entry)) : [...items, item];
}

export function prepareSaveItem(item: Item, deleted: boolean, items: Item[]) {
  const parsed = v.safeParse(itemSchema, structuredClone(item));
  if (!parsed.success) {
    throw new Error(errorMessage(new v.ValiError(parsed.issues)));
  }
  if (!deleted) assertParent(parsed.output, items);
  return parsed.output;
}

export function removalChanges(id: string) {
  const { items, uncachedPages } = useVault.getState();
  const parent = items.find((page) => page.id === id);
  if (!parent) throw new Error("ページが見つかりません");
  const children = items.filter((page) => page.parentId === id);
  if (uncachedPages.has(id) || children.some((page) => uncachedPages.has(page.id))) {
    throw new Error("ページ本文を読み込んでから操作してください");
  }
  const changes = children.map((child) =>
    prepareSaveItem({ ...child, parentId: parent.parentId }, false, items),
  );
  changes.push(prepareSaveItem(parent, true, items));
  return changes;
}

export function stageHierarchy(
  actions: Dependencies,
  staging: PageEditStaging,
  scope: { vault: VaultTarget; assertScope: () => void },
  { changes, deletedId }: { changes: Item[]; deletedId?: string },
) {
  const { items } = useVault.getState();
  const previous = new Map(items.map((page) => [page.id, page]));
  const replacements = new Map(changes.map((page) => [page.id, page]));
  const removal = deletedId && changes.length > 1 ? new Set(replacements.keys()) : undefined;
  const entries = changes.map((item) => {
    const sequence = actions.documents.markPageDirty(item.id);
    const staged = staging.stage(
      {
        item,
        removal,
        previous: previous.get(item.id),
        deleted: item.id === deletedId,
        mode: "edit",
      },
      scope.vault,
      () => actions.reading.ensurePageDocument(item.id),
      scope.assertScope,
    );
    return { ...staged, sequence };
  });
  const next = items
    .filter((page) => page.id !== deletedId)
    .map((page) => replacements.get(page.id) ?? page);
  useVault.setState({ items: next, ...(deletedId ? { selected: next.at(0)?.id ?? null } : {}) });
  return entries;
}

// Subsequent edits inherit staged reparenting until the whole deletion commits.
export function assertCompleteRemovals(
  entries: Pick<PendingPageEdit, "removal">[],
  sources: { value: { id: string } }[],
) {
  const removals = new Set(entries.map((entry) => entry.removal));
  for (const removal of removals) {
    if (!removal?.size) continue;
    const ids = new Set(sources.map((source) => source.value.id));
    if ([...removal].some((id) => !ids.has(id))) {
      throw new Error("ページの削除を保存できていません。保存を再試行してください");
    }
  }
}
