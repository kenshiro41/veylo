import { assert, expect, it, onTestFinished, vi } from "vite-plus/test";
import { d1 } from "../../../tests/fixtures/d1";
import { requireValue } from "../../../tests/fixtures/required";
import { registerFixtureHooks, accounts, items, register, mutation } from "./db.fixture";
import { database, schema } from "./index";
registerFixtureHooks();

function isFulfilledTrue(result: PromiseSettledResult<boolean>) {
  return result.status === "fulfilled" && result.value;
}
it("preserves the last approved device and its sessions, including concurrent revocations", async () => {
  const input = await register();
  await register(); // Another account's device cannot keep this account accessible.
  await expect(accounts.changeDevice(input.bundle.id, input.deviceId, "revoke")).rejects.toThrow(
    "LAST_APPROVED_DEVICE",
  );
  expect(await accounts.session(input.sessionHash)).toBeTruthy();
  const second = requireValue(
    await accounts.addDevice({
      id: crypto.randomUUID(),
      userId: input.bundle.id,
      tokenHash: crypto.randomUUID(),
      name: "second browser",
      status: "pending",
      createdAt: Date.now(),
      lastSeenAt: Date.now(),
    }),
  );
  await expect(accounts.changeDevice(input.bundle.id, input.deviceId, "revoke")).rejects.toThrow(
    "LAST_APPROVED_DEVICE",
  );
  await accounts.changeDevice(input.bundle.id, second.id, "approve");
  const results = await Promise.allSettled([
    accounts.changeDevice(input.bundle.id, input.deviceId, "revoke"),
    accounts.changeDevice(input.bundle.id, second.id, "revoke"),
  ]);
  expect(results.filter(isFulfilledTrue)).toHaveLength(1);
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
  expect(await accounts.deviceByToken(input.bundle.id, input.deviceHash)).toStrictEqual({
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
  expect((await accounts.account(input.bundle.id))?.bundle).toStrictEqual(next);
  expect((await accounts.vault(input.bundle.id, next.vaults[0].id))?.keyVersion).toBe(2);
  const rows = await database(d1).select().from(schema.vaultKeys);
  for (const vault of next.vaults) {
    for (const version of [1, 2]) {
      expect(rows.find((row) => row.id === `${vault.id}:${version}`)).toMatchObject({
        vaultId: vault.id,
        keyVersion: version,
        master: vault.master,
        recovery: vault.recovery,
      });
    }
  }
});
it("stores one revision per mutation, replays it and rejects mutation ID reuse", async () => {
  const input = await register();
  const m = mutation(input.bundle.vaults[0].id);
  const saved = await items.push(input.bundle.id, m);
  expect(saved).toMatchObject({ ok: true, event: { mutationId: m.id, item: m.item, version: 1 } });
  expect(await items.push(input.bundle.id, m)).toStrictEqual(saved);
  await expect(
    items.push(input.bundle.id, { ...m, item: { ...m.item, deleted: true } }),
  ).rejects.toThrow("MUTATION_REUSE");
  const page = await items.pull(input.bundle.id, 0);
  expect(page.events).toHaveLength(1);
  expect(page.more).toBe(false);
  expect(await database(d1).select().from(schema.syncEvents)).toStrictEqual([
    expect.objectContaining({ mutationId: m.id, version: 1, ciphertext: m.item }) as unknown,
  ]);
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
  expect(await items.push(input.bundle.id, stale)).toStrictEqual({
    ok: false,
    item: next.item,
    version: 2,
  });
  await expect(
    items.push(other.bundle.id, mutation(other.bundle.vaults[0].id, m.item.id)),
  ).rejects.toThrow("ITEM_NOT_FOUND");
  await expect(
    items.push(other.bundle.id, mutation(other.bundle.vaults[0].id, m.item.id, 2)),
  ).rejects.toThrow("ITEM_NOT_FOUND");
  await expect(items.push(other.bundle.id, mutation(vaultId, m.item.id, 2))).rejects.toThrow(
    "ITEM_NOT_FOUND",
  );
  await expect(
    items.push(input.bundle.id, mutation(vaultId, crypto.randomUUID(), 1)),
  ).rejects.toThrow("ITEM_NOT_FOUND");
  expect((await items.pull(input.bundle.id, 0)).events.map((e) => e.version)).toStrictEqual([1, 2]);
  expect(await items.pull(other.bundle.id, 0)).toStrictEqual({
    events: [],
    cursor: 0,
    more: false,
  });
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
  const winner = requireValue(results.find((r) => r.ok));
  const loser = requireValue(results.find((r) => !r.ok));
  expect(winner.ok).toBe(true);
  expect(loser).toStrictEqual({ ok: false, item: winner.event.item, version: 2 });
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
  const reason: unknown = rejected?.reason;
  assert(reason instanceof Error);
  expect(reason.message).toContain("MUTATION_REUSE");
  expect((await items.pull(input.bundle.id, 0)).events).toHaveLength(1);
});
it("uses one indexed query for page candidates and their ciphertext", async () => {
  const owner = await register();
  const other = await register();
  const personal = mutation(owner.bundle.vaults[0].id);
  await items.push(owner.bundle.id, personal);
  await items.push(other.bundle.id, mutation(other.bundle.vaults[0].id));
  const prepare = d1.prepare.bind(d1);
  const queries = vi.spyOn(d1, "prepare");
  onTestFinished(() => queries.mockRestore());
  const page = await items.pull(owner.bundle.id, 0);
  expect(page.events.map((event) => event.item.id)).toStrictEqual([personal.item.id]);
  expect(queries).toHaveBeenCalledTimes(1);
  const statement = requireValue(queries.mock.results[0]);
  assert(statement.type === "return", "Query preparation failed");
  const { sql, params } = statement.value;
  const plan = await prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .bind(...params)
    .all<{ detail: string }>();
  const details = plan.results.map((row) => row.detail).join("\n");
  expect(details).toContain(
    "INDEX events_user_scope_cursor (user_id=? AND workspace_id=? AND cursor>?)",
  );
  expect(details).toContain("INTEGER PRIMARY KEY (rowid=?)");
  expect(details).not.toMatch(/\bSCAN (i|sync_events)\b/);
});
it("paginates ordered events without omissions and rejects a cursor beyond account history", async () => {
  const input = await register();
  const vaultId = input.bundle.vaults[0].id;
  const id = crypto.randomUUID();
  expect(await items.pull(input.bundle.id, 0)).toStrictEqual({
    events: [],
    cursor: 0,
    more: false,
  });
  await expect(items.pull(input.bundle.id, 1)).rejects.toThrow("SYNC_ROLLBACK");
  for (let version = 0; version < 100; version++) {
    await items.push(input.bundle.id, mutation(vaultId, id, version));
  }
  const exactPage = await items.pull(input.bundle.id, 0);
  expect(exactPage.events).toHaveLength(100);
  expect(exactPage.more).toBe(false);
  for (let version = 100; version < 102; version++) {
    await items.push(input.bundle.id, mutation(vaultId, id, version));
  }
  const first = await items.pull(input.bundle.id, 0);
  expect(first.events).toHaveLength(100);
  expect(first.more).toBe(true);
  expect(first.events.map((e) => e.version)).toStrictEqual(
    Array.from({ length: 100 }, (_, i) => i + 1),
  );
  expect(first.cursor).toBe(requireValue(first.events.at(-1)).cursor);
  const resumed = await items.pull(input.bundle.id, requireValue(first.events[0]).cursor);
  expect(resumed.events.map((e) => e.version)).toStrictEqual(
    Array.from({ length: 100 }, (_, i) => i + 2),
  );
  expect(resumed.more).toBe(true);
  const last = await items.pull(input.bundle.id, first.cursor);
  expect(last.events.map((e) => e.version)).toStrictEqual([101, 102]);
  expect(last.more).toBe(false);
  expect(await items.pull(input.bundle.id, last.cursor)).toStrictEqual({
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
  expect(seen).toStrictEqual(expected);
  expect(await items.pull(input.bundle.id, cursor)).toStrictEqual({
    events: [],
    cursor,
    more: false,
  });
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
  expect(await accounts.attachment(attachment.id)).toStrictEqual(attachment);
  expect(await accounts.attachment(crypto.randomUUID())).toBeUndefined();
  const stored = await database(d1).select().from(schema.attachments);
  expect(stored.filter((row) => row.id === attachment.id)).toStrictEqual([attachment]);
});

it("queries deviceRoomSession and hasPendingDevices accurately across device statuses and expiration", async () => {
  const input = await register();
  const other = await register();
  expect(await accounts.hasPendingDevices(input.bundle.id)).toBe(false);
  expect(
    await accounts.deviceRoomSession(input.sessionHash, input.bundle.id, input.deviceId),
  ).toStrictEqual({
    status: "approved",
    hasPending: 0,
  });

  const pendingId = crypto.randomUUID();
  const pendingSessionHash = `pending-session-${crypto.randomUUID()}`;
  await accounts.addDevice({
    id: pendingId,
    userId: input.bundle.id,
    tokenHash: crypto.randomUUID(),
    name: "Pending Browser",
    status: "pending",
    createdAt: Date.now(),
    lastSeenAt: Date.now(),
  });
  await accounts.startSession({
    id: pendingSessionHash,
    userId: input.bundle.id,
    deviceId: pendingId,
    expiresAt: Date.now() + 60_000,
    reauthAt: Date.now(),
    createdAt: Date.now(),
  });
  expect(await accounts.hasPendingDevices(input.bundle.id)).toBe(true);
  expect(await accounts.hasPendingDevices(other.bundle.id)).toBe(false);
  expect(
    await accounts.deviceRoomSession(input.sessionHash, input.bundle.id, input.deviceId),
  ).toStrictEqual({
    status: "approved",
    hasPending: 1,
  });
  expect(
    await accounts.deviceRoomSession(pendingSessionHash, input.bundle.id, pendingId),
  ).toStrictEqual({
    status: "pending",
    hasPending: 1,
  });
  expect(
    await accounts.deviceRoomSession(pendingSessionHash, other.bundle.id, pendingId),
  ).toBeUndefined();
  expect(
    await accounts.deviceRoomSession(pendingSessionHash, input.bundle.id, input.deviceId),
  ).toBeUndefined();

  await accounts.rejectDevice(input.bundle.id, pendingId);
  expect(await accounts.hasPendingDevices(input.bundle.id)).toBe(false);
  expect(
    await accounts.deviceRoomSession(pendingSessionHash, input.bundle.id, pendingId),
  ).toBeUndefined();

  const expiredSessionHash = `expired-session-${crypto.randomUUID()}`;
  await accounts.startSession({
    id: expiredSessionHash,
    userId: input.bundle.id,
    deviceId: input.deviceId,
    expiresAt: Date.now() - 1,
    reauthAt: Date.now(),
    createdAt: Date.now(),
  });
  expect(
    await accounts.deviceRoomSession(expiredSessionHash, input.bundle.id, input.deviceId),
  ).toBeUndefined();
});

it("queries revokedDeviceIds accurately across statuses, users, and empty lists", async () => {
  const input = await register();
  const other = await register();
  const revokedId = crypto.randomUUID();
  const pendingId = crypto.randomUUID();
  const rejectedId = crypto.randomUUID();
  const otherRevokedId = crypto.randomUUID();
  const now = Date.now();
  await accounts.addDevice({
    id: revokedId,
    userId: input.bundle.id,
    tokenHash: crypto.randomUUID(),
    name: "Revoked",
    status: "revoked",
    createdAt: now,
    lastSeenAt: now,
  });
  await accounts.addDevice({
    id: pendingId,
    userId: input.bundle.id,
    tokenHash: crypto.randomUUID(),
    name: "Pending",
    status: "pending",
    createdAt: now,
    lastSeenAt: now,
  });
  await accounts.addDevice({
    id: rejectedId,
    userId: input.bundle.id,
    tokenHash: crypto.randomUUID(),
    name: "Rejected",
    status: "rejected",
    createdAt: now,
    lastSeenAt: now,
  });
  await accounts.addDevice({
    id: otherRevokedId,
    userId: other.bundle.id,
    tokenHash: crypto.randomUUID(),
    name: "Other Revoked",
    status: "revoked",
    createdAt: now,
    lastSeenAt: now,
  });

  expect(await accounts.revokedDeviceIds(input.bundle.id, [])).toStrictEqual([]);
  expect(
    await accounts.revokedDeviceIds(input.bundle.id, [
      input.deviceId,
      revokedId,
      pendingId,
      rejectedId,
      otherRevokedId,
    ]),
  ).toStrictEqual([revokedId]);
  expect(
    await accounts.revokedDeviceIds(other.bundle.id, [revokedId, otherRevokedId]),
  ).toStrictEqual([otherRevokedId]);
});
