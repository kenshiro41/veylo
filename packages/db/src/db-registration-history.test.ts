import { expect, it } from "vite-plus/test";
import { type KeyHistorySegment } from "@veylo/shared/key-history";
import { d1 } from "../../../tests/fixtures/d1";
import { accounts, register, registerFixtureHooks } from "./db.fixture";
import { database, D1AccountRepository, eq, schema } from "./index";

registerFixtureHooks();

function archiveSegments(vaultId: string, count: number): KeyHistorySegment[] {
  const digest = "A".repeat(43);
  return Array.from({ length: count }, (_, i) => ({
    v: 1,
    kind: "personal",
    vaultId,
    head: { digest, keyVersion: i + 2 },
    previous: i === 0 ? null : { digest, keyVersion: i + 1 },
    keyVersions: [i + 1],
    envelope: { v: 1, iv: "A".repeat(16), data: "A".repeat(64) },
  }));
}

async function stagedChallenge(userId: string, expiresAt = Date.now() + 300_000) {
  const id = crypto.randomUUID();
  await accounts.addChallenge({
    id,
    challenge: "challenge",
    deviceId: crypto.randomUUID(),
    purpose: "register",
    userId,
    expiresAt,
  });
  return id;
}

it("stages only exact pages for the active challenge and expires abandoned ciphertext", async () => {
  const userId = crypto.randomUUID();
  const other = crypto.randomUUID();
  const challengeId = await stagedChallenge(userId);
  const expiredId = await stagedChallenge(userId, Date.now() - 1000);
  const [first, second, third] = archiveSegments(crypto.randomUUID(), 3);
  expect(await accounts.stageRegistrationHistory(other, challengeId, [first])).toBe(false);
  expect(await accounts.stageRegistrationHistory(userId, expiredId, [first])).toBe(false);
  expect(await accounts.stageRegistrationHistory(userId, challengeId, [first, first])).toBe(false);
  const attempts = await Promise.all([
    accounts.stageRegistrationHistory(userId, challengeId, [first, second]),
    accounts.stageRegistrationHistory(userId, challengeId, [second]),
  ]);
  expect(attempts).toStrictEqual([true, true]);
  expect(await accounts.stageRegistrationHistory(userId, challengeId, [first, second])).toBe(true);
  const conflict = { ...second, envelope: { ...second.envelope, data: "B".repeat(64) } };
  expect(await accounts.stageRegistrationHistory(userId, challengeId, [conflict, third])).toBe(
    false,
  );
  const db = database(d1);
  const staging = schema.registrationKeyHistory;
  expect(
    (await db.select().from(staging).orderBy(staging.keyVersion)).map(({ segment }) => segment),
  ).toStrictEqual([first, second]);
  await accounts.consumeChallenge(challengeId, "register");
  expect(await accounts.stageRegistrationHistory(userId, challengeId, [second])).toBe(false);
  await db.update(staging).set({ expiresAt: Date.now() - 1000 });
  await accounts.removeExpiredAuthData();
  expect(await db.select().from(staging)).toStrictEqual([]);
});

it("publishes a complete paged archive with the account and rolls back a failed registration", async () => {
  const registered = await register();
  const userId = crypto.randomUUID();
  const vaultId = crypto.randomUUID();
  const [vault] = registered.bundle.vaults;
  const segments = archiveSegments(vaultId, 34);
  const history = segments[33];
  const bundle = {
    ...registered.bundle,
    id: userId,
    vaults: [
      {
        ...vault,
        id: vaultId,
        keyVersion: history.head.keyVersion,
        history,
        legacyRecovery: [{ keyVersion: vault.keyVersion, recovery: vault.recovery }],
      },
    ],
  };
  const input = {
    ...registered,
    bundle,
    deviceId: crypto.randomUUID(),
    deviceHash: crypto.randomUUID(),
    sessionHash: crypto.randomUUID(),
  };
  const db = database(d1);
  const staging = schema.registrationKeyHistory;
  expect(await accounts.register(input)).toBe(false);
  expect(await accounts.account(userId)).toBeUndefined();
  const challengeId = await stagedChallenge(userId);
  await accounts.stageRegistrationHistory(userId, challengeId, segments.slice(0, 32));
  await accounts.stageRegistrationHistory(userId, challengeId, segments.slice(32));
  await accounts.consumeChallenge(challengeId, "register");
  expect(await accounts.register({ ...input, registrationChallengeId: challengeId })).toBe(false);
  expect(await accounts.account(userId)).toBeUndefined();
  const retryId = await stagedChallenge(userId);
  await accounts.stageRegistrationHistory(userId, retryId, segments.slice(0, 32));
  await accounts.stageRegistrationHistory(userId, retryId, segments.slice(32, 33));
  await accounts.consumeChallenge(retryId, "register");
  const retry = { ...input, registrationChallengeId: retryId };
  const wrongRoot = {
    ...bundle,
    vaults: [
      { ...bundle.vaults[0], legacyRecovery: [{ keyVersion: 2, recovery: vault.recovery }] },
    ],
  };
  expect(await accounts.register({ ...retry, bundle: wrongRoot })).toBe(false);
  await expect(accounts.register(retry)).rejects.toThrow("UNIQUE constraint failed: passkeys");
  expect(await accounts.account(userId)).toBeUndefined();
  expect(await db.select().from(schema.keyHistorySegments)).toHaveLength(0);
  expect(await db.select().from(staging).where(eq(staging.challengeId, retryId))).toHaveLength(33);
  expect(
    await accounts.register({
      ...retry,
      credential: { ...retry.credential, id: crypto.randomUUID() },
    }),
  ).toBe(true);
  const repository = new D1AccountRepository(d1, retry.sessionHash);
  const ordered = segments.toReversed();
  expect(await repository.personalKeyHistory(userId, vaultId, 35)).toStrictEqual(
    ordered.slice(0, 32),
  );
  expect(await repository.personalKeyHistory(userId, vaultId, 3)).toStrictEqual(ordered.slice(32));
  expect(await db.select().from(staging).where(eq(staging.challengeId, retryId))).toHaveLength(0);
});

it("accepts the last staging slot without allowing another segment on retry", async () => {
  const userId = crypto.randomUUID();
  const vaultId = crypto.randomUUID();
  const expiresAt = Date.now() + 300_000;
  const challengeId = await stagedChallenge(userId, expiresAt);
  const segments = archiveSegments(vaultId, 4097);
  await d1
    .prepare(`insert into registration_key_history (challenge_id, vault_id, key_version, segment, expires_at)
      select ?, ?, json_extract(value, '$.head.keyVersion'), value, ? from json_each(?)`)
    .bind(challengeId, vaultId, expiresAt, JSON.stringify(segments.slice(0, 4095)))
    .run();
  const last = segments[4095];
  const extra = segments[4096];
  expect(await accounts.stageRegistrationHistory(userId, challengeId, [last, extra])).toBe(false);
  expect(await accounts.stageRegistrationHistory(userId, challengeId, [last])).toBe(true);
  expect(await accounts.stageRegistrationHistory(userId, challengeId, [last, extra])).toBe(false);
  expect(await accounts.stageRegistrationHistory(userId, challengeId, [last])).toBe(true);
});
