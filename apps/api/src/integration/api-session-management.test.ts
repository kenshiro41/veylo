import * as v from "valibot";
import { afterAll, beforeAll, expect, it } from "vite-plus/test";
import { tokenHash } from "@veylo/auth";
import { D1AccountRepository } from "@veylo/db";
import {
  keyBundleSchema,
  requireValue,
  securityEventsSchema,
  sessionListSchema,
} from "@veylo/shared";
import { d1, disposeD1, initD1 } from "../../../../tests/fixtures/d1";
import { bundle, call, deviceId, env, registerFixtureHooks, userId } from "./api.fixture";

registerFixtureHooks();
beforeAll(initD1);
afterAll(disposeD1);

const revoke = (id: string) => call(`/sessions/${id}/revoke`, {});

it("exposes only public session fields and ends one owned session after token rotation", async () => {
  env.DB = d1;
  const db = new D1AccountRepository(d1);
  const sessionHash = await tokenHash("session-token");
  const credential = { id: crypto.randomUUID(), publicKey: "AAAA", counter: 0, transports: [] };
  await db.register({
    bundle: v.parse(keyBundleSchema, bundle),
    deviceId,
    sessionHash,
    credential,
    name: "owner",
    deviceHash: crypto.randomUUID(),
    expiresAt: Date.now() + 600000,
  });
  const { session } = requireValue(await db.session(sessionHash));
  const second = await tokenHash("second-token");
  await db.startSession({ ...session, id: second });
  const list: unknown = await (await call("/sessions")).json();
  const rows = v.parse(sessionListSchema, list);
  expect(list).toStrictEqual(rows);
  const current = requireValue(rows.find((row) => row.current));
  const target = requireValue(rows.find((row) => !row.current));
  expect(target.managementId).not.toBe(second);
  expect((await revoke("invalid")).status).toBe(404);
  expect((await revoke(current.managementId)).status).toBe(404);
  await expect(db.revokeManagedSession(userId, target.managementId)).rejects.toThrow(
    "SESSION_EXPIRED",
  );
  const peer = new D1AccountRepository(d1, second);
  const nextId = await tokenHash("rotated-token");
  expect(
    await peer.rotateSession({
      userId,
      deviceId,
      nextId,
      credential,
      newCounter: 1,
      enroll: true,
      keys: { signPublicKey: "sign", encryptPublicKey: "encrypt", keyFingerprint: "fingerprint" },
    }),
  ).toBe(true);
  expect((await revoke(target.managementId)).status).toBe(200);
  expect(await db.session(nextId)).toBeUndefined();
  expect(await (await call("/sessions")).json()).toStrictEqual([current]);
  const events = v.parse(securityEventsSchema, await (await call("/sessions/events")).json());
  expect(await (await call("/sessions/events?limit=2")).json()).toStrictEqual(events.slice(0, 2));
  expect(await (await call(`/sessions/events?before=${events[1].id}`)).json()).toStrictEqual(
    events.slice(2),
  );
  for (const query of [
    "before=0",
    "before=1.5",
    "before=9007199254740992",
    "limit=101",
    "limit=0",
  ]) {
    expect((await call(`/sessions/events?${query}`)).status).toBe(400);
  }
  expect(events.map((row) => row.kind)).toStrictEqual(["login", "login", "passkey_added"]);
});
