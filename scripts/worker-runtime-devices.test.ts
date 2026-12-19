import { expect, test } from "bun:test";
import * as v from "valibot";
import { tokenHash } from "../packages/auth/src/index";
import {
  deriveRecoveryPublicKey,
  generateDeviceKeyPair,
  generateRecoveryKey,
  signDeviceProof,
  signRecoveryChallenge,
  wrapVaultAccessKeyForDevice,
} from "../packages/crypto/src/index";
import { D1AccountRepository } from "../packages/db/src/index";
import { deviceRecoveryTranscript, deviceSocketMessageSchema } from "../packages/shared/src/index";
import legacy from "../tests/fixtures/legacy-backup.json";
import { requireValue } from "../tests/fixtures/required";
import {
  connect,
  db,
  nextClose,
  registerFixtureHooks,
  request,
  ownerCredentialId,
} from "./worker-runtime.fixture";

registerFixtureHooks();

function nextDeviceMessage(socket: Awaited<ReturnType<typeof connect>>) {
  return new Promise<v.InferOutput<typeof deviceSocketMessageSchema>>((resolve) => {
    const listener = (event: { data: unknown }) => {
      socket.removeEventListener("message", listener);
      resolve(v.parse(deviceSocketMessageSchema, JSON.parse(String(event.data))));
    };
    socket.addEventListener("message", listener);
  });
}

test("workerd delivers real-time device pending/approval/rejection events across WebSocket with strict isolation", async () => {
  const userId = legacy.bundle.id;
  const approverId = crypto.randomUUID();
  const approverPair = await generateDeviceKeyPair(approverId);
  const approverToken = "device-ws-approver-token";
  await db.batch([
    db
      .prepare(
        "INSERT INTO devices (id, user_id, token_hash, name, status, created_at, last_seen_at, sign_public_key, encrypt_public_key, key_fingerprint, approved_at, approved_by_device_id) VALUES (?, ?, ?, 'Approver', 'approved', ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(
        approverId,
        userId,
        await tokenHash("approver-dev-cookie"),
        Date.now(),
        Date.now(),
        approverPair.signPublicKey,
        approverPair.encryptPublicKey,
        approverPair.fingerprint,
        Date.now(),
        approverId,
      ),
    db
      .prepare(
        "INSERT INTO sessions (id, user_id, device_id, expires_at, reauth_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .bind(
        await tokenHash(approverToken),
        userId,
        approverId,
        Date.now() + 600_000,
        Date.now(),
        Date.now(),
      ),
  ]);

  const approverWs = await connect(approverToken, "/devices/socket");
  const initialMsg = await nextDeviceMessage(approverWs);
  expect(initialMsg).toEqual({ type: "status", role: "approved", hasPending: false });

  // Create pending device + session and connect its pending WS
  const pendingId = crypto.randomUUID();
  const pendingPair = await generateDeviceKeyPair(pendingId);
  const pendingToken = "device-ws-pending-token";
  await db.batch([
    db
      .prepare(
        "INSERT INTO devices (id, user_id, token_hash, name, status, created_at, last_seen_at, sign_public_key, encrypt_public_key, key_fingerprint) VALUES (?, ?, ?, 'Pending Device', 'pending', ?, ?, ?, ?, ?)",
      )
      .bind(
        pendingId,
        userId,
        await tokenHash("pending-dev-cookie"),
        Date.now(),
        Date.now(),
        pendingPair.signPublicKey,
        pendingPair.encryptPublicKey,
        pendingPair.fingerprint,
      ),
    db
      .prepare(
        "INSERT INTO sessions (id, user_id, device_id, expires_at, reauth_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .bind(
        await tokenHash(pendingToken),
        userId,
        pendingId,
        Date.now() + 600_000,
        Date.now(),
        Date.now(),
      ),
  ]);

  // Pending device MUST NOT connect to /api/sync/socket
  const syncDenied = await request("/sync/socket", {
    headers: { Upgrade: "websocket", Cookie: `__Host-veylo_session=${pendingToken}` },
  });
  expect(syncDenied.status).toBe(403);

  const pendingWs = await connect(pendingToken, "/devices/socket");
  expect(await nextDeviceMessage(pendingWs)).toEqual({
    type: "status",
    role: "pending",
    status: "pending",
  });

  // Ping from approved socket reflects hasPending: true
  const pingStatus = nextDeviceMessage(approverWs);
  approverWs.send("ping");
  expect(await pingStatus).toEqual({ type: "status", role: "approved", hasPending: true });

  // Create another pending device that gets rejected
  const rejectId = crypto.randomUUID();
  const rejectToken = "device-ws-reject-token";
  await db.batch([
    db
      .prepare(
        "INSERT INTO devices (id, user_id, token_hash, name, status, created_at, last_seen_at) VALUES (?, ?, ?, 'Reject Me', 'pending', ?, ?)",
      )
      .bind(rejectId, userId, await tokenHash("reject-dev-cookie"), Date.now(), Date.now()),
    db
      .prepare(
        "INSERT INTO sessions (id, user_id, device_id, expires_at, reauth_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .bind(
        await tokenHash(rejectToken),
        userId,
        rejectId,
        Date.now() + 600_000,
        Date.now(),
        Date.now(),
      ),
  ]);
  const rejectWs = await connect(rejectToken, "/devices/socket");
  expect(await nextDeviceMessage(rejectWs)).toEqual({
    type: "status",
    role: "pending",
    status: "pending",
  });

  // Rejecting rejectId notifies approver (still hasPending: true because pendingId remains) and closes rejectWs
  const approverAfterReject = nextDeviceMessage(approverWs);
  const rejectOutcome = nextDeviceMessage(rejectWs);
  const rejectClosed = nextClose(rejectWs);
  const rejectRes = await request(`/devices/${rejectId}/reject`, {
    method: "POST",
    headers: { Cookie: `__Host-veylo_session=${approverToken}` },
    body: "{}",
  });
  expect(rejectRes.status).toBe(200);
  expect(await approverAfterReject).toEqual({ type: "devices", hasPending: true });
  expect(await rejectOutcome).toEqual({ type: "approval", status: "rejected" });
  expect(await rejectClosed).toMatchObject({ code: 1008 });

  // Approve pendingId with signed grant -> approver sees hasPending: false, pendingWs receives approved & closes 1000
  const approverAfterApprove = nextDeviceMessage(approverWs);
  const pendingOutcome = nextDeviceMessage(pendingWs);
  const pendingClosed = nextClose(pendingWs);
  const grant = await wrapVaultAccessKeyForDevice({
    vakBytes: new Uint8Array(32).fill(5),
    userId,
    approverDeviceId: approverId,
    approverSignKey: approverPair.signPrivateKey,
    approverSignPublicKey: approverPair.signPublicKey,
    targetDeviceId: pendingId,
    targetSignPublicKey: pendingPair.signPublicKey,
    targetEncryptPublicKey: pendingPair.encryptPublicKey,
    accessKeyVersion: 1,
  });
  const approveRes = await request(`/devices/${pendingId}/approve`, {
    method: "POST",
    headers: { Cookie: `__Host-veylo_session=${approverToken}` },
    body: JSON.stringify({
      targetKeyFingerprint: pendingPair.fingerprint,
      expectedAccessKeyVersion: 1,
      grant,
    }),
  });
  expect(approveRes.status).toBe(200);
  expect(await approverAfterApprove).toEqual({ type: "devices", hasPending: false });
  expect(await pendingOutcome).toEqual({ type: "approval", status: "approved" });
  expect(await pendingClosed).toMatchObject({ code: 1000 });

  // Confirm pending device can now claim grant via deviceProof
  const optsRes = await request("/devices/grant/options", {
    method: "POST",
    headers: { Cookie: `__Host-veylo_session=${pendingToken}` },
    body: "{}",
  });
  expect(optsRes.status).toBe(200);
  const opts = (await optsRes.json()) as { challenge: string };
  const chCookie = requireValue(optsRes.headers.get("Set-Cookie")).split(";")[0];
  const signature = await signDeviceProof(pendingPair.signPrivateKey, {
    purpose: "device-grant",
    challenge: opts.challenge,
    deviceId: pendingId,
    signPublicKey: pendingPair.signPublicKey,
    encryptPublicKey: pendingPair.encryptPublicKey,
  });
  const claimRes = await request("/devices/grant/claim", {
    method: "POST",
    headers: { Cookie: `__Host-veylo_session=${pendingToken}; ${chCookie}` },
    body: JSON.stringify({
      deviceProof: {
        deviceId: pendingId,
        signPublicKey: pendingPair.signPublicKey,
        encryptPublicKey: pendingPair.encryptPublicKey,
        signature,
      },
    }),
  });
  expect(claimRes.status).toBe(200);

  approverWs.close(1000);
}, 30000);

async function seedDeviceRow(input: {
  id: string;
  userId: string;
  status: "approved" | "pending";
  token: string;
  pair: Awaited<ReturnType<typeof generateDeviceKeyPair>>;
}) {
  const now = Date.now();
  await db.batch([
    db
      .prepare(
        "INSERT INTO devices (id, user_id, token_hash, name, status, created_at, last_seen_at, sign_public_key, encrypt_public_key, key_fingerprint, approved_at, approved_by_device_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(
        input.id,
        input.userId,
        await tokenHash(`cookie-${input.id}`),
        input.id.slice(0, 8),
        input.status,
        now,
        now,
        input.pair.signPublicKey,
        input.pair.encryptPublicKey,
        input.pair.fingerprint,
        input.status === "approved" ? now : null,
        input.status === "approved" ? input.id : null,
      ),
    db
      .prepare(
        "INSERT INTO sessions (id, user_id, device_id, expires_at, reauth_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .bind(await tokenHash(input.token), input.userId, input.id, now + 600_000, now, now),
  ]);
}

async function connectDeviceSocket(token: string) {
  const ws = await connect(token, "/devices/socket");
  const initial = await nextDeviceMessage(ws);
  return { ws, initial };
}

test("workerd delivers 2FA recovery approval to target pending tab, revokes peer devices, and isolates other users", async () => {
  const userA = crypto.randomUUID();
  const userB = crypto.randomUUID();
  const recoveryKey = generateRecoveryKey();
  const recoveryPub = await deriveRecoveryPublicKey(recoveryKey, userA);
  const now = Date.now();
  await db.batch([
    db
      .prepare(
        "INSERT INTO users (id, bundle, bundle_version, access_key_version, recovery_public_key, created_at) VALUES (?, '{}', 1, 1, ?, ?)",
      )
      .bind(userA, recoveryPub, now),
    db
      .prepare(
        "INSERT INTO users (id, bundle, bundle_version, access_key_version, created_at) VALUES (?, '{}', 1, 1, ?)",
      )
      .bind(userB, now),
  ]);

  const approverId = crypto.randomUUID();
  const targetId = crypto.randomUUID();
  const otherPendingId = crypto.randomUUID();
  const userBDevId = crypto.randomUUID();
  const [approverPair, targetPair, otherPair, userBPair] = await Promise.all([
    generateDeviceKeyPair(approverId),
    generateDeviceKeyPair(targetId),
    generateDeviceKeyPair(otherPendingId),
    generateDeviceKeyPair(userBDevId),
  ]);
  const approverToken = "recover-approver-tok";
  const targetToken = "recover-target-tok";
  const otherToken = "recover-other-tok";
  const userBToken = "recover-userb-tok";
  await Promise.all([
    seedDeviceRow({ id: approverId, userId: userA, status: "approved", token: approverToken, pair: approverPair }),
    seedDeviceRow({ id: targetId, userId: userA, status: "pending", token: targetToken, pair: targetPair }),
    seedDeviceRow({ id: otherPendingId, userId: userA, status: "pending", token: otherToken, pair: otherPair }),
    seedDeviceRow({ id: userBDevId, userId: userB, status: "approved", token: userBToken, pair: userBPair }),
  ]);

  const [{ ws: approverWs }, { ws: targetWs2 }, { ws: otherWs }, { ws: userBWs }] =
    await Promise.all([
      connectDeviceSocket(approverToken),
      connectDeviceSocket(targetToken),
      connectDeviceSocket(otherToken),
      connectDeviceSocket(userBToken),
    ]);

  const optsRes = await request("/devices/recover/options", {
    method: "POST",
    headers: { Cookie: `__Host-veylo_session=${targetToken}` },
    body: "{}",
  });
  expect(optsRes.status).toBe(200);
  const { challenge } = (await optsRes.json()) as { challenge: string };
  const chCookie = requireValue(optsRes.headers.get("Set-Cookie")).split(";")[0];
  const [deviceSig, recoverySig] = await Promise.all([
    signDeviceProof(targetPair.signPrivateKey, {
      purpose: "device-recover",
      challenge,
      deviceId: targetId,
      signPublicKey: targetPair.signPublicKey,
      encryptPublicKey: targetPair.encryptPublicKey,
    }),
    signRecoveryChallenge(
      recoveryKey,
      userA,
      deviceRecoveryTranscript({
        challenge,
        userId: userA,
        deviceId: targetId,
        signPublicKey: targetPair.signPublicKey,
        encryptPublicKey: targetPair.encryptPublicKey,
        revokeOtherDevices: true,
      }),
    ),
  ]);

  const approverClosed = nextClose(approverWs);
  const targetTab2Msg = nextDeviceMessage(targetWs2);
  const targetTab2Closed = nextClose(targetWs2);
  const otherMsg = nextDeviceMessage(otherWs);
  const otherClosed = nextClose(otherWs);

  const verifyRes = await request("/devices/recover/verify", {
    method: "POST",
    headers: { Cookie: `__Host-veylo_session=${targetToken}; ${chCookie}` },
    body: JSON.stringify({
      deviceProof: {
        deviceId: targetId,
        signPublicKey: targetPair.signPublicKey,
        encryptPublicKey: targetPair.encryptPublicKey,
        signature: deviceSig,
      },
      recoverySignature: recoverySig,
      revokeOtherDevices: true,
    }),
  });
  expect(verifyRes.status).toBe(200);
  expect(await targetTab2Msg).toEqual({ type: "approval", status: "approved" });
  expect(await targetTab2Closed).toMatchObject({ code: 1000 });
  expect(await otherMsg).toEqual({ type: "approval", status: "revoked" });
  expect(await otherClosed).toMatchObject({ code: 1008 });
  expect(await approverClosed).toMatchObject({ code: 1008 });

  const userBPing = nextDeviceMessage(userBWs);
  userBWs.send("ping");
  expect(await userBPing).toEqual({ type: "status", role: "approved", hasPending: false });
  userBWs.close(1000);
}, 30000);

test("workerd signals DEVICE_REVOKED on live revoke and HTTP probes while preserving SESSION_EXPIRED for all-session revoke", async () => {
  const userId = legacy.bundle.id;
  const devA = crypto.randomUUID();
  const devB = crypto.randomUUID();
  const [pairA, pairB] = await Promise.all([
    generateDeviceKeyPair(devA),
    generateDeviceKeyPair(devB),
  ]);
  const tokA = "rev-test-tok-a";
  const tokB = "rev-test-tok-b";
  await Promise.all([
    seedDeviceRow({ id: devA, userId, status: "approved", token: tokA, pair: pairA }),
    seedDeviceRow({ id: devB, userId, status: "approved", token: tokB, pair: pairB }),
  ]);

  const { ws: wsB } = await connectDeviceSocket(tokB);
  const wsBStatus = nextDeviceMessage(wsB);
  const wsBClosed = nextClose(wsB);

  const revokeRes = await request(`/devices/${devB}/revoke`, {
    method: "POST",
    headers: { Cookie: `__Host-veylo_session=${tokA}` },
    body: "{}",
  });
  expect(revokeRes.status).toBe(200);
  expect(await wsBStatus).toEqual({ type: "status", role: "approved", status: "revoked" });
  expect(await wsBClosed).toMatchObject({ code: 1008, reason: "DEVICE_REVOKED" });

  const meRevoked = await request("/me", {
    headers: { Cookie: `__Host-veylo_session=${tokB}; __Host-veylo_device=cookie-${devB}` },
  });
  expect(meRevoked.status).toBe(401);
  expect(await meRevoked.json()).toEqual({ error: "DEVICE_REVOKED" });

  // End all sessions while devA remains approved: returns SESSION_EXPIRED, not DEVICE_REVOKED.
  const tokA2 = "rev-test-tok-a2";
  await db
    .prepare(
      "INSERT INTO sessions (id, user_id, device_id, expires_at, reauth_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(await tokenHash(tokA2), userId, devA, Date.now() + 600_000, Date.now(), Date.now())
    .run();
  const { ws: wsA2 } = await connectDeviceSocket(tokA2);
  const wsA2Closed = nextClose(wsA2);

  const revokeAllRes = await request("/sessions/revoke", {
    method: "POST",
    headers: { Cookie: `__Host-veylo_session=${tokA}` },
    body: "{}",
  });
  expect(revokeAllRes.status).toBe(200);

  wsA2.send("ping");
  expect(await wsA2Closed).toMatchObject({ code: 1008, reason: "SESSION_EXPIRED" });

  const meExpired = await request("/me", {
    headers: { Cookie: `__Host-veylo_session=${tokA2}; __Host-veylo_device=cookie-${devA}` },
  });
  expect(meExpired.status).toBe(401);
  expect(await meExpired.json()).toEqual({ error: "SESSION_EXPIRED" });
}, 30000);

test("workerd rechecks rotation and inactivity on HTTP, page and device sockets without counting probes", async () => {
  const repo = new D1AccountRepository(db);
  const credential = requireValue(await repo.passkey(ownerCredentialId));
  const userId = credential.userId;
  const deviceId = crypto.randomUUID();
  const now = Date.now();
  const old = "old-rotation";
  const next = "next-rotation";
  const id = await tokenHash(old);
  const nextId = await tokenHash(next);
  await repo.addDevice({
    id: deviceId,
    userId,
    name: "rotation",
    tokenHash: crypto.randomUUID(),
    status: "approved",
    createdAt: now,
    lastSeenAt: now,
  });
  await repo.startSession({
    id,
    userId,
    deviceId,
    createdAt: now,
    reauthAt: now,
    expiresAt: now + 86400000,
    credentialId: credential.id,
  });
  const sockets = async (token: string) => {
    const page = await connect(token, "/sync/socket?notify=selective");
    const device = await connect(token, "/devices/socket");
    expect((await nextDeviceMessage(device)).type).toBe("status");
    return [page, device];
  };
  const assertDenied = async (token: string, connections: Awaited<ReturnType<typeof sockets>>) => {
    const headers = { Cookie: `__Host-veylo_session=${token}` };
    expect((await request("/me", { headers })).status).toBe(401);
    expect(
      (await request("/sync/socket", { headers: { ...headers, Upgrade: "websocket" } })).status,
    ).toBe(401);
    expect(
      (
        await request("/session/activity", {
          headers,
          method: "POST",
          body: JSON.stringify({ userId, deviceId }),
        })
      ).status,
    ).toBe(401);
    await Promise.all(
      connections.map(async (socket) => {
        const closed = nextClose(socket);
        socket.send("ping");
        expect(await closed).toEqual({ code: 1008, reason: "SESSION_EXPIRED" });
        socket.close();
      }),
    );
  };
  const initial = await sockets(old);
  expect(
    await new D1AccountRepository(db, id).rotateSession({
      userId,
      deviceId,
      nextId,
      credential,
      newCounter: credential.counter,
      enroll: true,
      keys: { signPublicKey: "sign", encryptPublicKey: "encrypt", keyFingerprint: "fp" },
    }),
  ).toBe(true);
  await assertDenied(old, initial);
  const fresh = await sockets(next);
  const headers = { Cookie: `__Host-veylo_session=${next}` };
  const past = now - 3_500_000;
  await db
    .prepare("UPDATE sessions SET last_activity_at = ? WHERE id = ?")
    .bind(past, nextId)
    .run();
  expect((await request("/me", { headers })).status).toBe(200);
  const status = nextDeviceMessage(fresh[1]);
  fresh[1].send("ping");
  expect((await status).type).toBe("status");
  expect((await repo.session(nextId))?.session.lastActivityAt).toBe(past);
  const activity = (target: string) =>
    request("/session/activity", {
      headers,
      method: "POST",
      body: JSON.stringify({ userId, deviceId: target }),
    });
  expect((await activity(crypto.randomUUID())).status).toBe(409);
  expect((await repo.session(nextId))?.session.lastActivityAt).toBe(past);
  expect((await activity(deviceId)).status).toBe(200);
  expect((await repo.session(nextId))?.session.lastActivityAt).toBeGreaterThanOrEqual(now);
  await db
    .prepare("UPDATE sessions SET last_activity_at = ? WHERE id = ?")
    .bind(now - 3_600_000, nextId)
    .run();
  await assertDenied(next, fresh);
  expect((await repo.deviceById(userId, deviceId))?.status).toBe("approved");
}, 30000);
