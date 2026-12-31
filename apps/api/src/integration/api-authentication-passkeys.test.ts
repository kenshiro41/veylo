import { vi, expect, it } from "vite-plus/test";
import { DEFAULT_ACCOUNT_DISPLAY_NAME } from "@veylo/shared";
import {
  registerFixtureHooks,
  accounts,
  webauthn,
  bundle,
  userId,
  deviceId,
  session,
  call,
  result,
  cookies,
  authentication,
  authHeaders,
  authResponse,
  makeDeviceProof,
  wrapVaultAccessKeyForDevice,
} from "./api.fixture";

vi.mock("@veylo/db", async () => (await import("./api-mocks")).repositories);
vi.mock("@simplewebauthn/server", async () => (await import("./api-mocks")).webauthn);

registerFixtureHooks();

const wrap = { v: 1 as const, iv: "A".repeat(16), data: "A".repeat(64) };

function accountWithPasskeys(...ids: string[]) {
  return {
    ...bundle,
    kdf: null,
    passkeyAccess: {
      v: 1,
      recovery: wrap,
      credentials: ids.map((id) => ({ id, key: wrap })),
    },
  };
}

function verifyRegistration(id: string) {
  accounts.consumeChallenge.mockResolvedValue({
    userId,
    sessionId: session.id,
    deviceId,
    challenge: "new",
  });
  webauthn.verifyRegistrationResponse.mockResolvedValue({
    verified: true,
    registrationInfo: { credential: { id, publicKey: new Uint8Array([251, 255]), counter: 0 } },
  });
}

it("binds spare credential registration to a recent approved passkey session", async () => {
  const existing = [{ id: "existing" }];
  accounts.passkeyIds.mockResolvedValue(existing);
  webauthn.generateRegistrationOptions.mockResolvedValue({ challenge: "new-credential" });
  accounts.session.mockResolvedValueOnce({
    session: { ...session, reauthAt: 0 },
    device: { status: "approved" },
  });
  expect(
    (
      await call("/auth/passkeys/options", {
        expectedUserId: userId,
        expectedEncryptedDisplayName: null,
      })
    ).status,
  ).toBe(403);
  expect(accounts.addChallenge).not.toHaveBeenCalled();
  expect(
    (
      await call("/auth/passkeys/options", {
        expectedUserId: userId,
        expectedEncryptedDisplayName: null,
      })
    ).status,
  ).toBe(200);
  expect(webauthn.generateRegistrationOptions).toHaveBeenCalledWith(
    expect.objectContaining({
      excludeCredentials: existing,
      userID: new TextEncoder().encode(userId),
      userName: DEFAULT_ACCOUNT_DISPLAY_NAME,
      userDisplayName: DEFAULT_ACCOUNT_DISPLAY_NAME,
    }) as unknown,
  );
  expect(accounts.addChallenge).toHaveBeenCalledWith(
    expect.objectContaining({ purpose: "add-passkey", userId, sessionId: session.id }) as unknown,
  );
});

it("adds a spare credential only when the registration challenge belongs to this account and session", async () => {
  const path = "/auth/passkeys/verify";
  accounts.consumeChallenge
    .mockResolvedValueOnce({ userId, sessionId: "somewhere else" })
    .mockResolvedValueOnce({ userId: crypto.randomUUID(), sessionId: session.id })
    .mockResolvedValue({ userId, sessionId: session.id, challenge: "new-credential" });
  expect(await result(await call(path, {}, "POST", authHeaders))).toStrictEqual({
    status: 400,
    body: { error: "SESSION_CHANGED" },
  });
  expect(await result(await call(path, {}, "POST", authHeaders))).toStrictEqual({
    status: 400,
    body: { error: "ACCOUNT_MISMATCH" },
  });
  expect(webauthn.verifyRegistrationResponse).not.toHaveBeenCalled();
  webauthn.verifyRegistrationResponse.mockResolvedValue({
    verified: true,
    registrationInfo: {
      credential: { id: "spare", publicKey: new Uint8Array([251, 255]), counter: 0 },
      credentialDeviceType: "multiDevice",
      credentialBackedUp: true,
    },
  });
  accounts.addPasskey.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  expect((await call(path, {}, "POST", authHeaders)).status).toBe(201);
  expect(accounts.addPasskey).toHaveBeenCalledExactlyOnceWith(userId, {
    id: "spare",
    publicKey: "-_8",
    counter: 0,
    transports: [],
    deviceType: "multiDevice",
    backedUp: true,
    name: "",
  });
  expect(await result(await call(path, {}, "POST", authHeaders))).toStrictEqual({
    status: 409,
    body: { error: "PASSKEY_EXISTS" },
  });
  expect(accounts.register).not.toHaveBeenCalled();
  expect(accounts.startPasskeySession).not.toHaveBeenCalled();
});

it("binds the initial PRF wrap to the credential that was verified and allows PRF-less setup", async () => {
  verifyRegistration("first");
  const { pair, deviceProof } = await makeDeviceProof("register", "new");
  const deviceGrant = await wrapVaultAccessKeyForDevice({
    vakBytes: new Uint8Array(32).fill(5),
    userId,
    approverDeviceId: deviceId,
    approverSignKey: pair.signPrivateKey,
    approverSignPublicKey: pair.signPublicKey,
    targetDeviceId: deviceId,
    targetSignPublicKey: pair.signPublicKey,
    targetEncryptPublicKey: pair.encryptPublicKey,
    accessKeyVersion: 1,
  });
  const register = (candidate: ReturnType<typeof accountWithPasskeys>) =>
    call(
      "/auth/register/verify",
      {
        response: {},
        bundle: candidate,
        deviceProof,
        recoveryPublicKey: "R".repeat(43),
        deviceGrant,
      },
      "POST",
      authHeaders,
    );
  expect((await register(accountWithPasskeys("other"))).status).toBe(400);
  expect((await register(accountWithPasskeys("first", "other"))).status).toBe(400);
  expect(accounts.register).not.toHaveBeenCalled();
  expect((await register(accountWithPasskeys())).status).toBe(200);
  expect((await register(accountWithPasskeys("first"))).status).toBe(200);
});

it("requires the same bundle version and retains the current wraps when adding a PRF credential", async () => {
  verifyRegistration("spare");
  const previous = accountWithPasskeys("first");
  const candidate = accountWithPasskeys("first", "spare");
  const add = (candidateBundle: ReturnType<typeof accountWithPasskeys>, baseVersion = 2) =>
    call(
      "/auth/passkeys/verify",
      { response: {}, bundle: candidateBundle, baseVersion },
      "POST",
      authHeaders,
    );
  accounts.account.mockResolvedValue({
    id: userId,
    bundle: previous,
    bundleVersion: 2,
    accessKeyVersion: 1,
  });
  expect((await add(candidate, 1)).status).toBe(409);
  accounts.account.mockResolvedValueOnce({
    id: userId,
    bundle,
    bundleVersion: 2,
    accessKeyVersion: 1,
  });
  expect(await result(await add(candidate))).toMatchObject({
    status: 400,
    body: { error: "PASSKEY_WRAP_MISMATCH" },
  });
  expect((await add(accountWithPasskeys("first", "other"))).status).toBe(400);
  expect((await add(accountWithPasskeys("spare"))).status).toBe(400);
  // Rejects keyVersion bump bypass that would skip preservesPasskeyAccess recovery/wrap checks
  const candidateAccess = candidate.passkeyAccess;
  const bumpedWithTamperedRecovery = {
    ...candidate,
    passkeyAccess: {
      ...candidateAccess,
      keyVersion: 2,
      recovery: { v: 1 as const, iv: "Z".repeat(16), data: "Z".repeat(64) },
    },
  };
  expect((await add(bumpedWithTamperedRecovery)).status).toBe(400);
  const bumpedSameWraps = {
    ...candidate,
    passkeyAccess: { ...candidateAccess, keyVersion: 2 },
  };
  expect((await add(bumpedSameWraps)).status).toBe(400);
  accounts.account.mockResolvedValueOnce({
    id: userId,
    bundle: previous,
    bundleVersion: 2,
    accessKeyVersion: 2,
  });
  expect((await add(candidate)).status).toBe(400);
  expect(accounts.addUnlockPasskey).not.toHaveBeenCalled();
  accounts.addUnlockPasskey.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  expect((await add(candidate)).status).toBe(409);
  expect(await result(await add(candidate))).toStrictEqual({ status: 201, body: { version: 3 } });
});

it("lists login-only credentials separately, keeps unrelated sessions on revoke, and requires recent auth", async () => {
  accounts.account.mockResolvedValue({
    id: userId,
    bundle: accountWithPasskeys("first"),
    bundleVersion: 2,
  });
  accounts.listPasskeys.mockResolvedValue([
    {
      id: "first",
      name: "MacBook",
      deviceType: "multiDevice",
      backedUp: true,
      createdAt: 10,
      lastUsedAt: 20,
    },
    {
      id: "login-only",
      name: "Phone",
      deviceType: "singleDevice",
      backedUp: false,
      createdAt: 11,
      lastUsedAt: null,
    },
  ]);
  expect(await result(await call("/auth/passkeys"))).toStrictEqual({
    status: 200,
    body: [
      {
        id: "first",
        unlocks: true,
        name: "MacBook",
        deviceType: "multiDevice",
        backedUp: true,
        createdAt: 10,
        lastUsedAt: 20,
      },
      {
        id: "login-only",
        unlocks: false,
        name: "Phone",
        deviceType: "singleDevice",
        backedUp: false,
        createdAt: 11,
        lastUsedAt: null,
      },
    ],
  });
  accounts.session.mockResolvedValueOnce({
    session: { ...session, reauthAt: 0 },
    device: { status: "approved" },
  });
  expect((await call("/auth/passkeys/login-only/revoke", {})).status).toBe(403);
  expect(accounts.revokePasskey).not.toHaveBeenCalled();
  accounts.revokePasskey.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  accounts.session.mockResolvedValue({
    session: { ...session, credentialId: "first", reauthAt: Date.now() },
    device: { id: deviceId, status: "approved" },
  });
  expect(await result(await call("/auth/passkeys/first/revoke", {}))).toStrictEqual({
    status: 409,
    body: { error: "PASSKEY_REVOKE_CONFLICT" },
  });
  expect(cookies()).not.toContain("veylo_session=");
  expect(await result(await call("/auth/passkeys/login-only/revoke", {}))).toStrictEqual({
    status: 200,
    body: { ok: true, sessionEnded: false },
  });
  expect(cookies()).not.toMatch(/veylo_session=; /);
  accounts.revokePasskey.mockResolvedValueOnce(true);
  expect(await result(await call("/auth/passkeys/first/revoke", {}))).toStrictEqual({
    status: 200,
    body: { ok: true, sessionEnded: true },
  });
  expect(cookies()).toMatch(/veylo_session=; /);
});

it("does not issue a session cookie when a credential or device changes before session creation", async () => {
  authentication();
  const { deviceProof } = await makeDeviceProof("login", "challenge");
  accounts.deviceByTokenHash.mockResolvedValue({
    id: deviceId,
    userId,
    status: "approved",
    signPublicKey: null,
    encryptPublicKey: null,
  });
  accounts.startPasskeySession.mockResolvedValue(false);
  const response = await call(
    "/auth/login/verify",
    { response: authResponse, deviceProof },
    "POST",
    authHeaders,
  );
  expect(await result(response)).toStrictEqual({ status: 409, body: { error: "AUTH_RETRY" } });
  expect(accounts.removeSession).not.toHaveBeenCalled();
  expect(cookies()).not.toMatch(/veylo_session=[A-Za-z0-9_-]/);
});
