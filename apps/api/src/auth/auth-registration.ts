import { type RegistrationResponseJSON } from "@simplewebauthn/server";
import { getCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import * as v from "valibot";
import { randomToken, SESSION_LIFETIME, tokenHash } from "@veylo/auth";
import { PQ_REVIEW } from "@veylo/shared";
import {
  registerOptionsSchema,
  registerVerifySchema,
  type SyncedKeyBundle,
} from "@veylo/shared/requests";
import { requireCryptoRollout } from "../account/crypto-rollout";
import { rejectRestoredAccount } from "../account/erasure";
import { type Ctx, accounts, cookieName, cookie } from "../context";
import { deviceName } from "../devices/device-name";
import {
  assertDeviceProof,
  assertSignedGrant,
  consumeChallenge,
  issueChallenge,
} from "../devices/device-proof";
import { assertRegistrationHistoryDigests } from "./auth-registration-history";
import { lookupCookieDevices, upsertDeviceCookieToken } from "./device-cookie";
import { registrationOptions, verifiedCredential } from "./passkey-credential";

const registrationVerifySchema = registerVerifySchema<RegistrationResponseJSON>();

function assertInitialPasskeyAccess(bundle: SyncedKeyBundle, credentialId: string) {
  const creds = bundle.passkeyAccess.credentials;
  if (creds.length > 1 || (creds.length === 1 && creds[0]?.id !== credentialId)) {
    throw new HTTPException(400, { message: "PASSKEY_WRAP_MISMATCH" });
  }
}

export async function registerOptions(c: Ctx) {
  const { bundleId, displayName } = v.parse(registerOptionsSchema, await c.req.json());
  if (PQ_REVIEW) await requireCryptoRollout(c.env);
  if (await accounts(c).account(bundleId)) {
    throw new HTTPException(409, { message: "ACCOUNT_EXISTS" });
  }
  const options = await registrationOptions(c.env, bundleId, undefined, displayName);
  const { deviceId, expiresAt } = await issueChallenge(c, "register", options.challenge, {
    userId: bundleId,
  });
  return c.json({ ...options, deviceId, expiresInMs: Math.max(0, expiresAt - Date.now()) });
}

export async function registerVerify(c: Ctx) {
  const ch = await consumeChallenge(c, "register");
  const {
    response,
    bundle,
    deviceProof,
    recoveryPublicKey,
    passkeyName,
    encryptedDisplayName,
    deviceGrant,
  } = v.parse(registrationVerifySchema, await c.req.json());
  if (ch.userId !== bundle.id) throw new HTTPException(400);
  await rejectRestoredAccount(c, bundle.id);
  await assertRegistrationHistoryDigests(
    bundle.vaults.flatMap(({ history }) => (history ? [history] : [])),
  );
  const credential = await verifiedCredential(c.env, response, ch.challenge);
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
  const existingCookies = await lookupCookieDevices(c);
  if (PQ_REVIEW) await requireCryptoRollout(c.env);
  const registered = await accounts(c).register({
    minDeviceSuite: PQ_REVIEW ? 2 : 1,
    bundle,
    registrationChallengeId: ch.id,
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
    ...(encryptedDisplayName ? { encryptedDisplayName } : {}),
  });
  if (!registered) throw new HTTPException(409, { message: "KEY_HISTORY_REGISTRATION_CONFLICT" });
  cookie(c, "session", sessionToken, SESSION_LIFETIME / 1000);
  upsertDeviceCookieToken(c, bundle.id, deviceToken, existingCookies);
  return c.json({
    userId: bundle.id,
    deviceId: ch.deviceId,
    approved: true,
    rpId: c.env.RP_ID,
    encryptedDisplayName: encryptedDisplayName ?? null,
  });
}
