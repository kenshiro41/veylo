import * as v from "valibot";
import { vi, expect, it } from "vite-plus/test";
import { loginOptionsResponseSchema, registrationOptionsSchema } from "@veylo/shared";
import { randomToken } from "../../../../packages/auth/src/index";
import { assertDeviceProof } from "../devices/device-proof";
import { signedSelfGrant } from "./api-device-keys.fixture";
import {
  registerFixtureHooks,
  accounts,
  webauthn,
  bundle,
  userId,
  deviceId,
  session,
  call,
  cookies,
  result,
  authentication,
  authHeaders,
  authResponse,
  makeDeviceProof,
  generateDeviceKeyPair,
} from "./api.fixture";

vi.mock("@veylo/db", async () => (await import("./api-mocks")).repositories);
vi.mock("@simplewebauthn/server", async () => (await import("./api-mocks")).webauthn);

registerFixtureHooks();

it("accepts a signed device proof only for its expected device ID", async () => {
  const { deviceProof } = await makeDeviceProof("reauth", "challenge", deviceId);
  const context = { purpose: "reauth" as const, challenge: "challenge" };
  await expect(
    assertDeviceProof(deviceProof, { ...context, expectedDeviceId: deviceId }),
  ).resolves.toMatchObject({
    signPublicKey: deviceProof.signPublicKey,
    encryptPublicKey: deviceProof.encryptPublicKey,
  });
  await expect(
    assertDeviceProof(deviceProof, { ...context, expectedDeviceId: crypto.randomUUID() }),
  ).rejects.toMatchObject({ status: 403, message: "DEVICE_KEY_MISMATCH" });
});

it("rejects invalid deviceProof on login and reauth before touching credential counters", async () => {
  authentication();
  const enrolled = await generateDeviceKeyPair(deviceId);
  const attacker = await generateDeviceKeyPair(deviceId);
  accounts.deviceByTokenHash.mockResolvedValue({
    id: deviceId,
    userId,
    status: "approved",
    signPublicKey: enrolled.signPublicKey,
    encryptPublicKey: enrolled.encryptPublicKey,
    keyFingerprint: enrolled.fingerprint,
  });
  accounts.deviceById.mockResolvedValue({
    id: deviceId,
    userId,
    status: "approved",
    signPublicKey: enrolled.signPublicKey,
    encryptPublicKey: enrolled.encryptPublicKey,
    keyFingerprint: enrolled.fingerprint,
  });
  const wrongKey = await makeDeviceProof("login", "challenge", deviceId, attacker);
  expect(
    await result(
      await call(
        "/auth/login/verify",
        { response: authResponse, ...wrongKey },
        "POST",
        authHeaders,
      ),
    ),
  ).toStrictEqual({ status: 403, body: { error: "DEVICE_KEY_MISMATCH" } });
  const wrongPurpose = await makeDeviceProof("reauth", "challenge", deviceId, enrolled);
  expect(
    (
      await call(
        "/auth/login/verify",
        { response: authResponse, deviceProof: wrongPurpose.deviceProof },
        "POST",
        authHeaders,
      )
    ).status,
  ).toBe(403);
  const wrongReauth = await makeDeviceProof("reauth", "challenge", deviceId, attacker);
  expect(
    (
      await call(
        "/auth/reauth/verify",
        { response: authResponse, deviceProof: wrongReauth.deviceProof },
        "POST",
        authHeaders,
      )
    ).status,
  ).toBe(403);
  expect(accounts.advanceCounter).not.toHaveBeenCalled();
});

it("handles wiped local keys and revoked-race safely in login/options and login/verify", async () => {
  const enrolled = await generateDeviceKeyPair(deviceId);
  webauthn.generateAuthenticationOptions.mockResolvedValue({ challenge: "c-login" });
  accounts.deviceByTokenHash.mockResolvedValue({
    id: deviceId,
    userId,
    status: "approved",
    signPublicKey: enrolled.signPublicKey,
    encryptPublicKey: enrolled.encryptPublicKey,
    keyFingerprint: enrolled.fingerprint,
  });
  const freshOpts = await result(
    await call("/auth/login/options", { knownDeviceId: null }, "POST", authHeaders),
  );
  expect(freshOpts.status).toBe(200);
  expect(freshOpts.body).toMatchObject({ newDevice: true, enrollDeviceKey: false });
  expect(v.parse(v.partial(loginOptionsResponseSchema.pipe[1]), freshOpts.body).deviceId).not.toBe(
    deviceId,
  );

  authentication();
  const { deviceProof } = await makeDeviceProof("login", "challenge", deviceId, enrolled);
  accounts.deviceByTokenHash.mockResolvedValueOnce({
    id: deviceId,
    userId,
    status: "revoked",
    signPublicKey: enrolled.signPublicKey,
    encryptPublicKey: enrolled.encryptPublicKey,
  });
  expect(
    await result(
      await call(
        "/auth/login/verify",
        { response: authResponse, deviceProof },
        "POST",
        authHeaders,
      ),
    ),
  ).toStrictEqual({ status: 409, body: { error: "AUTH_RETRY" } });
  expect(accounts.advanceCounter).not.toHaveBeenCalled();
});

it("enrolls legacy approved device once on reauth", async () => {
  authentication();
  const { pair, deviceProof } = await makeDeviceProof("reauth", "challenge", deviceId);
  expect(
    (
      await call(
        "/auth/reauth/verify",
        { response: authResponse, deviceProof },
        "POST",
        authHeaders,
      )
    ).status,
  ).toBe(200);
  expect(accounts.rotateSession.mock.calls[0][0]).toMatchObject({
    enroll: true,
    keys: {
      signPublicKey: pair.signPublicKey,
      encryptPublicKey: pair.encryptPublicKey,
      keyFingerprint: pair.fingerprint,
    },
  });
  expect(accounts.rotateSession).toHaveBeenCalledWith(
    expect.objectContaining({
      userId,
      deviceId,
      newCounter: 2,
      keys: expect.objectContaining({
        signPublicKey: deviceProof.signPublicKey,
        encryptPublicKey: deviceProof.encryptPublicKey,
      }) as unknown,
    }) as unknown,
  );
});

it("accepts both bare RegistrationResponseJSON and named wrapper in /auth/passkeys/verify", async () => {
  webauthn.generateRegistrationOptions.mockResolvedValue({
    challenge: "add-ch",
    rp: { name: "Veylo", id: "localhost" },
    user: { id: "u", name: "u", displayName: "u" },
    pubKeyCredParams: [{ type: "public-key", alg: -7 }],
  });
  expect(
    v.parse(
      registrationOptionsSchema,
      (
        await result(
          await call("/auth/passkeys/options", {
            expectedUserId: userId,
            expectedEncryptedDisplayName: null,
          }),
        )
      ).body,
    ).challenge,
  ).toBe("add-ch");

  const bareResponse = {
    id: "cred-bare",
    rawId: "cred-bare",
    type: "public-key",
    response: { attestationObject: "YXR0", clientDataJSON: "Y2Rq" },
    clientExtensionResults: {},
  };
  accounts.consumeChallenge.mockResolvedValueOnce({
    userId,
    sessionId: session.id,
    deviceId,
    challenge: "add-ch",
  });
  webauthn.verifyRegistrationResponse.mockResolvedValueOnce({
    verified: true,
    registrationInfo: {
      credential: { id: "cred-bare", publicKey: new Uint8Array(4), counter: 0, transports: [] },
      credentialDeviceType: "singleDevice",
      credentialBackedUp: false,
    },
  });
  accounts.addPasskey.mockResolvedValueOnce(true);
  expect(
    await result(await call("/auth/passkeys/verify", bareResponse, "POST", authHeaders)),
  ).toStrictEqual({ status: 201, body: { ok: true } });
  expect(webauthn.verifyRegistrationResponse).toHaveBeenLastCalledWith(
    expect.objectContaining({ response: bareResponse }),
  );
  expect(accounts.addPasskey).toHaveBeenLastCalledWith(
    userId,
    expect.objectContaining({ id: "cred-bare", name: "" }),
  );

  accounts.consumeChallenge.mockResolvedValueOnce({
    userId,
    sessionId: session.id,
    deviceId,
    challenge: "add-ch",
  });
  webauthn.verifyRegistrationResponse.mockResolvedValueOnce({
    verified: true,
    registrationInfo: {
      credential: { id: "cred-named", publicKey: new Uint8Array(4), counter: 0, transports: [] },
      credentialDeviceType: "multiDevice",
      credentialBackedUp: true,
    },
  });
  accounts.addPasskey.mockResolvedValueOnce(true);
  expect(
    await result(
      await call(
        "/auth/passkeys/verify",
        {
          response: { ...bareResponse, id: "cred-named", rawId: "cred-named" },
          passkeyName: "My Key",
        },
        "POST",
        authHeaders,
      ),
    ),
  ).toStrictEqual({ status: 201, body: { ok: true } });
  expect(accounts.addPasskey).toHaveBeenLastCalledWith(
    userId,
    expect.objectContaining({ id: "cred-named", name: "My Key", deviceType: "multiDevice" }),
  );
});

it("registers a synced account only with a recovery public key and a valid self-grant", async () => {
  const { pair, deviceProof } = await makeDeviceProof("register", "reg-ch");
  const deviceGrant = await signedSelfGrant(pair);
  const recoveryPublicKey = "R".repeat(43);
  const registration = {
    response: {},
    bundle: {
      ...bundle,
      kdf: null,
      passkeyAccess: { v: 1, keyVersion: 1, recovery: bundle.vaults[0].recovery, credentials: [] },
    },
    deviceProof,
  };
  accounts.consumeChallenge.mockResolvedValue({
    userId,
    sessionId: null,
    deviceId,
    challenge: "reg-ch",
  });
  webauthn.verifyRegistrationResponse.mockResolvedValue({
    verified: true,
    registrationInfo: {
      credential: { id: "c-grant", publicKey: new Uint8Array([1, 2]), counter: 0 },
    },
  });
  const register = (fields: object) =>
    call("/auth/register/verify", { ...registration, ...fields }, "POST", {
      Cookie: "veylo_challenge=x",
    });
  expect((await register({ bundle, recoveryPublicKey, deviceGrant })).status).toBe(400);
  expect((await register({ deviceGrant })).status).toBe(400);
  expect((await register({ recoveryPublicKey })).status).toBe(400);
  expect(
    await result(
      await register({
        recoveryPublicKey,
        deviceGrant: { ...deviceGrant, signature: "A".repeat(86) },
      }),
    ),
  ).toStrictEqual({ status: 403, body: { error: "DEVICE_KEY_MISMATCH" } });
  expect(accounts.register).not.toHaveBeenCalled();
  expect(await result(await register({ deviceGrant, recoveryPublicKey }))).toStrictEqual({
    status: 200,
    body: { userId, deviceId, approved: true, rpId: "localhost", encryptedDisplayName: null },
  });
  expect(accounts.register).toHaveBeenCalledWith(
    expect.objectContaining({ deviceGrant, recoveryPublicKey }),
  );
});

it("offers legacy key enrollment only when the login cookie matches the requested account", async () => {
  webauthn.generateAuthenticationOptions.mockResolvedValue({ challenge: "opt-ch" });
  accounts.deviceByTokenHash.mockResolvedValue({
    id: deviceId,
    userId,
    status: "approved",
    signPublicKey: null,
    encryptPublicKey: null,
    keyFingerprint: null,
  });
  expect(
    await result(
      await call(
        "/auth/login/options",
        { expectedUserId: crypto.randomUUID() },
        "POST",
        authHeaders,
      ),
    ),
  ).toMatchObject({
    status: 200,
    body: { newDevice: true, enrollDeviceKey: false },
  });
  expect(
    await result(
      await call("/auth/login/options", { expectedUserId: userId }, "POST", authHeaders),
    ),
  ).toMatchObject({
    status: 200,
    body: { deviceId, newDevice: false, enrollDeviceKey: true },
  });
});

it.for([
  {
    status: "revoked",
    deviceRecord: () => ({ id: deviceId, userId, status: "revoked" }),
    responseStatus: 401,
    error: "DEVICE_REVOKED",
  },
  {
    status: "rejected",
    deviceRecord: () => ({ id: deviceId, userId, status: "rejected" }),
    responseStatus: 401,
    error: "SESSION_EXPIRED",
  },
  {
    status: "missing",
    deviceRecord: () => null,
    responseStatus: 401,
    error: "SESSION_EXPIRED",
  },
  {
    status: "pending",
    deviceRecord: () => ({ id: deviceId, userId, status: "pending" }),
    responseStatus: 403,
    error: "DEVICE_APPROVAL_REQUIRED",
  },
])(
  "rejects reauthentication for device status $status",
  async ({ deviceRecord, responseStatus, error }) => {
    authentication();
    const { deviceProof } = await makeDeviceProof("reauth", "challenge");
    accounts.deviceById.mockResolvedValueOnce(deviceRecord());
    expect(
      await result(
        await call(
          "/auth/reauth/verify",
          { response: authResponse, deviceProof },
          "POST",
          authHeaders,
        ),
      ),
    ).toStrictEqual({ status: responseStatus, body: { error } });
    expect(accounts.advanceCounter).not.toHaveBeenCalled();
    expect(accounts.rotateSession).not.toHaveBeenCalled();
  },
);

it("reauthenticates an enrolled device only after the credential counter advances", async () => {
  authentication();
  const { pair, deviceProof } = await makeDeviceProof("reauth", "challenge");
  accounts.deviceById.mockResolvedValue({
    id: deviceId,
    userId,
    status: "approved",
    signPublicKey: pair.signPublicKey,
    encryptPublicKey: pair.encryptPublicKey,
    keyFingerprint: pair.fingerprint,
  });
  const reauth = () =>
    call("/auth/reauth/verify", { response: authResponse, deviceProof }, "POST", authHeaders);
  accounts.rotateSession.mockResolvedValueOnce(false);
  expect(await result(await reauth())).toStrictEqual({
    status: 409,
    body: { error: "AUTH_RETRY" },
  });
  expect(cookies()).not.toContain("veylo_session=");
  expect(await result(await reauth())).toStrictEqual({ status: 200, body: { ok: true } });
  expect(accounts.rotateSession).toHaveBeenCalledWith(
    expect.objectContaining({
      userId,
      deviceId,
      newCounter: 2,
      keys: expect.objectContaining({
        signPublicKey: deviceProof.signPublicKey,
        encryptPublicKey: deviceProof.encryptPublicKey,
      }) as unknown,
    }) as unknown,
  );
  expect(accounts.enrollDeviceKey).not.toHaveBeenCalled();
});

it("reuses an enrolled login device only with a cookie for the same account", async () => {
  authentication();
  const { pair, deviceProof } = await makeDeviceProof("login", "challenge");
  const device = {
    id: deviceId,
    userId,
    status: "approved",
    signPublicKey: pair.signPublicKey,
    encryptPublicKey: pair.encryptPublicKey,
    keyFingerprint: pair.fingerprint,
  };
  const login = () =>
    call("/auth/login/verify", { response: authResponse, deviceProof }, "POST", {
      Cookie: "veylo_challenge=x; veylo_device=tok",
    });
  accounts.deviceByTokenHash.mockResolvedValueOnce({ ...device, userId: crypto.randomUUID() });
  expect(await result(await login())).toStrictEqual({
    status: 409,
    body: { error: "DEVICE_SWITCH_RETRY" },
  });
  expect(accounts.advanceCounter).not.toHaveBeenCalled();
  accounts.deviceByTokenHash.mockResolvedValueOnce(device);
  expect(await result(await login())).toStrictEqual({
    status: 200,
    body: { userId, deviceId, approved: true, rpId: "localhost", encryptedDisplayName: null },
  });
  expect(accounts.enrollDeviceKey).not.toHaveBeenCalled();
});

it("supports multi-account veylo_device cookies across unscoped login, promotion, pruning, and active revocation checks", async () => {
  const { tokenHash } = await import("@veylo/auth");
  const userB = crypto.randomUUID();
  const deviceB = crypto.randomUUID();
  const [pairA, pairB] = await Promise.all([
    generateDeviceKeyPair(deviceId),
    generateDeviceKeyPair(deviceB),
  ]);
  const tokA = "tokAccountA1234567890";
  const tokB = "tokAccountB1234567890";
  const [hashA, hashB] = await Promise.all([tokenHash(tokA), tokenHash(tokB)]);
  const rowA = {
    id: deviceId,
    userId,
    tokenHash: hashA,
    status: "approved",
    signPublicKey: pairA.signPublicKey,
    encryptPublicKey: pairA.encryptPublicKey,
    keyFingerprint: pairA.fingerprint,
  };
  const rowB = {
    id: deviceB,
    userId: userB,
    tokenHash: hashB,
    status: "approved",
    signPublicKey: pairB.signPublicKey,
    encryptPublicKey: pairB.encryptPublicKey,
    keyFingerprint: pairB.fingerprint,
  };

  webauthn.generateAuthenticationOptions.mockResolvedValue({ challenge: "c-unscoped" });
  accounts.devicesByTokenHashes.mockResolvedValue([rowB, rowA]);
  const optsRes = await result(
    await call("/auth/login/options", { knownDeviceId: null }, "POST", {
      Cookie: `veylo_device=${tokB}.${tokA}`,
    }),
  );
  expect(optsRes.status).toBe(200);
  expect(optsRes.body).toMatchObject({ newDevice: true });

  authentication();
  accounts.consumeChallenge.mockResolvedValue({
    userId: null,
    sessionId: null,
    deviceId: crypto.randomUUID(),
    challenge: "challenge",
  });
  const proofA = await makeDeviceProof("login", "challenge", deviceId, pairA);
  const resReuse = await call(
    "/auth/login/verify",
    { response: authResponse, deviceProof: proofA.deviceProof },
    "POST",
    { Cookie: `veylo_challenge=x; veylo_device=${tokB}.${tokA}` },
  );
  expect(await result(resReuse.clone())).toStrictEqual({
    status: 200,
    body: { userId, deviceId, approved: true, rpId: "localhost", encryptedDisplayName: null },
  });
  expect(cookies()).toContain(`veylo_device=${tokA}.${tokB}`);

  // Foreign deviceProof.deviceId in cookie triggers DEVICE_SWITCH_RETRY without wiping tokens.
  const proofForeign = await makeDeviceProof("login", "challenge", deviceB, pairB);
  expect(
    await result(
      await call(
        "/auth/login/verify",
        { response: authResponse, deviceProof: proofForeign.deviceProof },
        "POST",
        { Cookie: `veylo_challenge=x; veylo_device=${tokB}.${tokA}` },
      ),
    ),
  ).toStrictEqual({ status: 409, body: { error: "DEVICE_SWITCH_RETRY" } });

  // Revoked token for current user prunes only that user and preserves tokB.
  accounts.devicesByTokenHashes.mockResolvedValueOnce([rowB, { ...rowA, status: "revoked" }]);
  expect(
    await result(
      await call(
        "/auth/login/verify",
        { response: authResponse, deviceProof: proofA.deviceProof },
        "POST",
        { Cookie: `veylo_challenge=x; veylo_device=${tokB}.${tokA}` },
      ),
    ),
  ).toStrictEqual({ status: 409, body: { error: "AUTH_RETRY" } });
  expect(cookies()).toContain(`veylo_device=${tokB};`);

  // Unknown deviceProof.deviceId != ch.deviceId checks signature then returns AUTH_RETRY.
  const orphanId = crypto.randomUUID();
  const orphanPair = await generateDeviceKeyPair(orphanId);
  const orphanProof = await makeDeviceProof("login", "challenge", orphanId, orphanPair);
  accounts.devicesByTokenHashes.mockResolvedValueOnce([rowB]);
  expect(
    await result(
      await call(
        "/auth/login/verify",
        { response: authResponse, deviceProof: orphanProof.deviceProof },
        "POST",
        { Cookie: `veylo_challenge=x; veylo_device=${tokB}.${tokA}` },
      ),
    ),
  ).toStrictEqual({ status: 409, body: { error: "AUTH_RETRY" } });

  // Active-only revocation check in session-middleware inspects index 0 of veylo_device.
  accounts.session.mockResolvedValue(undefined);
  accounts.deviceByTokenHash.mockResolvedValueOnce(rowB);
  expect(
    await result(
      await call("/me", undefined, "GET", {
        Cookie: `veylo_session=expired; veylo_device=${tokB}.${tokA}`,
      }),
    ),
  ).toStrictEqual({ status: 401, body: { error: "SESSION_EXPIRED" } });
  expect(accounts.deviceByTokenHash).toHaveBeenLastCalledWith(hashB);

  // login/options multi-token filtering, revoked skipping, foreign skipping, legacy null signPublicKey reuse, knownDeviceId mismatch, and >16 token cap.
  const tokRevoked = randomToken();
  const hashRevoked = await tokenHash(tokRevoked);
  const extraTokens = Array.from({ length: 18 }, () => randomToken());
  accounts.devicesByTokenHashes.mockResolvedValueOnce([
    { ...rowA, tokenHash: hashRevoked, status: "revoked" },
    rowB,
    { ...rowA, id: crypto.randomUUID(), signPublicKey: null },
  ]);
  expect(
    await result(
      await call(
        "/auth/login/options",
        { expectedUserId: userId, knownDeviceId: deviceId },
        "POST",
        {
          Cookie: `veylo_device=bad!tok.${tokRevoked}.${tokRevoked}.${tokB}.${tokA}`,
        },
      ),
    ),
  ).toMatchObject({ status: 200, body: { newDevice: false, enrollDeviceKey: true } });

  // Matching user with non-matching knownDeviceId does not reuse device when signPublicKey is already enrolled.
  accounts.devicesByTokenHashes.mockResolvedValueOnce([rowA, rowB]);
  expect(
    await result(
      await call("/auth/login/options", { expectedUserId: userId, knownDeviceId: null }, "POST", {
        Cookie: `veylo_device=${tokB}.${tokA}`,
      }),
    ),
  ).toMatchObject({ status: 200, body: { newDevice: true } });

  // Matching user with matching knownDeviceId reuses enrolled device.
  accounts.devicesByTokenHashes.mockResolvedValueOnce([rowB, rowA]);
  expect(
    await result(
      await call(
        "/auth/login/options",
        { expectedUserId: userId, knownDeviceId: deviceId },
        "POST",
        { Cookie: `veylo_device=${tokB}.${tokA}` },
      ),
    ),
  ).toMatchObject({ status: 200, body: { newDevice: false, deviceId, enrollDeviceKey: false } });

  accounts.devicesByTokenHashes.mockResolvedValueOnce([]);
  await call("/auth/login/options", { expectedUserId: userId, knownDeviceId: null }, "POST", {
    Cookie: `veylo_device=${extraTokens.join(".")}`,
  });
  expect(accounts.devicesByTokenHashes).toHaveBeenLastCalledWith(expect.any(Array));
  expect(accounts.devicesByTokenHashes.mock.calls.at(-1)?.[0]).toHaveLength(16);
});
