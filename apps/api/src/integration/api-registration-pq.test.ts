import * as v from "valibot";
import { afterAll, beforeAll, expect, it, vi } from "vite-plus/test";
import {
  encryptAccountDisplayName,
  generateRecoveryKey,
  setupSyncedVault,
  wrapVaultAccessKeyForDevice,
} from "@veylo/crypto";
import { D1AccountRepository } from "@veylo/db";
import { idSchema, PQ_REVIEW, requireValue } from "@veylo/shared";
import { d1, disposeD1, initD1 } from "../../../../tests/fixtures/d1";
import {
  call,
  cookies,
  env,
  makeDeviceProof,
  registerFixtureHooks,
  result,
  webauthn,
} from "./api.fixture";

vi.mock("@simplewebauthn/server", async () => (await import("./api-mocks")).webauthn);

vi.hoisted(() => {
  vi.stubEnv("MODE", "pq-review");
});

registerFixtureHooks();
beforeAll(initD1);
afterAll(disposeD1);

const registrationOptionsResponseSchema = v.object({
  challenge: v.pipe(v.string(), v.minLength(1)),
  deviceId: idSchema,
});

function challengeCookie() {
  return requireValue(/(?:^|; )veylo_challenge=([^;]+)/.exec(cookies())?.[1]);
}

async function registrationSetup(challenge: string, displayName?: string) {
  expect(PQ_REVIEW).toBe(true);
  env.DB = d1;
  const initial = await setupSyncedVault(generateRecoveryKey());
  webauthn.generateRegistrationOptions.mockResolvedValue({ challenge });
  const optionsResponse = await call("/auth/register/options", {
    bundleId: initial.bundle.id,
    ...(displayName === undefined ? {} : { displayName }),
  });
  expect(optionsResponse.status).toBe(200);
  const options = v.parse(registrationOptionsResponseSchema, await optionsResponse.json());
  const { pair, deviceProof } = await makeDeviceProof(
    "register",
    options.challenge,
    options.deviceId,
  );
  const deviceGrant = await wrapVaultAccessKeyForDevice({
    vakBytes: initial.vakBytes,
    userId: initial.bundle.id,
    approverDeviceId: options.deviceId,
    approverSignKey: pair.signPrivateKey,
    approverSignPublicKey: pair.signPublicKey,
    targetDeviceId: options.deviceId,
    targetSignPublicKey: pair.signPublicKey,
    targetEncryptPublicKey: pair.encryptPublicKey,
    accessKeyVersion: 1,
  });
  return { initial, options, deviceProof, deviceGrant };
}

it("pauses registration verification when the crypto rollout gate becomes unavailable after options", async () => {
  const { initial, deviceProof, deviceGrant } = await registrationSetup("gate-challenge");
  webauthn.verifyRegistrationResponse.mockResolvedValue({
    verified: true,
    registrationInfo: {
      credential: { id: "cred-gate", publicKey: new Uint8Array([1, 2]), counter: 0 },
    },
  });

  delete env.CRYPTO_ROLLOUT;
  const response = await call(
    "/auth/register/verify",
    {
      response: {},
      bundle: initial.bundle,
      deviceProof,
      recoveryPublicKey: initial.recoveryPublicKey,
      deviceGrant,
    },
    "POST",
    { Cookie: `veylo_challenge=${challengeCookie()}` },
  );
  expect(await result(response)).toStrictEqual({
    status: 503,
    body: { error: "CRYPTO_ROLLOUT_PAUSED" },
  });
  expect(cookies()).not.toMatch(/veylo_session=[A-Za-z0-9_-]/);
  const db = new D1AccountRepository(d1);
  expect(await db.account(initial.bundle.id)).toBeUndefined();
  const devices = await d1
    .prepare("select count(*) as count from devices where user_id = ?")
    .bind(initial.bundle.id)
    .all<{ count: number }>();
  expect(devices.results[0]?.count).toBe(0);
});

it("registers a suite-2 account with an encrypted display name in pq-review", async () => {
  const { initial, options, deviceProof, deviceGrant } = await registrationSetup(
    "pq-register-challenge",
    "レビュー",
  );
  const encryptedDisplayName = await encryptAccountDisplayName(
    initial.bundle,
    initial.keys,
    "レビュー",
  );
  webauthn.verifyRegistrationResponse.mockResolvedValue({
    verified: true,
    registrationInfo: {
      credential: {
        id: "cred-pq",
        publicKey: new Uint8Array([1, 2]),
        counter: 0,
        transports: ["internal"],
      },
    },
  });
  const response = await call(
    "/auth/register/verify",
    {
      response: {},
      bundle: initial.bundle,
      deviceProof,
      recoveryPublicKey: initial.recoveryPublicKey,
      encryptedDisplayName,
      deviceGrant,
    },
    "POST",
    { Cookie: `veylo_challenge=${challengeCookie()}` },
  );
  expect(await result(response)).toStrictEqual({
    status: 200,
    body: {
      userId: initial.bundle.id,
      deviceId: options.deviceId,
      approved: true,
      rpId: env.RP_ID,
      encryptedDisplayName,
    },
  });
  expect(cookies()).toContain("veylo_session=");
  const db = new D1AccountRepository(d1);
  expect(await db.account(initial.bundle.id)).toMatchObject({
    minDeviceSuite: 2,
    encryptedDisplayName,
  });
  expect(await db.deviceById(initial.bundle.id, options.deviceId)).toMatchObject({
    status: "approved",
    signPublicKey: deviceProof.signPublicKey,
    encryptPublicKey: deviceProof.encryptPublicKey,
  });
  expect(await db.passkey("cred-pq")).toMatchObject({ userId: initial.bundle.id });
});
