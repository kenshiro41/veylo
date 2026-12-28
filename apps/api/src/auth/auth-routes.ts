import {
  generateAuthenticationOptions,
  type AuthenticationResponseJSON,
} from "@simplewebauthn/server";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import * as v from "valibot";
import { authVerifyBodySchema, loginOptionsBodySchema } from "@veylo/shared/requests";
import { requireEnabled } from "../account/erasure";
import { currentSession, type AppEnv, type Ctx, accounts } from "../context";
import { consumeChallenge, issueChallenge } from "../devices/device-proof";
import { verifyAssertion } from "./auth-assertion";
import { authPasskeyRoutes } from "./auth-passkey-routes";
import { assertAuthNotThrottled, authFailureKey } from "./auth-rate-limit";
import { registerOptions, registerVerify } from "./auth-registration";
import { registerHistory } from "./auth-registration-history";
import { finishReauth, loginSession } from "./auth-session";
import { pickLoginCookieDevice } from "./login-device";

export const authRoutes = new Hono<AppEnv>();
authRoutes.route("/", authPasskeyRoutes);

const loginVerifySchema = authVerifyBodySchema<AuthenticationResponseJSON>();

type AllowedTransport = NonNullable<
  NonNullable<
    Parameters<typeof generateAuthenticationOptions>[0]["allowCredentials"]
  >[number]["transports"]
>[number];

const ALLOWED_TRANSPORTS: readonly AllowedTransport[] = [
  "ble",
  "cable",
  "hybrid",
  "internal",
  "nfc",
  "smart-card",
  "usb",
];

function isAuthenticatorTransport(value: string): value is AllowedTransport {
  return ALLOWED_TRANSPORTS.some((transport) => transport === value);
}

authRoutes.post("/api/auth/register/options", registerOptions);
authRoutes.post("/api/auth/register/history", registerHistory);
authRoutes.post("/api/auth/register/verify", registerVerify);

authRoutes.post("/api/auth/login/options", async (c) => {
  const { expectedUserId, knownDeviceId } = v.parse(loginOptionsBodySchema, await c.req.json());
  const options = await generateAuthenticationOptions({
    rpID: c.env.RP_ID,
    userVerification: "required",
  });
  const reused = await pickLoginCookieDevice(c, expectedUserId, knownDeviceId);
  const targetDeviceId = reused ? reused.id : crypto.randomUUID();
  await issueChallenge(c, "login", options.challenge, {
    userId: expectedUserId ?? null,
    deviceId: targetDeviceId,
  });
  return c.json({
    ...options,
    deviceId: targetDeviceId,
    newDevice: !reused,
    enrollDeviceKey: Boolean(reused && reused.signPublicKey === null),
  });
});

authRoutes.post("/api/auth/reauth/options", (c) => reauthOptions(c));
authRoutes.post("/api/auth/erasure/options", async (c) => {
  requireEnabled(c);
  const { requestId } = v.parse(
    v.object({ requestId: v.pipe(v.string(), v.uuid()) }),
    await c.req.json(),
  );
  return reauthOptions(c, requestId);
});
async function reauthOptions(c: Ctx, requestId?: string) {
  const { id, userId, deviceId } = currentSession(c);
  await assertAuthNotThrottled(c, [await authFailureKey("reauth_account", userId)]);
  const db = accounts(c);
  const [credentials, device] = await Promise.all([
    db.passkeyCredentials(userId),
    db.deviceById(userId, deviceId),
  ]);
  if (credentials.length === 0) throw new HTTPException(400, { message: "PASSKEY_INVALID" });
  const allowCredentials = credentials.map(({ id: credentialId, transports }) => {
    const validTransports = transports.filter(isAuthenticatorTransport);
    return validTransports.length > 0
      ? { id: credentialId, transports: validTransports }
      : { id: credentialId };
  });
  const options = await generateAuthenticationOptions({
    rpID: c.env.RP_ID,
    userVerification: "required",
    allowCredentials,
  });
  await issueChallenge(
    c,
    requestId ? "erasure" : "reauth",
    requestId ? requestId + ":" + options.challenge : options.challenge,
    { userId, sessionId: id, deviceId },
  );
  return c.json({
    ...options,
    deviceId,
    enrollDeviceKey: device?.signPublicKey === null,
  });
}

async function authenticate(c: Ctx, purpose: "login" | "reauth", erasure = false) {
  if (purpose === "reauth") {
    await assertAuthNotThrottled(c, [
      await authFailureKey("reauth_account", currentSession(c).userId),
    ]);
  }
  const ch = await consumeChallenge(c, erasure ? "erasure" : purpose);
  const requestId = erasure ? ch.challenge.slice(0, 36) : undefined;
  if (erasure) ch.challenge = ch.challenge.slice(37);
  const { response, deviceProof } = v.parse(loginVerifySchema, await c.req.json());
  const { credential, newCounter, rateLimitKeys } = await verifyAssertion(c, purpose, ch, response);
  if (purpose === "reauth") {
    return finishReauth({ c, ch, requestId, deviceProof, credential, newCounter, rateLimitKeys });
  }
  return loginSession({ c, ch, deviceProof, credential, newCounter });
}

authRoutes.post("/api/auth/login/verify", (c) => authenticate(c, "login"));
authRoutes.post("/api/auth/reauth/verify", (c) => authenticate(c, "reauth"));
authRoutes.post("/api/auth/erasure/verify", (c) => {
  requireEnabled(c);
  return authenticate(c, "reauth", true);
});
