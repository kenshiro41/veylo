import { it, expect } from "vite-plus/test";
import { tokenHash } from "@veylo/auth";
import { D1AccountRepository, authorizeErasure } from "@veylo/db";
import {
  registerFixtureHooks as registerD1,
  register,
  rotation,
  accounts,
} from "../../../../packages/db/src/db.fixture";
import { d1 } from "../../../../tests/fixtures/d1";
import { processErasures } from "../account/erasure";
import { registerFixtureHooks, call, env, files, result } from "./api.fixture";

registerD1();
registerFixtureHooks();
async function setup() {
  const user = await register();
  const userId = user.bundle.id;
  const sessionId = await tokenHash("session-token");
  await d1.prepare("update sessions set id=? where id=?").bind(sessionId, user.sessionHash).run();
  env.DB = d1;
  env.ACCOUNT_ERASURE = "review";
  env.ERASURE_LEDGER = { ...files };
  env.FILES = { ...files, list: async () => ({ objects: [] }) };
  return { user, userId, sessionId };
}
const path = "/account/erasure/";
it("requires the matching account, a dedicated rotation and exact targets before committing", async () => {
  const { user, userId, sessionId } = await setup();
  const requestId: string = crypto.randomUUID();
  const secret = "ab".repeat(32);
  const body = {
    requestId,
    secret,
    expectedUserId: userId,
    confirmation: "DELETE",
    workspaceIds: [],
  };
  expect((await call(path + "prepare", { expectedUserId: "other" })).status).toBe(400);
  expect((await call(path + "commit", { ...body, expectedUserId: "other" })).status).toBe(400);
  expect((await call(path + "commit", body)).status).toBe(409);
  expect((await call(path + "status", { requestId, secret })).status).toBe(404);
  const workspaceId = crypto.randomUUID();
  const vault = user.bundle.vaults[0];
  await accounts.createWorkspace(userId, {
    id: workspaceId,
    ownerId: userId,
    metadata: vault.master,
    access: { vaultId: vault.id, keyVersion: 1, wrappedKey: vault.master },
  });
  const prepared = await call(path + "prepare", { expectedUserId: userId });
  expect(prepared.status).toBe(200);
  const request = await d1
    .prepare("select request_id from erasures where user_id=?")
    .bind(userId)
    .all<{ request_id: string }>();
  body.requestId = request.results[0].request_id;
  const newSessionId = await tokenHash("rotated");
  const headers = { Cookie: "veylo_session=rotated" };
  expect(
    await new D1AccountRepository(d1, sessionId).rotateSession({
      ...rotation(user),
      nextId: newSessionId,
    }),
  ).toBe(true);
  expect(
    await authorizeErasure(d1, {
      userId,
      oldSessionId: sessionId,
      newSessionId,
      requestId: body.requestId,
    }),
  ).toBe(true);
  expect((await call(path + "commit", body, "POST", headers)).status).toBe(409);
  expect(files.delete).toHaveBeenCalledWith(await tokenHash(userId));
  const confirmed = { ...body, workspaceIds: [workspaceId] };
  files.put.mockResolvedValueOnce(null);
  expect((await call(path + "commit", confirmed, "POST", headers)).status).toBe(409);
  expect((await call(path + "commit", confirmed, "POST", headers)).status).toBe(200);
  expect((await call("/me", undefined, "GET", headers)).status).toBe(401);
  expect(
    await result(
      await call(
        path + "status",
        { requestId: body.requestId, secret },
        "POST",
        { Cookie: "" },
        false,
      ),
    ),
  ).toEqual({ status: 200, body: { status: "complete" } });
});
it("fails closed without a separate recovery ledger", async () => {
  await setup();
  delete env.ERASURE_LEDGER;
  expect((await call("/keys")).status).toBe(503);
  await expect(processErasures(env)).rejects.toThrow("ERASURE_STORAGE_UNAVAILABLE");
});
