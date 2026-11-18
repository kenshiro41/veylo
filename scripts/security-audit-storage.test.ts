import {
  registerFixtureHooks,
  accounts,
  env,
  bucket,
  register,
  request,
  pendingWrite,
} from "./security-audit.fixture";
import { requireValue } from "../tests/fixtures/required";
import { expect, spyOn, test } from "bun:test";
import { app } from "../apps/api/src/index";
import { D1AccountRepository } from "../packages/db/src/index";
import { randomToken } from "../packages/auth/src/index"; // Unfixed findings remain characterizations; SA-01 asserts rejection without persisted effects.
registerFixtureHooks();
test("SA-01: authorized session deletion removes every session in its single statement", async () => {
  const user = await register();
  await accounts.startSession({
    id: randomToken(),
    userId: user.bundle.id,
    deviceId: user.deviceId,
    expiresAt: Date.now() + 600000,
    reauthAt: Date.now(),
    createdAt: Date.now(),
  });
  const response = await app.request(
    await request("/sessions/revoke", user.token, {}),
    undefined,
    env,
  );
  expect(response.status).toBe(200);
  expect(await accounts.listSessions(user.bundle.id)).toEqual([]);
});
test("SA-01: an attachment retry cannot delete another upload's registered object", async () => {
  const user = await register();
  const write = await pendingWrite(user, "file");
  const gate = spyOn(D1AccountRepository.prototype, "addAttachment");
  const original = gate.getMockImplementation();
  if (!original) throw new Error("Missing attachment implementation");
  gate.mockImplementation(async function (this: D1AccountRepository, ...args) {
    gate.mockRestore();
    const competing = await app.request(
      await request(write.path, user.token, write.body, "", write.method),
      undefined,
      env,
    );
    expect(competing.status).toBe(200);
    return original.apply(this, args);
  });
  try {
    const response = await app.request(
      await request(write.path, user.token, write.body, "", write.method),
      undefined,
      env,
    );
    expect(response.status).toBe(200);
    const saved = await accounts.attachment(write.path.slice("/files/".length));
    expect(saved).toBeDefined();
    expect(await (await bucket.get(requireValue(saved).objectKey))?.json()).toEqual(write.body);
    expect(
      (await bucket.list({ prefix: `${user.bundle.id}/` })).objects.map((object) => object.key),
    ).toEqual([requireValue(saved).objectKey]);
  } finally {
    gate.mockRestore();
  }
});
