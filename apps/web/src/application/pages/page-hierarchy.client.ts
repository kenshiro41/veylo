import * as v from "valibot";
import {
  type PageEditStaging,
  type persistEditedPages,
  type PendingPageEdit,
  type VaultTarget,
} from "@/application/pages/page-save.client";
import { type PageSession } from "@/application/pages/page-session.client";
import {
  cloneStandardTemplateBlocks,
  findStandardTemplate,
  type StandardTemplateId,
} from "@/application/pages/standard-templates";
import { type VaultReading } from "@/application/pages/vault-reading.client";
import type { VaultPagesDependencies } from "@/application/vault-dependencies.client";
import { errorMessage } from "@/application/vault-error.client";
import {
  assertWorkspaceWritable,
  useVault,
  type VaultRuntime,
} from "@/application/vault-state.client";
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

export function newStandardTemplatePage(
  templateId: StandardTemplateId,
  parentId: string | null = null,
): Item {
  const template = findStandardTemplate(templateId);
  if (!template) throw new Error("テンプレートが見つかりません");
  return {
    ...newSibling(parentId),
    title: template.title,
    icon: template.icon,
    blocks: cloneStandardTemplateBlocks(template),
  };
}

export function copyPage(
  runtime: VaultRuntime,
  id: string,
  mode: "sibling" | "child" | "saveTemplate" | "useTemplate",
  templateParentId: string | null = null,
) {
  const state = useVault.getState();
  const page = runtime.pageDocuments.get(id);
  if ((mode === "saveTemplate" && state.selected !== id) || state.uncachedPages.has(id) || !page) {
    throw new Error("ページ本文を読み込んでから複製してください");
  }
  const source = requireValue(runtime.crdt).readPage(page);
  if (mode === "useTemplate" && !source.template) throw new Error("テンプレートが見つかりません");
  const suffix = mode === "sibling" || mode === "child" ? "のコピー" : "";
  const title = source.title.slice(0, 300 - suffix.length).replace(/[\uD800-\uDBFF]$/, "");
  return {
    ...newSibling(mode === "child" ? id : mode === "sibling" ? source.parentId : templateParentId),
    ...(mode === "saveTemplate" ? { template: true as const } : {}),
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

export function tagChanges(pages: Item[], source: string, replacement: string | null) {
  const { items, uncachedPages } = useVault.getState();
  const name = replacement?.trim();
  if (replacement !== null && (!name || name.includes(",") || name === source)) {
    throw new Error("別のタグ名を1つ入力してください");
  }
  return pages.map((page) => {
    if (uncachedPages.has(page.id)) throw new Error("ページ本文を読み込んでから操作してください");
    const tags = page.tags.filter((tag) => tag !== source);
    if (name && !tags.includes(name)) tags.splice(page.tags.indexOf(source), 0, name);
    return prepareSaveItem({ ...page, tags }, false, items);
  });
}

export function stagePages(
  actions: Dependencies,
  staging: PageEditStaging,
  scope: { vault: VaultTarget; assertScope: () => void },
  { changes, deletedId }: { changes: Item[]; deletedId?: string },
) {
  const { items, selected } = useVault.getState();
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
  const keepSelected = Boolean(
    selected && selected !== deletedId && next.some((page) => page.id === selected),
  );
  useVault.setState({
    items: next,
    ...(deletedId && !keepSelected ? { selected: next.at(0)?.id ?? null } : {}),
  });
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

export async function afterPageFlush(
  runtime: VaultRuntime,
  actions: VaultPagesDependencies,
  { id, loadBody }: { id: string; loadBody?: boolean },
  apply: () => Promise<void>,
) {
  assertWorkspaceWritable();
  const state = useVault.getState();
  const { generation, accountGeneration, lockGeneration } = runtime;
  if (state.phase !== "open" || !state.items.some((page) => page.id === id)) {
    throw new Error("ページが見つかりません");
  }
  const assertScope = () => {
    actions.transition.assertOpenGeneration(generation);
    actions.transition.assertNotLocked(lockGeneration);
    if (runtime.accountGeneration !== accountGeneration) {
      throw new Error("保管庫はロックされています");
    }
  };
  await runtime.flushWrites();
  assertScope();
  if (loadBody) {
    await actions.sync.hydratePages([id]);
    assertScope();
    await actions.reading.ensurePageDocument(id);
    assertScope();
  }
  if (runtime.changingWorkspace) throw new Error("ワークスペースの処理中です");
  assertWorkspaceWritable();
  const current = useVault.getState();
  if (
    current.accountId !== state.accountId ||
    current.workspaceId !== state.workspaceId ||
    current.selected !== state.selected ||
    !current.items.some((page) => page.id === id)
  ) {
    throw new Error("対象のページが変更されました");
  }
  actions.documents.assertSaved();
  return apply();
}

export type WriteScope = Parameters<typeof persistEditedPages>[0] & {
  epoch: number;
  accountEpoch: number;
};

export async function afterPagesFlush<T>(
  runtime: VaultRuntime,
  actions: VaultPagesDependencies,
  matches: (page: Item) => boolean,
  apply: (scope: WriteScope) => Promise<T>,
) {
  assertWorkspaceWritable();
  const { generation: epoch, accountGeneration: accountEpoch, lockGeneration } = runtime;
  const vault = actions.scope.notesVault();
  const state = useVault.getState();
  if (!vault || state.phase !== "open") throw new Error("保管庫はロックされています");
  await runtime.flushWrites();
  const assertScope = () => {
    actions.transition.assertOpenGeneration(epoch);
    if (runtime.accountGeneration !== accountEpoch) throw new Error("保管庫はロックされています");
  };
  const assertTarget = () => {
    assertScope();
    actions.transition.assertNotLocked(lockGeneration);
    assertWorkspaceWritable();
    if (
      runtime.changingWorkspace ||
      useVault.getState().workspaceId !== state.workspaceId ||
      actions.scope.notesVault()?.id !== vault.id
    ) {
      throw new Error("保管庫が変更されました");
    }
  };
  assertTarget();
  const targets = useVault.getState().items.filter(matches);
  await actions.sync.hydratePages(targets.map((page) => page.id));
  assertTarget();
  actions.documents.assertSaved();

  const store = runtime.requireStore();
  const key = requireValue(runtime.keys.get(vault.id));
  return apply({ runtime, store, key, vault, assertScope, epoch, accountEpoch });
}
