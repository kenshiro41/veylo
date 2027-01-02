import * as v from "valibot";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { backupSchema, WORKSPACE_GRANT_SUITE } from "@veylo/shared";
import { type KeyHistorySegment } from "@veylo/shared/key-history";
import legacyJson from "../../../tests/fixtures/legacy-backup.json";
import { api, ApiError } from "./index";

const legacy = v.parse(backupSchema, legacyJson);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("requests shared history as a member or with an unconsumed invitation", async () => {
  const vaultId = crypto.randomUUID();
  const segment: KeyHistorySegment = {
    v: 1,
    kind: "workspace",
    vaultId,
    head: { keyVersion: 2, digest: "A".repeat(43) },
    previous: null,
    keyVersions: [1],
    envelope: { v: 1, iv: "A".repeat(16), data: "A".repeat(64) },
  };
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json([segment]))
    .mockResolvedValueOnce(Response.json([segment]))
    .mockResolvedValueOnce(Response.json([{ ...segment, keyVersions: [2] }]));
  vi.stubGlobal("fetch", fetch);
  const signal = new AbortController().signal;
  const invitation = {
    id: crypto.randomUUID(),
    token: "A".repeat(43),
    keyVersion: 3,
    atOrBelow: 2,
  };
  expect(await api.v1.workspaces.history(vaultId, 2, signal)).toStrictEqual([segment]);
  expect(await api.v1.workspaces.invitations.history(invitation)).toStrictEqual([segment]);
  expect(fetch).toHaveBeenNthCalledWith(
    1,
    `/api/workspaces/${vaultId}/history/2`,
    expect.objectContaining({ signal }),
  );
  expect(fetch).toHaveBeenNthCalledWith(
    2,
    "/api/workspaces/invitations/history",
    expect.objectContaining({
      method: "POST",
      body: JSON.stringify(invitation),
    }),
  );
  await expect(api.v1.workspaces.history(vaultId, 2)).rejects.toThrow(
    expect.objectContaining({ name: "ValiError" }),
  );
});

it("stages bounded key history and reads back a validated page", async () => {
  const vaultId = legacy.bundle.vaults[0].id;
  const segment: KeyHistorySegment = {
    v: 1,
    kind: "personal",
    vaultId,
    head: { keyVersion: 2, digest: "A".repeat(43) },
    previous: null,
    keyVersions: [1],
    envelope: { v: 1, iv: "A".repeat(16), data: "A".repeat(64) },
  };
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(Response.json([segment]))
    .mockResolvedValueOnce(Response.json([{ ...segment, previous: {} }]));
  vi.stubGlobal("fetch", fetch);
  await api.v1.auth.register.history(legacy.bundle.id, [segment]);
  expect(fetch.mock.calls[0][0]).toBe("/api/auth/register/history");
  expect(fetch.mock.calls[0][1]?.method).toBe("POST");
  expect(fetch.mock.calls[0][1]?.body).toBe(
    JSON.stringify({ bundleId: legacy.bundle.id, segments: [segment] }),
  );
  const controller = new AbortController();
  expect(await api.v1.keys.history(vaultId, 2, controller.signal)).toStrictEqual([segment]);
  expect(fetch.mock.calls[1][0]).toBe(`/api/keys/history/${vaultId}/2`);
  controller.abort();
  expect(fetch.mock.calls[1][1]?.signal?.aborted).toBe(true);
  await expect(api.v1.keys.history(vaultId, 2)).rejects.toThrow(
    expect.objectContaining({ name: "ValiError" }),
  );
});

function createEndpointFixtures() {
  const userId = legacy.bundle.id;
  const deviceId = crypto.randomUUID();
  const workspaceId = crypto.randomUUID();
  const memberId = crypto.randomUUID();
  const invitationId = crypto.randomUUID();
  const fileId = crypto.randomUUID();
  const pub = "A".repeat(88);
  const fp = "B".repeat(43);
  const sig = "C".repeat(86);
  const approvalRequestId = "D".repeat(42) + "A";
  const approvalRequest = {
    version: 2 as const,
    method: "oob" as const,
    requestId: approvalRequestId,
    userId,
    targetDeviceId: deviceId,
    targetSignPublicKey: pub,
    targetEncryptPublicKey: pub,
    targetFingerprint: "A".repeat(43),
    issuedAt: 100,
    expiresAt: 300_100,
  };
  const approvalMac = "B".repeat(42) + "A";
  const approvalRecord = { request: approvalRequest, requestMac: approvalMac };
  const approvalReceipt = {
    requestId: approvalRequestId,
    confirmationMac: approvalMac,
    approverEncryptPublicKey: pub,
    bundleVersion: 1,
    grantId: crypto.randomUUID(),
  };
  const passkeyResponse = {
    id: "cred-1",
    rawId: "cred-1",
    type: "public-key",
    response: {},
    clientExtensionResults: {},
  };
  const deviceProof = { deviceId, signPublicKey: pub, encryptPublicKey: pub, signature: sig };
  const grant = {
    id: crypto.randomUUID(),
    targetDeviceId: deviceId,
    approverDeviceId: deviceId,
    approverKind: "device" as const,
    accessKeyVersion: 1,
    ephemeralPublicKey: pub,
    wrappedKey: legacy.manifest,
    signature: sig,
    createdAt: 100,
  };
  const session = {
    userId,
    deviceId,
    approved: true,
    deviceKeyEnrolled: true,
    hasGrant: true,
    hasRecoveryKey: true,
    keyFingerprint: fp,
  };
  const authOptions = {
    challenge: "challenge",
    deviceId,
    newDevice: false,
    enrollDeviceKey: false,
  };
  const regOptions = {
    challenge: "challenge",
    rp: { name: "Veylo", id: "localhost" },
    user: { id: userId, name: userId, displayName: userId },
    pubKeyCredParams: [{ type: "public-key" as const, alg: -7 }],
    deviceId,
    expiresInMs: 300000,
  };
  const asset = {
    id: fileId,
    vaultId: legacy.bundle.vaults[0].id,
    keyVersion: 1,
    wrappedKey: legacy.manifest,
    content: legacy.manifest,
  };
  const workspace = {
    id: workspaceId,
    ownerId: userId,
    metadata: legacy.manifest,
    access: {
      vaultId: legacy.bundle.vaults[0].id,
      keyVersion: 1,
      wrappedKey: legacy.manifest,
    },
  };
  const member = { id: memberId, userId, role: "editor" as const };
  const device = {
    id: deviceId,
    name: "Browser",
    status: "approved" as const,
    createdAt: 0,
    lastSeenAt: 0,
    keyFingerprint: fp,
    sessionCount: 1,
  };
  const recipient = {
    membershipId: memberId,
    userId,
    role: "editor" as const,
    deviceId,
    keyFingerprint: fp,
    signPublicKey: pub,
    encryptPublicKey: pub,
  };
  const checkpoint = {
    v: 1 as const,
    suite: WORKSPACE_GRANT_SUITE,
    workspaceId,
    ownerId: userId,
    ownerDeviceId: deviceId,
    ownerSignPublicKey: pub,
    ownerEncryptPublicKey: pub,
    rotationId: crypto.randomUUID(),
    metadata: legacy.manifest,
    removedMembershipIds: [],
    ownerKeyFingerprint: fp,
    keyVersion: 2,
    historyDigest: fp,
    members: [{ membershipId: memberId, userId, role: "editor" as const }],
    recipients: [recipient],
    rotatedAt: 1,
    signature: sig,
  };
  const workspaceGrant = {
    id: crypto.randomUUID(),
    suite: WORKSPACE_GRANT_SUITE,
    workspaceId,
    keyVersion: 2,
    historyDigest: fp,
    membershipId: memberId,
    targetUserId: userId,
    targetDeviceId: deviceId,
    targetKeyFingerprint: fp,
    approverDeviceId: deviceId,
    approverSignPublicKey: pub,
    approverKeyFingerprint: fp,
    ephemeralPublicKey: pub,
    wrappedKey: legacy.manifest,
    checkpoint,
    signature: sig,
    createdAt: 1,
  };
  return {
    userId,
    deviceId,
    workspaceId,
    memberId,
    invitationId,
    fileId,
    pub,
    fp,
    sig,
    passkeyResponse,
    deviceProof,
    grant,
    recipient,
    workspaceGrant,
    session,
    authOptions,
    regOptions,
    asset,
    workspace,
    member,
    device,
    approvalRequestId,
    approvalMac,
    approvalRequest,
    approvalRecord,
    approvalReceipt,
  };
}

const managedSession = {
  managementId: crypto.randomUUID(),
  current: false,
  createdAt: 1,
  expiresAt: 2,
  deviceId: crypto.randomUUID(),
};
const securityEvent = { id: 1, kind: "login", createdAt: 1 };
function stubApiRoutes(f: ReturnType<typeof createEndpointFixtures>) {
  const routes = new Map<string, unknown>([
    ["GET /api/me", f.session],
    ["POST /api/logout", { ok: true }],
    ["GET /api/turnstile/status", { ok: true }],
    ["POST /api/turnstile/verify", { ok: true }],
    ["POST /api/auth/login/options", f.authOptions],
    ["POST /api/auth/login/verify", f.session],
    ["POST /api/auth/register/options", f.regOptions],
    ["POST /api/auth/register/verify", f.session],
    ["POST /api/auth/reauth/options", f.authOptions],
    ["POST /api/auth/erasure/options", f.authOptions],
    ["POST /api/auth/erasure/verify", { ok: true }],
    ["POST /api/account/erasure/prepare", { requestId: f.userId, workspaceIds: [] }],
    ["POST /api/account/erasure/commit", { status: "pending" }],
    ["POST /api/account/erasure/status", { status: "complete" }],
    ["POST /api/auth/reauth/verify", { ok: true }],
    [
      "GET /api/auth/passkeys",
      [{ id: "cred-1", unlocks: true, deviceType: "multiDevice", backedUp: true }],
    ],
    ["POST /api/auth/passkeys/options", f.regOptions],
    ["POST /api/auth/passkeys/verify", { version: 2 }],
    ["POST /api/auth/passkeys/cred%2F1/revoke", { ok: true, sessionEnded: false }],
    ["POST /api/account/display-name", { ok: true }],
    ["POST /api/account/recovery-key/options", { challenge: "c", deviceId: f.deviceId }],
    ["POST /api/account/recovery-key/verify", { ok: true }],
    ["GET /api/keys", { bundle: legacy.bundle, version: 1 }],
    ["POST /api/keys", { version: 2 }],
    ["POST /api/keys/fence", { bundle: legacy.bundle, version: 2 }],
    ["GET /api/devices", [f.device]],
    [`POST /api/devices/${f.deviceId}/approve`, { ok: true }],
    [`POST /api/devices/${f.deviceId}/reject`, { ok: true }],
    [`POST /api/devices/${f.deviceId}/revoke`, { ok: true }],
    [
      "POST /api/devices/approval/options",
      { challenge: "a", deviceId: f.deviceId, previousRequestId: null },
    ],
    ["POST /api/devices/approval/register", { ok: true }],
    ["POST /api/devices/approval/cancel", { ok: true }],
    [`GET /api/devices/approval/${f.approvalRequestId}`, f.approvalRecord],
    [`GET /api/devices/approval/${f.approvalRequestId}/receipt`, f.approvalReceipt],
    ["POST /api/devices/grant/options", { challenge: "g", deviceId: f.deviceId }],
    [
      "POST /api/devices/grant/claim",
      {
        grant: f.grant,
        approverSignPublicKey: f.pub,
        recoveryPublicKey: f.fp,
        targetSignPublicKey: f.pub,
        targetEncryptPublicKey: f.pub,
      },
    ],
    ["POST /api/devices/grant/self", { ok: true }],
    ["POST /api/devices/recover/options", { challenge: "r", deviceId: f.deviceId }],
    ["POST /api/devices/recover/verify", { approved: true, revokedOtherDevices: true }],
    ["GET /api/sessions", [managedSession]],
    ["GET /api/sessions/events", [securityEvent]],
    ["GET /api/sessions/events?before=2&limit=1", [securityEvent]],
    [`POST /api/sessions/${managedSession.managementId}/revoke`, { ok: true }],
    ["POST /api/sessions/revoke", { ok: true }],
    [`GET /api/files/${f.fileId}`, f.asset],
    [`GET /api/account/avatar/${f.fileId}`, f.asset],
    [`GET /api/workspaces/${f.workspaceId}/members/${f.memberId}/avatar/${f.fileId}`, f.asset],
    [`PUT /api/files/${f.fileId}`, { id: f.fileId }],
    ["GET /api/workspaces", [f.workspace]],
    ["POST /api/workspaces", f.workspace],
    [`PUT /api/workspaces/${f.workspaceId}`, { ok: true }],
    [`POST /api/workspaces/${f.workspaceId}/stop-sharing`, { ok: true }],
    ["POST /api/workspaces/join", { ok: true }],
    ["GET /api/workspaces/recovery", []],
    [`GET /api/workspaces/${f.workspaceId}/recipients`, [f.recipient]],
    [`POST /api/workspaces/${f.workspaceId}/rotate`, { ok: true, replayed: false }],
    [
      `POST /api/workspaces/${f.workspaceId}/grant/options`,
      { challenge: "wg", deviceId: f.deviceId },
    ],
    [`GET /api/workspaces/${f.workspaceId}/checkpoints/2`, f.workspaceGrant.checkpoint],
    [`POST /api/workspaces/${f.workspaceId}/grant`, { grant: f.workspaceGrant }],
    [`GET /api/workspaces/${f.workspaceId}/members`, [f.member]],
    [`PUT /api/workspaces/${f.workspaceId}/members/${f.memberId}`, { ok: true }],
    [
      `GET /api/workspaces/${f.workspaceId}/invitations`,
      [{ id: f.invitationId, role: "editor", expiresAt: 1 }],
    ],
    [`DELETE /api/workspaces/${f.workspaceId}/invitations/${f.invitationId}`, { ok: true }],
    [`POST /api/workspaces/${f.workspaceId}/invitations`, { expiresAt: 1 }],
    [
      "POST /api/workspaces/invitations/preview",
      { ...f.workspace, keyVersion: 1, encryptedKey: legacy.manifest },
    ],
  ]);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      init?.signal?.throwIfAborted();
      return Response.json(routes.get(`${init?.method ?? "GET"} ${url}`));
    }),
  );
}

it("calls versioned auth, account, and device endpoints with validation", async () => {
  const f = createEndpointFixtures();
  const signal = new AbortController().signal;
  stubApiRoutes(f);

  expect(await api.v1.me(signal)).toStrictEqual(f.session);
  await api.v1.logout();
  await api.v1.turnstile.status(signal);
  await api.v1.turnstile.verify({ token: "tok" });
  expect(
    await api.v1.auth.login.options({ expectedUserId: f.userId, knownDeviceId: f.deviceId }),
  ).toStrictEqual(f.authOptions);
  expect(
    await api.v1.auth.login.verify({ response: f.passkeyResponse, deviceProof: f.deviceProof }),
  ).toStrictEqual(f.session);
  expect(await api.v1.auth.register.options({ bundleId: f.userId })).toStrictEqual(f.regOptions);
  expect(
    await api.v1.auth.register.verify({
      response: f.passkeyResponse,
      bundle: legacy.bundle,
      deviceProof: f.deviceProof,
      recoveryPublicKey: f.fp,
      passkeyName: "MacBook",
      deviceGrant: f.grant,
    }),
  ).toStrictEqual(f.session);
  expect(await api.v1.auth.reauth.options()).toStrictEqual(f.authOptions);
  await api.v1.auth.reauth.verify({ response: f.passkeyResponse, deviceProof: f.deviceProof });
  expect(await api.v1.auth.passkeys.list(signal)).toStrictEqual([
    { id: "cred-1", unlocks: true, deviceType: "multiDevice", backedUp: true },
  ]);
  expect(
    await api.v1.auth.passkeys.options({
      expectedUserId: f.userId,
      expectedEncryptedDisplayName: null,
    }),
  ).toStrictEqual(f.regOptions);
  await api.v1.auth.passkeys.verify({ response: f.passkeyResponse, passkeyName: "Phone" });
  expect(
    await api.v1.auth.passkeys.verifyUnlock({
      response: f.passkeyResponse,
      bundle: legacy.bundle,
      baseVersion: 1,
      passkeyName: "Key",
    }),
  ).toStrictEqual({ version: 2 });
  expect(await api.v1.auth.passkeys.revoke("cred/1")).toStrictEqual({
    ok: true,
    sessionEnded: false,
  });
  await api.v1.account.displayName.update({
    expectedUserId: f.userId,
    encryptedDisplayName: legacy.manifest,
  });
  expect(await api.v1.account.recoveryKey.options()).toStrictEqual({
    challenge: "c",
    deviceId: f.deviceId,
  });
  await api.v1.account.recoveryKey.verify({
    recoveryPublicKey: f.fp,
    deviceProof: f.deviceProof,
    recoverySignature: f.sig,
  });
  expect(await api.v1.keys.get(signal)).toStrictEqual({ bundle: legacy.bundle, version: 1 });
  expect(
    await api.v1.keys.update({
      bundle: legacy.bundle,
      baseVersion: 1,
      nextAccessKeyVersion: 2,
      grants: [f.grant],
    }),
  ).toStrictEqual({ version: 2 });
  expect(await api.v1.keys.fence({ baseVersion: 1 }, signal)).toStrictEqual({
    bundle: legacy.bundle,
    version: 2,
  });
  expect(await api.v1.devices.list(signal)).toStrictEqual([f.device]);
  await api.v1.devices.approve(f.deviceId, { targetKeyFingerprint: f.fp, grant: f.grant });
  await api.v1.devices.reject(f.deviceId);
  await api.v1.devices.revoke(f.deviceId);
  expect(await api.v1.devices.approval.options()).toStrictEqual({
    challenge: "a",
    deviceId: f.deviceId,
    previousRequestId: null,
  });
  await api.v1.devices.approval.register({
    previousRequestId: null,
    request: f.approvalRequest,
    requestMac: f.approvalMac,
    deviceProof: f.deviceProof,
  });
  await api.v1.devices.approval.cancel({
    requestId: f.approvalRequestId,
    deviceProof: f.deviceProof,
  });
  expect(await api.v1.devices.approval.read(f.approvalRequestId)).toStrictEqual(f.approvalRecord);
  expect(await api.v1.devices.approval.receipt(f.approvalRequestId)).toStrictEqual(
    f.approvalReceipt,
  );
  expect(await api.v1.devices.grant.options()).toStrictEqual({
    challenge: "g",
    deviceId: f.deviceId,
  });
  expect(await api.v1.devices.grant.claim({ deviceProof: f.deviceProof })).toMatchObject({
    grant: f.grant,
  });
  await api.v1.devices.grant.storeSelf({ grant: f.grant });
  expect(await api.v1.devices.recover.options()).toStrictEqual({
    challenge: "r",
    deviceId: f.deviceId,
  });
  expect(
    await api.v1.devices.recover.verify({
      deviceProof: f.deviceProof,
      recoverySignature: f.sig,
      revokeOtherDevices: true,
      grant: f.grant,
    }),
  ).toStrictEqual({ approved: true, revokedOtherDevices: true });
  expect(await api.v1.sessions.list(signal)).toStrictEqual([managedSession]);
  expect(await api.v1.sessions.events(signal)).toStrictEqual([securityEvent]);
  expect(await api.v1.sessions.events(signal, { before: 2, limit: 1 })).toStrictEqual([
    securityEvent,
  ]);
  await api.v1.sessions.revokeOne(managedSession.managementId);
  await api.v1.sessions.revoke();
});

it("shares only simultaneous file reads without caller signals and forgets them on logout", async () => {
  const { fileId, asset } = createEndpointFixtures();
  const first = Promise.withResolvers<Response>();
  const fetch = vi.fn(async () => Response.json(asset)).mockReturnValueOnce(first.promise);
  vi.stubGlobal("fetch", fetch);
  const files = api.v1.files;
  const reads = [files.get(fileId), files.get(fileId)];
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(await files.get(fileId, new AbortController().signal)).toStrictEqual(asset);
  await api.v1.logout();
  expect(await files.get(fileId)).toStrictEqual(asset);
  expect(fetch).toHaveBeenCalledTimes(4);
  first.resolve(Response.json({}, { status: 404 }));
  for (const read of reads) await expect(read).rejects.toMatchObject({ status: 404 });
  expect(await files.get(fileId)).toStrictEqual(asset);
  expect(fetch).toHaveBeenCalledTimes(5);
});

it("calls versioned file and workspace endpoints and rejects invalid payloads or aborted signals", async () => {
  const f = createEndpointFixtures();
  const signal = new AbortController().signal;
  stubApiRoutes(f);

  expect(await api.v1.files.get(f.fileId, signal)).toStrictEqual(f.asset);
  expect(fetch).toHaveBeenLastCalledWith(
    `/api/files/${f.fileId}`,
    expect.objectContaining({ cache: "no-cache" }),
  );
  expect(await api.v1.account.avatar.get(f.fileId, signal)).toStrictEqual(f.asset);
  expect(fetch).toHaveBeenLastCalledWith(
    `/api/account/avatar/${f.fileId}`,
    expect.objectContaining({ cache: "no-cache" }),
  );
  expect(
    await api.v1.workspaces.members.avatar(f.workspaceId, f.memberId, f.fileId, signal),
  ).toStrictEqual(f.asset);
  expect(fetch).toHaveBeenLastCalledWith(
    `/api/workspaces/${f.workspaceId}/members/${f.memberId}/avatar/${f.fileId}`,
    expect.objectContaining({ cache: "no-cache" }),
  );
  await api.v1.files.put(f.fileId, f.asset);
  expect(fetch).toHaveBeenLastCalledWith(
    `/api/files/${f.fileId}`,
    expect.objectContaining({ cache: "no-store" }),
  );
  expect(await api.v1.workspaces.list(signal)).toStrictEqual([f.workspace]);
  await api.v1.workspaces.create(f.workspace);
  await api.v1.workspaces.update(f.workspaceId, { metadata: legacy.manifest, keyVersion: 1 });
  await api.v1.workspaces.stopSharing(f.workspaceId, {
    access: f.workspace.access,
    metadata: legacy.manifest,
    baseVersion: 1,
  });
  const joinMembershipId = crypto.randomUUID();
  await api.v1.workspaces.join({
    id: f.invitationId,
    token: "t".repeat(43),
    membershipId: joinMembershipId,
    access: { ...f.workspace.access, membershipId: joinMembershipId },
    keyVersion: 1,
  });
  expect(await api.v1.workspaces.recovery()).toStrictEqual([]);
  expect(await api.v1.workspaces.recipients(f.workspaceId, signal)).toStrictEqual([f.recipient]);
  expect(
    await api.v1.workspaces.rotate(f.workspaceId, {
      rotationId: f.workspaceGrant.checkpoint.rotationId,
      baseVersion: 1,
      baseMetadata: f.workspace.metadata,
      metadata: legacy.manifest,
      history: {
        v: 1,
        kind: "workspace",
        vaultId: f.workspaceId,
        head: { keyVersion: 2, digest: f.fp },
        previous: null,
        keyVersions: [1],
        envelope: legacy.manifest,
      },
      removedMembershipIds: [],
      checkpoint: f.workspaceGrant.checkpoint,
      grants: [f.workspaceGrant],
    }),
  ).toStrictEqual({ ok: true, replayed: false });
  expect(await api.v1.workspaces.checkpoint(f.workspaceId, 2)).toStrictEqual(
    f.workspaceGrant.checkpoint,
  );
  expect(await api.v1.workspaces.grantOptions(f.workspaceId)).toStrictEqual({
    challenge: "wg",
    deviceId: f.deviceId,
  });
  expect(
    await api.v1.workspaces.claimGrant(f.workspaceId, { deviceProof: f.deviceProof }),
  ).toStrictEqual({
    grant: f.workspaceGrant,
  });
  expect(await api.v1.workspaces.members.list(f.workspaceId, signal)).toStrictEqual([f.member]);
  await api.v1.workspaces.members.update(f.workspaceId, f.memberId, { role: "viewer" });
  expect(await api.v1.workspaces.invitations.list(f.workspaceId, signal)).toStrictEqual([
    { id: f.invitationId, role: "editor", expiresAt: 1 },
  ]);
  await api.v1.workspaces.invitations.cancel(f.workspaceId, f.invitationId);
  await api.v1.workspaces.invitations.create(f.workspaceId, {
    id: f.invitationId,
    token: "t".repeat(43),
    encryptedKey: legacy.manifest,
    keyVersion: 1,
    role: "editor",
  });
  expect(
    await api.v1.workspaces.invitations.preview({ id: f.invitationId, token: "t".repeat(43) }),
  ).toStrictEqual({ ...f.workspace, keyVersion: 1, encryptedKey: legacy.manifest });

  const aborted = AbortSignal.abort();
  await expect(api.v1.me(aborted)).rejects.toMatchObject({ name: "AbortError" });
  await expect(api.v1.devices.list(aborted)).rejects.toMatchObject({ name: "AbortError" });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ invalid: true })));
  await expect(api.v1.me()).rejects.toThrow(expect.objectContaining({ name: "ValiError" }));
});

it("preserves client wire payloads without applying server defaults or transforms", async () => {
  const f = createEndpointFixtures();
  stubApiRoutes(f);
  const fetch = vi.mocked(globalThis.fetch);
  const signal = new AbortController().signal;

  await api.v1.auth.login.options({ knownDeviceId: null });
  await api.v1.auth.passkeys.verify({ response: f.passkeyResponse, passkeyName: " Browser " });
  const approval = { targetKeyFingerprint: f.fp, grant: f.grant };
  await api.v1.devices.approve(f.deviceId, approval);
  const displayName = { expectedUserId: f.userId, encryptedDisplayName: legacy.manifest };
  await api.v1.account.displayName.update(displayName);
  await api.v1.keys.fence({ baseVersion: 1 }, signal);
  await api.v1.devices.approval.options();
  const registration = {
    previousRequestId: null,
    request: f.approvalRequest,
    requestMac: f.approvalMac,
    deviceProof: f.deviceProof,
  };
  await api.v1.devices.approval.register(registration);
  const cancellation = { requestId: f.approvalRequestId, deviceProof: f.deviceProof };
  await api.v1.devices.approval.cancel(cancellation);
  await api.v1.devices.approval.read(f.approvalRequestId);
  await api.v1.devices.approval.receipt(f.approvalRequestId);

  expect(fetch.mock.calls.map(summarizeRequest)).toStrictEqual([
    {
      url: "/api/auth/login/options",
      method: "POST",
      body: JSON.stringify({ knownDeviceId: null }),
    },
    {
      url: "/api/auth/passkeys/verify",
      method: "POST",
      body: JSON.stringify({ response: f.passkeyResponse, passkeyName: " Browser " }),
    },
    {
      url: `/api/devices/${f.deviceId}/approve`,
      method: "POST",
      body: JSON.stringify(approval),
    },
    {
      url: "/api/account/display-name",
      method: "POST",
      body: JSON.stringify(displayName),
    },
    {
      url: "/api/keys/fence",
      method: "POST",
      body: JSON.stringify({ baseVersion: 1 }),
    },
    {
      url: "/api/devices/approval/options",
      method: "POST",
      body: JSON.stringify({}),
    },
    {
      url: "/api/devices/approval/register",
      method: "POST",
      body: JSON.stringify(registration),
    },
    {
      url: "/api/devices/approval/cancel",
      method: "POST",
      body: JSON.stringify(cancellation),
    },
    {
      url: `/api/devices/approval/${f.approvalRequestId}`,
      method: "GET",
      body: undefined,
    },
    {
      url: `/api/devices/approval/${f.approvalRequestId}/receipt`,
      method: "GET",
      body: undefined,
    },
  ]);
  expect(fetch.mock.calls[4]?.[1]?.signal).toBeDefined();
  await expect(api.v1.keys.fence({ baseVersion: 1 }, AbortSignal.abort())).rejects.toMatchObject({
    name: "AbortError",
  });
});

it.for([
  [401, ""],
  [502, "<html><body>502 Bad Gateway</body></html>"],
] as const)(
  "throws ApiError(%i) on non-JSON or empty error response (%j)",
  async ([status, body]) => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(body, { status, headers: { "Content-Type": "text/html" } }),
        ),
    );
    const error = await api.v1.me().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status, data: null, message: `API: ${status}` });
  },
);

it("binds incident progress to its account and distinguishes incident revocation", async () => {
  const userId = crypto.randomUUID();
  const deviceId = crypto.randomUUID();
  const status = {
    userId,
    recoveryVersion: 1,
    requiredRecoveryVersion: 2,
    personalComplete: false,
    workspaces: [],
  };
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json(null))
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(Response.json(status))
    .mockResolvedValueOnce(Response.json(status))
    .mockResolvedValueOnce(Response.json({ ok: true }));
  vi.stubGlobal("fetch", fetch);
  const incident = api.v1.account.compromise;
  expect(await incident.status(userId)).toBeNull();
  await incident.start(userId);
  expect(fetch).toHaveBeenNthCalledWith(
    2,
    "/api/account/compromise",
    expect.objectContaining({ method: "POST", body: JSON.stringify({ expectedUserId: userId }) }),
  );
  expect(await incident.status(userId)).toStrictEqual(status);
  await expect(incident.status(crypto.randomUUID())).rejects.toThrow("復旧対象");
  await api.v1.devices.revoke(deviceId, true);
  expect(fetch).toHaveBeenLastCalledWith(
    `/api/devices/${deviceId}/revoke?compromise=1`,
    expect.objectContaining({ method: "POST" }),
  );
});

it("uses a dedicated challenge and a session-independent receipt for account erasure", async () => {
  const f = createEndpointFixtures();
  stubApiRoutes(f);
  const { requestId, workspaceIds } = await api.v1.account.erasure.prepare(f.userId);
  expect(await api.v1.auth.reauth.options(requestId)).toStrictEqual(f.authOptions);
  await api.v1.auth.reauth.verify(
    { response: f.passkeyResponse, deviceProof: f.deviceProof },
    requestId,
  );
  const secret = "a".repeat(64);
  expect(
    await api.v1.account.erasure.commit({
      expectedUserId: f.userId,
      requestId,
      workspaceIds,
      confirmation: "DELETE",
      secret,
    }),
  ).toStrictEqual({ status: "pending" });
  expect(await api.v1.account.erasure.status(requestId, secret)).toStrictEqual({
    status: "complete",
  });
});

function summarizeRequest([url, init]: [unknown, RequestInit?]) {
  return {
    url,
    method: init?.method ?? "GET",
    body: init?.body,
  };
}

it("validates push settings and sends only subscription or mention identifiers", async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ publicKey: 123, endpoint: null }))
    .mockImplementation(async () => Response.json({ ok: true }));
  vi.stubGlobal("fetch", fetch);
  await expect(api.v1.push.get()).rejects.toThrow(v.ValiError);
  const keys = { endpoint: "https://web.push.apple.com/token", p256dh: "key", auth: "secret" };
  await api.v1.push.subscribe(keys);
  await api.v1.push.unsubscribe();
  await api.v1.push.mention("workspace", "page", "member");
  expect(fetch).toHaveBeenCalledWith(
    "/api/push",
    expect.objectContaining({ method: "PUT", body: JSON.stringify(keys) }),
  );
  expect(fetch).toHaveBeenCalledWith(
    "/api/push",
    expect.objectContaining({ method: "DELETE", body: "{}" }),
  );
  expect(fetch).toHaveBeenCalledWith(
    "/api/push/mention",
    expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ workspaceId: "workspace", pageId: "page", userId: "member" }),
    }),
  );
});

it("calls file collection, migration pagination, and replacement endpoints with validation", async () => {
  const f = createEndpointFixtures();
  const vaultId = legacy.bundle.vaults[0].id;
  const secondFileId = crypto.randomUUID();
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ removed: [f.fileId] }))
    .mockResolvedValueOnce(Response.json([f.fileId]))
    .mockResolvedValueOnce(Response.json([secondFileId]))
    .mockResolvedValueOnce(Response.json(f.fileId));
  vi.stubGlobal("fetch", fetch);

  expect(await api.v1.files.collect({ vaultId, cursor: 5, ids: [f.fileId] })).toStrictEqual({
    removed: [f.fileId],
  });
  expect(fetch).toHaveBeenNthCalledWith(
    1,
    "/api/trash/gc",
    expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ vaultId, cursor: 5, ids: [f.fileId] }),
    }),
  );

  expect(await api.v1.files.migrationPage(vaultId, 2)).toStrictEqual([f.fileId]);
  expect(fetch).toHaveBeenNthCalledWith(
    2,
    `/api/files?vaultId=${vaultId}&keyVersion=2`,
    expect.objectContaining({ method: "POST", body: "{}" }),
  );

  expect(await api.v1.files.migrationPage(vaultId, 2, f.fileId)).toStrictEqual([secondFileId]);
  expect(fetch).toHaveBeenNthCalledWith(
    3,
    `/api/files?vaultId=${vaultId}&keyVersion=2&after=${f.fileId}`,
    expect.objectContaining({ method: "POST", body: "{}" }),
  );

  expect(await api.v1.files.replace(f.asset, "iv-next")).toBe(f.fileId);
  expect(fetch).toHaveBeenNthCalledWith(
    4,
    `/api/files/${f.fileId}`,
    expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ asset: f.asset, iv: "iv-next" }),
    }),
  );
});

it("lists, creates, revokes, and reads shared snapshots with validation", async () => {
  const vaultId = legacy.bundle.vaults[0].id;
  const pageId = crypto.randomUUID();
  const shareId = crypto.randomUUID();
  const shareItem = { id: shareId, pageId, createdAt: 1000, expiresAt: null };
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ shares: [shareItem] }))
    .mockResolvedValueOnce(Response.json({ shares: [shareItem] }))
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(Response.json({ envelope: legacy.manifest }))
    .mockResolvedValueOnce(new Response("not found", { status: 404 }));
  vi.stubGlobal("fetch", fetch);

  expect(await api.v1.shares.list(vaultId)).toStrictEqual([shareItem]);
  expect(fetch).toHaveBeenNthCalledWith(
    1,
    `/api/shares?vaultId=${vaultId}`,
    expect.objectContaining({ credentials: "same-origin" }),
  );

  expect(await api.v1.shares.list(vaultId, pageId)).toStrictEqual([shareItem]);
  expect(fetch).toHaveBeenNthCalledWith(
    2,
    `/api/shares?vaultId=${vaultId}&pageId=${pageId}`,
    expect.objectContaining({ credentials: "same-origin" }),
  );

  await api.v1.shares.create({
    id: shareId,
    vaultId,
    pageId,
    envelope: legacy.manifest,
    expiresAt: null,
  });
  expect(fetch).toHaveBeenNthCalledWith(
    3,
    "/api/shares",
    expect.objectContaining({
      method: "POST",
      body: JSON.stringify({
        id: shareId,
        vaultId,
        pageId,
        envelope: legacy.manifest,
        expiresAt: null,
      }),
    }),
  );

  await api.v1.shares.revoke(shareId);
  expect(fetch).toHaveBeenNthCalledWith(
    4,
    `/api/shares/${shareId}`,
    expect.objectContaining({ method: "DELETE", body: "{}" }),
  );

  expect(await api.v1.shares.read(shareId)).toStrictEqual(legacy.manifest);
  expect(fetch).toHaveBeenNthCalledWith(
    5,
    `/api/shares/${shareId}`,
    expect.objectContaining({ credentials: "omit", cache: "no-store", redirect: "error" }),
  );

  await expect(api.v1.shares.read(shareId)).rejects.toThrow(
    "共有ページが見つからないか、共有が終了しています",
  );
});
