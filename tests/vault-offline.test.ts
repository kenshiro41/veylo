import { expect, it, vi } from "vite-plus/test";
import { VaultSocket } from "@/application/sync/page-socket.client";
import { encryptPage } from "@/application/sync/vault-stream.client";
import { runtime } from "@/application/vault-runtime.client";
import {
  checkOfflinePage,
  fetchOfflinePage,
  lockVault,
  openVault,
  useVault,
  attachmentUrl,
} from "@/application/vault.client";
import { createItem } from "../packages/core/src/index";
import { encryptAttachment } from "../packages/crypto/src/index";
import { navigationEvent, requireValue } from "../packages/shared/src/index";
import { syncEvent } from "./fixtures/encrypted";
import { testSession } from "./fixtures/session";
import { FakeSocket } from "./fixtures/socket";
import { currentDb, initial, mockApi, registerFixtureHooks } from "./vault.fixture";

registerFixtureHooks();

async function remotePage() {
  const vaultId = initial.bundle.vaults[0].id;
  const key = requireValue(initial.keys.get(vaultId));
  const asset = await encryptAttachment(key, vaultId, 1, new Uint8Array([1, 2, 3]));
  const page = {
    ...createItem(),
    blocks: [{ type: "image", props: { url: "veylo-file:" + asset.id } }],
  };
  const id = page.id;
  const event = syncEvent(
    await encryptPage(key, { id, vaultId, keyVersion: 1, deleted: false }, page),
  );
  await currentDb().apply(event);
  await lockVault();
  await openVault(initial.recoveryKey);
  const session = testSession();
  vi.stubGlobal("WebSocket", FakeSocket);
  const socket = new VaultSocket(
    { session, changed: vi.fn(), status: vi.fn(), failed: vi.fn(), accessChanged: vi.fn() },
    vaultId,
  );
  socket.selective = true;
  socket.read = async (cursor) => ({ events: [], more: false, cursor });
  runtime.socket = socket;
  useVault.setState({ session });
  const controller = new AbortController();
  const check = () => checkOfflinePage(id, controller.signal);
  const fetchPage = () => fetchOfflinePage(id, controller.signal);
  return { id, asset, event, controller, check, fetchPage };
}

it("checks authenticated storage without network or blobs and detects a newer navigation version", async () => {
  const { id, asset, event, check, fetchPage } = await remotePage();
  const fetch = mockApi(() => asset);
  const blob = vi.spyOn(URL, "createObjectURL");
  expect(await check()).toBe("partial");
  expect(fetch).not.toHaveBeenCalled();
  expect(await fetchPage()).toBe("ready");
  expect(blob).not.toHaveBeenCalled();
  const db = currentDb();
  expect(await db.attachments.get(asset.id)).toEqual({ id: asset.id, asset, uploaded: 1 });
  const damaged = { ...asset, content: { ...asset.content, data: asset.wrappedKey.data } };
  await db.attachments.put({ id: asset.id, asset: damaged, uploaded: 0 });
  expect(await check()).toBe("partial");
  expect(await db.attachments.get(asset.id)).toEqual({ id: asset.id, asset: damaged, uploaded: 0 });
  await db.meta.put({
    key: `navigation:${asset.vaultId}:${id}`,
    value: navigationEvent({ ...event, version: 2, cursor: 2 }),
  });
  expect(await check()).toBe("stale");
  await db.items.delete(id);
  expect(await check()).toBe("missing");
});

it("fails closed for invalid ciphertext and quota errors, then retries", async () => {
  const { asset, check, fetchPage } = await remotePage();
  let served: typeof asset = { ...asset, id: crypto.randomUUID() };
  const network = mockApi(() => served);
  network.mockRejectedValueOnce(new TypeError("connection lost"));
  await expect(fetchPage()).rejects.toThrow("connection lost");
  expect(await check()).toBe("partial");
  await expect(fetchPage()).rejects.toThrow("添付ID");
  served = asset;
  vi.spyOn(currentDb(), "cacheAttachment").mockRejectedValueOnce(
    new DOMException("quota", "QuotaExceededError"),
  );
  await expect(fetchPage()).rejects.toThrow("quota");
  expect(await check()).toBe("partial");
  expect(await fetchPage()).toBe("ready");
});

it("shares the attachment transfer between concurrent requests and a preview", async () => {
  const { asset, fetchPage, controller, id } = await remotePage();
  const response = Promise.withResolvers<typeof asset>();
  const fetch = mockApi(() => response.promise);
  const task = fetchPage();
  const other = fetchOfflinePage(id, new AbortController().signal);
  const preview = attachmentUrl("veylo-file:" + asset.id);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
  controller.abort();
  response.resolve(asset);
  await expect(task).rejects.toMatchObject({ name: "AbortError" });
  await expect(other).resolves.toBe("ready");
  await expect(preview).resolves.toMatch(/^blob:/u);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.for(["lock", "revoked", "rotation"] as const)("rejects completion across %s", async (change) => {
  const { asset, fetchPage } = await remotePage();
  const response = Promise.withResolvers<typeof asset>();
  const fetch = mockApi(() => response.promise);
  const task = fetchPage();
  await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
  await {
    lock: () => lockVault(),
    revoked: () => useVault.setState({ session: null }),
    rotation: () =>
      useVault.setState({
        bundle: {
          ...initial.bundle,
          vaults: initial.bundle.vaults.map((vault) => ({ ...vault, keyVersion: 2 })),
        },
      }),
  }[change]();
  response.resolve(asset);
  await expect(task).rejects.toThrow();
  expect(await currentDb().attachments.get(asset.id)).toBeUndefined();
});

it("cancels an unshared download before caching its ciphertext", async () => {
  const { asset, fetchPage, controller } = await remotePage();
  const response = Promise.withResolvers<typeof asset>();
  const fetch = mockApi(() => response.promise);
  const task = fetchPage();
  await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
  controller.abort();
  response.resolve(asset);
  await expect(task).rejects.toMatchObject({ name: "AbortError" });
  expect(await currentDb().attachments.get(asset.id)).toBeUndefined();
});
