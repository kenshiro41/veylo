import * as v from "valibot";
import { expect, it, vi } from "vite-plus/test";
import {
  connect,
  disconnect,
  lockVault,
  openVault,
  report,
  save,
  syncNow,
  useVault,
  verifyMaster,
} from "@/application/vault.client";
import { ApiError } from "../packages/api-client/src/index";
import { createItem } from "../packages/core/src/index";
import {
  encryptAttachment,
  unlock,
  rotateVaultWithNewAccessKey,
  decryptAttachment,
} from "../packages/crypto/src/index";
import { type SyncEvent, mutationSchema } from "../packages/shared/src/index";
import { syncPullResponse, syncEvent } from "./fixtures/encrypted";
import { jsonBody } from "./fixtures/http";
import { requireValue } from "./fixtures/required";
import { testSession } from "./fixtures/session";
import { currentDb, registerFixtureHooks, initial, mockApi } from "./vault.fixture";
registerFixtureHooks();
it.each([false, true])(
  "upgrades offline edits and attachments after rotation, including lost uploads: %s",
  async (alreadyUploaded) => {
    const item = createItem();
    await save(item);
    const vault = initial.bundle.vaults[0];
    const original = await encryptAttachment(
      requireValue(initial.keys.get(vault.id)),
      vault.id,
      1,
      new Uint8Array([7, 8, 9]),
    );
    await currentDb().attachments.put({ id: original.id, asset: original, uploaded: 0 });
    const rotated = await rotateVaultWithNewAccessKey(
      initial.bundle,
      vault.id,
      initial.recoveryKey,
    );
    rotated.vakBytes.fill(0);
    const next = rotated.bundle;
    let fail = !alreadyUploaded;
    const events: SyncEvent[] = [];
    const fetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === "/api/keys") return Response.json({ bundle: next, version: 2 });
      if (path === "/api/workspaces") return Response.json([]);
      if (path.startsWith("/api/files/")) {
        if (init?.method === "GET") {
          return alreadyUploaded
            ? Response.json(original)
            : Response.json({ error: "NOT_FOUND" }, { status: 404 });
        }
        if (fail) throw new TypeError("upload interrupted");
        return Response.json({ id: original.id });
      }
      if (init?.method === "POST") {
        const body = v.parse(mutationSchema, jsonBody(init));
        expect(body.item.keyVersion).toBe(2);
        const event = { item: body.item, mutationId: body.id, version: 1, cursor: 1 };
        events.push(event);
        return Response.json(event);
      }
      return syncPullResponse(path, events);
    });
    vi.stubGlobal("fetch", fetch);
    useVault.setState({ session: testSession() });
    await syncNow();
    expect(useVault.getState().phase).toBe("locked");
    expect((await currentDb().queue.toArray())[0].item.keyVersion).toBe(1);
    await openVault(initial.recoveryKey);
    if (fail) {
      await expect(syncNow()).rejects.toThrow("upload interrupted");
      expect(await currentDb().queue.count()).toBe(1);
      expect((await currentDb().attachments.get(original.id))?.uploaded).toBe(0);
      fail = false;
    }
    await syncNow();
    expect(await currentDb().queue.count()).toBe(0);
    expect(useVault.getState().items).toEqual([item]);
    const stored = requireValue(await currentDb().attachments.get(original.id));
    expect(stored).toMatchObject({
      uploaded: 1,
      asset: { id: original.id, keyVersion: alreadyUploaded ? 1 : 2 },
    });
    expect(await decryptAttachment(await unlock(next, initial.recoveryKey), stored.asset)).toEqual(
      new Uint8Array([7, 8, 9]),
    );
    if (alreadyUploaded) {
      expect(
        fetch.mock.calls.filter(
          ([path, init]) => path.startsWith("/api/files/") && init?.method === "PUT",
        ),
      ).toHaveLength(0);
    }
  },
);
it("recovers an unacknowledged old-key write through a conflict after rotation", async () => {
  const item = createItem();
  await save(item);
  const original = requireValue(await currentDb().items.get(item.id)).item;
  const vault = initial.bundle.vaults[0];
  const rotated = await rotateVaultWithNewAccessKey(initial.bundle, vault.id, initial.recoveryKey);
  rotated.vakBytes.fill(0);
  const next = rotated.bundle;
  const events = [syncEvent(original)];
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    if (path === "/api/keys") return Response.json({ bundle: next, version: 2 });
    if (path === "/api/workspaces") return Response.json([]);
    if (init?.method === "POST") {
      const body = v.parse(mutationSchema, jsonBody(init));
      expect(body.item.keyVersion).toBe(2);
      if (body.baseVersion === 0) {
        return Response.json({ item: original, version: 1 }, { status: 409 });
      }
      expect(body.baseVersion).toBe(1);
      const event = { ...syncEvent(body.item), version: 2, cursor: 2 };
      events.push(event);
      return Response.json(event);
    }
    const cursor = Number(new URL(path, "http://localhost").searchParams.get("cursor"));
    return Response.json({
      events: events.filter((event) => event.cursor > cursor),
      cursor: requireValue(events.at(-1)).cursor,
      more: false,
    });
  });
  vi.stubGlobal("fetch", fetch);
  useVault.setState({ session: testSession() });
  await syncNow();
  await openVault(initial.recoveryKey);
  await syncNow();
  expect(events).toHaveLength(2);
  expect(await currentDb().queue.count()).toBe(0);
  expect(await currentDb().conflicts.count()).toBe(0);
  expect(useVault.getState().items).toEqual([item]);
  expect(await currentDb().items.get(item.id)).toMatchObject({
    version: 2,
    item: { keyVersion: 2 },
  });
});
it("disconnects the cloud session while keeping local data", async () => {
  await save(createItem());
  useVault.setState({ session: testSession() });
  const fetch = mockApi(() => ({ ok: true }));
  await disconnect();
  expect(fetch).toHaveBeenCalledWith(
    "/api/logout",
    expect.objectContaining({ method: "POST" }) as unknown,
  );
  expect(useVault.getState()).toMatchObject({
    session: null,
    syncStatus: "この端末に保存",
  });
  expect(await currentDb().items.count()).toBe(1);
});
it.each([
  [new ApiError(401, {}), "ログイン"],
  [new ApiError(403, {}), "端末承認"],
  [new ApiError(500, {}), "500"],
  [new Error("specific failure"), "specific failure"],
  [undefined, "処理に失敗"],
  [null, "処理に失敗"],
])("reports a useful user-visible failure for %s", (error, expected) => {
  report(error);
  expect(useVault.getState().error).toContain(expected);
});
it("refuses recovery verification and registration when no vault exists", async () => {
  await lockVault();
  await currentDb().meta.delete("bundle");
  useVault.setState({ bundle: undefined });
  await expect(verifyMaster(initial.recoveryKey)).rejects.toThrow("保管庫がありません");
  await expect(connect("register")).rejects.toThrow("先に");
});
