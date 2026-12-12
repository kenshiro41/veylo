import * as v from "valibot";
import { persistNotionImport } from "@/application/notion-import/notion-import-storage.client";
import { type NotionImport } from "@/application/notion-import/notion-import.client";
import { type PageDocument } from "@/application/pages/page-crdt.client";
import { PageEditStaging, persistEditedPages } from "@/application/pages/page-save.client";
import { type VaultActions } from "@/application/vault-actions.client";
import {
  type VaultRuntime,
  useVault,
  assertWorkspaceWritable,
} from "@/application/vault-state.client";
import { createItem, itemSchema, assertParent, reorderPages, type Item } from "@veylo/core";
import { requireValue } from "@veylo/shared";
const set = useVault.setState;
type SaveMode = "edit" | "restore" | { editorDoc: PageDocument["doc"] };
type PageChanges = Partial<Omit<Item, "id" | "kind">>;
function nextItemsList(items: Item[], item: Item, deleted: boolean) {
  if (deleted) return items.filter((entry) => entry.id !== item.id);
  const exists = items.some((entry) => entry.id === item.id);
  return exists ? items.map((entry) => (entry.id === item.id ? item : entry)) : [...items, item];
}
export class VaultPages {
  private staging: PageEditStaging;

  constructor(
    private runtime: VaultRuntime,
    private actions: () => VaultActions,
  ) {
    this.staging = new PageEditStaging(runtime);
  }
  private assertWriteGeneration(epoch: number, accountEpoch: number) {
    this.actions().assertOpenGeneration(epoch);
    if (accountEpoch !== this.runtime.accountGeneration) {
      throw new Error("保管庫はロックされています");
    }
  }
  private handleWriteFailure(epoch: number, accountEpoch: number, error: unknown) {
    if (
      !this.actions().isOpenGeneration(epoch) ||
      accountEpoch !== this.runtime.accountGeneration
    ) {
      return;
    }
    this.actions().failedSave(error);
  }
  private rejectBeforeWrite(id: string, error: unknown) {
    // Editor edits are dirty before submission; preflight failures must be visible too.
    if (this.runtime.dirtyPages.has(id)) {
      this.handleWriteFailure(this.runtime.generation, this.runtime.accountGeneration, error);
    }
    return Promise.reject(error);
  }
  private prepareSaveItem(item: Item, deleted: boolean, items: Item[]) {
    const parsed = v.safeParse(itemSchema, structuredClone(item));
    if (!parsed.success) {
      throw new Error(this.actions().errorMessage(new v.ValiError(parsed.issues)));
    }
    if (!deleted) assertParent(parsed.output, items);
    return parsed.output;
  }

  private async refreshPendingCount() {
    try {
      set({ pending: await this.actions().pendingCount() });
    } catch (error) {
      // The transaction already committed. Do not queue another revision on a count failure.
      set((state) => ({ pending: Math.max(1, state.pending) }));
      this.actions().report(error);
    }
  }

  private async afterLocalWrite(vaultId: string, epoch: number, accountEpoch: number) {
    await this.actions().evictIdlePageDocuments(vaultId, { epoch, accountEpoch });
    if (this.runtime.socket && navigator.onLine) {
      this.actions().syncInBackground({ work: { push: true } });
    }
  }

  private saveItem = (
    item: Item,
    deleted: boolean,
    select: boolean,
    mode: "edit" | "restore" | "editor" = "edit",
  ) => {
    assertWorkspaceWritable();
    const state = useVault.getState();
    if (state.uncachedPages.has(item.id)) {
      return this.rejectBeforeWrite(
        item.id,
        new Error("ページ本文を読み込んでから編集してください"),
      );
    }
    const vault = this.actions().notesVault();
    const key = vault && this.runtime.keys.get(vault.id);
    const epoch = this.runtime.generation;
    if (!key || state.phase !== "open") {
      return this.rejectBeforeWrite(item.id, new Error("保管庫はロックされています"));
    }
    const store = this.runtime.requireStore();
    const accountEpoch = this.runtime.accountGeneration;
    const currentItem = this.prepareSaveItem(item, deleted, state.items);
    const previous = state.items.find((page) => page.id === currentItem.id);
    const sequence = this.actions().markPageDirty(currentItem.id);
    // add() owns a fresh UUID; publish its document before the selection changes.
    if (select) {
      const page = requireValue(this.runtime.crdt).loadPage(currentItem, currentItem.id);
      this.runtime.pageDocuments.set(currentItem.id, page);
    }
    const assertScope = () => this.assertWriteGeneration(epoch, accountEpoch);
    const staged = this.staging.stage(
      { item: currentItem, previous, deleted, mode },
      () =>
        this.actions().ensurePageDocument(currentItem.id, {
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
    const write = this.runtime.writes
      .catch(() => {})
      .then(async () => {
        assertScope();
        const source = await staged.ready;
        assertScope();
        if (!previous && !useVault.getState().items.some(({ id }) => id === currentItem.id)) {
          set({
            items: nextItemsList(useVault.getState().items, currentItem, deleted),
          });
        }
        const [persisted] = await persistEditedPages(
          { runtime: this.runtime, store, key, vault, assertScope },
          [source],
        );
        this.actions().recordLocalSave(
          persisted.item,
          persisted.encrypted,
          persisted.deleted,
          sequence,
        );
        if (this.runtime.dirtyPages.get(currentItem.id) === sequence) {
          set({
            items: nextItemsList(useVault.getState().items, persisted.item, persisted.deleted),
          });
        }
        await this.refreshPendingCount();
        this.actions().savedPage(currentItem.id, sequence);
        return this.afterLocalWrite(vault.id, epoch, accountEpoch);
      });
    this.runtime.pendingPageSave = write;
    this.runtime.writes = write;
    write.then(staged.release, (error: unknown) => {
      staged.release();
      this.handleWriteFailure(epoch, accountEpoch, error);
    });
    return write;
  };
  save = (item: Item, deleted = false) => this.saveItem(item, deleted, false);
  saveEditorBody = (id: string, doc: PageDocument["doc"]) => {
    try {
      const page = this.runtime.pageDocuments.get(id);
      if (!page || page.doc !== doc) throw new Error("ページが切り替わりました");
      const item = requireValue(this.runtime.crdt).readPage(page);
      const current = useVault.getState().items.find((entry) => entry.id === id);
      return this.saveItem({ ...item, ...current, blocks: item.blocks }, false, false, "editor");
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
    window.dispatchEvent(new Event("veylo:flush"));
    let pendingWrites: Promise<void>;
    do {
      pendingWrites = this.runtime.writes;
      await pendingWrites;
    } while (pendingWrites !== this.runtime.writes);
    this.assertWriteGeneration(generation, accountGeneration);
    this.actions().assertNotLocked(lockGeneration);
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
    this.actions().assertSaved();
    return this.saveItem(item, false, false, "restore");
  };
  updatePage = (
    id: string,
    changes: PageChanges | ((item: Item) => PageChanges),
    editorDoc?: PageDocument["doc"],
  ) => {
    if (editorDoc && this.runtime.pageDocuments.get(id)?.doc !== editorDoc) {
      return Promise.reject(new Error("対象のページが変更されました"));
    }
    try {
      const state = useVault.getState();
      if (state.phase !== "open") throw new Error("保管庫はロックされています");
      const current = state.items.find((item) => item.id === id);
      if (!current) throw new Error("ページが見つかりません");
      return this.saveItem(
        { ...current, ...(typeof changes === "function" ? changes(current) : changes) },
        false,
        false,
        editorDoc ? { editorDoc } : "edit",
      );
    } catch (error) {
      return this.rejectBeforeWrite(id, error);
    }
  };
  retryLocalSaves = async () => {
    window.dispatchEvent(new Event("veylo:flush"));
    let pendingWrites: Promise<void>;
    do {
      pendingWrites = this.runtime.writes;
      await pendingWrites.catch(() => {});
    } while (pendingWrites !== this.runtime.writes);
    for (const id of this.runtime.dirtyPages.keys()) {
      const page = await this.actions().ensurePageDocument(id);
      const crdt = requireValue(this.runtime.crdt);
      await this.saveItem(crdt.readPage(page), crdt.pageDeleted(page), false, "editor");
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
    const vault = this.actions().notesVault();
    const key = vault && this.runtime.keys.get(vault.id);
    const epoch = this.runtime.generation;
    if (!vault || !key || state.phase !== "open") {
      return Promise.reject(new Error("保管庫はロックされています"));
    }
    const changes = reorderPages(state.items, id, targetId, placement);
    if (!changes.length) return Promise.resolve();
    if (changes.some((page) => state.uncachedPages.has(page.id))) {
      return this.actions()
        .hydratePages(changes.map((page) => page.id))
        .then(() => this.movePage(id, targetId, placement));
    }
    const sequences = changes.map((page) => this.actions().markPageDirty(page.id));
    const assertScope = () => this.assertWriteGeneration(epoch, accountEpoch);
    const staged = changes.map((item) =>
      this.staging.stage(
        {
          item,
          previous: state.items.find((page) => page.id === item.id),
          deleted: false,
          mode: "edit",
        },
        () => this.actions().ensurePageDocument(item.id),
        assertScope,
      ),
    );
    set({
      items: state.items.map((page) => changes.find((change) => change.id === page.id) ?? page),
    });
    const write = this.runtime.writes
      .catch(() => {})
      .then(async () => {
        assertScope();
        const sources = await Promise.all(staged.map(({ ready }) => ready));
        const persisted = await persistEditedPages(
          { runtime: this.runtime, store, key, vault, assertScope },
          sources,
        );
        await this.refreshPendingCount();
        persisted.forEach(({ item, encrypted, deleted }, index) => {
          const sequence = sequences[index];
          this.actions().recordLocalSave(item, encrypted, deleted, sequence);
          if (this.runtime.dirtyPages.get(item.id) === sequence) {
            set({ items: nextItemsList(useVault.getState().items, item, deleted) });
          }
          this.actions().savedPage(item.id, sequence);
        });
        return this.afterLocalWrite(vault.id, epoch, accountEpoch);
      });
    this.runtime.writes = write;
    const release = () => staged.forEach((entry) => entry.release());
    write.then(release, (error: unknown) => {
      release();
      this.handleWriteFailure(epoch, accountEpoch, error);
    });
    return write;
  };
  importNotion = (data: NotionImport) => {
    assertWorkspaceWritable();
    window.dispatchEvent(new Event("veylo:flush"));
    const store = this.runtime.requireStore();
    const accountEpoch = this.runtime.accountGeneration;
    const epoch = this.runtime.generation;
    const vault = this.actions().notesVault();
    const key = vault && this.runtime.keys.get(vault.id);
    const assertOpen = () => {
      assertWorkspaceWritable();
      if (
        !key ||
        !this.actions().isOpenGeneration(epoch) ||
        accountEpoch !== this.runtime.accountGeneration
      ) {
        throw new Error("保管庫はロックされています。解除してから取り込んでください");
      }
    };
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
        const pending = await this.actions().pendingCount();
        if (
          this.actions().isOpenGeneration(epoch) &&
          accountEpoch === this.runtime.accountGeneration
        ) {
          this.actions().recordImportedPages(requireValue(vault).id, pages, encrypted);
          const first = pages.at(0);
          if (first && !this.runtime.pageDocuments.has(first.id)) {
            const firstDoc = requireValue(this.runtime.crdt).loadPage(first, first.id);
            firstDoc.storedRevision = encrypted[0]?.revisionId;
            this.runtime.pageDocuments.set(first.id, firstDoc);
          }
          set({
            items: [...useVault.getState().items, ...pages],
            selected: first?.id ?? null,
            pending,
          });
          await this.actions().evictIdlePageDocuments(requireValue(vault).id, {
            epoch,
            accountEpoch,
          });
        }
        return;
      });
    this.runtime.writes = write.catch(() => {});
    return write;
  };
  remove = async (item: Item) => {
    let currentItem2 = item;
    window.dispatchEvent(new Event("veylo:flush"));
    await this.actions().hydratePages([
      item.id,
      ...useVault
        .getState()
        .items.filter((entry) => entry.parentId === item.id)
        .map((entry) => entry.id),
    ]);
    currentItem2 =
      useVault.getState().items.find((current) => current.id === currentItem2.id) ?? currentItem2;
    for (const child of useVault.getState().items.filter((i) => i.parentId === currentItem2.id)) {
      await this.save({ ...child, parentId: currentItem2.parentId });
    }
    await this.save(currentItem2, true);
    set({ selected: useVault.getState().items.at(0)?.id ?? null });
  };
}
