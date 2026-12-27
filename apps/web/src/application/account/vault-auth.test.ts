import * as v from "valibot";
import { vi, expect, it } from "vite-plus/test";
import { testSession } from "../../../../../tests/fixtures/session";
vi.mock("@simplewebauthn/browser", async () => {
  const { passkey } = await import("@/application/account/passkey-mock");
  return { startRegistration: passkey.registration, startAuthentication: passkey.authentication };
});
import {
  currentDb,
  registerFixtureHooks,
  passkey,
  initial,
} from "@/application/account/vault-auth.fixture";
import {
  connect,
  disconnect,
  leaveWorkspace,
  lockVault,
  openVault,
  save,
  syncNow,
  useVault,
  stopSharing,
  switchWorkspace,
} from "@/application/vault.client";
import { createItem } from "@veylo/core";
import { newWorkspace, decryptItem, itemKey, unlockWorkspaces } from "@veylo/crypto";
import {
  type KeyBundle,
  type SyncEvent,
  type Workspace,
  keyBundleSchema,
  mutationSchema,
  workspaceAccessSchema,
  envelopeSchema,
} from "@veylo/shared";
import { syncPullResponse } from "../../../../../tests/fixtures/encrypted";
import { jsonBody } from "../../../../../tests/fixtures/http";
import { requireValue } from "../../../../../tests/fixtures/required";
registerFixtureHooks();
const optionDeviceId = crypto.randomUUID();
const authOpts = () => ({
  challenge: "challenge",
  expiresInMs: 300000,
  rp: { name: "Veylo" },
  user: { id: "user", name: "user", displayName: "user" },
  pubKeyCredParams: [{ type: "public-key", alg: -7 }],
  deviceId: optionDeviceId,
});

function createStopSharingFetch(workspace: Workspace, lostResponse: boolean, events: SyncEvent[]) {
  let remote = workspace;
  return vi.fn(async (path: string, init?: RequestInit) => {
    if (path.endsWith("/options")) return Response.json(authOpts());
    if (path.endsWith("/verify")) return Response.json({ ok: true });
    if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
    if (path === "/api/workspaces") return Response.json([remote]);
    if (path.endsWith("/stop-sharing")) {
      const body = jsonBody(init);
      remote = {
        ...workspace,
        keyVersion: Number(body.baseVersion) + 1,
        access: v.parse(workspaceAccessSchema, body.access),
        metadata: v.parse(envelopeSchema, body.metadata),
      };
      if (lostResponse) throw new TypeError("response lost");
      return Response.json({ ok: true });
    }
    if (init?.method === "POST") {
      const body = v.parse(mutationSchema, jsonBody(init));
      const event = { item: body.item, mutationId: body.id, version: 1, cursor: 1 };
      events.push(event);
      return Response.json(event);
    }
    return syncPullResponse(path, events);
  });
}

function createLeaveWorkspaceFetch(workspace: Workspace, deletePath: string) {
  let left = false;
  return vi.fn(async (path: string, init?: RequestInit) => {
    if (path === "/api/auth/reauth/options") return Response.json(authOpts());
    if (path === "/api/auth/reauth/verify") return Response.json({ ok: true });
    if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
    if (path === "/api/workspaces") return Response.json(left ? [] : [workspace]);
    if (path === deletePath && init?.method === "DELETE") {
      left = true;
      throw new TypeError("response lost");
    }
    return syncPullResponse(path, []);
  });
}

function createConnectFetch() {
  let remoteBundle: KeyBundle = initial.bundle;
  return vi.fn(async (path: string, init?: RequestInit) => {
    if (path.endsWith("/options")) return Response.json(authOpts());
    if (path === "/api/auth/register/verify") {
      remoteBundle = v.parse(keyBundleSchema, jsonBody(init).bundle);
    }
    if (path.endsWith("/verify")) {
      return Response.json({
        userId: initial.bundle.id,
        approved: true,
        deviceId: crypto.randomUUID(),
      });
    }
    if (path === "/api/keys") return Response.json({ bundle: remoteBundle, version: 1 });
    if (path === "/api/workspaces") return Response.json([]);
    return Response.json({ events: [], cursor: 0, more: false });
  });
}

function createRevokedSessionFetch() {
  return vi
    .fn(async (path: string) => {
      if (path === "/api/me") return Response.json({ error: "SESSION_EXPIRED" }, { status: 401 });
      if (path.endsWith("/options")) return Response.json(authOpts());
      if (path.endsWith("/verify")) {
        return Response.json({
          userId: initial.bundle.id,
          approved: true,
          deviceId: crypto.randomUUID(),
        });
      }
      if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
      if (path === "/api/workspaces") return Response.json([]);
      return Response.json({ events: [], cursor: 0, more: false });
    })
    .mockResolvedValueOnce(Response.json({ error: "SESSION_EXPIRED" }, { status: 401 }));
}

it.for([false, true])(
  "recovers sharing-key publication after a lost response: %s",
  async (lostResponse) => {
    const workspace = await newWorkspace(initial.bundle, initial.keys, "Shared notes");
    await currentDb().meta.put({ key: "workspaces", value: [workspace] });
    await switchWorkspace(workspace.id);
    const item = { ...createItem(), title: "preserved" };
    await save(item);
    const previousKeys = new Map(initial.keys);
    await unlockWorkspaces(previousKeys, initial.bundle, [workspace]);
    const before = requireValue(await currentDb().items.get(item.id)).item;
    expect(await decryptItem(itemKey(previousKeys, before), before)).toMatchObject(item);
    const events: SyncEvent[] = [];
    const fetch = createStopSharingFetch(workspace, lostResponse, events);
    vi.stubGlobal("fetch", fetch);
    useVault.setState({ session: testSession() });
    await stopSharing();
    await syncNow();
    expect(passkey.authentication).toHaveBeenCalledTimes(1);
    const publication = fetch.mock.calls.map(([path]) => path);
    expect(publication.indexOf("/api/auth/reauth/verify")).toBeLessThan(
      publication.indexOf(`/api/workspaces/${workspace.id}/stop-sharing`),
    );
    expect(useVault.getState().workspaces.find((w) => w.id === workspace.id)?.keyVersion).toBe(2);
    expect(useVault.getState().items).toEqual([item]);
    const row = requireValue(await currentDb().items.get(item.id));
    expect(row.item.keyVersion).toBe(2);
    await expect(
      decryptItem(requireValue(previousKeys.get(workspace.id)), row.item),
    ).rejects.toThrow();
    expect(await currentDb().queue.count()).toBe(0);
    await lockVault();
    await openVault(initial.recoveryKey);
    expect(useVault.getState().items).toEqual([item]);
  },
);
it("keeps local edits through cancelled reauthentication and a committed leave with a lost response", async () => {
  const workspace = {
    ...(await newWorkspace(initial.bundle, initial.keys, "Shared notes")),
    ownerId: crypto.randomUUID(),
    membershipId: crypto.randomUUID(),
    role: "editor" as const,
  };
  await currentDb().meta.put({ key: "workspaces", value: [workspace] });
  await switchWorkspace(workspace.id);
  const item = { ...createItem(), title: "offline edit" };
  await save(item);
  const local = await currentDb().items.get(item.id);
  const queued = await currentDb().queue.toArray();
  expect(queued).toHaveLength(1);

  const deletePath = `/api/workspaces/${workspace.id}/members/${workspace.membershipId}`;
  const fetch = createLeaveWorkspaceFetch(workspace, deletePath);
  vi.stubGlobal("fetch", fetch);
  useVault.setState({ session: testSession() });
  passkey.authentication.mockRejectedValueOnce(new DOMException("Cancelled", "NotAllowedError"));
  await expect(leaveWorkspace(workspace.id, workspace.membershipId)).rejects.toThrow();
  expect(fetch.mock.calls.some(([path]) => path === deletePath)).toBe(false);
  expect(useVault.getState().workspaceId).toBe(workspace.id);

  await leaveWorkspace(workspace.id, workspace.membershipId);
  const paths = fetch.mock.calls.map(([path]) => path);
  expect(paths.indexOf("/api/auth/reauth/verify")).toBeLessThan(paths.indexOf(deletePath));
  expect(paths.lastIndexOf("/api/workspaces")).toBeGreaterThan(paths.indexOf(deletePath));
  expect(useVault.getState().workspaceId).toBe(initial.bundle.vaults[0].id);
  expect(useVault.getState().workspaces.some(({ id }) => id === workspace.id)).toBe(false);
  expect(await currentDb().items.get(item.id)).toEqual(local);
  expect(await currentDb().queue.toArray()).toEqual(queued);
  expect((await currentDb().meta.get("workspaces"))?.value).toContainEqual(
    expect.objectContaining({ id: workspace.id, revoked: true }),
  );
});
function connectRecoveryKey(withRecovery: boolean) {
  return withRecovery ? initial.recoveryKey : undefined;
}
it.for([
  { mode: "register" as const, withRecovery: true, ceremony: "registration" as const },
  { mode: "login" as const, withRecovery: false, ceremony: "authentication" as const },
])(
  "connects an approved $mode session and validates the local account before syncing",
  async ({ mode, withRecovery, ceremony }) => {
    const fetch = createConnectFetch();
    vi.stubGlobal("fetch", fetch);
    await connect(mode, connectRecoveryKey(withRecovery));
    expect(useVault.getState()).toMatchObject({
      session: { approved: true },
      phase: "open",
      syncStatus: "同期済み",
    });
    expect((await currentDb().meta.get("userId"))?.value).toBe(initial.bundle.id);
    expect(fetch.mock.calls.map(([path]) => path)).toEqual([
      `/api/auth/${mode}/options`,
      `/api/auth/${mode}/verify`,
      "/api/keys",
      "/api/workspaces",
      "/api/sync?cursor=0",
    ]);
    expect(passkey[ceremony]).toHaveBeenCalledExactlyOnceWith({
      optionsJSON: expect.objectContaining({ challenge: "challenge" }) as unknown,
    });
  },
);
it("keeps a new pending device from reading keys or synchronizing", async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json(authOpts()))
    .mockResolvedValueOnce(
      Response.json({ userId: initial.bundle.id, approved: false, deviceId: crypto.randomUUID() }),
    );
  vi.stubGlobal("fetch", fetch);
  await connect("login");
  expect(useVault.getState()).toMatchObject({ session: { approved: false } });
  expect(fetch).toHaveBeenCalledTimes(2);
});
it("returns to login after a revoked session is detected, preserves local keys, and reconnects", async () => {
  useVault.setState({ session: testSession() });
  await currentDb().meta.put({ key: "userId", value: initial.bundle.id });
  const fetch = createRevokedSessionFetch();
  vi.stubGlobal("fetch", fetch);
  await expect(syncNow()).rejects.toMatchObject({ status: 401 });
  expect(useVault.getState()).toMatchObject({ session: null, phase: "open" });
  expect(await currentDb().bundle()).toEqual(initial.bundle);
  await connect("login");
  expect(useVault.getState()).toMatchObject({
    session: { approved: true },
    syncStatus: "同期済み",
    error: "",
  });
});
it("lets an unapproved browser log out and retry without losing its local account binding", async () => {
  useVault.setState({ session: testSession(false) });
  await currentDb().meta.put({ key: "userId", value: initial.bundle.id });
  const fetch = vi.fn().mockResolvedValue(Response.json({ ok: true }));
  vi.stubGlobal("fetch", fetch);
  await disconnect();
  expect(useVault.getState()).toMatchObject({ session: null, phase: "open" });
  expect((await currentDb().meta.get("userId"))?.value).toBe(initial.bundle.id);
  expect(await currentDb().bundle()).toEqual(initial.bundle);
});
