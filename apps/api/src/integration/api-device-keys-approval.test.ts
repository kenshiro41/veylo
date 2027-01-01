import * as v from "valibot";
import { vi, expect, it } from "vite-plus/test";
import {
  approvalRegistrationChallenge,
  approvalCancellationChallenge,
  approvalLifetimeMs,
  oobApprovalOptionsSchema,
} from "@veylo/shared";
import { randomToken } from "../../../../packages/auth/src/index";
import { vak, mockDevicesById } from "./api-device-keys.fixture";
import { push } from "./api-mocks";
import {
  env,
  registerFixtureHooks,
  accounts,
  pages,
  notifyRoom,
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
  wrapVaultAccessKeyForDevice,
} from "./api.fixture";

vi.mock("@veylo/db", async () => (await import("./api-mocks")).repositories);
vi.mock("@simplewebauthn/server", async () => (await import("./api-mocks")).webauthn);

registerFixtureHooks();

const keyMismatch = { status: 403, body: { error: "DEVICE_KEY_MISMATCH" } };

const approvalConflict = { status: 409, body: { error: "DEVICE_APPROVAL_CONFLICT" } };

it.for([
  { status: "approved", insert: accounts.addChallenge, unused: accounts.addPendingChallenge },
  { status: "pending", insert: accounts.addPendingChallenge, unused: accounts.addChallenge },
])(
  "issues a session-bound OOB challenge for a $status device",
  async ({ status, insert, unused }) => {
    const previousRequestId = randomToken();
    accounts.session.mockResolvedValueOnce({ session, device: { id: deviceId, status } });
    accounts.currentApprovalRequestId.mockResolvedValueOnce(previousRequestId);
    accounts.addPendingChallenge.mockResolvedValueOnce(true);
    const response = await result(await call("/devices/approval/options", {}));
    expect(response.status).toBe(200);
    const options = v.parse(oobApprovalOptionsSchema, response.body);
    expect(options).toMatchObject({ deviceId, previousRequestId });
    expect(cookies()).toMatch(/veylo_challenge=[^;]+;/);
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({
        purpose: "device-approval-request",
        userId,
        sessionId: session.id,
        deviceId,
        challenge: options.challenge,
      }),
    );
    expect(unused).not.toHaveBeenCalled();
  },
);

it("binds OOB registration and cancellation to the session, device keys and signed request", async () => {
  const pair = await generateDeviceKeyPair(deviceId);
  const other = await generateDeviceKeyPair(deviceId);
  const requestId = randomToken();
  const issuedAt = Date.now();
  const request = {
    version: 2 as const,
    method: "oob" as const,
    requestId,
    userId,
    targetDeviceId: deviceId,
    targetSignPublicKey: pair.signPublicKey,
    targetEncryptPublicKey: pair.encryptPublicKey,
    targetFingerprint: pair.fingerprint,
    issuedAt,
    expiresAt: issuedAt + approvalLifetimeMs,
  };
  const challenge = { userId, sessionId: session.id, deviceId, challenge: randomToken() };
  accounts.consumeChallenge.mockResolvedValue(challenge);
  accounts.session.mockResolvedValue({
    session,
    device: {
      id: deviceId,
      status: "pending",
      signPublicKey: pair.signPublicKey,
      encryptPublicKey: pair.encryptPublicKey,
      keyFingerprint: pair.fingerprint,
    },
  });
  const sign = async (message: string) =>
    (await makeDeviceProof("device-approval-request", message, deviceId, pair)).deviceProof;
  const register = async (target = request) => {
    const registration = { previousRequestId: null, request: target, requestMac: randomToken() };
    const deviceProof = await sign(
      approvalRegistrationChallenge(challenge.challenge, registration),
    );
    return result(
      await call(
        "/devices/approval/register",
        { ...registration, deviceProof },
        "POST",
        authHeaders,
      ),
    );
  };
  const cancel = async (signedId = requestId) => {
    const deviceProof = await sign(approvalCancellationChallenge(challenge.challenge, signedId));
    return result(
      await call("/devices/approval/cancel", { requestId, deviceProof }, "POST", authHeaders),
    );
  };
  for (const field of ["userId", "sessionId", "deviceId"]) {
    accounts.consumeChallenge.mockResolvedValueOnce({ ...challenge, [field]: crypto.randomUUID() });
    expect(await register()).toStrictEqual(keyMismatch);
  }
  accounts.session.mockResolvedValueOnce({ session, device: { id: deviceId, status: "pending" } });
  expect(await register()).toStrictEqual(keyMismatch);
  for (const mismatch of [
    { targetFingerprint: other.fingerprint },
    { targetSignPublicKey: other.signPublicKey },
    { targetEncryptPublicKey: other.encryptPublicKey },
  ]) {
    expect(await register({ ...request, ...mismatch })).toStrictEqual(keyMismatch);
  }
  accounts.consumeChallenge.mockResolvedValueOnce({ ...challenge, sessionId: crypto.randomUUID() });
  expect(await cancel()).toStrictEqual(keyMismatch);
  expect(await cancel(randomToken())).toStrictEqual(keyMismatch);
  expect(accounts.registerApprovalRequest).not.toHaveBeenCalled();
  expect(accounts.cancelApprovalRequest).not.toHaveBeenCalled();
  accounts.registerApprovalRequest.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  accounts.cancelApprovalRequest.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  const ok = { status: 200, body: { ok: true } };
  Object.assign(env, {
    VAPID_PUBLIC_KEY: "public",
    VAPID_PRIVATE_KEY: "private",
    VAPID_SUBJECT: "mailto:test@example.com",
  });
  push.recipients.mockResolvedValue([]);
  expect(await register()).toStrictEqual(ok);
  expect(await register()).toStrictEqual(approvalConflict);
  expect(push.recipients).toHaveBeenCalledExactlyOnceWith(userId, undefined);
  expect(await cancel()).toStrictEqual(ok);
  expect(await cancel()).toStrictEqual(approvalConflict);
});

it("scopes OOB reads to the signed-in user and receipts to the requesting session", async () => {
  const requestId = randomToken();
  const path = `/devices/approval/${requestId}`;
  const record = { requestMac: randomToken() };
  const receipt = { confirmationMac: randomToken() };
  for (const suffix of ["", "/receipt"]) {
    expect((await call(`/devices/approval/not-bytes${suffix}`)).status).toBe(400);
  }
  expect(accounts.approvalRequest).not.toHaveBeenCalled();
  expect(accounts.approvalReceipt).not.toHaveBeenCalled();
  accounts.approvalRequest.mockResolvedValueOnce(null).mockResolvedValueOnce(record);
  accounts.approvalReceipt
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ receipt: null })
    .mockResolvedValueOnce({ receipt });
  expect((await call(path)).status).toBe(404);
  expect((await call(path + "/receipt")).status).toBe(404);
  expect((await call(path + "/receipt")).status).toBe(404);
  expect(await result(await call(path))).toStrictEqual({ status: 200, body: record });
  expect(await result(await call(path + "/receipt"))).toStrictEqual({ status: 200, body: receipt });
  const other = {
    ...session,
    userId: crypto.randomUUID(),
    id: randomToken(),
    deviceId: crypto.randomUUID(),
  };
  accounts.session.mockResolvedValue({
    session: other,
    device: { id: other.deviceId, status: "approved" },
  });
  expect((await call(path)).status).toBe(404);
  expect(accounts.approvalRequest).toHaveBeenLastCalledWith(other.userId, requestId);
  expect((await call(path + "/receipt")).status).toBe(404);
  expect(accounts.approvalReceipt).toHaveBeenLastCalledWith(other, requestId);
});

it("renews only enrolled approved peers and notifies only after an OOB commit", async () => {
  const pair = await generateDeviceKeyPair(deviceId);
  const targetId = crypto.randomUUID();
  const target = await generateDeviceKeyPair(targetId);
  accounts.deviceById.mockImplementation(
    mockDevicesById([
      {
        id: targetId,
        userId,
        status: "approved",
        signPublicKey: target.signPublicKey,
        encryptPublicKey: target.encryptPublicKey,
        keyFingerprint: target.fingerprint,
      },
      {
        id: deviceId,
        userId,
        status: "approved",
        signPublicKey: pair.signPublicKey,
        encryptPublicKey: pair.encryptPublicKey,
        keyFingerprint: pair.fingerprint,
      },
    ]),
  );
  const grant = await wrapVaultAccessKeyForDevice({
    vakBytes: vak,
    userId,
    approverDeviceId: deviceId,
    approverSignKey: pair.signPrivateKey,
    approverSignPublicKey: pair.signPublicKey,
    targetDeviceId: targetId,
    targetSignPublicKey: target.signPublicKey,
    targetEncryptPublicKey: target.encryptPublicKey,
    accessKeyVersion: 1,
  });
  const oob = {
    requestId: randomToken(),
    confirmationMac: randomToken(),
    approverEncryptPublicKey: pair.encryptPublicKey,
    bundleVersion: 1,
  };
  const body = {
    targetKeyFingerprint: target.fingerprint,
    expectedAccessKeyVersion: 1,
    renewApproval: true,
    grant,
    oob,
  };
  const renew = async (input = body, id = targetId) =>
    result(await call(`/devices/${id}/approve`, input));
  expect(await renew(body, deviceId)).toStrictEqual(approvalConflict);
  accounts.deviceById.mockResolvedValueOnce({ id: targetId, status: "pending" });
  expect(await renew()).toStrictEqual(approvalConflict);
  expect(await renew({ ...body, targetKeyFingerprint: pair.fingerprint })).toStrictEqual(
    keyMismatch,
  );
  expect(await renew({ ...body, expectedAccessKeyVersion: 2 })).toStrictEqual(approvalConflict);
  for (const field of ["signPublicKey", "encryptPublicKey", "keyFingerprint"]) {
    accounts.deviceById.mockResolvedValueOnce({
      id: targetId,
      status: "approved",
      signPublicKey: target.signPublicKey,
      encryptPublicKey: target.encryptPublicKey,
      keyFingerprint: target.fingerprint,
      [field]: null,
    });
    expect(await renew()).toStrictEqual(keyMismatch);
  }
  expect(accounts.approveDevice).not.toHaveBeenCalled();
  accounts.approveDevice.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  expect(await renew()).toStrictEqual(approvalConflict);
  expect(notifyRoom).not.toHaveBeenCalled();
  expect(await renew()).toStrictEqual({ status: 200, body: { ok: true } });
  expect(accounts.approveDevice).toHaveBeenLastCalledWith(
    userId,
    targetId,
    expect.objectContaining({ renewApproval: true, oob, grant, expectedAccessKeyVersion: 1 }),
  );
  expect(notifyRoom).toHaveBeenCalledTimes(1);
});

it("routes /api/devices/socket upgrades for both approved and pending sessions and notifies device room on state changes", async () => {
  // Reject non-websocket and cross-origin on /api/devices/socket
  expect((await call("/devices/socket")).status).toBe(426);
  expect(
    (
      await call("/devices/socket", undefined, "GET", {
        Origin: "https://evil.example",
        Upgrade: "websocket",
      })
    ).status,
  ).toBe(403);

  // Pending session is allowed on /api/devices/socket with role=pending
  accounts.session.mockResolvedValueOnce({
    session: { ...session, reauthAt: Date.now() },
    device: { id: deviceId, status: "pending" },
  });
  notifyRoom.mockResolvedValueOnce(new Response(null, { status: 204 }));
  const pendingUpgrade = await call("/devices/socket", undefined, "GET", { Upgrade: "websocket" });
  expect(pendingUpgrade.status).toBe(204);
  expect(pages.idFromName).toHaveBeenCalledWith(`devices:${userId}`);
  const doReq = notifyRoom.mock.calls[0][0];
  expect(doReq.headers.get("X-Veylo-Device-Role")).toBe("pending");
  expect(doReq.headers.get("X-Veylo-Device")).toBe(deviceId);

  notifyRoom.mockResolvedValueOnce(new Response(null, { status: 204 }));
  const approvedUpgrade = await call("/devices/socket", undefined, "GET", { Upgrade: "websocket" });
  expect(approvedUpgrade.status).toBe(204);
  const approvedRequest = notifyRoom.mock.calls[1][0];
  expect(approvedRequest.headers.get("X-Veylo-Device-Role")).toBe("approved");
  expect(approvedRequest.headers.get("X-Veylo-Device")).toBe(deviceId);

  // Pending login triggers notification to devices:${userId}
  notifyRoom.mockClear();
  authentication();
  const pendingId = crypto.randomUUID();
  accounts.consumeChallenge.mockResolvedValueOnce({
    userId,
    sessionId: null,
    deviceId: pendingId,
    challenge: "challenge",
  });
  const pendingProof = await makeDeviceProof("login", "challenge", pendingId);
  accounts.account.mockResolvedValueOnce({
    id: userId,
    bundle,
    bundleVersion: 1,
    recoveryPublicKey: "R".repeat(43),
    accessKeyVersion: 1,
  });
  accounts.addDevice.mockResolvedValueOnce({
    id: pendingId,
    userId,
    name: "New Browser",
    status: "pending",
  });
  const loginRes = await call(
    "/auth/login/verify",
    { response: authResponse, deviceProof: pendingProof.deviceProof },
    "POST",
    { Cookie: "veylo_challenge=x" },
  );
  expect(loginRes.status).toBe(200);
  expect(await loginRes.clone().json()).toMatchObject({
    approved: false,
    hasRecoveryKey: true,
  });
  expect(pages.idFromName).toHaveBeenCalledWith(`devices:${userId}`);
  expect(await notifyRoom.mock.calls[0][0].json()).toStrictEqual({
    userId,
    event: "pending",
    targetDeviceId: pendingId,
  });

  // Pending login tolerates missing account record for hasRecoveryKey
  authentication();
  const missingAcctPendingId = crypto.randomUUID();
  accounts.consumeChallenge.mockResolvedValueOnce({
    userId,
    sessionId: null,
    deviceId: missingAcctPendingId,
    challenge: "challenge",
  });
  const missingAcctProof = await makeDeviceProof("login", "challenge", missingAcctPendingId);
  accounts.account.mockResolvedValueOnce(undefined);
  accounts.addDevice.mockResolvedValueOnce({
    id: missingAcctPendingId,
    userId,
    name: "New Browser",
    status: "pending",
  });
  const missingAcctLogin = await call(
    "/auth/login/verify",
    { response: authResponse, deviceProof: missingAcctProof.deviceProof },
    "POST",
    { Cookie: "veylo_challenge=x" },
  );
  expect(missingAcctLogin.status).toBe(200);
  expect(await missingAcctLogin.json()).toStrictEqual({
    userId,
    deviceId: missingAcctPendingId,
    deviceName: "New Browser",
    approved: false,
    rpId: "localhost",
    encryptedDisplayName: null,
  });

  // Reject and revoke notify device room
  notifyRoom.mockClear();
  accounts.rejectDevice.mockResolvedValueOnce(true);
  expect((await call(`/devices/${pendingId}/reject`, {})).status).toBe(200);
  expect(await notifyRoom.mock.calls[0][0].json()).toStrictEqual({
    userId,
    event: "rejected",
    targetDeviceId: pendingId,
  });

  notifyRoom.mockClear();
  accounts.changeDevice.mockResolvedValueOnce(true);
  expect((await call(`/devices/${pendingId}/revoke`, {})).status).toBe(200);
  expect(await notifyRoom.mock.calls[0][0].json()).toStrictEqual({
    userId,
    event: "revoked",
    targetDeviceId: pendingId,
  });
});
