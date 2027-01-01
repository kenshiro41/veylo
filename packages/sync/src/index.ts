import * as v from "valibot";
import { api, ApiError } from "@veylo/api-client";
import {
  type EncryptedItem,
  type KeyBundle,
  type Mutation,
  type SyncEvent,
  conflictSchema,
  encryptedItemSchema,
  equalRecords,
} from "@veylo/shared";
import {
  retirePage,
  assertConflictVersion,
  type LocalStore,
  type LocalRevision,
} from "@veylo/storage";
type SyncTransport = Pick<typeof api.v1.sync, "pull" | "push"> & {
  canPush?: (item: EncryptedItem) => Promise<boolean>;
};
// Validation may inspect the current snapshot of this item before it is replaced.
type ValidateItem = (item: EncryptedItem) => Promise<void | boolean | "unauthenticated">;
type ValidatedEvent = { event: SyncEvent; validation: Awaited<ReturnType<ValidateItem>> };
function assertAcknowledgement(queued: Mutation, event: SyncEvent) {
  if (
    event.mutationId !== queued.id ||
    event.item.revisionId !== queued.id ||
    !equalRecords(
      v.parse(encryptedItemSchema, event.item),
      v.parse(encryptedItemSchema, queued.item),
    )
  ) {
    throw new Error("同期応答が送信した変更と一致しません");
  }
}
function isReplayAcknowledgement(
  revision: LocalRevision | undefined,
  version: number,
  baseVersion: number,
) {
  if (!revision) return false;
  if (revision.version !== undefined) return revision.version === version;
  if (revision.initialBaseVersion === null || revision.baseVersion === undefined) return true;
  if (revision.initialBaseVersion === undefined) return false;
  return version > revision.initialBaseVersion && version <= baseVersion;
}
async function assertAcknowledgementVersion(db: LocalStore, queued: Mutation, event: SyncEvent) {
  if (event.version !== queued.baseVersion + 1) {
    if (
      !isReplayAcknowledgement(await db.revisions.get(queued.id), event.version, queued.baseVersion)
    ) {
      throw new Error("同期応答が送信した変更と一致しません");
    }
  }
}

async function acknowledge(db: LocalStore, queued: Mutation, event: SyncEvent) {
  await db.transaction("rw", [db.items, db.queue, db.revisions, db.meta], async () => {
    await assertAcknowledgementVersion(db, queued, event);
    const headKey = `sync-head:${event.item.vaultId}`;
    const head = Number((await db.meta.get(headKey))?.value ?? 0);
    if (event.cursor > head) await db.meta.put({ key: headKey, value: event.cursor });
    const latest = await db.items.get(queued.item.id);
    if (latest && event.version > latest.version) {
      await db.items.put({ ...latest, version: event.version });
    }
    await db.queue.delete(queued.id);
    await db.queue
      .where("item.id")
      .equals(queued.item.id)
      .filter((mutation) => event.version > mutation.baseVersion)
      .modify({ baseVersion: event.version });
    await db.acknowledgeRevision(event.item.id, event.item.revisionId, event.version);
    if (!latest || event.version >= latest.version) {
      await db.meta.delete(`quarantine:${event.item.vaultId}:${event.item.id}`);
    }
  });
}
async function recordConflict(
  db: LocalStore,
  mutation: Mutation,
  error: unknown,
  validate?: ValidateItem,
) {
  if (!(error instanceof ApiError) || error.status !== 409) throw error;
  const conflict = v.parse(conflictSchema, error.data);
  const remote = conflict.item;
  if (remote.id !== mutation.item.id || remote.vaultId !== mutation.item.vaultId) {
    throw new Error("同期応答が送信した変更と一致しません");
  }
  const validation = await validate?.(remote);
  if (validation === "unauthenticated") {
    await db.meta.put({
      key: `unverified:${remote.vaultId}:${remote.id}`,
      value: { item: remote },
    });
    return;
  }
  await db.transaction(
    "rw",
    [db.items, db.queue, db.conflicts, db.revisions, db.meta],
    async () => {
      const local = await assertConflictVersion(db, conflict, mutation.baseVersion);
      if (validation === false) {
        await db.quarantine(remote, conflict.version);
        return;
      }
      if (
        local &&
        remote.navigation?.purged &&
        remote.deleted &&
        validate &&
        conflict.version > local.version
      ) {
        await retirePage(db, remote, conflict.version);
        return;
      }
      if (local) {
        await db.conflicts.put({
          id: mutation.item.id,
          local: local.item,
          remote,
          version: conflict.version,
        });
      }
    },
  );
}
const concurrency = 4;

// Stop before a repeated item so its next revision observes the preceding write.
function distinctPrefix<T extends Mutation | SyncEvent | undefined>(entries: T[]): T[] {
  const seen = new Set<string>();
  for (const [index, entry] of entries.entries()) {
    if (!entry) continue;
    if (seen.has(entry.item.id)) return entries.slice(0, index);
    seen.add(entry.item.id);
  }
  return entries;
}

function unwrap<T>(result: PromiseSettledResult<T>): T {
  if (result.status === "rejected") throw result.reason;
  return result.value;
}

async function pushQueue(
  db: LocalStore,
  transport: Pick<SyncTransport, "push" | "canPush">,
  {
    bundle,
    vaultId,
    validate,
    changedIds,
  }: {
    bundle: KeyBundle | undefined;
    vaultId?: string;
    validate?: ValidateItem;
    changedIds: Set<string>;
  },
) {
  const vaults = bundle && new Map(bundle.vaults.map((vault) => [vault.id, vault]));
  const queue = vaultId ? db.queue.where("item.vaultId").equals(vaultId) : db.queue.toCollection();
  const keys = await queue.primaryKeys();
  for (let start = 0; start < keys.length;) {
    // Read only this wave so preceding ACKs and edits can rebase or remove later entries.
    const pending = await db.queue.bulkGet(keys.slice(start, start + concurrency));
    const batch = distinctPrefix(pending);
    start += batch.length;
    const eligible = batch.filter((mutation): mutation is Mutation => {
      if (!mutation) return false;
      const vault = vaults?.get(mutation.item.vaultId);
      if (vaults && !vault && !vaultId) throw new Error("不正な保管庫の同期要求を検出しました");
      return !vault || vault.kind === "notes";
    });
    const conflicts = await db.conflicts.bulkGet(eligible.map((mutation) => mutation.item.id));
    // Drain in-flight writes before releasing the browser lock, even on failure.
    const results = await Promise.allSettled(
      eligible.map(async (queued, i) => {
        if (conflicts[i] || (transport.canPush && !(await transport.canPush(queued.item)))) return;
        await pushMutation(db, transport, queued, validate);
        changedIds.add(queued.item.id);
      }),
    );
    for (const result of results) unwrap(result);
  }
}
async function pushMutation(
  db: LocalStore,
  transport: Pick<SyncTransport, "push">,
  queued: Mutation,
  validate?: ValidateItem,
) {
  try {
    const event = await transport.push(queued);
    assertAcknowledgement(queued, event);
    await acknowledge(db, queued, event);
  } catch (error) {
    await recordConflict(db, queued, error, validate);
  }
}
function inScope(bundle: KeyBundle | undefined, vaultId: string | undefined, id: string) {
  return vaultId ? id === vaultId : !bundle || bundle.vaults.some((vault) => vault.id === id);
}
export function assertCursor(page: Awaited<ReturnType<SyncTransport["pull"]>>, cursor: number) {
  if (page.cursor < cursor || (page.more && page.cursor === cursor)) {
    throw new Error("同期カーソルの巻き戻しを検出しました");
  }
  if (page.cursor !== (page.events.at(-1)?.cursor ?? cursor)) {
    throw new Error("同期カーソルがイベントと一致しません");
  }
}
async function assertHistoryHead(
  db: LocalStore,
  bundle: KeyBundle | undefined,
  vaultId: string | undefined,
  cursor: number,
) {
  const ids = vaultId ? [vaultId] : bundle?.vaults.map((vault) => vault.id);
  const heads = ids
    ? await db.meta.bulkGet(ids.map((id) => `sync-head:${id}`))
    : await db.meta.where("key").startsWith("sync-head:").toArray();
  if (heads.some((head) => Number(head?.value) > cursor)) {
    throw new Error("確認済みの同期履歴の欠落を検出しました");
  }
}
async function pullChanges(
  db: LocalStore,
  pull: SyncTransport["pull"],
  {
    bundle,
    vaultId,
    validate,
    changedIds,
  }: {
    bundle: KeyBundle | undefined;
    vaultId?: string;
    validate?: ValidateItem;
    changedIds: Set<string>;
  },
) {
  const personalScope = !vaultId || bundle?.vaults.some((vault) => vault.id === vaultId);
  const sharedVaultId = personalScope ? undefined : vaultId;
  const cursorKey = sharedVaultId ? `cursor:${sharedVaultId}` : "cursor";
  let cursor = Number((await db.meta.get(cursorKey))?.value ?? 0);
  let more = true;
  while (more) {
    const page = await pull(cursor);
    assertCursor(page, cursor);
    cursor = await applyEvents(db, page, {
      cursor,
      bundle,
      sharedVaultId,
      validate,
      changedIds,
    });
    more = page.more;
    if (!more) await assertHistoryHead(db, bundle, sharedVaultId, cursor);
    await db.meta.put({ key: cursorKey, value: cursor });
  }
}
async function applyEvents(
  db: LocalStore,
  page: Awaited<ReturnType<SyncTransport["pull"]>>,
  {
    cursor,
    bundle,
    sharedVaultId,
    validate,
    changedIds,
  }: {
    cursor: number;
    bundle: KeyBundle | undefined;
    sharedVaultId: string | undefined;
    validate?: ValidateItem;
    changedIds: Set<string>;
  },
) {
  const pending = new Map<string, ValidatedEvent>();
  for (let start = 0; start < page.events.length;) {
    const batch = distinctPrefix(page.events.slice(start, start + concurrency));
    if (batch.some((event) => pending.has(event.item.id))) await applyValidatedEvents(db, pending);
    const results = await Promise.allSettled(
      batch.map(async (event, i) => {
        const previous = page.events[start + i - 1]?.cursor ?? cursor;
        if (event.cursor <= previous) throw new Error("同期イベントの順序が不正です");
        if (event.cursor > page.cursor || !inScope(bundle, sharedVaultId, event.item.vaultId)) {
          throw new Error("不正な同期イベント");
        }
        return { event, validation: await validate?.(event.item) };
      }),
    );
    try {
      for (const result of results) {
        const validated = unwrap(result);
        const { id } = validated.event.item;
        pending.set(id, validated);
        changedIds.add(id);
      }
    } catch (error) {
      // Keep the verified prefix without advancing the page checkpoint.
      await applyValidatedEvents(db, pending);
      throw error;
    }
    start += batch.length;
  }
  await applyValidatedEvents(db, pending);
  return page.cursor;
}
async function applyValidatedEvents(db: LocalStore, pending: Map<string, ValidatedEvent>) {
  if (!pending.size) return;
  await db.transaction(
    "rw",
    [db.items, db.queue, db.conflicts, db.revisions, db.meta],
    async () => {
      for (const { event, validation } of pending.values()) {
        await storeValidatedEvent(db, event, validation);
      }
    },
  );
  pending.clear();
}
export async function applyReceivedEvent(
  db: LocalStore,
  event: SyncEvent,
  validate: ValidateItem,
  contiguous = true,
) {
  const validation = await validate(event.item);
  const { id, vaultId } = event.item;
  const receipt = `body-receipt:${vaultId}:${id}`;
  await db.transaction(
    "rw",
    [db.items, db.queue, db.conflicts, db.revisions, db.meta],
    async () => {
      await storeValidatedEvent(db, event, validation);
      if (validation === false || validation === "unauthenticated") {
        if (contiguous) await db.meta.put({ key: receipt, value: event.version });
        return;
      }
      await db.meta.delete(receipt);
      await db.meta.delete(`unverified:${vaultId}:${id}`);
    },
  );
}
async function storeValidatedEvent(
  db: LocalStore,
  event: SyncEvent,
  validation: ValidatedEvent["validation"],
) {
  if (validation === "unauthenticated") {
    // The pull cursor records receipt; unverified metadata never advances trusted state.
    const item = event.item;
    await db.meta.put({ key: `unverified:${item.vaultId}:${item.id}`, value: { item } });
  } else if (validation === false) {
    await db.quarantine(event.item, event.version, event.cursor);
  } else {
    await db.apply(event);
  }
}
export function withSyncLock<T>(run: () => Promise<T>): Promise<T> {
  const browser: { navigator?: Partial<Pick<Navigator, "locks">> } = globalThis;
  const locks = browser.navigator?.locks;
  if (locks) return locks.request("veylo-sync", run);
  return run();
}
export async function synchronize(
  db: LocalStore,
  transport: Partial<SyncTransport> = api.v1.sync,
  vaultId?: string,
  validate?: ValidateItem,
): Promise<{ changedIds: string[] }> {
  const run = async () => {
    const bundle = await db.bundle();
    const changedIds = new Set<string>();
    if (transport.push) {
      await pushQueue(
        db,
        { push: transport.push, canPush: transport.canPush },
        { bundle, vaultId, validate, changedIds },
      );
    }
    if (transport.pull) {
      await pullChanges(db, transport.pull, { bundle, vaultId, validate, changedIds });
    }
    return { changedIds: [...changedIds] };
  }; // A browser-wide lock also serializes sync across open tabs.
  return withSyncLock(run);
}
