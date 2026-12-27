import * as v from "valibot";
import {
  registerFixtureHooks,
  db,
  connect,
  nextClose,
  request,
  eventMessage,
  errorMessage,
  receive,
} from "./worker-runtime.fixture";
import { requireValue } from "../tests/fixtures/required";
import {
  pullSchema,
  syncStatusSchema,
  pageSocketMessageSchema,
  workspaceMemberSchema,
  workspaceFingerprint,
  workspaceInvitationPreviewSchema,
  workspaceSchema,
} from "../packages/shared/src/index";
import { expect, test } from "bun:test";
import { tokenHash } from "../packages/auth/src/index";
import { D1AccountRepository } from "../packages/db/src/index";
import { sealKeyHistorySegment } from "../packages/crypto/src/key-history";
import { encryptedItem } from "../tests/fixtures/encrypted";
import legacy from "../tests/fixtures/legacy-backup.json";
registerFixtureHooks();
test("migrates shared keys beyond the old limit and fences member and invitation history in workerd", async () => {
  const { memberVault, memberHeaders } = await registerWorkspaceMember("history-member-token");
  const { workspaceId: id, envelope, access, join } = await provisionSharedWorkspace(memberHeaders, memberVault);
  await db.prepare("update vaults set key_version = 101 where id = ?").bind(id).run();
  const post = (path: string, body: unknown, headers?: Record<string, string>) =>
    request(path, { method: "POST", headers, body: JSON.stringify(body) });
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt"]);
  const scope = { kind: "workspace", vaultId: id } as const;
  const first = await sealKeyHistorySegment(key, { ...scope, keyVersion: 102, previous: null },
    new Map(Array.from({ length: 101 }, (_, i) => [i + 1, new Uint8Array(32)])));
  const second = await sealKeyHistorySegment(key, { ...scope, keyVersion: 103, previous: first.head }, new Map([[102, new Uint8Array(32)]]));
  const update = (baseVersion: number, history: typeof first) => ({ baseVersion, history, access, metadata: envelope });
  expect((await post(`/workspaces/${id}/stop-sharing`, update(101, first))).status).toBe(200);
  expect((await post(`/workspaces/${id}/stop-sharing`, update(102, second))).status).toBe(200);
  expect((await post(`/workspaces/${id}/stop-sharing`, update(102, second))).status).toBe(409);
  const historyPath = `/workspaces/${id}/history/102`;
  expect(await (await request(historyPath, { headers: memberHeaders })).json()).toEqual([]);
  expect(await (await request(historyPath)).json()).toEqual([first]);
  const socket = await connect("owner-token", `/sync/socket?workspace=${id}`);
  try {
    const statusMessage = receive(socket, "status");
    socket.send("ping");
    const status = v.parse(syncStatusSchema, JSON.parse(await statusMessage));
    const workspaces = v.parse(v.array(workspaceSchema), await (await request("/workspaces")).json());
    expect(workspaces.find((workspace) => workspace.id === id)?.history).toEqual(second);
    expect(await workspaceFingerprint(workspaces)).toBe(status.workspaces);
  } finally {
    socket.close(1000);
  }
  const offer = { id: crypto.randomUUID(), token: "B".repeat(43), encryptedKey: envelope, keyVersion: 103, historyDigest: second.head.digest };
  expect((await post(`/workspaces/${id}/invitations`, { ...offer, historyDigest: undefined })).status).toBe(409);
  expect((await post(`/workspaces/${id}/invitations`, offer)).status).toBe(201);
  const preview = await post("/workspaces/invitations/preview", offer, memberHeaders);
  expect(v.parse(workspaceInvitationPreviewSchema, await preview.json()).history).toEqual(second);
  const page = { ...offer, atOrBelow: 102 };
  expect(await (await post("/workspaces/invitations/history", page, memberHeaders)).json()).toEqual([first]);
  const membershipId = crypto.randomUUID();
  expect(
    (
      await post(
        "/workspaces/join",
        {
          ...offer,
          membershipId,
          access: { ...join.access, membershipId },
        },
        memberHeaders,
      )
    ).status,
  ).toBe(200);
  expect((await post("/workspaces/invitations/history", page, memberHeaders)).status).toBe(404);
  expect(await (await request(historyPath, { headers: memberHeaders })).json()).toEqual([first]);
});
test("different accounts share only their joined workspace over HTTP, R2 and WebSocket", async () => {
  const { memberVault, memberHeaders } = await registerWorkspaceMember();
  const { workspaceId, envelope, access, join } = await provisionSharedWorkspace(
    memberHeaders,
    memberVault,
  );
  const sharedPage = crypto.randomUUID();
  const sockets = [];
  for (const sessionToken of ["owner-token", "member-token"]) {
    const response = await request(`/sync/socket?workspace=${workspaceId}`, {
      headers: { Upgrade: "websocket", Cookie: `__Host-veylo_session=${sessionToken}` },
    });
    expect(response.status).toBe(101);
    requireValue(response.webSocket).accept();
    sockets.push(requireValue(response.webSocket));
  }
  const [owner, member] = sockets;
  try {
    const memberPath = await confirmViewerAndGrantEdit(
      workspaceId,
      member,
      memberHeaders,
      envelope,
    );
    const { item, asset } = await confirmSharedPageAndAttachment({
      sharedPage,
      workspaceId,
      member,
      owner,
      memberHeaders,
      envelope,
      memberVault,
    });
    const status = receive(member, "status");
    member.send("ping");
    const initialStatus = v.parse(syncStatusSchema, JSON.parse(await status));
    expect(initialStatus.cursor).toBeGreaterThan(0);
    await confirmDowngrade(memberPath, { item, asset, member, memberHeaders });
    const unused = await rotateWorkspaceAfterRevocation({
      envelope,
      workspaceId,
      access,
      asset,
      memberHeaders,
      join,
      item,
      member,
      owner,
    });
    const renewed = { ...unused, id: crypto.randomUUID(), keyVersion: 2 };
    expect(
      (
        await request(`/workspaces/${workspaceId}/invitations`, {
          method: "POST",
          body: JSON.stringify(renewed),
        })
      ).status,
    ).toBe(201);
    const membershipId = crypto.randomUUID();
    expect(
      (
        await request("/workspaces/join", {
          method: "POST",
          headers: memberHeaders,
          body: JSON.stringify({
            ...join,
            id: renewed.id,
            token: renewed.token,
            keyVersion: renewed.keyVersion,
            membershipId,
            access: { ...join.access, membershipId },
          }),
        })
      ).status,
    ).toBe(200);
    expect(
      (await request(`/sync?workspace=${workspaceId}`, { headers: memberHeaders })).status,
    ).toBe(200);
  } finally {
    owner.close(1000);
    member.close(1000);
  }
}, 15000);

test("workspace updates reach only the member's replacement session after rotation", async () => {
  const old = "workspace-before-rotation";
  const next = "workspace-after-rotation";
  const { memberVault, memberHeaders, memberId, deviceId } = await registerWorkspaceMember(old);
  const { workspaceId } = await provisionSharedWorkspace(memberHeaders, memberVault);
  const accounts = new D1AccountRepository(db, await tokenHash(old));
  const credential = { id: crypto.randomUUID(), publicKey: "member-key", counter: 0 };
  await accounts.addPasskey(memberId, { ...credential, transports: ["internal"] });
  const socketPath = `/sync/socket?workspace=${workspaceId}`;
  const stale = await connect(old, socketPath);
  const closed = nextClose(stale);
  const staleMessages: unknown[] = [];
  stale.addEventListener("message", ({ data }) => staleMessages.push(data));
  try {
    expect(
      await accounts.rotateSession({
        userId: memberId,
        deviceId,
        credential,
        nextId: await tokenHash(next),
        newCounter: 1,
        enroll: true,
        keys: { signPublicKey: "sign", encryptPublicKey: "encrypt", keyFingerprint: "fp" },
      }),
    ).toBe(true);
    await expect(accounts.listWorkspaces(memberId)).rejects.toThrow("SESSION_EXPIRED");
    const fresh = await connect(next, socketPath);
    try {
      const hint = receive(fresh, "sync");
      const item = encryptedItem({ vaultId: workspaceId });
      const body = JSON.stringify({ id: item.revisionId, baseVersion: 0, item });
      expect((await request("/sync", { method: "POST", body })).status).toBe(200);
      expect(await closed).toEqual({ code: 4004, reason: "WORKSPACE_ACCESS_CHANGED" });
      expect(staleMessages).toEqual([]);
      expect(JSON.parse(await hint)).toMatchObject({ pageId: item.id });
      const path = `/sync?workspace=${workspaceId}`;
      expect((await request(path, { headers: memberHeaders })).status).toBe(401);
      const headers = { Cookie: `__Host-veylo_session=${next}` };
      const shared = v.parse(pullSchema, await (await request(path, { headers })).json());
      expect(shared.events.map((event) => event.item)).toEqual([item]);
    } finally {
      fresh.close(1000);
    }
  } finally {
    stale.close(1000);
  }
}, 15000);

test("leaving closes the member's socket and freezes shared writes until the owner rotates", async () => {
  const leaver = await registerWorkspaceMember("leaver-token");
  const editor = await registerWorkspaceMember("remaining-editor-token");
  const { workspaceId, envelope, access, join } = await provisionSharedWorkspace(
    leaver.memberHeaders,
    leaver.memberVault,
  );
  const workspacePath = `/workspaces/${workspaceId}`;
  const pending = { id: crypto.randomUUID(), token: "C".repeat(43), encryptedKey: envelope };
  const invite = (input: typeof pending & { role?: string; keyVersion?: number }) =>
    request(`${workspacePath}/invitations`, { method: "POST", body: JSON.stringify(input) });
  const enter = (recipient: typeof leaver, offer: typeof pending, keyVersion = 1) => {
    const membershipId = crypto.randomUUID();
    return request("/workspaces/join", {
      method: "POST",
      headers: recipient.memberHeaders,
      body: JSON.stringify({
        id: offer.id,
        token: offer.token,
        keyVersion,
        membershipId,
        access: { ...join.access, vaultId: recipient.memberVault, membershipId },
      }),
    });
  };
  expect((await invite({ ...pending, role: "editor" })).status).toBe(201);
  expect((await enter(editor, pending)).status).toBe(200);
  const unused = { ...pending, id: crypto.randomUUID() };
  expect((await invite(unused)).status).toBe(201);
  const leaverWorkspaces = v.parse(v.array(workspaceSchema), await (
    await request("/workspaces", { headers: leaver.memberHeaders })
  ).json());
  const memberId = requireValue(leaverWorkspaces.find((w) => w.id === workspaceId)?.membershipId);
  const leavePath = `${workspacePath}/members/${memberId}`;
  const leave = { method: "DELETE", body: "{}" };
  for (const headers of [undefined, editor.memberHeaders]) {
    expect((await request(leavePath, { ...leave, headers })).status).toBe(404);
  }
  const leaverSession = await tokenHash("leaver-token");
  await db.prepare("update sessions set reauth_at = 0 where id = ?").bind(leaverSession).run();
  expect((await request(leavePath, { ...leave, headers: leaver.memberHeaders })).status).toBe(403);
  await db.prepare("update sessions set reauth_at = ? where id = ?").bind(Date.now(), leaverSession).run();

  const syncPath = `/sync?workspace=${workspaceId}`;
  const socketPath = `/sync/socket?workspace=${workspaceId}`;
  const socket = await connect("leaver-token", socketPath);
  const retaining = await connect("remaining-editor-token", `${socketPath}&notify=selective`);
  const item = encryptedItem({ vaultId: workspaceId });
  const push = { method: "POST", body: JSON.stringify({ id: item.revisionId, baseVersion: 0, item }) };
  const asset = { id: crypto.randomUUID(), vaultId: workspaceId, keyVersion: 1, wrappedKey: envelope, content: envelope };
  const filePath = `/files/${asset.id}`;
  try {
    expect((await request("/sync", push)).status).toBe(200);
    expect((await request(filePath, { method: "PUT", body: JSON.stringify(asset) })).status).toBe(200);
    expect((await request(filePath, { headers: leaver.memberHeaders })).status).toBe(200);
    const closed = new Promise<number>((resolve) => {
      socket.addEventListener("close", ({ code }) => resolve(code), { once: true });
    });
    const status = receive(retaining, "status");
    expect((await request(leavePath, { ...leave, headers: leaver.memberHeaders })).status).toBe(200);
    expect(await closed).toBe(4004);
    const update = v.parse(syncStatusSchema, JSON.parse(await status));
    const workspaces = v.parse(v.array(workspaceSchema), await (
      await request("/workspaces", { headers: editor.memberHeaders })
    ).json());
    expect(update.workspaceList).toEqual(workspaces);
    expect(update.workspaces).toBe(await workspaceFingerprint(workspaces));
    const remaining = requireValue(workspaces.find((workspace) => workspace.id === workspaceId));
    expect(remaining.membershipId).toBeDefined();
    expect(remaining).toMatchObject({ joinedKeyVersion: 1, rotationPending: true, keyVersion: 1 });
    expect((await request(syncPath, { headers: leaver.memberHeaders })).status).toBe(404);
    expect((await request(socketPath, { headers: { ...leaver.memberHeaders, Upgrade: "websocket" } })).status).toBe(404);
    expect((await request(filePath, { headers: leaver.memberHeaders })).status).toBe(404);
    expect((await request(syncPath, { headers: editor.memberHeaders })).status).toBe(200);
    expect((await request(filePath, { headers: editor.memberHeaders })).status).toBe(200);
    expect((await enter(leaver, unused)).status).toBe(409);
    expect((await invite({ ...unused, id: crypto.randomUUID() })).status).toBe(409);
    expect((await request(workspacePath, { method: "PUT", body: JSON.stringify({ metadata: envelope, keyVersion: 1 }) })).status).toBe(409);
    for (const headers of [undefined, editor.memberHeaders]) {
      expect((await request("/sync", { ...push, headers })).status).toBe(403);
      expect((await request(filePath, { method: "PUT", body: JSON.stringify(asset), headers })).status).toBe(403);
    }
    const rejected = receive(retaining, "error");
    retaining.send(push.body);
    expect(errorMessage(await rejected)).toMatchObject({ status: 403, data: { error: "WORKSPACE_READ_ONLY" } });
    const personal = encryptedItem({ vaultId: legacy.bundle.vaults[0].id });
    expect((await request("/sync", { ...push, body: JSON.stringify({ id: personal.revisionId, baseVersion: 0, item: personal }) })).status).toBe(200);

    expect((await request(`${workspacePath}/stop-sharing`, {
      method: "POST",
      body: JSON.stringify({ baseVersion: 1, access, metadata: envelope }),
    })).status).toBe(200);
    expect((await request("/sync", push)).status).toBe(422);
    const renewed = { ...unused, id: crypto.randomUUID(), keyVersion: 2 };
    expect((await invite(renewed)).status).toBe(201);
    const oldClient = await request("/workspaces/join", {
      method: "POST", headers: leaver.memberHeaders,
      body: JSON.stringify({ id: renewed.id, token: renewed.token, keyVersion: 2, access: join.access }),
    });
    expect(oldClient.status).toBe(409);
    expect(await oldClient.json()).toEqual({ error: "CLIENT_UPDATE_REQUIRED" });
    expect((await enter(leaver, renewed, 2)).status).toBe(200);
    expect((await request("/sync", { ...push, headers: leaver.memberHeaders })).status).toBe(422);
    expect((await request(leavePath, { ...leave, headers: leaver.memberHeaders })).status).toBe(404);
    expect((await request(syncPath, { headers: leaver.memberHeaders })).status).toBe(200);
  } finally {
    socket.close(1000);
    retaining.close(1000);
  }
}, 15000);

async function registerWorkspaceMember(token = "member-token") {
  const memberId = crypto.randomUUID();
  const memberVault = crypto.randomUUID();
  const deviceId = crypto.randomUUID();
  const memberBundle = {
    ...legacy.bundle,
    id: memberId,
    vaults: [{ ...legacy.bundle.vaults[0], id: memberVault }],
  };
  await db.batch([
    db
      .prepare("INSERT INTO users (id, bundle, created_at) VALUES (?, ?, ?)")
      .bind(memberId, JSON.stringify(memberBundle), Date.now()),
    db
      .prepare(
        "INSERT INTO vaults (id, user_id, kind, key_version, updated_at) VALUES (?, ?, 'notes', 1, ?)",
      )
      .bind(memberVault, memberId, Date.now()),
    db
      .prepare(
        "INSERT INTO devices (id, user_id, token_hash, name, status, created_at, last_seen_at) VALUES (?, ?, ?, 'member', 'approved', ?, ?)",
      )
      .bind(deviceId, memberId, deviceId, Date.now(), Date.now()),
    db
      .prepare(
        "INSERT INTO sessions (id, user_id, device_id, expires_at, reauth_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .bind(
        await tokenHash(token),
        memberId,
        deviceId,
        Date.now() + 600000,
        Date.now(),
        Date.now(),
      ),
  ]);
  const memberHeaders = { Cookie: `__Host-veylo_session=${token}` };
  return { memberVault, memberHeaders, memberId, deviceId };
}

async function provisionSharedWorkspace(
  memberHeaders: { Cookie: string },
  memberVault: `${string}-${string}-${string}-${string}-${string}`,
) {
  const workspaceId = crypto.randomUUID();
  const envelope = legacy.bundle.vaults[0].master;
  const access = { vaultId: legacy.bundle.vaults[0].id, keyVersion: 1, wrappedKey: envelope };
  const workspace = { id: workspaceId, ownerId: legacy.bundle.id, metadata: envelope, access };
  expect(
    (await request("/workspaces", { method: "POST", body: JSON.stringify(workspace) })).status,
  ).toBe(201);
  expect((await request(`/sync?workspace=${workspaceId}`, { headers: memberHeaders })).status).toBe(
    404,
  );
  const upgrade = await request(`/sync/socket?workspace=${workspaceId}`, {
    headers: { ...memberHeaders, Upgrade: "websocket" },
  });
  expect(upgrade.status).toBe(404);
  expect(upgrade.webSocket).toBeFalsy();
  const id = crypto.randomUUID();
  const token = "A".repeat(43);
  expect(
    (
      await request(`/workspaces/${workspaceId}/invitations`, {
        method: "POST",
        body: JSON.stringify({ id, token, encryptedKey: envelope, role: "viewer" }),
      })
    ).status,
  ).toBe(201);
  const legacySocket = await request(`/pages/${crypto.randomUUID()}/socket?workspace=${workspaceId}`, {
    headers: { Upgrade: "websocket" },
  });
  expect(legacySocket.status).toBe(409);
  const joinMembershipId = crypto.randomUUID();
  const join = {
    id,
    token,
    membershipId: joinMembershipId,
    access: { ...access, vaultId: memberVault, membershipId: joinMembershipId },
    keyVersion: 1,
  };
  expect(
    (
      await request("/workspaces/join", {
        method: "POST",
        headers: memberHeaders,
        body: JSON.stringify({ ...join, membershipId: undefined }),
      })
    ).status,
  ).toBe(409);
  expect(
    (
      await request("/workspaces/join", {
        method: "POST",
        headers: memberHeaders,
        body: JSON.stringify({ ...join, role: "editor" }),
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await request("/workspaces/join", {
        method: "POST",
        headers: memberHeaders,
        body: JSON.stringify(join),
      })
    ).status,
  ).toBe(409);
  expect(
    (
      await request(`/workspaces/${workspaceId}`, {
        method: "PUT",
        headers: memberHeaders,
        body: JSON.stringify({ metadata: envelope, keyVersion: 1 }),
      })
    ).status,
  ).toBe(403);
  return { workspaceId, envelope, access, join };
}

async function confirmViewerAndGrantEdit(
  workspaceId: string,
  member: Parameters<typeof receive>[0],
  headers: { Cookie: string },
  envelope: (typeof legacy.bundle.vaults)[number]["master"],
) {
  const workspaces = v.parse(v.array(workspaceSchema), await (await request("/workspaces", { headers })).json());
  expect(workspaces.find((w) => w.id === workspaceId)?.role).toBe("viewer");
  const path = `/workspaces/${workspaceId}/members`;
  const rows = v.parse(v.array(workspaceMemberSchema), await (await request(path)).json());
  const memberPath = `${path}/${requireValue(rows[0]).id}`;
  expect(await (await request(path, { headers })).json()).toEqual(
    rows.map(({ userId, role }) => ({ userId, role })),
  );
  const update = { method: "PUT", body: JSON.stringify({ role: "editor" }) };
  expect((await request(memberPath, { ...update, headers })).status).toBe(403);
  const item = encryptedItem({ vaultId: workspaceId });
  await assertViewerCannotWrite(member, headers, item);
  const asset = {
    id: crypto.randomUUID(),
    vaultId: workspaceId,
    keyVersion: 1,
    wrappedKey: envelope,
    content: envelope,
  };
  expect(
    (await request(`/files/${asset.id}`, { method: "PUT", headers, body: JSON.stringify(asset) }))
      .status,
  ).toBe(403);
  expect((await request(memberPath, update)).status).toBe(200);
  return memberPath;
}

async function assertViewerCannotWrite(
  member: Parameters<typeof receive>[0],
  headers: { Cookie: string },
  item: ReturnType<typeof encryptedItem>,
) {
  const body = JSON.stringify({ id: item.revisionId, baseVersion: 0, item });
  const response = await request("/sync", { method: "POST", headers, body });
  expect(response.status).toBe(403);
  expect(await response.json()).toEqual({ error: "WORKSPACE_READ_ONLY" });
  const reply = receive(member, "error");
  member.send(body);
  expect(errorMessage(await reply)).toMatchObject({
    status: 403,
    data: { error: "WORKSPACE_READ_ONLY" },
  });
}

async function confirmDowngrade(
  memberPath: string,
  {
    item,
    asset,
    member,
    memberHeaders,
  }: Pick<WorkspaceRotation, "item" | "asset" | "member" | "memberHeaders">,
) {
  expect(
    (await request(memberPath, { method: "PUT", body: JSON.stringify({ role: "viewer" }) })).status,
  ).toBe(200);
  await assertViewerCannotWrite(member, memberHeaders, item);
  expect(
    (await request(`/sync?workspace=${item.vaultId}`, { headers: memberHeaders })).status,
  ).toBe(200);
  expect(await (await request(`/files/${asset.id}`, { headers: memberHeaders })).json()).toEqual(
    asset,
  );
}

async function confirmSharedPageAndAttachment({
  sharedPage,
  workspaceId,
  member,
  owner,
  memberHeaders,
  envelope,
  memberVault,
}: {
  sharedPage: string;
  workspaceId: string;
  member: Parameters<typeof receive>[0];
  owner: Parameters<typeof receive>[0];
  memberHeaders: { Cookie: string };
  envelope: (typeof legacy.bundle.vaults)[number]["master"];
  memberVault: string;
}) {
  const item = encryptedItem({ id: sharedPage, vaultId: workspaceId });
  const ack = receive(member, "ack");
  const event = receive(owner, "sync");
  member.send(JSON.stringify({ id: item.revisionId, baseVersion: 0, item }));
  const saved = eventMessage(await ack);
  expect(saved.item).toEqual(item);
  expect(v.parse(pageSocketMessageSchema, JSON.parse(await event))).toEqual({
    type: "sync",
    pageId: sharedPage,
    cursor: saved.cursor,
  });
  const shared = v.parse(
    pullSchema,
    await (await request(`/sync?workspace=${workspaceId}`, { headers: memberHeaders })).json(),
  );
  expect(shared.events.map((e) => e.item)).toEqual([item]);
  const personal = v.parse(
    pullSchema,
    await (await request("/sync", { headers: memberHeaders })).json(),
  );
  expect(personal.events).toEqual([]);
  const asset = {
    id: crypto.randomUUID(),
    vaultId: workspaceId,
    keyVersion: 1,
    wrappedKey: envelope,
    content: envelope,
  };
  expect(
    (
      await request(`/files/${asset.id}`, {
        method: "PUT",
        headers: memberHeaders,
        body: JSON.stringify(asset),
      })
    ).status,
  ).toBe(200);
  expect(await (await request(`/files/${asset.id}`)).json()).toEqual(asset);
  const rejected = receive(member, "error");
  const wrong = { ...item, vaultId: memberVault, revisionId: crypto.randomUUID() };
  member.send(JSON.stringify({ id: wrong.revisionId, baseVersion: 1, item: wrong }));
  expect(errorMessage(await rejected).status).toBe(403);
  return { item, asset };
}

type WorkspaceRotation = {
  envelope: (typeof legacy.bundle.vaults)[number]["master"];
  workspaceId: string;
  access: Awaited<ReturnType<typeof provisionSharedWorkspace>>["access"];
  asset: Awaited<ReturnType<typeof confirmSharedPageAndAttachment>>["asset"];
  memberHeaders: { Cookie: string };
  join: Awaited<ReturnType<typeof provisionSharedWorkspace>>["join"];
  item: Awaited<ReturnType<typeof confirmSharedPageAndAttachment>>["item"];
  member: Parameters<typeof receive>[0];
  owner: Parameters<typeof receive>[0];
};

async function rotateWorkspaceAfterRevocation({
  envelope,
  workspaceId,
  access,
  asset,
  memberHeaders,
  join,
  item,
  member,
  owner,
}: WorkspaceRotation) {
  const unused = { id: crypto.randomUUID(), token: "B".repeat(43), encryptedKey: envelope };
  expect(
    (
      await request(`/workspaces/${workspaceId}/invitations`, {
        method: "POST",
        body: JSON.stringify(unused),
      })
    ).status,
  ).toBe(201);
  // Stopping legacy sharing also replaces the owner's membership ID.
  const closed = Promise.all([nextClose(member), nextClose(owner)]);
  expect(
    (
      await request(`/workspaces/${workspaceId}/stop-sharing`, {
        method: "POST",
        body: JSON.stringify({ access, metadata: envelope, baseVersion: 1 }),
      })
    ).status,
  ).toBe(200);
  for (const path of [`/sync?workspace=${workspaceId}`, `/files/${asset.id}`])
    expect((await request(path, { headers: memberHeaders })).status).toBe(404);
  expect(
    (
      await request(`/sync/socket?workspace=${workspaceId}`, {
        headers: { ...memberHeaders, Upgrade: "websocket" },
      })
    ).status,
  ).toBe(404);
  const unusedMembership = crypto.randomUUID();
  expect(
    (
      await request("/workspaces/join", {
        method: "POST",
        headers: memberHeaders,
        body: JSON.stringify({
          ...join,
          id: unused.id,
          token: unused.token,
          membershipId: unusedMembership,
          access: { ...join.access, membershipId: unusedMembership },
        }),
      })
    ).status,
  ).toBe(409);
  const stale = { ...item, revisionId: crypto.randomUUID() };
  expect(
    (
      await request("/sync", {
        method: "POST",
        body: JSON.stringify({ id: stale.revisionId, baseVersion: 1, item: stale }),
      })
    ).status,
  ).toBe(422);
  expect(
    (
      await request("/sync", {
        method: "POST",
        headers: memberHeaders,
        body: JSON.stringify({ id: stale.revisionId, baseVersion: 1, item: stale }),
      })
    ).status,
  ).toBe(404);
  const changed = { code: 4004, reason: "WORKSPACE_ACCESS_CHANGED" };
  expect(await closed).toEqual([changed, changed]);
  const fresh = { ...item, keyVersion: 2, revisionId: crypto.randomUUID() };
  const reconnected = await connect("owner-token", `/sync/socket?workspace=${workspaceId}`);
  try {
    const nextAck = receive(reconnected, "ack");
    reconnected.send(JSON.stringify({ id: fresh.revisionId, baseVersion: 1, item: fresh }));
    expect(eventMessage(await nextAck)).toMatchObject({ item: fresh, version: 2 });
  } finally {
    reconnected.close(1000);
  }
  return unused;
}
