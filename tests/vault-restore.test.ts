const fail = () => {
  throw new Error("disk full during conflict resolution");
};
import { parse } from "valibot";
import { assert, expect, it, onTestFinished, vi } from "vite-plus/test";
import { runtime } from "@/application/vault-runtime.client";
import {
  attachmentUrl,
  backup,
  closeAccountStore,
  conflicts,
  renameWorkspace,
  history,
  lockVault,
  openVault,
  quarantinedAttachments,
  resolve,
  restore,
  rotate,
  save,
  switchWorkspace,
  syncNow,
  updatePage,
  uploadAttachment,
  useVault,
  verifyMaster,
} from "@/application/vault.client";
import { createItem } from "../packages/core/src/index";
import {
  createBackup,
  decryptItem,
  encryptAttachment,
  encryptItem,
  generateRecoveryKey,
  itemKey,
  setupVault,
  unlock,
  encode,
  newWorkspace,
  rotateVaultWithNewAccessKey,
  unlockWorkspaces,
} from "../packages/crypto/src/index";
import {
  mutationSchema,
  type EncryptedItem,
  type KeyBundle,
  type Mutation,
  type SyncEvent,
  type Workspace,
} from "../packages/shared/src/index";
import { deleteAllAccountStores } from "../packages/storage/src/index";
import { syncEvent, syncPullResponse } from "./fixtures/encrypted";
import { jsonBody, routeFetch } from "./fixtures/http";
import { VirtualPasskeyAuthenticator } from "./fixtures/local-passkey";
import { requireValue } from "./fixtures/required";
import { testSession } from "./fixtures/session";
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

async function setupConflictCase(title = "local title", remoteTitle = "remote title") {
  const item = { ...createItem(), title };
  await save(item);
  const local = requireValue(await currentDb().items.get(item.id)).item;
  const v = initial.bundle.vaults[0];
  const remote = await encryptItem(requireValue(initial.keys.get(v.id)), v.id, 1, item.id, {
    ...item,
    title: remoteTitle,
  });
  await currentDb().conflicts.put({ id: item.id, local, remote, version: 2 });
  return item;
}

function spyLockOnSecondDecrypt() {
  const origDecrypt = crypto.subtle.decrypt.bind(crypto.subtle);
  let plaintextBuffer: ArrayBuffer | undefined;
  let calls = 0;
  vi.spyOn(crypto.subtle, "decrypt").mockImplementation(async (...args) => {
    const buffer = await origDecrypt(...args);
    calls++;
    if (calls === 2) {
      plaintextBuffer = buffer;
      await lockVault();
    }
    return buffer;
  });
  return () => plaintextBuffer;
}

function createAttachmentUploadFetchMock(
  shared: Workspace,
  attachmentId: string,
  uploaded: string[],
) {
  return routeFetch({
    "/api/keys": () => Response.json({ bundle: initial.bundle, version: 1 }),
    "/api/workspaces": () =>
      Response.json([
        { id: initial.bundle.vaults[0].id, ownerId: initial.bundle.id, metadata: null },
        { ...shared, role: "editor" },
      ]),
    [`PUT /api/files/${attachmentId}`]: (path) => {
      uploaded.push(path);
      return Response.json({ id: attachmentId });
    },
  });
}

function createDowngradeSyncFetchMock(options: {
  sharedId: string;
  getRemoteWorkspaces: () => Workspace[];
  events: SyncEvent[];
  uploaded: Mutation[];
}) {
  return routeFetch(
    {
      "/api/keys": () => Response.json({ bundle: initial.bundle, version: 1 }),
      "/api/workspaces": () => Response.json(options.getRemoteWorkspaces()),
      "POST /api/sync": (_path, init) => {
        const mutation = parse(mutationSchema, jsonBody(init));
        options.uploaded.push(mutation);
        const current = requireValue(options.events.at(-1));
        if (mutation.baseVersion !== current.version) {
          return Response.json({ item: current.item, version: current.version }, { status: 409 });
        }
        const ack = syncEvent(mutation.item, current.version + 1);
        options.events.push(ack);
        return Response.json(ack);
      },
    },
    (path) => {
      const workspace = new URL(path, location.origin).searchParams.get("workspace");
      return syncPullResponse(path, workspace === options.sharedId ? options.events : []);
    },
  );
}

async function setupDowngradeQuarantineScenario(options: {
  makeDowngraded: (shared: Workspace, viewer: Workspace) => Workspace;
  makeInitialRemote: (personal: Workspace, viewer: Workspace) => Workspace[];
}) {
  const onlineSpy = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  onTestFinished(() => onlineSpy.mockRestore());
  const shared = {
    ...(await newWorkspace(initial.bundle, initial.keys, "Team")),
    role: "editor" as const,
  };
  const keys = new Map(initial.keys);
  await unlockWorkspaces(keys, initial.bundle, [shared]);
  const key = requireValue(keys.get(shared.id));
  const page = { ...createItem(), title: "Confirmed" };
  const confirmed = await encryptItem(key, shared.id, 1, page.id, page);
  const event = syncEvent(confirmed, 3);
  const rejected = await encryptItem(key, shared.id, 1, page.id, { invalid: true });
  const rejectedEvent = syncEvent(rejected, 2);
  await currentDb().meta.put({ key: "workspaces", value: [shared] });
  await currentDb().apply(event);
  await switchWorkspace(shared.id);
  await updatePage(page.id, { title: "Offline edit" });
  const queued = requireValue((await currentDb().queue.toArray())[0]);
  expect(queued.baseVersion).toBe(3);
  const viewer = { ...shared, role: "viewer" as const };
  const downgraded = options.makeDowngraded(shared, viewer);
  await currentDb().meta.put({ key: "workspaces", value: [downgraded] });
  await lockVault();
  await openVault(initial.recoveryKey);
  const { text } = await backup(initial.recoveryKey);
  await lockVault();
  closeAccountStore();
  await deleteAllAccountStores();
  useVault.reset({ phase: "setup" });
  await restore(text, initial.recoveryKey);
  expect(await currentDb().queue.toArray()).toStrictEqual([queued]);
  expect(await currentDb().revisions.get(confirmed.revisionId)).toMatchObject({
    item: confirmed,
    version: 3,
  });

  const personal: Workspace = {
    id: initial.bundle.vaults[0].id,
    ownerId: initial.bundle.id,
    metadata: null,
  };
  let remoteWorkspaces: Workspace[] = options.makeInitialRemote(personal, viewer);
  const uploaded: Mutation[] = [];
  const events = [rejectedEvent];
  vi.stubGlobal(
    "fetch",
    createDowngradeSyncFetchMock({
      sharedId: shared.id,
      getRemoteWorkspaces: () => remoteWorkspaces,
      events,
      uploaded,
    }),
  );
  onlineSpy.mockReturnValue(true);
  useVault.setState({ session: testSession() });
  await syncNow();
  expect(uploaded).toStrictEqual([]);
  expect(await currentDb().queue.toArray()).toStrictEqual([queued]);

  remoteWorkspaces = [personal, viewer];
  await syncNow();
  const quarantineKey = `quarantine:${shared.id}:${page.id}`;
  expect((await currentDb().meta.get(quarantineKey))?.value).toStrictEqual({
    item: rejected,
    version: 2,
  });
  expect(await currentDb().queue.toArray()).toStrictEqual([queued]);

  events.push(event);
  await syncNow();
  expect(await currentDb().meta.get(quarantineKey)).toBeUndefined();
  expect(await currentDb().conflicts.get(page.id)).toBeUndefined();
  expect((await currentDb().items.get(page.id))?.version).toBe(3);
  expect((await currentDb().revisionsPage(page.id)).revisions.map(({ id }) => id)).toStrictEqual([
    queued.id,
    confirmed.revisionId,
  ]);
  onlineSpy.mockReturnValue(false);
  await switchWorkspace(shared.id);
  expect(useVault.getState().items).toStrictEqual([page]);
  expect(await currentDb().queue.toArray()).toStrictEqual([queued]);
  expect(uploaded).toStrictEqual([]);

  onlineSpy.mockReturnValue(true);
  return {
    shared,
    key,
    page,
    queued,
    personal,
    events,
    uploaded,
    setRemoteWorkspaces: (next: Workspace[]) => {
      remoteWorkspaces = next;
    },
  };
}

function createCasSyncFetchMock(options: {
  vaultId: string;
  bundle: KeyBundle;
  keyVersion: number;
  events: SyncEvent[];
  sent: Mutation[];
}) {
  return routeFetch(
    {
      "/api/keys": () => Response.json({ bundle: options.bundle, version: options.keyVersion }),
      "/api/workspaces": () =>
        Response.json([{ id: options.vaultId, ownerId: options.bundle.id, metadata: null }]),
      "POST /api/sync": (_path, init) => {
        const mutation = parse(mutationSchema, jsonBody(init));
        options.sent.push(mutation);
        const current = requireValue(options.events.at(-1));
        if (mutation.baseVersion !== current.version) {
          return Response.json({ item: current.item, version: current.version }, { status: 409 });
        }
        const ack = syncEvent(mutation.item, current.version + 1);
        options.events.push(ack);
        return Response.json(ack);
      },
    },
    (path) => syncPullResponse(path, options.events),
  );
}

async function setupRestoredPendingPage() {
  const onlineSpy = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  onTestFinished(() => onlineSpy.mockRestore());
  const vault = initial.bundle.vaults[0];
  const key = requireValue(initial.keys.get(vault.id));
  const page = { ...createItem(), title: "Confirmed" };
  const confirmed = await encryptItem(key, vault.id, 1, page.id, page);
  await currentDb().apply(syncEvent(confirmed, 3));
  await lockVault();
  await openVault(initial.recoveryKey);
  await updatePage(page.id, { title: "Offline edit" });
  const queued = requireValue((await currentDb().queue.toArray())[0]);
  expect(queued.baseVersion).toBe(3);
  const { text } = await backup(initial.recoveryKey);
  await lockVault();
  closeAccountStore();
  await deleteAllAccountStores();
  useVault.reset({ phase: "setup" });
  await restore(text, initial.recoveryKey);
  expect(await currentDb().queue.toArray()).toStrictEqual([queued]);
  expect((await currentDb().items.get(page.id))?.version).toBe(0);
  expect((await currentDb().revisions.get(queued.id))?.baseVersion).toBe(3);
  return { onlineSpy, vault, page, confirmed, queued };
}

function createInconsistentHeadFetchMock(options: {
  vaultId: string;
  events: SyncEvent[];
  push: () => Response;
}) {
  return routeFetch(
    {
      "/api/keys": () => Response.json({ bundle: initial.bundle, version: 1 }),
      "/api/workspaces": () =>
        Response.json([{ id: options.vaultId, ownerId: initial.bundle.id, metadata: null }]),
      "POST /api/sync": () => options.push(),
    },
    (path) => syncPullResponse(path, options.events),
  );
}

async function setupInconsistentHeadScenario(options: {
  version: number;
  received: number;
  error: string;
  initialEvents: (confirmed: EncryptedItem) => SyncEvent[];
}) {
  const onlineSpy = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  onTestFinished(() => onlineSpy.mockRestore());
  const vault = initial.bundle.vaults[0];
  const key = requireValue(initial.keys.get(vault.id));
  const page = { ...createItem(), title: "Confirmed" };
  const confirmed = await encryptItem(key, vault.id, 1, page.id, page);
  const older = await encryptItem(key, vault.id, 1, page.id, { ...page, title: "Older" });
  await currentDb().apply(syncEvent(confirmed, 3));
  await lockVault();
  await openVault(initial.recoveryKey);
  await updatePage(page.id, { title: "Offline edit" });
  const { text } = await backup(initial.recoveryKey);
  await lockVault();
  closeAccountStore();
  await deleteAllAccountStores();
  useVault.reset({ phase: "setup" });
  await restore(text, initial.recoveryKey);

  const db = currentDb();
  const events = options.initialEvents(confirmed);
  for (const event of events) await db.apply(event);
  const row = requireValue(await db.items.get(page.id));
  const queue = await db.queue.toArray();
  const revisions = await db.revisions.toArray();
  expect(row.version).toBe(options.received);
  expect(queue[0]?.baseVersion).toBe(3);
  const conflict = { id: page.id, local: row.item, remote: older, version: options.version };
  const push = vi.fn(() =>
    Response.json({ item: older, version: options.version }, { status: 409 }),
  );
  vi.stubGlobal("fetch", createInconsistentHeadFetchMock({ vaultId: vault.id, events, push }));
  onlineSpy.mockReturnValue(true);
  useVault.setState({ session: testSession() });
  await expect(syncNow()).rejects.toThrow(options.error);
  expect(push).toHaveBeenCalledTimes(1);
  expect(await db.conflicts.count()).toBe(0);
  expect(await db.items.get(page.id)).toStrictEqual(row);
  expect(await db.queue.toArray()).toStrictEqual(queue);
  expect(await db.revisions.toArray()).toStrictEqual(revisions);

  // Exercise the persistence boundary even if a stale conflict already exists locally.
  await db.conflicts.put(conflict);
  return { onlineSpy, db, page, conflict, row, queue, revisions };
}

function createSimpleSyncFetchMock(vaultId: string, event: SyncEvent, pushes: Mutation[]) {
  return routeFetch(
    {
      "/api/keys": () => Response.json({ bundle: initial.bundle, version: 1 }),
      "/api/workspaces": () =>
        Response.json([{ id: vaultId, ownerId: initial.bundle.id, metadata: null }]),
      "POST /api/sync": (_path, init) => {
        pushes.push(parse(mutationSchema, jsonBody(init)));
        return Response.json(event);
      },
    },
    (path) => syncPullResponse(path, [event]),
  );
}
it("restores missing pages and attachments into an empty store and queues them for sync", async () => {
  const item = createItem();
  await save(item);
  await uploadAttachment(new File(["bytes"], "file"), item);
  await expect(backup("invalid-recovery-key")).rejects.toThrow("復旧キー");
  const { text } = await backup(initial.recoveryKey);
  await lockVault();
  closeAccountStore();
  await deleteAllAccountStores();
  useVault.reset({ phase: "setup" });
  await restore(text, initial.recoveryKey);
  expect(useVault.getState()).toMatchObject({ phase: "open", items: [item], pending: 2 });
  expect(await currentDb().bundle()).toStrictEqual(initial.bundle);
  expect(await currentDb().revisions.count()).toBe(1);
  expect((await currentDb().attachments.toArray())[0].uploaded).toBe(0);
});
it("rejects a different account's backup even before the bound device receives its key bundle", async () => {
  const { text } = await backup(initial.recoveryKey);
  await lockVault();
  await currentDb().meta.delete("bundle");
  await currentDb().meta.put({ key: "userId", value: crypto.randomUUID() });
  await expect(restore(text, initial.recoveryKey)).rejects.toThrow("別のアカウント");
  expect(await currentDb().bundle()).toBeUndefined();
  expect(await currentDb().queue.count()).toBe(0);
});
it("rejects backups with payload identity mismatches before importing data", async () => {
  const v = initial.bundle.vaults[0];
  const item = createItem();
  const encrypted = await encryptItem(requireValue(initial.keys.get(v.id)), v.id, 1, item.id, {
    ...item,
    id: crypto.randomUUID(),
  });
  const invalid = await createBackup(initial.bundle, initial.keys, [encrypted], []);
  await expect(restore(JSON.stringify(invalid), initial.recoveryKey)).rejects.toThrow("識別情報");
  expect(await currentDb().items.count()).toBe(0);
});
it("rejects a different vault or incompatible key bundle without losing current pages", async () => {
  await save(createItem());
  const other = await setupVault(generateRecoveryKey());
  other.vakBytes.fill(0);
  const foreign = await createBackup(other.bundle, other.keys, [], []);
  await expect(restore(JSON.stringify(foreign), other.recoveryKey)).rejects.toThrow("別の保管庫");
  const compatible = await createBackup(initial.bundle, initial.keys, [], []);
  await currentDb().meta.put({
    key: "bundle",
    value: { ...initial.bundle, vaults: other.bundle.vaults },
  });
  await expect(restore(JSON.stringify(compatible), initial.recoveryKey)).rejects.toThrow(
    "既存の鍵",
  );
  expect(await currentDb().items.count()).toBe(1);
});
it("resolves conflicts choosing local after a prior write failure and keeps the expected content", async () => {
  const item = await setupConflictCase();
  const listed = await conflicts();
  expect(listed[0].localItem).toStrictEqual(item);
  expect(listed[0].remoteItem.title).toBe("remote title");
  runtime.writes = Promise.reject(new Error("prior write failed"));
  await resolve(item.id, "local", listed[0]);
  expect(await currentDb().conflicts.count()).toBe(0);
  expect(useVault.getState().items.map((page) => page.title)).toStrictEqual(["local title"]);
  expect(await currentDb().queue.count()).toBe(1);
  expect((await currentDb().queue.toArray())[0].baseVersion).toBe(2);
  await expect(resolve("missing", "local")).resolves.toBeUndefined();
});
it("resolves conflicts choosing remote and keeps the expected content", async () => {
  const item = await setupConflictCase();
  const listed = await conflicts();
  expect(listed[0].localItem).toStrictEqual(item);
  expect(listed[0].remoteItem.title).toBe("remote title");
  await resolve(item.id, "remote", listed[0]);
  expect(await currentDb().conflicts.count()).toBe(0);
  expect(useVault.getState().items.map((page) => page.title)).toStrictEqual(["remote title"]);
  expect(await currentDb().queue.count()).toBe(0);
  await expect(resolve("missing", "remote")).resolves.toBeUndefined();
});
it("resolves conflicts choosing both and keeps the expected content", async () => {
  const item = await setupConflictCase();
  const listed = await conflicts();
  expect(listed[0].localItem).toStrictEqual(item);
  expect(listed[0].remoteItem.title).toBe("remote title");
  await resolve(item.id, "both", listed[0]);
  expect(await currentDb().conflicts.count()).toBe(0);
  const pages = useVault.getState().items;
  expect(pages.map((page) => page.title).toSorted()).toStrictEqual([
    "local title（競合コピー）",
    "remote title",
  ]);
  expect(await currentDb().queue.count()).toBe(1);
  expect(pages.find((page) => page.id !== item.id)?.parentId).toBeNull();
  await expect(resolve("missing", "both")).resolves.toBeUndefined();
});
it.for(["local", "both"] as const)(
  "keeps the entire conflict and outbox when saving the %s resolution fails",
  async (choice) => {
    const item = { ...createItem(), title: "local title" };
    await save(item);
    const row = requireValue(await currentDb().items.get(item.id));
    const vault = initial.bundle.vaults[0];
    const remote = await encryptItem(
      requireValue(initial.keys.get(vault.id)),
      vault.id,
      1,
      item.id,
      { ...item, title: "remote title" },
    );
    const conflict = { id: item.id, local: row.item, remote, version: 2 };
    await currentDb().conflicts.put(conflict);
    const queue = await currentDb().queue.toArray();
    const revisions = await currentDb().revisions.toArray();
    const db = currentDb();
    db.queue.hook("creating", fail);
    try {
      await expect(resolve(item.id, choice)).rejects.toThrow("disk full");
    } finally {
      db.queue.hook("creating").unsubscribe(fail);
    }
    expect(await currentDb().items.get(item.id)).toStrictEqual(row);
    expect(await currentDb().queue.toArray()).toStrictEqual(queue);
    expect(await currentDb().conflicts.get(item.id)).toStrictEqual(conflict);
    expect(await currentDb().revisions.toArray()).toStrictEqual(revisions);
  },
);
it("resolves with the latest local edit instead of the stale conflict preview", async () => {
  const item = { ...createItem(), title: "initial local edit" };
  await save(item);
  const local = requireValue(await currentDb().items.get(item.id)).item;
  const vault = initial.bundle.vaults[0];
  const remote = await encryptItem(requireValue(initial.keys.get(vault.id)), vault.id, 1, item.id, {
    ...item,
    title: "remote title",
  });
  await currentDb().conflicts.put({ id: item.id, local, remote, version: 2 });
  await updatePage(item.id, { title: "new edit after conflict detection" });
  await resolve(item.id, "local");
  expect(useVault.getState().items[0].title).toBe("new edit after conflict detection");
});
it("authenticates the remote choice before removing local edits", async () => {
  const item = createItem();
  await save(item);
  const row = requireValue(await currentDb().items.get(item.id));
  const remote = { ...row.item, content: { ...row.item.content, data: "AAAA" } };
  const conflict = { id: item.id, local: row.item, remote, version: 2 };
  await currentDb().conflicts.put(conflict);
  const queue = await currentDb().queue.toArray();
  await expect(resolve(item.id, "remote")).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
  expect(await currentDb().items.get(item.id)).toStrictEqual(row);
  expect(await currentDb().queue.toArray()).toStrictEqual(queue);
  expect(await currentDb().conflicts.get(item.id)).toStrictEqual(conflict);
});
it("keeps both conflict choices when the local title is already at its length limit", async () => {
  const item = { ...createItem(), title: "A".repeat(300) };
  await save(item);
  const local = requireValue(await currentDb().items.get(item.id)).item;
  const vault = initial.bundle.vaults[0];
  const remote = await encryptItem(requireValue(initial.keys.get(vault.id)), vault.id, 1, item.id, {
    ...item,
    title: "remote title",
  });
  await currentDb().conflicts.put({ id: item.id, local, remote, version: 2 });
  await resolve(item.id, "both");
  expect(useVault.getState().items).toHaveLength(2);
  expect(useVault.getState().items.find((page) => page.id !== item.id)?.title).toHaveLength(300);
});
it("opens renamed personal workspaces after rotating their vault key", async () => {
  const { createLocalVault } = await import("@/application/vault.client");
  await lockVault();
  closeAccountStore();
  await deleteAllAccountStores();
  useVault.reset({ phase: "setup" });
  const rec = generateRecoveryKey();
  await createLocalVault(rec);
  const vaultId = requireValue(useVault.getState().bundle?.vaults[0]).id;
  await renameWorkspace("個人メモ");
  const item = createItem();
  await save(item);
  await rotate(vaultId, rec);
  expect(useVault.getState().workspaces[0].name).toBe("個人メモ");
  await lockVault();
  await openVault(rec);
  expect(useVault.getState().workspaces[0].name).toBe("個人メモ");
  expect(useVault.getState().items.some((entry) => entry.id === item.id)).toBe(true);
});
it.for([
  [new Uint8Array([137, 80, 78, 71]), "image/png"],
  [new Uint8Array([255, 216, 255]), "image/jpeg"],
  [new TextEncoder().encode("GIF89a"), "image/gif"],
  [new TextEncoder().encode("GIF87a"), "image/gif"],
  [new TextEncoder().encode("RIFF0000WEBP"), "image/webp"],
  [new TextEncoder().encode("<svg>script</svg>"), "application/octet-stream"],
  [new Uint8Array(), "application/octet-stream"],
])(
  "serves decrypted attachment bytes with the detected safe type %s -> %s",
  async ([bytes, type]) => {
    const url = await uploadAttachment(new File([bytes], "untrusted.html"), createItem());
    const objectUrl = await attachmentUrl(url);
    onTestFinished(() => URL.revokeObjectURL(objectUrl));
    const response = await fetch(objectUrl);
    expect(response.headers.get("Content-Type")).toBe(type);
    expect(new Uint8Array(await response.arrayBuffer())).toStrictEqual(bytes);
  },
);
it("refuses external attachment URLs and mismatched IDs from the server", async () => {
  await expect(attachmentUrl("https://example.org/tracker.png")).rejects.toThrow("外部");
  const v = initial.bundle.vaults[0];
  const asset = await encryptAttachment(
    requireValue(initial.keys.get(v.id)),
    v.id,
    1,
    new Uint8Array([1]),
  );
  const fetch = mockApi(() => asset);
  await expect(attachmentUrl(`veylo-file:${crypto.randomUUID()}`)).rejects.toThrow("添付ID");
  expect(await currentDb().attachments.count()).toBe(0);
  const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test");
  expect(await attachmentUrl(`veylo-file:${asset.id}`)).toBe("blob:test");
  expect((await currentDb().attachments.get(asset.id))?.uploaded).toBe(1);
  await attachmentUrl(`veylo-file:${asset.id}`);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(createUrl).toHaveBeenCalledTimes(2);
});
it.for([
  {
    kind: "gcm",
    expectedError: "添付ファイルの認証に失敗しました",
    forge: async (_key: CryptoKey, good: Awaited<ReturnType<typeof encryptAttachment>>) => ({
      ...good,
      content: { ...good.content, data: encode(new Uint8Array(32)) },
    }),
  },
  {
    kind: "foreign-vault",
    expectedError: "添付ファイルの保管庫が一致しません",
    forge: async (key: CryptoKey, good: Awaited<ReturnType<typeof encryptAttachment>>) =>
      encryptAttachment(key, crypto.randomUUID(), 1, new Uint8Array([4]), good.id),
  },
])(
  "SA-05: rejects unauthenticated $kind attachments without caching and recovers on valid retry",
  async ({ forge, expectedError }) => {
    const vault = initial.bundle.vaults[0];
    const key = requireValue(initial.keys.get(vault.id));
    const good = await encryptAttachment(key, vault.id, 1, new Uint8Array([1, 2, 3]));
    const forged = await forge(key, good);
    const local = await uploadAttachment(new File(["local"], "local.txt"), createItem());
    await save({ ...createItem(), title: "unsent page" });
    const queue = await currentDb().queue.toArray();
    let served = forged;
    const fetch = mockApi(() => served);
    const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:recovered");
    const reference = `veylo-file:${good.id}`;
    await expect(attachmentUrl(reference)).rejects.toThrow(expectedError);
    expect(await currentDb().attachments.get(good.id)).toBeUndefined();
    expect(await quarantinedAttachments()).toStrictEqual([]);
    expect(createUrl).not.toHaveBeenCalled();

    served = good;
    expect(await attachmentUrl(reference)).toBe("blob:recovered");
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(await currentDb().attachments.get(good.id)).toStrictEqual({
      id: good.id,
      asset: good,
      uploaded: 1,
    });
    expect(await attachmentUrl(reference)).toBe("blob:recovered");
    expect(fetch).toHaveBeenCalledTimes(2);

    await lockVault();
    await openVault(initial.recoveryKey);
    expect(await attachmentUrl(reference)).toBe("blob:recovered");
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(await attachmentUrl(local)).toBe("blob:recovered");
    expect((await backup(initial.recoveryKey)).text).toContain(good.id);
    expect(await currentDb().queue.toArray()).toStrictEqual(queue);
  },
);
it("does not expose or cache a downloaded attachment after locking mid-download or mid-decryption", async () => {
  const v = initial.bundle.vaults[0];
  const asset = await encryptAttachment(
    requireValue(initial.keys.get(v.id)),
    v.id,
    1,
    new Uint8Array([1]),
  );
  mockApi(async () => {
    await lockVault();
    return asset;
  });
  await expect(attachmentUrl(`veylo-file:${asset.id}`)).rejects.toThrow("ロック");
  expect(useVault.getState().phase).toBe("locked");
  expect(await currentDb().attachments.get(asset.id)).toBeUndefined();
  expect(await currentDb().quarantinedAttachments()).toStrictEqual([]);

  await openVault(initial.recoveryKey);
  mockApi(() => asset);
  const getPlaintextBuffer = spyLockOnSecondDecrypt();
  await expect(attachmentUrl(`veylo-file:${asset.id}`)).rejects.toThrow("ロック");
  expect(await currentDb().attachments.get(asset.id)).toBeUndefined();
  expect(await currentDb().quarantinedAttachments()).toStrictEqual([]);
  const plaintextBuffer = getPlaintextBuffer();
  assert(plaintextBuffer);
  expect(Array.from(new Uint8Array(plaintextBuffer))).toStrictEqual(
    Array.from({ length: plaintextBuffer.byteLength }, () => 0),
  );
});
it("rotates keys and reencrypts current items and tombstones while retaining old history", async () => {
  const { createLocalVault } = await import("@/application/vault.client");
  await lockVault();
  closeAccountStore();
  await deleteAllAccountStores();
  useVault.reset({ phase: "setup" });
  const rec = generateRecoveryKey();
  await createLocalVault(rec);
  const vaultId = requireValue(useVault.getState().bundle?.vaults[0]).id;
  await verifyMaster(rec);
  await expect(verifyMaster(encode(new Uint8Array(32)))).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
  const item = createItem();
  await save(item);
  const deleted = createItem();
  await save(deleted, true);
  await rotate(vaultId, rec);
  expect(useVault.getState().phase).toBe("open");
  expect(useVault.getState().items.some((entry) => entry.id === item.id)).toBe(true);
  expect((await currentDb().items.get(deleted.id))?.item.keyVersion).toBe(2);
  expect((await currentDb().items.get(deleted.id))?.item.deleted).toBe(true);
  expect((await history(item.id)).items).toHaveLength(2);
  const reopened = await unlock(requireValue(await currentDb().bundle()), rec);
  const itemRow = requireValue(await currentDb().items.get(item.id));
  expect(await decryptItem(itemKey(reopened, itemRow.item), itemRow.item)).toMatchObject(item);
  const deletedRow = requireValue(await currentDb().items.get(deleted.id));
  expect(await decryptItem(itemKey(reopened, deletedRow.item), deletedRow.item)).toMatchObject(
    deleted,
  );
});
it("locks and clears content when rotation fails", async () => {
  const { createLocalVault } = await import("@/application/vault.client");
  await lockVault();
  closeAccountStore();
  await deleteAllAccountStores();
  useVault.reset({ phase: "setup" });
  const rec = generateRecoveryKey();
  await createLocalVault(rec);
  const beforeBundle = requireValue(await currentDb().bundle());
  await save(createItem());
  await expect(rotate(beforeBundle.vaults[0].id, encode(new Uint8Array(32)))).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
  expect(useVault.getState()).toMatchObject({ phase: "locked", items: [], selected: null });
  expect(await currentDb().bundle()).toStrictEqual(beforeBundle);
});

it("restores viewer and revoked workspace pages without queueing them and displays viewer pages", async () => {
  const personalVault = initial.bundle.vaults[0];
  const viewerWorkspace = {
    ...(await newWorkspace(initial.bundle, initial.keys, "Viewer team")),
    role: "viewer" as const,
  };
  const revokedWorkspace = {
    ...(await newWorkspace(initial.bundle, initial.keys, "Revoked team")),
    role: "editor" as const,
    revoked: true,
  };
  const keys = new Map(initial.keys);
  await unlockWorkspaces(keys, initial.bundle, [viewerWorkspace, revokedWorkspace]);
  const viewerKey = requireValue(keys.get(viewerWorkspace.id));
  const revokedKey = requireValue(keys.get(revokedWorkspace.id));

  const personalPage = { ...createItem(), title: "Personal page" };
  await save(personalPage);
  const viewerPage = { ...createItem(), title: "Viewer page" };
  const revokedPage = { ...createItem(), title: "Revoked page" };
  const viewerItem = await encryptItem(viewerKey, viewerWorkspace.id, 1, viewerPage.id, viewerPage);
  const revokedItem = await encryptItem(
    revokedKey,
    revokedWorkspace.id,
    1,
    revokedPage.id,
    revokedPage,
  );
  const viewerAsset = await encryptAttachment(
    viewerKey,
    viewerWorkspace.id,
    1,
    new Uint8Array([7, 8]),
  );
  const revokedAsset = await encryptAttachment(
    revokedKey,
    revokedWorkspace.id,
    1,
    new Uint8Array([9, 10]),
  );

  await currentDb().meta.put({ key: "workspaces", value: [viewerWorkspace, revokedWorkspace] });
  await currentDb().items.bulkPut([
    { id: viewerItem.id, item: viewerItem, version: 1, localOrder: 0 },
    { id: revokedItem.id, item: revokedItem, version: 1, localOrder: 0 },
  ]);
  await currentDb().attachments.bulkPut([
    { id: viewerAsset.id, asset: viewerAsset, uploaded: 1 },
    { id: revokedAsset.id, asset: revokedAsset, uploaded: 1 },
  ]);

  await lockVault();
  await openVault(initial.recoveryKey);
  const { text } = await backup(initial.recoveryKey);

  await lockVault();
  closeAccountStore();
  await deleteAllAccountStores();
  useVault.reset({ phase: "setup" });
  await restore(text, initial.recoveryKey);

  const queuedVaultIds = (await currentDb().queue.toArray()).map((entry) => entry.item.vaultId);
  expect(queuedVaultIds).toStrictEqual([personalVault.id]);
  expect((await currentDb().attachments.get(viewerAsset.id))?.uploaded).toBe(0);
  expect((await currentDb().attachments.get(revokedAsset.id))?.uploaded).toBe(0);
  expect(useVault.getState().pending).toBe(3);

  await switchWorkspace(viewerWorkspace.id);
  expect(useVault.getState().items).toStrictEqual([viewerPage]);
  const remainingQueue = await currentDb().queue.toArray();
  expect(remainingQueue.filter((entry) => entry.item.vaultId === viewerWorkspace.id)).toStrictEqual(
    [],
  );
  expect(
    remainingQueue.filter((entry) => entry.item.vaultId === revokedWorkspace.id),
  ).toStrictEqual([]);
});

it("preserves unsent attachments through viewer downgrade, backup, restore, and uploads them after regaining editor role", async () => {
  const onlineSpy = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  const shared = {
    ...(await newWorkspace(initial.bundle, initial.keys, "Team")),
    role: "editor" as const,
  };
  await currentDb().meta.put({ key: "workspaces", value: [shared] });
  await switchWorkspace(shared.id);
  const ref = await uploadAttachment(new File(["offline bytes"], "offline.bin"), createItem());
  const attachmentId = ref.slice("veylo-file:".length);
  expect((await currentDb().attachments.get(attachmentId))?.uploaded).toBe(0);

  // Downgrade to viewer before creating backup.
  await currentDb().meta.put({ key: "workspaces", value: [{ ...shared, role: "viewer" }] });
  await lockVault();
  await openVault(initial.recoveryKey);
  const { text } = await backup(initial.recoveryKey);

  // Restore into a clean store while still viewer.
  await lockVault();
  closeAccountStore();
  await deleteAllAccountStores();
  useVault.reset({ phase: "setup" });
  await restore(text, initial.recoveryKey);
  expect((await currentDb().attachments.get(attachmentId))?.uploaded).toBe(0);

  // Regain editor role from server and sync -> attachment must be uploaded to R2.
  onTestFinished(() => onlineSpy.mockRestore());
  onlineSpy.mockReturnValue(true);
  const uploaded: string[] = [];
  vi.stubGlobal("fetch", createAttachmentUploadFetchMock(shared, attachmentId, uploaded));
  useVault.setState({ session: testSession() });
  await syncNow();
  expect(uploaded).toStrictEqual([`/api/files/${attachmentId}`]);
  expect((await currentDb().attachments.get(attachmentId))?.uploaded).toBe(1);
  expect(useVault.getState().pending).toBe(0);
});

const viewerDowngrade = {
  makeDowngraded: (_shared: Workspace, viewer: Workspace) => viewer,
  makeInitialRemote: (personal: Workspace, viewer: Workspace) => [personal, viewer],
};
const revokedDowngrade = {
  makeDowngraded: (shared: Workspace) => ({ ...shared, revoked: true }),
  makeInitialRemote: (personal: Workspace) => [personal],
};

it("preserves offline page edits through viewer restoration and quarantine (concurrent=false)", async () => {
  const { shared, page, personal, uploaded, setRemoteWorkspaces } =
    await setupDowngradeQuarantineScenario(viewerDowngrade);

  setRemoteWorkspaces([personal, shared]);
  await syncNow();
  expect(uploaded).toHaveLength(1);
  expect(uploaded[0]?.baseVersion).toBe(3);
  expect(await currentDb().queue.count()).toBe(0);
  expect(await currentDb().conflicts.get(page.id)).toBeUndefined();
  expect(useVault.getState().items[0]?.title).toBe("Offline edit");
});

it.for([
  { label: "viewer", config: viewerDowngrade },
  { label: "revoked", config: revokedDowngrade },
])(
  "preserves offline page edits through $label restoration and quarantine (concurrent=true)",
  async ({ config }) => {
    const { shared, key, page, queued, personal, events, uploaded, setRemoteWorkspaces } =
      await setupDowngradeQuarantineScenario(config);

    const latestPage = { ...page, title: "Concurrent edit" };
    const latest = await encryptItem(key, shared.id, 1, page.id, latestPage);
    events.push(syncEvent(latest, 4));
    await syncNow();
    expect(useVault.getState().items).toStrictEqual([latestPage]);
    expect(await currentDb().conflicts.get(page.id)).toMatchObject({
      local: queued.item,
      remote: latest,
      version: 4,
    });
    expect(await currentDb().queue.toArray()).toStrictEqual([queued]);
    expect(uploaded).toStrictEqual([]);

    setRemoteWorkspaces([personal, shared]);
    await syncNow();
    await resolve(page.id, "local");
    expect(uploaded).toHaveLength(1);
    expect(uploaded[0]?.baseVersion).toBe(4);
    expect(await currentDb().queue.count()).toBe(0);
    expect(await currentDb().conflicts.get(page.id)).toBeUndefined();
    expect(useVault.getState().items[0]?.title).toBe("Offline edit");
  },
);

it("preserves a restored pending base version through edit and sends against the unchanged server", async () => {
  const { onlineSpy, vault, page, confirmed, queued } = await setupRestoredPendingPage();

  await updatePage(page.id, { title: "Edited after restore" });
  const next = requireValue((await currentDb().queue.toArray())[0]);
  expect(next.baseVersion).toBe(3);
  expect((await currentDb().revisions.get(next.id))?.baseVersion).toBe(3);
  expect((await currentDb().items.get(page.id))?.version).toBe(0);

  const events = [syncEvent(confirmed, 3)];
  const sent: Mutation[] = [];
  vi.stubGlobal(
    "fetch",
    createCasSyncFetchMock({
      vaultId: vault.id,
      bundle: initial.bundle,
      keyVersion: 1,
      events,
      sent,
    }),
  );
  onlineSpy.mockReturnValue(true);
  useVault.setState({ session: testSession() });
  await syncNow();
  expect(sent).toHaveLength(1);
  const mutation = requireValue(sent[0]);
  expect(mutation.baseVersion).toBe(3);
  expect(mutation.item.keyVersion).toBe(1);
  expect(mutation.id).not.toBe(queued.id);
  expect(await currentDb().queue.count()).toBe(0);
  expect(await currentDb().conflicts.count()).toBe(0);
  expect((await currentDb().items.get(page.id))?.version).toBe(4);
  expect((await currentDb().revisions.get(mutation.id))?.baseVersion).toBe(3);
  expect(useVault.getState().items[0]?.title).toBe("Edited after restore");
});

it("preserves a restored pending base version through rotation and sends against the unchanged server", async () => {
  const { onlineSpy, vault, page, confirmed, queued } = await setupRestoredPendingPage();

  const rotated = await rotateVaultWithNewAccessKey(initial.bundle, vault.id, initial.recoveryKey);
  rotated.vakBytes.fill(0);
  const bundle = rotated.bundle;
  await currentDb().meta.bulkPut([
    { key: "bundle", value: bundle },
    { key: "keyVersion", value: 2 },
  ]);
  await lockVault();
  await openVault(initial.recoveryKey);

  const events = [syncEvent(confirmed, 3)];
  const sent: Mutation[] = [];
  vi.stubGlobal(
    "fetch",
    createCasSyncFetchMock({
      vaultId: vault.id,
      bundle,
      keyVersion: 2,
      events,
      sent,
    }),
  );
  onlineSpy.mockReturnValue(true);
  useVault.setState({ session: testSession() });
  await syncNow();
  expect(sent).toHaveLength(1);
  const mutation = requireValue(sent[0]);
  expect(mutation.baseVersion).toBe(3);
  expect(mutation.item.keyVersion).toBe(2);
  expect(mutation.id).not.toBe(queued.id);
  expect(await currentDb().queue.count()).toBe(0);
  expect(await currentDb().conflicts.count()).toBe(0);
  expect((await currentDb().items.get(page.id))?.version).toBe(4);
  expect((await currentDb().revisions.get(mutation.id))?.baseVersion).toBe(3);
  expect(useVault.getState().items[0]?.title).toBe("Offline edit");
});

const noInitialEvents = () => [] as SyncEvent[];
const confirmedV3Event = (confirmed: EncryptedItem) => [syncEvent(confirmed, 3)];

it.for([
  { version: 2, received: 0, error: "巻き戻し", initialEvents: noInitialEvents },
  { version: 3, received: 3, error: "差し替え", initialEvents: confirmedV3Event },
])(
  "rejects an inconsistent server head v$version after restore and protects automatic resolution",
  async ({ version, received, error, initialEvents }) => {
    const { db, page, conflict, row, queue, revisions } = await setupInconsistentHeadScenario({
      version,
      received,
      error,
      initialEvents,
    });
    await expect(syncNow()).rejects.toThrow(error);
    expect(await db.conflicts.get(page.id)).toStrictEqual(conflict);
    expect(await db.items.get(page.id)).toStrictEqual(row);
    expect(await db.queue.toArray()).toStrictEqual(queue);
    expect(await db.revisions.toArray()).toStrictEqual(revisions);
  },
);

it.for([
  {
    choice: "local" as const,
    version: 2,
    received: 0,
    error: "巻き戻し",
    initialEvents: noInitialEvents,
  },
  {
    choice: "remote" as const,
    version: 2,
    received: 0,
    error: "巻き戻し",
    initialEvents: noInitialEvents,
  },
  {
    choice: "both" as const,
    version: 2,
    received: 0,
    error: "巻き戻し",
    initialEvents: noInitialEvents,
  },
  {
    choice: "local" as const,
    version: 3,
    received: 3,
    error: "差し替え",
    initialEvents: confirmedV3Event,
  },
  {
    choice: "remote" as const,
    version: 3,
    received: 3,
    error: "差し替え",
    initialEvents: confirmedV3Event,
  },
  {
    choice: "both" as const,
    version: 3,
    received: 3,
    error: "差し替え",
    initialEvents: confirmedV3Event,
  },
])(
  "rejects an inconsistent server head v$version after restore and protects $choice resolution",
  async ({ choice, version, received, error, initialEvents }) => {
    const { onlineSpy, db, page, conflict, row, queue, revisions } =
      await setupInconsistentHeadScenario({ version, received, error, initialEvents });
    onlineSpy.mockReturnValue(false);
    await expect(resolve(page.id, choice)).rejects.toThrow(error);
    expect(await db.conflicts.get(page.id)).toStrictEqual(conflict);
    expect(await db.items.get(page.id)).toStrictEqual(row);
    expect(await db.queue.toArray()).toStrictEqual(queue);
    expect(await db.revisions.toArray()).toStrictEqual(revisions);
  },
);

it("restores a viewer's confirmed snapshot offline without displaying new unsent pages", async () => {
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  const shared = {
    ...(await newWorkspace(initial.bundle, initial.keys, "Team")),
    role: "editor" as const,
  };
  const keys = new Map(initial.keys);
  await unlockWorkspaces(keys, initial.bundle, [shared]);
  const key = requireValue(keys.get(shared.id));
  const page = { ...createItem(), title: "Confirmed" };
  const confirmed = await encryptItem(key, shared.id, 1, page.id, page);
  await currentDb().meta.put({ key: "workspaces", value: [shared] });
  await currentDb().apply(syncEvent(confirmed, 3));
  await switchWorkspace(shared.id);
  await updatePage(page.id, { title: "Offline edit" });
  await save({ ...createItem(), title: "Unsent new page" });
  const queue = await currentDb().queue.toArray();
  const viewer = { ...shared, role: "viewer" as const };
  await currentDb().meta.put({ key: "workspaces", value: [viewer] });
  await lockVault();
  await openVault(initial.recoveryKey);
  await switchWorkspace(shared.id);
  expect(useVault.getState().items).toStrictEqual([page]);
  const { text } = await backup(initial.recoveryKey);
  await lockVault();
  closeAccountStore();
  await deleteAllAccountStores();
  useVault.reset({ phase: "setup" });
  const fetch = vi.fn(() => Promise.reject(new Error("offline")));
  vi.stubGlobal("fetch", fetch);
  await restore(text, initial.recoveryKey);
  await switchWorkspace(shared.id);
  expect(useVault.getState().items).toStrictEqual([page]);
  expect(await currentDb().queue.toArray()).toStrictEqual(queue);
  expect(await currentDb().revisions.get(confirmed.revisionId)).toMatchObject({
    item: confirmed,
    version: 3,
  });
  expect(fetch).not.toHaveBeenCalled();
});

it.for([
  {
    format: "current",
    expectedRestoredVersion: 3,
    expectedBaseVersion: 3,
    makeBackup: async () => (await backup(initial.recoveryKey)).text,
  },
  {
    format: "legacy",
    expectedRestoredVersion: undefined,
    expectedBaseVersion: 0,
    makeBackup: async (confirmed: EncryptedItem) =>
      JSON.stringify(await createBackup(initial.bundle, initial.keys, [confirmed], [])),
  },
])(
  "syncs a confirmed version-three page restored from a $format backup",
  async ({ makeBackup, expectedRestoredVersion, expectedBaseVersion }) => {
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    onTestFinished(() => online.mockRestore());
    const vault = initial.bundle.vaults[0];
    const key = requireValue(initial.keys.get(vault.id));
    const page = createItem();
    const confirmed = await encryptItem(key, vault.id, 1, page.id, page);
    const event = syncEvent(confirmed, 3);
    await currentDb().apply(event);
    const text = await makeBackup(confirmed);
    await lockVault();
    closeAccountStore();
    await deleteAllAccountStores();
    useVault.reset({ phase: "setup" });
    await restore(text, initial.recoveryKey);
    expect((await currentDb().revisions.get(confirmed.revisionId))?.version).toBe(
      expectedRestoredVersion,
    );
    const pushes: Mutation[] = [];
    vi.stubGlobal("fetch", createSimpleSyncFetchMock(vault.id, event, pushes));
    online.mockReturnValue(true);
    useVault.setState({ session: testSession() });
    await syncNow();
    expect(pushes).toHaveLength(1);
    expect(pushes[0]?.baseVersion).toBe(expectedBaseVersion);
    expect(await currentDb().queue.count()).toBe(0);
    expect(await currentDb().conflicts.count()).toBe(0);
    expect((await currentDb().items.get(page.id))?.version).toBe(3);
    expect((await currentDb().revisions.get(confirmed.revisionId))?.version).toBe(3);
    expect(useVault.getState().items).toStrictEqual([page]);
  },
);

it("rejects a displayed conflict when the persisted local revision has changed", async () => {
  const item = { ...createItem(), title: "local before" };
  await save(item);
  const local = requireValue(await currentDb().items.get(item.id)).item;
  const vault = initial.bundle.vaults[0];
  const remote = await encryptItem(requireValue(initial.keys.get(vault.id)), vault.id, 1, item.id, {
    ...item,
    title: "remote",
  });
  await currentDb().conflicts.put({ id: item.id, local, remote, version: 2 });
  const previous = requireValue((await conflicts())[0]);
  await save({ ...item, title: "local after" });
  const latest = requireValue(await currentDb().items.get(item.id));
  await expect(resolve(item.id, "remote", previous)).rejects.toThrow("競合が更新されました");
  expect(await currentDb().conflicts.get(item.id)).toBeDefined();
  expect(await currentDb().items.get(item.id)).toStrictEqual(latest);
  expect(requireValue((await conflicts())[0]).localItem.title).toBe("local after");
});
