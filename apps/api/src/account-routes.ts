import { currentSession, type AppEnv, accounts, cookie, recent } from "./context";
import { Hono } from "hono";
import {
  requireValue,
  idSchema,
  keyBundleSchema,
  preservesRecoveryKeys,
  preservesPasskeyAccess,
} from "@veylo/shared";
import { HTTPException } from "hono/http-exception";
import { z } from "zod"; // The internal Durable Object fetch uses the Worker's Request constructor.
export const accountRoutes = new Hono<AppEnv>();
accountRoutes.get("/api/keys", async (c) => {
  const row = await accounts(c).account(currentSession(c).userId);
  return c.json({ bundle: requireValue(row).bundle, version: requireValue(row).bundleVersion });
});
accountRoutes.post("/api/keys", async (c) => {
  recent(c);
  const { bundle, baseVersion } = z
    .object({ bundle: keyBundleSchema, baseVersion: z.number().int().positive() })
    .parse(await c.req.json());
  const db = accounts(c, true);
  const userId = currentSession(c).userId;
  const current = await db.account(userId);
  if (!current || current.bundleVersion !== baseVersion)
    throw new HTTPException(409, { message: "KEY_CONFLICT" });
  const previous = keyBundleSchema.parse(current.bundle);
  const valid =
    bundle.id === userId &&
    preservesPasskeyAccess(previous, bundle) &&
    preservesRecoveryKeys(previous, bundle) &&
    previous.vaults.every((v) =>
      bundle.vaults.some((n) => n.id === v.id && n.keyVersion <= v.keyVersion + 1),
    );
  if (!valid) throw new HTTPException(400, { message: "VAULT_IDENTITY_MISMATCH" }); // The migration trigger updates normalized key rows in this same CAS transaction.
  const result = await db.updateKeys(userId, bundle, baseVersion);
  if (!result) throw new HTTPException(409, { message: "KEY_CONFLICT" });
  return c.json({ version: result.bundleVersion });
});
accountRoutes.get("/api/devices", async (c) =>
  c.json(await accounts(c).listDevices(currentSession(c).userId)),
);
accountRoutes.post("/api/devices/:id/:action", async (c) => {
  recent(c);
  const id = idSchema.parse(c.req.param("id"));
  const action = z.enum(["approve", "revoke"]).parse(c.req.param("action"));
  if (!(await accounts(c, true).changeDevice(currentSession(c).userId, id, action)))
    throw new HTTPException(404);
  return c.json({ ok: true });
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
