import {
  verifyAuthenticationResponse,
  type AuthenticationResponseJSON,
} from "@simplewebauthn/server";
import { HTTPException } from "hono/http-exception";
import { type Ctx, accounts, bytes, base64 } from "../context";

function checkAssertionOwnership(
  purpose: "login" | "reauth",
  ch: { userId: string | null; sessionId: string | null },
  credentialUserId: string,
) {
  if (purpose === "reauth" && credentialUserId !== ch.userId)
    throw new HTTPException(400, { message: "ACCOUNT_MISMATCH" });
  if (purpose === "login" && ch.userId !== null && ch.userId !== credentialUserId)
    throw new HTTPException(400, { message: "ACCOUNT_MISMATCH" });
}

export async function verifyAssertion(
  c: Ctx,
  purpose: "login" | "reauth",
  ch: { challenge: string; userId: string | null; sessionId: string | null },
  response: AuthenticationResponseJSON,
) {
  if (purpose === "reauth" && ch.sessionId !== c.get("session")?.id)
    throw new HTTPException(400, { message: "SESSION_CHANGED" });
  const credential = await accounts(c).passkey(response.id);
  if (!credential) throw new HTTPException(400, { message: "PASSKEY_INVALID" });
  checkAssertionOwnership(purpose, ch, credential.userId);
  let result;
  try {
    // Both ceremonies use discoverable credentials with the UTF-8 account ID as userID.
    if (response.response.userHandle !== base64(new TextEncoder().encode(credential.userId)))
      throw new Error("User handle does not match credential owner");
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
  return { credential, newCounter: result.authenticationInfo.newCounter };
}
