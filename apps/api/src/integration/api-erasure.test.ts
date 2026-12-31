import { it, expect, vi } from "vite-plus/test";
import { tokenHash } from "@veylo/auth";
import * as database from "@veylo/db";
import { D1AccountRepository, prepareErasure } from "@veylo/db";
import {
  registerFixtureHooks as registerD1,
  register,
  rotation,
  accounts,
} from "../../../../packages/db/src/db.fixture";
import { d1 } from "../../../../tests/fixtures/d1";
import { processErasures } from "../account/erasure";
import { storedFile, registerFixtureHooks, call, env, files, result } from "./api.fixture";

registerD1();
registerFixtureHooks();
async function setup(token = "session-token") {
  const user = await register();
  const userId = user.bundle.id;
  const sessionId = await tokenHash(token);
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
      erasureRequestId: body.requestId,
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
  ).toStrictEqual({ status: 200, body: { status: "complete" } });
});
it("fails closed without a separate recovery ledger", async () => {
  await setup();
  delete env.ERASURE_LEDGER;
  expect((await call("/keys")).status).toBe(503);
  await expect(processErasures(env)).rejects.toThrow("ERASURE_STORAGE_UNAVAILABLE");
});

async function preparedAccount() {
  const account = await setup(crypto.randomUUID());
  const request = await prepareErasure(d1, account.sessionId, account.userId);
  if (!request) throw new Error("not prepared");
  return { ...account, request };
}

it.for(["expired", "replaced"] as const)(
  "preserves session and passkey on %s erasure approval",
  async (reason) => {
    const { user, sessionId, userId, request } = await preparedAccount();
    const invalidate = {
      expired: () =>
        d1
          .prepare("update erasures set expires_at=0 where request_id=?")
          .bind(request.requestId)
          .run(),
      replaced: () => prepareErasure(d1, sessionId, userId),
    };
    await invalidate[reason]();
    const db = new D1AccountRepository(d1, sessionId);
    const next = { ...rotation(user), erasureRequestId: request.requestId, newCounter: 7 };
    expect(await db.rotateSession(next)).toBe(false);
    expect(await db.session(next.nextId)).toBeUndefined();
    expect(await db.session(sessionId)).toBeDefined();
    expect(await db.rotateSession(rotation(user))).toBe(true);
  },
);

async function authorizedAccount() {
  const { user, sessionId, userId, request } = await preparedAccount();
  const raw = crypto.randomUUID();
  const nextId = await tokenHash(raw);
  expect(
    await new D1AccountRepository(d1, sessionId).rotateSession({
      ...rotation(user),
      nextId,
      erasureRequestId: request.requestId,
    }),
  ).toBe(true);
  const headers = { Cookie: "veylo_session=" + raw };
  const submit = () =>
    call(
      path + "commit",
      { ...request, expectedUserId: userId, secret: "ab".repeat(32), confirmation: "DELETE" },
      "POST",
      headers,
    );
  return { submit, headers, userId, request };
}

it("cancels the exact authorization before removing an uncommitted marker", async () => {
  const { submit, headers, userId } = await authorizedAccount();
  vi.spyOn(database, "commitErasure").mockRejectedValueOnce(new Error("timeout"));
  expect((await submit()).status).toBe(500);
  expect(files.delete).toHaveBeenCalledWith(await tokenHash(userId));
  expect((await call(path + "prepare", { expectedUserId: userId }, "POST", headers)).status).toBe(
    200,
  );
});

it("keeps the ledger and completes a commit whose response was lost", async () => {
  const { submit, headers } = await authorizedAccount();
  const commit = database.commitErasure;
  vi.spyOn(database, "commitErasure").mockImplementationOnce(async (db, input) => {
    await commit(db, input);
    throw new Error("timeout");
  });
  expect((await submit()).status).toBe(200);
  expect(files.delete).not.toHaveBeenCalled();
  expect((await call("/me", undefined, "GET", headers)).status).toBe(401);
});

it("keeps access blocked when reconciliation is unavailable", async () => {
  const { submit, headers, request } = await authorizedAccount();
  vi.spyOn(database, "commitErasure").mockRejectedValueOnce(new Error("timeout"));
  vi.spyOn(database, "cancelAuthorizedErasure").mockRejectedValueOnce(new Error("offline"));
  expect((await submit()).status).toBe(500);
  expect(files.delete).not.toHaveBeenCalled();
  files.get.mockResolvedValue(storedFile(request.requestId));
  expect((await call("/me", undefined, "GET", headers)).status).toBe(401);
});
