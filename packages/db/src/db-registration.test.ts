import { expect, it, vi } from "vite-plus/test";
import { d1 } from "../../../tests/fixtures/d1";
import { requireValue } from "../../../tests/fixtures/required";
import { registerFixtureHooks, accounts, items, register, mutation } from "./db.fixture";
import { database, eq, schema, D1AccountRepository } from "./index";
registerFixtureHooks();
it("registers a spare credential under an approved session and never replaces an existing ID", async () => {
  const input = await register();
  const userId = input.bundle.id;
  const scoped = new D1AccountRepository(d1, input.sessionHash, 300000);
  const spare = { ...input.credential, id: crypto.randomUUID() };
  expect(await scoped.addPasskey(userId, spare)).toBe(true);
  expect(await scoped.addPasskey(userId, { ...spare, publicKey: "different" })).toBe(false);
  expect(await scoped.passkey(spare.id)).toMatchObject({ ...spare, userId });
  expect(await scoped.passkeyIds(userId)).toHaveLength(2);
  const other = await register();
  expect(await scoped.passkeyCredentials(userId)).toEqual(
    expect.arrayContaining([
      { id: input.credential.id, transports: input.credential.transports },
      { id: spare.id, transports: spare.transports },
    ]),
  );
  expect(await scoped.passkeyCredentials(userId)).toHaveLength(2);
  expect(
    (await scoped.passkeyCredentials(userId)).some((entry) => entry.id === other.credential.id),
  ).toBe(false);
  await scoped.removeSession(input.sessionHash);
  await expect(scoped.addPasskey(userId, { ...spare, id: crypto.randomUUID() })).rejects.toThrow(
    "SESSION_EXPIRED",
  );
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
    ) as unknown,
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
    schema.syncEvents,
    schema.workspaces,
    schema.workspaceMembers,
  ];
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    for (const expiresAt of [now - 1, now, now + 1]) {
      for (const purpose of ["register", "login", "reauth", "add-passkey"] as const) {
        await accounts.addChallenge({
          id: crypto.randomUUID(),
          challenge: "random",
          purpose,
          deviceId: input.deviceId,
          expiresAt,
        });
      }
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
    requireValue(results.find(Boolean)).counter,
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
    await accounts.reauthenticate(input.sessionHash, {
      signPublicKey: null,
      encryptPublicKey: null,
    });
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
