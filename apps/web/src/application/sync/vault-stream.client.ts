import * as v from "valibot";
import type { VaultSocket } from "@/application/sync/page-socket.client";
import { useVault, type VaultRuntime } from "@/application/vault-state.client";
import { ApiError } from "@veylo/api-client";
import { type Item, pageMetadata } from "@veylo/core";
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
import { type LocalStore } from "@veylo/storage";
import { applyReceivedEvent } from "@veylo/sync";

export async function openNavigation(keys: Unlocked, page: NavigationEvent["page"]) {
  const value = v.parse(pageMetadata, await decryptPageMetadata(itemKey(keys, page), page));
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
  const metadata = v.parse(pageMetadata, value);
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
export async function navigationCursor(store: LocalStore, vaultId: string) {
  return Number((await store.meta.get(cursorKey(vaultId)))?.value ?? 0);
}
export async function pageVersion(store: LocalStore, vaultId: string, id: string) {
  const [body, conflict, rejected] = await Promise.all([
    store.items.get(id),
    store.conflicts.get(id),
    store.meta.get(`body-receipt:${vaultId}:${id}`),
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
    private onNavigationVerified?: (
      vaultId: string,
      event: NavigationEvent,
      metadata: Omit<Item, "blocks">,
    ) => void,
  ) {}

  private async applyNavigation(
    store: LocalStore,
    event: NavigationEvent,
    vaultId: string,
    scope: { epoch: number; accountEpoch: number },
  ) {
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
          error instanceof v.ValiError ||
          (error instanceof DOMException && error.name === "OperationError")
        )
      ) {
        throw error;
      }
      this.report(new Error("認証できないページ一覧の更新を隔離しました"));
    });
    this.assertScope(scope.epoch, scope.accountEpoch);
    let cachedMetadata: Omit<Item, "blocks"> | undefined;
    await store.transaction("rw", store.meta, async () => {
      const key = `${navigationPrefix(vaultId)}${event.page.id}`;
      const warning = `unverified-navigation:${vaultId}:${event.page.id}`;
      if (verified) {
        const known = v.parse(
          v.optional(navigationEventSchema),
          (await store.meta.get(key))?.value,
        );
        if (!known || known.version < event.version) {
          await store.meta.put({ key, value: event });
          cachedMetadata = verified;
        }
        await store.meta.delete(warning);
      } else {
        await store.meta.put({ key: warning, value: event });
      }
      const currentCursor = Number((await store.meta.get(cursorKey(vaultId)))?.value ?? 0);
      if (event.cursor > currentCursor) {
        await store.meta.put({ key: cursorKey(vaultId), value: event.cursor });
      }
    });
    if (cachedMetadata) this.onNavigationVerified?.(vaultId, event, cachedMetadata);
  }

  private assertScope(epoch: number, accountEpoch: number) {
    if (epoch !== this.runtime.generation || accountEpoch !== this.runtime.accountGeneration) {
      throw new TypeError("保管庫が切り替わりました");
    }
  }

  private async applyBody(
    store: LocalStore,
    event: SyncEvent,
    vaultId: string,
    options: { epoch: number; accountEpoch: number; contiguous?: boolean },
  ) {
    const personal = useVault.getState().bundle?.vaults.some(({ id }) => id === event.item.vaultId);
    const notes = useVault.getState().bundle?.vaults.find(({ kind }) => kind === "notes")?.id;
    if (event.item.vaultId !== vaultId && !(vaultId === notes && personal)) {
      throw new Error("不正な保管庫の更新です");
    }
    this.assertScope(options.epoch, options.accountEpoch);
    await applyReceivedEvent(store, event, this.validate, options.contiguous ?? true);
  }

  private async applyNavigationEvent(
    store: LocalStore,
    event: NavigationEvent | SyncEvent,
    vaultId: string,
    scope: { epoch: number; accountEpoch: number },
  ) {
    if ("page" in event) return this.applyNavigation(store, event, vaultId, scope);
    // Historical clients sent a single authenticated snapshot for both streams.
    if (event.version > (await pageVersion(store, event.item.vaultId, event.item.id))) {
      await this.applyBody(store, event, vaultId, { ...scope, contiguous: false });
    }
    this.assertScope(scope.epoch, scope.accountEpoch);
    await store.transaction("rw", store.meta, async () => {
      const currentCursor = Number((await store.meta.get(cursorKey(vaultId)))?.value ?? 0);
      if (event.cursor > currentCursor) {
        await store.meta.put({ key: cursorKey(vaultId), value: event.cursor });
      }
    });
  }

  private async processLiveUpdate(
    store: LocalStore,
    update: StreamUpdate,
    state: {
      vaultId: string;
      selected: string | null;
      cursor: number;
      scope: { epoch: number; accountEpoch: number };
      changedIds: Set<string>;
    },
  ) {
    const { event, previous } = update;
    let cursor = state.cursor;
    let navigation = false;
    let page = false;
    if (previous !== undefined && event.cursor > cursor) {
      if (previous === cursor) {
        const nav = "page" in event ? event : navigationEvent(event);
        await this.applyNavigationEvent(store, nav, state.vaultId, state.scope);
        state.changedIds.add("page" in nav ? nav.page.id : nav.item.id);
        cursor = event.cursor;
      } else {
        navigation = true;
      }
    }
    if (!("page" in event) && event.item.id === state.selected) {
      const gap = await this.applyLiveBody(store, event, state.vaultId, state.scope);
      page = gap || page;
      if (!gap) state.changedIds.add(event.item.id);
    }
    return { cursor, navigation, page };
  }

  async live(updates: StreamUpdate[], vaultId: string, selected: string | null) {
    const store = this.runtime.requireStore();
    const scope = { epoch: this.runtime.generation, accountEpoch: this.runtime.accountGeneration };
    let cursor = await navigationCursor(store, vaultId);
    let navigation = false;
    let page = false;
    const changedIds = new Set<string>();
    for (const update of updates) {
      this.assertScope(scope.epoch, scope.accountEpoch);
      const step = await this.processLiveUpdate(store, update, {
        vaultId,
        selected,
        cursor,
        scope,
        changedIds,
      });
      cursor = step.cursor;
      navigation = navigation || step.navigation;
      page = page || step.page;
    }
    return { navigation, page, changedIds };
  }

  private async applyLiveBody(
    store: LocalStore,
    event: SyncEvent,
    vaultId: string,
    scope: { epoch: number; accountEpoch: number },
  ) {
    const version = await pageVersion(store, vaultId, event.item.id);
    if (event.version > version + 1) return true;
    if (event.version > version) await this.applyBody(store, event, vaultId, scope);
    return false;
  }

  async catchUp(socket: VaultSocket, vaultId: string, pageId?: string | null, subscribe = false) {
    const store = this.runtime.requireStore();
    const target = pageId === "" ? null : pageId;
    let cursor = target
      ? await pageVersion(store, vaultId, target)
      : await navigationCursor(store, vaultId);
    const scope = { epoch: this.runtime.generation, accountEpoch: this.runtime.accountGeneration };
    const changedIds = new Set<string>();
    let more: boolean;
    let first = true;
    do {
      this.assertScope(scope.epoch, scope.accountEpoch);
      const history = await socket.read(cursor, target, subscribe && first);
      this.assertScope(scope.epoch, scope.accountEpoch);
      await this.applyHistory(store, history, cursor, {
        vaultId,
        ...scope,
        pageId: target,
        changedIds,
      });
      cursor = history.cursor;
      more = history.more;
      first = false;
      if (target && subscribe && useVault.getState().selected !== target) return changedIds;
    } while (more);
    return changedIds;
  }

  private async applyHistory(
    store: LocalStore,
    { events, cursor, more }: Awaited<ReturnType<VaultSocket["read"]>>,
    start: number,
    scope: {
      vaultId: string;
      epoch: number;
      accountEpoch: number;
      pageId?: string | null;
      changedIds: Set<string>;
    },
  ) {
    const position = (event: NavigationEvent | SyncEvent) =>
      scope.pageId ? event.version : event.cursor;
    const last = events.at(-1);
    if (cursor !== (last ? position(last) : start) || (more && cursor <= start)) {
      throw new Error("ページ同期のカーソルが一致しません");
    }
    let after = start;
    for (const event of events) {
      if (position(event) <= after) throw new Error("ページ同期の順序が不正です");
      if (scope.pageId) {
        await this.applyHistoryBody(store, event, scope.pageId, { after, ...scope });
      } else {
        await this.applyNavigationEvent(store, event, scope.vaultId, scope);
      }
      scope.changedIds.add("page" in event ? event.page.id : event.item.id);
      after = position(event);
    }
  }

  private async applyHistoryBody(
    store: LocalStore,
    event: NavigationEvent | SyncEvent,
    pageId: string,
    scope: { after: number; vaultId: string; epoch: number; accountEpoch: number },
  ) {
    if ("page" in event || event.item.id !== pageId || event.version !== scope.after + 1) {
      throw new Error("ページ本文の履歴が欠落しています");
    }
    await this.applyBody(store, event, scope.vaultId, scope);
  }
}
