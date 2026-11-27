import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import * as v from "valibot";
import { keyBundleSchema, requireValue } from "@veylo/shared";
import { keysUpdateSchema } from "@veylo/shared/requests";
import { currentSession, type AppEnv, accounts, cookie, recent } from "../context";
import { validKeyBundleTransition, validateKeyUpdateOptions } from "./key-update-validation";

export const accountRoutes = new Hono<AppEnv>();

accountRoutes.get("/api/keys", async (c) => {
  const row = await accounts(c).account(currentSession(c).userId);
  return c.json({ bundle: requireValue(row).bundle, version: requireValue(row).bundleVersion });
});

accountRoutes.post("/api/keys", async (c) => {
  recent(c);
  const input = v.parse(keysUpdateSchema, await c.req.json());
  const db = accounts(c, true);
  const userId = currentSession(c).userId;
  const current = await db.account(userId);
  if (!current || current.bundleVersion !== input.baseVersion)
    throw new HTTPException(409, { message: "KEY_CONFLICT" });
  const previous = v.parse(keyBundleSchema, current.bundle);
  if (!validKeyBundleTransition(userId, previous, input.bundle))
    throw new HTTPException(400, { message: "VAULT_IDENTITY_MISMATCH" });
  await validateKeyUpdateOptions(c, { userId, current, input });
  const result = await db.updateKeys(userId, input.bundle, input.baseVersion, {
    recoveryPublicKey: current.recoveryPublicKey ? undefined : input.recoveryPublicKey,
    nextAccessKeyVersion: input.nextAccessKeyVersion,
    grants: input.grants,
  });
  if (!result) throw new HTTPException(409, { message: "KEY_CONFLICT" });
  return c.json({ version: result.bundleVersion });
});

accountRoutes.get("/api/sessions", async (c) =>
  c.json(await accounts(c).listSessions(currentSession(c).userId)),
);

accountRoutes.post("/api/sessions/revoke", async (c) => {
  recent(c);
  await accounts(c, true).removeSessions(currentSession(c).userId);
  for (const name of ["session", "human", "challenge"]) cookie(c, name, "", 0);
  return c.json({ ok: true });
});
