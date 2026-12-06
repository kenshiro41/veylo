import {
  verifyAuthenticationResponse,
  type AuthenticationResponseJSON,
} from "@simplewebauthn/server";
import { HTTPException } from "hono/http-exception";
import { type AuthFailureScope } from "@veylo/db";
import { type Ctx, accounts, bytes, base64, currentSession } from "../context";
import { authFailureKey, reserveAuthAttempts } from "./auth-rate-limit";

function assertUserHandle(
  purpose: "login" | "reauth",
  response: AuthenticationResponseJSON,
  credentialUserId: string,
) {
  const { userHandle } = response.response;
  // Reauth binds non-empty allowCredentials, where WebAuthn Level 3 permits omitting userHandle.
  if (purpose === "reauth" && userHandle === undefined) return;
  if (userHandle !== base64(new TextEncoder().encode(credentialUserId))) {
    throw new Error("User handle does not match credential owner");
  }
}

function checkAssertionOwnership(
  purpose: "login" | "reauth",
  ch: { userId: string | null; sessionId: string | null },
  credentialUserId: string,
) {
  if (purpose === "reauth") {
    if (credentialUserId !== ch.userId) {
      throw new HTTPException(400, { message: "ACCOUNT_MISMATCH" });
    }
    return;
  }
  if (ch.userId !== null && ch.userId !== credentialUserId) {
    throw new HTTPException(400, { message: "ACCOUNT_MISMATCH" });
  }
}

async function reserveReauthAttempt(
  c: Ctx,
  credential: { id: string; userId: string } | undefined,
): Promise<string[]> {
  const { userId } = currentSession(c);
  const accountKey = await authFailureKey("reauth_account", userId);
  const attempts: { keyHash: string; userId: string; scope: AuthFailureScope }[] = [];
  if (credential && credential.userId === userId) {
    attempts.push({
      keyHash: await authFailureKey("reauth_passkey", userId, credential.id),
      userId,
      scope: "reauth_passkey",
    });
  }
  attempts.push({ keyHash: accountKey, userId, scope: "reauth_account" });
  await reserveAuthAttempts(c, attempts);
  return attempts.map((attempt) => attempt.keyHash);
}

export async function verifyAssertion(
  c: Ctx,
  purpose: "login" | "reauth",
  ch: { challenge: string; userId: string | null; sessionId: string | null },
  response: AuthenticationResponseJSON,
) {
  if (purpose === "reauth") {
    const sessionId = c.get("session")?.id;
    if (ch.sessionId !== sessionId) throw new HTTPException(400, { message: "SESSION_CHANGED" });
  }
  const credential = await accounts(c).passkey(response.id);
  const rateLimitKeys = purpose === "reauth" ? await reserveReauthAttempt(c, credential) : [];
  if (!credential) throw new HTTPException(400, { message: "PASSKEY_INVALID" });
  let result;
  try {
    assertUserHandle(purpose, response, credential.userId);
    result = await verifyAuthenticationResponse({
      response,
      expectedChallenge: ch.challenge,
      expectedOrigin: c.env.APP_ORIGIN,
      expectedRPID: c.env.RP_ID,
      requireUserVerification: true,
      credential: {
        id: credential.id,
        publicKey: bytes(credential.publicKey),
        counter: credential.counter,
        transports: credential.transports,
      },
    });
  } catch {
    throw new HTTPException(400, { message: "PASSKEY_INVALID" });
  }
  if (!result.verified) throw new HTTPException(400, { message: "PASSKEY_INVALID" });
  checkAssertionOwnership(purpose, ch, credential.userId);
  return { credential, newCounter: result.authenticationInfo.newCounter, rateLimitKeys };
}
