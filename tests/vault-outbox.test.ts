import * as v from "valibot";
import { routeApi } from "./fixtures/http";
import { testSession } from "./fixtures/session";
const fail = () => {
  throw new DOMException("disk full", "QuotaExceededError");
};
import { expect, it, vi } from "vite-plus/test";
import {
  add,
  checkApproval,
  closeAccountStore,
  connectKeys,
  createLocalVault,
  duplicatePage,
  saveTemplate,
  createFromTemplate,
  pageDocument,
  remove,
  generateRecoveryKey,
  history,
  initialize,
  lockVault,
  movePage,
  openAccountStore,
  openVault,
  save,
  syncNow,
  syncInBackground,
  updateTag,
  uploadAttachment,
  useVault,
} from "@/application/vault.client";
import { createItem, orderedPages } from "../packages/core/src/index";
import { decryptItem, encryptItem, unlock } from "../packages/crypto/src/index";
import { type Mutation, type SyncEvent, mutationSchema } from "../packages/shared/src/index";
import { deleteAllAccountStores, withHistoryOrder } from "../packages/storage/src/index";
import { synchronize } from "../packages/sync/src/index";
import { syncEvent } from "./fixtures/encrypted";
import { VirtualPasskeyAuthenticator } from "./fixtures/local-passkey";
import { requireValue } from "./fixtures/required";
import { currentDb, registerFixtureHooks, initial, mockApi } from "./vault.fixture";
const authenticator = new VirtualPasskeyAuthenticator();
vi.mock("@simplewebauthn/browser", () => ({
  startRegistration: vi.fn((input: Parameters<typeof authenticator.registerInput>[0]) =>
    authenticator.registerInput(input),
  ),
  startAuthentication: vi.fn((input: Parameters<typeof authenticator.authenticateInput>[0]) =>
    authenticator.authenticateInput(input),
  ),
}));
registerFixtureHooks();
it.for([
  {
    mode: "coalesced",
    seedLegacy: async () => {},
    beforeSync: async (edit: () => Promise<void>) => edit(),
    onFirstPush: async () => {},
  },
  {
    mode: "in-flight",
    seedLegacy: async () => {},
    beforeSync: async () => {},
    onFirstPush: async (edit: () => Promise<void>) => edit(),
  },
  {
    mode: "legacy in-flight",
    seedLegacy: async (itemId: string) => {
      const encrypted = requireValue(await currentDb().items.get(itemId)).item;
      await currentDb().revisions.put(
        withHistoryOrder({
          id: encrypted.revisionId,
          itemId,
          item: encrypted,
        }),
      );
    },
    beforeSync: async () => {},
    onFirstPush: async (edit: () => Promise<void>) => edit(),
  },
])(
  "keeps coalesced history ordered across sync ($mode)",
  async ({ seedLegacy, beforeSync, onFirstPush }) => {
    const item = createItem();
    const clock = vi.spyOn(Date, "now").mockReturnValue(300);
    await save(item);
    await seedLegacy(item.id);
    const edit = async () => {
      clock.mockReturnValue(200);
      await save({ ...item, title: "second save" });
      clock.mockReturnValue(100);
      await save({ ...item, title: "third save" });
    };
    await beforeSync(edit);
    const transport = createCoalescedTransport(
      vi
        .fn(async () => {})
        .mockImplementationOnce(async () => {
          await onFirstPush(edit);
        }),
    );
    const expected = ["third save", "second save", item.title];
    await synchronize(currentDb(), transport);
    expect((await history(item.id)).items.map((entry) => entry.item.title)).toStrictEqual(expected);
    await synchronize(currentDb(), transport);
    expect((await history(item.id)).items.map((entry) => entry.item.title)).toStrictEqual(expected);
    expect(await currentDb().queue.count()).toBe(0);
    clock.mockReturnValue(50);
    await save({ ...item, title: "fourth save" });
    expect((await history(item.id)).items.map((entry) => entry.item.title)).toStrictEqual([
      "fourth save",
      ...expected,
    ]);
    await synchronize(currentDb(), transport);
    expect((await history(item.id)).items.map((entry) => entry.item.title)).toStrictEqual([
      "fourth save",
      ...expected,
    ]);
  },
);
it("duplicates only the selected locked page into an independent encrypted sibling", async () => {
  const parent = createItem();
  await save(parent);
  await add(parent.id);
  const id = requireValue(useVault.getState().selected);
  const url = await uploadAttachment(new File(["bytes"], "a.txt"), { id });
  const prefix = "a".repeat(295);
  const source = {
    ...requireValue(useVault.getState().items.find((item) => item.id === id)),
    title: prefix + "🌿abc",
    tags: ["work"],
    icon: "🌿",
    favorite: true,
    locked: true,
    blocks: [{ type: "file", props: { url, name: "a.txt" } }],
  };
  await save(source);
  await save(createItem(id));
  await duplicatePage(id);
  const copy = requireValue(useVault.getState().selected);
  expect(copy).not.toBe(id);
  expect(pageDocument(copy).doc).not.toBe(pageDocument(id).doc);
  expect(await currentDb().attachments.count()).toBe(1);
  expect((await currentDb().queue.toArray()).some((row) => row.item.id === copy)).toBe(true);
  await lockVault();
  await openVault(initial.recoveryKey);
  const { items } = useVault.getState();
  expect(items).toHaveLength(4);
  expect(items.find((item) => item.id === copy)).toMatchObject({
    title: prefix + "のコピー",
    parentId: parent.id,
    order: 1,
    icon: source.icon,
    tags: source.tags,
    locked: false,
    favorite: false,
  });
  expect((await history(copy)).items[0].item.blocks).toMatchObject(source.blocks);
});
it("duplicates a non-selected unloaded page and deletes a non-selected page without changing selection", async () => {
  await add();
  const activeId = requireValue(useVault.getState().selected);
  await save({
    ...requireValue(useVault.getState().items.find((item) => item.id === activeId)),
    title: "Active Page",
  });
  await add();
  const otherId = requireValue(useVault.getState().selected);
  await save({
    ...requireValue(useVault.getState().items.find((item) => item.id === otherId)),
    title: "Other Locked",
    icon: "💡",
    tags: ["sidebar"],
    favorite: true,
    locked: true,
    blocks: [{ type: "paragraph", content: "non-selected body" }],
  });
  const childOfOther = { ...createItem(otherId), title: "Other Child" };
  await save(childOfOther);

  // Reopen vault so Other Locked is not loaded in memory and Active Page is selected.
  await lockVault();
  await openVault(initial.recoveryKey);
  useVault.setState({ selected: activeId });

  await duplicatePage(otherId);
  const copyId = requireValue(useVault.getState().selected);
  expect(copyId).not.toBe(otherId);
  expect(copyId).not.toBe(activeId);
  expect(useVault.getState().items.find((item) => item.id === copyId)).toMatchObject({
    title: "Other Lockedのコピー",
    parentId: null,
    icon: "💡",
    tags: ["sidebar"],
    favorite: false,
    locked: false,
  });
  expect((await history(copyId)).items[0].item.blocks).toStrictEqual([
    { type: "paragraph", content: "non-selected body" },
  ]);

  // Deleting a non-selected page keeps the current selection intact and promotes children.
  useVault.setState({ selected: activeId });
  const target = requireValue(useVault.getState().items.find((item) => item.id === otherId));
  await remove(target);
  expect(useVault.getState().selected).toBe(activeId);
  expect(useVault.getState().items.some((item) => item.id === otherId)).toBe(false);
  expect(
    useVault.getState().items.find((item) => item.id === childOfOther.id)?.parentId,
  ).toBeNull();
});
it("rejects stale template actions after selection changes or deletion without writing a copy", async () => {
  await add();
  const source = requireValue(useVault.getState().selected);
  await saveTemplate(source);
  const template = requireValue(useVault.getState().items.find((item) => item.template));
  await expect(saveTemplate(source)).rejects.toThrow("ページ本文を読み込んでから複製してください");
  await remove(template);
  await expect(createFromTemplate(template.id)).rejects.toThrow("ページが見つかりません");
  expect(useVault.getState().items.map((item) => item.id)).toStrictEqual([source]);
});
it("reopens a saved template and creates an unlocked independent page from its stored body", async () => {
  await add();
  const source = requireValue(useVault.getState().items[0]);
  await save({
    ...source,
    title: "weekly",
    locked: true,
    favorite: true,
    tags: ["work"],
    blocks: [{ type: "paragraph", content: "private body" }],
  });
  await expect(createFromTemplate(source.id)).rejects.toThrow("テンプレートが見つかりません");
  await saveTemplate(source.id);
  const template = requireValue(useVault.getState().items.find((item) => item.template));
  expect(template.id).not.toBe(source.id);
  expect(template.locked).toBe(false);
  await save({ ...template, title: "edited", locked: true });
  await lockVault();
  await openVault(initial.recoveryKey);
  expect(useVault.getState().items.find((item) => item.template)?.id).toBe(template.id);
  await createFromTemplate(template.id);
  const { items, selected } = useVault.getState();
  expect(items).toHaveLength(3);
  expect(items.filter((item) => item.template)).toHaveLength(1);
  expect(selected).not.toBe(template.id);
  expect(selected).not.toBe(source.id);
  const copy = requireValue(items.find((item) => item.id === selected));
  expect(copy).toMatchObject({ title: "edited", locked: false, favorite: false, tags: ["work"] });
  expect((await history(copy.id)).items[0].item.blocks).toStrictEqual(
    (await history(source.id)).items[0].item.blocks,
  );
  expect(JSON.stringify(await currentDb().queue.toArray())).not.toContain("private body");
});
it("merges tags in the encrypted outbox and deletes only editable page tags", async () => {
  const first = { ...createItem(), tags: ["keep", "draft"] };
  const second = { ...createItem(), tags: ["draft", "project"] };
  const locked = { ...createItem(), tags: ["draft", "project"], locked: true };
  const other = { ...createItem(), tags: ["keep"] };
  for (const item of [first, second, locked, other]) await save(item);
  const db = currentDb();
  const before = await db.queue.toArray();

  await expect(updateTag("draft", "project")).resolves.toStrictEqual({ updated: 2, skipped: 1 });
  const queued = await db.queue.toArray();
  expect(queued).toHaveLength(4);
  const key = requireValue(initial.keys.get(initial.bundle.vaults[0].id));
  const queuedPage = (id: string) =>
    decryptItem(key, requireValue(queued.find(({ item }) => item.id === id)).item);
  await expect(queuedPage(first.id)).resolves.toMatchObject({ tags: ["keep", "project"] });
  await expect(queuedPage(second.id)).resolves.toMatchObject({ tags: ["project"] });
  expect(JSON.stringify(queued)).not.toContain("project");

  await expect(updateTag("project", null)).resolves.toStrictEqual({ updated: 2, skipped: 1 });
  const after = await db.queue.toArray();
  for (const page of [locked, other]) {
    expect(after.find(({ item }) => item.id === page.id)).toStrictEqual(
      before.find(({ item }) => item.id === page.id),
    );
  }
  await lockVault();
  await openVault(initial.recoveryKey);
  expect(useVault.getState().items).toStrictEqual(
    expect.arrayContaining([{ ...first, tags: ["keep"] }, { ...second, tags: [] }, locked, other]),
  );
});

it("leaves the entire batch untouched when a body is unavailable and skips viewer pages", async () => {
  const cached = { ...createItem(), tags: ["draft"] };
  const uncached = { ...createItem(), tags: ["draft"] };
  await save(cached);
  await save(uncached);
  const before = await currentDb().queue.toArray();
  useVault.setState({ uncachedPages: new Set([uncached.id]) });
  await expect(updateTag("draft", "final")).rejects.toThrow("ページ本文");
  expect(useVault.getState().items).toStrictEqual([cached, uncached]);

  const id = requireValue(useVault.getState().workspaceId);
  useVault.setState({
    workspaces: [{ id, ownerId: "owner", metadata: null, name: "Shared", role: "viewer" }],
  });
  await expect(updateTag("draft", null)).resolves.toStrictEqual({ updated: 0, skipped: 2 });
  expect(useVault.getState().items).toStrictEqual([cached, uncached]);
  expect(await currentDb().queue.toArray()).toStrictEqual(before);
});

it("rejects ambiguous tag names and aborts a pending rename when the workspace changes", async () => {
  const item = { ...createItem(), tags: ["draft"] };
  await save(item);
  const before = await currentDb().queue.toArray();
  for (const name of ["  ", "draft ", "one,two"]) {
    await expect(updateTag("draft", name)).rejects.toThrow("別のタグ名");
  }
  await expect(updateTag("draft", "a".repeat(41))).rejects.toThrow("40文字");
  const changing = updateTag("draft", "final");
  useVault.setState({ workspaceId: crypto.randomUUID() });
  await expect(changing).rejects.toThrow("保管庫が変更されました");
  expect(useVault.getState().items).toStrictEqual([item]);
  expect(await currentDb().queue.toArray()).toStrictEqual(before);
});

it("rejects stale page removal requests after deletion or vault lock", async () => {
  const item = createItem();
  await save(item);
  await remove(item);
  const before = await currentDb().queue.toArray();
  await expect(remove(item)).rejects.toThrow("ページが見つかりません");
  expect(await currentDb().queue.toArray()).toStrictEqual(before);
  await lockVault();
  await expect(remove(item)).rejects.toThrow("保管庫はロックされています");
});

it("persists reordering and treats already ordered moves as a no-op", async () => {
  await add();
  await add();
  const [a, b] = useVault.getState().items;
  await movePage(a.id, b.id, "before");
  expect(await currentDb().revisions.count()).toBe(2);
  await movePage(b.id, a.id, "before");
  await lockVault();
  await openVault(initial.recoveryKey);
  expect(orderedPages(useVault.getState().items).map((item) => item.id)).toStrictEqual([
    b.id,
    a.id,
  ]);
  expect(await currentDb().revisions.count()).toBe(3);
});
it("rejects an incorrect recovery key and clears decrypted state after encountering corrupted stored data", async () => {
  await save(createItem());
  await lockVault();
  await expect(openVault("wrong recovery key")).rejects.toThrow("復旧キーの形式を確認してください");
  expect(useVault.getState().phase).toBe("locked");
  const row = (await currentDb().items.toArray())[0];
  await currentDb().items.put({
    ...row,
    item: { ...row.item, content: { ...row.item.content, data: "AAAA" } },
  });
  await expect(openVault(initial.recoveryKey)).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
  expect(useVault.getState()).toMatchObject({ phase: "locked", items: [], selected: null });
});
it.for([
  {
    kind: "unknown-vault",
    expectedError: "不正な保管庫",
    selectVaultId: () => crypto.randomUUID(),
  },
  {
    kind: "payload-id",
    expectedError: "識別情報",
    selectVaultId: (vaultId: string) => vaultId,
  },
])("refuses $kind stored items when unlocking", async ({ selectVaultId, expectedError }) => {
  const item = createItem();
  const vault = initial.bundle.vaults[0];
  const encrypted = await encryptItem(
    requireValue(initial.keys.get(vault.id)),
    selectVaultId(vault.id),
    1,
    item.id,
    { ...item, id: crypto.randomUUID() },
  );
  await currentDb().items.put({ id: item.id, item: encrypted, version: 0, localOrder: 0 });
  await lockVault();
  await expect(openVault(initial.recoveryKey)).rejects.toThrow(expectedError);
  expect(useVault.getState().items).toStrictEqual([]);
});
it("keeps an existing vault when creation is requested again", async () => {
  await expect(createLocalVault(generateRecoveryKey())).rejects.toThrow("既に作成");
  expect(await currentDb().bundle()).toStrictEqual(initial.bundle);
  expect(useVault.getState().phase).toBe("locked");
});
it.for(["meta", "items", "queue", "revisions"] as const)(
  "rolls back vault creation when %s fails and retries with a usable recovery key and editor lock",
  async (table) => {
    await lockVault();
    closeAccountStore();
    await deleteAllAccountStores();
    const targetId = crypto.randomUUID();
    const store = await openAccountStore(targetId);
    const randomUuid = crypto.randomUUID.bind(crypto);
    const uuidSpy = vi.spyOn(crypto, "randomUUID").mockReturnValueOnce(targetId);
    useVault.reset({ phase: "setup" });
    const phases: string[] = [];
    const unsubscribe = useVault.subscribe((state) => phases.push(state.phase));
    store[table].hook("creating", fail);
    try {
      await expect(createLocalVault(generateRecoveryKey())).rejects.toThrow("disk full");
    } finally {
      store[table].hook("creating").unsubscribe(fail);
      unsubscribe();
      uuidSpy.mockRestore();
    }
    expect(await currentDb().bundle()).toBeUndefined();
    expect(await currentDb().items.count()).toBe(0);
    expect(await currentDb().queue.count()).toBe(0);
    expect(await currentDb().revisions.count()).toBe(0);
    expect(useVault.getState().bundle).toBeUndefined();
    expect(useVault.getState()).toMatchObject({
      phase: "setup",
      items: [],
      selected: null,
      workspaces: [],
      workspaceId: null,
      pending: 0,
      unsaved: 0,
      saveFailed: false,
    });
    expect(phases).not.toContain("open");
    await expect(save(createItem())).rejects.toThrow("ロック");
    await navigator.locks.request("veylo-editor", { ifAvailable: true }, (lock) => {
      expect(lock).not.toBeNull();
    });
    const retrySpy = vi.spyOn(crypto, "randomUUID").mockReturnValueOnce(targetId);
    const recoveryKey = generateRecoveryKey();
    await createLocalVault(recoveryKey).finally(() => {
      retrySpy.mockImplementation(randomUuid);
    });
    const bundle = requireValue(await currentDb().bundle());
    expect((await unlock(bundle, recoveryKey)).has(bundle.vaults[0].id)).toBe(true);
    expect(useVault.getState()).toMatchObject({ phase: "open", pending: 1 });
    await navigator.locks.request("veylo-editor", { ifAvailable: true }, (lock) => {
      expect(lock).toBeNull();
    });
    await lockVault();
    await openVault(recoveryKey);
    expect(useVault.getState().items).toStrictEqual([
      expect.objectContaining({ title: "使い方" }) as unknown,
    ]);
  },
);
it("initializes for local use when unauthenticated and does not bind a different account", async () => {
  await lockVault();
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(Response.json({ error: "AUTH_REQUIRED" }, { status: 401 })),
  );
  await initialize();
  expect(useVault.getState()).toMatchObject({ phase: "locked", session: null });
  mockApi(() => ({ approved: true, userId: crypto.randomUUID(), deviceId: crypto.randomUUID() }));
  await initialize();
  expect(useVault.getState().session).toBeNull();
  await currentDb().meta.delete("bundle");
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("offline")));
  await initialize();
  expect(useVault.getState().phase).toBe("setup");
  await expect(openVault(initial.recoveryKey)).resolves.toBeUndefined();
});
it("loads remote keys, rejects rollback and substitution, and locks after a key change", async () => {
  await currentDb().meta.put({ key: "keyVersion", value: 2 });
  mockApi(() => ({ bundle: initial.bundle, version: 1 }));
  await expect(connectKeys()).rejects.toThrow("巻き戻し");
  mockApi(() => ({ bundle: { ...initial.bundle, id: crypto.randomUUID() }, version: 2 }));
  await expect(connectKeys()).rejects.toThrow("別の保管庫");
  const changed = {
    ...initial.bundle,
    vaults: [{ ...initial.bundle.vaults[0], master: initial.bundle.vaults[0].recovery }],
  };
  mockApi(() => ({ bundle: changed, version: 2 }));
  await expect(connectKeys()).rejects.toThrow("差し替え");
  expect(await currentDb().bundle()).toStrictEqual(initial.bundle);
  mockApi(() => ({ bundle: changed, version: 3 }));
  await connectKeys();
  expect(useVault.getState()).toMatchObject({
    phase: "locked",
    bundle: initial.bundle,
    pendingKeys: { bundle: changed, version: 3 },
    items: [],
  });
  expect((await currentDb().meta.get("keyVersion"))?.value).toBe(2);
});
it("rejects a key update that would invalidate an already issued recovery key", async () => {
  const damaged = structuredClone(initial.bundle);
  damaged.vaults[0].recovery = damaged.vaults[0].master;
  mockApi(() => ({ bundle: damaged, version: 2 }));
  await expect(connectKeys()).rejects.toThrow("復旧キー");
  expect(await currentDb().bundle()).toStrictEqual(initial.bundle);
  expect(await currentDb().meta.get("pendingKeys")).toBeUndefined();
});
it("leaves the local key bundle alone when the server responds with an empty bundle", async () => {
  const fetch = mockApi(() => ({ bundle: null, version: 0 }));
  await expect(connectKeys()).rejects.toThrow(expect.objectContaining({ name: "ValiError" }));
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(await currentDb().bundle()).toStrictEqual(initial.bundle);
  expect((await currentDb().meta.get("keyVersion"))?.value).toBeUndefined();
});
it("keeps the vault unlocked when remote keys differ only in JSON property order", async () => {
  const { v: bundleVersion, id, kdf, vaults, passkeyAccess } = initial.bundle;
  mockApi(() => ({ bundle: { vaults, passkeyAccess, kdf, id, v: bundleVersion }, version: 1 }));
  await connectKeys();
  expect(useVault.getState().phase).toBe("open");
  await save(createItem());
  expect(await currentDb().items.count()).toBe(1);
});
it("stages a first remote bundle and commits it only when the new device can unlock it", async () => {
  await lockVault();
  await currentDb().meta.delete("bundle");
  useVault.setState({ bundle: undefined, phase: "setup" });
  mockApi(() => ({ bundle: initial.bundle, version: 1 }));
  await connectKeys();
  expect(await currentDb().bundle()).toBeUndefined();
  expect(useVault.getState()).toMatchObject({
    phase: "locked",
    pendingKeys: { bundle: initial.bundle },
  });
  await expect(openVault("incorrect recovery key")).rejects.toThrow(
    "復旧キーの形式を確認してください",
  );
  expect(await currentDb().bundle()).toBeUndefined();
  await openVault(initial.recoveryKey);
  expect(await currentDb().bundle()).toStrictEqual(initial.bundle);
  expect(useVault.getState()).toMatchObject({
    phase: "open",
    bundle: initial.bundle,
    pendingKeys: undefined,
  });
});
it("checks device approval and avoids synchronization while pending", async () => {
  const fetch = mockApi(() => ({
    approved: false,
    userId: initial.bundle.id,
    deviceId: crypto.randomUUID(),
  }));
  expect(await checkApproval()).toBe(false);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(useVault.getState().session?.approved).toBe(false);
});
it("skips synchronization unless connected, approved, and online", async () => {
  const fetch = mockApi(() => {
    throw new Error("unexpected request");
  });
  await syncNow();
  useVault.setState({ session: testSession(false) });
  await syncNow();
  useVault.setState({ session: testSession() });
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  await expect(syncNow()).rejects.toThrow("オフライン");
  expect(fetch).not.toHaveBeenCalled();
});
it("uploads attachments before page mutations, acknowledges edits, and retries network failures", async () => {
  const item = createItem();
  await save(item);
  const attachment = await uploadAttachment(new File(["file bytes"], "secret.txt"), item);
  useVault.setState({ session: testSession() });
  const fetch = mockApi(createAttachmentUploadSyncHandler(attachment.slice(11)));
  await syncNow();
  expect(fetch.mock.calls.map(([path]) => path)).toStrictEqual([
    "/api/keys",
    "/api/workspaces",
    `/api/files/${attachment.slice(11)}`,
    "/api/sync",
    "/api/sync?cursor=0",
  ]);
  expect(useVault.getState()).toMatchObject({ pending: 0, conflicts: 0, syncStatus: "同期済み" });
  expect((await currentDb().attachments.toArray())[0].uploaded).toBe(1);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("offline")));
  await expect(syncNow()).rejects.toThrow("offline");
  expect(useVault.getState()).toMatchObject({ syncStatus: "同期を再試行します", error: "" });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({}, { status: 403 })),
  );
  await expect(syncNow()).rejects.toMatchObject({ status: 403 });
  expect(useVault.getState().error).toBe("");
  syncInBackground();
  await expect.poll(() => useVault.getState().error).toContain("端末承認");
});
it("announces network failures from background synchronization through the retry indicator", async () => {
  useVault.setState({ session: testSession() });
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("offline")));
  syncInBackground();
  await expect.poll(() => useVault.getState().syncStatus).toBe("同期を再試行します");
  expect(useVault.getState().error).toBe("");
});
it("reports unexpected initialization errors while preserving local access", async () => {
  mockApi(() => {
    throw new Error("Initialization failed");
  });
  await initialize();
  expect(useVault.getState()).toMatchObject({ phase: "open", error: "Initialization failed" });
});

it("rolls back a late ACK abort and retries the same mutation", async () => {
  const item = createItem();
  await save(item);
  const db = currentDb();
  const previous = await db.items.get(item.id);
  const queue = await db.queue.toArray();
  const cursor = await db.meta.get("cursor");
  const head = `sync-head:${queue[0].item.vaultId}`;
  const before = await db.meta.get(head);
  const sent: string[] = [];
  useVault.setState({ session: testSession() });
  mockApi(createRecordingSyncHandler(sent));
  vi.spyOn(db, "acknowledgeRevision").mockRejectedValueOnce(
    new DOMException("abort", "AbortError"),
  );
  await expect(syncNow()).rejects.toMatchObject({ name: "AbortError" });
  expect(useVault.getState().syncStatus).toBe("同期を再試行します");
  expect(await db.queue.toArray()).toStrictEqual(queue);
  expect(await db.items.get(item.id)).toStrictEqual(previous);
  expect(await db.meta.get("cursor")).toStrictEqual(cursor);
  expect(await db.meta.get(head)).toStrictEqual(before);
  await syncNow();
  expect(sent).toStrictEqual([queue[0].id, queue[0].id]);
  expect(await db.queue.count()).toBe(0);
  expect(useVault.getState().syncStatus).toBe("同期済み");
});

function createCoalescedTransport(onPush: () => Promise<void>) {
  const events: SyncEvent[] = [];
  return {
    async push(mutation: Mutation) {
      await onPush();
      const event = syncEvent(mutation.item, mutation.baseVersion + 1);
      events.push(event);
      return event;
    },
    async pull(cursor: number) {
      const page = events.filter((e) => e.cursor > cursor);
      return { events: page, cursor: page.at(-1)?.cursor ?? cursor, more: false };
    },
  };
}

function createAttachmentUploadSyncHandler(attachmentId: string) {
  return routeApi(
    {
      "/api/keys": () => ({ bundle: initial.bundle, version: 1 }),
      "POST /api/sync": (_path, body) => ({
        item: body?.item,
        mutationId: body?.id,
        version: v.parse(mutationSchema, body).baseVersion + 1,
        cursor: 1,
      }),
    },
    (path) =>
      path.startsWith("/api/files/")
        ? { id: attachmentId }
        : { events: [], cursor: 0, more: false },
  );
}

function createRecordingSyncHandler(sent: string[]) {
  return routeApi(
    {
      "/api/keys": () => ({ bundle: initial.bundle, version: 1 }),
      "POST /api/sync": (_path, body) => {
        const mutation = v.parse(mutationSchema, body);
        sent.push(mutation.id);
        return { item: mutation.item, mutationId: mutation.id, version: 1, cursor: 1 };
      },
    },
    () => ({ events: [], cursor: 1, more: false }),
  );
}
