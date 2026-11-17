import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { commands } from "vitest/browser";
import { D1AccountRepository, D1ItemRepository, database, eq, schema } from "./index";
import { d1 } from "../../../tests/fixtures/d1";
import type { Statement } from "../../../tests/fixtures/d1-command";
import legacy from "../../../tests/fixtures/legacy-backup.json";
import { encryptedItem } from "../../../tests/fixtures/encrypted";
import { keyBundleSchema, type Mutation, type Workspace } from "@veylo/shared";
import { getTableConfig } from "drizzle-orm/sqlite-core";

beforeAll(async () => {
  await commands.d1("init");
});
afterAll(async () => {
  vi.restoreAllMocks();
  await commands.d1("dispose");
});
const accounts = new D1AccountRepository(d1);
const items = new D1ItemRepository(d1);

async function register(history = 0) {
  const bundle = keyBundleSchema.parse({
    ...legacy.bundle,
    id: crypto.randomUUID(),
    vaults: legacy.bundle.vaults.map((v) => ({
      ...v,
      id: crypto.randomUUID(),
      keyVersion: history + 1,
      previous: Array.from({ length: history }, (_, i) => ({
        keyVersion: i + 1,
        master: v.master,
        recovery: v.recovery,
      })),
    })),
  });
  const input = {
    bundle,
    deviceId: crypto.randomUUID(),
    deviceHash: crypto.randomUUID(),
    name: "test browser",
    sessionHash: crypto.randomUUID(),
    expiresAt: Date.now() + 600000,
    credential: {
      id: crypto.randomUUID(),
      publicKey: "AAAA",
      counter: 0,
      transports: ["internal"],
    },
  };
  await accounts.register(input);
  return input;
}
function mutation(vaultId: string, id: string = crypto.randomUUID(), baseVersion = 0): Mutation {
  const item = encryptedItem({ id, vaultId });
  return { id: item.revisionId, baseVersion, item };
}

it("isolates workspaces, grants membership once, and keeps account key rotation independent", async () => {
  const owner = await register();
  const member = await register();
  const outsider = await register();
  const access = {
    vaultId: owner.bundle.vaults[0].id,
    keyVersion: 1,
    wrappedKey: owner.bundle.vaults[0].master,
  };
  const workspace: Workspace = {
    id: crypto.randomUUID(),
    ownerId: owner.bundle.id,
    metadata: access.wrappedKey,
    access,
  };
  const other = { ...workspace, id: crypto.randomUUID() };
  await accounts.createWorkspace(owner.bundle.id, workspace);
  await accounts.createWorkspace(owner.bundle.id, other);
  expect(await accounts.listWorkspaces(owner.bundle.id)).toHaveLength(3);
  expect(await accounts.vault(member.bundle.id, workspace.id)).toBeUndefined();
  const invite = {
    id: crypto.randomUUID(),
    workspaceId: workspace.id,
    tokenHash: "hashed-token",
    encryptedKey: access.wrappedKey,
    expiresAt: Date.now() + 60000,
  };
  await accounts.addInvitation(invite);
  expect(await accounts.invitation(invite.id, "wrong-token")).toBeUndefined();
  expect(await accounts.invitation(invite.id, invite.tokenHash)).toMatchObject({
    id: workspace.id,
  });
  const memberAccess = { ...access, vaultId: member.bundle.vaults[0].id };
  expect(
    await accounts.joinWorkspace(member.bundle.id, invite.id, invite.tokenHash, memberAccess),
  ).toBe(true);
  expect(
    await accounts.joinWorkspace(outsider.bundle.id, invite.id, invite.tokenHash, access),
  ).toBe(false);
  expect(await accounts.invitation(invite.id, invite.tokenHash)).toBeUndefined();
  expect(await accounts.listWorkspaces(member.bundle.id)).toContainEqual({
    ...workspace,
    keyVersion: 1,
    access: memberAccess,
  });
  expect(await accounts.vault(member.bundle.id, workspace.id)).toMatchObject({
    userId: owner.bundle.id,
    kind: "workspace",
  });
  expect(await accounts.vault(member.bundle.id, other.id)).toBeUndefined();
  expect(await accounts.approvedWorkspaceSessions(workspace.id)).toEqual(
    expect.arrayContaining([{ id: owner.sessionHash }, { id: member.sessionHash }]),
  );
  const personal = mutation(owner.bundle.vaults[0].id);
  const shared = mutation(workspace.id);
  await items.push(owner.bundle.id, personal);
  await items.push(owner.bundle.id, shared);
  await expect(
    items.push(owner.bundle.id, {
      ...shared,
      item: { ...shared.item, vaultId: other.id },
    }),
  ).rejects.toThrow("ITEM_NOT_FOUND");
  await items.push(owner.bundle.id, mutation(other.id));
  expect((await items.pull(owner.bundle.id, 0)).events.map((e) => e.item.id)).toEqual([
    personal.item.id,
  ]);
  expect((await items.pull(owner.bundle.id, 0, workspace.id)).events.map((e) => e.item.id)).toEqual(
    [shared.item.id],
  );
  await expect(
    items.push(owner.bundle.id, mutation(workspace.id, personal.item.id)),
  ).rejects.toThrow("ITEM_NOT_FOUND");
  await accounts.updateKeys(owner.bundle.id, owner.bundle, 1);
  expect(await accounts.vault(member.bundle.id, workspace.id)).toMatchObject({ keyVersion: 1 });
  const expiredId = crypto.randomUUID();
  await accounts.addInvitation({ ...invite, id: expiredId, expiresAt: Date.now() - 1 });
  expect(await accounts.invitation(expiredId, invite.tokenHash)).toBeUndefined();
  expect(
    await accounts.joinWorkspace(outsider.bundle.id, expiredId, invite.tokenHash, access),
  ).toBe(false);
});

it("atomically stops sharing, rejects stale rotations and invitations, and fences old writes", async () => {
  const owner = await register();
  const member = await register();
  const other = await register();
  const vault = owner.bundle.vaults[0];
  const workspace: Workspace = {
    id: crypto.randomUUID(),
    ownerId: owner.bundle.id,
    metadata: vault.master,
    access: { vaultId: vault.id, keyVersion: 1, wrappedKey: vault.master },
  };
  await accounts.createWorkspace(owner.bundle.id, workspace);
  const invitation = {
    id: crypto.randomUUID(),
    workspaceId: workspace.id,
    tokenHash: "token",
    encryptedKey: vault.master,
    expiresAt: Date.now() + 60000,
  };
  await accounts.addInvitation(invitation);
  await accounts.joinWorkspace(member.bundle.id, invitation.id, invitation.tokenHash, {
    ...workspace.access!,
    vaultId: member.bundle.vaults[0].id,
  });
  const pending = { ...invitation, id: crypto.randomUUID() };
  await accounts.addInvitation(pending);
  const change = mutation(workspace.id);
  await items.push(owner.bundle.id, change, member.bundle.id);
  const next = {
    ...workspace,
    keyVersion: 2,
    metadata: vault.recovery,
    access: { ...workspace.access!, wrappedKey: vault.recovery },
  };
  expect(await accounts.stopSharing(member.bundle.id, next, 1)).toBe(false);
  await d1
    .prepare(
      "CREATE TRIGGER test_stop_sharing_failure BEFORE DELETE ON workspace_invitations BEGIN SELECT RAISE(ABORT, 'test interruption'); END",
    )
    .run();
  try {
    await expect(accounts.stopSharing(owner.bundle.id, next, 1)).rejects.toThrow();
  } finally {
    await d1.prepare("DROP TRIGGER test_stop_sharing_failure").run();
  }
  expect(await accounts.vault(member.bundle.id, workspace.id)).toMatchObject({ keyVersion: 1 });
  expect(
    (await accounts.listWorkspaces(owner.bundle.id)).find((w) => w.id === workspace.id),
  ).toMatchObject({ metadata: workspace.metadata, access: workspace.access });
  expect(await accounts.invitation(pending.id, pending.tokenHash)).toBeDefined();
  const results = await Promise.all([
    accounts.stopSharing(owner.bundle.id, next, 1),
    accounts.stopSharing(owner.bundle.id, { ...next, access: workspace.access }, 1),
  ]);
  expect(results.filter(Boolean)).toHaveLength(1);
  const current = (await accounts.listWorkspaces(owner.bundle.id)).find(
    (w) => w.id === workspace.id,
  )!;
  expect(current.keyVersion).toBe(2);
  expect(await accounts.vault(member.bundle.id, workspace.id)).toBeUndefined();
  expect(await accounts.approvedWorkspaceSessions(workspace.id)).toEqual([
    { id: owner.sessionHash },
  ]);
  expect(await accounts.invitation(pending.id, pending.tokenHash)).toBeUndefined();
  expect(
    await accounts.joinWorkspace(other.bundle.id, pending.id, pending.tokenHash, workspace.access!),
  ).toBe(false);
  expect(
    (await accounts.addInvitation({ ...pending, id: crypto.randomUUID() }, 1)).meta.changes,
  ).toBe(0);
  const stale = mutation(workspace.id, change.item.id, 1);
  await expect(items.push(owner.bundle.id, stale)).rejects.toThrow("KEY_REFRESH_REQUIRED");
  await expect(items.push(owner.bundle.id, mutation(workspace.id))).rejects.toThrow(
    "KEY_REFRESH_REQUIRED",
  );
  const fresh = mutation(workspace.id, change.item.id, 1);
  fresh.item.keyVersion = 2;
  await expect(items.push(owner.bundle.id, fresh, member.bundle.id)).rejects.toThrow(
    "ITEM_NOT_FOUND",
  );
  expect(await items.push(owner.bundle.id, fresh)).toMatchObject({
    ok: true,
    event: { version: 2 },
  });
  const file = {
    id: crypto.randomUUID(),
    userId: owner.bundle.id,
    vaultId: workspace.id,
    objectKey: "test/2",
    createdAt: Date.now(),
  };
  expect((await accounts.addAttachment(file, 1)).meta.changes).toBe(0);
  expect((await accounts.addAttachment(file, 2, member.bundle.id)).meta.changes).toBe(0);
  expect((await accounts.addAttachment(file, 2)).meta.changes).toBe(1);
  expect(await accounts.stopSharing(owner.bundle.id, { ...next, metadata: vault.master }, 1)).toBe(
    false,
  );
  expect(
    (await accounts.listWorkspaces(owner.bundle.id)).find((w) => w.id === workspace.id),
  ).toEqual(current);
  const renewed = { ...pending, id: crypto.randomUUID() };
  await accounts.addInvitation(renewed, 2);
  expect(await accounts.stopSharing(owner.bundle.id, current, 1)).toBe(false);
  expect(await accounts.invitation(renewed.id, renewed.tokenHash)).toBeDefined();
});

it("renames personal and shared workspaces only for their owner", async () => {
  const owner = await register();
  const member = await register();
  const vault = owner.bundle.vaults[0];
  const workspace: Workspace = {
    id: crypto.randomUUID(),
    ownerId: owner.bundle.id,
    metadata: null,
    access: { vaultId: vault.id, keyVersion: 1, wrappedKey: vault.master },
  };
  await accounts.createWorkspace(owner.bundle.id, workspace);
  await accounts.renameWorkspace(owner.bundle.id, vault.id, vault.master);
  await accounts.renameWorkspace(owner.bundle.id, workspace.id, vault.master);
  expect((await accounts.listWorkspaces(owner.bundle.id)).map((w) => w.metadata)).toEqual([
    vault.master,
    vault.master,
  ]);
  await accounts.renameWorkspace(member.bundle.id, workspace.id, vault.recovery);
  expect(
    (await accounts.listWorkspaces(owner.bundle.id)).find((w) => w.id === workspace.id)?.metadata,
  ).toEqual(vault.master);
});

it("consumes a workspace invitation atomically when two accounts join concurrently", async () => {
  const owner = await register();
  const a = await register();
  const b = await register();
  const vault = owner.bundle.vaults[0];
  const access = { vaultId: vault.id, keyVersion: 1, wrappedKey: vault.master };
  const workspace = { id: crypto.randomUUID(), ownerId: owner.bundle.id, metadata: null, access };
  await accounts.createWorkspace(owner.bundle.id, workspace);
  const id = crypto.randomUUID();
  await accounts.addInvitation({
    id,
    workspaceId: workspace.id,
    tokenHash: "hash",
    encryptedKey: vault.master,
    expiresAt: Date.now() + 60000,
  });
  const result = await Promise.all([
    accounts.joinWorkspace(a.bundle.id, id, "hash", access),
    accounts.joinWorkspace(b.bundle.id, id, "hash", access),
  ]);
  expect(result.filter(Boolean)).toHaveLength(1);
});

it("registers account, credential, session and normalized vault keys atomically", async () => {
  const input = await register();
  expect(await accounts.account(input.bundle.id)).toMatchObject({
    bundle: input.bundle,
    bundleVersion: 1,
  });
  expect(await accounts.passkey(input.credential.id)).toMatchObject({
    ...input.credential,
    userId: input.bundle.id,
  });
  expect(await accounts.session(input.sessionHash)).toMatchObject({
    session: { userId: input.bundle.id, deviceId: input.deviceId },
    device: { status: "approved" },
  });
  expect(await accounts.vault(input.bundle.id, input.bundle.vaults[0].id)).toMatchObject({
    kind: "notes",
    keyVersion: 1,
  });
  const normalized = await database(d1).select().from(schema.vaultKeys);
  expect(normalized).toEqual(
    expect.arrayContaining(
      input.bundle.vaults.map(
        (v) =>
          expect.objectContaining({
            id: `${v.id}:1`,
            master: v.master,
            recovery: v.recovery,
          }) as unknown,
      ),
    ),
  );
  const newId = crypto.randomUUID();
  await expect(
    accounts.register({
      ...input,
      bundle: { ...input.bundle, id: newId },
      deviceId: crypto.randomUUID(),
    }),
  ).rejects.toThrow();
  expect(await accounts.account(newId)).toBeUndefined();
  expect(await accounts.account(input.bundle.id)).toBeDefined();
});

it("registers the maximum key history within D1's per-statement parameter limit", async () => {
  const input = await register(100);
  for (const vault of input.bundle.vaults) {
    const rows = await database(d1)
      .select()
      .from(schema.vaultKeys)
      .where(eq(schema.vaultKeys.vaultId, vault.id));
    expect(rows).toHaveLength(101);
    expect(new Set(rows.map((row) => row.keyVersion)).size).toBe(101);
  }
  expect((await accounts.account(input.bundle.id))?.bundle).toEqual(input.bundle);
});

it("consumes challenges exactly once and enforces purpose and strict expiry", async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    const id = crypto.randomUUID();
    const challenge = {
      id,
      challenge: "random",
      purpose: "login" as const,
      userId: null,
      sessionId: null,
      deviceId: crypto.randomUUID(),
      expiresAt: now + 1,
    };
    await accounts.addChallenge(challenge);
    expect(await accounts.consumeChallenge(id, "register")).toBeUndefined();
    expect(await accounts.consumeChallenge(id, "login")).toMatchObject(challenge);
    expect(await accounts.consumeChallenge(id, "login")).toBeUndefined();
    await accounts.addChallenge({ ...challenge, id: `${id}-expired`, expiresAt: now });
    expect(await accounts.consumeChallenge(`${id}-expired`, "login")).toBeUndefined();
  } finally {
    clock.mockRestore();
  }
});

it("expires sessions precisely and only lists active sessions owned by the account", async () => {
  const input = await register();
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    await accounts.startSession({
      id: "expired-" + crypto.randomUUID(),
      userId: input.bundle.id,
      deviceId: input.deviceId,
      expiresAt: now,
      reauthAt: now,
      createdAt: now,
    });
    expect(await accounts.listSessions(input.bundle.id)).toHaveLength(1);
    expect(await accounts.approvedSessions(input.bundle.id)).toEqual([{ id: input.sessionHash }]);
    expect(await accounts.approvedSessions(crypto.randomUUID())).toEqual([]);
    expect(await accounts.listSessions(crypto.randomUUID())).toEqual([]);
    clock.mockReturnValue(input.expiresAt);
    expect(await accounts.session(input.sessionHash)).toBeUndefined();
    expect(await accounts.listSessions(input.bundle.id)).toEqual([]);
    expect(await accounts.approvedSessions(input.bundle.id)).toEqual([]);
  } finally {
    clock.mockRestore();
  }
});

it("removes only expired auth data and preserves devices, keys, and note history", async () => {
  const input = await register();
  const vault = input.bundle.vaults[0];
  const workspace = {
    id: crypto.randomUUID(),
    ownerId: input.bundle.id,
    metadata: null,
    access: { vaultId: vault.id, keyVersion: 1, wrappedKey: vault.master },
  };
  await accounts.createWorkspace(input.bundle.id, workspace);
  const note = mutation(vault.id);
  await items.push(input.bundle.id, note);
  const db = database(d1);
  const protectedTables = [
    schema.users,
    schema.devices,
    schema.passkeys,
    schema.vaults,
    schema.vaultKeys,
    schema.items,
    schema.itemRevisions,
    schema.syncEvents,
    schema.workspaces,
    schema.workspaceMembers,
  ];
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    for (const expiresAt of [now - 1, now, now + 1]) {
      for (const purpose of ["register", "login", "reauth", "add-passkey"] as const)
        await accounts.addChallenge({
          id: crypto.randomUUID(),
          challenge: "random",
          purpose,
          deviceId: input.deviceId,
          expiresAt,
        });
      await accounts.startSession({
        id: crypto.randomUUID(),
        userId: input.bundle.id,
        deviceId: input.deviceId,
        expiresAt,
        reauthAt: now,
        createdAt: now,
      });
      await accounts.addInvitation({
        id: crypto.randomUUID(),
        workspaceId: workspace.id,
        tokenHash: "hash",
        encryptedKey: vault.master,
        expiresAt,
      });
    }
    const tables = [schema.challenges, schema.sessions, schema.workspaceInvitations];
    const active = await Promise.all(
      tables.map(async (table) =>
        (await db.select().from(table)).filter((row) => row.expiresAt > now),
      ),
    );
    const before = await Promise.all(protectedTables.map((table) => db.select().from(table)));
    await accounts.removeExpiredAuthData();
    expect(await Promise.all(tables.map((table) => db.select().from(table)))).toEqual(active);
    await accounts.removeExpiredAuthData();
    expect(await Promise.all(tables.map((table) => db.select().from(table)))).toEqual(active);
    expect(await Promise.all(protectedTables.map((table) => db.select().from(table)))).toEqual(
      before,
    );
    expect(await accounts.session(input.sessionHash)).toBeTruthy();
  } finally {
    clock.mockRestore();
  }
});

it("advances credential counters with compare-and-swap and rejects concurrent stale updates", async () => {
  const input = await register();
  const results = await Promise.all([
    accounts.advanceCounter(input.credential.id, 0, 1),
    accounts.advanceCounter(input.credential.id, 0, 2),
  ]);
  expect(results.filter(Boolean)).toHaveLength(1);
  expect((await accounts.passkey(input.credential.id))?.counter).toBe(
    results.find(Boolean)!.counter,
  );
  expect(await accounts.advanceCounter("missing", 0, 1)).toBeUndefined();
});

it("ends every account session without losing device approval or affecting other accounts", async () => {
  const input = await register();
  const other = await register();
  await accounts.startSession({
    id: crypto.randomUUID(),
    userId: input.bundle.id,
    deviceId: input.deviceId,
    expiresAt: Date.now() + 60000,
    reauthAt: Date.now(),
    createdAt: Date.now(),
  });
  expect(await accounts.listSessions(input.bundle.id)).toHaveLength(2);
  await accounts.removeSessions(input.bundle.id);
  await accounts.removeSessions(input.bundle.id);
  expect(await accounts.listSessions(input.bundle.id)).toEqual([]);
  expect(await accounts.session(input.sessionHash)).toBeUndefined();
  expect(await accounts.session(other.sessionHash)).toBeTruthy();
  expect(await accounts.deviceByToken(input.bundle.id, input.deviceHash)).toMatchObject({
    status: "approved",
  });
});

it("reauthenticates only the selected session and removes it on logout", async () => {
  const input = await register();
  const now = Date.now() + 100;
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    await accounts.reauthenticate(input.sessionHash);
    expect((await accounts.session(input.sessionHash))?.session.reauthAt).toBe(now);
    await accounts.removeSession(input.sessionHash);
    expect(await accounts.session(input.sessionHash)).toBeUndefined();
  } finally {
    clock.mockRestore();
  }
});

it("approves pending devices once, isolates account tokens, and revokes all their sessions", async () => {
  const input = await register();
  const other = await register();
  const now = Date.now();
  const device = {
    id: crypto.randomUUID(),
    userId: input.bundle.id,
    tokenHash: crypto.randomUUID(),
    name: "pending browser",
    status: "pending" as const,
    createdAt: now,
    lastSeenAt: now,
  };
  expect(await accounts.addDevice(device)).toMatchObject(device);
  expect(await accounts.deviceByToken(other.bundle.id, device.tokenHash)).toBeUndefined();
  expect(await accounts.deviceByToken(input.bundle.id, device.tokenHash)).toMatchObject(device);
  expect(await accounts.changeDevice(other.bundle.id, device.id, "approve")).toBe(false);
  const results = await Promise.all([
    accounts.changeDevice(input.bundle.id, device.id, "approve"),
    accounts.changeDevice(input.bundle.id, device.id, "approve"),
  ]);
  expect(results.filter(Boolean)).toHaveLength(1);
  expect(await accounts.changeDevice(input.bundle.id, device.id, "approve")).toBe(false);
  await accounts.startSession({
    id: crypto.randomUUID(),
    userId: input.bundle.id,
    deviceId: device.id,
    expiresAt: now + 10000,
    reauthAt: now,
    createdAt: now,
  });
  expect(await accounts.listSessions(input.bundle.id)).toHaveLength(2);
  expect(await accounts.approvedSessions(input.bundle.id)).toHaveLength(2);
  expect(await accounts.changeDevice(input.bundle.id, device.id, "revoke")).toBe(true);
  expect(await accounts.listSessions(input.bundle.id)).toHaveLength(1);
  expect(await accounts.approvedSessions(input.bundle.id)).toEqual([{ id: input.sessionHash }]);
  expect(await accounts.changeDevice(input.bundle.id, device.id, "approve")).toBe(false);
  expect(await accounts.changeDevice(input.bundle.id, device.id, "revoke")).toBe(false);
  expect(await accounts.changeDevice(input.bundle.id, crypto.randomUUID(), "revoke")).toBe(false);
  const listed = await accounts.listDevices(input.bundle.id);
  expect(listed).toHaveLength(2);
  expect(listed.find((d) => d.id === device.id)?.status).toBe("revoked");
  expect(listed.every((d) => !("tokenHash" in d))).toBe(true);
  expect(await accounts.vault(other.bundle.id, input.bundle.vaults[0].id)).toBeUndefined();
});

it("preserves the last approved device and its sessions, including concurrent revocations", async () => {
  const input = await register();
  await register(); // Another account's device cannot keep this account accessible.
  await expect(accounts.changeDevice(input.bundle.id, input.deviceId, "revoke")).rejects.toThrow(
    "LAST_APPROVED_DEVICE",
  );
  expect(await accounts.session(input.sessionHash)).toBeTruthy();
  const second = await accounts.addDevice({
    id: crypto.randomUUID(),
    userId: input.bundle.id,
    tokenHash: crypto.randomUUID(),
    name: "second browser",
    status: "pending",
    createdAt: Date.now(),
    lastSeenAt: Date.now(),
  });
  await expect(accounts.changeDevice(input.bundle.id, input.deviceId, "revoke")).rejects.toThrow(
    "LAST_APPROVED_DEVICE",
  );
  await accounts.changeDevice(input.bundle.id, second!.id, "approve");
  const results = await Promise.allSettled([
    accounts.changeDevice(input.bundle.id, input.deviceId, "revoke"),
    accounts.changeDevice(input.bundle.id, second!.id, "revoke"),
  ]);
  expect(results.filter((r) => r.status === "fulfilled" && r.value)).toHaveLength(1);
  expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
  expect(
    (await accounts.listDevices(input.bundle.id)).filter((d) => d.status === "approved"),
  ).toHaveLength(1);
});

it("updates only the named account device and preserves its approval and tokens", async () => {
  const input = await register();
  const other = await register();
  await accounts.updateDeviceName(other.bundle.id, input.deviceId, "wrong account");
  expect((await accounts.listDevices(input.bundle.id))[0].name).toBe(input.name);
  const before = await accounts.deviceByToken(input.bundle.id, input.deviceHash);
  await accounts.updateDeviceName(input.bundle.id, input.deviceId, "Windows · Chrome 142.0.0.0");
  expect(await accounts.deviceByToken(input.bundle.id, input.deviceHash)).toEqual({
    ...before,
    name: "Windows · Chrome 142.0.0.0",
  });
  expect((await accounts.listDevices(other.bundle.id))[0].name).toBe(other.name);
});

it("updates a key bundle with CAS and atomically projects current and historical key rows", async () => {
  const input = await register();
  const next = {
    ...input.bundle,
    vaults: input.bundle.vaults.map((v) => ({
      ...v,
      keyVersion: 2,
      previous: [{ keyVersion: 1, master: v.master, recovery: v.recovery }],
    })),
  };
  expect(await accounts.updateKeys(input.bundle.id, next, 1)).toMatchObject({
    bundleVersion: 2,
    bundle: next,
  });
  expect(await accounts.updateKeys(input.bundle.id, input.bundle, 1)).toBeUndefined();
  expect((await accounts.account(input.bundle.id))?.bundle).toEqual(next);
  expect((await accounts.vault(input.bundle.id, next.vaults[0].id))?.keyVersion).toBe(2);
  const rows = await database(d1).select().from(schema.vaultKeys);
  for (const vault of next.vaults)
    for (const version of [1, 2])
      expect(rows.find((row) => row.id === `${vault.id}:${version}`)).toMatchObject({
        vaultId: vault.id,
        keyVersion: version,
        master: vault.master,
        recovery: vault.recovery,
      });
});

it("creates exactly one sync event and revision per mutation and rejects mutation ID reuse", async () => {
  const input = await register();
  const m = mutation(input.bundle.vaults[0].id);
  const saved = await items.push(input.bundle.id, m);
  expect(saved).toMatchObject({ ok: true, event: { mutationId: m.id, item: m.item, version: 1 } });
  expect(await items.push(input.bundle.id, m)).toEqual(saved);
  await expect(
    items.push(input.bundle.id, { ...m, item: { ...m.item, deleted: true } }),
  ).rejects.toThrow("MUTATION_REUSE");
  const page = await items.pull(input.bundle.id, 0);
  expect(page.events).toHaveLength(1);
  expect(page.more).toBe(false);
  expect(await database(d1).select().from(schema.itemRevisions)).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: m.id, version: 1, ciphertext: m.item })]),
  );
});

it("preserves remote content on stale CAS and never discloses or overwrites another account's item", async () => {
  const input = await register();
  const other = await register();
  const vaultId = input.bundle.vaults[0].id;
  const m = mutation(vaultId);
  await items.push(input.bundle.id, m);
  const next = mutation(vaultId, m.item.id, 1);
  next.item.deleted = true;
  expect(await items.push(input.bundle.id, next)).toMatchObject({
    ok: true,
    event: { version: 2, item: next.item },
  });
  const stale = mutation(vaultId, m.item.id, 1);
  expect(await items.push(input.bundle.id, stale)).toEqual({
    ok: false,
    item: next.item,
    version: 2,
  });
  await expect(
    items.push(other.bundle.id, mutation(other.bundle.vaults[0].id, m.item.id)),
  ).rejects.toThrow("ITEM_NOT_FOUND");
  await expect(items.push(other.bundle.id, mutation(vaultId, m.item.id, 2))).rejects.toThrow(
    "ITEM_NOT_FOUND",
  );
  await expect(
    items.push(input.bundle.id, mutation(vaultId, crypto.randomUUID(), 1)),
  ).rejects.toThrow("ITEM_NOT_FOUND");
  expect((await items.pull(input.bundle.id, 0)).events.map((e) => e.version)).toEqual([1, 2]);
  expect(await items.pull(other.bundle.id, 0)).toEqual({ events: [], cursor: 0, more: false });
});

it("allows exactly one competing CAS update and returns the winner to the loser", async () => {
  const input = await register();
  const m = mutation(input.bundle.vaults[0].id);
  await items.push(input.bundle.id, m);
  const candidates = [
    mutation(m.item.vaultId, m.item.id, 1),
    mutation(m.item.vaultId, m.item.id, 1),
  ];
  const results = await Promise.all(
    candidates.map((candidate) => items.push(input.bundle.id, candidate)),
  );
  const winner = results.find((r) => r.ok)!;
  const loser = results.find((r) => !r.ok)!;
  expect(winner.ok).toBe(true);
  if (winner.ok) expect(loser).toEqual({ ok: false, item: winner.event.item, version: 2 });
  expect((await items.pull(input.bundle.id, 0)).events).toHaveLength(2);
});

it("rejects competing payloads that reuse a mutation ID even when neither initial lookup sees it", async () => {
  const input = await register();
  const original = mutation(input.bundle.vaults[0].id);
  const altered = {
    ...original,
    item: { ...original.item, content: { ...original.item.content, data: "BBBB" } },
  };
  const results = await Promise.allSettled([
    items.push(input.bundle.id, original),
    items.push(input.bundle.id, altered),
  ]);
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
  const rejected = results.find((result) => result.status === "rejected");
  expect(rejected && (rejected.reason as Error).message).toContain("MUTATION_REUSE");
  expect((await items.pull(input.bundle.id, 0)).events).toHaveLength(1);
});

it("uses owner and vault indexes for every personal sync query without scanning all items", async () => {
  const owner = await register();
  const other = await register();
  const personal = mutation(owner.bundle.vaults[0].id);
  await items.push(owner.bundle.id, personal);
  await items.push(other.bundle.id, mutation(other.bundle.vaults[0].id));
  const prepare = d1.prepare.bind(d1);
  const queries = vi.spyOn(d1, "prepare");
  try {
    const page = await items.pull(owner.bundle.id, 0);
    expect(page.events.map((event) => event.item.id)).toEqual([personal.item.id]);
    const statements = queries.mock.results.map(({ value }) => value as Statement);
    expect(statements).toHaveLength(3);
    for (const { sql, params } of statements) {
      const plan = await prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .bind(...params)
        .all<{ detail: string }>();
      const details = plan.results.map((row) => row.detail).join("\n");
      expect(details).not.toMatch(/\bSCAN i\b/);
      expect(details).toContain("INDEX vaults_user_kind (user_id=?)");
      expect(details).toContain("INDEX items_vault (vault_id=?)");
    }
  } finally {
    queries.mockRestore();
  }
});

it("paginates 101 ordered events without omissions and rejects a cursor beyond account history", async () => {
  const input = await register();
  const vaultId = input.bundle.vaults[0].id;
  const id = crypto.randomUUID();
  expect(await items.pull(input.bundle.id, 0)).toEqual({ events: [], cursor: 0, more: false });
  await expect(items.pull(input.bundle.id, 1)).rejects.toThrow("SYNC_ROLLBACK");
  for (let version = 0; version < 101; version++) {
    await items.push(input.bundle.id, mutation(vaultId, id, version));
    if (version === 99) {
      const exactPage = await items.pull(input.bundle.id, 0);
      expect(exactPage.events).toHaveLength(100);
      expect(exactPage.more).toBe(false);
    }
  }
  const first = await items.pull(input.bundle.id, 0);
  expect(first.events).toHaveLength(100);
  expect(first.more).toBe(true);
  expect(first.events.map((e) => e.version)).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
  expect(first.cursor).toBe(first.events.at(-1)!.cursor);
  const last = await items.pull(input.bundle.id, first.cursor);
  expect(last.events.map((e) => e.version)).toEqual([101]);
  expect(last.more).toBe(false);
  expect(await items.pull(input.bundle.id, last.cursor)).toEqual({
    events: [],
    cursor: last.cursor,
    more: false,
  });
  await expect(items.pull(input.bundle.id, last.cursor + 1)).rejects.toThrow("SYNC_ROLLBACK");
});

it("paginates large ciphertext by bytes without losing events or stalling", async () => {
  const input = await register();
  const expected = [];
  for (const size of [400_000, 400_000, 400_000, 1_000_000, 400_000]) {
    const next = mutation(input.bundle.vaults[0].id);
    next.item.content.data = "A".repeat(size);
    expected.push(next.id);
    await items.push(input.bundle.id, next);
  }
  const seen = [];
  let cursor = 0;
  for (const count of [2, 1, 1, 1]) {
    const page = await items.pull(input.bundle.id, cursor);
    expect(page.events).toHaveLength(count);
    expect(page.cursor).toBeGreaterThan(cursor);
    seen.push(...page.events.map((event) => event.mutationId));
    cursor = page.cursor;
    expect(page.more).toBe(seen.length < expected.length);
  }
  expect(seen).toEqual(expected);
  expect(await items.pull(input.bundle.id, cursor)).toEqual({ events: [], cursor, more: false });
});

it("inserts attachment metadata idempotently under foreign-key constraints", async () => {
  const input = await register();
  const attachment = {
    id: crypto.randomUUID(),
    userId: input.bundle.id,
    vaultId: input.bundle.vaults[0].id,
    objectKey: "account/file",
    createdAt: Date.now(),
  };
  await accounts.addAttachment(attachment);
  await accounts.addAttachment(attachment);
  expect(await accounts.attachment(attachment.id)).toEqual(attachment);
  expect(await accounts.attachment(crypto.randomUUID())).toBeUndefined();
  const stored = await database(d1).select().from(schema.attachments);
  expect(stored.filter((row) => row.id === attachment.id)).toEqual([attachment]);
});

it("keeps declared columns, indexes and foreign keys consistent with the applied migrations", async () => {
  for (const table of Object.values(schema)) {
    const config = getTableConfig(table);
    const columns = await d1.prepare(`PRAGMA table_info(${config.name})`).all<{ name: string }>();
    const snakeCase = (value: string) =>
      value.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
    expect(columns.results.map((column) => column.name)).toEqual(
      config.columns.map((column) => snakeCase(column.name)),
    );
    const indexes = await d1.prepare(`PRAGMA index_list(${config.name})`).all<{ name: string }>();
    for (const index of config.indexes)
      expect(indexes.results.map((row) => row.name)).toContain(index.config.name);
    const foreignKeys = await d1
      .prepare(`PRAGMA foreign_key_list(${config.name})`)
      .all<{ table: string; from: string; to: string }>();
    expect(foreignKeys.results).toHaveLength(config.foreignKeys.length);
    for (const foreignKey of config.foreignKeys) {
      const { columns, foreignColumns, foreignTable } = foreignKey.reference();
      expect(foreignKeys.results).toEqual(
        expect.arrayContaining(
          columns.map(
            (column, i) =>
              expect.objectContaining({
                from: snakeCase(column.name),
                to: snakeCase(foreignColumns[i].name),
                table: getTableConfig(foreignTable).name,
              }) as unknown,
          ),
        ),
      );
    }
  }
});

it("binds writes and replay authorization to the current actor session", async () => {
  const user = await register();
  const scoped = new D1AccountRepository(d1, user.sessionHash);
  const scopedItems = new D1ItemRepository(d1, user.sessionHash);
  const vault = user.bundle.vaults[0];
  const workspace: Workspace = {
    id: crypto.randomUUID(),
    ownerId: user.bundle.id,
    metadata: vault.master,
    access: { vaultId: vault.id, keyVersion: 1, wrappedKey: vault.master },
  };
  await accounts.createWorkspace(user.bundle.id, workspace);
  const invitation = {
    id: crypto.randomUUID(),
    workspaceId: workspace.id,
    tokenHash: "token",
    encryptedKey: vault.master,
    expiresAt: Date.now() + 600000,
  };
  await accounts.addInvitation(invitation);
  const pending = crypto.randomUUID();
  await accounts.addDevice({
    id: pending,
    userId: user.bundle.id,
    tokenHash: pending,
    name: "pending",
    status: "pending",
    createdAt: Date.now(),
    lastSeenAt: Date.now(),
  });
  const change = mutation(vault.id);
  await items.push(user.bundle.id, change);
  await scoped.assertAuthorized(user.bundle.id);
  await accounts.removeSession(user.sessionHash);
  const writes = [
    () =>
      scoped.addChallenge({
        id: randomId,
        purpose: "reauth",
        challenge: "challenge",
        userId: user.bundle.id,
        sessionId: user.sessionHash,
        deviceId: pending,
        expiresAt: Date.now() + 60000,
      }),
    () => scoped.updateKeys(user.bundle.id, user.bundle, 1),
    () => scoped.removeSessions(user.bundle.id),
    () => scoped.changeDevice(user.bundle.id, pending, "approve"),
    () => scoped.createWorkspace(user.bundle.id, { ...workspace, id: crypto.randomUUID() }),
    () => scoped.renameWorkspace(user.bundle.id, workspace.id, vault.recovery),
    () => scoped.stopSharing(user.bundle.id, { ...workspace, metadata: vault.recovery }, 1),
    () => scoped.addInvitation({ ...invitation, id: crypto.randomUUID() }, 1, user.bundle.id),
    () =>
      scoped.joinWorkspace(user.bundle.id, invitation.id, invitation.tokenHash, workspace.access!),
    () => scoped.reauthenticate(user.sessionHash),
    () => scopedItems.push(user.bundle.id, mutation(vault.id)),
    () => scopedItems.push(user.bundle.id, change),
  ];
  const randomId = crypto.randomUUID();
  for (const write of writes) await expect(write()).rejects.toThrow("SESSION_EXPIRED");
  expect(await scoped.advanceCounter(user.credential.id, 0, 1)).toBeUndefined();
  expect(
    (await scoped.updateDeviceName(user.bundle.id, user.deviceId, "revoked write")).meta.changes,
  ).toBe(0);
  expect(
    (
      await scoped.addAttachment({
        id: crypto.randomUUID(),
        userId: user.bundle.id,
        vaultId: vault.id,
        objectKey: "not registered",
        createdAt: Date.now(),
      })
    ).meta.changes,
  ).toBe(0);
  expect((await accounts.account(user.bundle.id))?.bundleVersion).toBe(1);
  expect(await accounts.invitation(invitation.id, invitation.tokenHash)).toBeDefined();
  expect((await items.pull(user.bundle.id, 0)).events).toHaveLength(1);
});

it("checks actor ownership, approval and recent authentication with the D1 clock", async () => {
  const user = await register();
  const regular = new D1AccountRepository(d1, user.sessionHash);
  const recent = new D1AccountRepository(d1, user.sessionHash, 300000);
  await recent.assertAuthorized(user.bundle.id);
  expect((await recent.updateKeys(user.bundle.id, user.bundle, 1))?.bundleVersion).toBe(2);
  await expect(regular.assertAuthorized(crypto.randomUUID())).rejects.toThrow("SESSION_EXPIRED");
  await database(d1)
    .update(schema.sessions)
    .set({ reauthAt: Date.now() - 600000 })
    .where(eq(schema.sessions.id, user.sessionHash));
  await regular.assertAuthorized(user.bundle.id);
  await expect(recent.updateKeys(user.bundle.id, user.bundle, 2)).rejects.toThrow(
    "REAUTH_REQUIRED",
  );
  await recent.reauthenticate(user.sessionHash);
  await recent.assertAuthorized(user.bundle.id);
  await database(d1)
    .update(schema.devices)
    .set({ status: "pending" })
    .where(eq(schema.devices.id, user.deviceId));
  await expect(regular.assertAuthorized(user.bundle.id)).rejects.toThrow("SESSION_EXPIRED");
  expect(
    (await regular.updateDeviceName(user.bundle.id, user.deviceId, "pending browser")).meta.changes,
  ).toBe(1);
  expect((await accounts.listDevices(user.bundle.id))[0].name).toBe("pending browser");
  await database(d1)
    .update(schema.devices)
    .set({ status: "approved" })
    .where(eq(schema.devices.id, user.deviceId));
  await database(d1)
    .update(schema.sessions)
    .set({ expiresAt: Date.now() - 1 })
    .where(eq(schema.sessions.id, user.sessionHash));
  await expect(regular.assertAuthorized(user.bundle.id)).rejects.toThrow("SESSION_EXPIRED");
});
