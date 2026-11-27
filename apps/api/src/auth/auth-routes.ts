import {
  generateAuthenticationOptions,
  type AuthenticationResponseJSON,
} from "@simplewebauthn/server";
import { Hono } from "hono";
import * as v from "valibot";
import { authVerifyBodySchema, loginOptionsBodySchema } from "@veylo/shared/requests";
import { currentSession, type AppEnv, type Ctx, accounts } from "../context";
import { consumeChallenge, issueChallenge } from "../devices/device-proof";
import { verifyAssertion } from "./auth-assertion";
import { authPasskeyRoutes } from "./auth-passkey-routes";
import { registerOptions, registerVerify } from "./auth-registration";
import { finishReauth, loginSession } from "./auth-session";
import { pickLoginCookieDevice } from "./login-device";

export const authRoutes = new Hono<AppEnv>();
authRoutes.route("/", authPasskeyRoutes);

const loginVerifySchema = authVerifyBodySchema<AuthenticationResponseJSON>();

authRoutes.post("/api/auth/register/options", registerOptions);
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

authRoutes.post("/api/auth/reauth/options", async (c) => {
  const { id, userId, deviceId } = currentSession(c);
  const [options, device] = await Promise.all([
    generateAuthenticationOptions({ rpID: c.env.RP_ID, userVerification: "required" }),
    accounts(c).deviceById(userId, deviceId),
  ]);
  await issueChallenge(c, "reauth", options.challenge, { userId, sessionId: id, deviceId });
  return c.json({
    ...options,
    deviceId,
    enrollDeviceKey: device?.signPublicKey === null,
  });
});

async function authenticate(c: Ctx, purpose: "login" | "reauth") {
  const ch = await consumeChallenge(c, purpose);
  const { response, deviceProof } = v.parse(loginVerifySchema, await c.req.json());
  const { credential, newCounter } = await verifyAssertion(c, purpose, ch, response);
  if (purpose === "reauth") return finishReauth({ c, ch, deviceProof, credential, newCounter });
  return loginSession({ c, ch, deviceProof, credential, newCounter });
}

authRoutes.post("/api/auth/login/verify", (c) => authenticate(c, "login"));
authRoutes.post("/api/auth/reauth/verify", (c) => authenticate(c, "reauth"));
