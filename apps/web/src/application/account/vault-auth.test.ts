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

it.for([false, true])(
  "recovers sharing-key publication after a lost response: %s",
  async (lostResponse) => {
    const workspace = await newWorkspace(initial.bundle, initial.keys, "Shared notes");
    let remote = workspace;
    await currentDb().meta.put({ key: "workspaces", value: [workspace] });
    await switchWorkspace(workspace.id);
    const item = { ...createItem(), title: "preserved" };
    await save(item);
    const previousKeys = new Map(initial.keys);
    await unlockWorkspaces(previousKeys, initial.bundle, [workspace]);
    const before = requireValue(await currentDb().items.get(item.id)).item;
    expect(await decryptItem(itemKey(previousKeys, before), before)).toMatchObject(item);
    const events: SyncEvent[] = [];
    const fetch = vi.fn(async (path: string, init?: RequestInit) => {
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
  let left = false;
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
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
it.for(["register", "login"] as const)(
  "connects an approved %s session and validates the local account before syncing",
  async (mode) => {
    let remoteBundle: KeyBundle = initial.bundle;
    const fetch = vi.fn(async (path: string, init?: RequestInit) => {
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
    vi.stubGlobal("fetch", fetch);
    await connect(mode, mode === "register" ? initial.recoveryKey : undefined);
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
    const ceremony = mode === "register" ? passkey.registration : passkey.authentication;
    expect(ceremony).toHaveBeenCalledExactlyOnceWith({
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
  const fetch = vi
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
it("refuses erasure before requesting a challenge when local changes remain", async () => {
  const { prepareAccountErasure } = await import("./account-erasure.client");
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  useVault.setState({
    session: testSession(),
    accountKind: "cloud",
    syncStatus: "同期済み",
    pending: 1,
  });
  await expect(prepareAccountErasure(initial.bundle.id)).rejects.toThrow("未同期");
  expect(fetch).not.toHaveBeenCalled();
});

it("recovers a lost erasure response with the same account receipt without a second commit", async () => {
  const {
    prepareAccountErasure,
    commitAccountErasure,
    accountErasureStatus,
    submittedAccounts,
    readErasureReceipt,
    resetAccountErasure,
  } = await import("./account-erasure.client");
  const account = initial.bundle.id;
  const workspaceIds = [crypto.randomUUID(), crypto.randomUUID()];
  const requestId = crypto.randomUUID();
  const other = crypto.randomUUID();
  useVault.setState({ session: testSession(), accountKind: "cloud", syncStatus: "同期済み" });
  const requests: string[] = [];
  let available = false;
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    requests.push(path);
    if (path === "/api/account/erasure/prepare") return Response.json({ requestId, workspaceIds });
    if (path === "/api/auth/erasure/options") return Response.json(authOpts());
    if (path === "/api/auth/erasure/verify") return Response.json({ ok: true });
    if (path === "/api/account/erasure/commit") {
      expect(jsonBody(init).workspaceIds).toEqual(workspaceIds);
      throw new TypeError("response lost");
    }
    if (path === "/api/account/erasure/status" && available) {
      return Response.json({ status: "complete" });
    }
    throw new TypeError("offline");
  });
  vi.stubGlobal("fetch", fetch);
  try {
    await expect(prepareAccountErasure(other)).rejects.toThrow();
    const receipt = await prepareAccountErasure(account);
    expect(await prepareAccountErasure(account)).toEqual(receipt);
    expect(readErasureReceipt(other)).toBeUndefined();
    await expect(commitAccountErasure(other, workspaceIds)).rejects.toThrow();
    await expect(commitAccountErasure(account, [])).rejects.toThrow();
    await expect(commitAccountErasure(account, workspaceIds.toReversed())).rejects.toThrow(
      "処理状況",
    );
    expect(submittedAccounts()).toContain(account);
    expect(readErasureReceipt(account)?.secret).toBe(receipt.secret);
    available = true;
    expect(await accountErasureStatus(account)).toEqual({ status: "complete" });
    expect(requests.filter((path) => path.endsWith("/commit"))).toHaveLength(1);
    expect(submittedAccounts()).not.toContain(account);
    await expect(accountErasureStatus(account)).rejects.toThrow("照会情報");
  } finally {
    resetAccountErasure(account);
  }
});
