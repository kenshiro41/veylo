import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { currentDb, registerFixtureHooks, passkey } from "@/application/account/vault-auth.fixture";
import {
  incomingApproval,
  receiveApprovalPayload,
} from "@/application/devices/approval-secret.client";
import { createOobApprovalPayload } from "@/application/devices/device-approval-payload.client";
import { formatApprovalConfirmation } from "@/application/devices/device-approval.client";
import { loadDeviceIdentity } from "@/application/devices/device-identity.client";
import {
  devicePin,
  loadApprovalRequest,
  loadDeviceTrust,
  persistOobApprovalRequest,
  prepareApprovalRequest,
  stageDeviceApprovalPin,
} from "@/application/devices/device-trust.client";
import { runtime } from "@/application/vault-runtime.client";
import {
  approveDevice,
  confirmDeviceApproval,
  connect,
  createSyncedVault,
  openAccountStore,
  pinPeerDevice,
  renewDeviceApproval,
  rotate,
  rotationRecipients,
  startOobApproval,
  useVault,
} from "@/application/vault.client";
import {
  derivePasskeyKey,
  generateDeviceKeyPair,
  generateRecoveryKey,
  setupSyncedVault,
  signApprovalRequest,
  signApprovalConfirmation,
  wrapVaultAccessKeyForDevice,
} from "@veylo/crypto";
import { approvalLifetimeMs, type OobApprovalRequest, requireValue } from "@veylo/shared";
import { registerAccount } from "@veylo/storage";
import { syncPullResponse } from "../../../../../tests/fixtures/encrypted";
import { routeFetch } from "../../../../../tests/fixtures/http";
import { createCloudStub, emptyCloudState } from "./vault-device-keys-cloud.fixture";
import { prfPasskey, deviceRow } from "./vault-device-keys.fixture";

vi.mock(
  "@simplewebauthn/browser",
  async () => (await import("@/application/account/passkey-mock")).webauthn,
);

registerFixtureHooks({ seedVault: false });

function stubRecordingHandlersFetch(handlers: Map<string, () => Response>, calls: string[]) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string) => {
      calls.push(path);
      return handlers.get(path)?.() ?? syncPullResponse(path, []);
    }),
  );
}

function stubOobApprovalFetch({
  cloud,
  requestId,
  peerDeviceId,
  getApproval,
  onApprove,
}: {
  cloud: ReturnType<typeof createCloudStub>;
  requestId: string;
  peerDeviceId: string;
  getApproval: () => { request: OobApprovalRequest; requestMac: string };
  onApprove: () => void;
}) {
  vi.stubGlobal(
    "fetch",
    routeFetch(
      {
        [`/api/devices/approval/${requestId}`]: () => Response.json(getApproval()),
        [`/api/devices/${peerDeviceId}/approve`]: () => {
          onApprove();
          return Response.json({ ok: true });
        },
      },
      (path, init) => cloud(path, init),
    ),
  );
}

function stubOobRegistrationFetch(
  deviceId: string,
  session: { userId: string; deviceId: string; approved: boolean },
  registrations: unknown[],
  firstRegisterResponse?: () => Response,
) {
  const registerResponse = vi.fn<() => Response>(() => Response.json({ ok: true }));
  if (firstRegisterResponse) registerResponse.mockImplementationOnce(firstRegisterResponse);
  vi.stubGlobal(
    "fetch",
    routeFetch(
      {
        "/api/auth/login/options": () => Response.json({ challenge: "login-ch", deviceId }),
        "/api/auth/login/verify": () => Response.json(session),
        "/api/devices/approval/options": () =>
          Response.json({
            challenge: "approval-ch",
            deviceId,
            previousRequestId: null,
          }),
        "/api/devices/approval/register": async (_path, init) => {
          registrations.push(await new Response(init?.body).text());
          return registerResponse();
        },
      },
      (path) => {
        throw new Error(`Unexpected request ${path}`);
      },
    ),
  );
}

function expireClockOnCreatingMetaKey(
  targetKey: string,
  clock: { mockReturnValue(value: number): unknown },
  deadline: number,
) {
  let reached = false;
  return {
    hook: (key: string) => {
      if (key === targetKey) {
        reached = true;
        clock.mockReturnValue(deadline);
      }
    },
    wasReached: () => reached,
  };
}

it.for([
  {
    label: "Grant",
    createCredential: async () => undefined,
    prepareAuth: () => {},
  },
  {
    label: "PRF",
    createCredential: async () => ({
      id: "cred-1",
      key: await derivePasskeyKey(new Uint8Array(32).fill(7), "cred-1"),
    }),
    prepareAuth: () => {
      passkey.authentication.mockResolvedValueOnce({
        id: "cred-1",
        clientExtensionResults: { prf: { results: { first: new Uint8Array(32).fill(7).buffer } } },
      });
    },
  },
])(
  "requires and consumes the out-of-band approval before $label unlock",
  async ({ createCredential, prepareAuth }) => {
    const target = await generateDeviceKeyPair(crypto.randomUUID());
    const approver = await generateDeviceKeyPair(crypto.randomUUID());
    const credential = await createCredential();
    const synced = await setupSyncedVault(generateRecoveryKey(), credential);
    const claimedSign = approver.signPublicKey;
    const grant = await wrapVaultAccessKeyForDevice({
      vakBytes: synced.vakBytes,
      userId: synced.bundle.id,
      approverDeviceId: approver.deviceId,
      approverSignKey: approver.signPrivateKey,
      approverSignPublicKey: claimedSign,
      targetDeviceId: target.deviceId,
      targetSignPublicKey: target.signPublicKey,
      targetEncryptPublicKey: target.encryptPublicKey,
      accessKeyVersion: 1,
    });
    synced.vakBytes.fill(0);
    synced.keys.clear();
    const session = {
      userId: synced.bundle.id,
      deviceId: target.deviceId,
      approved: true,
      hasGrant: true,
    };
    const keys = { bundle: synced.bundle, version: 2 };
    const calls: string[] = [];
    const handlers = new Map<string, () => Response>([
      [
        "/api/auth/login/options",
        () => Response.json({ challenge: "login-ch", deviceId: target.deviceId }),
      ],
      ["/api/auth/login/verify", () => Response.json(session)],
      ["/api/me", () => Response.json(session)],
      ["/api/keys", () => Response.json(keys)],
      [
        "/api/devices/grant/options",
        () => Response.json({ challenge: "grant-ch", deviceId: target.deviceId }),
      ],
      [
        "/api/devices/grant/claim",
        () =>
          Response.json({
            grant,
            approverSignPublicKey: claimedSign,
            recoveryPublicKey: null,
            targetSignPublicKey: target.signPublicKey,
            targetEncryptPublicKey: target.encryptPublicKey,
          }),
      ],
      ["/api/devices/grant/self", () => Response.json({ ok: true })],
      ["/api/workspaces", () => Response.json([])],
    ]);
    stubRecordingHandlersFetch(handlers, calls);
    const targetStore = await openAccountStore(synced.bundle.id);
    registerAccount(synced.bundle.id, "cloud", true);
    await targetStore.meta.put({ key: "deviceIdentity", value: target });
    prepareAuth();

    await connect("login");
    const request = requireValue(await loadApprovalRequest(targetStore, session));
    const pin = devicePin(approver);
    const stale = await formatApprovalConfirmation(request, pin, grant, { ...keys, version: 1 });
    await expect(confirmDeviceApproval(stale)).rejects.toThrow("承認確認情報が古い");
    const wrongAccount = { ...request, userId: crypto.randomUUID() };
    const foreign = await formatApprovalConfirmation(wrongAccount, pin, grant, keys);
    await expect(confirmDeviceApproval(foreign)).rejects.toThrow("承認確認情報が古い");
    const beforeRenewal = await formatApprovalConfirmation(request, pin, grant, keys);
    await renewDeviceApproval();
    await expect(confirmDeviceApproval(beforeRenewal)).rejects.toThrow("承認確認情報が古い");
    expect(useVault.getState().phase).toBe("locked");
    expect(await targetStore.bundle()).toBeUndefined();
    expect((await loadDeviceTrust(targetStore, session.userId)).pins).toStrictEqual([]);
    expect(calls).not.toContain("/api/devices/grant/self");
    expect(calls).not.toContain("/api/workspaces");

    const fresh = requireValue(await loadApprovalRequest(targetStore, session));
    const confirmation = await formatApprovalConfirmation(fresh, pin, grant, keys);
    await confirmDeviceApproval(confirmation);
    expect(await targetStore.bundle()).toStrictEqual(synced.bundle);
    expect((await loadDeviceTrust(targetStore, session.userId)).pins).toStrictEqual([pin]);
    expect(await loadApprovalRequest(targetStore, session)).toBeUndefined();
    expect(calls).toContain("/api/devices/grant/self");
    expect(useVault.getState().phase).toBe("open");
    await expect(confirmDeviceApproval(confirmation)).rejects.toThrow("確認済み");
  },
);

it("rotates after direct pairing resolves an uncertain approval while retaining the peer as a recipient", async () => {
  const dev1 = crypto.randomUUID();
  const dev2 = crypto.randomUUID();
  const peer = await generateDeviceKeyPair(dev2);
  const recovery = generateRecoveryKey();
  const state = emptyCloudState(dev1);
  vi.stubGlobal("fetch", createCloudStub(state));
  passkey.authentication.mockResolvedValue((await prfPasskey("registration-response")).assertion);
  await createSyncedVault(recovery);
  const self = deviceRow(
    dev1,
    "Dev1",
    "approved",
    requireValue(await loadDeviceIdentity(currentDb())),
  );
  const other = deviceRow(dev2, "Dev2", "approved", peer);
  state.devices = [self, other];
  await stageDeviceApprovalPin(currentDb(), state.bundle.id, devicePin(peer));
  await expect(rotationRecipients()).rejects.toThrow("未確定の端末承認");
  await pinPeerDevice([state.bundle.id, dev2, peer.signPublicKey, peer.encryptPublicKey].join("."));
  const recipients = await rotationRecipients();
  expect(recipients.recipients.map(({ id }) => id)).toContain(dev2);
  state.devices = [self];
  await expect(rotate(state.bundle.vaults[0].id, recovery, recipients)).rejects.toThrow(
    "配布先が一致しません",
  );
  state.devices = [self, other];
  await rotate(state.bundle.vaults[0].id, recovery, await rotationRecipients());
  expect(state.grants.get(dev2)?.accessKeyVersion).toBe(2);
});

it.for([
  { outcome: "closed", invalidate: (requestId: string) => incomingApproval.clear(requestId) },
  {
    outcome: "expired",
    invalidate: (requestId: string) => incomingApproval.limit(requestId, performance.now() - 1),
  },
])(
  "does not publish a grant or pin when an OOB request is $outcome during reauthentication",
  async ({ invalidate }) => {
    const state = emptyCloudState(crypto.randomUUID());
    const cloud = createCloudStub(state);
    const peer = await generateDeviceKeyPair(crypto.randomUUID());
    const payload = createOobApprovalPayload();
    const target = {
      ...deviceRow(peer.deviceId, "peer", "approved", peer),
      status: "pending" as const,
    };
    let request: OobApprovalRequest;
    let requestMac: string;
    let approveCalls = 0;
    stubOobApprovalFetch({
      cloud,
      requestId: payload.requestId,
      peerDeviceId: peer.deviceId,
      getApproval: () => ({ request, requestMac }),
      onApprove: () => {
        approveCalls++;
      },
    });
    await createSyncedVault(generateRecoveryKey());
    const issuedAt = Date.now();
    request = {
      version: 2,
      method: "oob",
      requestId: payload.requestId,
      userId: state.bundle.id,
      targetDeviceId: peer.deviceId,
      targetSignPublicKey: peer.signPublicKey,
      targetEncryptPublicKey: peer.encryptPublicKey,
      targetFingerprint: peer.fingerprint,
      issuedAt,
      expiresAt: issuedAt + approvalLifetimeMs,
    };
    requestMac = await signApprovalRequest(payload.secret, request);
    receiveApprovalPayload(payload);
    const assertion = { id: "authentication-response", clientExtensionResults: {} };
    passkey.authentication.mockClear();
    passkey.authentication.mockImplementationOnce(async () => {
      invalidate(payload.requestId);
      return assertion;
    });
    onTestFinished(() => incomingApproval.clear());
    await expect(approveDevice(target, payload)).rejects.toThrow("承認リクエスト");
    expect(passkey.authentication).toHaveBeenCalledTimes(1);
    expect(approveCalls).toBe(0);
    const trust = await loadDeviceTrust(currentDb(), state.bundle.id);
    expect(trust.pins).toStrictEqual([]);
    expect(trust.pendingPins).toBeUndefined();
  },
);

it("automatically issues only one QR request when registration succeeds", async () => {
  const target = await generateDeviceKeyPair(crypto.randomUUID());
  const session = { userId: crypto.randomUUID(), deviceId: target.deviceId, approved: false };
  const store = await openAccountStore(session.userId);
  await store.meta.bulkPut([
    { key: "deviceIdentity", value: target },
    { key: "userId", value: session.userId },
  ]);
  const registrations: unknown[] = [];
  stubOobRegistrationFetch(target.deviceId, session, registrations);

  await connect("login");
  const original = requireValue(await loadApprovalRequest(store, session));
  const first = startOobApproval(true);
  await startOobApproval(true);
  await first;

  const marker = requireValue(await loadApprovalRequest(store, session));
  expect(marker.method).toBe("oob");
  expect(marker.nonce).not.toBe(original.nonce);
  expect(registrations).toHaveLength(1);
  const replacement = { ...marker, nonce: createOobApprovalPayload().requestId };
  await expect(
    persistOobApprovalRequest(store, session, replacement, {
      nonce: original.nonce,
      assertCurrent: () => {
        throw new Error("A stale request reached the commit");
      },
    }),
  ).resolves.toBe(false);
  expect(await loadApprovalRequest(store, session)).toStrictEqual(marker);

  const active = requireValue(runtime.oobApproval);
  expect(active.payload.requestId).toBe((await loadApprovalRequest(store, session))?.nonce);
  expect(registrations.at(-1)).toStrictEqual(expect.stringContaining(active.payload.requestId));
  expect(registrations.at(-1)).not.toStrictEqual(expect.stringContaining(active.payload.secret));
});

it("automatically issues only one QR request when the first registration response is lost", async () => {
  const target = await generateDeviceKeyPair(crypto.randomUUID());
  const session = { userId: crypto.randomUUID(), deviceId: target.deviceId, approved: false };
  const store = await openAccountStore(session.userId);
  await store.meta.bulkPut([
    { key: "deviceIdentity", value: target },
    { key: "userId", value: session.userId },
  ]);
  const registrations: unknown[] = [];
  stubOobRegistrationFetch(target.deviceId, session, registrations, () =>
    Response.json({ error: "SERVER_BUSY" }, { status: 503 }),
  );

  await connect("login");
  const original = requireValue(await loadApprovalRequest(store, session));
  const first = startOobApproval(true);
  await startOobApproval(true);
  await expect(first).rejects.toThrow(expect.objectContaining({ code: "SERVER_BUSY" }));

  const marker = requireValue(await loadApprovalRequest(store, session));
  expect(marker.method).toBe("oob");
  expect(marker.nonce).not.toBe(original.nonce);
  expect(registrations).toHaveLength(1);
  const replacement = { ...marker, nonce: createOobApprovalPayload().requestId };
  await expect(
    persistOobApprovalRequest(store, session, replacement, {
      nonce: original.nonce,
      assertCurrent: () => {
        throw new Error("A stale request reached the commit");
      },
    }),
  ).resolves.toBe(false);
  expect(await loadApprovalRequest(store, session)).toStrictEqual(marker);

  expect(runtime.oobApproval).toBeUndefined();
  await startOobApproval(true);
  expect(registrations).toHaveLength(1);
  await startOobApproval();
  expect(registrations).toHaveLength(2);
  const active = requireValue(runtime.oobApproval);
  expect(active.payload.requestId).toBe((await loadApprovalRequest(store, session))?.nonce);
  expect(registrations.at(-1)).toStrictEqual(expect.stringContaining(active.payload.requestId));
  expect(registrations.at(-1)).not.toStrictEqual(expect.stringContaining(active.payload.secret));
});

it("preserves an explicitly selected manual request even when the automatic nonce matches", async () => {
  const target = await generateDeviceKeyPair(crypto.randomUUID());
  const session = { userId: crypto.randomUUID(), deviceId: target.deviceId, approved: false };
  const store = await openAccountStore(session.userId);
  const manual = requireValue(await prepareApprovalRequest(store, session, target, "renew"));
  expect(
    await persistOobApprovalRequest(
      store,
      session,
      { ...manual, method: "oob", nonce: createOobApprovalPayload().requestId },
      { nonce: manual.nonce, assertCurrent: vi.fn() },
    ),
  ).toBe(false);
  expect(await loadApprovalRequest(store, session)).toStrictEqual(manual);
});

it("rolls back verified OOB approval when its deadline elapses during pin persistence", async () => {
  const target = await generateDeviceKeyPair(crypto.randomUUID());
  const approver = await generateDeviceKeyPair(crypto.randomUUID());
  const synced = await setupSyncedVault(generateRecoveryKey());
  const grant = await wrapVaultAccessKeyForDevice({
    vakBytes: synced.vakBytes,
    userId: synced.bundle.id,
    approverDeviceId: approver.deviceId,
    approverSignKey: approver.signPrivateKey,
    approverSignPublicKey: approver.signPublicKey,
    targetDeviceId: target.deviceId,
    targetSignPublicKey: target.signPublicKey,
    targetEncryptPublicKey: target.encryptPublicKey,
    accessKeyVersion: 1,
  });
  synced.vakBytes.fill(0);
  synced.keys.clear();
  const session = {
    userId: synced.bundle.id,
    deviceId: target.deviceId,
    approved: true,
    hasGrant: true,
  };
  const keys = { bundle: synced.bundle, version: 2 };
  const payload = createOobApprovalPayload();
  const issuedAt = Date.now();
  const request: OobApprovalRequest = {
    version: 2,
    method: "oob",
    requestId: payload.requestId,
    userId: session.userId,
    targetDeviceId: target.deviceId,
    targetSignPublicKey: target.signPublicKey,
    targetEncryptPublicKey: target.encryptPublicKey,
    targetFingerprint: target.fingerprint,
    issuedAt,
    expiresAt: issuedAt + approvalLifetimeMs,
  };
  const pin = devicePin(approver);
  const receipt = {
    requestId: request.requestId,
    grantId: grant.id,
    bundleVersion: keys.version,
    approverEncryptPublicKey: pin.encryptPublicKey,
    confirmationMac: await signApprovalConfirmation(payload.secret, {
      request,
      approver: pin,
      grant,
      keys,
    }),
  };
  const calls: string[] = [];
  const handlers = new Map<string, () => Response>([
    [
      "/api/auth/login/options",
      () => Response.json({ challenge: "login-ch", deviceId: target.deviceId }),
    ],
    ["/api/auth/login/verify", () => Response.json(session)],
    ["/api/me", () => Response.json(session)],
    ["/api/keys", () => Response.json(keys)],
    [
      "/api/devices/grant/options",
      () => Response.json({ challenge: "grant-ch", deviceId: target.deviceId }),
    ],
    [
      "/api/devices/grant/claim",
      () =>
        Response.json({
          grant,
          approverSignPublicKey: approver.signPublicKey,
          recoveryPublicKey: null,
          targetSignPublicKey: target.signPublicKey,
          targetEncryptPublicKey: target.encryptPublicKey,
        }),
    ],
    [`/api/devices/approval/${request.requestId}/receipt`, () => Response.json(receipt)],
    ["/api/devices/grant/self", () => Response.json({ ok: true })],
    ["/api/workspaces", () => Response.json([])],
  ]);
  stubRecordingHandlersFetch(handlers, calls);
  const store = await openAccountStore(session.userId);
  registerAccount(session.userId, "cloud", true);
  await store.meta.put({ key: "deviceIdentity", value: target });
  await connect("login");
  const marker = {
    ...requireValue(await loadApprovalRequest(store, session)),
    method: "oob" as const,
    nonce: payload.requestId,
  };
  await persistOobApprovalRequest(store, session, marker);
  useVault.setState({ approvalRequest: marker });
  const deadline = performance.now() + approvalLifetimeMs;
  runtime.setOobApproval({ payload, request, deadline });
  const clock = vi.spyOn(performance, "now");
  const pinExpiry = expireClockOnCreatingMetaKey(`deviceTrust:${session.userId}`, clock, deadline);
  store.meta.hook("creating", pinExpiry.hook);
  try {
    await expect(confirmDeviceApproval("")).rejects.toThrow("承認リクエスト");
    expect(pinExpiry.wasReached()).toBe(true);
  } finally {
    store.meta.hook("creating").unsubscribe(pinExpiry.hook);
    clock.mockRestore();
    runtime.clearOobApproval();
  }
  expect(await loadApprovalRequest(store, session)).toStrictEqual(marker);
  expect(await store.bundle()).toBeUndefined();
  expect((await loadDeviceTrust(store, session.userId)).pins).toStrictEqual([]);
  expect(useVault.getState().phase).toBe("locked");
  expect(calls).not.toContain("/api/devices/grant/self");
  expect(calls).not.toContain("/api/workspaces");
  expect(calls.some((path) => path.startsWith("/api/sync"))).toBe(false);
});
