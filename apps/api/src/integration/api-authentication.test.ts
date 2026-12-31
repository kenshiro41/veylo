import { vi, expect, it } from "vite-plus/test";
vi.mock("@veylo/db", async () => {
  const { accounts, items } = await import("./api-mocks");
  return {
    D1AccountRepository: function () {
      return accounts;
    },
    D1ItemRepository: function () {
      return items;
    },
  };
});
vi.mock("@simplewebauthn/server", async () => (await import("./api-mocks")).webauthn);
import { DEFAULT_ACCOUNT_DISPLAY_NAME } from "@veylo/shared";
import { encryptedItem } from "../../../../tests/fixtures/encrypted"; // Mock only external persistence and the authenticator; exercise real routing, schemas and hashing.
import {
  env,
  registerFixtureHooks,
  accounts,
  webauthn,
  bundle,
  userId,
  deviceId,
  chromeUserAgent,
  session,
  files,
  call,
  result,
  cookies,
  authentication,
  authHeaders,
  authResponse,
  makeDeviceProof,
  wrapVaultAccessKeyForDevice,
} from "./api.fixture";
registerFixtureHooks();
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
it("binds challenges and limits reauth allowCredentials to the current user without restricting login", async () => {
  accounts.passkeyCredentials.mockResolvedValueOnce([
    { id: "primary-cred", transports: ["internal", "hybrid", "invalid-transport"] },
    { id: "spare-cred", transports: [] },
  ]);
  webauthn.generateAuthenticationOptions.mockResolvedValue({ challenge: "challenge" });
  expect((await call("/auth/reauth/options", {})).status).toBe(200);
  expect(webauthn.generateAuthenticationOptions).toHaveBeenNthCalledWith(1, {
    rpID: "localhost",
    userVerification: "required",
    allowCredentials: [
      { id: "primary-cred", transports: ["internal", "hybrid"] },
      { id: "spare-cred" },
    ],
  });
  expect(accounts.addChallenge).toHaveBeenCalledWith(
    expect.objectContaining({ purpose: "reauth", userId, sessionId: session.id }) as unknown,
  );
  accounts.passkeyCredentials.mockResolvedValueOnce([]);
  expect(await result(await call("/auth/reauth/options", {}))).toStrictEqual({
    status: 400,
    body: { error: "PASSKEY_INVALID" },
  });
  expect((await call("/auth/login/options", {})).status).toBe(200);
  expect(webauthn.generateAuthenticationOptions).toHaveBeenNthCalledWith(2, {
    rpID: "localhost",
    userVerification: "required",
  });
  expect(accounts.addChallenge).toHaveBeenLastCalledWith(
    expect.objectContaining({ purpose: "login", userId: null, sessionId: null }) as unknown,
  );
  expect((await call("/auth/login/options", { expectedUserId: userId })).status).toBe(200);
  expect(accounts.addChallenge).toHaveBeenLastCalledWith(
    expect.objectContaining({ purpose: "login", userId, sessionId: null }) as unknown,
  );
});
function commonInvalidUserHandleResponses() {
  return [
    undefined,
    null,
    { userHandle: null },
    { userHandle: 123 },
    { userHandle: "" },
    { userHandle: userId },
    { userHandle: btoa(crypto.randomUUID()) },
    { userHandle: `${btoa(userId)}=` },
    { userHandle: ` ${btoa(userId)}` },
  ];
}

it.for([
  { purpose: "login" as const, extraResponses: [{}] },
  { purpose: "reauth" as const, extraResponses: [] },
])(
  "rejects invalid user handles during $purpose without side effects",
  async ({ purpose, extraResponses }) => {
    authentication();
    const { deviceProof } = await makeDeviceProof(purpose, "challenge");
    const invalidResponses = [...extraResponses, ...commonInvalidUserHandleResponses()];
    for (const response of invalidResponses) {
      expect(
        await result(
          await call(
            `/auth/${purpose}/verify`,
            { response: { ...authResponse, response }, deviceProof },
            "POST",
            authHeaders,
          ),
        ),
      ).toStrictEqual({ status: 400, body: { error: "PASSKEY_INVALID" } });
    }
    expect(webauthn.verifyAuthenticationResponse).not.toHaveBeenCalled();
    expect(accounts.advanceCounter).not.toHaveBeenCalled();
    expect(accounts.rotateSession).not.toHaveBeenCalled();
    expect(accounts.startPasskeySession).not.toHaveBeenCalled();
    expect(accounts.removeSession).not.toHaveBeenCalled();
    expect(accounts.addDevice).not.toHaveBeenCalled();
    expect(cookies()).not.toContain("veylo_session=");
    expect(cookies()).not.toContain("veylo_device=");
  },
);
it("allows omitted userHandle on allowCredentials-bound reauth while still verifying signature and ownership", async () => {
  authentication();
  const { deviceProof } = await makeDeviceProof("reauth", "challenge");
  const omittedHandleResponse = { ...authResponse, response: {} };
  expect(
    await result(
      await call(
        "/auth/reauth/verify",
        { response: omittedHandleResponse, deviceProof },
        "POST",
        authHeaders,
      ),
    ),
  ).toStrictEqual({ status: 200, body: { ok: true } });
  expect(webauthn.verifyAuthenticationResponse).toHaveBeenCalledTimes(1);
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

  // Omitted userHandle with another user's validly signed credential still fails ownership check after verification.
  accounts.consumeChallenge.mockResolvedValueOnce({
    userId: crypto.randomUUID(),
    sessionId: session.id,
    deviceId,
    challenge: "challenge",
  });
  expect(
    await result(
      await call(
        "/auth/reauth/verify",
        { response: omittedHandleResponse, deviceProof },
        "POST",
        authHeaders,
      ),
    ),
  ).toStrictEqual({ status: 400, body: { error: "ACCOUNT_MISMATCH" } });
});
it.for([
  { purpose: "login" as const, sessionId: (): string | null => null },
  { purpose: "reauth" as const, sessionId: (): string | null => session.id },
])(
  "conceals credential existence by returning PASSKEY_INVALID before ACCOUNT_MISMATCH on unverified $purpose assertions",
  async ({ purpose, sessionId }) => {
    authentication();
    const { deviceProof } = await makeDeviceProof(purpose, "challenge");
    const otherUserId = crypto.randomUUID();
    const challengeSessionId = sessionId();

    // 1. Unregistered credential -> PASSKEY_INVALID
    accounts.passkey.mockResolvedValueOnce(undefined);
    expect(
      await result(
        await call(
          `/auth/${purpose}/verify`,
          { response: authResponse, deviceProof },
          "POST",
          authHeaders,
        ),
      ),
    ).toStrictEqual({ status: 400, body: { error: "PASSKEY_INVALID" } });

    // 2. Registered credential belonging to another account + invalid signature -> PASSKEY_INVALID (not ACCOUNT_MISMATCH)
    accounts.consumeChallenge.mockResolvedValueOnce({
      userId: otherUserId,
      sessionId: challengeSessionId,
      deviceId,
      challenge: "challenge",
    });
    webauthn.verifyAuthenticationResponse.mockRejectedValueOnce(new Error("bad signature"));
    expect(
      await result(
        await call(
          `/auth/${purpose}/verify`,
          { response: authResponse, deviceProof },
          "POST",
          authHeaders,
        ),
      ),
    ).toStrictEqual({ status: 400, body: { error: "PASSKEY_INVALID" } });

    // 3. Registered credential belonging to another account + verified: false -> PASSKEY_INVALID
    accounts.consumeChallenge.mockResolvedValueOnce({
      userId: otherUserId,
      sessionId: challengeSessionId,
      deviceId,
      challenge: "challenge",
    });
    webauthn.verifyAuthenticationResponse.mockResolvedValueOnce({ verified: false });
    expect(
      await result(
        await call(
          `/auth/${purpose}/verify`,
          { response: authResponse, deviceProof },
          "POST",
          authHeaders,
        ),
      ),
    ).toStrictEqual({ status: 400, body: { error: "PASSKEY_INVALID" } });

    // 4. Registered credential belonging to another account + valid signature -> ACCOUNT_MISMATCH
    accounts.consumeChallenge.mockResolvedValueOnce({
      userId: otherUserId,
      sessionId: challengeSessionId,
      deviceId,
      challenge: "challenge",
    });
    expect(
      await result(
        await call(
          `/auth/${purpose}/verify`,
          { response: authResponse, deviceProof },
          "POST",
          authHeaders,
        ),
      ),
    ).toStrictEqual({ status: 400, body: { error: "ACCOUNT_MISMATCH" } });
    expect(accounts.advanceCounter).not.toHaveBeenCalled();
    expect(accounts.rotateSession).not.toHaveBeenCalled();
    expect(accounts.startPasskeySession).not.toHaveBeenCalled();
  },
);
it("rejects absent credentials, invalid signatures and failed counter compare-and-swap", async () => {
  authentication();
  const { deviceProof } = await makeDeviceProof("login", "challenge");
  accounts.passkey.mockImplementationOnce(async () => {});
  expect(
    await result(
      await call(
        "/auth/login/verify",
        { response: authResponse, deviceProof },
        "POST",
        authHeaders,
      ),
    ),
  ).toStrictEqual({ status: 400, body: { error: "PASSKEY_INVALID" } });
  webauthn.verifyAuthenticationResponse.mockRejectedValueOnce(new Error("signature"));
  expect(
    await result(
      await call(
        "/auth/login/verify",
        { response: authResponse, deviceProof },
        "POST",
        authHeaders,
      ),
    ),
  ).toStrictEqual({ status: 400, body: { error: "PASSKEY_INVALID" } });
  webauthn.verifyAuthenticationResponse.mockResolvedValueOnce({ verified: false });
  expect(
    await result(
      await call(
        "/auth/login/verify",
        { response: authResponse, deviceProof },
        "POST",
        authHeaders,
      ),
    ),
  ).toStrictEqual({ status: 400, body: { error: "PASSKEY_INVALID" } });
  accounts.advanceCounter.mockImplementationOnce(async () => {});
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
  expect(accounts.startPasskeySession).not.toHaveBeenCalled();
});
it("refuses reauthentication with another account or session and updates only the bound session", async () => {
  authentication();
  const { deviceProof } = await makeDeviceProof("reauth", "challenge");
  accounts.consumeChallenge.mockResolvedValueOnce({
    userId: crypto.randomUUID(),
    sessionId: session.id,
    deviceId,
    challenge: "challenge",
  });
  expect(
    await result(
      await call(
        "/auth/reauth/verify",
        { response: authResponse, deviceProof },
        "POST",
        authHeaders,
      ),
    ),
  ).toStrictEqual({ status: 400, body: { error: "ACCOUNT_MISMATCH" } });
  accounts.consumeChallenge.mockResolvedValueOnce({
    userId,
    sessionId: "other-session",
    deviceId,
    challenge: "challenge",
  });
  expect(
    await result(
      await call(
        "/auth/reauth/verify",
        { response: authResponse, deviceProof },
        "POST",
        authHeaders,
      ),
    ),
  ).toStrictEqual({ status: 400, body: { error: "SESSION_CHANGED" } });
  accounts.session.mockResolvedValueOnce({
    session: { ...session, familyId: "original-hash" },
    device: { id: deviceId, status: "approved" },
  });
  expect(
    await result(
      await call(
        "/auth/reauth/verify",
        { response: authResponse, deviceProof },
        "POST",
        authHeaders,
      ),
    ),
  ).toStrictEqual({ status: 200, body: { ok: true } });
  expect(cookies()).toMatch(/veylo_session=[\w-]{43}\.original-hash;/u);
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
  expect(accounts.startPasskeySession).not.toHaveBeenCalled();
});

it("returns a conflict during login when device key enrollment loses the race", async () => {
  const purpose = "login";
  authentication();
  const { deviceProof } = await makeDeviceProof(purpose, "challenge");
  accounts.deviceByTokenHash.mockResolvedValue({
    id: deviceId,
    userId,
    status: "approved",
    signPublicKey: null,
    encryptPublicKey: null,
    keyFingerprint: null,
  });
  accounts.enrollDeviceKey.mockResolvedValueOnce(false);
  expect(
    await result(
      await call(
        `/auth/${purpose}/verify`,
        { response: authResponse, deviceProof },
        "POST",
        authHeaders,
      ),
    ),
  ).toStrictEqual({ status: 409, body: { error: "DEVICE_APPROVAL_CONFLICT" } });
  expect(accounts.enrollDeviceKey).toHaveBeenCalledTimes(1);
  expect(accounts.startPasskeySession).not.toHaveBeenCalled();
  expect(accounts.rotateSession).not.toHaveBeenCalled();
  expect(cookies()).not.toContain("veylo_session=");
  expect(cookies()).not.toContain("veylo_device=");
});

it("replaces the previous session for known approved devices and enrolls legacy device keys", async () => {
  authentication();
  const { pair, deviceProof } = await makeDeviceProof("login", "challenge");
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
        "/auth/login/verify",
        { response: authResponse, deviceProof },
        "POST",
        authHeaders,
      ),
    ),
  ).toStrictEqual({
    status: 200,
    body: { userId, deviceId, approved: true, rpId: "localhost", encryptedDisplayName: null },
  });
  expect(accounts.enrollDeviceKey).toHaveBeenCalledWith(userId, deviceId, {
    signPublicKey: pair.signPublicKey,
    encryptPublicKey: pair.encryptPublicKey,
    keyFingerprint: pair.fingerprint,
  });
  expect(accounts.advanceCounter).toHaveBeenCalledWith("credential-id", 1, 2);
  expect(webauthn.verifyAuthenticationResponse).toHaveBeenCalledWith(
    expect.objectContaining({
      credential: {
        id: "credential-id",
        publicKey: new Uint8Array([251, 255]),
        counter: 1,
        transports: ["internal"],
      },
      requireUserVerification: true,
    }) as unknown,
  );
  expect(accounts.startPasskeySession).toHaveBeenCalledWith(
    expect.objectContaining({
      userId,
      deviceId,
      id: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown,
    }) as unknown,
    "credential-id",
    "approved",
    expect.stringMatching(/^[0-9a-f]{64}$/) as unknown,
  );
  expect(accounts.startPasskeySession).toHaveBeenCalledTimes(1);
});
it("rejects a valid passkey for another account before replacing browser authorization", async () => {
  authentication();
  const { deviceProof } = await makeDeviceProof("login", "challenge");
  accounts.consumeChallenge.mockResolvedValueOnce({
    userId: crypto.randomUUID(),
    sessionId: null,
    deviceId,
    challenge: "challenge",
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
  ).toStrictEqual({ status: 400, body: { error: "ACCOUNT_MISMATCH" } });
  expect(accounts.addDevice).not.toHaveBeenCalled();
  expect(accounts.removeSession).not.toHaveBeenCalled();
  expect(accounts.startPasskeySession).not.toHaveBeenCalled();
  expect(cookies()).not.toContain("veylo_device=");
  expect(cookies()).not.toContain("veylo_session=");
});
it("allows a revoked browser to log in as a new pending device without restoring its approval", async () => {
  authentication();
  const replacement = crypto.randomUUID();
  accounts.consumeChallenge.mockResolvedValue({
    userId: null,
    sessionId: null,
    deviceId: replacement,
    challenge: "challenge",
  });
  const { deviceProof } = await makeDeviceProof("login", "challenge", replacement);
  accounts.deviceByTokenHash.mockResolvedValue({
    id: deviceId,
    userId,
    status: "revoked",
    signPublicKey: null,
    encryptPublicKey: null,
  });
  accounts.addDevice.mockResolvedValue({ id: replacement, status: "pending" });
  expect(
    await result(
      await call(
        "/auth/login/verify",
        { response: authResponse, deviceProof },
        "POST",
        authHeaders,
      ),
    ),
  ).toStrictEqual({
    status: 200,
    body: {
      userId,
      deviceId: replacement,
      approved: false,
      rpId: "localhost",
      encryptedDisplayName: null,
    },
  });
  expect(accounts.addDevice).toHaveBeenCalledWith(
    expect.objectContaining({ id: replacement, userId, status: "pending" }) as unknown,
  );
  expect(accounts.startPasskeySession).toHaveBeenCalledWith(
    expect.objectContaining({ deviceId: replacement }) as unknown,
    "credential-id",
    "pending",
    expect.stringMatching(/^[0-9a-f]{64}$/) as unknown,
  );
  expect(accounts.changeDevice).not.toHaveBeenCalled();
  expect(cookies()).toMatch(/veylo_device=[A-Za-z0-9_-]{43}/);
});
it("creates pending devices when no cookie is present and fails if persistence cannot create one", async () => {
  authentication();
  const { deviceProof } = await makeDeviceProof("login", "challenge");
  accounts.addDevice
    .mockResolvedValueOnce({ id: deviceId, status: "pending" })
    .mockImplementationOnce(async () => {});
  const response = await call(
    "/auth/login/verify",
    { response: authResponse, deviceProof },
    "POST",
    {
      Cookie: "veylo_challenge=x",
      "User-Agent": chromeUserAgent,
    },
  );
  expect(await result(response.clone())).toStrictEqual({
    status: 200,
    body: {
      userId,
      deviceId,
      approved: false,
      rpId: "localhost",
      encryptedDisplayName: null,
    },
  });
  expect(cookies()).toContain("veylo_device=");
  expect(accounts.addDevice).toHaveBeenCalledWith(
    expect.objectContaining({
      userId,
      status: "pending",
      name: "Windows · Chrome 142.0.0.0",
      tokenHash: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown,
    }) as unknown,
  );
  expect(accounts.removeSession).not.toHaveBeenCalled();
  const blocked = await call(
    "/auth/login/verify",
    { response: authResponse, deviceProof },
    "POST",
    authHeaders,
  );
  expect(await result(blocked)).toStrictEqual({ status: 409, body: { error: "AUTH_RETRY" } });
  expect(accounts.addDevice).toHaveBeenLastCalledWith(
    expect.objectContaining({ name: "OS不明 · ブラウザ不明" }) as unknown,
  );
});
it.for([
  ["SESSION_EXPIRED", 401],
  ["REAUTH_REQUIRED", 403],
] as const)(
  "reports %s when authorization expires before attachment storage",
  async ([error, status]) => {
    const item = encryptedItem({ vaultId: bundle.vaults[0].id });
    const asset = {
      id: item.id,
      vaultId: item.vaultId,
      keyVersion: 1,
      wrappedKey: item.wrappedKey,
      content: item.content,
    };
    accounts.assertAuthorized.mockRejectedValueOnce(new Error(error));
    expect(await result(await call(`/files/${asset.id}`, asset, "PUT"))).toStrictEqual({
      status,
      body: { error },
    });
    expect(files.put).not.toHaveBeenCalled();
  },
);
it("accepts an identical concurrently registered attachment and preserves its R2 object", async () => {
  const item = encryptedItem({ vaultId: bundle.vaults[0].id });
  const asset = {
    id: item.id,
    vaultId: item.vaultId,
    keyVersion: 1,
    wrappedKey: item.wrappedKey,
    content: item.content,
  };
  const objectKey = `${userId}/${item.id}`;
  accounts.attachment.mockResolvedValue({ vaultId: item.vaultId, objectKey });
  accounts.addAttachment.mockResolvedValueOnce({ meta: { changes: 0 } });
  files.get.mockResolvedValue({ text: async () => JSON.stringify(asset) });
  expect((await call(`/files/${item.id}`, asset, "PUT")).status).toBe(200);
  expect(files.put).not.toHaveBeenCalled();
  expect(files.delete).not.toHaveBeenCalled();
});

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
