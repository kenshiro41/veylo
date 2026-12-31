import { vi, expect, it } from "vite-plus/test";
import {
  registerFixtureHooks,
  accounts,
  webauthn,
  userId,
  deviceId,
  chromeUserAgent,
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
