import { vi, expect, it } from "vite-plus/test";
import { DEFAULT_ACCOUNT_DISPLAY_NAME } from "@veylo/shared";
import { sealKeyHistorySegment } from "../../../../packages/crypto/src/key-history";
import { aes, random } from "../../../../packages/crypto/src/primitives";
import {
  env,
  registerFixtureHooks,
  accounts,
  cookies,
  webauthn,
  bundle,
  userId,
  deviceId,
  session,
  files,
  call,
  result,
  authentication,
  authHeaders,
  authResponse,
  makeDeviceProof,
  wrapVaultAccessKeyForDevice,
} from "./api.fixture";

vi.mock("@veylo/db", async () => (await import("./api-mocks")).repositories);
vi.mock("@simplewebauthn/server", async () => (await import("./api-mocks")).webauthn);

registerFixtureHooks();

it("sets human-readable WebAuthn user.name and displayName while preserving stable UUID userID across accounts", async () => {
  const firstAccountId = crypto.randomUUID();
  const secondAccountId = crypto.randomUUID();
  accounts.account.mockResolvedValue(undefined);
  webauthn.generateRegistrationOptions.mockResolvedValue({ challenge: "reg-challenge" });

  expect(
    (await call("/auth/register/options", { bundleId: firstAccountId, displayName: "  仕事用  " }))
      .status,
  ).toBe(200);
  expect(webauthn.generateRegistrationOptions).toHaveBeenLastCalledWith(
    expect.objectContaining({
      userID: new TextEncoder().encode(firstAccountId),
      userName: "仕事用",
      userDisplayName: "仕事用",
    }) as unknown,
  );

  // Duplicate display names across distinct accounts are permitted; userID remains unique UUID bytes.
  expect(
    (await call("/auth/register/options", { bundleId: secondAccountId, displayName: "仕事用" }))
      .status,
  ).toBe(200);
  expect(webauthn.generateRegistrationOptions).toHaveBeenLastCalledWith(
    expect.objectContaining({
      userID: new TextEncoder().encode(secondAccountId),
      userName: "仕事用",
      userDisplayName: "仕事用",
    }) as unknown,
  );

  // Omitting displayName uses the non-UUID default label.
  expect((await call("/auth/register/options", { bundleId: firstAccountId })).status).toBe(200);
  expect(webauthn.generateRegistrationOptions).toHaveBeenLastCalledWith(
    expect.objectContaining({
      userID: new TextEncoder().encode(firstAccountId),
      userName: DEFAULT_ACCOUNT_DISPLAY_NAME,
      userDisplayName: DEFAULT_ACCOUNT_DISPLAY_NAME,
    }) as unknown,
  );

  // Spare passkey options also receive the validated displayName and keep session userId as userID.
  accounts.passkeyIds.mockResolvedValue([{ id: "primary-cred" }]);
  expect(
    (
      await call("/auth/passkeys/options", {
        displayName: "  個人用  ",
        expectedUserId: userId,
        expectedEncryptedDisplayName: null,
      })
    ).status,
  ).toBe(200);
  expect(webauthn.generateRegistrationOptions).toHaveBeenLastCalledWith(
    expect.objectContaining({
      userID: new TextEncoder().encode(userId),
      userName: "個人用",
      userDisplayName: "個人用",
    }) as unknown,
  );

  // Invalid display names are rejected on both registration and spare passkey options.
  for (const invalid of ["", "   ", "bad\nname", "a".repeat(65)]) {
    expect(
      (await call("/auth/register/options", { bundleId: firstAccountId, displayName: invalid }))
        .status,
    ).toBe(400);
    expect(
      (
        await call("/auth/passkeys/options", {
          displayName: invalid,
          expectedUserId: userId,
          expectedEncryptedDisplayName: null,
        })
      ).status,
    ).toBe(400);
  }
});

it("updates encrypted display name only for the authenticated approved account and exposes it in /api/me", async () => {
  const encryptedDisplayName = {
    v: 1 as const,
    iv: bundle.vaults[0].master.iv,
    data: "A".repeat(64),
  };
  accounts.updateDisplayName.mockResolvedValue(true);
  expect(
    (await call("/account/display-name", { expectedUserId: userId, encryptedDisplayName })).status,
  ).toBe(200);
  expect(accounts.updateDisplayName).toHaveBeenCalledExactlyOnceWith(userId, encryptedDisplayName);

  // Cross-account update (e.g. cookie switched in another tab) is rejected before DB write.
  expect(
    await result(
      await call("/account/display-name", {
        expectedUserId: crypto.randomUUID(),
        encryptedDisplayName,
      }),
    ),
  ).toStrictEqual({ status: 400, body: { error: "ACCOUNT_MISMATCH" } });
  expect(accounts.updateDisplayName).toHaveBeenCalledTimes(1);

  // Invalid or oversized envelope is rejected.
  expect(
    (
      await call("/account/display-name", {
        expectedUserId: userId,
        encryptedDisplayName: "plaintext",
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await call("/account/display-name", {
        expectedUserId: userId,
        encryptedDisplayName: { ...encryptedDisplayName, data: "A".repeat(365) },
      })
    ).status,
  ).toBe(400);

  // Pending device cannot update account display name.
  accounts.session.mockResolvedValueOnce({
    session,
    device: { id: deviceId, name: "Pending", status: "pending" },
  });
  expect(
    (await call("/account/display-name", { expectedUserId: userId, encryptedDisplayName })).status,
  ).toBe(403);

  // /api/me exposes encryptedDisplayName and rpId for Signal API synchronization.
  accounts.account.mockResolvedValueOnce({
    id: userId,
    bundle,
    bundleVersion: 1,
    recoveryPublicKey: null,
    encryptedDisplayName,
  });
  accounts.hasDeviceGrant.mockResolvedValueOnce(true);
  expect(await result(await call("/me", undefined, "GET", authHeaders))).toMatchObject({
    status: 200,
    body: {
      userId,
      encryptedDisplayName,
      rpId: "localhost",
    },
  });

  // /api/auth/passkeys/options requires expectedUserId and expectedEncryptedDisplayName (missing -> 400).
  expect((await call("/auth/passkeys/options", {})).status).toBe(400);
  expect((await call("/auth/passkeys/options", { expectedUserId: userId })).status).toBe(400);
  expect(
    (await call("/auth/passkeys/options", { expectedEncryptedDisplayName: null })).status,
  ).toBe(400);

  // /api/auth/passkeys/options enforces expectedUserId and expectedEncryptedDisplayName.
  expect(
    await result(
      await call("/auth/passkeys/options", {
        displayName: "仕事用",
        expectedUserId: crypto.randomUUID(),
        expectedEncryptedDisplayName: null,
      }),
    ),
  ).toStrictEqual({ status: 400, body: { error: "ACCOUNT_MISMATCH" } });
  accounts.account.mockResolvedValueOnce({
    id: userId,
    bundle,
    bundleVersion: 1,
    recoveryPublicKey: null,
    encryptedDisplayName,
  });
  expect(
    await result(
      await call("/auth/passkeys/options", {
        displayName: "仕事用",
        expectedUserId: userId,
        expectedEncryptedDisplayName: { ...encryptedDisplayName, data: "B".repeat(64) },
      }),
    ),
  ).toStrictEqual({ status: 409, body: { error: "DISPLAY_NAME_CONFLICT" } });
  accounts.account.mockResolvedValueOnce({
    id: userId,
    bundle,
    bundleVersion: 1,
    recoveryPublicKey: null,
    encryptedDisplayName,
  });
  accounts.passkeyIds.mockResolvedValueOnce([]);
  webauthn.generateRegistrationOptions.mockResolvedValueOnce({ challenge: "spare-challenge" });
  expect(
    (
      await call("/auth/passkeys/options", {
        displayName: "仕事用",
        expectedUserId: userId,
        expectedEncryptedDisplayName: encryptedDisplayName,
      })
    ).status,
  ).toBe(200);
});

it("falls back to safe non-empty error codes when routes throw HTTPException without a message", async () => {
  accounts.rejectDevice.mockResolvedValueOnce(false);
  expect(await result(await call(`/devices/${crypto.randomUUID()}/reject`, {}))).toStrictEqual({
    status: 404,
    body: { error: "NOT_FOUND" },
  });
});

it.for([
  { accepted: true, expectedStatus: 200 },
  { accepted: false, expectedStatus: 409 },
])(
  "binds only the erasure challenge to the rotated session (accepted $accepted)",
  async ({ accepted, expectedStatus }) => {
    env.ACCOUNT_ERASURE = "review";
    env.ERASURE_LEDGER = { ...files };
    authentication();
    const requestId = crypto.randomUUID();
    webauthn.generateAuthenticationOptions.mockResolvedValue({ challenge: "challenge" });
    expect((await call("/auth/erasure/options", { requestId })).status).toBe(200);
    const challenge: unknown = accounts.addChallenge.mock.calls[0][0];
    expect(challenge).toMatchObject({ purpose: "erasure", sessionId: session.id });
    accounts.consumeChallenge.mockResolvedValueOnce(challenge);
    accounts.rotateSession.mockResolvedValueOnce(accepted);
    const { deviceProof } = await makeDeviceProof("reauth", "challenge");
    const response = await call(
      "/auth/erasure/verify",
      { response: authResponse, deviceProof },
      "POST",
      authHeaders,
    );
    expect(response.status).toBe(expectedStatus);
    expect(accounts.rotateSession.mock.lastCall?.[0]).toMatchObject({
      erasureRequestId: requestId,
      userId,
    });
    expect(cookies().includes("veylo_session=")).toBe(accepted);
  },
);

it("registers with authenticated key history and encrypted display name, and surfaces history conflicts", async () => {
  const vault = bundle.vaults[0];
  const history = await sealKeyHistorySegment(
    await aes(random()),
    { kind: "personal", vaultId: vault.id, keyVersion: 2, previous: null },
    new Map([[1, random()]]),
  );
  const migratedBundle = {
    ...bundle,
    kdf: null,
    vaults: [
      {
        ...vault,
        keyVersion: 2,
        previous: [],
        history,
        legacyRecovery: [{ keyVersion: 1, recovery: vault.recovery }],
      },
      ...bundle.vaults.slice(1),
    ],
    passkeyAccess: {
      v: 1 as const,
      keyVersion: 1,
      recovery: vault.recovery,
      credentials: [],
    },
  };
  const encryptedDisplayName = {
    v: 1 as const,
    iv: vault.master.iv,
    data: "A".repeat(64),
  };
  const challenge = "register-history-challenge";
  const { pair, deviceProof } = await makeDeviceProof("register", challenge);
  const deviceGrant = await wrapVaultAccessKeyForDevice({
    vakBytes: random(),
    userId,
    approverDeviceId: deviceId,
    approverSignKey: pair.signPrivateKey,
    approverSignPublicKey: pair.signPublicKey,
    targetDeviceId: deviceId,
    targetSignPublicKey: pair.signPublicKey,
    targetEncryptPublicKey: pair.encryptPublicKey,
    accessKeyVersion: 1,
  });
  accounts.consumeChallenge.mockResolvedValue({ userId, challenge, deviceId });
  webauthn.verifyRegistrationResponse.mockResolvedValue({
    verified: true,
    registrationInfo: {
      credential: { id: "history-credential", publicKey: new Uint8Array([251, 255]), counter: 0 },
    },
  });
  const body = {
    response: {},
    bundle: migratedBundle,
    deviceProof,
    recoveryPublicKey: "R".repeat(43),
    encryptedDisplayName,
    deviceGrant,
  };
  const headers = { Cookie: "veylo_challenge=x" };
  expect(await result(await call("/auth/register/verify", body, "POST", headers))).toStrictEqual({
    status: 200,
    body: { userId, deviceId, approved: true, rpId: "localhost", encryptedDisplayName },
  });
  expect(accounts.register).toHaveBeenLastCalledWith(
    expect.objectContaining({
      bundle: migratedBundle,
      encryptedDisplayName,
      minDeviceSuite: 1,
    }) as unknown,
  );
  expect(cookies()).toContain("veylo_session=");
  accounts.register.mockResolvedValueOnce(false);
  expect(await result(await call("/auth/register/verify", body, "POST", headers))).toStrictEqual({
    status: 409,
    body: { error: "KEY_HISTORY_REGISTRATION_CONFLICT" },
  });
});
