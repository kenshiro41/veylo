import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import {
  credentialIdSchema,
  type KeyBundle,
  keyBundleSchema,
  preservesPasskeyAccess,
  requireValue,
} from "@veylo/shared";
import {
  type AppEnv,
  type Ctx,
  accounts,
  base64,
  cookie,
  currentSession,
  object,
  recent,
} from "../context";
import { consumeChallenge, issueChallenge } from "../devices/device-proof";

export const authPasskeyRoutes = new Hono<AppEnv>();

export const passkeyNameSchema = z.string().trim().max(100);

export function registrationOptions(c: Ctx, userId: string, excludeCredentials?: { id: string }[]) {
  return generateRegistrationOptions({
    rpName: "Veylo",
    rpID: c.env.RP_ID,
    userID: new TextEncoder().encode(userId),
    userName: userId,
    excludeCredentials,
    attestationType: "none",
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
  });
}

export async function verifiedCredential(
  c: Ctx,
  response: RegistrationResponseJSON,
  expectedChallenge: string,
) {
  let verified;
  try {
    verified = await verifyRegistrationResponse({
      response,
      expectedChallenge,
      expectedOrigin: c.env.APP_ORIGIN,
      expectedRPID: c.env.RP_ID,
      requireUserVerification: true,
    });
  } catch {
    throw new HTTPException(400, { message: "PASSKEY_INVALID" });
  }
  if (!verified.verified || !Object.hasOwn(verified, "registrationInfo"))
    throw new HTTPException(400);
  const info = verified.registrationInfo;
  const { credential } = info;
  const rawType = "credentialDeviceType" in info ? info.credentialDeviceType : undefined;
  const deviceType = rawType === "singleDevice" || rawType === "multiDevice" ? rawType : null;
  const backedUp = "credentialBackedUp" in info ? info.credentialBackedUp : false;
  return {
    id: credential.id,
    publicKey: base64(credential.publicKey),
    counter: credential.counter,
    transports: credential.transports ?? [],
    deviceType,
    backedUp,
  };
}

function addsCredential(previous: KeyBundle, next: KeyBundle, credentialId: string) {
  const access = previous.passkeyAccess;
  const entries = next.passkeyAccess?.credentials;
  return (
    access &&
    entries &&
    next.id === previous.id &&
    JSON.stringify(previous.vaults) === JSON.stringify(next.vaults) &&
    preservesPasskeyAccess(previous, next) &&
    entries.length === access.credentials.length + 1 &&
    entries.some(({ id }) => id === credentialId)
  );
}

async function addUnlockPasskey(c: Ctx, userId: string, expectedChallenge: string, input: unknown) {
  const { response, bundle, baseVersion, passkeyName } = z
    .object({
      response: object<RegistrationResponseJSON>(),
      bundle: keyBundleSchema,
      baseVersion: z.number().int().positive(),
      passkeyName: passkeyNameSchema.optional(),
    })
    .parse(input);
  const credential = await verifiedCredential(c, response, expectedChallenge);
  const db = accounts(c, true);
  const current = await db.account(userId);
  if (!current || current.bundleVersion !== baseVersion)
    throw new HTTPException(409, { message: "KEY_CONFLICT" });
  if (!addsCredential(keyBundleSchema.parse(current.bundle), bundle, credential.id))
    throw new HTTPException(400, { message: "PASSKEY_WRAP_MISMATCH" });
  if (
    !(await db.addUnlockPasskey(
      userId,
      { ...credential, name: passkeyName ?? "" },
      bundle,
      baseVersion,
    ))
  )
    throw new HTTPException(409, { message: "KEY_CONFLICT" });
  return c.json({ version: baseVersion + 1 }, 201);
}

authPasskeyRoutes.post("/api/auth/passkeys/options", async (c) => {
  recent(c);
  const { userId, id: sessionId, deviceId } = currentSession(c);
  const options = await registrationOptions(c, userId, await accounts(c).passkeyIds(userId));
  await issueChallenge(c, "add-passkey", options.challenge, { userId, sessionId, deviceId });
  return c.json(options);
});

authPasskeyRoutes.post("/api/auth/passkeys/verify", async (c) => {
  recent(c);
  const { userId, id: sessionId } = currentSession(c);
  const ch = await consumeChallenge(c, "add-passkey");
  if (ch.sessionId !== sessionId || ch.userId !== userId) throw new HTTPException(400);
  const body = object<
    | RegistrationResponseJSON
    | {
        response: RegistrationResponseJSON;
        passkeyName?: string;
        bundle?: unknown;
        baseVersion?: unknown;
      }
  >().parse(await c.req.json());
  if ("bundle" in body && body.bundle !== undefined)
    return addUnlockPasskey(c, userId, ch.challenge, body);
  const parsed =
    "response" in body && !("id" in body)
      ? z
          .object({
            response: object<RegistrationResponseJSON>(),
            passkeyName: passkeyNameSchema.optional(),
          })
          .parse(body)
      : { response: body, passkeyName: undefined };
  const credential = await verifiedCredential(c, parsed.response, ch.challenge);
  if (
    !(await accounts(c, true).addPasskey(userId, { ...credential, name: parsed.passkeyName ?? "" }))
  )
    throw new HTTPException(409, { message: "PASSKEY_EXISTS" });
  return c.json({ ok: true }, 201);
});

authPasskeyRoutes.get("/api/auth/passkeys", async (c) => {
  const { userId } = currentSession(c);
  const db = accounts(c);
  const { bundle } = requireValue(await db.account(userId));
  const access = keyBundleSchema.parse(bundle).passkeyAccess;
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
  const id = credentialIdSchema.parse(c.req.param("id"));
  const session = currentSession(c);
  const db = accounts(c, true);
  const current = requireValue(await db.account(session.userId));
  if (!(await db.revokePasskey(session.userId, id, current)))
    throw new HTTPException(409, { message: "PASSKEY_REVOKE_CONFLICT" });
  const endedCurrent = !session.credentialId || session.credentialId === id;
  if (endedCurrent) cookie(c, "session", "", 0);
  return c.json({ ok: true, sessionEnded: endedCurrent });
});
