import { type PageDocument, type snapshotPage } from "@/application/pages/page-crdt.client";
import { type PageSession } from "@/application/pages/page-session.client";
import { type VaultReading } from "@/application/pages/vault-reading.client";
import { encryptPage } from "@/application/sync/vault-stream.client";
import { type VaultScope } from "@/application/vault-scope.client";
import {
  assertWorkspaceWritable,
  type VaultRuntime,
  useVault,
} from "@/application/vault-state.client";
import { type Item } from "@veylo/core";
import { decryptItem, itemKey } from "@veylo/crypto";
import { requireValue } from "@veylo/shared";
import {
  type LocalItem,
  type LocalStore,
  saveConflictDraft,
  StaleLocalRevisionError,
} from "@veylo/storage";

type Dependencies = {
  documents: Pick<PageSession, "clearPages">;
  reading: Pick<VaultReading, "refresh">;
  scope: Pick<VaultScope, "notesVault">;
};

export type VaultTarget = {
  id: string;
  keyVersion: number;
};

type Snapshot = {
  value: ReturnType<typeof snapshotPage>;
  deleted: boolean;
  revision?: string;
  liveDoc?: PageDocument["doc"];
  directCapture?: symbol;
};

type Scope = {
  runtime: VaultRuntime;
  assertScope: () => void;
};

export type SaveMode = "edit" | "restore" | ReturnType<typeof captureEditor>["mode"];

// A transaction (including deletion-only or remote changes) invalidates the
// shortcut. Retain no plaintext and install just one listener per live document.
const captures = new WeakMap<PageDocument["doc"], symbol | null>();

export function captureEditor(runtime: VaultRuntime, page: PageDocument) {
  const { doc, id } = page;
  const captured = snapshot(runtime, page);
  if (!captures.has(doc)) doc.on("afterTransaction", () => captures.set(doc, null));
  const directCapture = Symbol();
  captures.set(doc, directCapture);
  const { crdt: _crdt, ...item } = captured.value;
  return { item, mode: { id, doc, captured: { ...captured, liveDoc: doc, directCapture } } };
}

type Edit = {
  removal?: Set<string>;
  item: Item;
  previous?: Item;
  deleted: boolean;
  mode: SaveMode;
};

function snapshot(runtime: VaultRuntime, page: PageDocument): Snapshot {
  const crdt = requireValue(runtime.crdt);
  return {
    value: crdt.snapshotPage(page),
    deleted: crdt.pageDeleted(page),
    revision: page.storedRevision,
  };
}

function openSnapshot(runtime: VaultRuntime, source: Snapshot) {
  const page = requireValue(runtime.crdt).loadPage(source.value, source.value.id, source.deleted);
  page.storedRevision = source.revision;
  return page;
}

function applyEdit(runtime: VaultRuntime, page: PageDocument, edit: Edit) {
  if (typeof edit.mode === "object") return;
  requireValue(runtime.crdt).editPage(
    page,
    edit.item,
    edit.mode === "restore" ? undefined : edit.previous,
    edit.deleted,
  );
}

export type PendingPageEdit = {
  removal?: Set<string>;
  vault: VaultTarget;
  ready: Promise<Snapshot>;
  retry: () => Promise<Snapshot>;
  release: () => void;
};

// Keep the submitted local branch separate from remote merges until each queued edit is staged.
export class PageEditStaging {
  private get pending() {
    return this.runtime.pendingPageEdits;
  }

  constructor(private runtime: VaultRuntime) {}

  stage(
    edit: Edit,
    vault: VaultTarget,
    load: () => Promise<PageDocument>,
    assertScope: () => void,
  ) {
    const { runtime } = this;
    const id = edit.item.id;
    const previous = this.pending.get(id);
    const live = runtime.pageDocuments.get(id);
    const captured =
      typeof edit.mode === "object" ? edit.mode.captured : live && snapshot(runtime, live);
    const prepare = (prior?: Promise<Snapshot>) =>
      this.prepare(edit, { previous: prior, captured, load, assertScope });
    const entry: PendingPageEdit = {
      removal: edit.removal ?? previous?.removal,
      vault,
      ready: prepare(previous?.ready),
      retry: () => {
        entry.ready = entry.ready.catch(() => {
          assertScope();
          return prepare(previous?.retry());
        });
        return entry.ready;
      },
      release: () => {
        entry.removal?.clear();
        if (this.pending.get(id) === entry) this.pending.delete(id);
      },
    };
    entry.ready.catch(() => {});
    this.pending.set(id, entry);
    return entry;
  }

  retry(id: string) {
    const entry = this.pending.get(id);
    if (!entry) return;
    const ready = entry.retry();
    ready.catch(() => {});
    return { vault: entry.vault, ready, release: entry.release, removal: entry.removal };
  }

  private async prepare(
    edit: Edit,
    {
      previous,
      captured,
      load,
      assertScope,
    }: {
      previous?: Promise<Snapshot>;
      captured?: Snapshot;
      load: () => Promise<PageDocument>;
      assertScope: () => void;
    },
  ) {
    const { runtime } = this;
    const prior = await previous;
    assertScope();
    // Successive snapshots of the same Y.Doc already include earlier operations
    // and deletions. A staged metadata edit or a merged branch may not be live yet.
    if (
      captured &&
      typeof edit.mode === "object" &&
      (!prior ||
        (prior.directCapture &&
          prior.liveDoc === edit.mode.doc &&
          prior.value.crdt.base === captured.value.crdt.base))
    ) {
      return captured;
    }
    const source = captured ?? prior ?? snapshot(runtime, await load());
    assertScope();
    const page = openSnapshot(runtime, prior ?? source);
    try {
      applyEdit(runtime, page, edit);
      if (prior && captured) this.mergeCaptured(page, captured);
      const next = snapshot(runtime, page);
      const liveDoc = typeof edit.mode === "object" ? edit.mode.doc : undefined;
      return liveDoc ? { ...next, liveDoc } : next;
    } finally {
      page.doc.destroy();
    }
  }

  private mergeCaptured(page: PageDocument, source: Snapshot) {
    const captured = openSnapshot(this.runtime, source);
    try {
      if (!requireValue(this.runtime.crdt).mergePage(page, captured)) {
        throw new Error("ページの変更履歴が一致しません");
      }
    } finally {
      captured.doc.destroy();
    }
  }
}

type PageWrite = Scope & {
  store: LocalStore;
  key: CryptoKey;
  vault: { id: string; keyVersion: number };
};

async function mergePersistedPage(write: PageWrite, page: PageDocument, row: LocalItem) {
  const { runtime, vault, assertScope } = write;
  if (row.item.vaultId !== vault.id) throw new Error("アイテムの保管庫が一致しません");
  const crdt = requireValue(runtime.crdt);
  const value = await decryptItem(itemKey(runtime.keys, row.item), row.item);
  assertScope();
  const remote = crdt.loadPage(value, row.item.revisionId, row.item.deleted);
  try {
    return crdt.mergePage(page, remote);
  } finally {
    remote.doc.destroy();
  }
}

function mergeLive(write: PageWrite, page: PageDocument) {
  const live = write.runtime.pageDocuments.get(page.id);
  if (live && requireValue(write.runtime.crdt).mergePage(live, page)) return live;
}

function sourceEditor(runtime: VaultRuntime, source: Snapshot) {
  const live = runtime.pageDocuments.get(source.value.id);
  if (source.liveDoc && live?.doc === source.liveDoc && live.base === source.value.crdt.base) {
    return live;
  }
}

// Operations in a direct capture already belong to this live Y.Doc, even if
// later edits have overtaken the write. Merged branches still need comparison.
function includedEditor(runtime: VaultRuntime, source: Snapshot) {
  const live = sourceEditor(runtime, source);
  if (
    live &&
    (source.directCapture || requireValue(runtime.crdt).matchesSnapshot(live, source.value))
  ) {
    return live;
  }
}

async function prepareWrite(write: PageWrite, source: Snapshot, unchanged: boolean) {
  const { runtime, store, key, vault, assertScope } = write;
  assertScope();
  const id = source.value.id;
  let page = unchanged ? undefined : openSnapshot(runtime, source);
  try {
    const live = runtime.pageDocuments.get(id);
    if (page && source.liveDoc && live?.doc === source.liveDoc) {
      requireValue(runtime.crdt).mergePage(page, live);
    }
    const row = await store.items.get(id);
    assertScope();
    let conflict: LocalItem | undefined;
    if (row && row.item.revisionId !== source.revision) {
      page ??= openSnapshot(runtime, source);
      if (!(await mergePersistedPage(write, page, row))) conflict = row;
    }
    const current = page ? snapshot(runtime, page) : source;
    const encrypted = await encryptPage(
      key,
      { vaultId: vault.id, keyVersion: vault.keyVersion, id, deleted: current.deleted },
      current.value,
      row?.item,
    );
    assertScope();
    return { source: current, encrypted, expectedRevision: row?.item.revisionId ?? null, conflict };
  } finally {
    page?.doc.destroy();
  }
}

type PreparedWrite = Awaited<ReturnType<typeof prepareWrite>>;

async function commitWrites(write: PageWrite, prepared: PreparedWrite[]) {
  const { store, assertScope } = write;
  const commit = async ({ encrypted, expectedRevision, conflict }: PreparedWrite) => {
    assertScope();
    if (conflict) await saveConflictDraft(store, encrypted, conflict);
    else await store.save(encrypted, expectedRevision);
  };
  if (prepared.length === 1) return commit(prepared[0]);
  await store.transaction(
    "rw",
    [store.items, store.queue, store.revisions, store.conflicts],
    async () => {
      for (const entry of prepared) await commit(entry);
    },
  );
}

function publishSnapshot(write: PageWrite, prepared: PreparedWrite) {
  const { runtime } = write;
  const unchanged = includedEditor(runtime, prepared.source);
  if (unchanged) {
    unchanged.storedRevision = prepared.encrypted.revisionId;
    return;
  }
  const page = openSnapshot(runtime, prepared.source);
  const live = mergeLive(write, page);
  if (live) {
    live.storedRevision = prepared.encrypted.revisionId;
    page.doc.destroy();
  } else {
    runtime.pageDocuments.get(page.id)?.doc.destroy();
    page.storedRevision = prepared.encrypted.revisionId;
    runtime.pageDocuments.set(page.id, page);
  }
}

function publishWrite(write: PageWrite, prepared: PreparedWrite) {
  publishSnapshot(write, prepared);
  const { crdt: _crdt, ...item } = prepared.source.value;
  return { encrypted: prepared.encrypted, item, deleted: prepared.source.deleted };
}

// Refresh a queued direct capture from the same branch before the first
// await. A preceding commit may have advanced its stored revision as well.
function currentEditorSnapshot(runtime: VaultRuntime, source: Snapshot) {
  const live = includedEditor(runtime, source);
  if (!live) return;
  if (!source.directCapture) return source;
  return captures.get(live.doc) === source.directCapture
    ? { ...source, revision: live.storedRevision }
    : captureEditor(runtime, live).mode.captured;
}

// All ordinary page writes share revision CAS; multi-page writes commit as a single transaction.
export async function persistEditedPages(write: PageWrite, staged: Snapshot[]) {
  write.assertScope();
  const current = staged.length === 1 && currentEditorSnapshot(write.runtime, staged[0]);
  const sources = current ? [current] : staged;
  const unchanged = !!current;
  if (!unchanged) {
    for (const source of sources) {
      const page = openSnapshot(write.runtime, source);
      try {
        mergeLive(write, page);
      } finally {
        page.doc.destroy();
      }
    }
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    const prepared: PreparedWrite[] = [];
    for (const source of sources) {
      prepared.push(await prepareWrite(write, source, unchanged && attempt === 0));
    }
    try {
      await commitWrites(write, prepared);
    } catch (error) {
      if (!(error instanceof StaleLocalRevisionError)) throw error;
      continue;
    }
    write.assertScope();
    return prepared.map((entry) => publishWrite(write, entry));
  }
  throw new StaleLocalRevisionError();
}

export function resolveStagedWriteTarget(
  runtime: VaultRuntime,
  currentVault: VaultTarget | undefined,
  entries: readonly { vault: VaultTarget }[],
): { vault: VaultTarget; key: CryptoKey } {
  const stagedVault = requireValue(entries[0]).vault;
  if (
    !currentVault ||
    currentVault.id !== stagedVault.id ||
    entries.some(({ vault }) => vault.id !== stagedVault.id)
  ) {
    throw new Error("保管庫が変更されました");
  }
  const currentKey =
    runtime.keys.get(`${currentVault.id}:${currentVault.keyVersion}`) ??
    (currentVault.keyVersion === 1 ? runtime.keys.get(currentVault.id) : undefined);
  if (currentKey) return { vault: currentVault, key: currentKey };
  const keyVersion = Math.max(...entries.map(({ vault }) => vault.keyVersion));
  return {
    vault: { id: stagedVault.id, keyVersion },
    key: itemKey(runtime.keys, { vaultId: stagedVault.id, keyVersion }),
  };
}

export async function awaitSettledWrites(runtime: VaultRuntime) {
  window.dispatchEvent(new Event("veylo:flush"));
  let pendingWrites: Promise<void>;
  do {
    pendingWrites = runtime.writes;
    await pendingWrites.catch(() => {});
  } while (pendingWrites !== runtime.writes);
}

export async function finishReadOnlyRetry(runtime: VaultRuntime, actions: Dependencies) {
  if (runtime.dirtyPages.size > 0) assertWorkspaceWritable();
  const vaultId = actions.scope.notesVault()?.id;
  const hasKey = Boolean(vaultId && runtime.keys.has(vaultId));
  runtime.generation++;
  actions.documents.clearPages(false);
  useVault.setState({ items: [], ...(hasKey ? {} : { selected: null }) });
  if (!hasKey) return;
  await actions.reading.refresh();
  const after = useVault.getState();
  if (after.selected && !after.items.some((item) => item.id === after.selected)) {
    useVault.setState({ selected: after.items.at(0)?.id ?? null });
  }
}
