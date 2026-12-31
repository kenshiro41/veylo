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
it("upgrades offline edits and attachments after rotation when upload is interrupted", async () => {
  const { item, original, next, events, postedKeyVersions, failState } =
    await setupRotatedAttachmentCase(false);
  await syncNow();
  expect(useVault.getState().phase).toBe("locked");
  expect((await currentDb().queue.toArray())[0].item.keyVersion).toBe(1);
  await openVault(initial.recoveryKey);
  await expect(syncNow()).rejects.toThrow("upload interrupted");
  expect(await currentDb().queue.count()).toBe(1);
  expect((await currentDb().attachments.get(original.id))?.uploaded).toBe(0);
  failState.fail = false;
  await syncNow();
  expect(postedKeyVersions).toStrictEqual([2]);
  expect(events).toHaveLength(1);
  expect(await currentDb().queue.count()).toBe(0);
  expect(useVault.getState().items).toStrictEqual([item]);
  const stored = requireValue(await currentDb().attachments.get(original.id));
  expect(stored).toMatchObject({
    uploaded: 1,
    asset: { id: original.id, keyVersion: 2 },
  });
  expect(
    await decryptAttachment(await unlock(next, initial.recoveryKey), stored.asset),
  ).toStrictEqual(new Uint8Array([7, 8, 9]));
});
it("upgrades offline edits and preserves already-uploaded attachments after rotation", async () => {
  const { item, original, next, events, postedKeyVersions, fetch } =
    await setupRotatedAttachmentCase(true);
  await syncNow();
  expect(useVault.getState().phase).toBe("locked");
  expect((await currentDb().queue.toArray())[0].item.keyVersion).toBe(1);
  await openVault(initial.recoveryKey);
  await syncNow();
  expect(postedKeyVersions).toStrictEqual([2]);
  expect(events).toHaveLength(1);
  expect(await currentDb().queue.count()).toBe(0);
  expect(useVault.getState().items).toStrictEqual([item]);
  const stored = requireValue(await currentDb().attachments.get(original.id));
  expect(stored).toMatchObject({
    uploaded: 1,
    asset: { id: original.id, keyVersion: 1 },
  });
  expect(
    await decryptAttachment(await unlock(next, initial.recoveryKey), stored.asset),
  ).toStrictEqual(new Uint8Array([7, 8, 9]));
  expect(countFilePutCalls(fetch.mock.calls)).toBe(0);
});
it("recovers an unacknowledged old-key write through a conflict after rotation", async () => {
  const item = createItem();
  await save(item);
  const original = requireValue(await currentDb().items.get(item.id)).item;
  const vault = initial.bundle.vaults[0];
  const rotated = await rotateVaultWithNewAccessKey(initial.bundle, vault.id, initial.recoveryKey);
  rotated.vakBytes.fill(0);
  const next = rotated.bundle;
  const events = [syncEvent(original)];
  const posted: { keyVersion: number; baseVersion: number }[] = [];
  const fetch = createRotationConflictFetch(next, original, events, posted);
  vi.stubGlobal("fetch", fetch);
  useVault.setState({ session: testSession() });
  await syncNow();
  await openVault(initial.recoveryKey);
  await syncNow();
  expect(posted).toStrictEqual([
    { keyVersion: 2, baseVersion: 0 },
    { keyVersion: 2, baseVersion: 1 },
  ]);
  expect(events).toHaveLength(2);
  expect(await currentDb().queue.count()).toBe(0);
  expect(await currentDb().conflicts.count()).toBe(0);
  expect(useVault.getState().items).toStrictEqual([item]);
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
it.for([
  [new ApiError(401, {}), "ログイン"],
  [new ApiError(403, {}), "端末承認"],
  [new ApiError(500, {}), "500"],
  [new Error("specific failure"), "specific failure"],
  [undefined, "処理に失敗"],
  [null, "処理に失敗"],
])("reports a useful user-visible failure for %s", ([error, expected]) => {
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

async function setupRotatedAttachmentCase(alreadyUploaded: boolean) {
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
  const rotated = await rotateVaultWithNewAccessKey(initial.bundle, vault.id, initial.recoveryKey);
  rotated.vakBytes.fill(0);
  const next = rotated.bundle;
  const failState = { fail: !alreadyUploaded };
  const events: SyncEvent[] = [];
  const postedKeyVersions: number[] = [];
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    if (path === "/api/keys") return Response.json({ bundle: next, version: 2 });
    if (path === "/api/workspaces") return Response.json([]);
    if (path.startsWith("/api/files/")) {
      if (init?.method === "GET") {
        return alreadyUploaded
          ? Response.json(original)
          : Response.json({ error: "NOT_FOUND" }, { status: 404 });
      }
      if (failState.fail) throw new TypeError("upload interrupted");
      return Response.json({ id: original.id });
    }
    if (init?.method === "POST") {
      const body = v.parse(mutationSchema, jsonBody(init));
      postedKeyVersions.push(body.item.keyVersion);
      const event = { item: body.item, mutationId: body.id, version: 1, cursor: 1 };
      events.push(event);
      return Response.json(event);
    }
    return syncPullResponse(path, events);
  });
  vi.stubGlobal("fetch", fetch);
  useVault.setState({ session: testSession() });
  return { item, original, next, events, postedKeyVersions, failState, fetch };
}

function countFilePutCalls(calls: readonly [string, RequestInit?][]) {
  return calls.filter(([path, init]) => path.startsWith("/api/files/") && init?.method === "PUT")
    .length;
}

function createRotationConflictFetch(
  next: typeof initial.bundle,
  original: SyncEvent["item"],
  events: SyncEvent[],
  posted: { keyVersion: number; baseVersion: number }[],
) {
  return vi.fn(async (path: string, init?: RequestInit) => {
    if (path === "/api/keys") return Response.json({ bundle: next, version: 2 });
    if (path === "/api/workspaces") return Response.json([]);
    if (init?.method === "POST") {
      const body = v.parse(mutationSchema, jsonBody(init));
      posted.push({ keyVersion: body.item.keyVersion, baseVersion: body.baseVersion });
      if (body.baseVersion === 0) {
        return Response.json({ item: original, version: 1 }, { status: 409 });
      }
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
}
