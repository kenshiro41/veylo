import { vi, expect, it } from "vite-plus/test";
import {
  registerFixtureHooks,
  accounts,
  webauthn,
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
} from "./api.fixture";

vi.mock("@veylo/db", async () => (await import("./api-mocks")).repositories);
vi.mock("@simplewebauthn/server", async () => (await import("./api-mocks")).webauthn);

registerFixtureHooks();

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
