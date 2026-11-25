import { type Hono } from "hono";
import { type AppEnv, accounts, cookieName, cookie, object } from "./context";
import {
  deviceKeyGrantSchema,
  deviceProofSchema,
  idSchema,
  type KeyBundle,
  keyBundleSchema,
  recoveryPublicKeySchema,
} from "@veylo/shared";
import { type RegistrationResponseJSON } from "@simplewebauthn/server";
import { randomToken, SESSION_LIFETIME, tokenHash } from "@veylo/auth";
import { getCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { deviceName } from "./device-name";
import {
  assertDeviceProof,
  assertSignedGrant,
  consumeChallenge,
  issueChallenge,
} from "./device-proof";
import { passkeyNameSchema, registrationOptions, verifiedCredential } from "./auth-passkey-routes";

const syncedKeyBundleSchema = keyBundleSchema.refine(
  (
    bundle,
  ): bundle is KeyBundle & {
    kdf: null;
    passkeyAccess: NonNullable<KeyBundle["passkeyAccess"]>;
  } => bundle.kdf === null && Boolean(bundle.passkeyAccess),
);

const registerVerifySchema = z.object({
  response: object<RegistrationResponseJSON>(),
  bundle: syncedKeyBundleSchema,
  deviceProof: deviceProofSchema,
  recoveryPublicKey: recoveryPublicKeySchema,
  passkeyName: passkeyNameSchema.optional(),
  deviceGrant: deviceKeyGrantSchema,
});

function assertInitialPasskeyAccess(
  bundle: z.infer<typeof syncedKeyBundleSchema>,
  credentialId: string,
) {
  const creds = bundle.passkeyAccess.credentials;
  if (creds.length > 1 || (creds.length === 1 && creds[0]?.id !== credentialId))
    throw new HTTPException(400, { message: "PASSKEY_WRAP_MISMATCH" });
}

export function registerAuthRoutes(authRoutes: Hono<AppEnv>) {
  authRoutes.post("/api/auth/register/options", async (c) => {
    const { bundleId } = z.object({ bundleId: idSchema }).parse(await c.req.json());
    if (await accounts(c).account(bundleId))
      throw new HTTPException(409, { message: "ACCOUNT_EXISTS" });
    const options = await registrationOptions(c, bundleId);
    const deviceId = await issueChallenge(c, "register", options.challenge, { userId: bundleId });
    return c.json({ ...options, deviceId });
  });

  authRoutes.post("/api/auth/register/verify", async (c) => {
    const ch = await consumeChallenge(c, "register");
    const { response, bundle, deviceProof, recoveryPublicKey, passkeyName, deviceGrant } =
      registerVerifySchema.parse(await c.req.json());
    if (ch.userId !== bundle.id) throw new HTTPException(400);
    const credential = await verifiedCredential(c, response, ch.challenge);
    assertInitialPasskeyAccess(bundle, credential.id);
    const verifiedKeys = await assertDeviceProof(deviceProof, {
      purpose: "register",
      challenge: ch.challenge,
      expectedDeviceId: ch.deviceId,
    });
    const accessKeyVersion = bundle.passkeyAccess.keyVersion ?? 1;
    await assertSignedGrant({
      grant: deviceGrant,
      userId: bundle.id,
      targetDeviceId: ch.deviceId,
      targetSignPublicKey: verifiedKeys.signPublicKey,
      targetEncryptPublicKey: verifiedKeys.encryptPublicKey,
      approverPublicKey: verifiedKeys.signPublicKey,
      expectedApproverDeviceId: ch.deviceId,
      expectedKind: "device",
      expectedAccessKeyVersion: accessKeyVersion,
    });
    const now = Date.now();
    const sessionToken = randomToken();
    const deviceToken = randomToken();
    const previous = getCookie(c, cookieName(c, "session"));
    await accounts(c).register({
      bundle,
      deviceId: ch.deviceId,
      deviceHash: await tokenHash(deviceToken),
      name: deviceName(c.req.header("User-Agent")) ?? "OS不明 · ブラウザ不明",
      ...verifiedKeys,
      recoveryPublicKey,
      accessKeyVersion,
      deviceGrant,
      sessionHash: await tokenHash(sessionToken),
      ...(previous ? { previousSessionHash: await tokenHash(previous) } : {}),
      expiresAt: now + SESSION_LIFETIME,
      credential: { ...credential, name: passkeyName ?? "" },
    });
    cookie(c, "session", sessionToken, SESSION_LIFETIME / 1000);
    cookie(c, "device", deviceToken, 365 * 86400);
    return c.json({ userId: bundle.id, deviceId: ch.deviceId, approved: true });
  });
}
