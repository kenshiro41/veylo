import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { HTTPException } from "hono/http-exception";
import { DEFAULT_ACCOUNT_DISPLAY_NAME } from "@veylo/shared";
import { type Env, base64 } from "../context";

export function registrationOptions(
  env: Pick<Env, "RP_ID">,
  userId: string,
  excludeCredentials?: { id: string }[],
  displayName?: string,
) {
  const resolvedName = displayName ?? DEFAULT_ACCOUNT_DISPLAY_NAME;
  return generateRegistrationOptions({
    rpName: "Veylo",
    rpID: env.RP_ID,
    userID: new TextEncoder().encode(userId),
    userName: resolvedName,
    userDisplayName: resolvedName,
    excludeCredentials,
    attestationType: "none",
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
  });
}

export async function verifiedCredential(
  env: Pick<Env, "RP_ID" | "APP_ORIGIN">,
  response: RegistrationResponseJSON,
  expectedChallenge: string,
) {
  let verified;
  try {
    verified = await verifyRegistrationResponse({
      response,
      expectedChallenge,
      expectedOrigin: env.APP_ORIGIN,
      expectedRPID: env.RP_ID,
      requireUserVerification: true,
    });
  } catch {
    throw new HTTPException(400, { message: "PASSKEY_INVALID" });
  }
  if (!verified.verified || !Object.hasOwn(verified, "registrationInfo")) {
    throw new HTTPException(400, { message: "PASSKEY_INVALID" });
  }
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
