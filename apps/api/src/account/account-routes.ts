import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import * as v from "valibot";
import { idSchema, requireValue } from "@veylo/shared";
import { keyHistoryGenerationParamSchema } from "@veylo/shared/key-history";
import {
  accountDisplayNameUpdateSchema,
  keysFenceSchema,
  keysUpdateSchema,
} from "@veylo/shared/requests";
import { currentSession, type AppEnv, accounts, cookie, recent } from "../context";
import { updateAccountKeys } from "./key-update";

export const accountRoutes = new Hono<AppEnv>();

accountRoutes.get("/api/keys", async (c) => {
  const row = await accounts(c).account(currentSession(c).userId);
  return c.json({ bundle: requireValue(row).bundle, version: requireValue(row).bundleVersion });
});

accountRoutes.get("/api/keys/history/:id/:generation", async (c) => {
  const id = v.parse(idSchema, c.req.param("id"));
  const generation = v.parse(keyHistoryGenerationParamSchema, c.req.param("generation"));
  return c.json(await accounts(c).personalKeyHistory(currentSession(c).userId, id, generation));
});

accountRoutes.post("/api/keys", async (c) => {
  recent(c);
  const input = v.parse(keysUpdateSchema, await c.req.json());
  const db = accounts(c, true);
  return c.json(await updateAccountKeys(db, currentSession(c), input));
});

accountRoutes.post("/api/account/display-name", async (c) => {
  const { expectedUserId, encryptedDisplayName } = v.parse(
    accountDisplayNameUpdateSchema,
    await c.req.json(),
  );
  const session = currentSession(c);
  if (expectedUserId !== session.userId) {
    throw new HTTPException(400, { message: "ACCOUNT_MISMATCH" });
  }
  await accounts(c).updateDisplayName(session.userId, encryptedDisplayName);
  return c.json({ ok: true });
});

accountRoutes.post("/api/keys/fence", async (c) => {
  const input = v.parse(keysFenceSchema, await c.req.json());
  const row = await accounts(c).fenceKeyVersion(currentSession(c).userId, input.baseVersion);
  return c.json({ bundle: requireValue(row).bundle, version: requireValue(row).bundleVersion });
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
