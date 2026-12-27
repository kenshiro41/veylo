import * as v from "valibot";
import { expect, it, vi } from "vite-plus/test";
import { recoverRegisteredAttachment } from "@/application/attachments/registered-attachment.client";
import { commitDeviceIdentity } from "@/application/devices/device-identity.client";
import {
  editPage,
  loadPage,
  mergePage,
  pageDeleted,
  prepareBody,
  readPage,
  snapshotPage,
} from "@/application/pages/page-crdt.client";
import { runtime } from "@/application/vault-runtime.client";
import {
  add,
  backup,
  closeAccountStore,
  createWorkspace,
  copyHeldWorkspaceDraftsToPersonal,
  disconnect,
  renameWorkspace,
  removeWorkspaceMembers,
  rotateWorkspaceKeys,
  previewWorkspaceRosterChange,
  switchWorkspace,
  joinWorkspace,
  listHeldWorkspaceDrafts,
  lockVault,
  movePage,
  openVault,
  publishHeldWorkspaceDrafts,
  restore,
  save,
  updatePage,
  verifyWorkspaceDeviceCode,
  workspaceVerificationCode,
  workspaceAdmissionActions,
  syncNow,
  syncStatus,
  useVault,
} from "@/application/vault.client";
import { createItem } from "../packages/core/src/index";
import {
  createWorkspaceKeyGrants,
  acceptWorkspaceOffer,
  formatWorkspaceVerificationCode,
  decryptItem,
  decryptAttachment,
  encryptAttachment,
  encryptItem,
  encryptWorkspaceName,
  decryptWorkspaceName,
  unlockWorkspaces,
  newWorkspace,
  workspaceKeyBytes,
  encryptWorkspaceInvitation,
  encode,
  generateDeviceKeyPair,
  itemKey,
  generateRecoveryKey,
  rotateWorkspace,
  rotateWorkspaceForMembers,
  rotateVaultWithNewAccessKey,
  setupVault,
  signWorkspaceCheckpoint,
  workspaceCheckpointDigest,
  unlock,
  wrapWorkspaceKey,
} from "../packages/crypto/src/index";
import {
  WORKSPACE_GRANT_SUITE,
  backupSchema,
  keyBundleSchema,
  mutationSchema,
  syncFingerprint,
  syncStatusSchema,
  workspaceFingerprint,
  workspaceSchema,
  type SyncEvent,
  type Workspace,
  type WorkspaceCheckpoint,
  type WorkspaceRole,
} from "../packages/shared/src/index";
import { type KeyHistorySegment } from "../packages/shared/src/key-history";
import { workspaceRotateSchema } from "../packages/shared/src/requests";
import { deleteAllAccountStores } from "../packages/storage/src/index";
import { syncEvent, syncPullResponse } from "./fixtures/encrypted";
import { jsonBody } from "./fixtures/http";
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

function workspaceSyncResponse(
  path: string,
  init: RequestInit | undefined,
  workspace: Workspace,
  events: SyncEvent[],
) {
  if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
  if (path === "/api/workspaces") return Response.json([workspace]);
  if (path === "/api/sync" && init?.method === "POST") {
    const { item, baseVersion } = v.parse(mutationSchema, jsonBody(init));
    const event = syncEvent(item, baseVersion + 1, events.length + 1);
    events.push(event);
    return Response.json(event);
  }
  return syncPullResponse(path, path.includes(workspace.id) ? events : []);
}

it.for(["rotation pending", "rejoined"] as const)(
  "keeps queued pages and attachments local while %s",
  async (phase) => {
    const created = await newWorkspace(initial.bundle, initial.keys, "Shared");
    const workspace = { ...created, role: "editor" as const, ownerId: crypto.randomUUID() };
    await unlockWorkspaces(initial.keys, initial.bundle, [workspace]);
    const current =
      phase === "rejoined"
        ? await rotateWorkspace(initial.bundle, initial.keys, workspace)
        : { ...workspace, rotationPending: true };
    await currentDb().meta.put({ key: "workspaces", value: [workspace] });
    await switchWorkspace(workspace.id);
    const key = requireValue(initial.keys.get(workspace.id));
    const page = { ...createItem(), title: "Private draft" };
    await save(page);
    const queuedPage = requireValue(await currentDb().items.get(page.id)).item;
    const remote = loadPage(await decryptItem(key, queuedPage), queuedPage.revisionId);
    prepareBody(remote);
    editPage(remote, { ...readPage(remote), tags: ["remote"] });
    const currentKeys = new Map(initial.keys);
    await unlockWorkspaces(currentKeys, initial.bundle, [current]);
    const incoming = await encryptItem(
      requireValue(currentKeys.get(workspace.id)),
      workspace.id,
      current.keyVersion ?? 1,
      page.id,
      snapshotPage(remote),
    );
    remote.doc.destroy();
    const asset = await encryptAttachment(key, workspace.id, 1, new Uint8Array([41, 42]));
    const row = { id: asset.id, asset, uploaded: 0 };
    await currentDb().attachments.put(row);
    const fetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
      if (path === "/api/workspaces") return Response.json([current]);
      if (path === `/api/files/${asset.id}` && init?.method !== "PUT") {
        return Response.json({}, { status: 404 });
      }
      return syncPullResponse(path, path.includes(workspace.id) ? [syncEvent(incoming)] : []);
    });
    vi.stubGlobal("fetch", fetch);
    useVault.setState({ session: testSession() });
    await syncNow();
    expect(useVault.getState().workspaces.find(({ id }) => id === workspace.id)).toMatchObject(
      current,
    );
    const queue = await currentDb().queueByVault(workspace.id);
    expect(queue.map(({ item }) => [item.revisionId, item.keyVersion])).toEqual([
      [queuedPage.revisionId, queuedPage.keyVersion],
    ]);
    expect((await currentDb().conflicts.get(page.id))?.remote.revisionId).toBe(incoming.revisionId);
    expect(await currentDb().attachments.get(asset.id)).toEqual(row);
    expect(fetch.mock.calls.map(([path]) => path)).not.toContain("/api/sync");
    const attachmentCalls = fetch.mock.calls.filter(([path]) => path === `/api/files/${asset.id}`);
    expect(attachmentCalls.length > 0).toBe(phase === "rejoined");
    expect(attachmentCalls.every(([, init]) => (init?.method ?? "GET") === "GET")).toBe(true);
  },
);
const draftLink = (id: string) => ({ type: "link", href: `#page=${id}`, content: "page" });

it("syncs unrelated current drafts while preserving a rejoined member's old drafts", async () => {
  const created = await newWorkspace(initial.bundle, initial.keys, "Shared");
  const workspace = { ...created, role: "editor" as const, ownerId: crypto.randomUUID() };
  await unlockWorkspaces(initial.keys, initial.bundle, [workspace]);
  const current = await rotateWorkspace(initial.bundle, initial.keys, workspace);
  await currentDb().meta.put({ key: "workspaces", value: [workspace] });
  await switchWorkspace(workspace.id);
  const old = { ...createItem(), title: "Old draft" };
  await save(old);
  const oldAsset = await encryptAttachment(
    requireValue(initial.keys.get(workspace.id)),
    workspace.id,
    1,
    new Uint8Array([1]),
  );
  await currentDb().attachments.put({ id: oldAsset.id, asset: oldAsset, uploaded: 0 });
  const events: SyncEvent[] = [];
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    if (path === `/api/files/${oldAsset.id}` && init?.method !== "PUT") {
      return Response.json({}, { status: 404 });
    }
    if (path.startsWith("/api/files/") && init?.method === "PUT") {
      return Response.json({ ok: true });
    }
    return workspaceSyncResponse(path, init, current, events);
  });
  vi.stubGlobal("fetch", fetch);
  useVault.setState({ session: testSession() });
  await syncNow();
  const fresh = { ...createItem(), title: "New draft" };
  await save(fresh);
  await updatePage(old.id, { title: "Still held" });
  const currentKeys = new Map(initial.keys);
  await unlockWorkspaces(currentKeys, initial.bundle, [current]);
  const newAsset = await encryptAttachment(
    requireValue(currentKeys.get(workspace.id)),
    workspace.id,
    current.keyVersion,
    new Uint8Array([2]),
  );
  await currentDb().attachments.put({ id: newAsset.id, asset: newAsset, uploaded: 0 });
  await syncNow();
  expect(events.map(({ item }) => item.id)).toEqual([fresh.id]);
  expect((await currentDb().queueByVault(workspace.id)).map(({ item }) => item.id)).toEqual([
    old.id,
  ]);
  expect((await currentDb().attachments.get(oldAsset.id))?.uploaded).toBe(0);
  expect((await currentDb().attachments.get(newAsset.id))?.uploaded).toBe(1);
});

it("keeps pending attachments when the registered contents differ or the local row changes during recovery", async () => {
  const created = await newWorkspace(initial.bundle, initial.keys, "Shared");
  const workspace = { ...created, role: "editor" as const, ownerId: crypto.randomUUID() };
  await unlockWorkspaces(initial.keys, initial.bundle, [workspace]);
  const oldKey = requireValue(initial.keys.get(workspace.id));
  const bytes = new Uint8Array([1, 2]);
  const asset = await encryptAttachment(oldKey, workspace.id, 1, bytes);
  const row = { id: asset.id, asset, uploaded: 0 };
  const current = await rotateWorkspace(initial.bundle, initial.keys, workspace);
  await unlockWorkspaces(initial.keys, initial.bundle, [current]);
  const key = requireValue(initial.keys.get(workspace.id));
  await currentDb().meta.put({ key: "workspaces", value: [current] });
  await currentDb().attachments.put(row);
  await switchWorkspace(workspace.id);
  const replacement = await encryptAttachment(oldKey, workspace.id, 1, bytes, row.id);
  const different = await encryptAttachment(key, workspace.id, 2, new Uint8Array([1, 3]), row.id);
  let registered = different;
  let changeDuringFetch = false;
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (path === `/api/files/${row.id}`) {
      if (init?.method === "PUT") {
        return Response.json({ error: "IMMUTABLE_FILE" }, { status: 409 });
      }
      if (changeDuringFetch) await currentDb().attachments.update(row.id, { asset: replacement });
      return Response.json(registered);
    }
    return workspaceSyncResponse(path, init, current, []);
  });
  useVault.setState({ session: testSession() });
  await expect(publishHeldWorkspaceDrafts(workspace.id)).rejects.toThrow("添付データの差し替え");
  expect(await currentDb().attachments.get(row.id)).toEqual(row);
  const currentAsset = await encryptAttachment(key, workspace.id, 2, bytes, row.id);
  for (const other of [
    replacement,
    await encryptAttachment(key, workspace.id, 2, bytes),
    { ...currentAsset, vaultId: crypto.randomUUID() },
  ]) {
    registered = other;
    await expect(syncNow()).rejects.toThrow("添付データの差し替え");
    expect(await currentDb().attachments.get(row.id)).toEqual(row);
  }
  registered = currentAsset;
  changeDuringFetch = true;
  await expect(syncNow()).rejects.toThrow("添付が更新されました");
  expect(await currentDb().attachments.get(row.id)).toEqual({ ...row, asset: replacement });

  changeDuringFetch = false;
  registered = different;
  const pending = { ...row, asset: currentAsset };
  await currentDb().attachments.put(pending);
  await expect(syncNow()).rejects.toMatchObject({ status: 409 });
  expect(await currentDb().attachments.get(row.id)).toEqual(pending);
});

it.for([
  "lost acknowledgement",
  "restored backup",
  "another device re-encrypted the file",
] as const)(
  "recovers registered historical attachments after %s without publishing unregistered ones",
  async (source) => {
    const created = await newWorkspace(initial.bundle, initial.keys, "Shared");
    const workspace = { ...created, role: "editor" as const, ownerId: crypto.randomUUID() };
    await unlockWorkspaces(initial.keys, initial.bundle, [workspace]);
    const oldKey = requireValue(initial.keys.get(workspace.id));
    const registered = await encryptAttachment(oldKey, workspace.id, 1, new Uint8Array([1]));
    const unregistered = await encryptAttachment(oldKey, workspace.id, 1, new Uint8Array([2]));
    const page = {
      ...createItem(),
      blocks: [{ type: "paragraph", content: `veylo-file:${registered.id}` }],
    };
    const confirmed = await encryptItem(oldKey, workspace.id, 1, page.id, page);
    const current = await rotateWorkspace(initial.bundle, initial.keys, workspace);
    await currentDb().meta.put({ key: "workspaces", value: [current] });
    await currentDb().apply(syncEvent(confirmed));
    await currentDb().attachments.bulkPut([
      { id: registered.id, asset: registered, uploaded: source === "restored backup" ? 1 : 0 },
      { id: unregistered.id, asset: unregistered, uploaded: 0 },
    ]);
    await switchWorkspace(workspace.id);
    if (source !== "lost acknowledgement") {
      const { text } = await backup(initial.recoveryKey);
      await lockVault();
      closeAccountStore();
      await deleteAllAccountStores();
      useVault.reset({ phase: "setup" });
      await restore(text, initial.recoveryKey);
      await switchWorkspace(workspace.id);
    }
    expect((await currentDb().attachments.get(registered.id))?.uploaded).toBe(0);

    await unlockWorkspaces(initial.keys, initial.bundle, [current]);
    const serverAsset =
      source === "another device re-encrypted the file"
        ? await encryptAttachment(
            requireValue(initial.keys.get(workspace.id)),
            workspace.id,
            2,
            new Uint8Array([1]),
            registered.id,
          )
        : registered;
    await updatePage(page.id, { title: "Current edit" });
    const held = {
      ...createItem(),
      blocks: [{ type: "paragraph", content: `veylo-file:${unregistered.id}` }],
    };
    const fresh = createItem();
    await save(held);
    await save(fresh);
    const events = [syncEvent(confirmed)];
    const uploaded: string[] = [];
    const fetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.startsWith("/api/files/")) {
        if (init?.method === "PUT") {
          uploaded.push(path);
          return Response.json({ ok: true });
        }
        return path === `/api/files/${registered.id}`
          ? Response.json(serverAsset)
          : Response.json({}, { status: 404 });
      }
      return workspaceSyncResponse(path, init, current, events);
    });
    vi.stubGlobal("fetch", fetch);
    useVault.setState({ session: testSession() });
    await syncNow();
    expect(
      events
        .slice(1)
        .map(({ item }) => item.id)
        .toSorted(),
    ).toEqual([page.id, fresh.id].toSorted());
    expect((await currentDb().queueByVault(workspace.id)).map(({ item }) => item.id)).toEqual([
      held.id,
    ]);
    expect(await currentDb().attachments.get(registered.id)).toEqual({
      id: registered.id,
      asset: serverAsset,
      uploaded: 1,
    });
    expect(await currentDb().attachments.get(unregistered.id)).toEqual({
      id: unregistered.id,
      asset: unregistered,
      uploaded: 0,
    });
    expect(uploaded).toEqual([]);
  },
);

it.for(["automatic", "manual"] as const)(
  "recovers intermediate-generation attachments from a restored backup via %s recovery",
  async (mode) => {
    const created = await newWorkspace(initial.bundle, initial.keys, "Shared");
    const workspace = { ...created, role: "editor" as const, ownerId: crypto.randomUUID() };
    await unlockWorkspaces(initial.keys, initial.bundle, [workspace]);
    const oldKey = requireValue(initial.keys.get(workspace.id));
    const bytes = new Uint8Array([1, 2]);
    const asset = await encryptAttachment(oldKey, workspace.id, 1, bytes);
    const row = { id: asset.id, asset, uploaded: 0 };
    const page = {
      ...createItem(),
      blocks: [{ type: "paragraph", content: `veylo-file:${asset.id}` }],
    };
    const intermediate = await rotateWorkspace(initial.bundle, initial.keys, workspace);
    await unlockWorkspaces(initial.keys, initial.bundle, [intermediate]);
    const intermediateKey = requireValue(initial.keys.get(workspace.id));
    const registered = await encryptAttachment(intermediateKey, workspace.id, 2, bytes, asset.id);
    const current = await rotateWorkspace(initial.bundle, initial.keys, intermediate);
    await unlockWorkspaces(initial.keys, initial.bundle, [current]);
    const currentKey = requireValue(initial.keys.get(workspace.id));
    await currentDb().meta.put({ key: "workspaces", value: [current] });
    await currentDb().save(await encryptItem(oldKey, workspace.id, 1, page.id, page));
    await currentDb().attachments.put(row);
    await switchWorkspace(workspace.id);

    const { text } = await backup(initial.recoveryKey);
    await lockVault();
    closeAccountStore();
    await deleteAllAccountStores();
    useVault.reset({ phase: "setup" });
    await restore(text, initial.recoveryKey);
    await switchWorkspace(workspace.id);
    expect(await currentDb().attachments.get(asset.id)).toEqual(row);

    const fresh = createItem();
    await save(fresh);
    const events: SyncEvent[] = [];
    const uploaded: string[] = [];
    let serverAsset = registered;
    vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
      if (path === `/api/files/${asset.id}`) {
        if (init?.method === "PUT") {
          uploaded.push(path);
          return Response.json({ error: "IMMUTABLE_FILE" }, { status: 409 });
        }
        return Response.json(serverAsset);
      }
      return workspaceSyncResponse(path, init, current, events);
    });
    useVault.setState({ session: testSession() });
    const recover = () =>
      mode === "manual" ? publishHeldWorkspaceDrafts(workspace.id) : syncNow();

    for (const invalid of [
      await encryptAttachment(intermediateKey, workspace.id, 2, new Uint8Array([1, 3]), asset.id),
      await encryptAttachment(intermediateKey, workspace.id, 2, bytes),
      { ...registered, vaultId: crypto.randomUUID() },
      await encryptAttachment(currentKey, workspace.id, 4, bytes, asset.id),
    ]) {
      serverAsset = invalid;
      await expect(recover()).rejects.toThrow("添付データの差し替え");
      expect(await currentDb().attachments.get(asset.id)).toEqual(row);
    }
    serverAsset = registered;
    const missingKey = new Map(initial.keys);
    missingKey.delete(`${workspace.id}:2`);
    await expect(recoverRegisteredAttachment(missingKey, row, 3)).rejects.toThrow(
      "鍵の更新が必要です",
    );
    expect(await currentDb().attachments.get(asset.id)).toEqual(row);

    if (mode === "manual") {
      expect(await publishHeldWorkspaceDrafts(workspace.id)).toEqual({
        publishedPages: 1,
        publishedAttachments: 1,
      });
    }
    await syncNow();
    expect(await currentDb().attachments.get(asset.id)).toEqual({
      id: asset.id,
      asset: registered,
      uploaded: 1,
    });
    expect(uploaded).toEqual([]);
    expect(events.map(({ item }) => item.id).toSorted()).toEqual(
      (mode === "manual" ? [page.id, fresh.id] : [fresh.id]).toSorted(),
    );
    expect((await currentDb().queueByVault(workspace.id)).map(({ item }) => item.id)).toEqual(
      mode === "manual" ? [] : [page.id],
    );
  },
);

it("preserves rejoined draft provenance across an authenticated backup and clean restore", async () => {
  const created = await newWorkspace(initial.bundle, initial.keys, "Shared");
  const workspace = { ...created, role: "editor" as const, ownerId: crypto.randomUUID() };
  await unlockWorkspaces(initial.keys, initial.bundle, [workspace]);
  const current = await rotateWorkspace(initial.bundle, initial.keys, workspace);
  await currentDb().meta.put({ key: "workspaces", value: [workspace] });
  await switchWorkspace(workspace.id);
  const old = { ...createItem(), title: "Old offline draft" };
  await save(old);
  const events: SyncEvent[] = [];
  const fetch = vi.fn(async (path: string, init?: RequestInit) =>
    workspaceSyncResponse(path, init, current, events),
  );
  vi.stubGlobal("fetch", fetch);
  useVault.setState({ session: testSession() });
  await syncNow();
  await updatePage(old.id, { title: "Edited after rejoining" });
  const queued = requireValue((await currentDb().queueByVault(workspace.id))[0]);
  expect(queued.item.keyVersion).toBe(current.keyVersion);
  expect((await currentDb().revisions.get(queued.id))?.draftKeyVersion).toBe(1);
  const { text } = await backup(initial.recoveryKey);
  const data = v.parse(backupSchema, JSON.parse(text));
  expect(data.pendingPages?.find(({ id }) => id === queued.id)?.draftKeyVersion).toBe(1);

  await lockVault();
  closeAccountStore();
  await deleteAllAccountStores();
  useVault.reset({ phase: "setup" });
  await restore(text, initial.recoveryKey);
  await switchWorkspace(workspace.id);
  expect((await currentDb().revisions.get(queued.id))?.draftKeyVersion).toBe(1);
  expect(await currentDb().revisions.where("itemId").equals(old.id).count()).toBe(1);
  await updatePage(old.id, { title: "Edited on the restored device" });
  const fresh = { ...createItem(), title: "New device draft" };
  await save(fresh);
  useVault.setState({ session: testSession() });
  await syncNow();
  expect(events.map(({ item }) => item.id)).toEqual([fresh.id]);
  expect((await currentDb().queueByVault(workspace.id)).map(({ item }) => item.id)).toEqual([
    old.id,
  ]);
});

it.for(["committed", "uncommitted", "disconnected"] as const)(
  "only opens a workspace confirmed after a lost creation response: %s",
  async (outcome) => {
    const personal = useVault.getState().workspaceId;
    let attempted: v.InferOutput<typeof workspaceSchema> | undefined;
    const fetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === "/api/workspaces" && init?.method === "POST") {
        attempted = v.parse(workspaceSchema, jsonBody(init));
        if (outcome === "disconnected") await disconnect();
        if (outcome === "committed") throw new DOMException("response timed out", "TimeoutError");
        throw new TypeError("response lost");
      }
      if (path === "/api/workspaces") {
        return Response.json(outcome !== "uncommitted" && attempted ? [attempted] : []);
      }
      if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
      return Response.json({ events: [], cursor: 0, more: false });
    });
    vi.stubGlobal("fetch", fetch);
    useVault.setState({ session: testSession() });
    if (outcome === "committed") {
      await createWorkspace("Confirmed team");
      expect(useVault.getState().workspaceId).toBe(requireValue(attempted).id);
    } else {
      await expect(createWorkspace("Unconfirmed team")).rejects.toThrow(
        outcome === "disconnected" ? "クラウドセッションが切り替わりました" : "response lost",
      );
      expect(useVault.getState().workspaceId).toBe(personal);
      expect(useVault.getState().workspaces.map((w) => w.id)).toEqual([personal]);
    }
    expect(
      fetch.mock.calls.filter(
        ([path, init]) => path === "/api/workspaces" && init?.method === "POST",
      ),
    ).toHaveLength(1);
  },
);
it("downloads the confirmed version after a downgrade while preserving the unsent edit", async () => {
  const workspace = await newWorkspace(initial.bundle, initial.keys, "Team");
  await unlockWorkspaces(initial.keys, initial.bundle, [workspace]);
  await currentDb().meta.put({ key: "workspaces", value: [{ ...workspace, role: "editor" }] });
  const page = { ...createItem(), title: "Confirmed" };
  const key = requireValue(initial.keys.get(workspace.id));
  const confirmed = await encryptItem(key, workspace.id, 1, page.id, page);
  await currentDb().apply({
    item: confirmed,
    mutationId: confirmed.revisionId,
    version: 1,
    cursor: 1,
  });
  await switchWorkspace(workspace.id);
  await updatePage(page.id, { title: "Unsent edit" });
  const queued = await currentDb().queue.toArray();
  expect(queued).toHaveLength(1);
  const latest = await encryptItem(key, workspace.id, 1, page.id, {
    ...page,
    title: "Latest remote",
  });
  const event = { item: latest, mutationId: latest.revisionId, version: 2, cursor: 2 };
  const fetch = vi.fn(async (input: string) => {
    if (input === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
    if (input === "/api/workspaces") return Response.json([{ ...workspace, role: "viewer" }]);
    return Response.json({ events: [event], cursor: 2, more: false });
  });
  vi.stubGlobal("fetch", fetch);
  useVault.setState({ session: testSession() });
  await syncNow();
  expect(useVault.getState().items[0]?.title).toBe("Latest remote");
  expect(await currentDb().queue.toArray()).toEqual(queued);
  expect(
    fetch.mock.calls.some(([path]) => path === "/api/sync" || path.startsWith("/api/files/")),
  ).toBe(false);
  await expect(async () => updatePage(page.id, { title: "Another edit" })).rejects.toThrow(
    "閲覧のみ",
  );
});
it("returns to personal notes when the last shared workspace has an unreadable note", async () => {
  const personal = requireValue(useVault.getState().workspaceId);
  const item = { ...createItem(), title: "Personal notes" };
  await save(item);
  const broken = await newWorkspace(initial.bundle, initial.keys, "Broken team");
  const healthy = await newWorkspace(initial.bundle, initial.keys, "Healthy team");
  await currentDb().meta.put({ key: "workspaces", value: [broken, healthy] });
  await switchWorkspace(broken.id);
  await save({ ...createItem(), id: "00000000-0000-4000-8000-000000000001" });
  const unreadable = { ...createItem(), id: "ffffffff-ffff-4fff-8fff-ffffffffffff" };
  const badItem = await encryptItem(
    requireValue(initial.keys.get(personal)),
    broken.id,
    1,
    unreadable.id,
    unreadable,
  );
  await currentDb().apply({
    item: badItem,
    mutationId: badItem.revisionId,
    version: 1,
    cursor: 1,
  });
  await lockVault();
  await openVault(initial.recoveryKey);
  expect(useVault.getState()).toMatchObject({
    phase: "open",
    workspaceId: personal,
    items: [item],
    selected: item.id,
  });
  expect(useVault.getState().error).toContain("個人ワークスペースを開きました");
  expect(useVault.getState().workspaces.find((w) => w.id === broken.id)?.name).toBe("Broken team");
  expect((await currentDb().meta.get("workspaceId"))?.value).toBe(personal);
  expect((await currentDb().items.get(badItem.id))?.item).toEqual(badItem);
  expect((await currentDb().revisions.get(badItem.revisionId))?.item).toEqual(badItem);
  expect(await currentDb().queue.where("item.id").equals(badItem.id).count()).toBe(0);
  await updatePage(item.id, { title: "Still editable" });
  expect((await currentDb().items.get(item.id))?.item.vaultId).toBe(personal);
  await lockVault();
  await openVault(initial.recoveryKey);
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
});
it("stays locked and clears shared notes when the personal fallback also cannot be read", async () => {
  const personal = requireValue(useVault.getState().workspaceId);
  const item = createItem();
  await save(item);
  const row = requireValue(await currentDb().items.get(item.id));
  await currentDb().items.put({
    ...row,
    item: { ...row.item, content: { ...row.item.content, data: "AAAA" } },
  });
  const shared = await newWorkspace(initial.bundle, initial.keys, "Team");
  await currentDb().meta.put({ key: "workspaces", value: [shared] });
  await switchWorkspace(shared.id);
  const sharedItem = createItem();
  await save(sharedItem);
  const unreadable = createItem();
  const badItem = await encryptItem(
    requireValue(initial.keys.get(personal)),
    shared.id,
    1,
    unreadable.id,
    unreadable,
  );
  await currentDb().apply({ item: badItem, mutationId: badItem.revisionId, version: 1, cursor: 1 });
  await lockVault();
  await expect(openVault(initial.recoveryKey)).rejects.toThrow();
  expect(useVault.getState()).toMatchObject({
    phase: "locked",
    items: [],
    selected: null,
    workspaces: [],
    workspaceId: null,
  });
  await currentDb().items.delete(item.id);
  await currentDb().items.delete(badItem.id);
  await openVault(initial.recoveryKey);
  await switchWorkspace(shared.id);
  expect(useVault.getState().items).toEqual([sharedItem]);
});
it("opens personal and healthy shared notes when a cached shared name cannot be decrypted", async () => {
  const personal = requireValue(useVault.getState().workspaceId);
  const item = { ...createItem(), title: "Personal notes" };
  await save(item);
  const broken = await newWorkspace(initial.bundle, initial.keys, "Broken team");
  const healthy = await newWorkspace(initial.bundle, initial.keys, "Healthy team");
  broken.metadata = await encryptWorkspaceName(
    requireValue(initial.keys.get(personal)),
    broken.id,
    "Wrong key",
  );
  await currentDb().meta.put({ key: "workspaces", value: [broken, healthy] });
  await lockVault();
  await openVault(initial.recoveryKey);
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
  await openVault(initial.recoveryKey);
  expect(useVault.getState().items).toEqual([sharedItem]);
  await switchWorkspace(personal);
  expect(useVault.getState().items).toEqual([item]);
});
it("keeps authenticated cached names through bad cloud metadata and accepts repaired names", async () => {
  const personal = requireValue(useVault.getState().workspaceId);
  const workspace = await newWorkspace(initial.bundle, initial.keys, "Last good name");
  const healthy = await newWorkspace(initial.bundle, initial.keys, "Healthy team");
  await unlockWorkspaces(initial.keys, initial.bundle, [workspace]);
  await currentDb().meta.put({ key: "workspaces", value: [workspace, healthy] });
  const badMetadata = await encryptWorkspaceName(
    requireValue(initial.keys.get(personal)),
    workspace.id,
    "Wrong key",
  );
  const healthyMetadata = await encryptWorkspaceName(
    requireValue(initial.keys.get(personal)),
    personal,
    "Personal name",
  );
  let remote = [
    { ...workspace, metadata: badMetadata },
    healthy,
    { id: personal, ownerId: initial.bundle.id, metadata: healthyMetadata },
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
  useVault.setState({ session: testSession() });
  await syncNow();
  expect(useVault.getState().workspaces.find((w) => w.id === workspace.id)).toMatchObject({
    name: "Last good name",
    metadata: workspace.metadata,
  });
  expect(useVault.getState().workspaces.find((w) => w.id === personal)?.name).toBe("Personal name");
  expect(useVault.getState()).toMatchObject({ phase: "open", syncStatus: "同期済み" });
  const cached = v.parse(
    v.array(workspaceSchema),
    requireValue(await currentDb().meta.get("workspaces")).value,
  );
  expect(cached).toEqual([workspace, healthy, remote[2]]);
  expect(JSON.stringify(cached)).not.toContain("Last good name");
  await lockVault();
  await openVault(initial.recoveryKey);
  expect(useVault.getState().workspaces.find((w) => w.id === workspace.id)?.name).toBe(
    "Last good name",
  );
  remote = [
    {
      ...workspace,
      metadata: await encryptWorkspaceName(
        requireValue(initial.keys.get(workspace.id)),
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
  expect(requireValue(await currentDb().meta.get("workspaces")).value).toEqual(remote);
});
it("does not replace cached workspace names with unverified cloud metadata while locked", async () => {
  const workspace = await newWorkspace(initial.bundle, initial.keys, "Last good name");
  await currentDb().meta.put({ key: "workspaces", value: [workspace] });
  await lockVault();
  const badMetadata = await encryptWorkspaceName(
    requireValue(initial.keys.get(initial.bundle.vaults[0].id)),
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
  useVault.setState({ session: testSession() });
  await syncNow();
  expect(requireValue(await currentDb().meta.get("workspaces")).value).toEqual([workspace]);
  await openVault(initial.recoveryKey);
  expect(useVault.getState().workspaces.find((w) => w.id === workspace.id)?.name).toBe(
    "Last good name",
  );
});
it("rejects pasted invitation links outside the invitation URL format before sending a request", async () => {
  const code = `${crypto.randomUUID()}.${"a".repeat(43)}.${"b".repeat(43)}`;
  const fetch = mockApi(() => ({}));
  useVault.setState({ session: testSession() });
  const invalid = [
    `https://example.invalid/#invite=${code}`,
    `${location.origin}/?invite=${code}`,
    `${location.origin}/pages/#invite=${code}`,
    `${location.origin}/#invite=${code}.extra`,
  ];
  for (const link of invalid) {
    await expect(joinWorkspace(link)).rejects.toThrow("招待リンクまたはコードが不正です");
  }
  expect(fetch).not.toHaveBeenCalled();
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
    keyVersion: 1,
    metadata: initial.bundle.vaults[0].master,
    encryptedKey,
  }));
  useVault.setState({ session: testSession() });
  await expect(
    joinWorkspace(`${location.origin}/#invite=${id}.${token}.${secret}`),
  ).rejects.toThrow();
  expect(fetch.mock.calls.map(([path]) => path)).toEqual(["/api/workspaces/invitations/preview"]);
  expect(useVault.getState().workspaces).toHaveLength(1);
});

it("retries an interrupted segmented invitation and opens its old draft after locking offline", async () => {
  const owner = await setupVault(generateRecoveryKey());
  const id = crypto.randomUUID();
  const vaultId = crypto.randomUUID();
  const raw = crypto.getRandomValues(new Uint8Array(32 * 101));
  const legacy = {
    id: vaultId,
    ownerId: owner.bundle.id,
    keyVersion: 101,
    metadata: null,
    access: await wrapWorkspaceKey(owner.bundle, owner.keys, vaultId, raw),
  };
  raw.fill(0);
  owner.vakBytes.fill(0);
  await unlockWorkspaces(owner.keys, owner.bundle, [legacy]);
  const page = { ...createItem(), title: "Old offline workspace draft" };
  const saved = await encryptItem(
    itemKey(owner.keys, { vaultId, keyVersion: 1 }),
    vaultId,
    1,
    page.id,
    page,
  );
  await currentDb().save(saved);
  const outbox = await currentDb().queue.toArray();
  const migrated = await rotateWorkspace(owner.bundle, owner.keys, legacy);
  const predecessor = requireValue(migrated.history);
  await unlockWorkspaces(owner.keys, owner.bundle, [migrated]);
  const current = await rotateWorkspace(owner.bundle, owner.keys, migrated);
  const token = encode(crypto.getRandomValues(new Uint8Array(32)));
  const secret = encode(crypto.getRandomValues(new Uint8Array(32)));
  const vmk = await workspaceKeyBytes(owner.keys, owner.bundle, current);
  const encryptedKey = await encryptWorkspaceInvitation(vmk, vaultId, id, secret, current.history);
  vmk.fill(0);
  owner.keys.clear();
  const preview = { ...current, role: "editor", encryptedKey };
  const code = `${location.origin}/#invite=${id}.${token}.${secret}`;
  let interrupted = true;
  let published = false;
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    if (path === "/api/workspaces/invitations/preview") return Response.json(preview);
    if (path === "/api/workspaces/invitations/history") {
      if (interrupted) throw new TypeError("history transfer interrupted");
      return Response.json([predecessor]);
    }
    if (path === "/api/workspaces/join") {
      expect(jsonBody(init)).toMatchObject({
        id,
        token,
        keyVersion: 103,
        historyDigest: current.history?.head.digest,
      });
      published = true;
      return Response.json({ ok: true });
    }
    if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
    if (path === "/api/workspaces") {
      return Response.json((await currentDb().meta.get("workspaces"))?.value ?? []);
    }
    return Response.json({ events: [], cursor: 0, more: false });
  });
  vi.stubGlobal("fetch", fetch);
  useVault.setState({ session: testSession() });
  await expect(joinWorkspace(code)).rejects.toThrow("history transfer interrupted");
  expect(published).toBe(false);
  expect(await currentDb().queue.toArray()).toEqual(outbox);
  interrupted = false;
  await joinWorkspace(code);
  expect(published).toBe(true);
  expect(useVault.getState().workspaceId).toBe(vaultId);
  expect(useVault.getState().items.map(({ title }) => title)).toContain(page.title);
  const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  try {
    await lockVault();
    await openVault(initial.recoveryKey);
    expect(useVault.getState().items.map(({ title }) => title)).toContain(page.title);
  } finally {
    online.mockRestore();
  }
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
  expect(JSON.stringify(await currentDb().items.toArray())).not.toContain("secret body");
  await lockVault();
  expect(useVault.getState()).toMatchObject({ phase: "locked", items: [], selected: null });
  await openVault(initial.recoveryKey);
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
  expect(await currentDb().revisions.count()).toBe(1);
});

it("clears workspaceNamePending on online personal workspace rename so fetchWorkspaces keeps the latest name", async () => {
  const personalId = requireValue(useVault.getState().workspaceId);
  const onlineSpy = vi.spyOn(navigator, "onLine", "get");
  try {
    onlineSpy.mockReturnValue(false);
    await renameWorkspace("Offline Name");
    expect(await currentDb().meta.get("workspaceNamePending")).toBeDefined();

    onlineSpy.mockReturnValue(true);
    let serverMetadata: unknown = null;
    const putMetadata: unknown[] = [];
    const fetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === `/api/workspaces/${personalId}` && init?.method === "PUT") {
        if (typeof init.body !== "string") throw new Error("expected string body");
        const body = v.parse(v.object({ metadata: v.unknown() }), JSON.parse(init.body));
        serverMetadata = body.metadata;
        putMetadata.push(body.metadata);
        return Response.json({ ok: true });
      }
      if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
      if (path === "/api/workspaces") {
        return Response.json([
          { id: personalId, ownerId: initial.bundle.id, metadata: serverMetadata },
        ]);
      }
      return Response.json({ events: [], cursor: 0, more: false });
    });
    vi.stubGlobal("fetch", fetch);
    useVault.setState({ session: testSession() });

    await renameWorkspace("Online Name");
    expect(await currentDb().meta.get("workspaceNamePending")).toBeUndefined();
    expect(putMetadata).toHaveLength(1);

    await syncNow();
    expect(putMetadata).toHaveLength(1);
    expect(useVault.getState().workspaces.find((w) => w.id === personalId)?.name).toBe(
      "Online Name",
    );
  } finally {
    onlineSpy.mockRestore();
  }
});

it.for([false, true])(
  "rolls back failed offline renames on reconnect (prior pending name: %s)",
  async (prior) => {
    const db = currentDb();
    const [notes] = initial.bundle.vaults;
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    try {
      if (prior) await renameWorkspace("Stable offline name");
      const beforePending = await db.meta.get("workspaceNamePending");
      const beforeList = await db.meta.get("workspaces");
      const originalPut = db.meta.put.bind(db.meta);
      const put = vi.spyOn(db.meta, "put").mockImplementation((entry) => {
        if (entry.key === "workspaces") throw new Error("cached workspace write failed");
        return originalPut(entry);
      });
      try {
        await expect(renameWorkspace("Failed offline name")).rejects.toThrow(
          "cached workspace write failed",
        );
      } finally {
        put.mockRestore();
      }
      expect(await db.meta.get("workspaceNamePending")).toEqual(beforePending);
      expect(await db.meta.get("workspaces")).toEqual(beforeList);
      online.mockReturnValue(true);
      let workspace = v.parse(workspaceSchema, {
        id: notes.id,
        ownerId: initial.bundle.id,
        metadata: null,
      });
      const sent: string[] = [];
      mockApi((path, body, method) => {
        if (path === "/api/keys") return { bundle: initial.bundle, version: 1 };
        if (path === "/api/workspaces") return [workspace];
        if (path.startsWith("/api/sync?")) return { events: [], cursor: 0, more: false };
        if (path === `/api/workspaces/${notes.id}` && method === "PUT") {
          workspace = v.parse(workspaceSchema, { ...workspace, metadata: body?.metadata });
          sent.push(path);
        }
        return {};
      });
      useVault.setState({ session: testSession() });
      await syncNow();
      expect(sent).toHaveLength(prior ? 1 : 0);
      if (prior) {
        expect(
          await decryptWorkspaceName(requireValue(initial.keys.get(notes.id)), workspace),
        ).toBe("Stable offline name");
      }
    } finally {
      online.mockRestore();
    }
  },
);

it("publishes a personal name saved offline under the current generation after rotation", async () => {
  await renameWorkspace("Offline name before rotation");
  const [notes] = initial.bundle.vaults;
  const rotated = await rotateVaultWithNewAccessKey(initial.bundle, notes.id, initial.recoveryKey);
  rotated.vakBytes.fill(0);
  await lockVault();
  await currentDb().meta.put({ key: "bundle", value: rotated.bundle });
  await openVault(initial.recoveryKey);
  const currentKeys = await unlock(rotated.bundle, initial.recoveryKey);
  let workspace = {
    id: notes.id,
    ownerId: rotated.bundle.id,
    metadata: null as v.InferOutput<typeof workspaceSchema>["metadata"],
  };
  const fetch = mockApi((path, body, method) => {
    if (path === "/api/keys") return { bundle: rotated.bundle, version: 1 };
    if (path === "/api/workspaces") return [workspace];
    if (path.startsWith("/api/sync?")) return { events: [], cursor: 0, more: false };
    if (path === `/api/workspaces/${notes.id}` && method === "PUT") {
      expect(body?.keyVersion).toBe(2);
      workspace = v.parse(workspaceSchema, { ...workspace, metadata: body?.metadata });
    }
    return {};
  });
  useVault.setState({ session: testSession() });
  await syncNow();
  expect(
    fetch.mock.calls.some(
      ([path, init]) => path === `/api/workspaces/${notes.id}` && init?.method === "PUT",
    ),
  ).toBe(true);
  expect(await decryptWorkspaceName(requireValue(currentKeys.get(notes.id)), workspace)).toBe(
    "Offline name before rotation",
  );
  await expect(
    decryptWorkspaceName(requireValue(initial.keys.get(notes.id)), workspace),
  ).rejects.toThrow();
  expect(await currentDb().meta.get("workspaceNamePending")).toBeUndefined();
});

it("recovers held workspace drafts to personal vault and publishes re-encrypted drafts", async () => {
  const created = await newWorkspace(initial.bundle, initial.keys, "Team drafts");
  const ownerId = crypto.randomUUID();
  const membershipId = crypto.randomUUID();
  const baseWorkspace = {
    ...created,
    ownerId,
    role: "editor" as const,
    membershipId,
    joinedKeyVersion: 1,
    access: await wrapWorkspaceKey(
      initial.bundle,
      initial.keys,
      created.id,
      await workspaceKeyBytes(initial.keys, initial.bundle, created),
      undefined,
      membershipId,
    ),
  };
  await unlockWorkspaces(initial.keys, initial.bundle, [baseWorkspace]);
  const v1Key = requireValue(initial.keys.get(created.id));
  const oldAsset = await encryptAttachment(v1Key, created.id, 1, new Uint8Array([9, 8, 7]));
  const ackLostAsset = await encryptAttachment(v1Key, created.id, 1, new Uint8Array([5, 6]));
  const sharedAsset = await encryptAttachment(v1Key, created.id, 1, new Uint8Array([3, 2]));
  const heldPage = {
    ...createItem(),
    title: "Held draft page",
    blocks: [
      {
        type: "paragraph",
        content: `veylo-file:${oldAsset.id} #file=${ackLostAsset.id} #file=${sharedAsset.id}`,
      },
    ],
  };
  const ancestor = loadPage(heldPage, crypto.randomUUID());
  const otherDevice = loadPage(snapshotPage(ancestor), crypto.randomUUID());
  editPage(otherDevice, { ...heldPage, tags: ["from other device"] }, heldPage);
  const v1Item = await encryptItem(v1Key, created.id, 1, heldPage.id, snapshotPage(ancestor));
  editPage(ancestor, { ...heldPage, title: "Newer local edit" }, heldPage);
  const newer = await encryptItem(v1Key, created.id, 1, heldPage.id, snapshotPage(ancestor));
  ancestor.doc.destroy();
  await currentDb().attachments.put({ id: ackLostAsset.id, asset: ackLostAsset, uploaded: 0 });
  await currentDb().attachments.put({ id: sharedAsset.id, asset: sharedAsset, uploaded: 0 });
  await currentDb().attachments.put({ id: oldAsset.id, asset: oldAsset, uploaded: 0 });
  await currentDb().save(v1Item);

  // Rejoined at keyVersion 2 -> v1 draft + attachment become held.
  const rotated = await rotateWorkspace(initial.bundle, initial.keys, baseWorkspace);
  const newMembership = crypto.randomUUID();
  const rejoined: Workspace = {
    ...rotated,
    role: "editor",
    membershipId: newMembership,
    joinedKeyVersion: 2,
    access: await wrapWorkspaceKey(
      initial.bundle,
      initial.keys,
      created.id,
      await workspaceKeyBytes(initial.keys, initial.bundle, rotated),
      rotated.history,
      newMembership,
    ),
  };
  await currentDb().meta.put({ key: "workspaces", value: [rejoined] });
  await lockVault();
  await openVault(initial.recoveryKey);
  const list = await listHeldWorkspaceDrafts();
  expect(list).toHaveLength(1);
  expect(list[0]).toMatchObject({
    workspaceId: created.id,
    workspaceName: "Team drafts",
    revoked: false,
    canPublish: true,
    draftCount: 1,
    attachmentCount: 3,
    pages: [{ id: heldPage.id, title: "Held draft page" }],
  });

  await unlockWorkspaces(initial.keys, initial.bundle, [rejoined]);
  const registeredAsset = await encryptAttachment(
    requireValue(initial.keys.get(created.id)),
    created.id,
    2,
    new Uint8Array([3, 2]),
    sharedAsset.id,
  );
  const concurrentAsset = await encryptAttachment(
    requireValue(initial.keys.get(created.id)),
    created.id,
    2,
    new Uint8Array([9, 8, 7]),
    oldAsset.id,
  );
  const publishedEvents: SyncEvent[] = [];
  const uploadedFiles: string[] = [];
  const registeredFiles = new Map(
    [ackLostAsset, registeredAsset].map((file) => [`/api/files/${file.id}`, file]),
  );
  let editDuringRecovery = true;
  let revoked = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      if (path.startsWith("/api/files/") && init?.method === "PUT") {
        uploadedFiles.push(path);
        return Response.json({ error: "IMMUTABLE_FILE" }, { status: 409 });
      }
      if (path.startsWith("/api/files/")) {
        const registered = registeredFiles.get(path);
        if (registered) return Response.json(registered);
        if (uploadedFiles.includes(path)) return Response.json(concurrentAsset);
        if (editDuringRecovery) {
          editDuringRecovery = false;
          await currentDb().save(newer);
        }
        return Response.json({}, { status: 404 });
      }
      if (revoked && path === "/api/workspaces") return Response.json([]);
      return workspaceSyncResponse(path, init, rejoined, publishedEvents);
    }),
  );
  useVault.setState({ session: testSession() });
  await expect(publishHeldWorkspaceDrafts(created.id)).rejects.toThrow("下書きが更新されました");
  expect((await currentDb().queueByVault(created.id)).map(({ id }) => id)).toEqual([
    newer.revisionId,
  ]);
  expect(await currentDb().attachments.get(ackLostAsset.id)).toMatchObject({
    uploaded: 0,
    asset: ackLostAsset,
  });
  const deleted = createItem();
  await currentDb().save(await encryptItem(v1Key, created.id, 1, deleted.id, deleted, true));

  expect(await publishHeldWorkspaceDrafts(created.id)).toEqual({
    publishedPages: 2,
    publishedAttachments: 3,
  });
  await syncNow();
  expect(publishedEvents).toHaveLength(2);
  await unlockWorkspaces(initial.keys, initial.bundle, [rejoined]);
  const event = requireValue(publishedEvents.find(({ item }) => item.id === heldPage.id));
  const value = await decryptItem(itemKey(initial.keys, event.item), event.item);
  const published = loadPage(value, event.item.revisionId);
  expect(published.base).toBe(otherDevice.base);
  expect(mergePage(published, otherDevice)).toBe(true);
  expect(readPage(published)).toMatchObject({
    title: "Newer local edit",
    tags: ["from other device"],
  });
  published.doc.destroy();
  otherDevice.doc.destroy();
  const tombstone = requireValue(publishedEvents.find(({ item }) => item.id === deleted.id)).item;
  const deletedPage = loadPage(
    await decryptItem(itemKey(initial.keys, tombstone), tombstone),
    tombstone.revisionId,
  );
  expect(tombstone.deleted).toBe(true);
  expect(pageDeleted(deletedPage)).toBe(true);
  deletedPage.doc.destroy();
  expect(await currentDb().attachments.get(ackLostAsset.id)).toMatchObject({
    uploaded: 1,
    asset: ackLostAsset,
  });
  expect(uploadedFiles).toEqual([`/api/files/${oldAsset.id}`]);
  expect(await currentDb().attachments.get(sharedAsset.id)).toMatchObject({
    uploaded: 1,
    asset: registeredAsset,
  });
  expect(await currentDb().attachments.get(oldAsset.id)).toMatchObject({
    uploaded: 1,
    asset: concurrentAsset,
  });
  expect(await listHeldWorkspaceDrafts()).toEqual([]);

  // 2) Test copyHeldWorkspaceDraftsToPersonal when revoked.
  await unlockWorkspaces(initial.keys, initial.bundle, [rejoined]);
  const revokedAsset = await encryptAttachment(
    requireValue(initial.keys.get(created.id)),
    created.id,
    2,
    new Uint8Array([3, 4]),
  );
  const parent = createItem();
  const child = createItem();
  const removedPage = createItem();
  const literal = `#page=${child.id}`;
  const unchanged = [
    { type: "paragraph", content: literal },
    { type: "codeBlock", content: [{ type: "text", text: literal, styles: {} }] },
    {
      type: "paragraph",
      content: [
        { ...draftLink(child.id), href: `https://example.org/${literal}` },
        { ...draftLink(child.id), href: `${literal}-suffix` },
        { type: "link", content: "missing href" },
        draftLink(removedPage.id),
        draftLink(crypto.randomUUID()),
      ],
    },
  ];
  const revokedPage = {
    ...parent,
    title: "Revoked held draft",
    blocks: [
      { type: "paragraph", content: `veylo-file:${revokedAsset.id} #file=${ackLostAsset.id}` },
      {
        type: "paragraph",
        children: [{ type: "paragraph", content: [draftLink(child.id), draftLink(parent.id)] }],
      },
      ...unchanged,
    ],
  };
  const childPage = {
    ...child,
    parentId: parent.id,
    title: "Held child",
    blocks: [{ type: "paragraph", content: [draftLink(parent.id)] }],
  };
  await currentDb().attachments.put({ id: revokedAsset.id, asset: revokedAsset, uploaded: 0 });
  for (const page of [revokedPage, childPage, removedPage]) {
    await currentDb().save(
      await encryptItem(
        requireValue(initial.keys.get(created.id)),
        created.id,
        2,
        page.id,
        page,
        page === removedPage,
      ),
    );
  }
  const sourceQueue = await currentDb().queueByVault(created.id);
  revoked = true;
  await currentDb().meta.put({ key: "workspaces", value: [{ ...rejoined, revoked: true }] });
  const personalId = initial.bundle.vaults[0].id;
  await switchWorkspace(personalId);
  expect(await copyHeldWorkspaceDraftsToPersonal(created.id)).toEqual({
    copiedPages: 2,
    copiedAttachments: 2,
  });
  expect(await listHeldWorkspaceDrafts()).toMatchObject([{ revoked: true, draftCount: 3 }]);
  expect(await currentDb().queueByVault(created.id)).toEqual(sourceQueue);
  const personal = requireValue(
    useVault.getState().items.find((item) => item.title === revokedPage.title),
  );
  const copiedChild = requireValue(
    useVault.getState().items.find((item) => item.title === childPage.title),
  );
  expect(personal.id).not.toBe(parent.id);
  expect(copiedChild.id).not.toBe(child.id);
  expect(copiedChild.parentId).toBe(personal.id);
  expect(personal.blocks.slice(1)).toEqual([
    {
      type: "paragraph",
      children: [
        { type: "paragraph", content: [draftLink(copiedChild.id), draftLink(personal.id)] },
      ],
    },
    ...unchanged,
  ]);
  expect(copiedChild.blocks).toEqual([{ type: "paragraph", content: [draftLink(personal.id)] }]);
  const content = JSON.stringify(personal.blocks);
  expect(content).not.toContain(ackLostAsset.id);
  expect(content).not.toContain(revokedAsset.id);
  const ref = requireValue(/#file=([0-9a-f-]{36})/.exec(content)?.[1]);
  const copiedAsset = requireValue(await currentDb().attachments.get(ref)).asset;
  expect(copiedAsset.vaultId).toBe(personalId);
  expect(await decryptAttachment(initial.keys, copiedAsset)).toEqual(new Uint8Array([5, 6]));
});

it("rotates shared keys idempotently with WebAuthn and verifies workspace device codes", async () => {
  await authenticator.register({
    rp: { id: window.location.hostname, name: "Veylo" },
    user: { id: encode(new TextEncoder().encode("owner")), name: "owner", displayName: "owner" },
    challenge: encode(crypto.getRandomValues(new Uint8Array(16))),
    pubKeyCredParams: [{ type: "public-key", alg: -7 }],
  });
  const ownerDeviceId = crypto.randomUUID();
  const ownerDevice = await generateDeviceKeyPair(ownerDeviceId);
  await commitDeviceIdentity(currentDb(), ownerDevice);
  const member = await setupVault(generateRecoveryKey());
  const memberDevice = await generateDeviceKeyPair(crypto.randomUUID());
  const secondMemberDevice = await generateDeviceKeyPair(crypto.randomUUID());
  const created = await newWorkspace(initial.bundle, initial.keys, "Distributed Vault");
  const membershipB = crypto.randomUUID();
  const membershipC = crypto.randomUUID();
  const ownerMembershipId = crypto.randomUUID();
  const ownRecipient = {
    membershipId: ownerMembershipId,
    userId: initial.bundle.id,
    role: "editor" as const,
    deviceId: ownerDeviceId,
    keyFingerprint: ownerDevice.fingerprint,
    signPublicKey: ownerDevice.signPublicKey,
    encryptPublicKey: ownerDevice.encryptPublicKey,
  };
  const recipientB = {
    membershipId: membershipB,
    userId: member.bundle.id,
    role: "editor" as const,
    deviceId: memberDevice.deviceId,
    keyFingerprint: memberDevice.fingerprint,
    signPublicKey: memberDevice.signPublicKey,
    encryptPublicKey: memberDevice.encryptPublicKey,
  };
  await currentDb().meta.put({ key: "workspaces", value: [{ ...created, rotationPending: true }] });
  await lockVault();
  await openVault(initial.recoveryKey);
  await switchWorkspace(created.id);

  const postedRotations: v.InferOutput<typeof workspaceRotateSchema>[] = [];
  let failOnce = true;
  let loseAck = false;
  let removed = false;
  let memberBActive = true;
  let secondDeviceActive = true;
  let memberRole: WorkspaceRole = "editor";
  let conflictOnce = false;
  const markRemoved = (ids: string[]) => {
    removed = true;
    if (ids.includes(membershipB)) memberBActive = false;
  };
  let presentedMembershipB = membershipB;
  let ownerGrant: unknown;
  let substituteGrant: unknown;
  const segments = new Map<number, unknown>();
  const grantResponse = () => Response.json({ grant: substituteGrant ?? ownerGrant });
  let remoteList: Workspace[] = [{ ...created, rotationPending: true }];
  const routeResponses = new Map<string, () => Response>([
    [`GET /api/workspaces`, () => Response.json(remoteList)],
    ["GET /api/workspaces/recovery", () => Response.json([])],
    ["GET /api/keys", () => Response.json({ bundle: initial.bundle, version: 1 })],
    [
      `GET /api/workspaces/${created.id}/members`,
      () =>
        Response.json([
          ...(memberBActive
            ? [{ id: presentedMembershipB, userId: member.bundle.id, role: memberRole }]
            : []),
          ...(removed ? [] : [{ id: membershipC, userId: crypto.randomUUID(), role: "viewer" }]),
        ]),
    ],
    [
      `GET /api/workspaces/${created.id}/recipients`,
      () =>
        Response.json([
          ownRecipient,
          ...(memberBActive
            ? [{ ...recipientB, membershipId: presentedMembershipB, role: memberRole }]
            : []),
          ...(memberBActive && secondDeviceActive
            ? [
                {
                  ...recipientB,
                  membershipId: presentedMembershipB,
                  role: memberRole,
                  deviceId: secondMemberDevice.deviceId,
                  keyFingerprint: secondMemberDevice.fingerprint,
                  signPublicKey: secondMemberDevice.signPublicKey,
                  encryptPublicKey: secondMemberDevice.encryptPublicKey,
                },
              ]
            : []),
        ]),
    ],
    [
      `POST /api/workspaces/${created.id}/grant/options`,
      () => Response.json({ challenge: "wg", deviceId: ownerDeviceId }),
    ],
    [`POST /api/workspaces/${created.id}/grant`, grantResponse],
    [
      `POST /api/auth/reauth/options`,
      () =>
        Response.json({
          challenge: encode(crypto.getRandomValues(new Uint8Array(16))),
          deviceId: ownerDeviceId,
        }),
    ],
    [`POST /api/auth/reauth/verify`, () => Response.json({ ok: true })],
  ]);

  const rotateResponse = (init?: RequestInit) => {
    const body = v.parse(workspaceRotateSchema, jsonBody(init));
    postedRotations.push(body);
    if (failOnce) {
      failOnce = false;
      return Response.json({ error: "TIMEOUT" }, { status: 500 });
    }
    if (conflictOnce) {
      conflictOnce = false;
      return Response.json({ error: "KEY_CONFLICT" }, { status: 409 });
    }
    markRemoved(body.removedMembershipIds);
    const signedMember = body.checkpoint.members.find(
      ({ membershipId }) => membershipId === membershipB,
    );
    if (signedMember) memberRole = signedMember.role;
    segments.set(body.history.head.keyVersion, body.history);
    ownerGrant = {
      ...body.grants.find((g) => g.targetDeviceId === ownerDeviceId),
      checkpoint: body.checkpoint,
    };
    remoteList = [
      {
        ...created,
        keyVersion: body.baseVersion + 1,
        rotationPending: false,
        access: undefined,
        grantRequired: true,
        membershipId: ownerMembershipId,
        role: "editor",
        metadata: body.metadata,
        history: body.history,
      },
    ];
    if (loseAck) return Response.json({ error: "TIMEOUT" }, { status: 500 });
    return Response.json({ ok: true, replayed: false });
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (url === `/api/workspaces/${created.id}/rotate`) return rotateResponse(init);
      if (url.startsWith("/api/sync")) return Response.json({ events: [], cursor: 0, more: false });
      if (url.startsWith(`/api/workspaces/${created.id}/history/`)) {
        return Response.json([segments.get(Number(url.split("/").at(-1)))]);
      }
      return routeResponses.get(`${method} ${url}`)?.() ?? Response.json({ ok: true });
    }),
  );
  useVault.setState({ session: testSession(true, ownerDeviceId) });
  await expect(removeWorkspaceMembers(created.id, [membershipC])).rejects.toThrow("端末を照合");
  expect(postedRotations).toHaveLength(0);
  const memberCode = formatWorkspaceVerificationCode({
    workspaceId: created.id,
    userId: member.bundle.id,
    deviceId: memberDevice.deviceId,
    keyFingerprint: memberDevice.fingerprint,
  });
  await verifyWorkspaceDeviceCode(created.id, member.bundle.id, memberCode);
  await verifyWorkspaceDeviceCode(
    created.id,
    member.bundle.id,
    formatWorkspaceVerificationCode({
      workspaceId: created.id,
      userId: member.bundle.id,
      deviceId: secondMemberDevice.deviceId,
      keyFingerprint: secondMemberDevice.fingerprint,
    }),
  );

  // Verified device pins alone cannot establish initial membership eligibility.
  await expect(removeWorkspaceMembers(created.id, [membershipC])).rejects.toThrow("変更を確認");
  expect(postedRotations).toHaveLength(0);
  const initialApproval = await previewWorkspaceRosterChange(created.id, undefined, [membershipC]);
  presentedMembershipB = crypto.randomUUID();
  await expect(rotateWorkspaceKeys(created.id, initialApproval.approval)).rejects.toThrow(
    "変更を確認",
  );
  expect(postedRotations).toHaveLength(0);
  presentedMembershipB = membershipB;
  await expect(rotateWorkspaceKeys(created.id, initialApproval.approval)).rejects.toThrow();
  await rotateWorkspaceKeys(created.id, initialApproval.approval);
  expect(postedRotations).toHaveLength(2);
  expect(postedRotations[0].rotationId).toBe(postedRotations[1].rotationId);
  expect(useVault.getState().workspaces.find((w) => w.id === created.id)?.keyVersion).toBe(2);

  conflictOnce = true;
  await expect(rotateWorkspaceKeys(created.id)).rejects.toMatchObject({ status: 409 });
  const rejectedRotation = requireValue(postedRotations.at(-1)).rotationId;
  loseAck = true;
  substituteGrant = ownerGrant;
  await expect(rotateWorkspaceKeys(created.id)).rejects.toThrow();
  expect(useVault.getState().workspaces.find((w) => w.id === created.id)?.keyVersion).toBe(2);
  expect(requireValue(postedRotations.at(-1)).rotationId).not.toBe(rejectedRotation);
  substituteGrant = undefined;
  await rotateWorkspaceKeys(created.id);
  expect(requireValue(postedRotations.at(-1)).rotationId).toBe(
    requireValue(postedRotations.at(-2)).rotationId,
  );
  expect(useVault.getState().workspaces.find((w) => w.id === created.id)).toMatchObject({
    name: "Distributed Vault",
    keyVersion: 3,
    grantRequired: true,
    grantDeviceId: ownerDeviceId,
  });
  const ownerVerifyCode = await workspaceVerificationCode(created.id);
  expect(ownerVerifyCode.startsWith("wsverify1.")).toBe(true);

  // A role change must be explicitly approved against the previous signed roster.
  const approval = await previewWorkspaceRosterChange(created.id, {
    membershipId: membershipB,
    role: "viewer",
  });
  expect(memberRole).toBe("editor");
  expect(approval.approval.roster.members).toContainEqual({
    membershipId: membershipB,
    userId: member.bundle.id,
    role: "viewer",
  });
  await expect(
    rotateWorkspaceKeys(created.id, {
      ...approval.approval,
      roleChange: { membershipId: membershipB, role: "editor" },
    }),
  ).rejects.toThrow("変更を確認");
  await rotateWorkspaceKeys(created.id, approval.approval);
  expect(memberRole).toBe("viewer");
  expect(useVault.getState().workspaces.find((w) => w.id === created.id)?.keyVersion).toBe(4);

  // An approved device exclusion survives a forged conflict and an old signed grant.
  secondDeviceActive = false;
  await expect(rotateWorkspaceKeys(created.id)).rejects.toThrow("変更を確認");
  const deviceApproval = await previewWorkspaceRosterChange(created.id);
  conflictOnce = true;
  await expect(rotateWorkspaceKeys(created.id, deviceApproval.approval)).rejects.toMatchObject({
    status: 409,
  });
  const rejectedDeviceRotation = requireValue(postedRotations.at(-1));
  expect(await currentDb().meta.get(`workspace-rotation:${created.id}`)).toBeUndefined();
  expect((await currentDb().meta.get(`workspace-rotation-removals:${created.id}`))?.value).toEqual({
    membershipIds: [],
    deviceIds: [secondMemberDevice.deviceId],
  });
  secondDeviceActive = true;
  await syncNow();
  await rotateWorkspaceKeys(created.id);
  const deviceRotation = requireValue(postedRotations.at(-1));
  expect(deviceRotation.rotationId).not.toBe(rejectedDeviceRotation.rotationId);
  expect(deviceRotation.removedMembershipIds).toEqual([]);
  expect(deviceRotation.grants.map((grant) => grant.targetDeviceId).toSorted()).toEqual(
    [ownerDeviceId, memberDevice.deviceId].toSorted(),
  );
  expect(deviceRotation.checkpoint.retiredDeviceIds).toContain(secondMemberDevice.deviceId);
  expect(await currentDb().meta.get(`workspace-rotation-removals:${created.id}`)).toBeUndefined();
  expect(useVault.getState().workspaces.find((w) => w.id === created.id)?.keyVersion).toBe(5);
  secondDeviceActive = false;

  // A member can depart independently before the owner explicitly excludes that membership.
  memberBActive = false;
  remoteList = remoteList.map((workspace) => ({ ...workspace, rotationPending: true }));
  await syncNow();
  await expect(rotateWorkspaceKeys(created.id)).rejects.toThrow("参加資格");
  conflictOnce = true;
  await expect(removeWorkspaceMembers(created.id, [membershipB])).rejects.toMatchObject({
    status: 409,
  });
  const rejectedRemoval = requireValue(postedRotations.at(-1));
  expect(await currentDb().meta.get(`workspace-rotation:${created.id}`)).toBeUndefined();
  expect((await currentDb().meta.get(`workspace-rotation-removals:${created.id}`))?.value).toEqual({
    membershipIds: [membershipB],
    deviceIds: [memberDevice.deviceId, secondMemberDevice.deviceId].toSorted(),
  });

  // Replaying the old valid grant and presenting B again must not undo the approved removal.
  memberBActive = true;
  await rotateWorkspaceKeys(created.id);
  expect(requireValue(postedRotations.at(-1))).toMatchObject({
    removedMembershipIds: [membershipB],
    grants: [{ targetDeviceId: ownerDeviceId }],
  });
  expect(requireValue(postedRotations.at(-1)).rotationId).not.toBe(rejectedRemoval.rotationId);
  expect(await currentDb().meta.get(`workspace-rotation-removals:${created.id}`)).toBeUndefined();
  expect(useVault.getState().workspaces.find((w) => w.id === created.id)?.keyVersion).toBe(6);
  const authorizedCount = postedRotations.length;
  memberBActive = true;
  presentedMembershipB = crypto.randomUUID();
  // Re-verifying the same device cannot authorize a new membership.
  await verifyWorkspaceDeviceCode(created.id, member.bundle.id, memberCode);
  await expect(rotateWorkspaceKeys(created.id)).rejects.toThrow("参加資格");
  expect(postedRotations).toHaveLength(authorizedCount);
  memberBActive = false;
  const { offer } = await workspaceAdmissionActions.invite(created.id, "viewer");
  const reply = await acceptWorkspaceOffer(offer, member.bundle.id, memberDevice);
  const secondReply = await acceptWorkspaceOffer(offer, member.bundle.id, secondMemberDevice);
  const responses = [reply, secondReply].map((r) => JSON.stringify(r)).join("\n");
  const issued = JSON.stringify(offer);
  await expect(
    workspaceAdmissionActions.approve(
      issued,
      [reply, reply].map((r) => JSON.stringify(r)).join("\n"),
    ),
  ).rejects.toThrow("参加要求");
  await expect(
    workspaceAdmissionActions.approve(
      issued,
      JSON.stringify({ ...reply, offer: { ...offer, role: "editor" } }),
    ),
  ).rejects.toThrow("参加要求");
  expect(postedRotations).toHaveLength(authorizedCount);
  failOnce = true;
  await expect(workspaceAdmissionActions.approve(issued, responses)).rejects.toMatchObject({
    status: 500,
  });
  const uncertain = requireValue(postedRotations.at(-1));
  // Reopening settings must not require a second signature or change the approved role.
  const retry = await workspaceAdmissionActions.invite(created.id, "editor");
  expect(retry).toEqual({ offer, responses });
  loseAck = true;
  await workspaceAdmissionActions.approve(JSON.stringify(retry.offer), retry.responses);
  expect(postedRotations.at(-1)).toEqual(uncertain);
  const joined = requireValue(postedRotations.at(-1));
  expect(joined.checkpoint.admission).toEqual({ ...reply, additional: [secondReply] });
  expect(joined.grants.map((g) => g.membershipId).toSorted()).toEqual(
    [ownerMembershipId, offer.requestId, offer.requestId].toSorted(),
  );
  expect(await currentDb().meta.get(`workspace-rotation:${created.id}`)).toBeUndefined();
  await expect(workspaceAdmissionActions.approve(issued, responses)).rejects.toThrow("参加要求");
});

function expectWorkspaceKeyPending(id: string, pending: true | undefined) {
  expect(useVault.getState().workspaces.find((w) => w.id === id)?.keyPending).toBe(pending);
}

it("auto-claims pending grants via syncNow and fails closed per workspace on invalid grant without locking personal vault", async () => {
  const personalPage = { ...createItem(), title: "Personal page" };
  await save(personalPage);
  await currentDb().queue.clear();
  const owner = await setupVault(generateRecoveryKey());
  const ownerDevice = await generateDeviceKeyPair(crypto.randomUUID());
  const memberDeviceId = crypto.randomUUID();
  const memberDevice = await generateDeviceKeyPair(memberDeviceId);
  await commitDeviceIdentity(currentDb(), memberDevice);

  const created = await newWorkspace(owner.bundle, owner.keys, "Member Distributed");
  await unlockWorkspaces(owner.keys, owner.bundle, [created]);
  const rotatedSource = await rotateWorkspaceForMembers(owner.bundle, owner.keys, created);
  const membershipB = crypto.randomUUID();
  const recipientB = {
    membershipId: membershipB,
    userId: initial.bundle.id,
    role: "viewer" as const,
    deviceId: memberDevice.deviceId,
    keyFingerprint: memberDevice.fingerprint,
    signPublicKey: memberDevice.signPublicKey,
    encryptPublicKey: memberDevice.encryptPublicKey,
  };
  const ownerRecipient = {
    membershipId: crypto.randomUUID(),
    userId: owner.bundle.id,
    role: "editor" as const,
    deviceId: ownerDevice.deviceId,
    keyFingerprint: ownerDevice.fingerprint,
    signPublicKey: ownerDevice.signPublicKey,
    encryptPublicKey: ownerDevice.encryptPublicKey,
  };
  const checkpoint = await signWorkspaceCheckpoint(ownerDevice.signPrivateKey, {
    v: 1,
    suite: WORKSPACE_GRANT_SUITE,
    workspaceId: created.id,
    ownerId: owner.bundle.id,
    ownerDeviceId: ownerDevice.deviceId,
    ownerSignPublicKey: ownerDevice.signPublicKey,
    ownerEncryptPublicKey: ownerDevice.encryptPublicKey,
    rotationId: crypto.randomUUID(),
    metadata: requireValue(rotatedSource.nextWorkspace.metadata),
    removedMembershipIds: [],
    ownerKeyFingerprint: ownerDevice.fingerprint,
    keyVersion: 2,
    historyDigest: requireValue(rotatedSource.nextWorkspace.history).head.digest,
    members: [
      { membershipId: membershipB, userId: initial.bundle.id, role: "viewer" },
      { membershipId: ownerRecipient.membershipId, userId: owner.bundle.id, role: "editor" },
    ],
    recipients: [recipientB, ownerRecipient],
    rotatedAt: Date.now(),
  });
  let [grant] = await createWorkspaceKeyGrants({
    workspaceKeyBytes: rotatedSource.currentKeyBytes,
    checkpoint,
    approverDevice: ownerDevice,
    recipients: [recipientB],
  });
  rotatedSource.currentKeyBytes.fill(0);

  let returnBadGrant = false;
  let publishHistory = false;
  const missedHistory = new Map<number, KeyHistorySegment>();
  const checkpoints = new Map<number, WorkspaceCheckpoint>([[2, checkpoint]]);
  const sharedPulls: string[] = [];
  const memberEntry: Workspace = {
    ...created,
    keyVersion: 2,
    membershipId: membershipB,
    role: "viewer",
    joinedKeyVersion: 1,
    grantRequired: true,
    access: undefined,
    metadata: rotatedSource.nextWorkspace.metadata,
    history: rotatedSource.nextWorkspace.history,
  };

  const syncResponse = (url: string) => {
    if (new URL(url, location.origin).searchParams.get("workspace") === created.id) {
      sharedPulls.push(url);
    }
    return Response.json({ events: [], cursor: 0, more: false });
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
      if (url === "/api/workspaces") return Response.json([memberEntry]);
      if (url === `/api/workspaces/${created.id}/grant/options`) {
        return Response.json({ challenge: "wg", deviceId: memberDevice.deviceId });
      }
      if (url === `/api/workspaces/${created.id}/grant`) {
        return Response.json({
          grant: returnBadGrant ? { ...grant, signature: "A".repeat(86) } : grant,
        });
      }
      if (url.startsWith(`/api/workspaces/${created.id}/history/`)) {
        return Response.json(publishHistory ? [...missedHistory.values()] : []);
      }
      if (url.startsWith(`/api/workspaces/${created.id}/checkpoints/`)) {
        return Response.json(checkpoints.get(Number(url.split("/").at(-1))));
      }
      if (url.startsWith("/api/sync")) return syncResponse(url);
      return Response.json({ ok: true });
    }),
  );
  useVault.setState({ session: testSession(true, memberDeviceId) });

  // A valid grant without an independently verified owner is held.
  await syncNow();
  expect(useVault.getState().workspaces.find((w) => w.id === created.id)).toMatchObject({
    keyPending: true,
  });
  expect(useVault.getState()).toMatchObject({
    phase: "open",
    pending: 0,
    conflicts: 0,
    unsaved: 0,
    syncStatus: "共有鍵の受領待ち",
  });
  expect(useVault.getState().items.map(({ id }) => id)).toContain(personalPage.id);

  await switchWorkspace(created.id);
  sharedPulls.length = 0;
  await syncNow();
  expect(useVault.getState().workspaceId).toBe(created.id);
  expect(useVault.getState().syncStatus).toBe("共有鍵の受領待ち");
  expect(sharedPulls).toEqual([]);
  expect(useVault.getState().items.map(({ id }) => id)).not.toContain(personalPage.id);
  const ownerCode = formatWorkspaceVerificationCode({
    workspaceId: created.id,
    userId: owner.bundle.id,
    deviceId: ownerDevice.deviceId,
    keyFingerprint: ownerDevice.fingerprint,
  });
  returnBadGrant = true;
  await verifyWorkspaceDeviceCode(created.id, owner.bundle.id, ownerCode);
  expect(useVault.getState().workspaces.find((w) => w.id === created.id)).toMatchObject({
    keyPending: true,
  });
  expect(useVault.getState().syncStatus).toBe("共有鍵の受領待ち");
  expect(sharedPulls).toEqual([]);
  returnBadGrant = false;
  await syncNow();
  const recoveredEntry = requireValue(
    useVault.getState().workspaces.find((w) => w.id === created.id),
  );
  expect(recoveredEntry.keyPending).toBeUndefined();
  expect(recoveredEntry.name).toBe("Member Distributed");
  expect(sharedPulls.length).toBeGreaterThan(0);
  expect(useVault.getState().syncStatus).toBe("同期済み");

  // A cached verified grant must not suppress retries when the remote fingerprint returns
  // to its previously verified value after a rejected, unsigned role change.
  for (const selective of [false, true]) {
    memberEntry.role = "editor";
    await syncNow();
    expectWorkspaceKeyPending(created.id, true);
    expect(useVault.getState().syncStatus).toBe("共有鍵の受領待ち");
    memberEntry.role = "viewer";
    const heartbeat = v.parse(syncStatusSchema, {
      type: "status",
      cursor: 0,
      keys: await syncFingerprint([1, v.parse(keyBundleSchema, initial.bundle)]),
      workspaces: await workspaceFingerprint([
        { id: initial.bundle.vaults[0].id, ownerId: initial.bundle.id, metadata: null },
        memberEntry,
      ]),
      selective,
    });
    await syncStatus(heartbeat, created.id, created.id);
    await runtime.syncDone;
    expectWorkspaceKeyPending(created.id, undefined);
    expect(useVault.getState().syncStatus).toBe("同期済み");
    await syncStatus(heartbeat, created.id, created.id);
    expect(runtime.syncDone).toBeUndefined();
  }

  let latest = rotatedSource.nextWorkspace;
  for (let version = 3; version <= 4; version++) {
    const currentHistory = requireValue(latest.history);
    await unlockWorkspaces(owner.keys, owner.bundle, [latest], async (_id, head) =>
      missedHistory.get(head.keyVersion),
    );
    missedHistory.set(currentHistory.head.keyVersion, currentHistory);
    const next = await rotateWorkspaceForMembers(owner.bundle, owner.keys, latest);
    latest = next.nextWorkspace;
    const history = requireValue(latest.history);
    const metadata = requireValue(latest.metadata);
    const nextCheckpoint = await signWorkspaceCheckpoint(ownerDevice.signPrivateKey, {
      ...checkpoint,
      previousCheckpointDigest: await workspaceCheckpointDigest(
        requireValue(checkpoints.get(version - 1)),
      ),
      rotationId: crypto.randomUUID(),
      keyVersion: version,
      metadata,
      historyDigest: history.head.digest,
    });
    checkpoints.set(version, nextCheckpoint);
    try {
      [grant] = await createWorkspaceKeyGrants({
        workspaceKeyBytes: next.currentKeyBytes,
        checkpoint: nextCheckpoint,
        approverDevice: ownerDevice,
        recipients: [recipientB],
      });
    } finally {
      next.currentKeyBytes.fill(0);
    }
    Object.assign(memberEntry, { keyVersion: version, history, metadata });
  }

  sharedPulls.length = 0;
  await syncNow();
  expect(sharedPulls).toEqual([]);
  expect(useVault.getState().workspaces.find((w) => w.id === created.id)?.keyPending).toBe(true);
  expect(useVault.getState().syncStatus).toBe("共有鍵の受領待ち");
  const cached = v.parse(
    v.array(workspaceSchema),
    (await currentDb().meta.get("workspaces"))?.value,
  );
  expect(cached.find((w) => w.id === created.id)?.keyVersion).toBe(2);

  publishHistory = true;
  await syncNow();
  expect(useVault.getState().workspaces.find((w) => w.id === created.id)).toMatchObject({
    keyVersion: 4,
    name: "Member Distributed",
    grantDeviceId: memberDeviceId,
  });
  expect(sharedPulls.length).toBeGreaterThan(0);
  expect(useVault.getState().syncStatus).toBe("同期済み");

  for (const [version, role] of [
    [5, "editor"],
    [6, "viewer"],
  ] as const) {
    const currentHistory = requireValue(latest.history);
    await unlockWorkspaces(owner.keys, owner.bundle, [latest], async (_id, head) =>
      missedHistory.get(head.keyVersion),
    );
    missedHistory.set(currentHistory.head.keyVersion, currentHistory);
    const next = await rotateWorkspaceForMembers(owner.bundle, owner.keys, latest);
    latest = next.nextWorkspace;
    const history = requireValue(latest.history);
    const metadata = requireValue(latest.metadata);
    const nextRecipient = { ...recipientB, role };
    const nextCheckpoint = await signWorkspaceCheckpoint(ownerDevice.signPrivateKey, {
      ...checkpoint,
      previousCheckpointDigest: await workspaceCheckpointDigest(
        requireValue(checkpoints.get(version - 1)),
      ),
      rotationId: crypto.randomUUID(),
      keyVersion: version,
      metadata,
      historyDigest: history.head.digest,
      members: [
        { membershipId: membershipB, userId: initial.bundle.id, role },
        { membershipId: ownerRecipient.membershipId, userId: owner.bundle.id, role: "editor" },
      ],
      recipients: [nextRecipient, ownerRecipient],
    });
    checkpoints.set(version, nextCheckpoint);
    try {
      [grant] = await createWorkspaceKeyGrants({
        workspaceKeyBytes: next.currentKeyBytes,
        checkpoint: nextCheckpoint,
        approverDevice: ownerDevice,
        recipients: [nextRecipient],
      });
    } finally {
      next.currentKeyBytes.fill(0);
    }
    Object.assign(memberEntry, { keyVersion: version, history, metadata, role });
    sharedPulls.length = 0;
    await syncNow();
    expectWorkspaceKeyPending(created.id, undefined);
    expect(useVault.getState().workspaces.find((w) => w.id === created.id)).toMatchObject({
      keyVersion: version,
      name: "Member Distributed",
      role,
      grantDeviceId: memberDeviceId,
    });
    expect(sharedPulls.length).toBeGreaterThan(0);
  }
});
