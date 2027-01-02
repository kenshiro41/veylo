import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import * as v from "valibot";
import { idSchema, PQ_REVIEW, requireValue, sessionManagementIdSchema } from "@veylo/shared";
import { keyHistoryGenerationParamSchema } from "@veylo/shared/key-history";
import {
  accountDisplayNameUpdateSchema,
  compromiseStartSchema,
  keysFenceSchema,
  keysUpdateSchema,
} from "@veylo/shared/requests";
import { currentSession, type AppEnv, accounts, cookie, recent } from "../context";
import {
  deleteAccountAvatarHandler,
  getAccountAvatarHandler,
  updateAccountAvatarHandler,
} from "./account-avatar";
import { requireCryptoRollout } from "./crypto-rollout";
import * as erasure from "./erasure";
import { updateAccountKeys } from "./key-update";

export const accountRoutes = new Hono<AppEnv>();

accountRoutes.post("/api/account/erasure/prepare", async (c) =>
  c.json(await erasure.prepare(c, await c.req.json())),
);
accountRoutes.post("/api/account/erasure/commit", async (c) =>
  c.json(await erasure.commit(c, await c.req.json())),
);

const eventParam = v.pipe(
  v.string(),
  v.regex(/^\d{1,16}$/),
  v.transform(Number),
  v.safeInteger(),
  v.minValue(1),
);
accountRoutes.get("/api/sessions/events", async (c) => {
  const before = v.parse(v.optional(eventParam), c.req.query("before"));
  const limit = v.parse(v.optional(v.pipe(eventParam, v.maxValue(100))), c.req.query("limit"));
  return c.json(await accounts(c).securityEvents(currentSession(c).userId, before, limit));
});

accountRoutes.get("/api/keys", async (c) => {
  const row = await accounts(c).account(currentSession(c).userId);
  const account = requireValue(row);
  return c.json({
    bundle: account.bundle,
    version: account.bundleVersion,
    ...(PQ_REVIEW
      ? {
          minimumSuite: account.minDeviceSuite,
          recoverySuite:
            account.minDeviceSuite === 1 &&
            account.recoveryPublicKey &&
            /^[A-Za-z0-9_-]{43}$/.test(account.recoveryPublicKey)
              ? 1
              : 2,
        }
      : {}),
  });
});

accountRoutes.get("/api/keys/history/:id/:generation", async (c) => {
  const id = v.parse(idSchema, c.req.param("id"));
  const generation = v.parse(keyHistoryGenerationParamSchema, c.req.param("generation"));
  return c.json(await accounts(c).personalKeyHistory(currentSession(c).userId, id, generation));
});

accountRoutes.post("/api/keys", async (c) => {
  recent(c);
  const input = v.parse(keysUpdateSchema, await c.req.json());
  if (input.recoveryChange && c.env.RECOVERY_MANAGEMENT !== "review") throw new HTTPException(404);
  if (
    (input.recoveryChange?.workspaceRecovery?.length ||
      input.recoveryChange?.migrationWorkspaces) &&
    c.env.WORKSPACE_KEY_DISTRIBUTION !== "review"
  ) {
    throw new HTTPException(404);
  }
  if (input.recoveryChange?.legacyDeviceSignature) await requireCryptoRollout(c.env);
  const db = accounts(c, true);
  return c.json(await updateAccountKeys(db, currentSession(c), input));
});

accountRoutes.get("/api/account/compromise", async (c) => {
  if (c.env.RECOVERY_MANAGEMENT !== "review") throw new HTTPException(404);
  return c.json(await accounts(c).compromiseStatus(currentSession(c).userId));
});

accountRoutes.post("/api/account/compromise", async (c) => {
  if (c.env.RECOVERY_MANAGEMENT !== "review") throw new HTTPException(404);
  recent(c);
  const { expectedUserId } = v.parse(compromiseStartSchema, await c.req.json());
  const { userId } = currentSession(c);
  if (userId !== expectedUserId) throw new HTTPException(400, { message: "ACCOUNT_MISMATCH" });
  await accounts(c, true).startCompromise(userId);
  return c.json({ ok: true });
});

accountRoutes.post("/api/account/display-name", async (c) => {
  const { expectedUserId, encryptedDisplayName, keyVersion } = v.parse(
    accountDisplayNameUpdateSchema,
    await c.req.json(),
  );
  const session = currentSession(c);
  if (expectedUserId !== session.userId) {
    throw new HTTPException(400, { message: "ACCOUNT_MISMATCH" });
  }
  const db = accounts(c);
  const updated =
    keyVersion === undefined
      ? await db.updateDisplayName(session.userId, encryptedDisplayName)
      : await db.updateDisplayName(session.userId, encryptedDisplayName, keyVersion);
  if (!updated) throw new HTTPException(422, { message: "KEY_REFRESH_REQUIRED" });
  return c.json({ ok: true });
});

accountRoutes.put("/api/account/avatar", updateAccountAvatarHandler);
accountRoutes.delete("/api/account/avatar", deleteAccountAvatarHandler);
accountRoutes.get("/api/account/avatar/:id", getAccountAvatarHandler);

accountRoutes.post("/api/keys/fence", async (c) => {
  const input = v.parse(keysFenceSchema, await c.req.json());
  const row = await accounts(c).fenceKeyVersion(currentSession(c).userId, input.baseVersion);
  return c.json({ bundle: requireValue(row).bundle, version: requireValue(row).bundleVersion });
});

accountRoutes.get("/api/sessions", async (c) =>
  c.json(await accounts(c).listSessions(currentSession(c).userId)),
);

accountRoutes.post("/api/sessions/:managementId/revoke", async (c) => {
  recent(c);
  const managementId = c.req.param("managementId");
  if (!v.is(sessionManagementIdSchema, managementId)) throw new HTTPException(404);
  const session = currentSession(c);
  if (!(await accounts(c, true).revokeManagedSession(session.userId, managementId))) {
    throw new HTTPException(404, { message: "SESSION_NOT_FOUND" });
  }
  return c.json({ ok: true });
});

accountRoutes.post("/api/sessions/revoke", async (c) => {
  recent(c);
  await accounts(c, true).removeSessions(currentSession(c).userId);
  for (const name of ["session", "human", "challenge"]) cookie(c, name, "", 0);
  return c.json({ ok: true });
});
