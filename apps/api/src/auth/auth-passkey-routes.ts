import { type RegistrationResponseJSON } from "@simplewebauthn/server";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import * as v from "valibot";
import { credentialIdSchema, type Envelope, keyBundleSchema, requireValue } from "@veylo/shared";
import {
  passkeyAddBodySchema,
  passkeyOptionsBodySchema,
  passkeyUnlockBodySchema,
  passkeyVerifyBodySchema,
} from "@veylo/shared/requests";
import { type AppEnv, accounts, cookie, currentSession, recent } from "../context";
import { consumeChallenge, issueChallenge } from "../devices/device-proof";
import { registrationOptions, verifiedCredential } from "./passkey-credential";
import { addUnlockPasskey } from "./passkey-unlock";

export const authPasskeyRoutes = new Hono<AppEnv>();

const addPasskeySchema = passkeyAddBodySchema<RegistrationResponseJSON>();
const unlockPasskeySchema = passkeyUnlockBodySchema<RegistrationResponseJSON>();
const verifyPasskeySchema = passkeyVerifyBodySchema<RegistrationResponseJSON>();

function sameEnvelope(a: Envelope | null | undefined, b: Envelope | null | undefined) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.iv === b.iv && a.data === b.data;
}

authPasskeyRoutes.post("/api/auth/passkeys/options", async (c) => {
  recent(c);
  const { userId, id: sessionId, deviceId } = currentSession(c);
  const { displayName, expectedUserId, expectedEncryptedDisplayName } = v.parse(
    passkeyOptionsBodySchema,
    await c.req.json(),
  );
  if (expectedUserId !== userId) throw new HTTPException(400, { message: "ACCOUNT_MISMATCH" });
  const db = accounts(c);
  const account = await db.account(userId);
  if (!sameEnvelope(account?.encryptedDisplayName ?? null, expectedEncryptedDisplayName)) {
    throw new HTTPException(409, { message: "DISPLAY_NAME_CONFLICT" });
  }
  const options = await registrationOptions(
    c.env,
    userId,
    await db.passkeyIds(userId),
    displayName,
  );
  await issueChallenge(c, "add-passkey", options.challenge, { userId, sessionId, deviceId });
  return c.json(options);
});

authPasskeyRoutes.post("/api/auth/passkeys/verify", async (c) => {
  recent(c);
  const { userId, id: sessionId } = currentSession(c);
  const ch = await consumeChallenge(c, "add-passkey");
  if (ch.sessionId !== sessionId) throw new HTTPException(400, { message: "SESSION_CHANGED" });
  if (ch.userId !== userId) throw new HTTPException(400, { message: "ACCOUNT_MISMATCH" });
  const body = v.parse(verifyPasskeySchema, await c.req.json());
  if ("bundle" in body && body.bundle !== undefined) {
    const input = v.parse(unlockPasskeySchema, body);
    const credential = await verifiedCredential(c.env, input.response, ch.challenge);
    return c.json(await addUnlockPasskey(accounts(c, true), userId, credential, input), 201);
  }
  const parsed =
    "response" in body && !("id" in body)
      ? v.parse(addPasskeySchema, body)
      : { response: body, passkeyName: undefined };
  const credential = await verifiedCredential(c.env, parsed.response, ch.challenge);
  if (
    !(await accounts(c, true).addPasskey(userId, { ...credential, name: parsed.passkeyName ?? "" }))
  ) {
    throw new HTTPException(409, { message: "PASSKEY_EXISTS" });
  }
  return c.json({ ok: true }, 201);
});

authPasskeyRoutes.get("/api/auth/passkeys", async (c) => {
  const { userId } = currentSession(c);
  const db = accounts(c);
  const { bundle } = requireValue(await db.account(userId));
  const access = v.parse(keyBundleSchema, bundle).passkeyAccess;
  const list = await db.listPasskeys(userId);
  return c.json(
    list.map((row) => ({
      ...row,
      unlocks: !!access?.credentials.some((entry) => entry.id === row.id),
    })),
  );
});

authPasskeyRoutes.post("/api/auth/passkeys/:id/revoke", async (c) => {
  recent(c);
  const id = v.parse(credentialIdSchema, c.req.param("id"));
  const session = currentSession(c);
  const db = accounts(c, true);
  const current = requireValue(await db.account(session.userId));
  if (!(await db.revokePasskey(session.userId, id, current))) {
    throw new HTTPException(409, { message: "PASSKEY_REVOKE_CONFLICT" });
  }
  const endedCurrent = !session.credentialId || session.credentialId === id;
  if (endedCurrent) cookie(c, "session", "", 0);
  return c.json({ ok: true, sessionEnded: endedCurrent });
});
