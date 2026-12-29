import { persistNotionImport } from "@/application/notion-import/notion-import-storage.client";
import { type NotionImport } from "@/application/notion-import/notion-import.client";
import { type PageDocument } from "@/application/pages/page-crdt.client";
import {
  assertCompleteRemovals,
  nextItemsList,
  prepareSaveItem,
  removalChanges,
  stageHierarchy,
} from "@/application/pages/page-hierarchy.client";
import { refreshPendingCount } from "@/application/pages/page-pending-counts.client";
import {
  awaitSettledWrites,
  captureEditor,
  finishReadOnlyRetry,
  PageEditStaging,
  persistEditedPages,
  resolveStagedWriteTarget,
  type SaveMode,
} from "@/application/pages/page-save.client";
import { type VaultPagesDependencies } from "@/application/vault-dependencies.client";
import {
  type VaultRuntime,
  useVault,
  assertWorkspaceWritable,
  isWorkspaceReadOnly,
} from "@/application/vault-state.client";
import { createItem, reorderPages, type Item } from "@veylo/core";
import { requireValue } from "@veylo/shared";

const set = useVault.setState;
type PageChanges = Partial<Omit<Item, "id" | "kind">>;
type StagedWrite = Pick<ReturnType<PageEditStaging["stage"]>, "ready" | "release" | "removal"> & {
  sequence: number;
};
type WriteScope = Parameters<typeof persistEditedPages>[0] & {
  epoch: number;
  accountEpoch: number;
};
export class VaultPages {
  private staging: PageEditStaging;

  constructor(
    private runtime: VaultRuntime,
    private actions: VaultPagesDependencies,
  ) {
    this.staging = new PageEditStaging(runtime);
  }
  private assertWriteGeneration(epoch: number, accountEpoch: number, mode: SaveMode = "edit") {
    this.actions.transition.assertOpenGeneration(epoch);
    if (accountEpoch !== this.runtime.accountGeneration) {
      throw new Error("保管庫はロックされています");
    }
    if (typeof mode === "object" && this.runtime.pageDocuments.get(mode.id)?.doc !== mode.doc) {
      throw new Error("対象のページが変更されました");
    }
  }
  private handleWriteFailure(epoch: number, accountEpoch: number, error: unknown) {
    if (
      !this.actions.transition.isOpenGeneration(epoch) ||
      accountEpoch !== this.runtime.accountGeneration
    ) {
      return;
    }
    this.actions.documents.failedSave(error);
  }
  private rejectBeforeWrite(id: string, error: unknown) {
    // Editor edits are dirty before submission; preflight failures must be visible too.
    if (this.runtime.dirtyPages.has(id)) {
      this.handleWriteFailure(this.runtime.generation, this.runtime.accountGeneration, error);
    }
    return Promise.reject(error);
  }

  private async afterLocalWrite(vaultId: string, epoch: number, accountEpoch: number) {
    await this.actions.reading.evictIdlePageDocuments(vaultId, { epoch, accountEpoch });
    if (
      !this.runtime.locking &&
      !isWorkspaceReadOnly(useVault.getState()) &&
      this.runtime.socket &&
      navigator.onLine
    ) {
      this.actions.sync.syncInBackground({ work: { push: true } });
    }
  }

  private enqueueStagedWrites(
    scope: WriteScope,
    entries: StagedWrite[],
    options: { pageSave: boolean; beforePersist?: () => void },
  ) {
    const { epoch, accountEpoch, assertScope, vault } = scope;
    const write = this.runtime.writes
      .catch(() => {})
      .then(async () => {
        assertScope();
        const sources = await Promise.all(entries.map(({ ready }) => ready));
        assertScope();
        assertCompleteRemovals(entries, sources);
        options.beforePersist?.();
        const persisted = await persistEditedPages(scope, sources);
        persisted.forEach(({ item, encrypted, deleted }, index) => {
          const { sequence } = entries[index];
          this.actions.reading.recordLocalSave(item, encrypted, deleted, sequence);
          if (this.runtime.dirtyPages.get(item.id) === sequence) {
            set({ items: nextItemsList(useVault.getState().items, item, deleted) });
          }
        });
        entries.forEach((entry) => entry.release());
        await refreshPendingCount(this.runtime, this.actions, epoch, accountEpoch);
        persisted.forEach(({ item }, index) =>
          this.actions.documents.savedPage(item.id, entries[index].sequence),
        );
        return this.afterLocalWrite(vault.id, epoch, accountEpoch);
      });
    if (options.pageSave) this.runtime.pendingPageSave = write;
    this.runtime.writes = write;
    write.catch((error: unknown) => this.handleWriteFailure(epoch, accountEpoch, error));
    return write;
  }

  private saveItem = (item: Item, deleted: boolean, select: boolean, mode: SaveMode = "edit") => {
    assertWorkspaceWritable();
    const state = useVault.getState();
    if (state.uncachedPages.has(item.id)) {
      return this.rejectBeforeWrite(
        item.id,
        new Error("ページ本文を読み込んでから編集してください"),
      );
    }
    const vault = this.actions.scope.notesVault();
    const key = vault && this.runtime.keys.get(vault.id);
    const epoch = this.runtime.generation;
    if (!key || state.phase !== "open") {
      return this.rejectBeforeWrite(item.id, new Error("保管庫はロックされています"));
    }
    const store = this.runtime.requireStore();
    const accountEpoch = this.runtime.accountGeneration;
    const currentItem = prepareSaveItem(item, deleted, state.items);
    const previous = state.items.find((page) => page.id === currentItem.id);
    const sequence = this.actions.documents.markPageDirty(currentItem.id);
    // add() owns a fresh UUID; publish its document before the selection changes.
    if (select) {
      const page = requireValue(this.runtime.crdt).loadPage(currentItem, currentItem.id);
      this.runtime.pageDocuments.set(currentItem.id, page);
    }
    const assertScope = () => this.assertWriteGeneration(epoch, accountEpoch, mode);
    const staged = this.staging.stage(
      { item: currentItem, previous, deleted, mode },
      vault,
      () =>
        this.actions.reading.ensurePageDocument(currentItem.id, {
          createFrom: currentItem,
          allowMissing: true,
          deleted,
        }),
      assertScope,
    );
    if (previous || select) {
      set({
        items: nextItemsList(state.items, currentItem, deleted),
        ...(select ? { selected: currentItem.id } : {}),
      });
    }
    return this.enqueueStagedWrites(
      { runtime: this.runtime, store, key, vault, assertScope, epoch, accountEpoch },
      [{ ...staged, sequence }],
      {
        pageSave: true,
        beforePersist: () => {
          if (!previous && !useVault.getState().items.some(({ id }) => id === currentItem.id)) {
            set({ items: nextItemsList(useVault.getState().items, currentItem, deleted) });
          }
        },
      },
    );
  };
  save = (item: Item, deleted = false) => this.saveItem(item, deleted, false);
  saveEditorBody = (id: string, doc: PageDocument["doc"]) => {
    try {
      const page = this.runtime.pageDocuments.get(id);
      if (!page || page.doc !== doc) throw new Error("ページが切り替わりました");
      const { item, mode } = captureEditor(this.runtime, page);
      const current = useVault.getState().items.find((entry) => entry.id === id);
      return this.saveItem({ ...item, ...current, blocks: item.blocks }, false, false, mode);
    } catch (error) {
      return this.rejectBeforeWrite(id, error);
    }
  };
  restoreRevision = async (item: Item) => {
    assertWorkspaceWritable();
    const state = useVault.getState();
    const { generation, accountGeneration, lockGeneration } = this.runtime;
    if (state.phase !== "open" || !state.items.some((page) => page.id === item.id)) {
      throw new Error("ページが見つかりません");
    }
    // A destructive replacement must not erase an edit whose snapshot failed to persist.
    await this.runtime.flushWrites();
    this.assertWriteGeneration(generation, accountGeneration);
    this.actions.transition.assertNotLocked(lockGeneration);
    if (this.runtime.changingWorkspace) throw new Error("ワークスペースの処理中です");
    assertWorkspaceWritable();
    const current = useVault.getState();
    if (
      current.accountId !== state.accountId ||
      current.workspaceId !== state.workspaceId ||
      current.selected !== state.selected ||
      !current.items.some((page) => page.id === item.id)
    ) {
      throw new Error("対象のページが変更されました");
    }
    this.actions.documents.assertSaved();
    return this.saveItem(item, false, false, "restore");
  };
  updatePage = (id: string, changes: PageChanges | ((item: Item) => PageChanges)) => {
    try {
      const state = useVault.getState();
      if (state.phase !== "open") throw new Error("保管庫はロックされています");
      const current = state.items.find((item) => item.id === id);
      if (!current) throw new Error("ページが見つかりません");
      return this.saveItem(
        { ...current, ...(typeof changes === "function" ? changes(current) : changes) },
        false,
        false,
      );
    } catch (error) {
      return this.rejectBeforeWrite(id, error);
    }
  };
  private retryStagedSaves() {
    const { generation: epoch, accountGeneration: accountEpoch } = this.runtime;
    const assertScope = () => this.assertWriteGeneration(epoch, accountEpoch);
    assertScope();
    const entries = [...this.runtime.dirtyPages].flatMap(([id, sequence]) => {
      const staged = this.staging.retry(id);
      return staged ? [{ ...staged, sequence }] : [];
    });
    if (!entries.length) return Promise.resolve();
    const store = this.runtime.requireStore();
    const { vault, key } = resolveStagedWriteTarget(
      this.runtime,
      this.actions.scope.notesVault(),
      entries,
    );
    return this.enqueueStagedWrites(
      { runtime: this.runtime, store, key, vault, assertScope, epoch, accountEpoch },
      entries,
      { pageSave: true },
    );
  }

  retryLocalSaves = async () => {
    const { generation: epoch, accountGeneration: accountEpoch } = this.runtime;
    await awaitSettledWrites(this.runtime);
    this.assertWriteGeneration(epoch, accountEpoch);
    await this.retryStagedSaves();
    this.assertWriteGeneration(epoch, accountEpoch);
    if (isWorkspaceReadOnly(useVault.getState())) {
      return finishReadOnlyRetry(this.runtime, this.actions);
    }
    for (const id of this.runtime.dirtyPages.keys()) {
      if (this.runtime.pendingPageEdits.has(id)) continue;
      const page = await this.actions.reading.ensurePageDocument(id);
      this.assertWriteGeneration(epoch, accountEpoch);
      const { item, mode } = captureEditor(this.runtime, page);
      await this.saveItem(item, mode.captured.deleted, false, mode);
    }
  };
  add = async (parentId: string | null = null) => {
    const item = createItem(parentId);
    item.order =
      Math.max(
        -1,
        ...useVault
          .getState()
          .items.filter((page) => page.parentId === parentId)
          .map((page) => page.order),
      ) + 1;
    await this.saveItem(item, false, true);
  };
  movePage = (id: string, targetId: string, placement: "before" | "after"): Promise<void> => {
    assertWorkspaceWritable();
    window.dispatchEvent(new Event("veylo:flush"));
    const store = this.runtime.requireStore();
    const accountEpoch = this.runtime.accountGeneration;
    const state = useVault.getState();
    const vault = this.actions.scope.notesVault();
    const key = vault && this.runtime.keys.get(vault.id);
    const epoch = this.runtime.generation;
    if (!vault || !key || state.phase !== "open") {
      return Promise.reject(new Error("保管庫はロックされています"));
    }
    const changes = reorderPages(state.items, id, targetId, placement);
    if (!changes.length) return Promise.resolve();
    if (changes.some((page) => state.uncachedPages.has(page.id))) {
      return this.actions.sync
        .hydratePages(changes.map((page) => page.id))
        .then(() => this.movePage(id, targetId, placement));
    }
    const assertScope = () => this.assertWriteGeneration(epoch, accountEpoch);
    return this.saveHierarchy(
      { runtime: this.runtime, store, key, vault, assertScope, epoch, accountEpoch },
      changes,
    );
  };

  private saveHierarchy(scope: WriteScope, changes: Item[], deletedId?: string) {
    const entries = stageHierarchy(this.actions, this.staging, scope, { changes, deletedId });
    return this.enqueueStagedWrites(scope, entries, { pageSave: !!deletedId });
  }
  importNotion = (data: NotionImport) => {
    assertWorkspaceWritable();
    window.dispatchEvent(new Event("veylo:flush"));
    const store = this.runtime.requireStore();
    const accountEpoch = this.runtime.accountGeneration;
    const epoch = this.runtime.generation;
    const vault = this.actions.scope.notesVault();
    const key = vault && this.runtime.keys.get(vault.id);
    const current = () =>
      this.actions.transition.isOpenGeneration(epoch) &&
      accountEpoch === this.runtime.accountGeneration;
    const assertOpen = () => {
      assertWorkspaceWritable();
      if (!key || !current()) {
        throw new Error("保管庫はロックされています。解除してから取り込んでください");
      }
    };
    let committed = false;
    const write = this.runtime.writes
      .catch(() => {})
      .then(async () => {
        assertOpen();
        const { pages, encrypted } = await persistNotionImport(store, data, {
          vault: requireValue(vault),
          key: requireValue(key),
          getItems: () => useVault.getState().items,
          assertOpen,
        });
        committed = true;
        if (current()) {
          set((state) => ({ pending: Math.max(1, state.pending) }));
          this.actions.reading.recordImportedPages(requireValue(vault).id, pages, encrypted);
          const first = pages.at(0);
          if (first && !this.runtime.pageDocuments.has(first.id)) {
            const firstDoc = requireValue(this.runtime.crdt).loadPage(first, first.id);
            firstDoc.storedRevision = encrypted[0]?.revisionId;
            this.runtime.pageDocuments.set(first.id, firstDoc);
          }
          set({
            items: [...useVault.getState().items, ...pages],
            selected: first?.id ?? null,
          });
          await refreshPendingCount(this.runtime, this.actions, epoch, accountEpoch);
          if (!current()) return;
          await this.actions.reading.evictIdlePageDocuments(requireValue(vault).id, {
            epoch,
            accountEpoch,
          });
        }
        return;
      });
    this.runtime.writes = write.catch(() => {});
    return write.catch(async (error: unknown) => {
      if (!committed) throw error;
      if (!current()) return;
      this.actions.errors.report(error);
      // refresh waits for runtime.writes. Recover outside the write queue.
      try {
        await this.actions.reading.refresh();
      } catch (failure) {
        if (current()) this.actions.errors.report(failure);
      }
    });
  };
  remove = async ({ id }: Item) => {
    assertWorkspaceWritable();
    const { generation: epoch, accountGeneration: accountEpoch, lockGeneration } = this.runtime;
    const vault = this.actions.scope.notesVault();
    const state = useVault.getState();
    if (!vault || state.phase !== "open") throw new Error("保管庫はロックされています");
    await this.runtime.flushWrites();
    const assertScope = () => this.assertWriteGeneration(epoch, accountEpoch);
    const assertTarget = () => {
      assertScope();
      this.actions.transition.assertNotLocked(lockGeneration);
      assertWorkspaceWritable();
      if (
        this.runtime.changingWorkspace ||
        useVault.getState().workspaceId !== state.workspaceId ||
        this.actions.scope.notesVault()?.id !== vault.id
      ) {
        throw new Error("保管庫が変更されました");
      }
    };
    assertTarget();
    const targets = useVault
      .getState()
      .items.filter((page) => page.id === id || page.parentId === id);
    await this.actions.sync.hydratePages(targets.map((page) => page.id));
    assertTarget();
    this.actions.documents.assertSaved();
    const changes = removalChanges(id);
    const store = this.runtime.requireStore();
    const key = requireValue(this.runtime.keys.get(vault.id));
    return this.saveHierarchy(
      { runtime: this.runtime, store, key, vault, assertScope, epoch, accountEpoch },
      changes,
      id,
    );
  };
}
