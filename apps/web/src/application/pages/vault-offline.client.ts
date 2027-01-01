import * as v from "valibot";
import { resolveVisibleRow } from "@/application/pages/page-documents.client";
import { navigationPrefix, pageVersion } from "@/application/sync/vault-stream.client";
import { type VaultOfflineDependencies } from "@/application/vault-dependencies.client";
import { useVault, type VaultRuntime } from "@/application/vault-state.client";
import { decryptItem, itemKey } from "@veylo/crypto";
import { navigationEventSchema, requireValue } from "@veylo/shared";
import { withSyncLock } from "@veylo/sync";
import { attachmentIds } from "./attachment-ids";
import { offlineCache } from "./offline-cache.client";

type Availability = "missing" | "stale" | "partial" | "ready";
type Scope = ReturnType<VaultOffline["capture"]>;

export class VaultOffline {
  constructor(
    private runtime: VaultRuntime,
    private actions: VaultOfflineDependencies,
  ) {}

  capture = (id: string, signal: AbortSignal) => {
    const { runtime, actions } = this;
    const { generation, lockGeneration, accountGeneration } = runtime;
    const vault = requireValue(actions.scope.notesVault());
    const { workspaceId, accountId, session, workspaces } = useVault.getState();
    const workspace = workspaces.find((w) => w.id === workspaceId);
    const assertScope = () => {
      actions.transition.assertNotLocked(lockGeneration);
      actions.transition.assertOpenGeneration(generation);
      const state = useVault.getState();
      const current = actions.scope.notesVault();
      const shared = state.workspaces.find((w) => w.id === workspaceId);
      if (
        runtime.accountGeneration !== accountGeneration ||
        runtime.changingWorkspace ||
        state.accountId !== accountId ||
        state.workspaceId !== workspaceId ||
        state.session?.userId !== session?.userId ||
        state.session?.deviceId !== session?.deviceId ||
        state.session?.approved !== session?.approved ||
        current?.id !== vault.id ||
        current.keyVersion !== vault.keyVersion ||
        state.pendingKeys ||
        shared?.keyPending ||
        shared?.revoked ||
        shared?.membershipId !== workspace?.membershipId ||
        shared?.role !== workspace?.role ||
        (workspaceId && workspaceId !== vault.id) ||
        (vault.id !== actions.scope.personalVault()?.id && !shared?.access) ||
        !state.items.some((item) => item.id === id)
      ) {
        throw new Error("保管庫またはページが変更されました");
      }
    };
    const assertCurrent = () => {
      signal.throwIfAborted();
      assertScope();
    };
    assertCurrent();
    return {
      id,
      signal,
      assertScope,
      vaultId: vault.id,
      store: runtime.requireStore(),
      assertCurrent,
    };
  };

  listOfflineCache = async (signal: AbortSignal) => {
    const first = useVault.getState().items.at(0);
    if (!first) return [];
    return offlineCache(this.runtime, this.capture(first.id, signal));
  };

  releaseOfflineCache = async (ids: string[], signal: AbortSignal) => {
    if (!ids.length) return;
    const scope = this.capture(ids[0], signal);
    await withSyncLock(async () => {
      const released = await offlineCache(this.runtime, scope, new Set(ids));
      scope.assertScope();
      for (const { id } of released) {
        if (this.runtime.dirtyPages.has(id) || this.runtime.pendingPageEdits.has(id)) continue;
        this.runtime.pageDocuments.get(id)?.doc.destroy();
        this.runtime.pageDocuments.delete(id);
      }
      if (released.length) {
        await this.actions.reading.refresh({ ids: released.map(({ id }) => id) });
      }
    });
  };

  private async snapshot({ store, id, vaultId, assertCurrent }: Scope) {
    const raw = await store.items.get(id);
    const row =
      raw?.item.vaultId === vaultId
        ? await resolveVisibleRow(store, raw, { state: useVault.getState(), vaultId })
        : undefined;
    const nav = await store.meta.get(navigationPrefix(vaultId) + id);
    const latest = await pageVersion(store, vaultId, id);
    assertCurrent();
    if (!row || row.item.deleted) return "missing";
    const event = nav && v.parse(navigationEventSchema, nav.value);
    if (
      row.item.id !== id ||
      row.item.vaultId !== vaultId ||
      this.runtime.dirtyPages.has(id) ||
      latest > row.version ||
      (event &&
        (event.page.id !== id || event.page.vaultId !== vaultId || event.version > row.version))
    ) {
      return "stale";
    }
    return row.item;
  }

  private async references(scope: Scope) {
    const item = await this.snapshot(scope);
    if (typeof item === "string") return item;
    const value = await decryptItem(itemKey(this.runtime.keys, item), item);
    scope.assertCurrent();
    const crdt = requireValue(this.runtime.crdt);
    const page = crdt.loadPage(value, item.revisionId, false);
    try {
      if (page.id !== scope.id || crdt.pageDeleted(page)) {
        throw new Error("ページ本文が一致しません");
      }
      const ids = attachmentIds(crdt.readPage(page).blocks);
      return { revision: item.revisionId, ids };
    } finally {
      page.doc.destroy();
    }
  }

  private async verify(scope: Scope, fetch: boolean): Promise<Availability> {
    const page = await this.references(scope);
    if (typeof page === "string") return page;
    const { attachments } = this.actions;
    for (const id of page.ids) {
      scope.assertCurrent();
      if (fetch) {
        await attachments.loadAttachment(id, scope.vaultId, scope);
        scope.assertCurrent();
      }
      const verified = await attachments.hasVerifiedAttachment(id, scope.vaultId);
      scope.assertCurrent();
      if (!verified) return "partial";
    }
    const current = await this.snapshot(scope);
    if (typeof current === "string") return current;
    return current.revisionId === page.revision ? "ready" : "stale";
  }

  checkOfflinePage = (id: string, signal: AbortSignal) =>
    this.verify(this.capture(id, signal), false);

  private hydrations = new Map<string, Promise<void>>();

  fetchOfflinePage = async (id: string, signal: AbortSignal) => {
    const scope = this.capture(id, signal);
    if (
      !navigator.onLine ||
      !useVault.getState().session?.approved ||
      !this.runtime.socket?.selective
    ) {
      throw new Error("オンラインで同期に接続してから取得してください");
    }
    const socket = this.runtime.socket;
    const key = `${this.runtime.accountGeneration}:${this.runtime.generation}:${scope.vaultId}:${id}`;
    const pending =
      this.hydrations.get(key) ??
      this.actions.sync.hydratePages([id], "offline").finally(() => this.hydrations.delete(key));
    this.hydrations.set(key, pending);
    await pending;
    if (this.runtime.socket !== socket || !socket.selective) {
      throw new Error("同期の接続が変更されました");
    }
    scope.assertCurrent();
    return this.verify(scope, true);
  };
}
