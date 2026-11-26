import * as vb from "valibot";
import type { VaultSocket } from "@/application/sync/page-socket.client";
import { db, useVault, type VaultRuntime } from "@/application/vault-state.client";
import { ApiError } from "@veylo/api-client";
import { pageMetadata } from "@veylo/core";
import {
  decryptPageMetadata,
  encryptItem,
  encryptPageMetadata,
  itemKey,
  type Unlocked,
} from "@veylo/crypto";
import {
  type EncryptedItem,
  type NavigationEvent,
  type SyncEvent,
  type StreamUpdate,
  navigationEventSchema,
  navigationEvent,
} from "@veylo/shared";
import { applyReceivedEvent } from "@veylo/sync";

export async function openNavigation(keys: Unlocked, page: NavigationEvent["page"]) {
  const value = vb.parse(pageMetadata, await decryptPageMetadata(itemKey(keys, page), page));
  if (value.id !== page.id) throw new SyntaxError("ページ一覧の識別情報が一致しません");
  return value;
}

export async function encryptPage(
  key: CryptoKey,
  { id, vaultId, keyVersion, deleted }: Omit<NavigationEvent["page"], "navigation">,
  value: unknown,
  previous?: EncryptedItem,
) {
  const ref = { id, vaultId, keyVersion, deleted };
  const metadata = vb.parse(pageMetadata, value);
  let navigation =
    previous?.keyVersion === keyVersion && previous.deleted === deleted
      ? previous.navigation
      : undefined;
  if (navigation) {
    const old = await decryptPageMetadata(key, { ...ref, navigation });
    if (JSON.stringify(old) !== JSON.stringify(metadata)) navigation = undefined;
  }
  navigation ??= await encryptPageMetadata(key, ref, metadata);
  return encryptItem(key, vaultId, keyVersion, id, value, deleted, navigation);
}

export const navigationPrefix = (vaultId: string) => `navigation:${vaultId}:`;
const cursorKey = (vaultId: string) => `navigation-cursor:${vaultId}`;
export async function navigationCursor(vaultId: string) {
  return Number((await db.meta.get(cursorKey(vaultId)))?.value ?? 0);
}
export async function pageVersion(vaultId: string, id: string) {
  const [body, conflict, rejected] = await Promise.all([
    db.items.get(id),
    db.conflicts.get(id),
    db.meta.get(`body-receipt:${vaultId}:${id}`),
  ]);
  return Math.max(
    body?.item.vaultId === vaultId ? body.version : 0,
    conflict?.remote.vaultId === vaultId ? conflict.version : 0,
    Number(rejected?.value ?? 0),
  );
}

type Validate = Parameters<typeof applyReceivedEvent>[2];
export class VaultStream {
  constructor(
    private runtime: VaultRuntime,
    private validate: Validate,
    private report: (error: unknown) => void,
  ) {}

  private async applyNavigation(event: NavigationEvent, vaultId: string, epoch: number) {
    if (event.page.vaultId !== vaultId) throw new Error("不正な保管庫のページ一覧です");
    const state = useVault.getState();
    const version =
      state.workspaces.find((entry) => entry.id === vaultId)?.keyVersion ??
      state.bundle?.vaults.find((entry) => entry.id === vaultId)?.keyVersion ??
      1;
    if (event.page.keyVersion > version) throw new ApiError(422, { error: "KEY_REFRESH_REQUIRED" });
    const verified = await openNavigation(this.runtime.keys, event.page).catch((error: unknown) => {
      if (
        !(
          error instanceof SyntaxError ||
          error instanceof vb.ValiError ||
          (error instanceof DOMException && error.name === "OperationError")
        )
      )
        throw error;
      this.report(new Error("認証できないページ一覧の更新を隔離しました"));
    });
    this.assertScope(epoch);
    await db.transaction("rw", db.meta, async () => {
      const key = `${navigationPrefix(vaultId)}${event.page.id}`;
      const warning = `unverified-navigation:${vaultId}:${event.page.id}`;
      if (verified) {
        const known = vb.parse(vb.optional(navigationEventSchema), (await db.meta.get(key))?.value);
        if (!known || known.version < event.version) await db.meta.put({ key, value: event });
        await db.meta.delete(warning);
      } else {
        await db.meta.put({ key: warning, value: event });
      }
      const currentCursor = Number((await db.meta.get(cursorKey(vaultId)))?.value ?? 0);
      if (event.cursor > currentCursor)
        await db.meta.put({ key: cursorKey(vaultId), value: event.cursor });
    });
  }

  private assertScope(epoch: number) {
    if (epoch !== this.runtime.generation) throw new TypeError("保管庫が切り替わりました");
  }

  private async applyBody(event: SyncEvent, vaultId: string, epoch: number, contiguous = true) {
    const personal = useVault.getState().bundle?.vaults.some(({ id }) => id === event.item.vaultId);
    const notes = useVault.getState().bundle?.vaults.find(({ kind }) => kind === "notes")?.id;
    if (event.item.vaultId !== vaultId && !(vaultId === notes && personal))
      throw new Error("不正な保管庫の更新です");
    this.assertScope(epoch);
    await applyReceivedEvent(db, event, this.validate, contiguous);
  }

  private async applyNavigationEvent(
    event: NavigationEvent | SyncEvent,
    vaultId: string,
    epoch: number,
  ) {
    if ("page" in event) return this.applyNavigation(event, vaultId, epoch);
    // Historical clients sent a single authenticated snapshot for both streams.
    if (event.version > (await pageVersion(event.item.vaultId, event.item.id)))
      await this.applyBody(event, vaultId, epoch, false);
    this.assertScope(epoch);
    await db.transaction("rw", db.meta, async () => {
      const currentCursor = Number((await db.meta.get(cursorKey(vaultId)))?.value ?? 0);
      if (event.cursor > currentCursor)
        await db.meta.put({ key: cursorKey(vaultId), value: event.cursor });
    });
  }

  async live(updates: StreamUpdate[], vaultId: string, selected: string | null) {
    const epoch = this.runtime.generation;
    let cursor = await navigationCursor(vaultId);
    let navigation = false;
    let page = false;
    for (const { event, previous } of updates) {
      this.assertScope(epoch);
      if (previous !== undefined && event.cursor > cursor) {
        if (previous === cursor) {
          await this.applyNavigationEvent(
            "page" in event ? event : navigationEvent(event),
            vaultId,
            epoch,
          );
          cursor = event.cursor;
        } else navigation = true;
      }
      if (!("page" in event) && event.item.id === selected)
        page = (await this.applyLiveBody(event, vaultId, epoch)) || page;
    }
    return { navigation, page };
  }

  private async applyLiveBody(event: SyncEvent, vaultId: string, epoch: number) {
    const version = await pageVersion(vaultId, event.item.id);
    if (event.version > version + 1) return true;
    if (event.version > version) await this.applyBody(event, vaultId, epoch);
    return false;
  }

  async catchUp(socket: VaultSocket, vaultId: string, pageId?: string | null, subscribe = false) {
    const target = pageId === "" ? null : pageId;
    let cursor = target ? await pageVersion(vaultId, target) : await navigationCursor(vaultId);
    const epoch = this.runtime.generation;
    let more: boolean;
    let first = true;
    do {
      this.assertScope(epoch);
      const history = await socket.read(cursor, target, subscribe && first);
      this.assertScope(epoch);
      await this.applyHistory(history, cursor, { vaultId, epoch, pageId: target });
      cursor = history.cursor;
      more = history.more;
      first = false;
      if (target && subscribe && useVault.getState().selected !== target) return;
    } while (more);
  }

  private async applyHistory(
    { events, cursor, more }: Awaited<ReturnType<VaultSocket["read"]>>,
    start: number,
    { vaultId, epoch, pageId }: { vaultId: string; epoch: number; pageId?: string | null },
  ) {
    const position = (event: NavigationEvent | SyncEvent) =>
      pageId ? event.version : event.cursor;
    const last = events.at(-1);
    if (cursor !== (last ? position(last) : start) || (more && cursor <= start))
      throw new Error("ページ同期のカーソルが一致しません");
    let after = start;
    for (const event of events) {
      if (position(event) <= after) throw new Error("ページ同期の順序が不正です");
      if (pageId) {
        await this.applyHistoryBody(event, pageId, after, { vaultId, epoch });
      } else {
        await this.applyNavigationEvent(event, vaultId, epoch);
      }
      after = position(event);
    }
  }

  private async applyHistoryBody(
    event: NavigationEvent | SyncEvent,
    pageId: string,
    after: number,
    { vaultId, epoch }: { vaultId: string; epoch: number },
  ) {
    if ("page" in event || event.item.id !== pageId || event.version !== after + 1)
      throw new Error("ページ本文の履歴が欠落しています");
    await this.applyBody(event, vaultId, epoch);
  }
}
