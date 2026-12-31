import { eq } from "drizzle-orm";
import { expect, it } from "vite-plus/test";
import { d1 } from "../../../tests/fixtures/d1";
import { registerFixtureHooks, accounts, register } from "./db.fixture";
import { database, schema } from "./index";

registerFixtureHooks();

it("blocks after reaching the failure limit, resets after TTL expiry, and clears on success", async () => {
  const user = await register();
  const keyHash = "hash-reauth-passkey";
  const now = 1_000_000;
  const windowMs = 15 * 60 * 1000;

  expect(await accounts.hasBlockedAuthFailure([keyHash], now)).toBe(false);
  for (let i = 0; i < 10; i++) {
    expect(
      await accounts.reserveAuthFailure({
        keyHash,
        userId: user.bundle.id,
        scope: "reauth_passkey",
        limit: 10,
        windowMs,
        now: now + i,
      }),
    ).toBe(true);
  }
  expect(await accounts.hasBlockedAuthFailure([keyHash], now + 10)).toBe(true);
  expect(
    await accounts.reserveAuthFailure({
      keyHash,
      userId: user.bundle.id,
      scope: "reauth_passkey",
      limit: 10,
      windowMs,
      now: now + 11,
    }),
  ).toBe(false);

  const db = database(d1);
  const row = await db
    .select()
    .from(schema.authFailureLimits)
    .where(eq(schema.authFailureLimits.keyHash, keyHash))
    .get();
  expect(row?.failures).toBe(10);
  expect(row?.blockedUntil).toBe(now + 9 + windowMs);

  // After TTL expires, the counter resets and accepts again.
  const afterExpiry = now + 9 + windowMs;
  expect(await accounts.hasBlockedAuthFailure([keyHash], afterExpiry)).toBe(false);
  expect(
    await accounts.reserveAuthFailure({
      keyHash,
      userId: user.bundle.id,
      scope: "reauth_passkey",
      limit: 10,
      windowMs,
      now: afterExpiry,
    }),
  ).toBe(true);
  const resetRow = await db
    .select()
    .from(schema.authFailureLimits)
    .where(eq(schema.authFailureLimits.keyHash, keyHash))
    .get();
  expect(resetRow?.failures).toBe(1);
  expect(resetRow?.blockedUntil).toBe(0);

  await accounts.clearAuthFailures([]);
  expect(await accounts.hasBlockedAuthFailure([])).toBe(false);

  // Supports default clock (`now` omitted) and immediate blocking (`limit: 1`).
  const singleKey = "hash-limit-one";
  expect(
    await accounts.reserveAuthFailure({
      keyHash: singleKey,
      userId: user.bundle.id,
      scope: "device_recover",
      limit: 1,
      windowMs: 60_000,
    }),
  ).toBe(true);
  expect(await accounts.hasBlockedAuthFailure([singleKey])).toBe(true);
  expect(
    await accounts.reserveAuthFailure({
      keyHash: singleKey,
      userId: user.bundle.id,
      scope: "device_recover",
      limit: 1,
      windowMs: 60_000,
    }),
  ).toBe(false);

  await accounts.clearAuthFailures([keyHash, singleKey]);
  expect(
    await db
      .select()
      .from(schema.authFailureLimits)
      .where(eq(schema.authFailureLimits.keyHash, keyHash))
      .get(),
  ).toBeUndefined();
});

it("serializes concurrent multi-PoP failure reservations up to the configured limit", async () => {
  const user = await register();
  const keyHash = "hash-concurrent-recover";
  const now = 2_000_000;
  const windowMs = 60_000;

  const outcomes = await Promise.all(
    Array.from({ length: 15 }, (_, index) =>
      accounts.reserveAuthFailure({
        keyHash,
        userId: user.bundle.id,
        scope: "device_recover",
        limit: 10,
        windowMs,
        now: now + index,
      }),
    ),
  );
  expect(outcomes.filter(Boolean)).toHaveLength(10);
  expect(outcomes.filter((ok) => !ok)).toHaveLength(5);

  const row = await database(d1)
    .select()
    .from(schema.authFailureLimits)
    .where(eq(schema.authFailureLimits.keyHash, keyHash))
    .get();
  expect(row?.failures).toBe(10);
  expect(row?.blockedUntil).toBeGreaterThan(now);
});

it("enforces user foreign keys and cleans only expired rows in removeExpiredAuthData", async () => {
  const user = await register();
  const windowMs = 60_000;
  const now = Date.now();

  await expect(
    accounts.reserveAuthFailure({
      keyHash: "hash-unknown-user",
      userId: crypto.randomUUID(),
      scope: "reauth_account",
      limit: 20,
      windowMs,
      now,
    }),
  ).rejects.toMatchObject({
    cause: { message: expect.stringContaining("FOREIGN KEY constraint failed") as unknown },
  });

  await accounts.reserveAuthFailure({
    keyHash: "hash-expired",
    userId: user.bundle.id,
    scope: "reauth_account",
    limit: 20,
    windowMs: 1_000,
    now: now - 5_000,
  });
  await accounts.reserveAuthFailure({
    keyHash: "hash-active",
    userId: user.bundle.id,
    scope: "reauth_account",
    limit: 20,
    windowMs: 60_000,
    now,
  });

  await accounts.removeExpiredAuthData();

  const rows = await database(d1).select().from(schema.authFailureLimits);
  expect(rows.map((row) => row.keyHash)).toStrictEqual(["hash-active"]);
});
