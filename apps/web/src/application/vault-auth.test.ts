import { testSession } from "../../../../tests/fixtures/session";
import { vi, expect, it } from "vitest";
vi.mock("@simplewebauthn/browser", async () => {
  const { passkey } = await import("./passkey-mock");
  return { startRegistration: passkey.registration, startAuthentication: passkey.authentication };
});
import { registerFixtureHooks, passkey, initial } from "./vault-auth.fixture";
import {
  type SyncEvent,
  mutationSchema,
  workspaceAccessSchema,
  envelopeSchema,
} from "@veylo/shared";
import { requireValue } from "../../../../tests/fixtures/required";
import { syncPullResponse } from "../../../../tests/fixtures/encrypted";
import { jsonBody } from "../../../../tests/fixtures/http";
import { newWorkspace, decryptItem, itemKey, unlockWorkspaces } from "@veylo/crypto";
import { createItem } from "@veylo/core";
import {
  connect,
  disconnect,
  db,
  lockVault,
  openVault,
  save,
  syncNow,
  useVault,
  stopSharing,
  switchWorkspace,
} from "./vault.client";
registerFixtureHooks();
it.each([false, true])(
  "recovers sharing-key publication after a lost response: %s",
  async (lostResponse) => {
    const workspace = await newWorkspace(initial.bundle, initial.keys, "Shared notes");
    let remote = workspace;
    await db.meta.put({ key: "workspaces", value: [workspace] });
    await switchWorkspace(workspace.id);
    const item = { ...createItem(), title: "preserved" };
    await save(item);
    const previousKeys = new Map(initial.keys);
    await unlockWorkspaces(previousKeys, initial.bundle, [workspace]);
    const before = requireValue(await db.items.get(item.id)).item;
    expect(await decryptItem(itemKey(previousKeys, before), before)).toMatchObject(item);
    const events: SyncEvent[] = [];
    const fetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.endsWith("/options"))
        return Response.json({
          challenge: "challenge",
          rp: { name: "Veylo" },
          user: { id: "user", name: "user", displayName: "user" },
          pubKeyCredParams: [{ type: "public-key", alg: -7 }],
        });
      if (path.endsWith("/verify")) return Response.json({ ok: true });
      if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
      if (path === "/api/workspaces") return Response.json([remote]);
      if (path.endsWith("/stop-sharing")) {
        const body = jsonBody(init);
        remote = {
          ...workspace,
          keyVersion: Number(body.baseVersion) + 1,
          access: workspaceAccessSchema.parse(body.access),
          metadata: envelopeSchema.parse(body.metadata),
        };
        if (lostResponse) throw new TypeError("response lost");
        return Response.json({ ok: true });
      }
      if (init?.method === "POST") {
        const body = mutationSchema.parse(jsonBody(init));
        const event = { item: body.item, mutationId: body.id, version: 1, cursor: 1 };
        events.push(event);
        return Response.json(event);
      }
      return syncPullResponse(path, events);
    });
    vi.stubGlobal("fetch", fetch);
    useVault.setState({ session: testSession() });
    if (lostResponse) await expect(stopSharing()).rejects.toThrow("response lost");
    else await stopSharing();
    await syncNow();
    expect(passkey.authentication).toHaveBeenCalledTimes(1);
    const publication = fetch.mock.calls.map(([path]) => path);
    expect(publication.indexOf("/api/auth/reauth/verify")).toBeLessThan(
      publication.indexOf(`/api/workspaces/${workspace.id}/stop-sharing`),
    );
    expect(useVault.getState().workspaces.find((w) => w.id === workspace.id)?.keyVersion).toBe(2);
    expect(useVault.getState().items).toEqual([item]);
    const row = requireValue(await db.items.get(item.id));
    expect(row.item.keyVersion).toBe(2);
    await expect(
      decryptItem(requireValue(previousKeys.get(workspace.id)), row.item),
    ).rejects.toThrow();
    expect(await db.queue.count()).toBe(0);
    await lockVault();
    await openVault(initial.recoveryKey, true);
    expect(useVault.getState().items).toEqual([item]);
  },
);
it.each(["register", "login"] as const)(
  "connects an approved %s session and validates the local account before syncing",
  async (mode) => {
    const fetch = vi.fn(async (path: string) => {
      if (path.endsWith("/options"))
        return Response.json({
          challenge: "challenge",
          rp: { name: "Veylo" },
          user: { id: "user", name: "user", displayName: "user" },
          pubKeyCredParams: [{ type: "public-key", alg: -7 }],
        });
      if (path.endsWith("/verify"))
        return Response.json({
          userId: initial.bundle.id,
          approved: true,
          deviceId: crypto.randomUUID(),
        });
      if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
      if (path === "/api/workspaces") return Response.json([]);
      return Response.json({ events: [], cursor: 0, more: false });
    });
    vi.stubGlobal("fetch", fetch);
    await connect(mode);
    expect(useVault.getState()).toMatchObject({
      session: { approved: true },
      phase: "open",
      syncStatus: "同期済み",
    });
    expect((await db.meta.get("userId"))?.value).toBe(initial.bundle.id);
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
    .mockResolvedValueOnce(
      Response.json({
        challenge: "challenge",
        rp: { name: "Veylo" },
        user: { id: "user", name: "user", displayName: "user" },
        pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      }),
    )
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
  await db.meta.put({ key: "userId", value: initial.bundle.id });
  const fetch = vi
    .fn(async (path: string) => {
      if (path.endsWith("/options"))
        return Response.json({
          challenge: "challenge",
          rp: { name: "Veylo" },
          user: { id: "user", name: "user", displayName: "user" },
          pubKeyCredParams: [{ type: "public-key", alg: -7 }],
        });
      if (path.endsWith("/verify"))
        return Response.json({
          userId: initial.bundle.id,
          approved: true,
          deviceId: crypto.randomUUID(),
        });
      if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
      if (path === "/api/workspaces") return Response.json([]);
      return Response.json({ events: [], cursor: 0, more: false });
    })
    .mockResolvedValueOnce(Response.json({ error: "SESSION_EXPIRED" }, { status: 401 }));
  vi.stubGlobal("fetch", fetch);
  await expect(syncNow()).rejects.toMatchObject({ status: 401 });
  expect(useVault.getState()).toMatchObject({ session: null, phase: "open" });
  expect(await db.bundle()).toEqual(initial.bundle);
  await connect("login");
  expect(useVault.getState()).toMatchObject({
    session: { approved: true },
    syncStatus: "同期済み",
    error: "",
  });
});
it("lets an unapproved browser log out and retry without losing its local account binding", async () => {
  useVault.setState({ session: testSession(false) });
  await db.meta.put({ key: "userId", value: initial.bundle.id });
  const fetch = vi.fn().mockResolvedValue(Response.json({ ok: true }));
  vi.stubGlobal("fetch", fetch);
  await disconnect();
  expect(useVault.getState()).toMatchObject({ session: null, phase: "open" });
  expect((await db.meta.get("userId"))?.value).toBe(initial.bundle.id);
  expect(await db.bundle()).toEqual(initial.bundle);
});
