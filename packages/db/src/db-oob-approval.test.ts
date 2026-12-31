import { expect, it } from "vite-plus/test";
import { type OobApprovalRegistration, type DeviceKeyGrant } from "@veylo/shared";
import { d1 } from "../../../tests/fixtures/d1";
import { accounts, register, registerFixtureHooks, rotation } from "./db.fixture";
import { D1AccountRepository, database, schema, eq } from "./index";

registerFixtureHooks();

const pub = "A".repeat(64);
const fingerprint = "A".repeat(43);
const requestMac = "B".repeat(42) + "A";
const requestId = (prefix: string) => prefix.repeat(42) + "A";

async function fixture() {
  const user = await register();
  const userId = user.bundle.id;
  const deviceId = crypto.randomUUID();
  const id = crypto.randomUUID();
  const approver = new D1AccountRepository(d1, user.sessionHash, 300_000);
  await approver.enrollDeviceKey(userId, user.deviceId, {
    signPublicKey: pub,
    encryptPublicKey: pub,
    keyFingerprint: fingerprint,
  });
  await accounts.addDevice({
    id: deviceId,
    userId,
    tokenHash: crypto.randomUUID(),
    name: "target",
    status: "pending",
    createdAt: Date.now(),
    lastSeenAt: Date.now(),
    signPublicKey: pub,
    encryptPublicKey: pub,
    keyFingerprint: fingerprint,
  });
  await accounts.startPasskeySession(
    {
      verifiedKeys: { signPublicKey: pub, encryptPublicKey: pub },
      id,
      userId,
      deviceId,
      expiresAt: Date.now() + 600_000,
      reauthAt: Date.now(),
      createdAt: Date.now(),
    },
    user.credential.id,
    "pending",
  );
  const session = { id, userId, deviceId };
  const target = new D1AccountRepository(d1, id);
  return { user, session, target, approver };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

function registration(
  f: Fixture,
  id: string,
  previousRequestId: string | null,
): OobApprovalRegistration {
  const { userId, deviceId } = f.session;
  const issuedAt = Date.now();
  return {
    previousRequestId,
    request: {
      version: 2,
      method: "oob",
      requestId: id,
      userId,
      targetDeviceId: deviceId,
      targetSignPublicKey: pub,
      targetEncryptPublicKey: pub,
      targetFingerprint: fingerprint,
      issuedAt,
      expiresAt: issuedAt + 300_000,
    },
    requestMac,
    deviceProof: { deviceId, signPublicKey: pub, encryptPublicKey: pub, signature: "C".repeat(86) },
  };
}

function approval(f: Fixture, id: string, renewApproval = false) {
  const grant: DeviceKeyGrant = {
    id: crypto.randomUUID(),
    targetDeviceId: f.session.deviceId,
    approverDeviceId: f.user.deviceId,
    approverKind: "device",
    accessKeyVersion: 1,
    ephemeralPublicKey: pub,
    wrappedKey: { v: 1, iv: "A".repeat(16), data: "A".repeat(64) },
    signature: "C".repeat(86),
    createdAt: Date.now(),
  };
  return {
    approverDeviceId: f.user.deviceId,
    targetKeyFingerprint: fingerprint,
    expectedAccessKeyVersion: 1,
    renewApproval,
    grant,
    oob: {
      requestId: id,
      confirmationMac: requestMac,
      approverEncryptPublicKey: pub,
      bundleVersion: 1,
    },
  };
}

it("commits one QR/link request with a single grant and resumes receipt reads after a lost response", async () => {
  const f = await fixture();
  const { session, target, approver } = f;
  const { userId, deviceId } = session;
  const id = requestId("D");
  const body = approval(f, id);
  const input = registration(f, id, null);
  expect(await target.currentApprovalRequestId(session)).toBeNull();
  expect(await target.registerApprovalRequest(session, input)).toBe(true);
  expect(await target.currentApprovalRequestId(session)).toBe(id);
  expect(await approver.approvalRequest(userId, id)).toStrictEqual({
    request: input.request,
    requestMac: input.requestMac,
  });
  expect(await approver.approveDevice(userId, deviceId, { ...body, oob: undefined })).toBe(false);
  expect(
    await approver.approveDevice(userId, deviceId, {
      ...body,
      oob: { ...body.oob, bundleVersion: 2 },
    }),
  ).toBe(false);
  const results = await Promise.all([
    approver.approveDevice(userId, deviceId, body),
    approver.approveDevice(userId, deviceId, approval(f, id)),
  ]);
  expect(results.filter(Boolean)).toHaveLength(1);
  const grant = await target.getDeviceGrant(userId, deviceId);
  const receipt = await target.approvalReceipt(session, id);
  expect(receipt?.receipt?.grantId).toBe(grant?.grant.id);
  expect(await target.approvalReceipt(session, id)).toStrictEqual(receipt);
  const next = {
    ...rotation(f.user),
    deviceId,
    enroll: false,
    keys: { signPublicKey: pub, encryptPublicKey: pub, keyFingerprint: fingerprint },
  };
  expect(await target.rotateSession(next)).toBe(true);
  expect(await target.approvalReceipt(session, id)).toBeUndefined();
  const fresh = new D1AccountRepository(d1, next.nextId);
  expect(await fresh.approvalReceipt({ ...session, id: next.nextId }, id)).toStrictEqual(receipt);
  expect(await approver.approvalRequest(userId, id)).toBeUndefined();
  expect(await approver.approveDevice(userId, deviceId, approval(f, id, true))).toBe(false);
});

it("reissues an approved but unverified target and invalidates old receipts and cancelled requests", async () => {
  const f = await fixture();
  const { session, target, approver } = f;
  const { userId, deviceId } = session;
  const first = requestId("E");
  const second = requestId("F");
  expect(await target.registerApprovalRequest(session, registration(f, first, null))).toBe(true);
  const original = approval(f, first);
  expect(await approver.approveDevice(userId, deviceId, original)).toBe(true);
  expect(await target.registerApprovalRequest(session, registration(f, second, null))).toBe(false);
  const renewal = registration(f, second, first);
  expect(await target.registerApprovalRequest(session, renewal)).toBe(true);
  expect(await approver.approvalRequest(userId, second)).toStrictEqual({
    request: renewal.request,
    requestMac: renewal.requestMac,
  });
  expect(await target.approvalReceipt(session, first)).toBeUndefined();
  expect(await target.getDeviceGrant(userId, deviceId)).toMatchObject({
    grant: { id: original.grant.id },
  });
  expect(await approver.approveDevice(userId, deviceId, approval(f, first, true))).toBe(false);
  expect(await approver.approveDevice(userId, deviceId, approval(f, second, true))).toBe(true);
  expect(await target.approvalReceipt(session, second)).toBeDefined();
  expect(await target.cancelApprovalRequest(session, second)).toBe(true);
  expect(await target.currentApprovalRequestId(session)).toBeNull();
  expect(await target.approvalReceipt(session, second)).toBeUndefined();
  expect(await approver.approveDevice(userId, deviceId, approval(f, second, true))).toBe(false);
});

it("rejects stale target sessions, expired requests, and substituted keys", async () => {
  const f = await fixture();
  const { session, target, approver } = f;
  const { userId, deviceId } = session;
  const id = requestId("G");
  const wrongUser = registration(f, id, null);
  wrongUser.request.userId = crypto.randomUUID();
  expect(await target.registerApprovalRequest(session, wrongUser)).toBe(false);
  const wrongDevice = registration(f, id, null);
  wrongDevice.request.targetDeviceId = crypto.randomUUID();
  expect(await target.registerApprovalRequest(session, wrongDevice)).toBe(false);
  const wrong = registration(f, id, null);
  wrong.request.targetEncryptPublicKey = "Z".repeat(64);
  expect(await target.registerApprovalRequest(session, wrong)).toBe(false);
  const initial = registration(f, id, null);
  expect(await target.registerApprovalRequest(session, initial)).toBe(true);
  const duplicate = registration(f, id, id);
  duplicate.requestMac = "C".repeat(42) + "A";
  expect(await target.registerApprovalRequest(session, duplicate)).toBe(false);
  expect(await approver.approvalRequest(userId, id)).toStrictEqual({
    request: initial.request,
    requestMac: initial.requestMac,
  });
  await database(d1)
    .update(schema.deviceApprovalRequests)
    .set({ expiresAt: Date.now() - 1 })
    .where(eq(schema.deviceApprovalRequests.requestId, id));
  expect(await approver.approveDevice(userId, deviceId, approval(f, id))).toBe(false);
  const next = requestId("H");
  expect(await target.registerApprovalRequest(session, registration(f, next, id))).toBe(true);
  await database(d1).delete(schema.sessions).where(eq(schema.sessions.id, session.id));
  expect(await target.currentApprovalRequestId(session)).toBeNull();
  expect(await approver.approveDevice(userId, deviceId, approval(f, next))).toBe(false);
  expect(await approver.approvalRequest(userId, next)).toBeUndefined();
});
