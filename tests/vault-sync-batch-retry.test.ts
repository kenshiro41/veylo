import * as v from "valibot";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { VaultSocket } from "@/application/sync/page-socket.client";
import { runtime } from "@/application/vault-runtime.client";
import { lockVault, openVault, syncNow, useVault } from "@/application/vault.client";
import { createItem, pageMetadata, type Item } from "../packages/core/src/index";
import { encryptItem, encryptPageMetadata } from "../packages/crypto/src/index";
import { type SyncEvent } from "../packages/shared/src/index";
import { navigationEvent } from "../packages/shared/src/index";
import { syncEvent } from "./fixtures/encrypted";
import { routeApi } from "./fixtures/http";
import { requireValue } from "./fixtures/required";
import { testSession } from "./fixtures/session";
import { FakeSocket } from "./fixtures/socket";
import { currentDb, initial, mockApi, registerFixtureHooks } from "./vault.fixture";

registerFixtureHooks();

it.for(["HTTP", "WebSocket"] as const)(
  "projects interrupted %s batches before publishing sync completion",
  async (transport) => {
    const vaultId = requireValue(useVault.getState().workspaceId);
    const key = requireValue(initial.keys.get(vaultId));
    const db = currentDb();
    async function event(item: Item, version: number, cursor: number, deleted = false) {
      const nav = await encryptPageMetadata(
        key,
        { id: item.id, vaultId, keyVersion: 1, deleted },
        v.parse(pageMetadata, item),
      );
      return syncEvent(
        await encryptItem(key, vaultId, 1, item.id, item, deleted, nav),
        version,
        cursor,
      );
    }
    const old = { ...createItem(), title: "Old" };
    const removed = { ...createItem(), title: "Removed" };
    await db.apply(await event(old, 1, 1));
    await db.apply(await event(removed, 1, 2));
    await db.meta.bulkPut([
      { key: "cursor", value: 2 },
      { key: `navigation-cursor:${vaultId}`, value: 2 },
    ]);
    await lockVault();
    await openVault(initial.recoveryKey);
    const first = [
      await event({ ...old, title: "Updated" }, 2, 3),
      await event(removed, 2, 4, true),
      await event({ ...createItem(), title: "A" }, 1, 5),
    ];
    const last = await event({ ...createItem(), title: "B" }, 1, 6);
    const cursors: number[] = [];
    const pull = createInterruptedPull(cursors, first, last);
    const session = testSession();
    mockApi(createCursorPullHandler(pull));
    configureTransport(transport, session, vaultId, pull);
    useVault.setState({ session });
    const completed: string[][] = [];
    const unsubscribe = subscribeSyncedTitles(completed);
    onTestFinished(() => {
      unsubscribe();
      runtime.socket?.close();
      runtime.socket = undefined;
    });
    await expect(syncNow()).rejects.toThrow("interrupted");
    expect(completed).toStrictEqual([]);
    await syncNow();
    expect(cursors).toStrictEqual([2, 5, 5]);
    expect(completed[0]).toStrictEqual(["A", "B", "Updated"]);
    expect(useVault.getState().syncStatus).toBe("同期済み");

    const fullRead = vi.spyOn(db, "itemsByVault");
    await syncNow();
    expect(cursors).toStrictEqual([2, 5, 5, 6]);
    expect(fullRead).not.toHaveBeenCalled();
  },
);

function createInterruptedPull(cursors: number[], first: SyncEvent[], last: SyncEvent) {
  return (cursor: number) => {
    cursors.push(cursor);
    if (cursor === 6) return { events: [], cursor, more: false };
    if (cursor === 2) return { events: first, cursor: 5, more: true };
    if (cursors.length === 2) throw new TypeError("interrupted");
    return { events: [last], cursor: 6, more: false };
  };
}

function createCursorPullHandler(pull: ReturnType<typeof createInterruptedPull>) {
  return routeApi({ "/api/keys": () => ({ bundle: initial.bundle, version: 1 }) }, (path) =>
    pull(Number(new URL(path, location.origin).searchParams.get("cursor"))),
  );
}

function configureTransport(
  transport: "HTTP" | "WebSocket",
  session: ReturnType<typeof testSession>,
  vaultId: string,
  pull: ReturnType<typeof createInterruptedPull>,
) {
  if (transport !== "WebSocket") return;
  vi.stubGlobal("WebSocket", FakeSocket);
  const socket = new VaultSocket(
    { session, changed: vi.fn(), status: vi.fn(), failed: vi.fn(), accessChanged: vi.fn() },
    vaultId,
  );
  socket.selective = true;
  socket.read = async (cursor, pageId) => {
    if (pageId) return { events: [], cursor, more: false };
    const batch = pull(cursor);
    return { ...batch, events: batch.events.map((e) => navigationEvent(e)) };
  };
  runtime.socket = socket;
}

function subscribeSyncedTitles(completed: string[][]) {
  return useVault.subscribe((state) => {
    if (state.syncStatus === "同期済み") {
      completed.push(state.items.map((item) => item.title).toSorted());
    }
  });
}
