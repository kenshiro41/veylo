import { unzipSync } from "fflate";
import { assert, expect, it, vi } from "vite-plus/test";
import { prepareNotionImport } from "@/application/notion-import/notion-import.client";
import { downloadMarkdown } from "@/application/pages/markdown-download.client";
import { VaultSocket } from "@/application/sync/page-socket.client";
import { encryptPage } from "@/application/sync/vault-stream.client";
import { runtime } from "@/application/vault-runtime.client";
import {
  checkOfflinePage,
  listOfflineCache,
  releaseOfflineCache,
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
import { FakeSocket, personalWorkspace } from "./fixtures/socket";
import { currentDb, initial, mockApi, registerFixtureHooks } from "./vault.fixture";

registerFixtureHooks();

async function reopenWithSocket(vaultId: string) {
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
  return session;
}

async function remotePage() {
  const vaultId = initial.bundle.vaults[0].id;
  const key = requireValue(initial.keys.get(vaultId));
  const asset = await encryptAttachment(key, vaultId, 1, new Uint8Array([1, 2, 3]));
  const page = {
    ...createItem(),
    title: "非公開のメモ",
    blocks: [
      { type: "paragraph", content: "非公開の本文" },
      { type: "file", props: { name: "資料.txt", url: "veylo-file:" + asset.id } },
    ],
  };
  const id = page.id;
  const event = syncEvent(
    await encryptPage(key, { id, vaultId, keyVersion: 1, deleted: false }, page),
  );
  await currentDb().apply(event);
  const session = await reopenWithSocket(vaultId);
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
  expect(await db.attachments.get(asset.id)).toStrictEqual({ id: asset.id, asset, uploaded: 1 });
  const damaged = { ...asset, content: { ...asset.content, data: asset.wrappedKey.data } };
  await db.attachments.put({ id: asset.id, asset: damaged, uploaded: 0 });
  expect(await check()).toBe("partial");
  expect(await db.attachments.get(asset.id)).toStrictEqual({
    id: asset.id,
    asset: damaged,
    uploaded: 0,
  });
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

it.for([
  ["lock", "保管庫はロックされています"],
  ["revoked", "保管庫またはページが変更されました"],
  ["rotation", "保管庫またはページが変更されました"],
] as const)("rejects completion across %s", async ([change, expectedError]) => {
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
  await expect(task).rejects.toThrow(expectedError);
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

it("round trips only the selected page and verified attachment without sending or storing plaintext", async () => {
  const { id, asset, controller } = await remotePage();
  useVault.setState({ selected: id });
  const network = mockApi(() => asset);
  const create = vi.spyOn(URL, "createObjectURL");
  const revoke = vi.spyOn(URL, "revokeObjectURL");
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  expect(await downloadMarkdown(id, controller)).toBe(false);
  expect(click).toHaveBeenCalledTimes(1);
  await vi.waitFor(() => expect(revoke).toHaveBeenCalledWith(create.mock.results[0]?.value), {
    timeout: 3000,
  });
  const file = create.mock.calls[0]?.[0];
  assert(file instanceof File);
  const imported = await prepareNotionImport(file);
  expect(imported.pages).toHaveLength(1);
  expect(imported.pages[0]?.title).toBe("非公開のメモ");
  expect(JSON.stringify(imported.pages[0]?.blocks)).toContain("非公開の本文");
  expect(imported.attachments.map((entry) => Array.from(entry.bytes))).toStrictEqual([[1, 2, 3]]);
  expect(network).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(network.mock.calls)).not.toMatch(/非公開|資料/u);
  expect(await currentDb().attachments.get(asset.id)).toStrictEqual({
    id: asset.id,
    asset,
    uploaded: 1,
  });
  expect(JSON.stringify(await currentDb().items.get(id))).not.toContain("非公開");
});

it.for([
  ["cancel", expect.objectContaining({ name: "AbortError" })],
  ["lock", expect.objectContaining({ name: "AbortError" })],
  ["account", expect.objectContaining({ name: "AbortError" })],
  ["selection", expect.objectContaining({ name: "AbortError" })],
  ["session", expect.objectContaining({ name: "AbortError" })],
  ["role", expect.objectContaining({ name: "AbortError" })],
  ["generation", "保管庫はロックされています"],
] as const)("never publishes a Markdown Blob after %s", async ([change, expectedError]) => {
  const { id, asset, controller } = await remotePage();
  useVault.setState({ selected: id, workspaceId: asset.vaultId });
  const response = Promise.withResolvers<typeof asset>();
  const network = mockApi(() => response.promise);
  const create = vi.spyOn(URL, "createObjectURL");
  const rejected = expect(downloadMarkdown(id, controller)).rejects.toThrow(expectedError);
  await vi.waitFor(() => expect(network).toHaveBeenCalled());
  await {
    cancel: () => controller.abort(),
    lock: () => lockVault(),
    account: () => useVault.setState({ accountId: crypto.randomUUID() }),
    selection: () => useVault.setState({ selected: null }),
    role: () =>
      useVault.setState({
        workspaces: [{ ...personalWorkspace(), name: "個人", role: "viewer" }],
      }),
    session: () => useVault.setState({ session: null }),
    generation: () => {
      runtime.generation += 1;
    },
  }[change]();
  response.resolve(asset);
  await rejected;
  expect(create).not.toHaveBeenCalled();
});

it("does not download an incomplete archive when offline", async () => {
  const { id, controller } = await remotePage();
  useVault.setState({ selected: id });
  mockApi(() => {
    throw new TypeError("offline");
  });
  const create = vi.spyOn(URL, "createObjectURL");
  await expect(downloadMarkdown(id, controller)).rejects.toThrow("offline");
  expect(create).not.toHaveBeenCalled();
});

async function remoteHierarchy() {
  const vaultId = initial.bundle.vaults[0].id;
  const key = requireValue(initial.keys.get(vaultId));
  const parent = { ...createItem(), title: "Parent" };
  const attachment = await encryptAttachment(key, vaultId, 1, new Uint8Array([7, 8, 9]));
  const child = {
    ...createItem(parent.id),
    title: "Child",
    blocks: [
      { type: "paragraph", content: "child body" },
      {
        type: "paragraph",
        content: [{ type: "link", href: `#page=${parent.id}`, content: "parent" }],
      },
      { type: "file", props: { name: "child.txt", url: "veylo-file:" + attachment.id } },
    ],
  };
  const excluded = {
    ...createItem(),
    title: "Excluded",
    blocks: [
      {
        type: "paragraph",
        content: [
          {
            type: "link",
            href: `${location.origin}/${vaultId}/pages/${child.id}`,
            content: "child",
          },
        ],
      },
    ],
  };
  const events = await Promise.all(
    [parent, child, excluded].map(async (page, index) =>
      syncEvent(
        await encryptPage(key, { id: page.id, vaultId, keyVersion: 1, deleted: false }, page),
        1,
        index + 1,
      ),
    ),
  );
  for (const event of events) await currentDb().apply(event);
  const session = await reopenWithSocket(vaultId);
  useVault.setState({
    session,
    selected: parent.id,
    workspaceId: vaultId,
    items: [parent, child, excluded],
  });
  return { parent, child, excluded, attachment };
}

it("exports a selected page subtree as a hierarchy ZIP and excludes sibling roots", async () => {
  const { parent, child, attachment } = await remoteHierarchy();
  mockApi(() => attachment);
  const create = vi.spyOn(URL, "createObjectURL");
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  const result = await downloadMarkdown(parent.id, new AbortController(), "subtree");
  expect(result).toBe(false);
  expect(click).toHaveBeenCalledTimes(1);
  const file = create.mock.calls[0]?.[0];
  assert(file instanceof File);
  expect(file.name).toBe(`Parent-${parent.id}.zip`);
  const entries = unzipSync(new Uint8Array(await file.arrayBuffer()));
  expect(Object.keys(entries).toSorted()).toStrictEqual(
    [
      `Parent-${parent.id}.md`,
      `Parent-${parent.id}/Child-${child.id}.md`,
      "assets/1-child.txt",
    ].toSorted(),
  );
  const childMarkdown = new TextDecoder().decode(
    entries[`Parent-${parent.id}/Child-${child.id}.md`],
  );
  expect(childMarkdown).toContain("child body");
  expect(childMarkdown).toContain(`../Parent-${parent.id}.md`);
  expect(childMarkdown).toContain("(../assets/1-child.txt)");
  expect(entries["assets/1-child.txt"]).toStrictEqual(new Uint8Array([7, 8, 9]));
});

it("exports every page in the workspace while preserving hierarchy", async () => {
  const { parent, child, excluded, attachment } = await remoteHierarchy();
  mockApi(() => attachment);
  const create = vi.spyOn(URL, "createObjectURL");
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  await downloadMarkdown(parent.id, new AbortController(), "workspace");
  const file = create.mock.calls[0]?.[0];
  assert(file instanceof File);
  const entries = unzipSync(new Uint8Array(await file.arrayBuffer()));
  const outside = new TextDecoder().decode(entries[`Excluded-${excluded.id}.md`]);
  expect(outside).toContain(`[child](Parent-${parent.id}/Child-${child.id}.md)`);
  expect(Object.keys(entries)).toStrictEqual(
    expect.arrayContaining([
      `Parent-${parent.id}.md`,
      `Parent-${parent.id}/Child-${child.id}.md`,
      `Excluded-${excluded.id}.md`,
    ]),
  );
});

it("never publishes a partial ZIP when a child body is unavailable offline", async () => {
  const { parent, child } = await remoteHierarchy();
  runtime.socket = undefined;
  useVault.setState({ uncachedPages: new Set([child.id]) });
  const create = vi.spyOn(URL, "createObjectURL");
  await expect(downloadMarkdown(parent.id, new AbortController(), "subtree")).rejects.toThrow(
    "ページ本文を読み込んでから操作してください",
  );
  expect(create).not.toHaveBeenCalled();
});

async function cachedPage() {
  const page = await remotePage();
  const { id, asset, event, controller } = page;
  mockApi(() => asset);
  await page.fetchPage();
  const db = currentDb();
  const key = `navigation:${asset.vaultId}:${id}`;
  await db.meta.put({ key, value: navigationEvent(event) });
  useVault.setState({ selected: null });
  const list = async () =>
    (await listOfflineCache(controller.signal)).find((entry) => entry.id === id);
  const release = () => releaseOfflineCache([id], controller.signal);
  return { ...page, db, key, list, release };
}

it("releases only cached ciphertext, preserving navigation and history for rehydration", async () => {
  const { id, asset, event, db, key, list, release, check } = await cachedPage();
  expect(await list()).toMatchObject({
    bytes: event.item.content.data.length + asset.content.data.length,
    reason: undefined,
  });
  await release();
  expect(await check()).toBe("missing");
  expect(await list()).toBeUndefined();
  expect(await db.attachments.get(asset.id)).toBeUndefined();
  expect(await db.meta.get(key)).toBeDefined();
  expect(await db.revisions.get(event.item.revisionId)).toBeDefined();
  expect(useVault.getState().uncachedPages.has(id)).toBe(true);
});

it("rechecks outbox and pending uploads after listing, including a stale release request", async () => {
  const { id, asset, event, db, list, release } = await cachedPage();
  expect(await list()).toBeDefined();
  await db.attachments.update(asset.id, { uploaded: 0 });
  expect((await list())?.reason).toContain("未送信の添付");
  await release();
  expect(await db.items.get(id)).toBeDefined();
  await db.attachments.update(asset.id, { uploaded: 1 });
  await db.queue.put({ id: event.item.revisionId, item: event.item, baseVersion: 0 });
  expect((await list())?.reason).toContain("未送信の変更");
  await release();
  expect(await db.queue.get(event.item.revisionId)).toBeDefined();
  expect(await db.items.get(id)).toBeDefined();
  expect(await db.attachments.get(asset.id)).toBeDefined();
});

it("rolls back attachment eviction when deleting the body fails", async () => {
  const { id, asset, db, release } = await cachedPage();
  vi.spyOn(db.items, "bulkDelete").mockRejectedValueOnce(new Error("write failed"));
  await expect(release()).rejects.toThrow("write failed");
  expect(await db.items.get(id)).toBeDefined();
  expect(await db.attachments.get(asset.id)).toBeDefined();
});

it("keeps an uploaded attachment shared with a retained page during bulk release", async () => {
  const { id, asset, db, controller } = await cachedPage();
  const { vaultId } = asset;
  const other = {
    ...createItem(),
    blocks: [{ type: "file", props: { url: "veylo-file:" + asset.id } }],
  };
  const event = syncEvent(
    await encryptPage(
      requireValue(initial.keys.get(vaultId)),
      { id: other.id, vaultId, keyVersion: 1, deleted: false },
      other,
    ),
  );
  await db.apply(event);
  await db.meta.put({ key: `navigation:${vaultId}:${other.id}`, value: navigationEvent(event) });
  const session = await reopenWithSocket(vaultId);
  useVault.setState({ session, selected: other.id });
  await releaseOfflineCache([id, other.id], controller.signal);
  expect(await db.items.get(id)).toBeUndefined();
  expect(await db.items.get(other.id)).toBeDefined();
  expect(await db.attachments.get(asset.id)).toBeDefined();
});
