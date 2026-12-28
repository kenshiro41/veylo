import * as v from "valibot";
import { navigationFingerprint } from "@/application/pages/page-documents.client";
import { navigationAhead } from "@/application/pages/page-refresh.client";
import {
  encryptPage,
  navigationPrefix,
  openNavigation,
} from "@/application/sync/vault-stream.client";
import { type VaultTrashDependencies } from "@/application/vault-dependencies.client";
import {
  assertWorkspaceWritable,
  useVault,
  type VaultRuntime,
} from "@/application/vault-state.client";
import { assertParent } from "@veylo/core";
import { decryptItem, itemKey } from "@veylo/crypto";
import {
  navigationEventSchema,
  requireValue,
  type EncryptedItem,
  type NavigationEvent,
} from "@veylo/shared";
import type { LocalItem, LocalStore } from "@veylo/storage";

type TrashEntry = { id: string; revisionId: string; title: string; deletedAt?: number };
const navigationToken = (version: number, page: NavigationEvent["page"]) =>
  `nav:${version}:${navigationFingerprint(page)}`;
const changed = () => new Error("削除したページが変更されました。ゴミ箱を開き直してください");

export class VaultTrash {
  constructor(
    private runtime: VaultRuntime,
    private actions: VaultTrashDependencies,
  ) {}

  private scope() {
    const { runtime, actions } = this;
    const { generation, accountGeneration, lockGeneration } = runtime;
    const { accountId, workspaceId } = useVault.getState();
    const vault = requireValue(actions.scope.notesVault());
    const assertCurrent = () => {
      actions.transition.assertOpenGeneration(generation);
      actions.transition.assertNotLocked(lockGeneration);
      const state = useVault.getState();
      const current = actions.scope.notesVault();
      if (
        runtime.changingWorkspace ||
        runtime.accountGeneration !== accountGeneration ||
        state.accountId !== accountId ||
        state.workspaceId !== workspaceId ||
        current?.id !== vault.id ||
        current.keyVersion !== vault.keyVersion ||
        (workspaceId && workspaceId !== vault.id) ||
        (vault.id !== actions.scope.personalVault()?.id &&
          !state.workspaces.some(
            (w) => w.id === vault.id && !w.revoked && (w.access || w.grantRequired),
          ))
      ) {
        throw changed();
      }
    };
    assertCurrent();
    return { vault, store: runtime.requireStore(), assertCurrent };
  }

  private async open(item: EncryptedItem, id: string, assertCurrent: () => void) {
    const value = await decryptItem(itemKey(this.runtime.keys, item), item);
    assertCurrent();
    const page = requireValue(this.runtime.crdt).loadPage(value, item.revisionId, true);
    try {
      this.actions.reading.assertPageIdentity(page, id, true, "削除情報が一致しません");
      return page;
    } catch (error) {
      page.doc.destroy();
      throw error;
    }
  }

  listTrash = async () => {
    const { vault, store, assertCurrent } = this.scope();
    const ahead = await navigationAhead(this.runtime, store, vault.id);
    const entries: TrashEntry[] = [];
    const overridden = new Set(ahead.map((event) => event.page.id));
    for (const event of ahead) {
      if (!event.page.deleted) continue;
      assertCurrent();
      const { id, title } = await openNavigation(this.runtime.keys, event.page);
      entries.push({ id, title, revisionId: navigationToken(event.version, event.page) });
    }
    for (const [id, loaded] of this.runtime.loadedPages) {
      if (!loaded.deleted || overridden.has(id)) continue;
      const row = await store.items.get(id);
      assertCurrent();
      if (
        !row?.item.deleted ||
        row.item.vaultId !== vault.id ||
        row.item.revisionId !== loaded.storedRevision
      ) {
        continue;
      }
      const page = await this.open(row.item, id, assertCurrent);
      try {
        const time = page.doc.getMap("page").get("deletedAt");
        const deletedAt =
          typeof time === "number" && Number.isFinite(new Date(time).getTime()) ? time : undefined;
        entries.push({ id, title: loaded.item.title, revisionId: row.item.revisionId, deletedAt });
      } finally {
        page.doc.destroy();
      }
    }
    assertCurrent();
    return entries.toSorted((a, b) => (b.deletedAt ?? 0) - (a.deletedAt ?? 0));
  };

  restoreTrash = async ({ id, revisionId }: Pick<TrashEntry, "id" | "revisionId">) => {
    const { runtime, actions } = this;
    const { vault, store, assertCurrent } = this.scope();
    const check = () => {
      assertCurrent();
      assertWorkspaceWritable();
      if (
        runtime.locking ||
        useVault.getState().pendingKeys ||
        runtime.dirtyPages.has(id) ||
        useVault.getState().items.some((item) => item.id === id)
      ) {
        throw changed();
      }
    };
    check();
    await runtime.flushWrites();
    check();
    actions.documents.assertSaved();
    if (revisionId.startsWith("nav:")) {
      await actions.sync.hydratePages([id], "trash");
      check();
    }
    const write = runtime.writes.then(async () => {
      check();
      const row = await store.items.get(id);
      check();
      if (!row?.item.deleted || row.item.vaultId !== vault.id || row.item.id !== id) {
        throw changed();
      }
      if (
        revisionId !== row.item.revisionId &&
        (!row.item.navigation ||
          revisionId !==
            navigationToken(row.version, { ...row.item, navigation: row.item.navigation }))
      ) {
        throw changed();
      }
      const page = await this.open(row.item, id, check);
      try {
        const crdt = requireValue(runtime.crdt);
        const fields = page.doc.getMap("page");
        const item = crdt.readPage(page);
        try {
          assertParent(item, useVault.getState().items);
        } catch {
          fields.set("parentId", null);
        }
        // Only an explicit restore supersedes the observed deletion in this Y.Doc.
        fields.set("deleted", false);
        fields.delete("deletedAt");
        const encrypted = await encryptPage(
          itemKey(runtime.keys, { vaultId: vault.id, keyVersion: vault.keyVersion }),
          { id, vaultId: vault.id, keyVersion: vault.keyVersion, deleted: false },
          crdt.snapshotPage(page),
        );
        return await commitRestore(store, row, encrypted, check);
      } finally {
        page.doc.destroy();
      }
    });
    runtime.writes = write.catch(() => {});
    await write;
    assertCurrent();
    await actions.reading.refresh({ ids: [id] });
    assertCurrent();
    if (runtime.socket && navigator.onLine) actions.sync.syncInBackground({ work: { push: true } });
  };
}

async function commitRestore(
  store: LocalStore,
  row: LocalItem,
  encrypted: EncryptedItem,
  check: () => void,
) {
  const { id, vaultId } = encrypted;
  await store.transaction(
    "rw",
    [store.items, store.meta, store.conflicts, store.queue, store.revisions],
    async () => {
      const [nav, ...warnings] = await store.meta.bulkGet([
        navigationPrefix(vaultId) + id,
        `quarantine:${vaultId}:${id}`,
        `unverified:${vaultId}:${id}`,
        `unverified-navigation:${vaultId}:${id}`,
        `body-receipt:${vaultId}:${id}`,
      ]);
      if (
        (nav && v.parse(navigationEventSchema, nav.value).version > row.version) ||
        warnings.some(Boolean) ||
        (await store.conflicts.get(id))
      ) {
        throw changed();
      }
      check();
      await store.save(encrypted, row.item.revisionId);
      check();
    },
  );
}
