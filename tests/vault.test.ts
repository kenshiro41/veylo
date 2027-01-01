import * as v from "valibot";
import { expect, it, vi } from "vite-plus/test";
import {
  backup,
  changePageComment,
  closeAccountStore,
  createWorkspace,
  ensurePageDocument,
  renameWorkspace,
  switchWorkspace,
  inviteToWorkspace,
  joinWorkspace,
  lockVault,
  openAccountStore,
  openVault,
  pageThreads,
  restore,
  save,
  syncNow,
  uploadAttachment,
  useVault,
} from "@/application/vault.client";
import { createItem } from "../packages/core/src/index";
import {
  generateRecoveryKey,
  setupVault,
  unlockWorkspaces,
  verifyBackup,
  newWorkspace,
  workspaceKeyBytes,
  openWorkspaceInvitation,
  rotateWorkspace,
} from "../packages/crypto/src/index";
import {
  idSchema,
  envelopeSchema,
  type Envelope,
  type Workspace,
  workspaceSchema,
} from "../packages/shared/src/index";
import { checkedObject } from "../packages/shared/src/validation";
import { deleteAllAccountStores, registerAccount } from "../packages/storage/src/index";
import { jsonBody, requestPath, routeApi, routeFetch } from "./fixtures/http";
import { requireValue } from "./fixtures/required";
import { testSession } from "./fixtures/session";
import { currentDb, registerFixtureHooks, initial, mockApi } from "./vault.fixture";
registerFixtureHooks();
it("renames the personal workspace, isolates offline workspace edits, and backs up their keys", async () => {
  await renameWorkspace("  自分のノート  ");
  const personal = requireValue(useVault.getState().workspaceId);
  const item = { ...createItem(), title: "personal only" };
  await save(item);
  const shared = await newWorkspace(initial.bundle, initial.keys, "チーム");
  const cached = v.parse(
    v.array(workspaceSchema),
    requireValue(await currentDb().meta.get("workspaces")).value,
  );
  await currentDb().meta.put({ key: "workspaces", value: [...cached, shared] });
  await lockVault();
  expect(useVault.getState().workspaces).toStrictEqual([]);
  await openVault(initial.recoveryKey);
  expect(useVault.getState().workspaces.map((w) => w.name)).toStrictEqual([
    "自分のノート",
    "チーム",
  ]);
  await switchWorkspace(shared.id);
  expect(useVault.getState().items).toStrictEqual([]);
  const page = { ...createItem(), title: "shared only" };
  const saving = save(page);
  await switchWorkspace(personal);
  await saving;
  expect(useVault.getState().items).toStrictEqual([item]);
  await switchWorkspace(shared.id);
  expect(useVault.getState().items).toStrictEqual([page]);
  await lockVault();
  await openVault(initial.recoveryKey);
  expect(useVault.getState()).toMatchObject({ workspaceId: shared.id, items: [page] });
  const { text } = await backup(initial.recoveryKey);
  expect(text).not.toContain("personal only");
  expect(text).not.toContain("チーム");
  const verified = await verifyBackup(JSON.parse(text), initial.recoveryKey);
  expect(verified.backup.items).toHaveLength(2);
  expect(verified.keys.has(shared.id)).toBe(true);
  await lockVault();
  closeAccountStore();
  await deleteAllAccountStores();
  useVault.reset();
  await restore(text, initial.recoveryKey);
  await switchWorkspace(shared.id);
  expect(useVault.getState().items).toStrictEqual([page]);
  await switchWorkspace(personal);
  expect(useVault.getState().items).toStrictEqual([item]);
  await expect(renameWorkspace(" ")).rejects.toThrow("名前を入力");
});
it.for([
  {
    source: "personal",
    expectedSharedCursor: 0,
    expectedPersonalCursor: 1,
    pickWorkspaces: (personalId: string, sharedId: string) => ({
      sourceId: personalId,
      destinationId: sharedId,
    }),
  },
  {
    source: "shared",
    expectedSharedCursor: 1,
    expectedPersonalCursor: 0,
    pickWorkspaces: (personalId: string, sharedId: string) => ({
      sourceId: sharedId,
      destinationId: personalId,
    }),
  },
])(
  "keeps pending $source edits visible and syncs them after switching workspaces",
  async ({ pickWorkspaces, expectedSharedCursor, expectedPersonalCursor }) => {
    const personal = requireValue(useVault.getState().workspaceId);
    const shared = await newWorkspace(initial.bundle, initial.keys, "Team");
    const idle = await newWorkspace(initial.bundle, initial.keys, "Idle team");
    await currentDb().meta.put({ key: "workspaces", value: [shared, idle] });
    const { sourceId, destinationId } = pickWorkspaces(personal, shared.id);
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    await switchWorkspace(sourceId);
    const item = { ...createItem(), title: "Offline edit" };
    await save(item);
    const attachment = await uploadAttachment(new File(["bytes"], "file.txt"), item);
    await switchWorkspace(destinationId);
    expect(useVault.getState()).toMatchObject({
      pending: 2,
      items: [],
      workspaceId: destinationId,
    });
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    const fetch = mockApi(createAttachmentSyncHandler(attachment.slice(11)));
    useVault.setState({ session: testSession() });
    await syncNow();
    expect(await currentDb().queue.count()).toBe(0);
    expect(useVault.getState()).toMatchObject({
      pending: 0,
      items: [],
      workspaceId: destinationId,
      syncStatus: "同期済み",
    });
    const paths = fetch.mock.calls.map(([path]) => path);
    expect(paths).toContain("/api/sync?cursor=0");
    expect(paths).toContain(`/api/sync?workspace=${shared.id}&cursor=0`);
    expect(paths.some((path) => requestPath(path).includes(idle.id))).toBe(false);
    expect(paths.indexOf(`/api/files/${attachment.slice(11)}`)).toBeLessThan(
      paths.indexOf("/api/sync"),
    );
    expect((await currentDb().attachments.toArray())[0].uploaded).toBe(1);
    expect((await currentDb().meta.get(`cursor:${shared.id}`))?.value).toBe(expectedSharedCursor);
    expect((await currentDb().meta.get("cursor"))?.value).toBe(expectedPersonalCursor);
  },
);
it("retries encrypted offline comments in an inactive workspace and reads them after key rotation", async () => {
  const personal = requireValue(useVault.getState().workspaceId);
  const shared = await newWorkspace(initial.bundle, initial.keys, "Team");
  await currentDb().meta.put({ key: "workspaces", value: [shared] });
  const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  await switchWorkspace(shared.id);
  const item = createItem();
  await save(item);
  useVault.setState({ selected: item.id });
  const text = "Confidential offline review";
  await changePageComment(await ensurePageDocument(item.id), { type: "post", text });
  const [queued] = await currentDb().queueByVault(shared.id);
  expect(JSON.stringify(queued)).not.toContain(text);
  await switchWorkspace(personal);
  online.mockReturnValue(true);
  const failState = { fail: true };
  const fetch = mockApi(createFailingPushHandler(failState));
  useVault.setState({ session: testSession() });
  await expect(syncNow()).rejects.toThrow("offline");
  expect(await currentDb().queue.count()).toBe(1);
  expect(useVault.getState()).toMatchObject({ pending: 1, syncStatus: "同期を再試行します" });
  failState.fail = false;
  await syncNow();
  expect(await currentDb().queue.count()).toBe(0);
  expect(useVault.getState()).toMatchObject({ pending: 0, workspaceId: personal, items: [] });
  const uploads = fetch.mock.calls.filter(([path]) => path === "/api/sync");
  expect(JSON.stringify(uploads)).not.toContain(text);
  expect(jsonBody(uploads.at(-1)?.[1]).item).toStrictEqual(queued.item);

  online.mockReturnValue(false);
  await lockVault();
  const keys = new Map(initial.keys);
  await unlockWorkspaces(keys, initial.bundle, [shared]);
  const rotated = await rotateWorkspace(initial.bundle, keys, shared);
  await currentDb().meta.put({ key: "workspaces", value: [rotated] });
  await openVault(initial.recoveryKey);
  await switchWorkspace(shared.id);
  const page = await ensurePageDocument(item.id);
  const threads = pageThreads(page);
  expect(threads).toMatchObject([{ messages: [{ text }] }]);
  useVault.setState({ selected: item.id });
  await changePageComment(page, { type: "post", threadId: threads[0].id, text: "Reply" });
  expect((await currentDb().items.get(item.id))?.item.keyVersion).toBe(2);
});
it("rejects stale comment controls after an editor becomes a viewer without changing the draft", async () => {
  const shared = await newWorkspace(initial.bundle, initial.keys, "Team");
  const editor = { ...shared, ownerId: crypto.randomUUID(), role: "editor" as const };
  await currentDb().meta.put({ key: "workspaces", value: [editor] });
  await switchWorkspace(shared.id);
  const item = createItem();
  await save(item);
  useVault.setState({ selected: item.id });
  const page = await ensurePageDocument(item.id);
  await changePageComment(page, { type: "post", text: "Keep this discussion" });
  const threads = pageThreads(page);
  const queued = await currentDb().queueByVault(shared.id);
  useVault.setState({ workspaces: [{ ...editor, name: "Team", role: "viewer" }] });
  expect(() => changePageComment(page, { type: "delete", threadId: threads[0].id })).toThrow(
    "コメントを変更できません",
  );
  expect(pageThreads(page)).toStrictEqual(threads);
  expect(await currentDb().queueByVault(shared.id)).toStrictEqual(queued);
});
it("keeps pending edits visible when their inactive workspace is removed", async () => {
  const { personal, shared, queued, fetch } = await syncInactiveWorkspaceCase("removed");
  expect(await currentDb().queue.toArray()).toStrictEqual([queued]);
  expect(useVault.getState()).toMatchObject({
    pending: 1,
    workspaceId: personal,
    items: [],
    syncStatus: "同期未完了",
  });
  expect(await currentDb().conflicts.count()).toBe(0);
  expect(fetch.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
  expect((await currentDb().meta.get("workspaces"))?.value).toContainEqual({
    ...shared,
    revoked: true,
  });
  await lockVault();
  await openVault(initial.recoveryKey);
  expect(useVault.getState()).toMatchObject({ workspaceId: personal, items: [] });
  expect(await currentDb().queue.toArray()).toStrictEqual([queued]);
});
it("keeps pending edits visible when their inactive workspace is conflicted", async () => {
  const { personal, queued, fetch } = await syncInactiveWorkspaceCase("conflicted");
  expect(await currentDb().queue.toArray()).toStrictEqual([queued]);
  expect(useVault.getState()).toMatchObject({
    pending: 1,
    workspaceId: personal,
    items: [],
    syncStatus: "同期未完了",
  });
  expect(await currentDb().conflicts.count()).toBe(1);
  expect(fetch.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
});
it("rejects a workspace key generation rollback without replacing cached keys", async () => {
  const shared = await newWorkspace(initial.bundle, initial.keys, "Team");
  const opened = new Map(initial.keys);
  await unlockWorkspaces(opened, initial.bundle, [shared]);
  const next = await rotateWorkspace(initial.bundle, opened, shared);
  await currentDb().meta.put({ key: "workspaces", value: [next] });
  await switchWorkspace(shared.id);
  const fetch = createKeysOrWorkspacesFetch([shared]);
  vi.stubGlobal("fetch", fetch);
  useVault.setState({ session: testSession() });
  await expect(syncNow()).rejects.toThrow("鍵バージョンの巻き戻し");
  expect(useVault.getState().workspaces.find((w) => w.id === shared.id)?.keyVersion).toBe(2);
  expect((await currentDb().meta.get("workspaces"))?.value).toContainEqual(next);
});
it("requires a connected approved account to create or join a workspace", async () => {
  await expect(createWorkspace("Team")).rejects.toThrow("パスキー");
  await expect(joinWorkspace("invalid")).rejects.toThrow("パスキー");
  await expect(inviteToWorkspace()).rejects.toThrow("パスキー");
  useVault.setState({ session: testSession() });
  await expect(joinWorkspace("invalid")).rejects.toThrow("招待リンクまたはコードが不正です");
  await expect(inviteToWorkspace()).rejects.toThrow("所有者");
});
it("refuses workspace operations while locked without sending a request", async () => {
  await lockVault();
  const fetch = mockApi(() => ({}));
  await expect(createWorkspace("Team")).rejects.toThrow("解除してください");
  await expect(inviteToWorkspace()).rejects.toThrow("解除してください");
  await expect(joinWorkspace("invalid")).rejects.toThrow("解除してください");
  await expect(switchWorkspace(crypto.randomUUID())).rejects.toThrow("解除してから");
  expect(fetch).not.toHaveBeenCalled();
});
it("keeps the current workspace after a missing switch target and permits retry", async () => {
  const personalId = useVault.getState().workspaceId;
  const storedId = await currentDb().meta.get("workspaceId");
  const page = createItem();
  await save(page);
  await expect(switchWorkspace(crypto.randomUUID())).rejects.toThrow("見つかりません");
  expect(useVault.getState()).toMatchObject({ workspaceId: personalId, items: [page] });
  expect(await currentDb().meta.get("workspaceId")).toStrictEqual(storedId);
  await renameWorkspace("Still usable");
  expect(useVault.getState().workspaces[0].name).toBe("Still usable");
});
it.for([
  {
    field: "id",
    buildForged: () => ({
      id: crypto.randomUUID(),
      ownerId: initial.bundle.id,
      metadata: null,
    }),
  },
  {
    field: "owner",
    buildForged: (personalId: string) => ({
      id: personalId,
      ownerId: crypto.randomUUID(),
      metadata: null,
    }),
  },
])("rejects a cached personal workspace with a forged $field", async ({ buildForged }) => {
  const personalId = requireValue(useVault.getState().workspaceId);
  await lockVault();
  await currentDb().meta.put({
    key: "workspaces",
    value: [buildForged(personalId)],
  });
  await expect(openVault(initial.recoveryKey)).rejects.toThrow("識別情報が不正");
  expect(useVault.getState()).toMatchObject({ phase: "locked", items: [], workspaces: [] });
});
it("creates, renames and invites to a shared workspace, then joins with another account", async () => {
  const inviteState: {
    created?: Workspace;
    invitation?: { id: string; token: string; encryptedKey: Envelope };
  } = {};
  const fetch = mockApi(createInviteFlowHandler(inviteState));
  useVault.setState({ session: testSession() });
  const personalId = useVault.getState().workspaceId;
  await createWorkspace("Team");
  await syncNow();
  const sharedId = requireValue(useVault.getState().workspaceId);
  expect(sharedId).not.toBe(personalId);
  expect(useVault.getState().workspaces.find((w) => w.id === sharedId)?.name).toBe("Team");
  await renameWorkspace("Renamed team");
  await syncNow();
  expect(useVault.getState().workspaces.find((w) => w.id === sharedId)?.name).toBe("Renamed team");
  inviteState.created = useVault.getState().workspaces.find((w) => w.id === sharedId);
  const code = await inviteToWorkspace();
  const [id, token, secret] = code.split(".");
  expect(inviteState.invitation).toMatchObject({ id, token });
  expect(JSON.stringify(fetch.mock.calls)).not.toContain(secret);
  const raw = await openWorkspaceInvitation(
    requireValue(inviteState.invitation).encryptedKey,
    sharedId,
    id,
    secret,
  );
  expect(raw).toStrictEqual(
    await workspaceKeyBytes(initial.keys, initial.bundle, requireValue(inviteState.created)),
  );
  raw.fill(0);
  await lockVault();
  closeAccountStore();
  await deleteAllAccountStores();
  const member = await setupVault(generateRecoveryKey());
  member.vakBytes.fill(0);
  const memberStore = await openAccountStore(member.bundle.id);
  registerAccount(member.bundle.id, "local", true);
  await memberStore.meta.put({ key: "bundle", value: member.bundle });
  useVault.reset();
  await openVault(member.recoveryKey);
  useVault.setState({ session: testSession() });
  await joinWorkspace(code);
  await syncNow();
  expect(useVault.getState()).toMatchObject({ workspaceId: sharedId });
  const joined = requireValue(useVault.getState().workspaces.find((w) => w.id === sharedId));
  expect(joined).toMatchObject({ name: "Renamed team", ownerId: initial.bundle.id });
  expect(joined.access?.vaultId).toBe(member.bundle.vaults[0].id);
  await expect(renameWorkspace("Unauthorized rename")).rejects.toThrow("所有者");
  await expect(inviteToWorkspace()).rejects.toThrow("所有者");
  await expect(joinWorkspace(code)).rejects.toThrow("既に参加");
});
it.for([
  `invalid.${"A".repeat(43)}.${"A".repeat(43)}`,
  `${crypto.randomUUID()}.invalid.${"A".repeat(43)}`,
  `${crypto.randomUUID()}.${"A".repeat(43)}.invalid`,
])("rejects a malformed invitation before sending it: %s", async (code) => {
  const fetch = mockApi(() => ({}));
  useVault.setState({ session: testSession() });
  await expect(joinWorkspace(code)).rejects.toThrow("招待リンクまたはコードが不正です");
  expect(fetch).not.toHaveBeenCalled();
});

function createAttachmentSyncHandler(attachmentId: string) {
  return routeApi(
    {
      "/api/keys": () => ({ bundle: initial.bundle, version: 1 }),
      [`/api/files/${attachmentId}`]: () => ({ id: attachmentId }),
      "POST /api/sync": (_path, body) => ({
        item: body?.item,
        mutationId: body?.id,
        version: 1,
        cursor: 1,
      }),
    },
    (path) =>
      path.startsWith("/api/files/")
        ? { id: attachmentId }
        : { events: [], cursor: 0, more: false },
  );
}

function createFailingPushHandler(failState: { fail: boolean }) {
  return routeApi({
    "/api/keys": () => ({ bundle: initial.bundle, version: 1 }),
    "POST /api/sync": (_path, body) => {
      if (failState.fail) throw new TypeError("offline");
      return { item: body?.item, mutationId: body?.id, version: 1, cursor: 1 };
    },
  });
}

async function syncInactiveWorkspaceCase(condition: "removed" | "conflicted") {
  const personal = requireValue(useVault.getState().workspaceId);
  const shared = await newWorkspace(initial.bundle, initial.keys, "Team");
  await currentDb().meta.put({ key: "workspaces", value: [shared] });
  await switchWorkspace(shared.id);
  const item = createItem();
  await save(item);
  const queued = (await currentDb().queue.toArray())[0];
  await switchWorkspace(personal);
  const fetch = routeFetch({
    "/api/keys": () => Response.json({ bundle: initial.bundle, version: 1 }),
    "/api/workspaces": () => Response.json(condition === "removed" ? [] : [shared]),
    "POST /api/sync": () => Response.json({ item: queued.item, version: 1 }, { status: 409 }),
  });
  vi.stubGlobal("fetch", fetch);
  useVault.setState({ session: testSession() });
  await syncNow();
  return { personal, shared, queued, fetch };
}

function createKeysOrWorkspacesFetch(workspaces: Workspace[]) {
  return vi.fn(async (path: string) =>
    Response.json(path === "/api/keys" ? { bundle: initial.bundle, version: 1 } : workspaces),
  );
}

function createInviteFlowHandler(state: {
  created?: Workspace;
  invitation?: { id: string; token: string; encryptedKey: Envelope };
}) {
  return (path: string, body?: unknown) => {
    if (path === "/api/keys") return { bundle: useVault.getState().bundle, version: 1 };
    if (path.startsWith("/api/sync")) return { events: [], cursor: 0, more: false };
    if (path === "/api/workspaces") state.created = v.parse(workspaceSchema, body);
    if (path.endsWith("/invitations")) {
      state.invitation = v.parse(
        checkedObject({ id: idSchema, token: v.string(), encryptedKey: envelopeSchema }),
        body,
      );
    }
    if (path === "/api/workspaces/invitations/preview") {
      return {
        ...state.created,
        keyVersion: 1,
        encryptedKey: requireValue(state.invitation).encryptedKey,
      };
    }
    return {};
  };
}
