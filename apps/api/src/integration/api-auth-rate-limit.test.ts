import { expect, it, vi } from "vite-plus/test";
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
import { deriveRecoveryAuthKeyPair, signRecoveryChallenge } from "@veylo/crypto";
import { deviceRecoveryTranscript, recoveryRegistrationTranscript } from "@veylo/shared";
import { randomToken } from "../../../../packages/auth/src/index";
import {
  AUTH_FAILURE_LIMITS,
  AUTH_FAILURE_WINDOW_MS,
  authFailureKey,
} from "../auth/auth-rate-limit";
import {
  registerFixtureHooks,
  accounts,
  webauthn,
  userId,
  deviceId,
  session,
  call,
  result,
  authentication,
  authHeaders,
  authResponse,
  makeDeviceProof,
} from "./api.fixture";

registerFixtureHooks();

function tamperSignature(signature: string) {
  return `${signature.startsWith("A") ? "B" : "A"}${signature.slice(1)}`;
}

it("clears reauth passkey and account limits on successful reauth and tracks failures per credential and account", async () => {
  authentication();
  const { deviceProof } = await makeDeviceProof("reauth", "challenge");
  const passkeyKey = await authFailureKey("reauth_passkey", userId, "credential-id");
  const accountKey = await authFailureKey("reauth_account", userId);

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
  expect(accounts.reserveAuthFailure).toHaveBeenNthCalledWith(1, {
    keyHash: passkeyKey,
    userId,
    scope: "reauth_passkey",
    limit: AUTH_FAILURE_LIMITS.reauth_passkey,
    windowMs: AUTH_FAILURE_WINDOW_MS,
  });
  expect(accounts.reserveAuthFailure).toHaveBeenNthCalledWith(2, {
    keyHash: accountKey,
    userId,
    scope: "reauth_account",
    limit: AUTH_FAILURE_LIMITS.reauth_account,
    windowMs: AUTH_FAILURE_WINDOW_MS,
  });
  expect(accounts.clearAuthFailures).toHaveBeenCalledWith([passkeyKey, accountKey]);

  accounts.clearAuthFailures.mockClear();
  accounts.reserveAuthFailure.mockClear();
  accounts.passkey.mockResolvedValueOnce(undefined);
  expect(
    await result(
      await call(
        "/auth/reauth/verify",
        { response: authResponse, deviceProof },
        "POST",
        authHeaders,
      ),
    ),
  ).toStrictEqual({ status: 400, body: { error: "PASSKEY_INVALID" } });
  expect(accounts.reserveAuthFailure).toHaveBeenCalledExactlyOnceWith({
    keyHash: accountKey,
    userId,
    scope: "reauth_account",
    limit: AUTH_FAILURE_LIMITS.reauth_account,
    windowMs: AUTH_FAILURE_WINDOW_MS,
  });
  expect(accounts.clearAuthFailures).not.toHaveBeenCalled();

  accounts.reserveAuthFailure.mockClear();
  accounts.passkey.mockResolvedValueOnce({
    id: "foreign-cred",
    userId: crypto.randomUUID(),
    publicKey: "-_8",
    counter: 1,
    transports: ["internal"],
  });
  expect(
    await result(
      await call(
        "/auth/reauth/verify",
        { response: { ...authResponse, id: "foreign-cred" }, deviceProof },
        "POST",
        authHeaders,
      ),
    ),
  ).toStrictEqual({ status: 400, body: { error: "PASSKEY_INVALID" } });
  expect(accounts.reserveAuthFailure).toHaveBeenCalledExactlyOnceWith({
    keyHash: accountKey,
    userId,
    scope: "reauth_account",
    limit: AUTH_FAILURE_LIMITS.reauth_account,
    windowMs: AUTH_FAILURE_WINDOW_MS,
  });
});

it("blocks throttled reauth passkeys and accounts without running WebAuthn verification and leaves login unthrottled in D1", async () => {
  authentication();
  const { deviceProof } = await makeDeviceProof("reauth", "challenge");

  accounts.hasBlockedAuthFailure.mockResolvedValueOnce(true);
  expect(await result(await call("/auth/reauth/options", {}))).toStrictEqual({
    status: 429,
    body: { error: "RATE_LIMITED" },
  });
  expect(webauthn.generateAuthenticationOptions).not.toHaveBeenCalled();

  accounts.hasBlockedAuthFailure.mockResolvedValueOnce(true);
  expect(
    await result(
      await call(
        "/auth/reauth/verify",
        { response: authResponse, deviceProof },
        "POST",
        authHeaders,
      ),
    ),
  ).toStrictEqual({ status: 429, body: { error: "RATE_LIMITED" } });
  expect(accounts.consumeChallenge).not.toHaveBeenCalled();

  accounts.hasBlockedAuthFailure.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  expect(
    await result(
      await call(
        "/auth/reauth/verify",
        { response: authResponse, deviceProof },
        "POST",
        authHeaders,
      ),
    ),
  ).toStrictEqual({ status: 429, body: { error: "RATE_LIMITED" } });
  expect(webauthn.verifyAuthenticationResponse).not.toHaveBeenCalled();

  const loginProof = await makeDeviceProof("login", "challenge");
  accounts.hasBlockedAuthFailure.mockClear();
  accounts.reserveAuthFailure.mockClear();
  accounts.clearAuthFailures.mockClear();
  accounts.passkey.mockResolvedValueOnce(undefined);
  expect(
    await result(
      await call(
        "/auth/login/verify",
        { response: authResponse, deviceProof: loginProof.deviceProof },
        "POST",
        authHeaders,
      ),
    ),
  ).toStrictEqual({ status: 400, body: { error: "PASSKEY_INVALID" } });
  expect(accounts.hasBlockedAuthFailure).not.toHaveBeenCalled();
  expect(accounts.reserveAuthFailure).not.toHaveBeenCalled();
  expect(accounts.clearAuthFailures).not.toHaveBeenCalled();
});

it("throttles device recovery and recovery-key registration and clears limits on valid signatures", async () => {
  const recoveryKey = randomToken();
  const recoveryAuth = await deriveRecoveryAuthKeyPair(recoveryKey, userId);

  accounts.session.mockResolvedValue({
    session: { ...session, reauthAt: Date.now() },
    device: { id: deviceId, status: "pending" },
  });
  accounts.deviceById.mockResolvedValue({
    id: deviceId,
    userId,
    status: "pending",
    signPublicKey: null,
    encryptPublicKey: null,
    keyFingerprint: null,
  });
  accounts.account.mockResolvedValue({
    id: userId,
    recoveryPublicKey: recoveryAuth.publicKey,
    accessKeyVersion: 1,
    minDeviceSuite: 1,
  });
  accounts.hasBlockedAuthFailure.mockResolvedValueOnce(true);
  expect(await result(await call("/devices/recover/options", {}))).toStrictEqual({
    status: 429,
    body: { error: "RATE_LIMITED" },
  });
  expect(accounts.addPendingChallenge).not.toHaveBeenCalled();

  accounts.hasBlockedAuthFailure.mockResolvedValueOnce(true);
  expect(
    await result(await call("/devices/recover/verify", {}, "POST", authHeaders)),
  ).toStrictEqual({
    status: 429,
    body: { error: "RATE_LIMITED" },
  });
  expect(accounts.consumeChallenge).not.toHaveBeenCalled();

  const regPair = await makeDeviceProof("register-recovery", "reg-ch");
  accounts.session.mockResolvedValue({
    session: { ...session, reauthAt: Date.now() },
    device: { id: deviceId, status: "approved" },
  });
  accounts.deviceById.mockResolvedValue({
    id: deviceId,
    userId,
    status: "approved",
    signPublicKey: regPair.pair.signPublicKey,
    encryptPublicKey: regPair.pair.encryptPublicKey,
    keyFingerprint: "fp",
  });
  accounts.account.mockResolvedValue({
    id: userId,
    recoveryPublicKey: null,
    accessKeyVersion: 1,
  });
  accounts.hasBlockedAuthFailure.mockResolvedValueOnce(true);
  expect(await result(await call("/account/recovery-key/options", {}))).toStrictEqual({
    status: 429,
    body: { error: "RATE_LIMITED" },
  });
  expect(accounts.addChallenge).not.toHaveBeenCalled();

  accounts.consumeChallenge.mockResolvedValueOnce({
    userId,
    sessionId: session.id,
    deviceId,
    challenge: "reg-ch",
  });
  accounts.setRecoveryPublicKey.mockResolvedValueOnce(true);
  const recoverySignature = await signRecoveryChallenge(
    recoveryKey,
    userId,
    recoveryRegistrationTranscript({
      challenge: "reg-ch",
      userId,
      deviceId,
      recoveryPublicKey: recoveryAuth.publicKey,
    }),
  );
  expect(
    await result(
      await call(
        "/account/recovery-key/verify",
        {
          deviceProof: regPair.deviceProof,
          recoveryPublicKey: recoveryAuth.publicKey,
          recoverySignature,
        },
        "POST",
        authHeaders,
      ),
    ),
  ).toStrictEqual({ status: 200, body: { ok: true } });
  const registerKey = await authFailureKey("recovery_key_register", userId);
  expect(accounts.reserveAuthFailure).toHaveBeenCalledWith({
    keyHash: registerKey,
    userId,
    scope: "recovery_key_register",
    limit: AUTH_FAILURE_LIMITS.recovery_key_register,
    windowMs: AUTH_FAILURE_WINDOW_MS,
  });
  expect(accounts.clearAuthFailures).toHaveBeenCalledWith([registerKey]);

  // Invalid recovery signature does not clear the counter.
  accounts.clearAuthFailures.mockClear();
  accounts.consumeChallenge.mockResolvedValueOnce({
    userId,
    sessionId: session.id,
    deviceId,
    challenge: "reg-ch",
  });
  expect(
    await result(
      await call(
        "/account/recovery-key/verify",
        {
          deviceProof: regPair.deviceProof,
          recoveryPublicKey: recoveryAuth.publicKey,
          recoverySignature: tamperSignature(recoverySignature),
        },
        "POST",
        authHeaders,
      ),
    ),
  ).toStrictEqual({ status: 400, body: { error: "RECOVERY_KEY_INVALID" } });
  expect(accounts.clearAuthFailures).not.toHaveBeenCalled();

  // Recovery verify clears on success as well.
  const recPair = await makeDeviceProof("device-recover", "rec-ch");
  accounts.session.mockResolvedValue({
    session: { ...session, reauthAt: Date.now() },
    device: { id: deviceId, status: "pending" },
  });
  accounts.deviceById.mockResolvedValue({
    id: deviceId,
    userId,
    status: "pending",
    signPublicKey: null,
    encryptPublicKey: null,
    keyFingerprint: null,
  });
  accounts.account.mockResolvedValue({
    id: userId,
    recoveryPublicKey: recoveryAuth.publicKey,
    accessKeyVersion: 1,
    minDeviceSuite: 1,
  });
  accounts.consumeChallenge.mockResolvedValueOnce({
    userId,
    sessionId: session.id,
    deviceId,
    challenge: "rec-ch",
  });
  accounts.recoverPendingDevice.mockResolvedValueOnce(true);
  const deviceRecSig = await signRecoveryChallenge(
    recoveryKey,
    userId,
    deviceRecoveryTranscript({
      challenge: "rec-ch",
      userId,
      deviceId,
      signPublicKey: recPair.pair.signPublicKey,
      encryptPublicKey: recPair.pair.encryptPublicKey,
      revokeOtherDevices: false,
    }),
  );
  expect(
    await result(
      await call(
        "/devices/recover/verify",
        {
          deviceProof: recPair.deviceProof,
          recoverySignature: deviceRecSig,
          revokeOtherDevices: false,
        },
        "POST",
        authHeaders,
      ),
    ),
  ).toStrictEqual({ status: 200, body: { approved: true, revokedOtherDevices: false } });
  expect(accounts.clearAuthFailures).toHaveBeenCalledWith([
    await authFailureKey("device_recover", userId),
  ]);
});

it("fails closed with 503 RATE_LIMITER_UNAVAILABLE and logs only allowlisted metadata without secrets", async () => {
  authentication();
  const { deviceProof } = await makeDeviceProof("reauth", "challenge");
  const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});

  accounts.hasBlockedAuthFailure.mockRejectedValueOnce(new Error(`D1_DOWN user=${userId}`));
  expect(
    await result(
      await call(
        "/auth/reauth/verify",
        { response: authResponse, deviceProof },
        "POST",
        authHeaders,
      ),
    ),
  ).toStrictEqual({ status: 503, body: { error: "RATE_LIMITER_UNAVAILABLE" } });
  expect(webauthn.verifyAuthenticationResponse).not.toHaveBeenCalled();

  accounts.reserveAuthFailure.mockRejectedValueOnce(
    new Error("D1_WRITE_FAILED cred=credential-id"),
  );
  expect(
    await result(
      await call(
        "/auth/reauth/verify",
        { response: authResponse, deviceProof },
        "POST",
        authHeaders,
      ),
    ),
  ).toStrictEqual({ status: 503, body: { error: "RATE_LIMITER_UNAVAILABLE" } });
  expect(webauthn.verifyAuthenticationResponse).not.toHaveBeenCalled();
  expect(accounts.rotateSession).not.toHaveBeenCalled();

  accounts.reserveAuthFailure.mockResolvedValueOnce(false);
  expect(
    await result(
      await call(
        "/auth/reauth/verify",
        { response: authResponse, deviceProof },
        "POST",
        authHeaders,
      ),
    ),
  ).toStrictEqual({ status: 429, body: { error: "RATE_LIMITED" } });
  expect(webauthn.verifyAuthenticationResponse).not.toHaveBeenCalled();

  accounts.clearAuthFailures.mockRejectedValueOnce(new Error("D1_CLEAR_FAILED"));
  expect(
    await result(
      await call(
        "/auth/reauth/verify",
        { response: authResponse, deviceProof },
        "POST",
        authHeaders,
      ),
    ),
  ).toStrictEqual({ status: 503, body: { error: "RATE_LIMITER_UNAVAILABLE" } });
  expect(accounts.rotateSession).not.toHaveBeenCalled();

  accounts.hasBlockedAuthFailure.mockResolvedValueOnce(true);
  expect(
    await result(
      await call(
        "/auth/reauth/verify",
        { response: authResponse, deviceProof },
        "POST",
        authHeaders,
      ),
    ),
  ).toStrictEqual({ status: 429, body: { error: "RATE_LIMITED" } });

  const entries = infoSpy.mock.calls.map(([line]) => String(line));
  expect(entries).toHaveLength(5);
  for (const raw of entries) {
    const parsed: unknown = JSON.parse(raw);
    expect(parsed).toMatchObject({
      operation: "auth_verify",
      level: "warn",
      error_code: expect.stringMatching(/^(?:RATE_LIMITER_UNAVAILABLE|RATE_LIMITED)$/) as unknown,
    });
    expect(raw).not.toContain(userId);
    expect(raw).not.toContain("credential-id");
    expect(raw).not.toContain(deviceId);
    expect(raw).not.toContain("D1_DOWN");
    expect(raw).not.toContain("D1_WRITE_FAILED");
  }
});
