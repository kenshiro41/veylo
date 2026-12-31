import { expect, it } from "vite-plus/test";
import { d1 } from "../../../tests/fixtures/d1";
import { accounts, register, registerFixtureHooks } from "./db.fixture";
import { D1AccountRepository } from "./index";

registerFixtureHooks();

it("commits a minimal notification with each change and safely retries after storage failure", async () => {
  const user = await register();
  const userId = user.bundle.id;
  const owner = new D1AccountRepository(d1, user.sessionHash);
  const credential = { ...user.credential, id: crypto.randomUUID(), name: "private label" };
  const initial = await owner.securityEvents(userId);
  expect(initial.map((row) => row.kind)).toStrictEqual(["login", "passkey_added"]);
  await d1
    .prepare(
      "CREATE TRIGGER notification_failure BEFORE INSERT ON security_events BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END",
    )
    .run();
  try {
    await expect(owner.addPasskey(userId, credential)).rejects.toMatchObject({
      cause: { message: expect.stringContaining("storage unavailable") as unknown },
    });
    expect(await accounts.passkey(credential.id)).toBeUndefined();
    expect(await owner.securityEvents(userId)).toStrictEqual(initial);
  } finally {
    await d1.prepare("DROP TRIGGER notification_failure").run();
  }
  expect(await owner.addPasskey(userId, credential)).toBe(true);
  expect(await owner.addPasskey(userId, credential)).toBe(false);
  const events = await owner.securityEvents(userId);
  expect(events).toStrictEqual([
    { kind: "passkey_added", id: 3, createdAt: expect.any(Number) as unknown },
    ...initial,
  ]);
  expect(await owner.securityEvents(userId)).toStrictEqual(events);
  expect(await owner.securityEvents((await register()).bundle.id)).toStrictEqual([]);
  expect(
    await owner.revokePasskey(userId, credential.id, { bundle: user.bundle, bundleVersion: 1 }),
  ).toBe(true);
  expect((await owner.securityEvents(userId))[0].kind).toBe("passkey_revoked");
});

it("bounds retained notifications independently per account", async () => {
  const user = await register();
  const other = await register();
  await d1
    .prepare(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<100)
    INSERT INTO passkeys(id,user_id,public_key,counter,transports,created_at)
    SELECT lower(hex(randomblob(16))), ?, 'test', 0, '[]', n FROM seq`)
    .bind(user.bundle.id)
    .run();
  const events = await accounts.securityEvents(user.bundle.id);
  expect(events).toHaveLength(100);
  expect(events[0]).toMatchObject({ id: 102, kind: "passkey_added" });
  expect(await accounts.securityEvents(user.bundle.id, 3)).toStrictEqual([]);
  expect(await accounts.securityEvents(other.bundle.id)).toHaveLength(2);
});
