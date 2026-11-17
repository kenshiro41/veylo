import { syncPullResponse } from "./fixtures/encrypted";
import { jsonBody, requestPath } from "./fixtures/http";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  add,
  attachmentUrl,
  backup,
  checkApproval,
  conflicts,
  connect,
  connectKeys,
  createWorkspace,
  renameWorkspace,
  switchWorkspace,
  inviteToWorkspace,
  joinWorkspace,
  createVault,
  db,
  disconnect,
  history,
  initialize,
  lockVault,
  movePage,
  openVault,
  remove,
  report,
  resolve,
  restore,
  rotate,
  save,
  updatePage,
  watchPage,
  retryLocalSaves,
  syncNow,
  syncInBackground,
  updatePassword,
  uploadAttachment,
  useVault,
  verifyMaster,
} from "../apps/web/src/application/vault.client";
import { createItem, orderedPages } from "../packages/core/src/index";
import {
  createBackup,
  decryptItem,
  encryptAttachment,
  encryptItem,
  encryptWorkspaceName,
  itemKey,
  setup,
  unlock,
  unlockWorkspaces,
  verifyBackup,
  newWorkspace,
  workspaceKeyBytes,
  encryptWorkspaceInvitation,
  openWorkspaceInvitation,
  encode,
  rotateVault,
  rotateWorkspace,
  decryptAttachment,
  open,
  seal,
} from "../packages/crypto/src/index";
import { ApiError } from "../packages/api-client/src/index";
import { synchronize } from "../packages/sync/src/index";
import {
  eventSchema,
  mutationSchema,
  workspaceSchema,
  pullSchema,
  type EncryptedItem,
  type Envelope,
  type Mutation,
  type SyncEvent,
  type Workspace,
} from "../packages/shared/src/index";
import { syncEvent } from "./fixtures/encrypted";
import { editPage, loadPage, snapshotPage } from "../apps/web/src/application/page-crdt.client";

const password = "vault behavior test master password";
let initial: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => {
  initial = await setup(password);
});
beforeEach(async () => {
  await db.open();
  useVault.setState({ ...useVault.getInitialState(), phase: "setup" }, true);
  await db.meta.put({ key: "bundle", value: initial.bundle });
  await openVault(initial.recoveryKey, true);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  try {
    await lockVault();
  } finally {
    await db.delete();
    useVault.setState(useVault.getInitialState(), true);
  }
});

function mockApi(
  handler: (path: string, body: Record<string, unknown> | undefined, method: string) => unknown,
) {
  const events: SyncEvent[] = [];
  const responseData = async (input: string, init?: RequestInit) => {
    const path = input;
    const method = init?.method ?? "GET";
    const data =
      input === "/api/workspaces" && method === "GET"
        ? ((await db.meta.get("workspaces"))?.value ?? [])
        : await handler(path, init?.body ? jsonBody(init) : undefined, method);
    return data;
  };
  const pullResponse = (path: string, data: unknown) => {
    if (path.startsWith("/api/sync?") && events.length && !pullSchema.parse(data).events.length) {
      const query = new URL(path, location.origin).searchParams;
      const cursor = Number(query.get("cursor"));
      const vaultId = query.get("workspace") ?? initial.bundle.vaults[0].id;
      const page = events.filter((e) => e.cursor > cursor && e.item.vaultId === vaultId);
      return Response.json({ events: page, cursor: page.at(-1)?.cursor ?? cursor, more: false });
    }
  };
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const path = requestPath(input);
    const data = await responseData(path, init);
    const pulled = pullResponse(path, data);
    if (pulled) return pulled;
    if (path === "/api/sync" && init?.method === "POST") {
      const event = { ...eventSchema.parse(data), cursor: events.length + 1 };
      events.push(event);
      return Response.json(event);
    }
    return Response.json(data);
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

it("renames the personal workspace, isolates offline workspace edits, and backs up their keys", async () => {
  await renameWorkspace("  自分のノート  ");
  const personal = useVault.getState().workspaceId!;
  const item = { ...createItem(), title: "personal only" };
  await save(item);
  const shared = await newWorkspace(initial.bundle, initial.keys, "チーム");
  const cached = (await db.meta.get("workspaces"))!.value as object[];
  await db.meta.put({ key: "workspaces", value: [...cached, shared] });
  await lockVault();
  expect(useVault.getState().workspaces).toEqual([]);
  await openVault(initial.recoveryKey, true);
  expect(useVault.getState().workspaces.map((w) => w.name)).toEqual(["自分のノート", "チーム"]);
  await switchWorkspace(shared.id);
  expect(useVault.getState().items).toEqual([]);
  const page = { ...createItem(), title: "shared only" };
  const saving = save(page);
  await switchWorkspace(personal);
  await saving;
  expect(useVault.getState().items).toEqual([item]);
  await switchWorkspace(shared.id);
  expect(useVault.getState().items).toEqual([page]);
  await lockVault();
  await openVault(initial.recoveryKey, true);
  expect(useVault.getState()).toMatchObject({ workspaceId: shared.id, items: [page] });
  const text = await backup(password);
  expect(text).not.toContain("personal only");
  expect(text).not.toContain("チーム");
  const verified = await verifyBackup(JSON.parse(text), password);
  expect(verified.backup.items).toHaveLength(2);
  expect(verified.keys.has(shared.id)).toBe(true);
  await lockVault();
  await db.delete();
  await db.open();
  useVault.setState(useVault.getInitialState(), true);
  await restore(text, password);
  await switchWorkspace(shared.id);
  expect(useVault.getState().items).toEqual([page]);
  await switchWorkspace(personal);
  expect(useVault.getState().items).toEqual([item]);
  await expect(renameWorkspace(" ")).rejects.toThrow("名前を入力");
});

it.each(["personal", "shared"])(
  "keeps pending %s edits visible and syncs them after switching workspaces",
  async (source) => {
    const personal = useVault.getState().workspaceId!;
    const shared = await newWorkspace(initial.bundle, initial.keys, "Team");
    const idle = await newWorkspace(initial.bundle, initial.keys, "Idle team");
    await db.meta.put({ key: "workspaces", value: [shared, idle] });
    const sourceId = source === "personal" ? personal : shared.id;
    const destinationId = source === "personal" ? shared.id : personal;
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    await switchWorkspace(sourceId);
    const item = { ...createItem(), title: "Offline edit" };
    await save(item);
    const attachment = await uploadAttachment(new File(["bytes"], "file.txt"), item);
    await switchWorkspace(destinationId);
    expect(useVault.getState()).toMatchObject({
      pending: 1,
      items: [],
      workspaceId: destinationId,
    });
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    const fetch = mockApi((path, body) => {
      if (path === "/api/keys") return { bundle: initial.bundle, version: 1 };
      if (path.startsWith("/api/files/")) return { id: attachment.slice(11) };
      if (body) return { item: body.item, mutationId: body.id, version: 1, cursor: 1 };
      return { events: [], cursor: 0, more: false };
    });
    useVault.setState({ cloud: true, approved: true });

    await syncNow();

    expect(await db.queue.count()).toBe(0);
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
    expect((await db.attachments.toArray())[0].uploaded).toBe(1);
    expect((await db.meta.get(`cursor:${shared.id}`))?.value).toBe(source === "shared" ? 1 : 0);
    expect((await db.meta.get("cursor"))?.value).toBe(source === "personal" ? 1 : 0);
  },
);

it("retains pending shared edits after a background upload fails and retries without reopening it", async () => {
  const personal = useVault.getState().workspaceId!;
  const shared = await newWorkspace(initial.bundle, initial.keys, "Team");
  await db.meta.put({ key: "workspaces", value: [shared] });
  await switchWorkspace(shared.id);
  const item = createItem();
  await save(item);
  await switchWorkspace(personal);
  let fail = true;
  mockApi((path, body) => {
    if (path === "/api/keys") return { bundle: initial.bundle, version: 1 };
    if (body) {
      if (fail) throw new TypeError("offline");
      return { item: body.item, mutationId: body.id, version: 1, cursor: 1 };
    }
    return { events: [], cursor: 0, more: false };
  });
  useVault.setState({ cloud: true, approved: true });

  await expect(syncNow()).rejects.toThrow("offline");

  expect(await db.queue.count()).toBe(1);
  expect(useVault.getState()).toMatchObject({ pending: 1, syncStatus: "同期を再試行します" });
  fail = false;
  await syncNow();
  expect(await db.queue.count()).toBe(0);
  expect(useVault.getState()).toMatchObject({ pending: 0, workspaceId: personal, items: [] });
});

it.each(["removed", "conflicted"])(
  "keeps pending edits visible when their inactive workspace is %s",
  async (condition) => {
    const personal = useVault.getState().workspaceId!;
    const shared = await newWorkspace(initial.bundle, initial.keys, "Team");
    await db.meta.put({ key: "workspaces", value: [shared] });
    await switchWorkspace(shared.id);
    const item = createItem();
    await save(item);
    const queued = (await db.queue.toArray())[0];
    await switchWorkspace(personal);
    const fetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
      if (path === "/api/workspaces") return Response.json(condition === "removed" ? [] : [shared]);
      if (init?.method === "POST")
        return Response.json({ item: queued.item, version: 1 }, { status: 409 });
      return Response.json({ events: [], cursor: 0, more: false });
    });
    vi.stubGlobal("fetch", fetch);
    useVault.setState({ cloud: true, approved: true });

    await syncNow();

    expect(await db.queue.toArray()).toEqual([queued]);
    expect(useVault.getState()).toMatchObject({ pending: 1, workspaceId: personal, items: [] });
    expect(await db.conflicts.count()).toBe(condition === "conflicted" ? 1 : 0);
    expect(fetch.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(
      condition === "conflicted" ? 1 : 0,
    );
    if (condition === "removed") {
      expect((await db.meta.get("workspaces"))?.value).toContainEqual({ ...shared, revoked: true });
      await lockVault();
      await openVault(initial.recoveryKey, true);
      expect(useVault.getState()).toMatchObject({ workspaceId: personal, items: [] });
      expect(await db.queue.toArray()).toEqual([queued]);
    }
  },
);

it("rejects a workspace key generation rollback without replacing cached keys", async () => {
  const shared = await newWorkspace(initial.bundle, initial.keys, "Team");
  const opened = new Map(initial.keys);
  await unlockWorkspaces(opened, initial.bundle, [shared]);
  const next = await rotateWorkspace(initial.bundle, opened, shared);
  await db.meta.put({ key: "workspaces", value: [next] });
  await switchWorkspace(shared.id);
  const fetch = vi.fn(async (path: string) =>
    Response.json(path === "/api/keys" ? { bundle: initial.bundle, version: 1 } : [shared]),
  );
  vi.stubGlobal("fetch", fetch);
  useVault.setState({ cloud: true, approved: true });
  await expect(syncNow()).rejects.toThrow("鍵バージョンの巻き戻し");
  expect(useVault.getState().workspaces.find((w) => w.id === shared.id)?.keyVersion).toBe(2);
  expect((await db.meta.get("workspaces"))?.value).toContainEqual(next);
});

it("requires a connected approved account to create or join a workspace", async () => {
  await expect(createWorkspace("Team")).rejects.toThrow("パスキー");
  await expect(joinWorkspace("invalid")).rejects.toThrow("パスキー");
  await expect(inviteToWorkspace()).rejects.toThrow("パスキー");
  useVault.setState({ cloud: true, approved: true });
  await expect(joinWorkspace("invalid")).rejects.toThrow("招待コード");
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
  const storedId = await db.meta.get("workspaceId");
  const page = createItem();
  await save(page);
  await expect(switchWorkspace(crypto.randomUUID())).rejects.toThrow("見つかりません");
  expect(useVault.getState()).toMatchObject({ workspaceId: personalId, items: [page] });
  expect(await db.meta.get("workspaceId")).toEqual(storedId);
  await renameWorkspace("Still usable");
  expect(useVault.getState().workspaces[0].name).toBe("Still usable");
});

it.each(["id", "owner"])("rejects a cached personal workspace with a forged %s", async (field) => {
  const personalId = useVault.getState().workspaceId!;
  await lockVault();
  await db.meta.put({
    key: "workspaces",
    value: [
      {
        id: field === "id" ? crypto.randomUUID() : personalId,
        ownerId: field === "owner" ? crypto.randomUUID() : initial.bundle.id,
        metadata: null,
      },
    ],
  });
  await expect(openVault(initial.recoveryKey, true)).rejects.toThrow("識別情報が不正");
  expect(useVault.getState()).toMatchObject({ phase: "locked", items: [], workspaces: [] });
});

it("creates, renames and invites to a shared workspace, then joins with another account", async () => {
  let created: Workspace | undefined;
  let invitation: { id: string; token: string; encryptedKey: Envelope } | undefined;
  const fetch = mockApi((path, body) => {
    if (path === "/api/keys") return { bundle: useVault.getState().bundle, version: 1 };
    if (path.startsWith("/api/sync")) return { events: [], cursor: 0, more: false };
    if (path === "/api/workspaces") created = workspaceSchema.parse(body);
    if (path.endsWith("/invitations")) invitation = body as typeof invitation;
    if (path === "/api/workspaces/invitations/preview")
      return { ...created, encryptedKey: invitation!.encryptedKey };
    return {};
  });
  useVault.setState({ cloud: true, approved: true });
  const personalId = useVault.getState().workspaceId;
  await createWorkspace("Team");
  await syncNow();
  const sharedId = useVault.getState().workspaceId!;
  expect(sharedId).not.toBe(personalId);
  expect(useVault.getState().workspaces.find((w) => w.id === sharedId)?.name).toBe("Team");
  await renameWorkspace("Renamed team");
  await syncNow();
  expect(useVault.getState().workspaces.find((w) => w.id === sharedId)?.name).toBe("Renamed team");
  created = useVault.getState().workspaces.find((w) => w.id === sharedId);
  const code = await inviteToWorkspace();
  const [id, token, secret] = code.split(".");
  expect(invitation).toMatchObject({ id, token });
  expect(JSON.stringify(fetch.mock.calls)).not.toContain(secret);
  const raw = await openWorkspaceInvitation(invitation!.encryptedKey, sharedId, id, secret);
  expect(raw).toEqual(await workspaceKeyBytes(initial.keys, initial.bundle, created!));
  raw.fill(0);
  await lockVault();
  await db.delete();
  await db.open();
  const member = await setup("invited member master password");
  await db.meta.put({ key: "bundle", value: member.bundle });
  useVault.setState(useVault.getInitialState(), true);
  await openVault(member.recoveryKey, true);
  useVault.setState({ cloud: true, approved: true });
  await joinWorkspace(code);
  await syncNow();
  expect(useVault.getState()).toMatchObject({ workspaceId: sharedId });
  const joined = useVault.getState().workspaces.find((w) => w.id === sharedId)!;
  expect(joined).toMatchObject({ name: "Renamed team", ownerId: initial.bundle.id });
  expect(joined.access?.vaultId).toBe(member.bundle.vaults[0].id);
  await expect(renameWorkspace("Unauthorized rename")).rejects.toThrow("所有者");
  await expect(inviteToWorkspace()).rejects.toThrow("所有者");
  await expect(joinWorkspace(code)).rejects.toThrow("既に参加");
});

it.each([
  `invalid.${"A".repeat(43)}.${"A".repeat(43)}`,
  `${crypto.randomUUID()}.invalid.${"A".repeat(43)}`,
  `${crypto.randomUUID()}.${"A".repeat(43)}.invalid`,
])("rejects a malformed invitation before sending it: %s", async (code) => {
  const fetch = mockApi(() => ({}));
  useVault.setState({ cloud: true, approved: true });
  await expect(joinWorkspace(code)).rejects.toThrow("招待コードが不正");
  expect(fetch).not.toHaveBeenCalled();
});

it.each([false, true])(
  "returns to personal notes when the last shared workspace has an unreadable note (recovery=%s)",
  async (recovery) => {
    const personal = useVault.getState().workspaceId!;
    const item = { ...createItem(), title: "Personal notes" };
    await save(item);
    const broken = await newWorkspace(initial.bundle, initial.keys, "Broken team");
    const healthy = await newWorkspace(initial.bundle, initial.keys, "Healthy team");
    await db.meta.put({ key: "workspaces", value: [broken, healthy] });
    await switchWorkspace(broken.id);
    await save({ ...createItem(), id: "00000000-0000-4000-8000-000000000001" });
    const unreadable = { ...createItem(), id: "ffffffff-ffff-4fff-8fff-ffffffffffff" };
    const badItem = await encryptItem(
      initial.keys.get(personal)!,
      broken.id,
      1,
      unreadable.id,
      unreadable,
    );
    await db.apply({ item: badItem, mutationId: badItem.revisionId, version: 1, cursor: 1 });
    await lockVault();

    await openVault(recovery ? initial.recoveryKey : password, recovery);

    expect(useVault.getState()).toMatchObject({
      phase: "open",
      workspaceId: personal,
      items: [item],
      selected: item.id,
    });
    expect(useVault.getState().error).toContain("個人ワークスペースに戻りました");
    expect(useVault.getState().workspaces.find((w) => w.id === broken.id)?.name).toBe(
      "Broken team",
    );
    expect((await db.meta.get("workspaceId"))?.value).toBe(personal);
    expect((await db.items.get(badItem.id))?.item).toEqual(badItem);
    expect((await db.revisions.get(badItem.revisionId))?.item).toEqual(badItem);
    expect(await db.queue.where("item.id").equals(badItem.id).count()).toBe(0);
    await updatePage(item.id, { title: "Still editable" });
    expect((await db.items.get(item.id))?.item.vaultId).toBe(personal);
    await lockVault();
    await openVault(initial.recoveryKey, true);
    expect(useVault.getState()).toMatchObject({
      workspaceId: personal,
      items: [{ ...item, title: "Still editable" }],
      error: "",
    });
    await switchWorkspace(healthy.id);
    const sharedItem = { ...createItem(), title: "Healthy shared notes" };
    await save(sharedItem);
    expect(useVault.getState().items).toEqual([sharedItem]);
    await switchWorkspace(personal);
    expect(useVault.getState().items).toEqual([{ ...item, title: "Still editable" }]);
  },
);

it("stays locked and clears shared notes when the personal fallback also cannot be read", async () => {
  const personal = useVault.getState().workspaceId!;
  const item = createItem();
  await save(item);
  const row = (await db.items.get(item.id))!;
  await db.items.put({
    ...row,
    item: { ...row.item, content: { ...row.item.content, data: "AAAA" } },
  });
  const shared = await newWorkspace(initial.bundle, initial.keys, "Team");
  await db.meta.put({ key: "workspaces", value: [shared] });
  await switchWorkspace(shared.id);
  const sharedItem = createItem();
  await save(sharedItem);
  const unreadable = createItem();
  const badItem = await encryptItem(
    initial.keys.get(personal)!,
    shared.id,
    1,
    unreadable.id,
    unreadable,
  );
  await db.apply({ item: badItem, mutationId: badItem.revisionId, version: 1, cursor: 1 });
  await lockVault();

  await expect(openVault(initial.recoveryKey, true)).rejects.toThrow();

  expect(useVault.getState()).toMatchObject({
    phase: "locked",
    items: [],
    selected: null,
    workspaces: [],
    workspaceId: null,
  });
  await db.items.delete(item.id);
  await db.items.delete(badItem.id);
  await openVault(initial.recoveryKey, true);
  await switchWorkspace(shared.id);
  expect(useVault.getState().items).toEqual([sharedItem]);
});

it("opens personal and healthy shared notes when a cached shared name cannot be decrypted", async () => {
  const personal = useVault.getState().workspaceId!;
  const item = { ...createItem(), title: "Personal notes" };
  await save(item);
  const broken = await newWorkspace(initial.bundle, initial.keys, "Broken team");
  const healthy = await newWorkspace(initial.bundle, initial.keys, "Healthy team");
  broken.metadata = await encryptWorkspaceName(initial.keys.get(personal)!, broken.id, "Wrong key");
  await db.meta.put({ key: "workspaces", value: [broken, healthy] });
  await lockVault();

  await openVault(initial.recoveryKey, true);

  expect(useVault.getState()).toMatchObject({
    phase: "open",
    workspaceId: personal,
    items: [item],
  });
  expect(useVault.getState().error).toContain("ワークスペース名を復号できません");
  expect(useVault.getState().workspaces.find((w) => w.id === broken.id)?.name).toBe(
    "名前を復号できないワークスペース",
  );
  expect(useVault.getState().workspaces.find((w) => w.id === healthy.id)?.name).toBe(
    "Healthy team",
  );
  await switchWorkspace(healthy.id);
  const sharedItem = { ...createItem(), title: "Healthy shared notes" };
  await save(sharedItem);
  await lockVault();
  await openVault(initial.recoveryKey, true);
  expect(useVault.getState().items).toEqual([sharedItem]);
  await switchWorkspace(personal);
  expect(useVault.getState().items).toEqual([item]);
});

it("keeps authenticated cached names through bad cloud metadata and accepts repaired names", async () => {
  const personal = useVault.getState().workspaceId!;
  const workspace = await newWorkspace(initial.bundle, initial.keys, "Last good name");
  const healthy = await newWorkspace(initial.bundle, initial.keys, "Healthy team");
  await unlockWorkspaces(initial.keys, initial.bundle, [workspace]);
  await db.meta.put({ key: "workspaces", value: [workspace, healthy] });
  const badMetadata = await encryptWorkspaceName(
    initial.keys.get(personal)!,
    workspace.id,
    "Wrong key",
  );
  const healthyMetadata = await encryptWorkspaceName(
    initial.keys.get(personal)!,
    personal,
    "Personal name",
  );
  let remote = [
    { ...workspace, metadata: badMetadata },
    healthy,
    {
      id: personal,
      ownerId: initial.bundle.id,
      metadata: healthyMetadata,
    },
  ];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string) =>
      Response.json(
        path === "/api/keys"
          ? { bundle: initial.bundle, version: 1 }
          : path === "/api/workspaces"
            ? remote
            : { events: [], cursor: 0, more: false },
      ),
    ),
  );
  useVault.setState({ cloud: true, approved: true });

  await syncNow();

  expect(useVault.getState().workspaces.find((w) => w.id === workspace.id)).toMatchObject({
    name: "Last good name",
    metadata: workspace.metadata,
  });
  expect(useVault.getState().workspaces.find((w) => w.id === personal)?.name).toBe("Personal name");
  expect(useVault.getState()).toMatchObject({ phase: "open", syncStatus: "同期済み" });
  const cached = (await db.meta.get("workspaces"))!.value;
  expect(cached).toEqual([workspace, healthy, remote[2]]);
  expect(JSON.stringify(cached)).not.toContain("Last good name");
  await lockVault();
  await openVault(initial.recoveryKey, true);
  expect(useVault.getState().workspaces.find((w) => w.id === workspace.id)?.name).toBe(
    "Last good name",
  );

  remote = [
    {
      ...workspace,
      metadata: await encryptWorkspaceName(
        initial.keys.get(workspace.id)!,
        workspace.id,
        "Repaired name",
      ),
    },
    healthy,
    remote[2],
  ];
  await syncNow();
  expect(useVault.getState().workspaces.find((w) => w.id === workspace.id)?.name).toBe(
    "Repaired name",
  );
  expect((await db.meta.get("workspaces"))!.value).toEqual(remote);
});

it("does not replace cached workspace names with unverified cloud metadata while locked", async () => {
  const workspace = await newWorkspace(initial.bundle, initial.keys, "Last good name");
  await db.meta.put({ key: "workspaces", value: [workspace] });
  await lockVault();
  const badMetadata = await encryptWorkspaceName(
    initial.keys.get(initial.bundle.vaults[0].id)!,
    workspace.id,
    "Wrong key",
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string) =>
      Response.json(
        path === "/api/keys"
          ? { bundle: initial.bundle, version: 1 }
          : path === "/api/workspaces"
            ? [{ ...workspace, metadata: badMetadata }]
            : { events: [], cursor: 0, more: false },
      ),
    ),
  );
  useVault.setState({ cloud: true, approved: true });

  await syncNow();

  expect((await db.meta.get("workspaces"))!.value).toEqual([workspace]);
  await openVault(initial.recoveryKey, true);
  expect(useVault.getState().workspaces.find((w) => w.id === workspace.id)?.name).toBe(
    "Last good name",
  );
});

it("does not consume an invitation when its workspace metadata cannot be authenticated", async () => {
  const workspace = await newWorkspace(initial.bundle, initial.keys, "Invited team");
  const raw = await workspaceKeyBytes(initial.keys, initial.bundle, workspace);
  const id = crypto.randomUUID();
  const token = encode(crypto.getRandomValues(new Uint8Array(32)));
  const secret = encode(crypto.getRandomValues(new Uint8Array(32)));
  const encryptedKey = await encryptWorkspaceInvitation(raw, workspace.id, id, secret);
  raw.fill(0);
  const fetch = mockApi(() => ({
    ...workspace,
    metadata: initial.bundle.vaults[0].master,
    encryptedKey,
  }));
  useVault.setState({ cloud: true, approved: true });
  await expect(joinWorkspace(`${id}.${token}.${secret}`)).rejects.toThrow();
  expect(fetch.mock.calls.map(([path]) => path)).toEqual(["/api/workspaces/invitations/preview"]);
  expect(useVault.getState().workspaces).toHaveLength(1);
});

it("creates ordered siblings and children, selects new pages, and preserves edits across locking", async () => {
  await add();
  const root = useVault.getState().items[0];
  await add(root.id);
  await add();
  const state = useVault.getState();
  expect(state.items.map((item) => item.order)).toEqual([0, 0, 1]);
  expect(state.selected).toBe(state.items[2].id);
  const edited = {
    ...root,
    title: "private title",
    tags: ["tag"],
    blocks: [{ type: "paragraph", content: "secret body" }],
  };
  const pending = save(edited);
  edited.title = "caller mutation";
  await pending;
  expect(useVault.getState().items.find((item) => item.id === root.id)?.title).toBe(
    "private title",
  );
  expect(useVault.getState().pending).toBe(3);
  expect(JSON.stringify(await db.items.toArray())).not.toContain("secret body");
  await lockVault();
  expect(useVault.getState()).toMatchObject({ phase: "locked", items: [], selected: null });
  await openVault(initial.recoveryKey, true);
  expect(useVault.getState().items.find((item) => item.id === root.id)?.title).toBe(
    "private title",
  );
});

it("refuses writes and moves while locked without changing persisted content", async () => {
  const item = createItem();
  await save(item);
  await lockVault();
  await expect(save({ ...item, title: "locked write" })).rejects.toThrow("ロック");
  await expect(movePage(item.id, item.id, "before")).rejects.toThrow("ロック");
  expect(await db.revisions.count()).toBe(1);
});

it.each(["unlock", "restore", "create", "rotate"] as const)(
  "does not reopen when locking interrupts %s",
  async (operation) => {
    const item = createItem();
    await save(item);
    const text = operation === "restore" ? await backup(password) : "";
    if (operation !== "rotate") await lockVault();
    if (operation === "create") {
      await db.delete();
      await db.open();
      useVault.setState({ ...useVault.getInitialState(), phase: "setup" }, true);
    }
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const importKey = crypto.subtle.importKey.bind(crypto.subtle);
    const importing = vi
      .spyOn(crypto.subtle, "importKey")
      .mockImplementationOnce(async (...args) => {
        const key = await importKey(...args);
        await blocked;
        return key;
      });
    const pending =
      operation === "unlock"
        ? openVault(initial.recoveryKey, true)
        : operation === "restore"
          ? restore(text, initial.recoveryKey, true)
          : operation === "create"
            ? createVault(password)
            : rotate(initial.bundle.vaults[0].id, password, initial.recoveryKey);
    const outcome = pending.then(
      () => undefined,
      (error: unknown) => error,
    );
    try {
      await expect.poll(() => importing.mock.calls.length).toBe(1);
      await lockVault();
    } finally {
      release();
      await outcome;
      importing.mockRestore();
    }
    expect(await outcome).toBeInstanceOf(Error);
    expect(useVault.getState()).toMatchObject({
      phase: operation === "create" ? "setup" : "locked",
      items: [],
      workspaces: [],
    });
    await expect(save(item)).rejects.toThrow("ロック");
    await navigator.locks.request("veylo-editor", { ifAvailable: true }, (lock) => {
      expect(lock).not.toBeNull();
    });
    if (operation !== "create") {
      await openVault(initial.recoveryKey, true);
      expect(useVault.getState().items).toEqual([item]);
    }
  },
);

it.each(["history", "conflicts"] as const)(
  "does not return decrypted %s after locking during decryption",
  async (operation) => {
    const item = createItem();
    await save(item);
    const encrypted = (await db.items.get(item.id))!.item;
    await db.conflicts.put({ id: item.id, local: encrypted, remote: encrypted, version: 1 });
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
    let stopped = false;
    let decryptions = 0;
    const decrypting = vi.spyOn(crypto.subtle, "decrypt").mockImplementation(async (...args) => {
      const bytes = await decrypt(...args);
      if (++decryptions === (operation === "history" ? 2 : 4)) {
        stopped = true;
        await blocked;
      }
      return bytes;
    });
    const result = (operation === "history" ? history(item.id) : conflicts()).then(
      () => undefined,
      (error: unknown) => error,
    );
    try {
      await expect.poll(() => stopped).toBe(true);
      await lockVault();
    } finally {
      release();
      await result;
      decrypting.mockRestore();
    }
    expect(await result).toBeInstanceOf(Error);
    await openVault(initial.recoveryKey, true);
    expect((await history(item.id))[0].item).toEqual(item);
  },
);

it("keeps a new unlock open when an interrupted unlock finishes later", async () => {
  const item = createItem();
  await save(item);
  await lockVault();
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const read = db.items.toArray.bind(db.items);
  const reading = vi.spyOn(db.items, "toArray").mockImplementationOnce(() =>
    read().then(async (rows) => {
      await blocked;
      return rows;
    }),
  );
  const result = openVault(initial.recoveryKey, true).then(
    () => undefined,
    (error: unknown) => error,
  );
  try {
    await expect.poll(() => reading.mock.calls.length).toBe(1);
    await lockVault();
    await openVault(initial.recoveryKey, true);
  } finally {
    release();
    await result;
    reading.mockRestore();
  }
  expect(await result).toBeInstanceOf(Error);
  expect(useVault.getState()).toMatchObject({ phase: "open", items: [item] });
  expect((await history(item.id))[0].item).toEqual(item);
});

it("revokes decrypted attachment URLs when locking", async () => {
  const item = createItem();
  const attachment = await uploadAttachment(new File(["private bytes"], "file"), item);
  const url = await attachmentUrl(attachment);
  expect(await (await fetch(url)).text()).toBe("private bytes");
  await lockVault();
  await expect(fetch(url)).rejects.toBeInstanceOf(TypeError);
  await expect(attachmentUrl(attachment)).rejects.toThrow();
  await openVault(initial.recoveryKey, true);
  const reopened = await attachmentUrl(attachment);
  expect(await (await fetch(reopened)).text()).toBe("private bytes");
});

it("locks other tabs without rebroadcasting their lock notifications", async () => {
  const peer = new BroadcastChannel("veylo-vault");
  const message = vi.fn<(event: MessageEvent<unknown>) => void>();
  peer.onmessage = message;
  try {
    peer.postMessage("lock");
    await expect.poll(() => useVault.getState().phase).toBe("locked");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(message).not.toHaveBeenCalled();
    await openVault(initial.recoveryKey, true);
    await lockVault();
    await expect.poll(() => message.mock.calls.length).toBe(1);
    expect(message.mock.calls[0][0].data).toBe("lock");
  } finally {
    peer.close();
  }
});

it("combines rapid partial edits and editor flushes without reverting other fields", async () => {
  const item = createItem();
  await save(item);
  const title = updatePage(item.id, { title: "Latest title" });
  const favorite = updatePage(item.id, (current) => ({ favorite: !current.favorite }));
  const body = updatePage(item.id, { blocks: [{ type: "paragraph", content: "Latest body" }] });
  await Promise.all([title, favorite, body]);
  await lockVault();
  await openVault(initial.recoveryKey, true);
  expect(useVault.getState().items[0]).toMatchObject({
    title: "Latest title",
    favorite: true,
    blocks: [{ content: "Latest body" }],
  });
  await expect(updatePage(crypto.randomUUID(), { title: "Missing" })).rejects.toThrow(
    "見つかりません",
  );
  await lockVault();
  await expect(updatePage(item.id, { title: "Locked" })).rejects.toThrow("ロック");
});

it("does not retain shared keys when locking during a background key import", async () => {
  const shared = await newWorkspace(initial.bundle, initial.keys, "Team");
  await db.meta.put({ key: "workspaces", value: [shared] });
  await switchWorkspace(shared.id);
  const item = createItem();
  await save(item);
  mockApi((path, body) => {
    if (path === "/api/keys") return { bundle: initial.bundle, version: 1 };
    if (body) return { item: body.item, mutationId: body.id, version: 1, cursor: 1 };
    return { events: [], cursor: 0, more: false };
  });
  useVault.setState({ cloud: true, approved: true });
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const importKey = crypto.subtle.importKey.bind(crypto.subtle);
  const importing = vi.spyOn(crypto.subtle, "importKey").mockImplementationOnce(async (...args) => {
    const key = await importKey(...args);
    await blocked;
    return key;
  });
  const syncing = expect(syncNow()).rejects.toThrow("鍵の更新");
  try {
    await expect.poll(() => importing.mock.calls.length).toBe(1);
    await lockVault();
  } finally {
    release();
    await syncing;
    importing.mockRestore();
  }
  expect(useVault.getState()).toMatchObject({ phase: "locked", items: [], workspaces: [] });
  await expect(history(item.id)).rejects.toThrow("鍵の更新");
  await openVault(initial.recoveryKey, true);
  expect((await history(item.id))[0].item).toEqual(item);
});

it("joins overlapping syncs and waits for changes requested during the first pass", async () => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  let pulls = 0;
  const fetch = mockApi(async (path) => {
    if (path === "/api/keys") return { bundle: initial.bundle, version: 1 };
    pulls++;
    await blocked;
    return { events: [], cursor: 0, more: false };
  });
  useVault.setState({ cloud: true, approved: true });
  const first = syncNow();
  await expect.poll(() => pulls).toBe(1);
  let finished = false;
  const second = syncNow().then(() => {
    finished = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(finished).toBe(false);
  release();
  await Promise.all([first, second]);
  expect(pulls).toBe(2);
  expect(fetch.mock.calls.filter(([path]) => path === "/api/keys")).toHaveLength(2);
  expect(useVault.getState().syncStatus).toBe("同期済み");
});

it("propagates a shared sync failure to every caller and allows the next retry", async () => {
  let reject!: (error: Error) => void;
  const response = new Promise<Response>((_resolve, fail) => {
    reject = fail;
  });
  const fetch = vi.fn().mockReturnValue(response);
  vi.stubGlobal("fetch", fetch);
  useVault.setState({ cloud: true, approved: true });
  const first = syncNow();
  await expect.poll(() => fetch.mock.calls.length).toBe(1);
  const second = syncNow();
  const results = Promise.allSettled([first, second]);
  reject(new TypeError("offline"));
  expect((await results).map((result) => result.status)).toEqual(["rejected", "rejected"]);
  expect(useVault.getState().syncStatus).toBe("同期を再試行します");
  mockApi((path) =>
    path === "/api/keys"
      ? { bundle: initial.bundle, version: 1 }
      : { events: [], cursor: 0, more: false },
  );
  await syncNow();
  expect(useVault.getState().syncStatus).toBe("同期済み");
});

it("waits for synchronization requested while the previous result is being published", async () => {
  let pulls = 0;
  mockApi((path) => {
    if (path === "/api/keys") return { bundle: initial.bundle, version: 1 };
    pulls++;
    return { events: [], cursor: 0, more: false };
  });
  useVault.setState({ cloud: true, approved: true });
  let requested = false;
  const unsubscribe = useVault.subscribe((state) => {
    if (!requested && state.syncStatus === "同期済み") {
      requested = true;
      void syncNow();
    }
  });
  try {
    await syncNow();
    expect(pulls).toBe(2);
  } finally {
    unsubscribe();
  }
});

it("keeps pages created while a synchronization refresh reads older stored rows", async () => {
  const original = createItem();
  await save(original);
  mockApi((path, body) => {
    if (path === "/api/keys") return { bundle: initial.bundle, version: 1 };
    if (body) return { item: body.item, mutationId: body.id, version: 1, cursor: 1 };
    return { events: [], cursor: 0, more: false };
  });
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const readRows = db.items.toArray.bind(db.items);
  const read = vi.spyOn(db.items, "toArray").mockImplementationOnce(() =>
    readRows().then(async (rows) => {
      await blocked;
      return rows;
    }),
  );
  useVault.setState({ cloud: true, approved: true });
  const syncing = syncNow();
  await expect.poll(() => read.mock.calls.length).toBe(1);
  const added = { ...createItem(), title: "Created during refresh" };
  await save(added);
  await updatePage(original.id, { title: "Edited during refresh" });
  release();
  await syncing;
  expect(useVault.getState().items).toEqual([
    { ...original, title: "Edited during refresh" },
    added,
  ]);
  expect(useVault.getState().pending).toBe(2);
});

it("coalesces concurrent initialization without relocking an open vault", async () => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const fetch = mockApi(async () => {
    await blocked;
    return { approved: false, userId: initial.bundle.id };
  });
  const first = initialize();
  const second = initialize();
  await expect.poll(() => fetch.mock.calls.length).toBeGreaterThan(0);
  release();
  await Promise.all([first, second]);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(useVault.getState().phase).toBe("open");
});

it("still locks and clears decrypted state after a local write failure", async () => {
  const failure = () => {
    throw new Error("storage unavailable");
  };
  db.queue.hook("creating", failure);
  try {
    await expect(save(createItem())).rejects.toThrow("storage unavailable");
  } finally {
    db.queue.hook("creating").unsubscribe(failure);
  }
  await expect(lockVault()).resolves.toBeUndefined();
  expect(useVault.getState()).toMatchObject({ phase: "locked", items: [], selected: null });
  await openVault(initial.recoveryKey, true);
  await save(createItem());
  expect(await db.items.count()).toBe(1);
});

it("keeps a newer queued edit marked unsaved after an older write commits", async () => {
  const item = createItem();
  await save(item);
  let releaseFirst!: () => void;
  let releaseSecond!: () => void;
  const firstGate = new Promise<void>((done) => {
    releaseFirst = done;
  });
  const secondGate = new Promise<void>((done) => {
    releaseSecond = done;
  });
  const persist = db.save.bind(db);
  const saving = vi
    .spyOn(db, "save")
    .mockImplementationOnce(async (value) => {
      await firstGate;
      await persist(value);
    })
    .mockImplementationOnce(async (value) => {
      await secondGate;
      await persist(value);
    });
  const first = updatePage(item.id, { title: "first edit" });
  const second = updatePage(item.id, { title: "second edit" });
  try {
    await expect.poll(() => saving.mock.calls.length).toBe(1);
    expect(useVault.getState()).toMatchObject({ unsaved: 1, saveFailed: false });
    releaseFirst();
    await first;
    expect(useVault.getState()).toMatchObject({ unsaved: 1 });
  } finally {
    releaseFirst();
    releaseSecond();
    await Promise.all([first, second]);
  }
  expect(useVault.getState()).toMatchObject({ unsaved: 0, saveFailed: false });
});

it("retains a save failure warning through locking and prevents switching away from unsaved edits", async () => {
  const item = createItem();
  await save(item);
  vi.spyOn(db, "save").mockRejectedValueOnce(new Error("disk full"));
  await expect(updatePage(item.id, { title: "not persisted" })).rejects.toThrow("disk full");
  expect(useVault.getState()).toMatchObject({ unsaved: 1, saveFailed: true });
  await expect(switchWorkspace(initial.bundle.vaults[0].id)).rejects.toThrow();
  expect(useVault.getState().items[0].title).toBe("not persisted");
  await lockVault();
  expect(useVault.getState()).toMatchObject({ phase: "locked", unsaved: 0 });
  expect(useVault.getState().error).toContain("保存できていない変更");
});

it("retries failed local edits while offline without requiring another edit", async () => {
  const item = createItem();
  await save(item);
  vi.spyOn(db, "save").mockRejectedValueOnce(new Error("disk full"));
  await expect(updatePage(item.id, { title: "retry this title" })).rejects.toThrow("disk full");
  await retryLocalSaves();
  expect(useVault.getState()).toMatchObject({ unsaved: 0, saveFailed: false });
  await lockVault();
  await openVault(initial.recoveryKey, true);
  expect(useVault.getState().items[0].title).toBe("retry this title");
});

it("waits for writes appended while a lock is already waiting for storage", async () => {
  const item = createItem();
  await save(item);
  let releaseFirst!: () => void;
  let releaseSecond!: () => void;
  const firstGate = new Promise<void>((done) => {
    releaseFirst = done;
  });
  const secondGate = new Promise<void>((done) => {
    releaseSecond = done;
  });
  const persist = db.save.bind(db);
  const saving = vi
    .spyOn(db, "save")
    .mockImplementationOnce(async (value) => {
      await firstGate;
      await persist(value);
    })
    .mockImplementationOnce(async (value) => {
      await secondGate;
      await persist(value);
    });
  const first = updatePage(item.id, { title: "first edit" });
  let locked = false;
  const locking = lockVault().then(() => {
    locked = true;
  });
  const second = updatePage(item.id, { title: "edit while locking" });
  try {
    await expect.poll(() => saving.mock.calls.length).toBe(1);
    releaseFirst();
    await expect.poll(() => saving.mock.calls.length).toBe(2);
    expect(locked).toBe(false);
  } finally {
    releaseFirst();
    releaseSecond();
    await Promise.all([first, second, locking]);
  }
  await openVault(initial.recoveryKey, true);
  expect(useVault.getState().items[0].title).toBe("edit while locking");
});

it("rejects invalid page structure before persisting or changing UI state", async () => {
  const item = createItem();
  expect(() => save({ ...item, title: "A".repeat(301) })).toThrow();
  expect(() => save({ ...item, parentId: item.id })).toThrow("循環");
  expect(await db.items.count()).toBe(0);
  expect(useVault.getState().items).toEqual([]);
});

it("reparents children before tombstoning their parent and keeps both revisions in history", async () => {
  const parent = createItem();
  const child = createItem(parent.id);
  await save(parent);
  await save(child);
  await remove(parent);
  expect(useVault.getState().items).toEqual([{ ...child, parentId: null }]);
  expect(useVault.getState().selected).toBe(child.id);
  expect((await db.items.get(parent.id))?.item.deleted).toBe(true);
  expect((await history(parent.id)).map((row) => row.item)).toEqual([parent, parent]);
  await remove({ ...child, parentId: null });
  expect(useVault.getState().selected).toBeNull();
});

it("presents a deterministic editable tree after concurrent moves create a CRDT parent cycle", async () => {
  const a = { ...createItem(), id: "00000000-0000-4000-8000-000000000001" };
  const b = { ...createItem(), id: "00000000-0000-4000-8000-000000000002" };
  await save(a);
  await save(b);
  const vault = initial.bundle.vaults[0];
  const stored = (await db.items.get(b.id))!.item;
  const remotePage = loadPage(
    await decryptItem(initial.keys.get(vault.id)!, stored),
    stored.revisionId,
  );
  let remote;
  try {
    editPage(remotePage, { ...b, parentId: a.id });
    remote = await encryptItem(
      initial.keys.get(vault.id)!,
      vault.id,
      1,
      b.id,
      snapshotPage(remotePage),
    );
  } finally {
    remotePage.doc.destroy();
  }
  await db.queue.clear();
  await db.items.update(a.id, { version: 1 });
  await db.items.update(b.id, { version: 1 });
  await updatePage(a.id, { parentId: b.id });
  mockApi((path, body) => {
    if (path === "/api/keys") return { bundle: initial.bundle, version: 1 };
    if (body) return { item: body.item, mutationId: body.id, version: 2, cursor: 1 };
    return {
      events: [{ item: remote, mutationId: remote.revisionId, version: 2, cursor: 2 }],
      cursor: 2,
      more: false,
    };
  });
  useVault.setState({ cloud: true, approved: true });
  await syncNow();
  expect(useVault.getState().items.find((item) => item.id === a.id)?.parentId).toBeNull();
  expect(useVault.getState().items.find((item) => item.id === b.id)?.parentId).toBe(a.id);
  await updatePage(b.id, { title: "still editable" });
  await lockVault();
  await openVault(initial.recoveryKey, true);
  expect(useVault.getState().items.find((item) => item.id === a.id)?.parentId).toBeNull();
  expect(useVault.getState().items.find((item) => item.id === b.id)?.title).toBe("still editable");
});

it("keeps history newest first and returns no revisions for an unknown page", async () => {
  const item = createItem();
  vi.spyOn(Date, "now").mockReturnValue(100);
  await save(item);
  vi.spyOn(Date, "now").mockReturnValue(200);
  await save({ ...item, title: "new title" });
  const entries = await history(item.id);
  expect(entries.map((entry) => [entry.date, entry.item.title])).toEqual([
    [200, "new title"],
    [100, item.title],
  ]);
  expect(new Set(entries.map((entry) => entry.id)).size).toBe(2);
  expect(await history(crypto.randomUUID())).toEqual([]);
});

it.each([100, 200])(
  "keeps offline history in save order when the clock changes to %s",
  async (time) => {
    const item = createItem();
    const clock = vi.spyOn(Date, "now").mockReturnValue(200);
    await save(item);
    clock.mockReturnValue(time);
    await save({ ...item, title: "second save" });
    await lockVault();
    db.close();
    await db.open();
    await openVault(initial.recoveryKey, true);
    clock.mockReturnValue(50);
    await save({ ...item, title: "third save" });
    expect((await history(item.id)).map((entry) => [entry.date, entry.item.title])).toEqual([
      [50, "third save"],
      [time, "second save"],
      [200, item.title],
    ]);
  },
);

it("orders remote history by acknowledged version despite a backwards clock", async () => {
  const item = createItem();
  const vault = initial.bundle.vaults[0];
  const key = initial.keys.get(vault.id)!;
  const clock = vi.spyOn(Date, "now").mockReturnValue(300);
  const first = await encryptItem(key, vault.id, 1, item.id, item);
  await db.apply(syncEvent(first, 7));
  clock.mockReturnValue(100);
  const second = await encryptItem(key, vault.id, 1, item.id, { ...item, title: "remote edit" });
  await db.apply(syncEvent(second, 8));
  expect((await history(item.id)).map((entry) => entry.item.title)).toEqual([
    "remote edit",
    item.title,
  ]);
});

it.each(["coalesced", "in-flight", "legacy in-flight"])(
  "keeps coalesced history ordered across sync (%s)",
  async (mode) => {
    const inFlight = mode !== "coalesced";
    const item = createItem();
    const clock = vi.spyOn(Date, "now").mockReturnValue(300);
    await save(item);
    if (mode === "legacy in-flight") {
      const encrypted = (await db.items.get(item.id))!.item;
      await db.revisions.put({ id: encrypted.revisionId, itemId: item.id, item: encrypted });
    }
    const edit = async () => {
      clock.mockReturnValue(200);
      await save({ ...item, title: "second save" });
      clock.mockReturnValue(100);
      await save({ ...item, title: "third save" });
    };
    if (!inFlight) await edit();
    let pushes = 0;
    const events: SyncEvent[] = [];
    const transport = {
      async push(mutation: Mutation) {
        if (++pushes === 1 && inFlight) await edit();
        const event = syncEvent(mutation.item, mutation.baseVersion + 1);
        events.push(event);
        return event;
      },
      async pull(cursor: number) {
        const page = events.filter((e) => e.cursor > cursor);
        return { events: page, cursor: page.at(-1)?.cursor ?? cursor, more: false };
      },
    };
    const expected = ["third save", "second save", item.title];
    await synchronize(db, transport);
    expect((await history(item.id)).map((entry) => entry.item.title)).toEqual(expected);
    await synchronize(db, transport);
    expect((await history(item.id)).map((entry) => entry.item.title)).toEqual(expected);
    expect(await db.queue.count()).toBe(0);
    clock.mockReturnValue(50);
    await save({ ...item, title: "fourth save" });
    expect((await history(item.id)).map((entry) => entry.item.title)).toEqual([
      "fourth save",
      ...expected,
    ]);
    await synchronize(db, transport);
    expect((await history(item.id)).map((entry) => entry.item.title)).toEqual([
      "fourth save",
      ...expected,
    ]);
  },
);

it("persists reordering and treats already ordered moves as a no-op", async () => {
  await add();
  await add();
  const [a, b] = useVault.getState().items;
  await movePage(a.id, b.id, "before");
  expect(await db.revisions.count()).toBe(2);
  await movePage(b.id, a.id, "before");
  await lockVault();
  await openVault(initial.recoveryKey, true);
  expect(orderedPages(useVault.getState().items).map((item) => item.id)).toEqual([b.id, a.id]);
  expect(await db.revisions.count()).toBe(3);
});

it("rejects an incorrect password and clears decrypted state after encountering corrupted stored data", async () => {
  await save(createItem());
  await lockVault();
  await expect(openVault("wrong password")).rejects.toThrow();
  expect(useVault.getState().phase).toBe("locked");
  const row = (await db.items.toArray())[0];
  await db.items.put({
    ...row,
    item: { ...row.item, content: { ...row.item.content, data: "AAAA" } },
  });
  await expect(openVault(initial.recoveryKey, true)).rejects.toThrow();
  expect(useVault.getState()).toMatchObject({ phase: "locked", items: [], selected: null });
});

it.each(["unknown-vault", "payload-id"])("refuses %s stored items when unlocking", async (kind) => {
  const item = createItem();
  const vault = initial.bundle.vaults[0];
  const encrypted = await encryptItem(
    initial.keys.get(vault.id)!,
    kind === "unknown-vault" ? crypto.randomUUID() : vault.id,
    1,
    item.id,
    { ...item, id: crypto.randomUUID() },
  );
  await db.items.put({ id: item.id, item: encrypted, version: 0 });
  await lockVault();
  await expect(openVault(initial.recoveryKey, true)).rejects.toThrow(
    kind === "unknown-vault" ? "不正な保管庫" : "識別情報",
  );
  expect(useVault.getState().items).toEqual([]);
});

it("keeps an existing vault when creation is requested again", async () => {
  await expect(createVault(password)).rejects.toThrow("既に作成");
  expect(await db.bundle()).toEqual(initial.bundle);
  expect(useVault.getState().phase).toBe("locked");
});

it.each(["meta", "items", "queue", "revisions"] as const)(
  "rolls back vault creation when %s fails and retries with a usable recovery key and editor lock",
  async (table) => {
    await lockVault();
    await db.delete();
    await db.open();
    useVault.setState({ ...useVault.getInitialState(), phase: "setup" }, true);
    const phases: string[] = [];
    const unsubscribe = useVault.subscribe((state) => phases.push(state.phase));
    const fail = () => {
      throw new DOMException("disk full", "QuotaExceededError");
    };
    db[table].hook("creating", fail);
    try {
      await expect(createVault(password)).rejects.toThrow("disk full");
    } finally {
      db[table].hook("creating").unsubscribe(fail);
      unsubscribe();
    }
    expect(await db.bundle()).toBeUndefined();
    expect(await db.items.count()).toBe(0);
    expect(await db.queue.count()).toBe(0);
    expect(await db.revisions.count()).toBe(0);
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

    const recoveryKey = await createVault(password);
    const bundle = (await db.bundle())!;
    expect((await unlock(bundle, recoveryKey, true)).has(bundle.vaults[0].id)).toBe(true);
    expect(useVault.getState()).toMatchObject({ phase: "open", pending: 1 });
    await navigator.locks.request("veylo-editor", { ifAvailable: true }, (lock) => {
      expect(lock).toBeNull();
    });
    await lockVault();
    await openVault(recoveryKey, true);
    expect(useVault.getState().items).toEqual([expect.objectContaining({ title: "使い方" })]);
  },
);

it("initializes for local use when unauthenticated and does not bind a different account", async () => {
  await lockVault();
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(Response.json({ error: "AUTH_REQUIRED" }, { status: 401 })),
  );
  await initialize();
  expect(useVault.getState()).toMatchObject({ phase: "locked", cloud: false, approved: false });
  mockApi(() => ({ approved: true, userId: crypto.randomUUID() }));
  await initialize();
  expect(useVault.getState().cloud).toBe(false);
  await db.meta.delete("bundle");
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("offline")));
  await initialize();
  expect(useVault.getState().phase).toBe("setup");
  await expect(openVault(password)).resolves.toBeUndefined();
});

it("loads remote keys, rejects rollback and substitution, and locks after a key change", async () => {
  await db.meta.put({ key: "keyVersion", value: 2 });
  mockApi(() => ({ bundle: initial.bundle, version: 1 }));
  await expect(connectKeys()).rejects.toThrow("巻き戻し");
  mockApi(() => ({ bundle: { ...initial.bundle, id: crypto.randomUUID() }, version: 2 }));
  await expect(connectKeys()).rejects.toThrow("別の保管庫");
  const changed = {
    ...initial.bundle,
    kdf: { ...initial.bundle.kdf, salt: "AAAAAAAAAAAAAAAAAAAAAA" },
  };
  mockApi(() => ({ bundle: changed, version: 2 }));
  await expect(connectKeys()).rejects.toThrow("差し替え");
  expect(await db.bundle()).toEqual(initial.bundle);
  mockApi(() => ({ bundle: changed, version: 3 }));
  await connectKeys();
  expect(useVault.getState()).toMatchObject({ phase: "locked", bundle: changed, items: [] });
  expect((await db.meta.get("keyVersion"))?.value).toBe(3);
});

it("uploads a local key bundle only when the cloud has none", async () => {
  const fetch = mockApi((path, body, method) =>
    method === "POST" ? { version: 1 } : { bundle: null, version: 0 },
  );
  await connectKeys();
  expect(jsonBody(fetch.mock.calls[1][1])).toEqual({
    bundle: initial.bundle,
    baseVersion: 0,
  });
  expect((await db.meta.get("keyVersion"))?.value).toBe(1);
});

it("keeps the vault unlocked when remote keys differ only in JSON property order", async () => {
  const { v, id, kdf, vaults } = initial.bundle;
  mockApi(() => ({ bundle: { vaults, kdf, id, v }, version: 1 }));
  await connectKeys();
  expect(useVault.getState().phase).toBe("open");
  await save(createItem());
  expect(await db.items.count()).toBe(1);
});

it("locks and persists a first remote bundle when no local vault exists", async () => {
  await lockVault();
  await db.meta.delete("bundle");
  useVault.setState({ bundle: undefined, phase: "setup" });
  mockApi(() => ({ bundle: initial.bundle, version: 1 }));
  await connectKeys();
  expect(await db.bundle()).toEqual(initial.bundle);
  expect(useVault.getState()).toMatchObject({ phase: "locked", bundle: initial.bundle });
});

it("checks device approval and avoids synchronization while pending", async () => {
  const fetch = mockApi(() => ({ approved: false }));
  expect(await checkApproval()).toBe(false);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(useVault.getState().approved).toBe(false);
});

it("skips synchronization unless connected, approved, and online", async () => {
  const fetch = mockApi(() => {
    throw new Error("unexpected request");
  });
  await syncNow();
  useVault.setState({ cloud: true });
  await syncNow();
  useVault.setState({ approved: true });
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  await expect(syncNow()).rejects.toThrow("オフライン");
  expect(fetch).not.toHaveBeenCalled();
});

it("uploads attachments before page mutations, acknowledges edits, and retries network failures", async () => {
  const item = createItem();
  await save(item);
  const attachment = await uploadAttachment(new File(["file bytes"], "secret.txt"), item);
  useVault.setState({ cloud: true, approved: true });
  const fetch = mockApi((path, body) => {
    if (path === "/api/keys") return { bundle: initial.bundle, version: 1 };
    if (path.startsWith("/api/files/")) return { id: attachment.slice(11) };
    if (body)
      return {
        item: body.item,
        mutationId: body.id,
        version: mutationSchema.parse(body).baseVersion + 1,
        cursor: 1,
      };
    return { events: [], cursor: 0, more: false };
  });
  await syncNow();
  expect(fetch.mock.calls.map(([path]) => path)).toEqual([
    "/api/keys",
    "/api/workspaces",
    `/api/files/${attachment.slice(11)}`,
    "/api/sync",
    "/api/sync?cursor=0",
  ]);
  expect(useVault.getState()).toMatchObject({ pending: 0, conflicts: 0, syncStatus: "同期済み" });
  expect((await db.attachments.toArray())[0].uploaded).toBe(1);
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
  useVault.setState({ cloud: true, approved: true });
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

it("automatically merges encrypted CRDT conflicts and retries from the remote version", async () => {
  const item = createItem();
  await save(item);
  const original = (await db.items.get(item.id))!.item;
  const v = initial.bundle.vaults[0];
  const key = initial.keys.get(v.id)!;
  const remotePage = loadPage(await decryptItem(key, original), original.revisionId);
  editPage(remotePage, { ...item, favorite: true });
  let remote = await encryptItem(key, v.id, 1, item.id, snapshotPage(remotePage));
  remotePage.doc.destroy();
  let version = 1;
  const events = [{ item: remote, mutationId: remote.revisionId, version, cursor: 1 }];
  await save({ ...item, title: "local title" });
  useVault.setState({ cloud: true, approved: true });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
      if (path === "/api/workspaces") return Response.json([]);
      if (path === "/api/sync") {
        const mutation = mutationSchema.parse(jsonBody(init));
        if (mutation.baseVersion !== version)
          return Response.json({ item: remote, version }, { status: 409 });
        remote = mutation.item;
        version++;
        const event = { item: remote, mutationId: mutation.id, version, cursor: version };
        events.push(event);
        return Response.json(event);
      }
      return syncPullResponse(path, events);
    }),
  );
  await syncNow();
  await expect.poll(() => useVault.getState().pending).toBe(0);
  expect(useVault.getState().items).toMatchObject([{ title: "local title", favorite: true }]);
  expect(await db.conflicts.count()).toBe(0);
  expect(await decryptItem(key, remote)).toMatchObject({
    title: "local title",
    favorite: true,
    crdt: { v: 1 },
  });
  expect(JSON.stringify(await db.items.toArray())).not.toContain("local title");
});

it.each(["ciphertext", "document", "vault", "revision", "key-generation"])(
  "preserves saved CRDT data after an unauthentic %s update",
  async (change) => {
    const item = createItem();
    await save(item);
    await db.queue.clear();
    const before = await db.items.toArray();
    const revisions = await db.revisions.toArray();
    const vault = initial.bundle.vaults[0];
    const value = (await decryptItem(initial.keys.get(vault.id)!, before[0].item)) as {
      id: string;
      crdt: { state: string };
    };
    const remote = await encryptItem(initial.keys.get(vault.id)!, vault.id, 1, item.id, value);
    if (change === "ciphertext") remote.content.data = "AAAA";
    if (change === "document") remote.id = crypto.randomUUID();
    if (change === "vault") remote.vaultId = crypto.randomUUID();
    if (change === "revision") remote.revisionId = crypto.randomUUID();
    if (change === "key-generation") remote.keyVersion = 2;
    const event = syncEvent(remote);
    mockApi((path) =>
      path === "/api/keys"
        ? { bundle: initial.bundle, version: 1 }
        : { events: [event], cursor: event.cursor, more: false },
    );
    useVault.setState({ cloud: true, approved: true });

    if (change === "vault" || change === "key-generation") {
      await expect(syncNow()).rejects.toThrow();
      expect(await db.meta.get("cursor")).toBeUndefined();
      expect(await db.meta.where("key").startsWith("unverified:").count()).toBe(0);
    } else {
      await syncNow();
      expect((await db.meta.get("cursor"))?.value).toBe(event.cursor);
      expect((await db.meta.get(`unverified:${remote.vaultId}:${remote.id}`))?.value).toMatchObject(
        {
          item: remote,
        },
      );
    }
    expect(await db.items.toArray()).toEqual(before);
    expect(await db.revisions.toArray()).toEqual(revisions);
    expect(await db.conflicts.count()).toBe(0);
    expect(useVault.getState().items).toEqual([item]);
    await lockVault();
    await openVault(initial.recoveryKey, true);
    expect(useVault.getState().items).toEqual([item]);
  },
);

it.each([
  ["pull", "crdt"],
  ["conflict", "crdt"],
  ["realtime", "crdt"],
  ["pull", "payload-id"],
  ["pull", "tombstone"],
  ["pull", "schema"],
  ["pull", "json"],
])(
  "isolates an authenticated %s update with invalid %s, syncs later pages, and restores good history",
  async (channel, invalid) => {
    const item = createItem();
    await save(item);
    if (channel !== "conflict") await db.queue.clear();
    const good = (await db.items.get(item.id))!.item;
    const vault = initial.bundle.vaults[0];
    const key = initial.keys.get(vault.id)!;
    const value = (await decryptItem(key, good)) as {
      id: string;
      title: unknown;
      crdt: { state: string };
    };
    if (invalid === "crdt") value.crdt.state = "AAAA";
    if (invalid === "payload-id") value.id = crypto.randomUUID();
    if (invalid === "schema") value.title = 123;
    const bad = await encryptItem(key, vault.id, 1, item.id, value, invalid === "tombstone");
    if (invalid === "json") {
      const aad = (purpose: string) =>
        JSON.stringify([
          "veylo",
          1,
          purpose,
          bad.vaultId,
          bad.id,
          bad.revisionId,
          bad.keyVersion,
          bad.updatedAt,
          bad.deleted,
        ]);
      const raw = await open(key, bad.wrappedKey, aad("item-key"));
      try {
        const contentKey = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt"]);
        bad.content = await seal(contentKey, new TextEncoder().encode("{"), aad("content"));
      } finally {
        raw.fill(0);
      }
    }
    const otherItem = { ...createItem(), title: "healthy page" };
    const otherPage = loadPage(otherItem, otherItem.id);
    let other: EncryptedItem;
    try {
      other = await encryptItem(key, vault.id, 1, otherItem.id, snapshotPage(otherPage));
    } finally {
      otherPage.doc.destroy();
    }
    let version = 1;
    let remote = bad;
    const events = [syncEvent(bad), syncEvent(other, 2)];
    let receive!: (event: { data: string }) => void;
    vi.stubGlobal(
      "WebSocket",
      class {
        set onmessage(handler: typeof receive) {
          receive = handler;
        }
        close() {}
      },
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string, init?: RequestInit) => {
        if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
        if (path === "/api/workspaces") return Response.json([]);
        if (path === "/api/turnstile/status") return Response.json({ ok: true });
        if (path === "/api/sync") {
          const mutation = mutationSchema.parse(jsonBody(init));
          if (mutation.baseVersion !== version)
            return Response.json({ item: remote, version }, { status: 409 });
          remote = mutation.item;
          version++;
          const event = { ...syncEvent(remote, events.length + 1), version };
          events.push(event);
          return Response.json(event);
        }
        return syncPullResponse(path, events);
      }),
    );
    useVault.setState({ cloud: true, approved: true });
    const stop = channel === "realtime" ? watchPage(item.id) : () => {};
    try {
      if (channel === "realtime") {
        await expect.poll(() => typeof receive).toBe("function");
        receive({ data: JSON.stringify({ type: "event", event: events[0] }) });
      }
      await syncNow();
      expect((await db.items.get(item.id))?.item).toEqual(good);
      expect(useVault.getState().items).toEqual(expect.arrayContaining([item, otherItem]));
      expect(useVault.getState().error).toContain("隔離");
      expect((await db.meta.get("cursor"))?.value).toBe(2);
      expect(await db.revisions.get(bad.revisionId)).toBeUndefined();
      expect(await db.conflicts.count()).toBe(0);
      expect((await history(item.id)).some((r) => r.id === good.revisionId)).toBe(true);
      await lockVault();
      await openVault(initial.recoveryKey, true);
      expect(useVault.getState().items).toEqual(expect.arrayContaining([item, otherItem]));
      await save((await history(item.id)).find((r) => r.id === good.revisionId)!.item);
      await syncNow();
      expect(await db.queue.count()).toBe(0);
      expect(await decryptItem(key, remote)).toMatchObject(item);
      expect(await db.meta.get(`quarantine:${vault.id}:${item.id}`)).toBeUndefined();
    } finally {
      stop();
    }
  },
);

it("isolates an unauthentic conflict without trusting its version or losing the pending edit", async () => {
  const item = createItem();
  await save(item);
  const before = await db.items.toArray();
  const queued = await db.queue.toArray();
  const remote = structuredClone(before[0].item);
  remote.revisionId = crypto.randomUUID();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string) => {
      if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
      if (path === "/api/workspaces") return Response.json([]);
      if (path === "/api/sync")
        return Response.json({ item: remote, version: 999 }, { status: 409 });
      return syncPullResponse(path, [syncEvent(remote, 999)]);
    }),
  );
  useVault.setState({ cloud: true, approved: true });

  await syncNow();
  expect(await db.conflicts.count()).toBe(0);
  expect(await db.items.toArray()).toEqual(before);
  expect(await db.queue.toArray()).toEqual(queued);
  expect(await db.revisions.count()).toBe(1);
  expect(await db.meta.get(`sync-head:${remote.vaultId}`)).toBeUndefined();
  expect((await db.meta.get(`unverified:${remote.vaultId}:${remote.id}`))?.value).toMatchObject({
    item: remote,
  });
  expect(useVault.getState().syncStatus).toContain("未認証");
});

it.each([false, true])(
  "SA-02: isolates invalid GCM and accepts authenticated repair across a pull boundary: %s",
  async (boundary) => {
    const workspace = await newWorkspace(initial.bundle, initial.keys, "audit shared workspace");
    await db.meta.put({ key: "workspaces", value: [workspace] });
    await lockVault();
    await openVault(initial.recoveryKey, true);
    await switchWorkspace(workspace.id);
    const sharedKeys = new Map(initial.keys);
    await unlockWorkspaces(sharedKeys, initial.bundle, [workspace]);
    const key = sharedKeys.get(workspace.id)!;
    const page = { ...createItem(), title: "good shared page" };
    const first = await encryptItem(key, workspace.id, 1, page.id, page);
    const forged = { ...first, revisionId: crypto.randomUUID() };
    const laterPage = { ...createItem(), title: "unrelated later page" };
    const later = await encryptItem(key, workspace.id, 1, laterPage.id, laterPage);
    const events = [syncEvent(first, 1, 1), syncEvent(forged, 999, 2), syncEvent(later, 1, 3)];
    mockApi((path) => {
      if (path === "/api/keys") return { bundle: initial.bundle, version: 1 };
      const cursor = Number(new URL(path, location.origin).searchParams.get("cursor"));
      const remaining = events.filter((event) => event.cursor > cursor);
      const page = boundary ? remaining.slice(0, 1) : remaining;
      return {
        events: page,
        cursor: page.at(-1)?.cursor ?? cursor,
        more: remaining.length > page.length,
      };
    });
    useVault.setState({ cloud: true, approved: true });
    await syncNow();
    expect((await db.items.get(first.id))?.item).toEqual(first);
    expect((await db.items.get(first.id))?.version).toBe(1);
    expect((await db.items.get(later.id))?.item).toEqual(later);
    expect(await db.meta.get(`quarantine:${workspace.id}:${first.id}`)).toBeUndefined();
    expect((await db.meta.get(`unverified:${workspace.id}:${first.id}`))?.value).toMatchObject({
      item: forged,
    });
    expect((await db.meta.get(`cursor:${workspace.id}`))?.value).toBe(3);
    expect(await db.revisions.get(forged.revisionId)).toBeUndefined();
    expect(useVault.getState().error).toContain("隔離");
    expect(useVault.getState().syncStatus).toContain("未認証");
    const repaired = await encryptItem(key, workspace.id, 1, page.id, {
      ...page,
      title: "repaired",
    });
    events.push(syncEvent(repaired, 3, 4));
    await syncNow();
    expect((await db.items.get(first.id))?.item).toEqual(repaired);
    expect((await db.items.get(first.id))?.version).toBe(3);
    expect((await db.items.get(later.id))?.item).toEqual(later);
    expect((await db.meta.get(`cursor:${workspace.id}`))?.value).toBe(4);
    expect((await history(page.id)).some((r) => r.id === first.revisionId)).toBe(true);
    await lockVault();
    await openVault(initial.recoveryKey, true);
    await syncNow();
    expect(useVault.getState().syncStatus).toContain("未認証");
    sharedKeys.clear();
  },
);

it("SA-02: preserves pending shared edits and merges a valid repair after key rotation", async () => {
  const sharedKeys = new Map(initial.keys);
  const workspace = await newWorkspace(initial.bundle, sharedKeys, "Team");
  await unlockWorkspaces(sharedKeys, initial.bundle, [workspace]);
  const rotated = await rotateWorkspace(initial.bundle, sharedKeys, workspace);
  await unlockWorkspaces(sharedKeys, initial.bundle, [rotated]);
  await db.meta.put({ key: "workspaces", value: [rotated] });
  const page = { ...createItem(), title: "original" };
  const remotePage = loadPage(page, crypto.randomUUID());
  const first = await encryptItem(
    sharedKeys.get(`${workspace.id}:1`)!,
    workspace.id,
    1,
    page.id,
    snapshotPage(remotePage),
  );
  await db.apply(syncEvent(first, 1, 1));
  await switchWorkspace(workspace.id);
  await save({ ...page, title: "pending local edit" });
  const before = await db.items.get(page.id);
  const queued = await db.queue.toArray();
  const forged = { ...first, revisionId: crypto.randomUUID() };
  const other = createItem();
  const key = sharedKeys.get(workspace.id)!;
  const later = await encryptItem(key, workspace.id, 2, other.id, other);
  const events = [syncEvent(first, 1, 1), syncEvent(forged, 2, 2), syncEvent(later, 1, 3)];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
      if (path === "/api/workspaces") return Response.json([rotated]);
      if (init?.method === "POST") {
        const mutation = mutationSchema.parse(jsonBody(init));
        const head = events.filter((event) => event.item.id === page.id).at(-1)!;
        if (mutation.baseVersion !== head.version)
          return Response.json({ item: head.item, version: head.version }, { status: 409 });
        const event = syncEvent(mutation.item, head.version + 1, events.length + 1);
        events.push(event);
        return Response.json(event);
      }
      return syncPullResponse(path, events);
    }),
  );
  useVault.setState({ cloud: true, approved: true });
  try {
    await syncNow();
    expect(await db.items.get(page.id)).toEqual(before);
    expect(await db.queue.toArray()).toEqual(queued);
    expect((await db.items.get(other.id))?.item).toEqual(later);
    editPage(remotePage, { ...page, favorite: true });
    const repaired = await encryptItem(key, workspace.id, 2, page.id, snapshotPage(remotePage));
    events.push(syncEvent(repaired, 3, 4));
    await syncNow();
    expect(await db.queue.count()).toBe(0);
    expect(await db.conflicts.count()).toBe(0);
    expect(useVault.getState().items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: page.id, title: "pending local edit", favorite: true }),
        other,
      ]),
    );
    expect(await decryptItem(key, events.at(-1)!.item)).toMatchObject({
      title: "pending local edit",
      favorite: true,
    });
    expect(useVault.getState().syncStatus).toContain("未認証");
  } finally {
    remotePage.doc.destroy();
    sharedKeys.clear();
  }
});

it("SA-02: does not isolate an update or advance receipt when locking during GCM authentication", async () => {
  const vault = initial.bundle.vaults[0];
  const item = createItem();
  const first = await encryptItem(initial.keys.get(vault.id)!, vault.id, 1, item.id, item);
  const forged = { ...first, revisionId: crypto.randomUUID() };
  const events = [syncEvent(forged)];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string) => {
      if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
      if (path === "/api/workspaces") return Response.json([]);
      return syncPullResponse(path, events);
    }),
  );
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
  vi.spyOn(crypto.subtle, "decrypt").mockImplementationOnce(async (...args) => {
    entered.resolve();
    await gate.promise;
    return decrypt(...args);
  });
  useVault.setState({ cloud: true, approved: true });
  const syncing = expect(syncNow()).rejects.toThrow("ロック");
  try {
    await entered.promise;
    await lockVault();
  } finally {
    gate.resolve();
    await syncing;
  }
  expect(await db.items.count()).toBe(0);
  expect(await db.meta.get("cursor")).toBeUndefined();
  expect(await db.meta.where("key").startsWith("unverified:").count()).toBe(0);
});

it("rejects an authenticated shared page colliding with a personal page ID", async () => {
  const personal = { ...createItem(), title: "Personal page" };
  await save(personal);
  await db.queue.clear();
  const before = await db.items.toArray();
  const revisions = await db.revisions.toArray();
  const shared = await newWorkspace(initial.bundle, initial.keys, "Team");
  const sharedKeys = new Map(initial.keys);
  await unlockWorkspaces(sharedKeys, initial.bundle, [shared]);
  await db.meta.put({ key: "workspaces", value: [shared] });
  await switchWorkspace(shared.id);
  const page = loadPage({ ...personal, title: "Shared collision" }, crypto.randomUUID());
  let remote: EncryptedItem;
  try {
    remote = await encryptItem(
      sharedKeys.get(shared.id)!,
      shared.id,
      1,
      personal.id,
      snapshotPage(page),
    );
  } finally {
    page.doc.destroy();
    sharedKeys.clear();
  }
  const event = syncEvent(remote, 2);
  mockApi((path) =>
    path === "/api/keys"
      ? { bundle: initial.bundle, version: 1 }
      : { events: [event], cursor: event.cursor, more: false },
  );
  useVault.setState({ cloud: true, approved: true });
  await expect(syncNow()).rejects.toThrow("保管庫が一致しません");
  expect(await db.items.toArray()).toEqual(before);
  expect(await db.revisions.toArray()).toEqual(revisions);
  expect(await db.conflicts.count()).toBe(0);
  expect(await db.meta.get(`cursor:${shared.id}`)).toBeUndefined();
  expect(await db.meta.get(`sync-head:${shared.id}`)).toBeUndefined();
  useVault.setState({ cloud: false, approved: false });
  await switchWorkspace(initial.bundle.vaults[0].id);
  expect(useVault.getState().items).toEqual([personal]);
});

it("accepts authenticated shared CRDT updates and preserves them after a forged update", async () => {
  const shared = await newWorkspace(initial.bundle, initial.keys, "Team");
  const sharedKeys = new Map(initial.keys);
  await unlockWorkspaces(sharedKeys, initial.bundle, [shared]);
  const key = sharedKeys.get(shared.id)!;
  await db.meta.put({ key: "workspaces", value: [shared] });
  await switchWorkspace(shared.id);
  const item = createItem();
  await save(item);
  await db.queue.clear();
  const stored = (await db.items.get(item.id))!.item;
  const page = loadPage(await decryptItem(key, stored), stored.revisionId);
  let remote: EncryptedItem;
  try {
    editPage(page, { ...item, title: "Shared edit" });
    remote = await encryptItem(key, shared.id, 1, item.id, snapshotPage(page));
  } finally {
    page.doc.destroy();
  }
  let event = syncEvent(remote);
  mockApi((path) =>
    path === "/api/keys"
      ? { bundle: initial.bundle, version: 1 }
      : { events: [event], cursor: event.cursor, more: false },
  );
  useVault.setState({ cloud: true, approved: true });
  await syncNow();
  expect(useVault.getState().items).toMatchObject([{ title: "Shared edit" }]);
  const before = await db.items.toArray();
  const revisions = await db.revisions.toArray();
  event = syncEvent({ ...remote, revisionId: crypto.randomUUID() }, 2);

  await syncNow();
  expect(await db.items.toArray()).toEqual(before);
  expect(await db.revisions.toArray()).toEqual(revisions);
  expect((await db.meta.get(`cursor:${shared.id}`))?.value).toBe(2);
  expect(await db.meta.get("cursor")).toBeUndefined();
  expect(useVault.getState().items).toMatchObject([{ title: "Shared edit" }]);
});

it("authenticates realtime CRDT events before saving them", async () => {
  const item = createItem();
  await save(item);
  await db.queue.clear();
  const before = await db.items.toArray();
  const remote = structuredClone(before[0].item);
  remote.revisionId = crypto.randomUUID();
  let receive!: (event: { data: string }) => void;
  vi.stubGlobal(
    "WebSocket",
    class {
      set onmessage(handler: typeof receive) {
        receive = handler;
      }
      close() {}
    },
  );
  mockApi((path) =>
    path === "/api/keys"
      ? { bundle: initial.bundle, version: 1 }
      : { events: [], cursor: 0, more: false },
  );
  useVault.setState({ cloud: true, approved: true });
  const stop = watchPage(item.id);
  try {
    await expect.poll(() => typeof receive).toBe("function");
    receive({ data: JSON.stringify({ type: "event", event: syncEvent(remote) }) });
    await syncNow();
    expect(await db.items.toArray()).toEqual(before);
    expect(await db.revisions.count()).toBe(1);
    expect((await db.meta.get("cursor"))?.value).toBe(0);
    expect(await db.meta.get(`sync-head:${remote.vaultId}`)).toBeUndefined();
    expect((await db.meta.get(`unverified:${remote.vaultId}:${remote.id}`))?.value).toMatchObject({
      item: remote,
    });
    expect(useVault.getState().items).toEqual([item]);
  } finally {
    stop();
  }
});

it("exports a complete encrypted backup and never overwrites newer edits when restoring", async () => {
  const item = createItem();
  await save(item);
  await uploadAttachment(new File(["secret bytes"], "secret.txt"), item);
  const text = await backup(password);
  expect(text).not.toContain("secret bytes");
  const verified = await verifyBackup(JSON.parse(text), initial.recoveryKey, true);
  expect(verified.backup.items).toHaveLength(1);
  expect(verified.backup.attachments).toHaveLength(1);
  await save({ ...item, title: "newer edit" });
  const newer = await db.items.get(item.id);
  await restore(text, initial.recoveryKey, true);
  expect(await db.items.get(item.id)).toEqual(newer);
  expect(useVault.getState().items[0].title).toBe("newer edit");
  expect(await db.items.count()).toBe(1);
});

it.each(["backup", "delete"])("flushes pending editor changes before %s", async (operation) => {
  const item = createItem();
  await save(item);
  const flush = () => {
    void updatePage(item.id, { title: "Pending editor change" });
  };
  window.addEventListener("veylo:flush", flush, { once: true });
  try {
    if (operation === "backup") {
      const text = await backup(password);
      const { backup: data, keys } = await verifyBackup(JSON.parse(text), password);
      expect(await decryptItem(itemKey(keys, data.items[0]), data.items[0])).toMatchObject({
        title: "Pending editor change",
      });
    } else {
      await remove(item);
      const row = (await db.items.get(item.id))!;
      expect(row.item.deleted).toBe(true);
      expect(await decryptItem(itemKey(initial.keys, row.item), row.item)).toMatchObject({
        title: "Pending editor change",
      });
    }
  } finally {
    window.removeEventListener("veylo:flush", flush);
  }
});

it("downloads linked remote files before creating a complete offline backup", async () => {
  const vault = initial.bundle.vaults[0];
  const asset = await encryptAttachment(
    initial.keys.get(vault.id)!,
    vault.id,
    1,
    new TextEncoder().encode("remote PDF bytes"),
  );
  const item = {
    ...createItem(),
    blocks: [
      {
        type: "paragraph",
        content: [
          {
            type: "link",
            href: `#file=${asset.id}`,
            content: [{ type: "text", text: "manual.pdf", styles: {} }],
          },
        ],
      },
    ],
  };
  await save(item);
  const fetch = mockApi(() => asset);
  const text = await backup(password);
  const verified = await verifyBackup(JSON.parse(text), initial.recoveryKey, true);
  expect(verified.backup.attachments).toEqual([asset]);
  expect(fetch).toHaveBeenCalledWith(
    `/api/files/${asset.id}`,
    expect.objectContaining({ method: "GET" }),
  );
});

it("restores missing pages and attachments into an empty store and queues them for sync", async () => {
  const item = createItem();
  await save(item);
  await uploadAttachment(new File(["bytes"], "file"), item);
  const text = await backup(password);
  await lockVault();
  await db.delete();
  await db.open();
  useVault.setState({ ...useVault.getInitialState(), phase: "setup" }, true);
  await restore(text, initial.recoveryKey, true);
  expect(useVault.getState()).toMatchObject({ phase: "open", items: [item], pending: 1 });
  expect(await db.bundle()).toEqual(initial.bundle);
  expect(await db.revisions.count()).toBe(1);
  expect((await db.attachments.toArray())[0].uploaded).toBe(0);
});

it("rejects backups with payload identity mismatches before importing data", async () => {
  const v = initial.bundle.vaults[0];
  const item = createItem();
  const encrypted = await encryptItem(initial.keys.get(v.id)!, v.id, 1, item.id, {
    ...item,
    id: crypto.randomUUID(),
  });
  const invalid = await createBackup(initial.bundle, initial.keys, [encrypted], []);
  await expect(restore(JSON.stringify(invalid), initial.recoveryKey, true)).rejects.toThrow(
    "識別情報",
  );
  expect(await db.items.count()).toBe(0);
});

it("rejects a different vault or incompatible key bundle without losing current pages", async () => {
  await save(createItem());
  const other = await setup(password);
  const foreign = await createBackup(other.bundle, other.keys, [], []);
  await expect(restore(JSON.stringify(foreign), other.recoveryKey, true)).rejects.toThrow(
    "別の保管庫",
  );
  const compatible = await createBackup(initial.bundle, initial.keys, [], []);
  await db.meta.put({
    key: "bundle",
    value: { ...initial.bundle, kdf: { ...initial.bundle.kdf, salt: "AAAAAAAAAAAAAAAAAAAAAA" } },
  });
  await expect(restore(JSON.stringify(compatible), initial.recoveryKey, true)).rejects.toThrow(
    "既存の鍵",
  );
  expect(await db.items.count()).toBe(1);
});

it.each(["local", "remote", "both"] as const)(
  "resolves conflicts choosing %s and keeps the expected content",
  async (choice) => {
    const item = { ...createItem(), title: "local title" };
    await save(item);
    const local = (await db.items.get(item.id))!.item;
    const v = initial.bundle.vaults[0];
    const remote = await encryptItem(initial.keys.get(v.id)!, v.id, 1, item.id, {
      ...item,
      title: "remote title",
    });
    await db.conflicts.put({ id: item.id, local, remote, version: 2 });
    const listed = await conflicts();
    expect(listed[0].localItem).toEqual(item);
    expect(listed[0].remoteItem.title).toBe("remote title");
    await resolve(item.id, choice);
    expect(await db.conflicts.count()).toBe(0);
    const pages = useVault.getState().items;
    expect(pages.map((page) => page.title).sort()).toEqual(
      choice === "both"
        ? ["local title（競合コピー）", "remote title"]
        : [choice === "local" ? "local title" : "remote title"],
    );
    expect(await db.queue.count()).toBe(choice === "remote" ? 0 : 1);
    if (choice === "local") expect((await db.queue.toArray())[0].baseVersion).toBe(2);
    if (choice === "both") expect(pages.find((page) => page.id !== item.id)?.parentId).toBeNull();
    await expect(resolve("missing", choice)).resolves.toBeUndefined();
  },
);

it.each(["local", "both"] as const)(
  "keeps the entire conflict and outbox when saving the %s resolution fails",
  async (choice) => {
    const item = { ...createItem(), title: "local title" };
    await save(item);
    const row = (await db.items.get(item.id))!;
    const vault = initial.bundle.vaults[0];
    const remote = await encryptItem(initial.keys.get(vault.id)!, vault.id, 1, item.id, {
      ...item,
      title: "remote title",
    });
    const conflict = { id: item.id, local: row.item, remote, version: 2 };
    await db.conflicts.put(conflict);
    const queue = await db.queue.toArray();
    const revisions = await db.revisions.toArray();
    const fail = () => {
      throw new Error("disk full during conflict resolution");
    };
    db.queue.hook("creating", fail);
    try {
      await expect(resolve(item.id, choice)).rejects.toThrow("disk full");
    } finally {
      db.queue.hook("creating").unsubscribe(fail);
    }
    expect(await db.items.get(item.id)).toEqual(row);
    expect(await db.queue.toArray()).toEqual(queue);
    expect(await db.conflicts.get(item.id)).toEqual(conflict);
    expect(await db.revisions.toArray()).toEqual(revisions);
  },
);

it("resolves with the latest local edit instead of the stale conflict preview", async () => {
  const item = { ...createItem(), title: "initial local edit" };
  await save(item);
  const local = (await db.items.get(item.id))!.item;
  const vault = initial.bundle.vaults[0];
  const remote = await encryptItem(initial.keys.get(vault.id)!, vault.id, 1, item.id, {
    ...item,
    title: "remote title",
  });
  await db.conflicts.put({ id: item.id, local, remote, version: 2 });
  await updatePage(item.id, { title: "new edit after conflict detection" });
  await resolve(item.id, "local");
  expect(useVault.getState().items[0].title).toBe("new edit after conflict detection");
});

it("authenticates the remote choice before removing local edits", async () => {
  const item = createItem();
  await save(item);
  const row = (await db.items.get(item.id))!;
  const remote = { ...row.item, content: { ...row.item.content, data: "AAAA" } };
  const conflict = { id: item.id, local: row.item, remote, version: 2 };
  await db.conflicts.put(conflict);
  const queue = await db.queue.toArray();
  await expect(resolve(item.id, "remote")).rejects.toThrow();
  expect(await db.items.get(item.id)).toEqual(row);
  expect(await db.queue.toArray()).toEqual(queue);
  expect(await db.conflicts.get(item.id)).toEqual(conflict);
});

it("keeps both conflict choices when the local title is already at its length limit", async () => {
  const item = { ...createItem(), title: "A".repeat(300) };
  await save(item);
  const local = (await db.items.get(item.id))!.item;
  const vault = initial.bundle.vaults[0];
  const remote = await encryptItem(initial.keys.get(vault.id)!, vault.id, 1, item.id, {
    ...item,
    title: "remote title",
  });
  await db.conflicts.put({ id: item.id, local, remote, version: 2 });
  await resolve(item.id, "both");
  expect(useVault.getState().items).toHaveLength(2);
  expect(useVault.getState().items.find((page) => page.id !== item.id)?.title).toHaveLength(300);
});

it("opens renamed personal workspaces after rotating their vault key", async () => {
  await renameWorkspace("個人メモ");
  const item = createItem();
  await save(item);
  await rotate(initial.bundle.vaults[0].id, password, initial.recoveryKey);
  expect(useVault.getState().workspaces[0].name).toBe("個人メモ");
  await lockVault();
  await openVault(initial.recoveryKey, true);
  expect(useVault.getState().workspaces[0].name).toBe("個人メモ");
  expect(useVault.getState().items).toEqual([item]);
});

it.each([
  [new Uint8Array([137, 80, 78, 71]), "image/png"],
  [new Uint8Array([255, 216, 255]), "image/jpeg"],
  [new TextEncoder().encode("GIF89a"), "image/gif"],
  [new TextEncoder().encode("GIF87a"), "image/gif"],
  [new TextEncoder().encode("RIFF0000WEBP"), "image/webp"],
  [new TextEncoder().encode("<svg>script</svg>"), "application/octet-stream"],
  [new Uint8Array(), "application/octet-stream"],
])(
  "serves decrypted attachment bytes with the detected safe type %s -> %s",
  async (bytes, type) => {
    const url = await uploadAttachment(
      new File([bytes as BlobPart], "untrusted.html"),
      createItem(),
    );
    const objectUrl = await attachmentUrl(url);
    try {
      const response = await fetch(objectUrl);
      expect(response.headers.get("Content-Type")).toBe(type);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  },
);

it("refuses external attachment URLs and mismatched IDs from the server", async () => {
  await expect(attachmentUrl("https://example.org/tracker.png")).rejects.toThrow("外部");
  const v = initial.bundle.vaults[0];
  const asset = await encryptAttachment(initial.keys.get(v.id)!, v.id, 1, new Uint8Array([1]));
  const fetch = mockApi(() => asset);
  await expect(attachmentUrl(`veylo-file:${crypto.randomUUID()}`)).rejects.toThrow("添付ID");
  expect(await db.attachments.count()).toBe(0);
  const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test");
  expect(await attachmentUrl(`veylo-file:${asset.id}`)).toBe("blob:test");
  expect((await db.attachments.get(asset.id))?.uploaded).toBe(1);
  await attachmentUrl(`veylo-file:${asset.id}`);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(createUrl).toHaveBeenCalledTimes(2);
});

// Characterizations of unauthenticated cache entries; success means the defect was reproduced.
it.each(["gcm", "foreign-vault"])(
  "SA-05: a %s attachment cache blocks retry and backup",
  async (kind) => {
    const vault = initial.bundle.vaults[0];
    const key = initial.keys.get(vault.id)!;
    const good = await encryptAttachment(key, vault.id, 1, new Uint8Array([1, 2, 3]));
    const forged =
      kind === "gcm"
        ? { ...good, content: { ...good.content, data: encode(new Uint8Array(32)) } }
        : await encryptAttachment(key, crypto.randomUUID(), 1, new Uint8Array([4]), good.id);
    const local = await uploadAttachment(new File(["local"], "local.txt"), createItem());
    await save({ ...createItem(), title: "unsent page" });
    const queue = await db.queue.toArray();
    let served = forged;
    const fetch = mockApi(() => served);
    const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:audit");
    const reference = `veylo-file:${good.id}`;
    await expect(attachmentUrl(reference)).rejects.toThrow();
    expect((await db.attachments.get(good.id))?.asset).toEqual(forged);
    served = good;
    await expect(attachmentUrl(reference)).rejects.toThrow();
    await expect(backup(password)).rejects.toThrow();
    await lockVault();
    await openVault(initial.recoveryKey, true);
    await expect(attachmentUrl(reference)).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(createUrl).not.toHaveBeenCalled();
    expect(await db.queue.toArray()).toEqual(queue);
    expect(await attachmentUrl(local)).toBe("blob:audit");
    // Removing only the failed remote cache proves the valid server response is usable.
    await db.attachments.delete(good.id);
    expect(await attachmentUrl(reference)).toBe("blob:audit");
    expect(fetch).toHaveBeenCalledTimes(2);
    await expect(backup(password)).resolves.toContain(good.id);
    expect(await db.queue.toArray()).toEqual(queue);
  },
);

it("does not expose a downloaded attachment after the vault locks during the download", async () => {
  const v = initial.bundle.vaults[0];
  const asset = await encryptAttachment(initial.keys.get(v.id)!, v.id, 1, new Uint8Array([1]));
  mockApi(async () => {
    await lockVault();
    return asset;
  });
  await expect(attachmentUrl(`veylo-file:${asset.id}`)).rejects.toThrow();
  expect(useVault.getState().phase).toBe("locked");
  expect((await db.attachments.get(asset.id))?.asset).toEqual(asset);
});

it("rewraps the master password while keeping existing content and recovery access", async () => {
  const item = createItem();
  await save(item);
  await verifyMaster(password);
  await updatePassword(password, "replacement master password");
  await expect(verifyMaster(password)).rejects.toThrow();
  await lockVault();
  await openVault("replacement master password");
  expect(useVault.getState().items).toEqual([item]);
  await lockVault();
  await openVault(initial.recoveryKey, true);
  expect(useVault.getState().items).toEqual([item]);
});

it("rotates keys and reencrypts current items and tombstones while retaining old history", async () => {
  const item = createItem();
  await save(item);
  const deleted = createItem();
  await save(deleted, true);
  await rotate(initial.bundle.vaults[0].id, password, initial.recoveryKey);
  expect(useVault.getState()).toMatchObject({ phase: "open", items: [item] });
  expect((await db.items.toArray()).map((row) => row.item.keyVersion)).toEqual([2, 2]);
  expect((await db.items.get(deleted.id))?.item.deleted).toBe(true);
  expect(await history(item.id)).toHaveLength(2);
  const reopened = await unlock((await db.bundle())!, initial.recoveryKey, true);
  for (const row of await db.items.toArray())
    expect(await decryptItem(itemKey(reopened, row.item), row.item)).toMatchObject(
      row.id === item.id ? item : deleted,
    );
});

it("locks and clears content when rotation fails", async () => {
  await save(createItem());
  await expect(
    rotate(initial.bundle.vaults[0].id, "wrong password", initial.recoveryKey),
  ).rejects.toThrow();
  expect(useVault.getState()).toMatchObject({ phase: "locked", items: [], selected: null });
  expect(await db.bundle()).toEqual(initial.bundle);
});

it.each([false, true])(
  "upgrades offline edits and attachments after rotation, including lost uploads: %s",
  async (alreadyUploaded) => {
    const item = createItem();
    await save(item);
    const vault = initial.bundle.vaults[0];
    const original = await encryptAttachment(
      initial.keys.get(vault.id)!,
      vault.id,
      1,
      new Uint8Array([7, 8, 9]),
    );
    await db.attachments.put({ id: original.id, asset: original, uploaded: 0 });
    const next = await rotateVault(initial.bundle, vault.id, password, initial.recoveryKey);
    let fail = !alreadyUploaded;
    const events: SyncEvent[] = [];
    const fetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === "/api/keys") return Response.json({ bundle: next, version: 2 });
      if (path === "/api/workspaces") return Response.json([]);
      if (path.startsWith("/api/files/")) {
        if (init?.method === "GET")
          return alreadyUploaded
            ? Response.json(original)
            : Response.json({ error: "NOT_FOUND" }, { status: 404 });
        if (fail) throw new TypeError("upload interrupted");
        return Response.json({ id: original.id });
      }
      if (init?.method === "POST") {
        const body = mutationSchema.parse(jsonBody(init));
        expect(body.item.keyVersion).toBe(2);
        const event = { item: body.item, mutationId: body.id, version: 1, cursor: 1 };
        events.push(event);
        return Response.json(event);
      }
      return syncPullResponse(path, events);
    });
    vi.stubGlobal("fetch", fetch);
    useVault.setState({ cloud: true, approved: true });
    await syncNow();
    expect(useVault.getState().phase).toBe("locked");
    expect((await db.queue.toArray())[0].item.keyVersion).toBe(1);
    await openVault(initial.recoveryKey, true);
    if (fail) {
      await expect(syncNow()).rejects.toThrow("upload interrupted");
      expect(await db.queue.count()).toBe(1);
      expect((await db.attachments.get(original.id))?.uploaded).toBe(0);
      fail = false;
    }
    await syncNow();
    expect(await db.queue.count()).toBe(0);
    expect(useVault.getState().items).toEqual([item]);
    const stored = (await db.attachments.get(original.id))!;
    expect(stored).toMatchObject({
      uploaded: 1,
      asset: { id: original.id, keyVersion: alreadyUploaded ? 1 : 2 },
    });
    expect(
      await decryptAttachment(await unlock(next, initial.recoveryKey, true), stored.asset),
    ).toEqual(new Uint8Array([7, 8, 9]));
    if (alreadyUploaded)
      expect(
        fetch.mock.calls.filter(
          ([path, init]) => path.startsWith("/api/files/") && init?.method === "PUT",
        ),
      ).toHaveLength(0);
  },
);

it("recovers an unacknowledged old-key write through a conflict after rotation", async () => {
  const item = createItem();
  await save(item);
  const original = (await db.items.get(item.id))!.item;
  const vault = initial.bundle.vaults[0];
  const next = await rotateVault(initial.bundle, vault.id, password, initial.recoveryKey);
  const events = [syncEvent(original)];
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    if (path === "/api/keys") return Response.json({ bundle: next, version: 2 });
    if (path === "/api/workspaces") return Response.json([]);
    if (init?.method === "POST") {
      const body = mutationSchema.parse(jsonBody(init));
      expect(body.item.keyVersion).toBe(2);
      if (body.baseVersion === 0)
        return Response.json({ item: original, version: 1 }, { status: 409 });
      expect(body.baseVersion).toBe(1);
      const event = { ...syncEvent(body.item), version: 2, cursor: 2 };
      events.push(event);
      return Response.json(event);
    }
    const cursor = Number(new URL(path, "http://localhost").searchParams.get("cursor"));
    return Response.json({
      events: events.filter((event) => event.cursor > cursor),
      cursor: events.at(-1)!.cursor,
      more: false,
    });
  });
  vi.stubGlobal("fetch", fetch);
  useVault.setState({ cloud: true, approved: true });
  await syncNow();
  await openVault(initial.recoveryKey, true);
  await syncNow();
  expect(events).toHaveLength(2);
  expect(await db.queue.count()).toBe(0);
  expect(await db.conflicts.count()).toBe(0);
  expect(useVault.getState().items).toEqual([item]);
  expect(await db.items.get(item.id)).toMatchObject({ version: 2, item: { keyVersion: 2 } });
});

it("disconnects the cloud session while keeping local data", async () => {
  await save(createItem());
  useVault.setState({ cloud: true, approved: true });
  const fetch = mockApi(() => ({ ok: true }));
  await disconnect();
  expect(fetch).toHaveBeenCalledWith("/api/logout", expect.objectContaining({ method: "POST" }));
  expect(useVault.getState()).toMatchObject({
    cloud: false,
    approved: false,
    syncStatus: "この端末に保存",
  });
  expect(await db.items.count()).toBe(1);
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

it("refuses password verification and registration when no vault exists", async () => {
  await lockVault();
  await db.meta.delete("bundle");
  useVault.setState({ bundle: undefined });
  await expect(verifyMaster(password)).rejects.toThrow("保管庫がありません");
  await expect(connect("register")).rejects.toThrow("先に");
  await expect(updatePassword(password, "new password here")).resolves.toBeUndefined();
});
