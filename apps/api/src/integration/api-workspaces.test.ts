import * as v from "valibot";
import { assert, expect, it, vi } from "vite-plus/test";
vi.mock("@veylo/db", async () => {
  const { accounts, items } = await import("./api-mocks");
  return {
    D1AccountRepository: function () {
      return accounts;
    },
    D1ItemRepository: function () {
      return items;
    },
  };
});
vi.mock("@simplewebauthn/server", async () => (await import("./api-mocks")).webauthn);
import { type Request as WorkerRequest } from "@cloudflare/workers-types";
import { tokenHash } from "@veylo/auth";
import { recordSchema } from "@veylo/shared";
import { sealKeyHistorySegment } from "../../../../packages/crypto/src/key-history";
import { encryptedItem, syncEvent } from "../../../../tests/fixtures/encrypted"; // Mock only external persistence and the authenticator; exercise real routing, schemas and hashing.
import { requireValue } from "../../../../tests/fixtures/required";
import { app } from "../index";
import {
  registerFixtureHooks,
  accounts,
  items,
  bundle,
  userId,
  session,
  env,
  pages,
  notifyRoom,
  call,
  result,
} from "./api.fixture";
registerFixtureHooks();
it("restricts listing and cancelling pending invitations to the workspace owner", async () => {
  const workspaceId = crypto.randomUUID();
  const invite = { id: crypto.randomUUID(), role: "viewer", expiresAt: Date.now() + 60000 };
  const path = `/workspaces/${workspaceId}/invitations`;
  accounts.vault.mockResolvedValue({ userId: crypto.randomUUID(), kind: "workspace" });
  expect((await call(path)).status).toBe(403);
  expect((await call(`${path}/${invite.id}`, {}, "DELETE")).status).toBe(403);
  accounts.vault.mockResolvedValue({ userId, kind: "workspace" });
  accounts.listWorkspaceInvitations.mockResolvedValue([invite]);
  expect(await result(await call(path))).toStrictEqual({ status: 200, body: [invite] });
  expect((await call(`${path}/${invite.id}`, {}, "DELETE")).status).toBe(200);
  expect(accounts.cancelWorkspaceInvitation).toHaveBeenCalledWith(userId, workspaceId, invite.id);
});
it("fences segmented stop-sharing, invitation publication, join and paged reads", async () => {
  const id = crypto.randomUUID();
  const invitationId = crypto.randomUUID();
  const token = "A".repeat(43);
  const personal = bundle.vaults[0];
  const access = {
    vaultId: personal.id,
    keyVersion: personal.keyVersion,
    wrappedKey: personal.master,
  };
  const current = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
    "encrypt",
  ]);
  const history = await sealKeyHistorySegment(
    current,
    { kind: "workspace", vaultId: id, keyVersion: 102, previous: null },
    new Map(Array.from({ length: 101 }, (_, i) => [i + 1, new Uint8Array(32)])),
  );
  accounts.vault.mockImplementation(mockWorkspaceOrPersonalVault(id, personal));
  accounts.stopSharing.mockResolvedValue(true);
  const stop = { access, metadata: personal.recovery, baseVersion: 101, history };
  expect(
    (await call(`/workspaces/${id}/stop-sharing`, { ...stop, history: undefined })).status,
  ).toBe(400);
  expect(
    (
      await call(`/workspaces/${id}/stop-sharing`, {
        ...stop,
        history: { ...history, head: { ...history.head, digest: token } },
      })
    ).status,
  ).toBe(400);
  expect(accounts.stopSharing).not.toHaveBeenCalled();
  expect((await call(`/workspaces/${id}/stop-sharing`, stop)).status).toBe(200);
  expect(accounts.stopSharing).toHaveBeenCalledWith(
    userId,
    { id, ownerId: userId, access, metadata: personal.recovery, history },
    101,
  );

  accounts.workspaceKeyHistory.mockResolvedValue([history]);
  expect(await result(await call(`/workspaces/${id}/history/102`))).toStrictEqual({
    status: 200,
    body: [history],
  });
  expect(accounts.workspaceKeyHistory).toHaveBeenCalledWith(userId, id, 102);
  expect((await call(`/workspaces/${id}/history/1`)).status).toBe(400);
  const offer = { id: invitationId, token, keyVersion: 102, historyDigest: history.head.digest };
  expect(
    (
      await call(`/workspaces/${id}/invitations`, {
        ...offer,
        encryptedKey: { ...personal.master, data: "A" },
      })
    ).status,
  ).toBe(400);
  expect(
    (await call(`/workspaces/${id}/invitations`, { ...offer, encryptedKey: personal.master }))
      .status,
  ).toBe(201);
  expect(accounts.addInvitation.mock.calls.at(-1)?.slice(1)).toStrictEqual([
    102,
    userId,
    history.head.digest,
  ]);
  accounts.invitationKeyHistory.mockResolvedValueOnce([history]).mockResolvedValueOnce([]);
  const page = { id: invitationId, token, keyVersion: 102, atOrBelow: 102 };
  expect(await result(await call("/workspaces/invitations/history", page))).toStrictEqual({
    status: 200,
    body: [history],
  });
  expect(accounts.invitationKeyHistory).toHaveBeenCalledWith(userId, {
    id: invitationId,
    hash: await tokenHash(token),
    keyVersion: 102,
    atOrBelow: 102,
  });
  expect((await call("/workspaces/invitations/history", page)).status).toBe(404);
  const membershipId = crypto.randomUUID();
  const memberAccess = { ...access, membershipId };
  accounts.joinWorkspace.mockResolvedValue(true);
  expect(
    (await call("/workspaces/join", { ...offer, membershipId, access: memberAccess })).status,
  ).toBe(200);
  expect(accounts.joinWorkspace).toHaveBeenCalledWith(
    userId,
    invitationId,
    await tokenHash(token),
    { membershipId, access: memberAccess, keyVersion: 102, historyDigest: history.head.digest },
  );
});
it.for([
  ["notes", (_id: string) => `personal:${userId}`],
  ["workspace", (id: string) => `workspace:${id}`],
] as const)(
  "publishes a saved %s rename and tolerates notification failure",
  async ([kind, roomName]) => {
    const id = crypto.randomUUID();
    const metadata = bundle.vaults[0].master;
    accounts.vault.mockResolvedValue({ id, kind, userId, deleted: false, keyVersion: 1 });
    notifyRoom.mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect((await call(`/workspaces/${id}`, { metadata, keyVersion: 1 }, "PUT")).status).toBe(200);
    expect(accounts.renameWorkspace).toHaveBeenCalledWith(userId, id, { metadata, keyVersion: 1 });
    expect(pages.idFromName).toHaveBeenCalledWith(roomName(id));
    expect(await notifyRoom.mock.calls[0][0].json()).toMatchObject({
      type: "workspace",
      pageId: "scope",
    });
    notifyRoom.mockRejectedValueOnce(new Error("delivery interrupted"));
    expect((await call(`/workspaces/${id}`, { metadata, keyVersion: 1 }, "PUT")).status).toBe(200);
  },
);
it("uses the current approved passkey session for creation without requiring another assertion", async () => {
  const workspace = {
    id: crypto.randomUUID(),
    ownerId: userId,
    metadata: bundle.vaults[0].master,
    access: { vaultId: bundle.vaults[0].id, keyVersion: 1, wrappedKey: bundle.vaults[0].master },
  };
  expect(await result(await call("/workspaces", workspace, "POST", { Cookie: "" }))).toMatchObject({
    status: 401,
    body: { error: "AUTH_REQUIRED" },
  });
  accounts.session.mockImplementationOnce(async () => {});
  expect(await result(await call("/workspaces", workspace))).toMatchObject({
    status: 401,
    body: { error: "SESSION_EXPIRED" },
  });
  accounts.session.mockResolvedValueOnce({ session, device: { status: "pending" } });
  expect(await result(await call("/workspaces", workspace))).toMatchObject({
    status: 403,
    body: { error: "DEVICE_APPROVAL_REQUIRED" },
  });
  expect(accounts.createWorkspace).not.toHaveBeenCalled();
  accounts.session.mockResolvedValueOnce({
    session: { ...session, reauthAt: 0 },
    device: { status: "approved" },
  });
  expect(
    await result(await call("/workspaces", { ...workspace, keyVersion: 9, role: "viewer" })),
  ).toStrictEqual({
    status: 201,
    body: { ...workspace, keyVersion: 1, role: "editor" },
  });
  expect(accounts.createWorkspace).toHaveBeenCalledExactlyOnceWith(userId, workspace);
});
it("reports a key conflict if a workspace wrapping generation is stale at validation or commit", async () => {
  const [notes] = bundle.vaults;
  const workspace = {
    id: crypto.randomUUID(),
    ownerId: userId,
    metadata: notes.master,
    access: { vaultId: notes.id, keyVersion: notes.keyVersion, wrappedKey: notes.master },
  };
  accounts.createWorkspace.mockResolvedValueOnce(false);
  const conflict = { status: 409, body: { error: "KEY_CONFLICT" } };
  expect(await result(await call("/workspaces", workspace))).toStrictEqual(conflict);
  accounts.account.mockResolvedValueOnce({
    bundle: {
      ...bundle,
      vaults: [{ ...notes, keyVersion: notes.keyVersion + 1, previous: [notes] }],
    },
  });
  expect(await result(await call("/workspaces", workspace))).toStrictEqual(conflict);
  expect(accounts.createWorkspace).toHaveBeenCalledExactlyOnceWith(userId, workspace);
});
it("requires a generation for metadata writes and invitation acceptance", async () => {
  const id = crypto.randomUUID();
  const path = `/workspaces/${id}`;
  const metadata = bundle.vaults[0].master;
  const upgrade = { status: 409, body: { error: "CLIENT_UPDATE_REQUIRED" } };
  expect(await result(await call(path, { metadata }, "PUT"))).toStrictEqual(upgrade);
  expect(await result(await call("/workspaces/join", { id, token: "A".repeat(43) }))).toStrictEqual(
    upgrade,
  );
  expect(
    await result(await call("/workspaces/join", { id, token: "A".repeat(43), keyVersion: 1 })),
  ).toStrictEqual(upgrade);
  expect((await call(path, null, "PUT")).status).toBe(400);
  expect(accounts.joinWorkspace).not.toHaveBeenCalled();
  accounts.vault.mockResolvedValue({
    id,
    kind: "workspace",
    userId,
    deleted: false,
    keyVersion: 2,
  });
  const conflict = { status: 409, body: { error: "KEY_CONFLICT" } };
  expect(await result(await call(path, { metadata, keyVersion: 1 }, "PUT"))).toStrictEqual(
    conflict,
  );
  expect(accounts.renameWorkspace).not.toHaveBeenCalled();
  accounts.renameWorkspace.mockResolvedValueOnce(false);
  expect(await result(await call(path, { metadata, keyVersion: 2 }, "PUT"))).toStrictEqual(
    conflict,
  );
  expect(notifyRoom).not.toHaveBeenCalled();
  accounts.vault.mockResolvedValueOnce({
    id,
    kind: "workspace",
    userId,
    deleted: true,
    keyVersion: 2,
  });
  expect((await call(path, { metadata, keyVersion: 2 }, "PUT")).status).toBe(403);
});
it("validates workspace keys and ownership for creation, renaming and invitations", async () => {
  const workspace = {
    id: crypto.randomUUID(),
    ownerId: userId,
    metadata: bundle.vaults[0].master,
    access: { vaultId: bundle.vaults[0].id, keyVersion: 1, wrappedKey: bundle.vaults[0].master },
  };
  accounts.listWorkspaces.mockResolvedValue([workspace]);
  expect((await result(await call("/workspaces"))).body).toStrictEqual([workspace]);
  expect((await call("/workspaces", workspace)).status).toBe(201);
  expect((await call("/workspaces", { ...workspace, ownerId: crypto.randomUUID() })).status).toBe(
    400,
  );
  expect(
    (
      await call("/workspaces", {
        ...workspace,
        access: { ...workspace.access, vaultId: crypto.randomUUID() },
      })
    ).status,
  ).toBe(400);
  const sharedVault = { id: workspace.id, userId, kind: "workspace", keyVersion: 1 };
  accounts.vault.mockResolvedValue(sharedVault);
  expect(
    (
      await call(
        `/workspaces/${workspace.id}`,
        { metadata: workspace.metadata, keyVersion: 1 },
        "PUT",
      )
    ).status,
  ).toBe(200);
  const invitation = {
    id: crypto.randomUUID(),
    token: "A".repeat(43),
    encryptedKey: workspace.metadata,
  };
  expect((await call(`/workspaces/${workspace.id}/invitations`, invitation)).status).toBe(201);
  expect(accounts.addInvitation).toHaveBeenCalledWith(
    expect.objectContaining({
      tokenHash: expect.any(String) as unknown,
      workspaceId: workspace.id,
      role: "editor",
    }) as unknown,
    1,
    userId,
    undefined,
  );
  expect(v.parse(recordSchema, accounts.addInvitation.mock.calls[0][0]).tokenHash).not.toBe(
    invitation.token,
  );
  accounts.vault.mockResolvedValue({ ...sharedVault, userId: crypto.randomUUID() });
  expect(
    (
      await call(
        `/workspaces/${workspace.id}`,
        { metadata: workspace.metadata, keyVersion: 1 },
        "PUT",
      )
    ).status,
  ).toBe(403);
  expect((await call(`/workspaces/${workspace.id}/invitations`, invitation)).status).toBe(403);
  expect((await call("/workspaces/invitations/preview", invitation)).status).toBe(404);
  accounts.invitation.mockResolvedValue({
    ...workspace,
    keyVersion: 1,
    encryptedKey: invitation.encryptedKey,
  });
  expect((await call("/workspaces/invitations/preview", invitation)).status).toBe(200);
  accounts.joinWorkspace.mockResolvedValue(true);
  const joinMembershipId = crypto.randomUUID();
  const joinAccess = { ...workspace.access, membershipId: joinMembershipId };
  expect(
    (
      await call("/workspaces/join", {
        ...invitation,
        membershipId: joinMembershipId,
        access: joinAccess,
        keyVersion: 1,
      })
    ).status,
  ).toBe(200);
  accounts.joinWorkspace.mockResolvedValue(false);
  expect(
    (
      await call("/workspaces/join", {
        ...invitation,
        membershipId: joinMembershipId,
        access: joinAccess,
        keyVersion: 1,
      })
    ).status,
  ).toBe(409);
  expect(
    (
      await call("/workspaces/join", {
        ...invitation,
        membershipId: joinMembershipId,
        access: { ...workspace.access, membershipId: crypto.randomUUID() },
        keyVersion: 1,
      })
    ).status,
  ).toBe(400);
});
it("allows members to read the roster and reserves role assignment for the owner", async () => {
  const id = crypto.randomUUID();
  const member = { id: crypto.randomUUID(), userId: crypto.randomUUID(), role: "viewer" };
  const path = `/workspaces/${id}/members`;
  accounts.vault.mockResolvedValue(undefined);
  expect((await call(path)).status).toBe(403);
  expect(accounts.listWorkspaceMembers).not.toHaveBeenCalled();
  accounts.vault.mockResolvedValue({ userId: member.userId, kind: "workspace", deleted: false });
  accounts.listWorkspaceMembers.mockResolvedValue([member]);
  expect(await result(await call(path))).toStrictEqual({
    status: 200,
    body: [{ userId: member.userId, role: member.role }],
  });
  expect((await call(`${path}/${member.id}`, { role: "editor" }, "PUT")).status).toBe(403);
  expect(accounts.changeWorkspaceRole).not.toHaveBeenCalled();
  accounts.vault.mockResolvedValue({ userId, kind: "workspace", deleted: false });
  expect(await result(await call(path))).toStrictEqual({ status: 200, body: [member] });
  expect((await call(`${path}/${member.id}`, { role: "owner" }, "PUT")).status).toBe(400);
  accounts.changeWorkspaceRole.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  expect((await call(`${path}/${member.id}`, { role: "editor" }, "PUT")).status).toBe(200);
  expect(accounts.changeWorkspaceRole).toHaveBeenLastCalledWith(userId, id, member.id, "editor");
  expect((await call(`${path}/${member.id}`, { role: "viewer" }, "PUT")).status).toBe(404);
});
it("requires recent authentication for departure and notifies only after commit", async () => {
  const workspaceId = crypto.randomUUID();
  const membershipId = crypto.randomUUID();
  const path = `/workspaces/${workspaceId}/members/${membershipId}`;
  expect((await call(path, {}, "DELETE")).status).toBe(404);
  expect(accounts.leaveWorkspace).not.toHaveBeenCalled();
  env.WORKSPACE_DEPARTURE_REVIEW = "1";
  accounts.session.mockResolvedValueOnce({
    session: { ...session, reauthAt: 0 },
    device: { status: "approved" },
  });
  expect((await call(path, {}, "DELETE")).status).toBe(403);
  expect(accounts.leaveWorkspace).not.toHaveBeenCalled();
  expect(notifyRoom).not.toHaveBeenCalled();
  accounts.leaveWorkspace.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  expect((await call(path, {}, "DELETE")).status).toBe(404);
  expect(notifyRoom).not.toHaveBeenCalled();
  expect((await call(path, {}, "DELETE")).status).toBe(200);
  expect(accounts.leaveWorkspace).toHaveBeenLastCalledWith(userId, workspaceId, membershipId);
  expect(pages.idFromName.mock.calls.map(([room]) => room)).toStrictEqual([
    `workspace:${workspaceId}`,
    `personal:${userId}`,
  ]);
});
it("scopes shared sync to a membership and the workspace owner's stream", async () => {
  const ownerId = crypto.randomUUID();
  const workspaceId = crypto.randomUUID();
  const change = encryptedItem({ vaultId: workspaceId });
  const mutation = { id: change.revisionId, baseVersion: 0, item: change };
  accounts.vault.mockResolvedValue({
    id: workspaceId,
    userId: ownerId,
    kind: "workspace",
    keyVersion: 1,
  });
  items.push.mockResolvedValue({ ok: true, event: syncEvent(change) });
  expect((await call("/sync", mutation)).status).toBe(200);
  expect(items.push).toHaveBeenCalledWith(ownerId, mutation, userId);
  expect(notifyRoom).toHaveBeenCalledTimes(1);
  expect(await notifyRoom.mock.calls[0][0].json()).toMatchObject({
    pageId: "scope",
    itemId: change.id,
    workspaceId,
    userId,
  });
  items.pull.mockResolvedValue({ events: [], cursor: 0, more: false });
  expect((await call(`/sync?workspace=${workspaceId}&cursor=0`)).status).toBe(200);
  expect(items.pull).toHaveBeenCalledWith(userId, 0, workspaceId);
  accounts.vault.mockImplementation(async () => {});
  items.pull.mockRejectedValueOnce(new Error("ITEM_NOT_FOUND"));
  expect((await call(`/sync?workspace=${workspaceId}`)).status).toBe(404);
  expect((await call("/sync", mutation)).status).toBe(404);
  expect(items.push).toHaveBeenCalledExactlyOnceWith(ownerId, mutation, userId);
  expect(notifyRoom).toHaveBeenCalledTimes(1);
});
it.for([undefined, { userId, kind: "passwords" }])(
  "denies workspace renaming and invitations without an eligible owned vault: %j",
  async (vault) => {
    const id = crypto.randomUUID();
    accounts.vault.mockResolvedValue(vault);
    expect(
      (await call(`/workspaces/${id}`, { metadata: bundle.vaults[0].master, keyVersion: 1 }, "PUT"))
        .status,
    ).toBe(403);
    expect(
      (
        await call(`/workspaces/${id}/invitations`, {
          id: crypto.randomUUID(),
          token: "A".repeat(43),
          encryptedKey: bundle.vaults[0].master,
        })
      ).status,
    ).toBe(403);
    expect(accounts.renameWorkspace).not.toHaveBeenCalled();
    expect(accounts.addInvitation).not.toHaveBeenCalled();
  },
);
it("acknowledges a durable sync event when notification delivery fails", async () => {
  const item = encryptedItem({ vaultId: bundle.vaults[0].id });
  const mutation = { id: item.revisionId, baseVersion: 0, item };
  items.push.mockResolvedValue({ ok: true, event: syncEvent(item) });
  notifyRoom.mockRejectedValueOnce(new Error("room unavailable"));
  expect(await result(await call("/sync", mutation))).toStrictEqual({
    status: 200,
    body: syncEvent(item),
  });
  expect(items.push).toHaveBeenCalledExactlyOnceWith(userId, mutation, userId);
});
it("routes workspace sync sockets for workspace members and rejects legacy per-page shared sockets", async () => {
  const id = crypto.randomUUID();
  const workspaceId = crypto.randomUUID();
  accounts.vault.mockResolvedValue({ id: workspaceId, kind: "workspace" });
  const forward = vi
    .fn<(request: WorkerRequest) => Promise<Response>>()
    .mockResolvedValue(new Response(null, { status: 204 }));
  pages.get.mockReturnValue({ fetch: forward });
  const legacy = `/pages/${id}/socket?workspace=${workspaceId}&notify=cursor`;
  expect(
    await result(await call(legacy, undefined, "GET", { Upgrade: "websocket" })),
  ).toStrictEqual({
    status: 409,
    body: { error: "CLIENT_UPDATE_REQUIRED" },
  });
  const path = `/sync/socket?workspace=${workspaceId}&notify=selective`;
  const response = await call(path, undefined, "GET", { Upgrade: "websocket" });
  expect(response.status).toBe(204);
  expect(pages.idFromName).toHaveBeenCalledExactlyOnceWith(`workspace:${workspaceId}`);
  expect(requireValue(forward.mock.calls[0])[0].headers.get("X-Veylo-Notify")).toBe("selective");
  const request = forward.mock.calls[0][0];
  expect(request.headers.get("X-Veylo-Workspace")).toBe(workspaceId);
  expect(request.headers.get("X-Veylo-User")).toBe(userId);
  expect(request.headers.get("X-Veylo-Session")).toBe(session.id);
});

it.for([
  { label: "notes", vaultEntry: (workspaceId: string) => ({ id: workspaceId, kind: "notes" }) },
  { label: "undefined", vaultEntry: () => undefined },
])(
  "rejects workspace sync sockets and legacy per-page shared sockets when vault kind is $label",
  async ({ vaultEntry }) => {
    const id = crypto.randomUUID();
    const workspaceId = crypto.randomUUID();
    accounts.vault.mockResolvedValue(vaultEntry(workspaceId));
    const forward = vi
      .fn<(request: WorkerRequest) => Promise<Response>>()
      .mockResolvedValue(new Response(null, { status: 204 }));
    pages.get.mockReturnValue({ fetch: forward });
    const legacy = `/pages/${id}/socket?workspace=${workspaceId}&notify=cursor`;
    expect(
      await result(await call(legacy, undefined, "GET", { Upgrade: "websocket" })),
    ).toStrictEqual({
      status: 409,
      body: { error: "CLIENT_UPDATE_REQUIRED" },
    });
    const path = `/sync/socket?workspace=${workspaceId}&notify=selective`;
    const response = await call(path, undefined, "GET", { Upgrade: "websocket" });
    expect(response.status).toBe(404);
    expect(pages.get).not.toHaveBeenCalled();
  },
);
it("serves public health with security headers and no storage access", async () => {
  const response = await app.request("/api/health", {}, env);
  expect(await result(response.clone())).toStrictEqual({ status: 200, body: { ok: true } });
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(response.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
  expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(accounts.session).not.toHaveBeenCalled();
});
it("guards page sockets by exact origin, session, approval and page identity", async () => {
  const id = crypto.randomUUID();
  expect((await call(`/pages/${id}/socket`)).status).toBe(426);
  expect(
    (
      await call(`/pages/${id}/socket`, undefined, "GET", {
        Origin: "https://evil.example",
        Upgrade: "websocket",
      })
    ).status,
  ).toBe(403);
  expect(
    (await call("/pages/invalid/socket", undefined, "GET", { Upgrade: "websocket" })).status,
  ).toBe(400);
  expect(
    (await call(`/pages/${id}/socket`, undefined, "GET", { Cookie: "", Upgrade: "websocket" }))
      .status,
  ).toBe(401);
  accounts.session.mockResolvedValueOnce({ session, device: { status: "pending" } });
  expect(
    (await call(`/pages/${id}/socket`, undefined, "GET", { Upgrade: "websocket" })).status,
  ).toBe(403);
  await call(`/pages/${id}/socket`, undefined, "GET", {
    Upgrade: "websocket",
    "X-Veylo-User": "forged",
    "X-Veylo-Session": "forged",
    "X-Veylo-Session-Expires": "9999999999999",
    "X-Veylo-Workspace": crypto.randomUUID(),
  });
  expect(pages.idFromName).toHaveBeenLastCalledWith(`${userId}:${id}`);
  const outcome = requireValue(pages.get.mock.results.at(-1));
  assert(outcome.type === "return", "Expected a Durable Object stub");
  const stub = outcome.value;
  const forwarded = stub.fetch.mock.calls[0][0];
  expect(forwarded.headers.get("X-Veylo-User")).toBe(userId);
  expect(forwarded.headers.get("X-Veylo-Session")).toBe(session.id);
  expect(forwarded.headers.get("X-Veylo-Session-Expires")).toBe(String(session.expiresAt));
  expect(forwarded.headers.get("X-Veylo-Workspace")).toBeNull();
});

function mockWorkspaceOrPersonalVault<T extends object>(workspaceId: string, personal: T) {
  return async (_actor: string, vaultId: string) =>
    vaultId === workspaceId
      ? { id: workspaceId, userId, kind: "workspace", deleted: false, keyVersion: 101 }
      : { ...personal, userId, deleted: false };
}
