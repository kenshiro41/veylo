import * as v from "valibot";
import { type PageDocument } from "@/application/pages/page-crdt.client";
import {
  evictIdleDocuments,
  hasNewerLocalEdit,
  isLoadedVaultScope,
  navigationFingerprint,
  resolveVisibleRow,
  syncLoadedFromDoc,
  touchPageDocument,
} from "@/application/pages/page-documents.client";
import {
  type ReadScope,
  runFullRefresh,
  runIncrementalRefresh,
} from "@/application/pages/page-refresh.client";
import { openNavigation } from "@/application/sync/vault-stream.client";
import { type VaultActions } from "@/application/vault-actions.client";
import { type VaultRuntime, useVault } from "@/application/vault-state.client";
import { itemSchema, pageMetadata, type Item } from "@veylo/core";
import { type Unlocked, decryptItem, itemKey } from "@veylo/crypto";
import { type EncryptedItem, type NavigationEvent, requireValue } from "@veylo/shared";
import { type LocalItem } from "@veylo/storage";

export class VaultReading {
  constructor(
    private runtime: VaultRuntime,
    private actions: () => VaultActions,
  ) {}

  incomingCandidate = async (id: string) => {
    const store = this.runtime.requireStore();
    const current = this.runtime.pageDocuments.get(id);
    const row = !current && (await store.items.get(id));
    return current
      ? requireValue(this.runtime.crdt).clonePage(current)
      : row
        ? requireValue(this.runtime.crdt).loadPage(
            await decryptItem(itemKey(this.runtime.keys, row.item), row.item),
            row.item.revisionId,
            row.item.deleted,
          )
        : undefined;
  };

  assertPageIdentity = (page: PageDocument, id: string, deleted: boolean, message: string) => {
    if (page.id !== id || requireValue(this.runtime.crdt).pageDeleted(page) !== deleted)
      throw new Error(message);
  };

  validateCandidatePage = (
    value: unknown,
    item: EncryptedItem,
    candidate: PageDocument | undefined,
  ) => {
    if (v.parse(itemSchema, value).id !== item.id) throw new Error("CRDT のページIDが一致しません");
    const page = requireValue(this.runtime.crdt).loadPage(value, item.revisionId, item.deleted);
    try {
      this.assertPageIdentity(page, item.id, item.deleted, "CRDT の識別情報が一致しません");
      if (candidate) requireValue(this.runtime.crdt).mergePage(candidate, page);
    } finally {
      page.doc.destroy();
    }
  };

  private async decryptIncoming(item: EncryptedItem, epoch: number, isolate: boolean) {
    const key = itemKey(this.runtime.keys, item);
    try {
      const value = await decryptItem(key, item);
      return { authenticated: true, value } as const;
    } catch (error) {
      this.actions().assertOpenGeneration(epoch);
      if (!isolate) throw error;
      if (error instanceof DOMException && error.name === "OperationError") {
        this.actions().report(
          new Error(
            "認証できない更新を隔離しました。正常な内容と未送信の編集は保持しています。所有者に確認してください",
          ),
        );
        return { authenticated: false } as const;
      } // JSON errors occur after authenticated decryption and follow the invalid-page path below.
      if (!(error instanceof SyntaxError)) throw error;
      return { authenticated: true, value: undefined } as const;
    }
  }

  validateIncomingItem = async (item: EncryptedItem, isolate = false) => {
    const epoch = this.runtime.generation;
    const decrypted = await this.decryptIncoming(item, epoch, isolate);
    this.actions().assertOpenGeneration(epoch);
    if (!decrypted.authenticated) return "unauthenticated" as const;
    if (
      useVault.getState().bundle?.vaults.find((vault) => vault.id === item.vaultId)?.kind ===
      "passwords"
    )
      return;
    const candidate = await this.incomingCandidate(item.id);
    try {
      await this.validateNavigation(item, decrypted.value);
      this.actions().assertOpenGeneration(epoch);
      this.validateCandidatePage(decrypted.value, item, candidate);
    } catch (error) {
      if (!isolate || !this.actions().isOpenGeneration(epoch)) throw error;
      this.actions().report(
        new Error(
          "不正なページ更新を隔離しました。正常な内容は保持しています。ページ履歴から復元するか、所有者に確認してください",
        ),
      );
      return false;
    } finally {
      candidate?.doc.destroy();
    }
  };

  private async validateNavigation(item: EncryptedItem, value: unknown) {
    if (!item.navigation) return;
    const metadata = await openNavigation(this.runtime.keys, {
      ...item,
      navigation: item.navigation,
    });
    if (JSON.stringify(metadata) !== JSON.stringify(v.parse(pageMetadata, value)))
      throw new Error("ページ一覧と本文が一致しません");
  }

  assertKnownVaultId = (vaultId: string, currentKeys: Unlocked) => {
    const vault = useVault.getState().bundle?.vaults.find((entry) => entry.id === vaultId);
    const shared = useVault.getState().workspaces.some((w) => w.id === vaultId && w.access);
    if (!vault && !shared && !currentKeys.has(vaultId))
      throw new Error("不正な保管庫のアイテムを検出しました");
  };

  assertKnownVault = (item: EncryptedItem, currentKeys: Unlocked) => {
    this.assertKnownVaultId(item.vaultId, currentKeys);
  };

  private reuseLoadedRevision(row: LocalItem) {
    const existing = this.runtime.loadedPages.get(row.id);
    if (existing?.storedRevision === row.item.revisionId) {
      existing.version = row.version;
      return true;
    }
    const liveDoc = this.runtime.pageDocuments.get(row.id);
    if (liveDoc?.storedRevision === row.item.revisionId) {
      syncLoadedFromDoc(this.runtime, liveDoc, row.version, existing?.localSequence);
      return true;
    }
    return false;
  }

  refreshPage = async (
    row: LocalItem,
    epoch: number,
    currentKeys: Unlocked,
    readSeq = Number.MAX_SAFE_INTEGER,
  ) => {
    this.assertKnownVault(row.item, currentKeys);
    if (row.item.vaultId !== this.actions().notesVault()?.id) return;
    if (hasNewerLocalEdit(this.runtime, row.id, readSeq) || this.reuseLoadedRevision(row)) return;
    const value = await decryptItem(itemKey(currentKeys, row.item), row.item);
    if (epoch !== this.runtime.generation || hasNewerLocalEdit(this.runtime, row.id, readSeq))
      return;
    if (this.runtime.pageDocuments.has(row.id)) {
      this.mergeIntoLiveDocument(row, value, epoch);
      return;
    }
    const item = v.parse(itemSchema, value);
    if (item.id !== row.id) throw new Error("CRDT の識別情報が一致しません");
    this.runtime.loadedPages.set(row.id, {
      item,
      storedRevision: row.item.revisionId,
      version: row.version,
      deleted: row.item.deleted,
    });
  };

  private mergeIntoLiveDocument(row: LocalItem, value: unknown, epoch: number) {
    const incoming = requireValue(this.runtime.crdt).loadPage(
      value,
      row.item.revisionId,
      row.item.deleted,
    );
    try {
      this.assertPageIdentity(incoming, row.id, row.item.deleted, "CRDT の識別情報が一致しません");
    } catch (error) {
      incoming.doc.destroy();
      throw error;
    }
    if (epoch !== this.runtime.generation) {
      incoming.doc.destroy();
      return;
    }
    const page = this.mergeStoredPage(incoming);
    page.storedRevision = row.item.revisionId;
    syncLoadedFromDoc(this.runtime, page, row.version);
  }

  private mergeStoredPage(incoming: PageDocument) {
    const current = this.runtime.pageDocuments.get(incoming.id);
    if (current && requireValue(this.runtime.crdt).mergePage(current, incoming)) {
      incoming.doc.destroy();
      return current;
    }
    current?.doc.destroy();
    this.runtime.pageDocuments.set(incoming.id, incoming);
    return incoming;
  }

  evictIdlePageDocuments = async (
    vaultId?: string,
    scope: { epoch: number; accountEpoch: number } = {
      epoch: this.runtime.generation,
      accountEpoch: this.runtime.accountGeneration,
    },
  ) => {
    const store = this.runtime.store;
    const targetVaultId = vaultId ?? this.actions().notesVault()?.id;
    if (!store || !targetVaultId) return;
    await evictIdleDocuments(this.runtime, store, targetVaultId, scope);
  };

  ensurePageDocument = async (
    id: string,
    options: { createFrom?: Item; allowMissing?: boolean; deleted?: boolean } = {},
  ): Promise<PageDocument> => {
    const existing = this.runtime.pageDocuments.get(id);
    if (existing) {
      touchPageDocument(this.runtime, id, existing);
      return existing;
    }
    const store = this.runtime.requireStore();
    const accountEpoch = this.runtime.accountGeneration;
    const epoch = this.runtime.generation;
    const currentKeys = this.runtime.keys;
    const vault = this.actions().notesVault();
    const state = useVault.getState();
    const rawRow = await store.items.get(id);
    const row =
      rawRow && vault
        ? await resolveVisibleRow(store, rawRow, { state, vaultId: vault.id })
        : rawRow;
    if (this.isStaleRead(epoch, accountEpoch)) throw new Error("保管庫はロックされています");
    const concurrent = this.runtime.pageDocuments.get(id);
    if (concurrent) {
      touchPageDocument(this.runtime, id, concurrent);
      return concurrent;
    }
    if (!row) return this.createMissingDocument(id, vault?.id, { epoch, accountEpoch }, options);
    return this.loadStoredDocument(row, vault?.id, currentKeys, { epoch, accountEpoch });
  };

  private async createMissingDocument(
    id: string,
    vaultId: string | undefined,
    scope: { epoch: number; accountEpoch: number },
    options: { createFrom?: Item; allowMissing?: boolean; deleted?: boolean },
  ) {
    if (!options.allowMissing || !options.createFrom) throw new Error("ページが見つかりません");
    const created = requireValue(this.runtime.crdt).loadPage(
      options.createFrom,
      options.createFrom.id,
      options.deleted ?? false,
    );
    this.runtime.pageDocuments.set(id, created);
    if (vaultId) await this.evictIdlePageDocuments(vaultId, scope);
    return created;
  }

  private async loadStoredDocument(
    row: LocalItem,
    vaultId: string | undefined,
    currentKeys: Unlocked,
    scope: { epoch: number; accountEpoch: number },
  ) {
    this.assertKnownVault(row.item, currentKeys);
    if (!vaultId || row.item.vaultId !== vaultId) throw new Error("ページが見つかりません");
    const value = await decryptItem(itemKey(currentKeys, row.item), row.item);
    const page = requireValue(this.runtime.crdt).loadPage(
      value,
      row.item.revisionId,
      row.item.deleted,
    );
    try {
      this.assertPageIdentity(page, row.id, row.item.deleted, "CRDT の識別情報が一致しません");
      if (this.isStaleRead(scope.epoch, scope.accountEpoch))
        throw new Error("保管庫はロックされています");
    } catch (error) {
      page.doc.destroy();
      throw error;
    }
    const concurrent = this.runtime.pageDocuments.get(row.id);
    if (concurrent) {
      page.doc.destroy();
      touchPageDocument(this.runtime, row.id, concurrent);
      return concurrent;
    }
    page.storedRevision = row.item.revisionId;
    this.runtime.pageDocuments.set(row.id, page);
    await this.evictIdlePageDocuments(vaultId, scope);
    return page;
  }

  recordLocalSave = (
    item: Item,
    encrypted: EncryptedItem,
    deleted: boolean,
    localSequence: number,
  ) => {
    if (this.runtime.loadedVaultId !== encrypted.vaultId) return;
    const previous = this.runtime.loadedPages.get(item.id);
    this.runtime.loadedPages.set(item.id, {
      item,
      storedRevision: encrypted.revisionId,
      version: previous?.version ?? 0,
      deleted,
      localSequence,
    });
    if (deleted) {
      this.runtime.displayedItems.delete(item.id);
      this.runtime.pageSearchIndex.delete(item.id);
    } else this.runtime.displayedItems.set(item.id, item);
  };

  recordLoadedVault = (
    vaultId: string,
    entries: { item: Item; storedRevision: string; version: number; deleted: boolean }[],
  ) => {
    this.runtime.loadedVaultId = vaultId;
    this.runtime.loadedGeneration = this.runtime.generation;
    this.runtime.loadedAccountGeneration = this.runtime.accountGeneration;
    this.runtime.loadedPages.clear();
    this.runtime.loadedNavigation.clear();
    this.runtime.displayedItems.clear();
    this.runtime.pageSearchIndex.clear();
    for (const entry of entries) {
      this.runtime.loadedPages.set(entry.item.id, entry);
      if (!entry.deleted) this.runtime.displayedItems.set(entry.item.id, entry.item);
    }
  };

  recordImportedPages = (vaultId: string, pages: Item[], encrypted: EncryptedItem[]) => {
    if (this.runtime.loadedVaultId !== vaultId) return;
    for (let index = 0; index < pages.length; index++) {
      const item = pages[index];
      const stored = encrypted[index];
      this.runtime.loadedPages.set(item.id, {
        item,
        storedRevision: stored.revisionId,
        version: 0,
        deleted: false,
      });
      this.runtime.displayedItems.set(item.id, item);
    }
  };

  cacheVerifiedNavigation = (
    vaultId: string,
    event: NavigationEvent,
    metadata: Omit<Item, "blocks">,
  ) => {
    if (this.runtime.loadedVaultId !== vaultId) return;
    this.runtime.loadedNavigation.set(event.page.id, {
      version: event.version,
      keyVersion: event.page.keyVersion,
      deleted: event.page.deleted,
      fingerprint: navigationFingerprint(event.page),
      metadata,
    });
  };

  private isStaleRead = (epoch: number, accountEpoch: number) => {
    return epoch !== this.runtime.generation || accountEpoch !== this.runtime.accountGeneration;
  };

  private awaitPendingCounts = async () => {
    let currentWrites: Promise<void>;
    let pending: number;
    let conflicts: number; // Include edits queued while stored snapshots were being decrypted.
    do {
      currentWrites = this.runtime.writes;
      await currentWrites.catch(() => {});
      pending = await this.actions().pendingCount();
      conflicts = await this.actions().conflictCount();
    } while (currentWrites !== this.runtime.writes);
    return { pending, conflicts };
  };

  private readDisplayedBase = (id: string): Item | undefined => {
    const page = this.runtime.pageDocuments.get(id);
    if (page && !requireValue(this.runtime.crdt).pageDeleted(page)) {
      return requireValue(this.runtime.crdt).readPage(page);
    }
    if (page) return undefined;
    const loaded = this.runtime.loadedPages.get(id);
    return loaded && !loaded.deleted ? loaded.item : undefined;
  };

  refresh = async (options?: { ids?: Iterable<string> }) => {
    const store = this.runtime.requireStore();
    const accountEpoch = this.runtime.accountGeneration;
    const epoch = this.runtime.generation;
    const currentKeys = this.runtime.keys;
    const vault = this.actions().notesVault();
    const scope: ReadScope = {
      epoch,
      accountEpoch,
      currentKeys,
      readSeq: this.runtime.editSequence,
    };
    const deps = {
      runtime: this.runtime,
      isStaleRead: this.isStaleRead,
      assertKnownVaultId: this.assertKnownVaultId,
      refreshPage: this.refreshPage,
      ensurePageDocument: this.ensurePageDocument,
      awaitPendingCounts: this.awaitPendingCounts,
    };
    const ids = options?.ids ? [...new Set(options.ids)] : undefined;
    if (ids && vault && isLoadedVaultScope(this.runtime, vault.id, epoch, accountEpoch)) {
      await runIncrementalRefresh(deps, { store, vaultId: vault.id, scope }, ids);
      return;
    }
    await runFullRefresh(deps, { store, vaultId: vault?.id, scope }, this.readDisplayedBase);
  };
}
