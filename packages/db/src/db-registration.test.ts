import { expect, it, vi } from "vite-plus/test";
import { d1 } from "../../../tests/fixtures/d1";
import { requireValue } from "../../../tests/fixtures/required";
import { rotation, registerFixtureHooks, accounts, items, register, mutation } from "./db.fixture";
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
  expect(await scoped.passkeyCredentials(userId)).toStrictEqual(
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
  expect(normalized).toStrictEqual(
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
  ).rejects.toThrow("UNIQUE constraint failed: devices.token_hash");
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
  expect((await accounts.account(input.bundle.id))?.bundle).toStrictEqual(input.bundle);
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
    expect(await accounts.approvedSessions(input.bundle.id)).toStrictEqual([
      { id: input.sessionHash },
    ]);
    expect(await accounts.approvedSessions(crypto.randomUUID())).toStrictEqual([]);
    expect(await accounts.listSessions(crypto.randomUUID())).toStrictEqual([]);
    clock.mockReturnValue(input.expiresAt);
    expect(await accounts.session(input.sessionHash)).toBeDefined();
    await database(d1)
      .update(schema.sessions)
      .set({ expiresAt: now })
      .where(eq(schema.sessions.id, input.sessionHash));
    expect(await accounts.session(input.sessionHash)).toBeUndefined();
    expect(await accounts.listSessions(input.bundle.id)).toStrictEqual([]);
    expect(await accounts.approvedSessions(input.bundle.id)).toStrictEqual([]);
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
    expect(await Promise.all(tables.map((table) => db.select().from(table)))).toStrictEqual(active);
    await accounts.removeExpiredAuthData();
    expect(await Promise.all(tables.map((table) => db.select().from(table)))).toStrictEqual(active);
    expect(
      await Promise.all(protectedTables.map((table) => db.select().from(table))),
    ).toStrictEqual(before);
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
  expect(await accounts.listSessions(input.bundle.id)).toStrictEqual([]);
  expect(await accounts.session(input.sessionHash)).toBeUndefined();
  expect(await accounts.session(other.sessionHash)).toBeTruthy();
  expect(await accounts.deviceByToken(input.bundle.id, input.deviceHash)).toMatchObject({
    status: "approved",
  });
});
it("rotates once even with a counterless authenticator and retires the successor on racing device logout", async () => {
  const user = await register();
  const old = new D1AccountRepository(d1, user.sessionHash);
  expect(await old.listWorkspaces(user.bundle.id)).toHaveLength(1);
  const attempts = [rotation(user), rotation(user)];
  const results = await Promise.all(attempts.map((input) => old.rotateSession(input)));
  expect(results.filter(Boolean)).toHaveLength(1);
  const winner = attempts[results.indexOf(true)];
  expect(await accounts.session(user.sessionHash)).toBeUndefined();
  expect(await accounts.session(attempts[results.indexOf(false)].nextId)).toBeUndefined();
  await expect(old.listWorkspaces(user.bundle.id)).rejects.toThrow("SESSION_EXPIRED");
  expect(await old.approvedRoomSession(user.sessionHash, user.bundle.id)).toBe(false);
  expect(
    await old.deviceRoomSession(user.sessionHash, user.bundle.id, user.deviceId),
  ).toBeUndefined();
  await accounts.removeSession(user.sessionHash, "other-device");
  const { session } = requireValue(await accounts.session(winner.nextId));
  expect(session).toMatchObject({
    credentialId: user.credential.id,
    userId: user.bundle.id,
    deviceId: user.deviceId,
    reauthAt: session.createdAt,
    expiresAt: session.createdAt + 86_400_000,
    lastActivityAt: null,
  });
  const next = { ...rotation(user), enroll: false };
  expect(await new D1AccountRepository(d1, winner.nextId).rotateSession(next)).toBe(true);
  expect(await accounts.session(winner.nextId)).toBeUndefined();
  const independentId = crypto.randomUUID();
  await accounts.startSession({ ...session, id: independentId, familyId: null });
  await accounts.removeSession(user.sessionHash, "wrong-device");
  expect(await accounts.session(next.nextId)).toBeDefined();
  await accounts.removeSession(user.sessionHash, user.deviceHash);
  expect(await accounts.session(next.nextId)).toBeUndefined();
  expect(await accounts.session(independentId)).toBeDefined();
});

it("records explicit activity once, never slides freshness or absolute expiry, and fails closed at both limits", async () => {
  const user = await register();
  const {
    bundle: { id },
    sessionHash,
    deviceId,
  } = user;
  const scoped = new D1AccountRepository(d1, sessionHash);
  const now = Date.now();
  const setTimes = (times: { createdAt?: number; lastActivityAt?: number; expiresAt?: number }) =>
    database(d1).update(schema.sessions).set(times).where(eq(schema.sessions.id, sessionHash));
  const absolute = now + 30_000;
  await setTimes({ createdAt: now - 3_500_000, expiresAt: absolute });
  const before = await accounts.session(sessionHash);
  expect(before?.session.lastActivityAt).toBeNull();
  const writes = await Promise.all([scoped.recordActivity(id), scoped.recordActivity(id)]);
  expect(writes.toSorted((a, b) => a - b)).toStrictEqual([0, 1]);
  const { session } = requireValue(await accounts.session(sessionHash));
  expect(session.expiresAt).toBe(absolute);
  expect(session.reauthAt).toBe(before?.session.reauthAt);
  expect(session.lastActivityAt).toBeGreaterThanOrEqual(now);
  expect((await scoped.listSessions(id))[0].expiresAt).toBe(absolute);
  for (const times of [
    { lastActivityAt: now - 3_600_000 },
    { lastActivityAt: now, expiresAt: now },
    { lastActivityAt: now, expiresAt: now + 7 * 86_400_000 },
  ]) {
    await setTimes(times);
    expect(await accounts.session(sessionHash)).toBeUndefined();
    expect(await scoped.listSessions(id)).toStrictEqual([]);
    expect(await scoped.approvedSessions(id)).toStrictEqual([]);
    expect((await scoped.listDevices(id))[0].sessionCount).toBe(0);
    expect(await scoped.deviceRoomSession(sessionHash, id, deviceId)).toBeUndefined();
    expect(await scoped.approvedRoomSession(sessionHash, id)).toBe(false);
    await expect(scoped.recordActivity(id)).rejects.toThrow("SESSION_EXPIRED");
    expect(await scoped.rotateSession(rotation(user))).toBe(false);
    await expect(scoped.updateKeys(id, user.bundle, 1)).rejects.toThrow("SESSION_EXPIRED");
  }
  expect((await accounts.deviceById(id, deviceId))?.status).toBe("approved");
});

it("does not grant freshness, enroll keys or advance counters after a failed rotation CAS", async () => {
  const user = await register();
  const old = new D1AccountRepository(d1, user.sessionHash);
  const attempt = { ...rotation(user), newCounter: 2 };
  await expect(accounts.rotateSession(attempt)).rejects.toThrow("SESSION_EXPIRED");
  await expect(accounts.recordActivity(user.bundle.id)).rejects.toThrow("SESSION_EXPIRED");
  expect(
    await old.rotateSession({ ...attempt, credential: { ...user.credential, counter: 1 } }),
  ).toBe(false);
  expect(await old.rotateSession({ ...attempt, deviceId: crypto.randomUUID() })).toBe(false);
  expect(
    await old.rotateSession({
      ...attempt,
      credential: { ...user.credential, publicKey: "replaced" },
    }),
  ).toBe(false);
  await accounts.removeSession(user.sessionHash);
  expect(await old.rotateSession(attempt)).toBe(false);
  expect(await accounts.session(attempt.nextId)).toBeUndefined();
  expect((await accounts.passkey(user.credential.id))?.counter).toBe(0);
  expect((await accounts.deviceById(user.bundle.id, user.deviceId))?.signPublicKey).toBeNull();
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
  expect(await accounts.approvedSessions(input.bundle.id)).toStrictEqual([
    { id: input.sessionHash },
  ]);
  expect(await accounts.changeDevice(input.bundle.id, device.id, "approve")).toBe(false);
  expect(await accounts.changeDevice(input.bundle.id, device.id, "revoke")).toBe(false);
  expect(await accounts.changeDevice(input.bundle.id, crypto.randomUUID(), "revoke")).toBe(false);
  expect((await accounts.securityEvents(input.bundle.id)).map((event) => event.kind)).toStrictEqual(
    ["device_revoked", "login", "device_approved", "login", "passkey_added"],
  );
  const listed = await accounts.listDevices(input.bundle.id);
  expect(listed).toHaveLength(2);
  expect(listed.find((d) => d.id === device.id)?.status).toBe("revoked");
  expect(listed.every((d) => !("tokenHash" in d))).toBe(true);
  expect(await accounts.vault(other.bundle.id, input.bundle.vaults[0].id)).toBeUndefined();
});
