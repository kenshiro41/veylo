import * as v from "valibot";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import legacyBackup from "../../../../../tests/fixtures/legacy-backup.json";
vi.mock("@simplewebauthn/browser", async () => {
  const { passkey } = await import("@/application/account/passkey-mock");
  return { startRegistration: passkey.registration, startAuthentication: passkey.authentication };
});
import { currentDb, registerFixtureHooks, passkey } from "@/application/account/vault-auth.fixture";
import { unwrapWithPrfOrGrant } from "@/application/account/vault-passkey-grants.client";
import {
  incomingApproval,
  receiveApprovalPayload,
} from "@/application/devices/approval-secret.client";
import { createOobApprovalPayload } from "@/application/devices/device-approval-payload.client";
import { formatApprovalConfirmation } from "@/application/devices/device-approval.client";
import {
  claimDeviceAccessKey,
  loadDeviceIdentity,
} from "@/application/devices/device-identity.client";
import { type RotationRecipients } from "@/application/devices/device-rotation.client";
import {
  devicePin,
  formatApprovalRequest,
  loadApprovalRequest,
  loadDeviceTrust,
  persistOobApprovalRequest,
  prepareApprovalRequest,
  rememberRevokedDevices,
  saveDevicePin,
  stageDeviceApprovalPin,
} from "@/application/devices/device-trust.client";
import { editPage, loadPage, snapshotPage } from "@/application/pages/page-crdt.client";
import { encryptPage } from "@/application/sync/vault-stream.client";
import { runtime } from "@/application/vault-runtime.client";
import {
  addPasskey,
  approveDevice,
  attachmentUrl,
  backup,
  checkApproval,
  closeAccountStore,
  confirmDeviceApproval,
  connect,
  connectKeys,
  createSyncedVault,
  createWorkspace,
  history,
  joinWorkspace,
  lockVault,
  openAccountStore,
  openVault,
  pinPeerDevice,
  recoverDevice,
  renewDeviceApproval,
  registerRecoveryKey,
  rejectDevice,
  renameWorkspace,
  revokePasskey,
  rotate,
  rotationRecipients,
  save,
  startOobApproval,
  switchWorkspace,
  syncNow,
  unlockWithPasskey,
  uploadAttachment,
  useVault,
} from "@/application/vault.client";
import { createItem, itemSchema, type Item } from "@veylo/core";
import {
  decryptItem,
  derivePasskeyKey,
  deriveRecoveryAuthKeyPair,
  encryptAttachment,
  generateDeviceKeyPair,
  generateRecoveryKey,
  itemKey,
  rotateVaultWithNewAccessKey,
  setupSyncedVault,
  signApprovalRequest,
  signApprovalConfirmation,
  unlockWithAccessKey,
  unwrapAccessKeyWithRecovery,
  verifyBackup,
  verifyDeviceGrantSignature,
  verifyRecoverySignature,
  wrapVaultAccessKeyForDevice,
} from "@veylo/crypto";
import {
  approvalLifetimeMs,
  type OobApprovalRequest,
  type DeviceKeyGrant,
  deviceKeyGrantSchema,
  deviceProofSchema,
  deviceRecoveryTranscript,
  envelopeSchema,
  type KeyBundle,
  type SyncEvent,
  type Workspace,
  mutationSchema,
  keyBundleSchema,
  recordSchema,
  requireValue,
  workspaceAccessSchema,
  workspaceSchema,
} from "@veylo/shared";
import { keysFenceSchema } from "@veylo/shared/requests";
import { deleteAllAccountStores, registerAccount } from "@veylo/storage";
import { syncPullResponse } from "../../../../../tests/fixtures/encrypted";
import { jsonBody, routeFetch, type FetchRouteHandler } from "../../../../../tests/fixtures/http";

registerFixtureHooks({ seedVault: false });
const nativeFetch = globalThis.fetch.bind(globalThis);

const regOptions = (deviceId: string) => ({
  challenge: "ch-1",
  expiresInMs: 300000,
  rp: { name: "Veylo" },
  user: { id: "u", name: "u", displayName: "u" },
  pubKeyCredParams: [{ type: "public-key" as const, alg: -7 }],
  deviceId,
});

async function resetToSetup() {
  await lockVault();
  closeAccountStore();
  await deleteAllAccountStores();
  useVault.reset({
    phase: "setup",
    bundle: undefined,
    accountId: undefined,
    deviceFingerprint: undefined,
  });
}

it("creates and reopens a synced vault completely without PRF using device grants", async () => {
  const deviceId = crypto.randomUUID();
  const grantServer = stubZeroPrfGrantServer(deviceId);

  const recovery = generateRecoveryKey();
  await createSyncedVault(recovery, "Passkey Without PRF");
  expect(grantServer.getBundle().kdf).toBeNull();
  expect(grantServer.getBundle().passkeyAccess?.credentials).toStrictEqual([]);
  expect(grantServer.getGrant()).toBeDefined();
  const note = { ...createItem(), title: "Zero-PRF synced note" };
  await save(note);
  await syncNow();

  await lockVault();
  expect(useVault.getState().phase).toBe("locked");
  await connect("login");
  expect(useVault.getState().phase).toBe("open");
  expect(useVault.getState().items.some((item) => item.title === note.title)).toBe(true);
});

function approvalRequestFor(fingerprint: string, deviceId: string) {
  return formatApprovalRequest({
    userId: requireValue(useVault.getState().bundle).id,
    deviceId,
    fingerprint,
    nonce: fingerprint,
  });
}

it("approves a new pending device with verification code + ECDH grant and rejects invalid codes", async () => {
  const recovery = generateRecoveryKey();
  const approverId = crypto.randomUUID();
  const newDeviceId = crypto.randomUUID();
  const newPair = await generateDeviceKeyPair(newDeviceId);
  let loseResponse = true;
  const approveServer = stubDeviceApprovalServer(approverId, newDeviceId, () => loseResponse);

  await createSyncedVault(recovery);
  const pendingTarget = {
    id: newDeviceId,
    status: "pending" as const,
    signPublicKey: newPair.signPublicKey,
    encryptPublicKey: newPair.encryptPublicKey,
    keyFingerprint: newPair.fingerprint,
  };
  const request = approvalRequestFor(newPair.fingerprint, newDeviceId);
  await expect(approveDevice({ ...pendingTarget, keyFingerprint: null }, request)).rejects.toThrow(
    "承認対象端末の公開鍵が登録されていません",
  );
  await expect(approveDevice(pendingTarget, "AAAA-BBBB-CCCC-DDDD")).rejects.toThrow(
    "承認リクエストがこのアカウントまたは端末と一致しません",
  );
  const store = currentDb();
  const userId = requireValue(useVault.getState().bundle).id;
  const failPin = failCreatingMetaKey(`deviceTrust:${userId}`, "pin storage failed");
  store.meta.hook("creating", failPin);
  try {
    await expect(approveDevice(pendingTarget, request)).rejects.toThrow("pin storage failed");
    expect(approveServer.getApproveCalls()).toBe(0);
  } finally {
    store.meta.hook("creating").unsubscribe(failPin);
  }
  await expect(approveDevice(pendingTarget, request)).rejects.toThrow("approval response lost");
  expect(approveServer.getApproveCalls()).toBe(1);
  expect(approveServer.getLastPendingPins()).toStrictEqual([devicePin(newPair)]);
  expect(approveServer.getLastRenewFlag()).toBe(false);
  expect(approveServer.getTargetStatus()).toBe("approved");
  expect(await loadDeviceTrust(store, userId)).toMatchObject({
    pins: [],
    pendingPins: [devicePin(newPair)],
  });
  await expect(rotationRecipients()).rejects.toThrow("未確定の端末承認");
  loseResponse = false;
  await pinPeerDevice(
    [userId, newPair.deviceId, newPair.signPublicKey, newPair.encryptPublicKey].join("."),
  );
  expect((await loadDeviceTrust(store, userId)).pendingPins).toBeUndefined();
  expect(approveServer.getApproveCalls()).toBe(1);
  expect(
    (await loadDeviceTrust(currentDb(), requireValue(useVault.getState().bundle).id)).pins,
  ).toStrictEqual([devicePin(newPair)]);
  const approvedBody = approveServer.getApprovedBody();
  expect(approvedBody).toMatchObject({
    targetKeyFingerprint: newPair.fingerprint,
    expectedAccessKeyVersion: 1,
    grant: expect.objectContaining({ targetDeviceId: newDeviceId }) as unknown,
  });
  const storedId = v.parse(recordSchema, (await currentDb().meta.get("deviceIdentity"))?.value);
  const createdBundleId = requireValue(useVault.getState().bundle).id;
  expect(
    await verifyDeviceGrantSignature({
      grant: v.parse(deviceKeyGrantSchema, approvedBody?.grant),
      userId: createdBundleId,
      approverPublicKey: String(storedId.signPublicKey),
      targetSignPublicKey: newPair.signPublicKey,
      targetEncryptPublicKey: newPair.encryptPublicKey,
    }),
  ).toBe(true);
  await rememberRevokedDevices(store, userId, [newDeviceId]);
  await expect(approveDevice(pendingTarget, request)).rejects.toThrow("失効");
  expect(approveServer.getApproveCalls()).toBe(1);
});

it("recovers a pending device after losing all devices and keeps independent passkey sessions on revoke", async () => {
  const recovery = generateRecoveryKey();
  const synced = await setupSyncedVault(recovery);
  const pendingDeviceId = crypto.randomUUID();
  let approved = false;
  let storedGrant: DeviceKeyGrant | undefined;

  const handlers = new Map<string, (init?: RequestInit) => Response>([
    ["/api/auth/login/verify", () => me()],
    ["/api/me", () => me()],
    [
      "/api/devices/recover/verify",
      () => {
        approved = true;
        return Response.json({ approved: true, revokedOtherDevices: true });
      },
    ],
    [
      "/api/devices/grant/self",
      (init) => {
        storedGrant = v.parse(deviceKeyGrantSchema, jsonBody(init).grant);
        return Response.json({ ok: true });
      },
    ],
    ["/api/keys", () => Response.json({ bundle: synced.bundle, version: 1 })],
    ["/api/workspaces", () => Response.json([])],
    ["/api/auth/reauth/verify", () => Response.json({ ok: true })],
    ["/api/auth/passkeys/other/revoke", () => Response.json({ ok: true, sessionEnded: false })],
  ]);
  const me = () =>
    Response.json({
      userId: synced.bundle.id,
      deviceId: pendingDeviceId,
      approved,
      hasRecoveryKey: true,
      hasGrant: Boolean(storedGrant),
    });

  stubOptionsAndHandlersFetch(handlers, () => ({ challenge: "ch-rec", deviceId: pendingDeviceId }));

  await connect("login");
  expect(useVault.getState().session?.approved).toBe(false);
  await recoverDevice(recovery, true);
  expect(useVault.getState()).toMatchObject({ phase: "open", session: { approved: true } });
  expect(storedGrant?.targetDeviceId).toBe(pendingDeviceId);

  await revokePasskey("other");
  expect(useVault.getState().phase).toBe("open");
});

it("rotates synced VAK with grants across remaining devices, registers legacy recovery pubkey, and rejects own workspace invite", async () => {
  const recovery = generateRecoveryKey();
  const synced = await setupSyncedVault(recovery);
  const dev1 = crypto.randomUUID();
  const dev2 = crypto.randomUUID();
  const pair2 = await generateDeviceKeyPair(dev2);
  let remoteBundle = synced.bundle;
  let remoteVersion = 1;
  const events: SyncEvent[] = [];
  let rotatePayload: Record<string, unknown> | undefined;
  let recoveryRegPayload: Record<string, unknown> | undefined;

  const listDevices = async () => {
    const stored1 = v.parse(recordSchema, (await currentDb().meta.get("deviceIdentity"))?.value);
    return Response.json([
      {
        id: dev1,
        name: "Dev 1",
        status: "approved",
        createdAt: 1,
        lastSeenAt: 1,
        signPublicKey: String(stored1.signPublicKey),
        encryptPublicKey: String(stored1.encryptPublicKey),
        keyFingerprint: String(stored1.fingerprint),
      },
      {
        id: dev2,
        name: "Dev 2",
        status: "approved",
        createdAt: 1,
        lastSeenAt: 1,
        signPublicKey: pair2.signPublicKey,
        encryptPublicKey: pair2.encryptPublicKey,
        keyFingerprint: pair2.fingerprint,
      },
    ]);
  };

  const routes = new Map<string, (init?: RequestInit) => Promise<Response> | Response>([
    [
      "/api/auth/register/verify",
      (init) => {
        remoteBundle = v.parse(keyBundleSchema, jsonBody(init).bundle);
        return Response.json({ userId: remoteBundle.id, deviceId: dev1, approved: true });
      },
    ],
    ["/api/auth/reauth/verify", () => Response.json({ ok: true })],
    [
      "/api/account/recovery-key/verify",
      (init) => {
        recoveryRegPayload = jsonBody(init);
        return Response.json({ ok: true });
      },
    ],
    ["/api/devices/grant/self", () => Response.json({ ok: true })],
    [
      "/api/me",
      () =>
        Response.json({
          userId: currentBundleIdOr(remoteBundle.id),
          deviceId: dev1,
          approved: true,
          hasRecoveryKey: true,
          hasGrant: true,
        }),
    ],
    ["/api/devices", listDevices],
    [
      "/api/workspaces/invitations/preview",
      () =>
        Response.json({
          id: crypto.randomUUID(),
          ownerId: useVault.getState().bundle?.id,
          metadata: null,
          keyVersion: 1,
          encryptedKey: { v: 1, iv: "A".repeat(16), data: "A".repeat(64) },
        }),
    ],
    ["/api/workspaces", () => Response.json([])],
  ]);

  stubRotateVakFetch({
    dev1,
    routes,
    events,
    getBundle: () => remoteBundle,
    setBundle: (next) => {
      remoteBundle = next;
    },
    getVersion: () => remoteVersion,
    bumpVersion: () => ++remoteVersion,
    onRotatePayload: (payload) => {
      rotatePayload = payload;
    },
  });

  await createSyncedVault(recovery);
  const currentBundle = requireValue(useVault.getState().bundle);
  await registerRecoveryKey(recovery);
  expect(recoveryRegPayload?.recoveryPublicKey).toBe(
    (await deriveRecoveryAuthKeyPair(recovery, currentBundle.id)).publicKey,
  );
  await saveDevicePin(currentDb(), currentBundle.id, devicePin(pair2));
  await rotate(currentBundle.vaults[0].id, recovery, await rotationRecipients());
  expect(rotatePayload?.nextAccessKeyVersion).toBe(2);
  const grants = v.parse(v.array(deviceKeyGrantSchema), rotatePayload?.grants);
  expect(grants.map((g) => g.targetDeviceId)).toStrictEqual([dev1, dev2]);
  await expect(
    joinWorkspace(`${crypto.randomUUID()}.${"A".repeat(43)}.${"B".repeat(43)}`),
  ).rejects.toThrow("あなたが所有するワークスペース");
  passkey.registration.mockResolvedValueOnce({ id: "spare-no-prf", clientExtensionResults: {} });
  expect(requireValue(grants.at(0)).accessKeyVersion).toBe(2);
  await addPasskey(undefined, "Hardware key");
});

it("rejects server-substituted target keys/fingerprints during device approval before calling /approve", async () => {
  const recovery = generateRecoveryKey();
  const approverId = crypto.randomUUID();
  const pendingId = crypto.randomUUID();
  const pendingPair = await generateDeviceKeyPair(pendingId);
  const attackerPair = await generateDeviceKeyPair(pendingId);
  const approveCalls: string[] = [];

  stubRegisterAndRecordApproveFetch(approverId, approveCalls);

  await createSyncedVault(recovery);
  const realCode = approvalRequestFor(pendingPair.fingerprint, pendingId);
  await expect(
    approveDevice(
      {
        id: pendingId,
        status: "pending",
        signPublicKey: pendingPair.signPublicKey,
        encryptPublicKey: attackerPair.encryptPublicKey,
        keyFingerprint: pendingPair.fingerprint,
      },
      realCode,
    ),
  ).rejects.toThrow("公開鍵と確認コードが一致しません");
  await expect(
    approveDevice(
      {
        id: pendingId,
        status: "pending",
        signPublicKey: attackerPair.signPublicKey,
        encryptPublicKey: pendingPair.encryptPublicKey,
        keyFingerprint: pendingPair.fingerprint,
      },
      realCode,
    ),
  ).rejects.toThrow("公開鍵と確認コードが一致しません");
  await expect(
    approveDevice(
      {
        id: pendingId,
        status: "pending",
        signPublicKey: attackerPair.signPublicKey,
        encryptPublicKey: attackerPair.encryptPublicKey,
        keyFingerprint: attackerPair.fingerprint,
      },
      realCode,
    ),
  ).rejects.toThrow("確認コードが一致しません");
  expect(approveCalls).toStrictEqual([]);
});

it("refuses approving a pending device from a non-passkeyAccess vault", async () => {
  const legacyStore = await openAccountStore(legacyBackup.bundle.id);
  registerAccount(legacyBackup.bundle.id, "local", true);
  await legacyStore.meta.put({ key: "bundle", value: legacyBackup.bundle });
  await openVault("BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc");
  const approverId = crypto.randomUUID();
  const pendingId = crypto.randomUUID();
  const pendingPair = await generateDeviceKeyPair(pendingId);
  const approveCalls: string[] = [];
  stubRecordApproveOnlyFetch(approveCalls);
  useVault.setState({
    session: {
      userId: requireValue(useVault.getState().bundle).id,
      deviceId: approverId,
      approved: true,
    },
  });
  await expect(
    approveDevice(
      {
        id: pendingId,
        status: "pending",
        signPublicKey: pendingPair.signPublicKey,
        encryptPublicKey: pendingPair.encryptPublicKey,
        keyFingerprint: pendingPair.fingerprint,
      },
      approvalRequestFor(pendingPair.fingerprint, pendingId),
    ),
  ).rejects.toThrow("パスキー解除へ移行してから");
  expect(approveCalls).toStrictEqual([]);
});

it("pins self-grant approver keys and rejects version/target/recovery spoofing on claim", async () => {
  const userId = crypto.randomUUID();
  const deviceId = crypto.randomUUID();
  const peerId = crypto.randomUUID();
  const pair = await generateDeviceKeyPair(deviceId);
  const attacker = await generateDeviceKeyPair(deviceId);
  const vakBytes = crypto.getRandomValues(new Uint8Array(32));

  const validSelfGrant = await wrapVaultAccessKeyForDevice({
    vakBytes,
    userId,
    approverDeviceId: deviceId,
    approverSignKey: pair.signPrivateKey,
    approverSignPublicKey: pair.signPublicKey,
    targetDeviceId: deviceId,
    targetSignPublicKey: pair.signPublicKey,
    targetEncryptPublicKey: pair.encryptPublicKey,
    accessKeyVersion: 1,
  });
  const forgedSelfGrant = await wrapVaultAccessKeyForDevice({
    vakBytes: new Uint8Array(32).fill(9),
    userId,
    approverDeviceId: deviceId,
    approverSignKey: attacker.signPrivateKey,
    approverSignPublicKey: attacker.signPublicKey,
    targetDeviceId: deviceId,
    targetSignPublicKey: pair.signPublicKey,
    targetEncryptPublicKey: pair.encryptPublicKey,
    accessKeyVersion: 1,
  });

  let claimResponse: Record<string, unknown> = {};
  let optsDeviceId = deviceId;
  stubGrantClaimFetch(
    () => optsDeviceId,
    () => claimResponse,
  );

  const claimStore = await openAccountStore(userId);

  // 1. Self-grant approver key substitution is rejected by local pinning.
  claimResponse = {
    grant: forgedSelfGrant,
    approverSignPublicKey: attacker.signPublicKey,
    recoveryPublicKey: null,
    targetSignPublicKey: pair.signPublicKey,
    targetEncryptPublicKey: pair.encryptPublicKey,
  };
  await expect(claimDeviceAccessKey(claimStore, pair, userId, 1)).rejects.toThrow(
    "鍵共有元の端末を直接照合",
  );

  // 2. Stale version replay rejected.
  claimResponse = {
    grant: validSelfGrant,
    approverSignPublicKey: pair.signPublicKey,
    recoveryPublicKey: null,
    targetSignPublicKey: pair.signPublicKey,
    targetEncryptPublicKey: pair.encryptPublicKey,
  };
  await expect(claimDeviceAccessKey(claimStore, pair, userId, 2)).rejects.toThrow("世代");

  // 3. Mismatched target keys or spoofed recovery approverDeviceId rejected.
  claimResponse = { ...claimResponse, targetEncryptPublicKey: attacker.encryptPublicKey };
  await expect(claimDeviceAccessKey(claimStore, pair, userId, 1)).rejects.toThrow(
    "鍵共有先が一致しません",
  );
  claimResponse = {
    grant: { ...validSelfGrant, approverKind: "recovery", approverDeviceId: peerId },
    approverSignPublicKey: null,
    recoveryPublicKey: "R".repeat(43),
    targetSignPublicKey: pair.signPublicKey,
    targetEncryptPublicKey: pair.encryptPublicKey,
  };
  await expect(claimDeviceAccessKey(claimStore, pair, userId, 1)).rejects.toThrow(
    "復旧キーで保管庫を解除",
  );

  // 4. Mismatched opts.deviceId rejected.
  optsDeviceId = peerId;
  await expect(claimDeviceAccessKey(claimStore, pair, userId, 1)).rejects.toThrow("この端末向け");

  vakBytes.fill(0);
});

it("requires a locally pinned rotation signer even when the passkey can unwrap the new VAK", async () => {
  const recovery = generateRecoveryKey();
  const id = "shared-prf";
  const credential = { id, key: (await prfPasskey(id)).key };
  const local = await setupSyncedVault(recovery, credential);
  const { bundle, vakBytes } = await rotateVaultWithNewAccessKey(
    local.bundle,
    local.bundle.vaults[0].id,
    recovery,
    credential,
  );
  const userId = bundle.id;
  local.keys.clear();
  local.vakBytes.fill(0);
  const signer = await generateDeviceKeyPair(crypto.randomUUID());
  const recipient = await generateDeviceKeyPair(crypto.randomUUID());
  const grant = await wrapVaultAccessKeyForDevice({
    vakBytes,
    userId,
    approverDeviceId: signer.deviceId,
    approverSignKey: signer.signPrivateKey,
    approverSignPublicKey: signer.signPublicKey,
    targetDeviceId: recipient.deviceId,
    targetSignPublicKey: recipient.signPublicKey,
    targetEncryptPublicKey: recipient.encryptPublicKey,
    accessKeyVersion: 2,
  });
  let approverSignPublicKey = signer.signPublicKey;
  stubGrantClaimFetch(
    () => recipient.deviceId,
    () => ({
      grant,
      approverSignPublicKey,
      recoveryPublicKey: null,
      targetSignPublicKey: recipient.signPublicKey,
      targetEncryptPublicKey: recipient.encryptPublicKey,
    }),
  );
  const store = await openAccountStore(userId);
  registerAccount(userId, "cloud", true);
  await store.meta.put({ key: "deviceIdentity", value: recipient });
  const session = { userId, deviceId: recipient.deviceId, approved: true, hasGrant: true };
  const claim = () =>
    unwrapWithPrfOrGrant({
      store,
      target: bundle,
      credential,
      session,
      localBundle: local.bundle,
    });
  await expect(claim()).rejects.toThrow("鍵共有元の端末を直接照合");
  await saveDevicePin(store, userId, devicePin(signer));
  const opened = requireValue(await claim());
  expect(opened).toStrictEqual(vakBytes);
  opened.fill(0);
  vakBytes.fill(0);

  approverSignPublicKey = recipient.signPublicKey;
  await expect(claim()).rejects.toThrow("鍵共有元の端末を直接照合");
  approverSignPublicKey = signer.signPublicKey;
  await rememberRevokedDevices(store, userId, [signer.deviceId]);
  await expect(claim()).rejects.toThrow("失効済みの端末から鍵共有を受け取れません");
});

async function prfPasskey(id: string) {
  const first = crypto.getRandomValues(new Uint8Array(32));
  const key = await derivePasskeyKey(first, id);
  return {
    key,
    assertion: { id, clientExtensionResults: { prf: { results: { first: first.buffer } } } },
  };
}

type CloudStubState = {
  bundle: KeyBundle;
  version: number;
  devices: Record<string, unknown>[];
  grants: Map<string, DeviceKeyGrant>;
  events: SyncEvent[];
  workspaces: Workspace[];
  files: Map<string, unknown>;
  activeDeviceId: string;
  nextKeysPostError?: Response;
  nextSyncError?: Error;
};

function stubSyncPost(state: CloudStubState, init?: RequestInit) {
  if (state.nextSyncError) {
    const err = state.nextSyncError;
    state.nextSyncError = undefined;
    throw err;
  }
  const mutation = v.parse(mutationSchema, jsonBody(init));
  const vault = state.bundle.vaults[0];
  if (mutation.item.vaultId === vault.id && mutation.item.keyVersion !== vault.keyVersion) {
    return Response.json({ error: "KEY_REFRESH_REQUIRED" }, { status: 422 });
  }
  const latest = state.events.toReversed().find((e) => e.item.id === mutation.item.id);
  if (latest && mutation.baseVersion !== latest.version) {
    return Response.json({ item: latest.item, version: latest.version }, { status: 409 });
  }
  const event: SyncEvent = {
    item: mutation.item,
    mutationId: mutation.id,
    version: mutation.baseVersion + 1,
    cursor: state.events.length + 1,
  };
  state.events.push(event);
  return Response.json(event);
}

function stubFiles(state: CloudStubState, path: string, init?: RequestInit) {
  const id = path.slice("/api/files/".length);
  if (init?.method !== "PUT") {
    const stored = state.files.get(id);
    return stored ? Response.json(stored) : Response.json({ error: "NOT_FOUND" }, { status: 404 });
  }
  const body = v.parse(recordSchema, jsonBody(init));
  const vault = state.bundle.vaults[0];
  if (body.vaultId === vault.id && Number(body.keyVersion) !== vault.keyVersion) {
    return Response.json({ error: "KEY_REFRESH_REQUIRED" }, { status: 422 });
  }
  state.files.set(id, body);
  return Response.json({ id });
}

function stubKeysPost(state: CloudStubState, init?: RequestInit) {
  if (state.nextKeysPostError) {
    const res = state.nextKeysPostError;
    state.nextKeysPostError = undefined;
    return res;
  }
  const body = jsonBody(init);
  if (Number(body.baseVersion) !== state.version) {
    return Response.json({ error: "KEY_CONFLICT" }, { status: 409 });
  }
  state.bundle = v.parse(keyBundleSchema, body.bundle);
  state.version++;
  for (const grant of v.parse(v.array(deviceKeyGrantSchema), body.grants ?? [])) {
    state.grants.set(grant.targetDeviceId, grant);
  }
  return Response.json({ version: state.version });
}

function stubKeysFence(state: CloudStubState, init?: RequestInit) {
  const { baseVersion } = v.parse(keysFenceSchema, jsonBody(init));
  if (state.version === baseVersion) state.version++;
  return Response.json({ bundle: state.bundle, version: state.version });
}

function stubWorkspaces(state: CloudStubState, init?: RequestInit) {
  if (init?.method !== "POST") return Response.json(state.workspaces);
  const w = jsonBody(init);
  state.workspaces.push(
    v.parse(workspaceSchema, {
      ...w,
      keyVersion: 1,
      role: "editor",
      access: v.parse(workspaceAccessSchema, w.access),
    }),
  );
  return Response.json(state.workspaces.at(-1), { status: 201 });
}

function stubRegisterVerify(state: CloudStubState, init?: RequestInit) {
  state.bundle = v.parse(keyBundleSchema, jsonBody(init).bundle);
  const grant = jsonBody(init).deviceGrant;
  if (grant) state.grants.set(state.activeDeviceId, v.parse(deviceKeyGrantSchema, grant));
  return Response.json({
    userId: state.bundle.id,
    deviceId: state.activeDeviceId,
    approved: true,
  });
}

function stubWorkspaceRename(state: CloudStubState, path: string, init?: RequestInit) {
  const id = path.slice("/api/workspaces/".length);
  const metadata = v.parse(envelopeSchema, jsonBody(init).metadata);
  const existing = state.workspaces.some((w) => w.id === id);
  state.workspaces = existing
    ? state.workspaces.map((w) => (w.id === id ? { ...w, metadata } : w))
    : [...state.workspaces, { id, ownerId: state.bundle.id, metadata }];
  return Response.json({ ok: true });
}

function stubSyncPull(state: CloudStubState, path: string) {
  const workspace = new URL(path, "http://localhost").searchParams.get("workspace");
  const vaultId = workspace ?? state.bundle.vaults[0].id;
  return syncPullResponse(
    path,
    state.events.filter((e) => e.item.vaultId === vaultId),
  );
}

function stubDynamicRoute(
  state: CloudStubState,
  path: string,
  init: RequestInit | undefined,
  routes: Map<string, (init?: RequestInit) => Response | Promise<Response>>,
) {
  if (path.endsWith("/options")) return Response.json(regOptions(state.activeDeviceId));
  if (path.startsWith("/api/files/")) return stubFiles(state, path, init);
  if (path.startsWith(`/api/workspaces/${state.bundle.vaults[0].id}`) && init?.method === "PUT") {
    return stubWorkspaceRename(state, path, init);
  }
  return routes.get(path)?.(init) ?? stubSyncPull(state, path);
}

function createCloudStub(state: CloudStubState) {
  const routes = new Map<string, (init?: RequestInit) => Response | Promise<Response>>([
    ["/api/auth/register/verify", (init) => stubRegisterVerify(state, init)],
    ["/api/auth/reauth/verify", () => Response.json({ ok: true })],
    [
      "/api/keys",
      (init) =>
        init?.method === "POST"
          ? stubKeysPost(state, init)
          : Response.json({ bundle: state.bundle, version: state.version }),
    ],
    ["/api/keys/fence", (init) => stubKeysFence(state, init)],
    ["/api/sync", (init) => stubSyncPost(state, init)],
    ["/api/devices", () => Response.json(state.devices)],
    [
      "/api/devices/grant/claim",
      () => {
        const approver = state.devices[0];
        const target = requireValue(state.devices.find((d) => d.id === state.activeDeviceId));
        return Response.json({
          grant: requireValue(state.grants.get(state.activeDeviceId)),
          approverSignPublicKey: String(approver.signPublicKey),
          recoveryPublicKey: null,
          targetSignPublicKey: String(target.signPublicKey),
          targetEncryptPublicKey: String(target.encryptPublicKey),
        });
      },
    ],
    [
      "/api/auth/login/verify",
      () =>
        Response.json({ userId: state.bundle.id, deviceId: state.activeDeviceId, approved: true }),
    ],
    [
      "/api/me",
      () =>
        Response.json({ userId: state.bundle.id, deviceId: state.activeDeviceId, approved: true }),
    ],
    ["/api/workspaces", (init) => stubWorkspaces(state, init)],
  ]);
  return vi.fn(async (path: string, init?: RequestInit): Promise<Response> =>
    path.startsWith("blob:")
      ? nativeFetch(path, init)
      : stubDynamicRoute(state, path, init, routes),
  );
}

function emptyCloudState(dev1: string): CloudStubState {
  const placeholder = { v: 1 as const, iv: "A".repeat(16), data: "A".repeat(64) };
  return {
    bundle: v.parse(keyBundleSchema, {
      v: 1,
      id: crypto.randomUUID(),
      kdf: null,
      vaults: [
        {
          id: crypto.randomUUID(),
          kind: "notes",
          keyVersion: 1,
          previous: [],
          master: placeholder,
          recovery: placeholder,
        },
      ],
      passkeyAccess: { v: 1, keyVersion: 1, recovery: placeholder, credentials: [] },
    }),
    version: 1,
    devices: [],
    grants: new Map(),
    events: [],
    workspaces: [],
    files: new Map(),
    activeDeviceId: dev1,
  };
}

function deviceRow(
  id: string,
  name: string,
  status: "approved" | "revoked",
  keys: { signPublicKey: string; encryptPublicKey: string; fingerprint: string },
) {
  return {
    id,
    name,
    status,
    createdAt: 1,
    lastSeenAt: 1,
    signPublicKey: keys.signPublicKey,
    encryptPublicKey: keys.encryptPublicKey,
    keyFingerprint: keys.fingerprint,
  };
}

async function createOfflineDevice2Snapshot(params: {
  v1Bundle: KeyBundle;
  recovery: string;
  pageA: Item;
  v1Att1Id: string;
  pair2: Awaited<ReturnType<typeof generateDeviceKeyPair>>;
  pair1: Awaited<ReturnType<typeof generateDeviceKeyPair>>;
  workspaces: Workspace[];
}) {
  const { v1Bundle, recovery, pageA, v1Att1Id, pair2, pair1, workspaces } = params;
  const personalVaultId = v1Bundle.vaults[0].id;
  const vak = await unwrapAccessKeyWithRecovery(v1Bundle, recovery);
  const v1Keys = await unlockWithAccessKey(v1Bundle, vak);
  vak.fill(0);
  try {
    const v1Key = requireValue(v1Keys.get(personalVaultId));
    const baseRow = requireValue(await currentDb().items.get(pageA.id));
    const baseRaw = await decryptItem(v1Key, baseRow.item);
    const baseValue = v.parse(itemSchema, baseRaw);
    const doc = loadPage(baseRaw, baseRow.item.revisionId);
    editPage(doc, { ...baseValue, tags: ["dev2-offline"] }, baseValue);
    const encryptedOffline = await encryptPage(
      v1Key,
      { vaultId: personalVaultId, keyVersion: 1, id: pageA.id, deleted: false },
      snapshotPage(doc),
    );
    doc.doc.destroy();
    const offlineAtt = await encryptAttachment(
      v1Key,
      personalVaultId,
      1,
      new Uint8Array([9, 8, 7]),
    );
    const v1Att1 = requireValue(await currentDb().attachments.get(v1Att1Id));
    await resetToSetup();
    const v2Store = await openAccountStore(v1Bundle.id);
    registerAccount(v1Bundle.id, "cloud", true);
    await v2Store.meta.put({ key: "bundle", value: v1Bundle });
    await v2Store.meta.put({ key: "userId", value: v1Bundle.id });
    await v2Store.meta.put({ key: "keyVersion", value: 1 });
    await v2Store.meta.put({ key: "deviceIdentity", value: pair2 });
    await saveDevicePin(v2Store, v1Bundle.id, devicePin(pair1));
    await currentDb().meta.put({ key: "workspaces", value: workspaces });
    await currentDb().items.put({
      id: pageA.id,
      item: encryptedOffline,
      version: baseRow.version,
      localOrder: baseRow.localOrder,
    });
    await currentDb().queue.put({
      id: encryptedOffline.revisionId,
      baseVersion: baseRow.version,
      item: encryptedOffline,
    });
    await currentDb().attachments.put(v1Att1);
    await currentDb().attachments.put({ id: offlineAtt.id, asset: offlineAtt, uploaded: 0 });
    return { v1Row: baseRow, offlineAttId: offlineAtt.id };
  } finally {
    v1Keys.clear();
  }
}

async function syncStrandedAttachmentFromWorkspace(
  state: CloudStubState,
  recovery: string,
  sharedWsId: string,
  personalVaultId: string,
) {
  await switchWorkspace(sharedWsId);
  const vak = await unwrapAccessKeyWithRecovery(state.bundle, recovery);
  const extraKeys = await unlockWithAccessKey(state.bundle, vak);
  vak.fill(0);
  const stranded = await encryptAttachment(
    itemKey(extraKeys, { vaultId: personalVaultId, keyVersion: 1 }),
    personalVaultId,
    1,
    new Uint8Array([4, 4, 4]),
  );
  extraKeys.clear();
  await currentDb().attachments.put({ id: stranded.id, asset: stranded, uploaded: 0 });
  await syncNow();
  expect((await currentDb().attachments.get(stranded.id))?.uploaded).toBe(1);
  expect((await currentDb().attachments.get(stranded.id))?.asset.keyVersion).toBe(2);
}

async function verifyDevice2CatchUp(params: {
  state: CloudStubState;
  dev2: string;
  v1Bundle: KeyBundle;
  recovery: string;
  pageA: Item;
  att1Ref: string;
  att2Ref: string;
  offlineAttId: string;
}) {
  const { state, dev2, v1Bundle, recovery, pageA, att1Ref, att2Ref, offlineAttId } = params;
  state.activeDeviceId = dev2;
  useVault.setState({ session: { userId: v1Bundle.id, deviceId: dev2, approved: true } });
  await openVault(recovery);
  await syncNow();
  expect(useVault.getState().phase).toBe("locked");
  expect(await currentDb().queue.count()).toBe(1);

  const prf2NotInV2 = await prfPasskey("cred-dev2-not-in-v2");
  passkey.authentication.mockResolvedValueOnce(prf2NotInV2.assertion);
  await connect("login");
  expect(useVault.getState().phase).toBe("open");
  await syncNow();

  expect(await currentDb().queue.count()).toBe(0);
  expect(await currentDb().conflicts.count()).toBe(0);
  expect((await currentDb().items.get(pageA.id))?.item.keyVersion).toBe(2);
  expect((await currentDb().attachments.get(offlineAttId))?.uploaded).toBe(1);
  expect((await currentDb().attachments.get(offlineAttId))?.asset.keyVersion).toBe(2);
  expect(await (await fetch(await attachmentUrl(att1Ref))).text()).toBe("v1-uploaded");
  expect(await (await fetch(await attachmentUrl(att2Ref))).text()).toBe("v1-pending");
  expect(
    await (await fetch(await attachmentUrl(`veylo-file:${offlineAttId}`))).arrayBuffer(),
  ).toStrictEqual(new Uint8Array([9, 8, 7]).buffer);
  const syncedPage = requireValue(useVault.getState().items.find((i) => i.id === pageA.id));
  const blocksText = JSON.stringify(syncedPage.blocks);
  expect(blocksText).toContain("Dev1 after rotate");
  expect(syncedPage.tags).toContain("dev2-offline");
}

function failBundleSave(_changes: unknown, key: unknown) {
  if (key === "bundle") throw new DOMException("disk full", "QuotaExceededError");
}

it("stops rotation before wrapping grants when the approved device list differs from the local confirmation", async () => {
  const dev1 = crypto.randomUUID();
  const dev2 = crypto.randomUUID();
  const peer = await generateDeviceKeyPair(dev2);
  const differentPeer = await generateDeviceKeyPair(dev2);
  const recovery = generateRecoveryKey();
  const state = emptyCloudState(dev1);
  const fetchStub = createCloudStub(state);
  vi.stubGlobal("fetch", fetchStub);
  await createSyncedVault(recovery);
  const self = deviceRow(
    dev1,
    "Dev1",
    "approved",
    requireValue(await loadDeviceIdentity(currentDb())),
  );
  const approvedPeer = deviceRow(dev2, "Dev2", "approved", peer);
  state.devices = [self, approvedPeer];
  const vaultId = state.bundle.vaults[0].id;
  const deriveBits = vi.spyOn(crypto.subtle, "deriveBits");
  const rejected = async (confirmation?: RotationRecipients) => {
    deriveBits.mockClear();
    fetchStub.mockClear();
    await expect(rotate(vaultId, recovery, await resolveRecipients(confirmation))).rejects.toThrow(
      "配布先が一致しません",
    );
    expect(calledEcdhDeriveBits(deriveBits)).toBe(false);
    expect(calledKeysPost(fetchStub)).toBe(false);
    expect((await currentDb().bundle())?.passkeyAccess?.keyVersion).toBe(1);
    await openVault(recovery);
  };

  await expect(rotate(vaultId, recovery)).rejects.toThrow("配布先を確認してください");
  await rejected();
  const beforePin = await rotationRecipients();
  await saveDevicePin(currentDb(), state.bundle.id, devicePin(peer));
  await rejected(beforePin);
  for (const devices of [
    [self, deviceRow(dev2, "Dev2", "approved", differentPeer)],
    [self, approvedPeer, approvedPeer],
    [self],
    [self, deviceRow(dev2, "Dev2", "revoked", peer)],
    [self, approvedPeer],
  ]) {
    state.devices = devices;
    await rejected();
  }
  expect((await loadDeviceTrust(currentDb(), state.bundle.id)).revoked).toStrictEqual([dev2]);
});

it("asks the user to revoke devices when the current recipient count exceeds the grant limit", async () => {
  const deviceId = crypto.randomUUID();
  const recovery = generateRecoveryKey();
  const state = emptyCloudState(deviceId);
  const fetchStub = createCloudStub(state);
  vi.stubGlobal("fetch", fetchStub);
  await createSyncedVault(recovery);
  const identity = requireValue(await loadDeviceIdentity(currentDb()));
  const peers = await Promise.all(
    Array.from({ length: 64 }, () => generateDeviceKeyPair(crypto.randomUUID())),
  );
  state.devices = [
    deviceRow(deviceId, "This device", "approved", identity),
    ...peers.map((peer) => deviceRow(peer.deviceId, "Other device", "approved", peer)),
  ];
  const confirmation = await rotationRecipients();
  const bundle = structuredClone(state.bundle);
  const grants = new Map(state.grants);
  const deriveBits = vi.spyOn(crypto.subtle, "deriveBits");
  fetchStub.mockClear();

  await expect(rotate(bundle.vaults[0].id, recovery, confirmation)).rejects.toThrow(
    "鍵を配布できる承認済み端末は64台までです。「アカウントと端末」で不要な端末を失効し、配布先を確認し直してください",
  );
  expect(calledEcdhDeriveBits(deriveBits)).toBe(false);
  expect(calledKeysPost(fetchStub)).toBe(false);
  expect(await currentDb().bundle()).toStrictEqual(bundle);
  expect(state.bundle).toStrictEqual(bundle);
  expect(state.version).toBe(1);
  expect(state.grants).toStrictEqual(grants);
});

it("resolves a failed approval rejected by another device without trusting a hidden recipient", async () => {
  const dev1 = crypto.randomUUID();
  const dev2 = crypto.randomUUID();
  const peer = await generateDeviceKeyPair(dev2);
  const recovery = generateRecoveryKey();
  const state = emptyCloudState(dev1);
  const cloud = createCloudStub(state);
  let rejected = false;
  stubApproveConflictRejectFetch(state, cloud, dev2, () => {
    rejected = true;
  });
  const prf = await prfPasskey("registration-response");
  passkey.authentication.mockResolvedValue(prf.assertion);
  await createSyncedVault(recovery);
  const self = deviceRow(
    dev1,
    "Dev1",
    "approved",
    requireValue(await loadDeviceIdentity(currentDb())),
  );
  const target = { ...deviceRow(dev2, "Dev2", "approved", peer), status: "pending" as const };
  state.devices = [self, target];
  const request = approvalRequestFor(peer.fingerprint, dev2);
  await expect(approveDevice(target, request)).rejects.toThrow(
    expect.objectContaining({ code: "DEVICE_APPROVAL_CONFLICT" }),
  );
  expect((await loadDeviceTrust(currentDb(), state.bundle.id)).pins).toStrictEqual([]);
  state.devices = [self];
  await expect(rotationRecipients()).rejects.toThrow("未確定の端末承認");
  state.devices = [self, { ...target, status: "rejected" }];
  await rejectDevice(dev2, true);
  expect(rejected).toBe(false);
  const trust = await loadDeviceTrust(currentDb(), state.bundle.id);
  expect(trust.pendingPins).toBeUndefined();
  expect(trust.revoked).toContain(dev2);
  const vaultId = state.bundle.vaults[0].id;
  await rotate(vaultId, recovery, await rotationRecipients());
  expect(state.bundle.passkeyAccess?.keyVersion).toBe(2);
  expect(state.grants.has(dev2)).toBe(false);
});

it("rotates synced VAK+VMK across devices, upgrades attachments/outbox, and opens Device 2 via grant fallback", async () => {
  const dev1 = crypto.randomUUID();
  const dev2 = crypto.randomUUID();
  const dev3Revoked = crypto.randomUUID();
  const pair2 = await generateDeviceKeyPair(dev2);
  const pair3 = await generateDeviceKeyPair(dev3Revoked);
  const recovery = generateRecoveryKey();
  const state = emptyCloudState(dev1);
  vi.stubGlobal("fetch", createCloudStub(state));

  const prf1 = await prfPasskey("registration-response");
  passkey.authentication.mockResolvedValue(prf1.assertion);
  await createSyncedVault(recovery);
  const pair1 = requireValue(await loadDeviceIdentity(currentDb()));
  state.devices = [
    deviceRow(dev1, "Dev1", "approved", pair1),
    deviceRow(dev2, "Dev2", "approved", pair2),
    deviceRow(dev3Revoked, "Dev3", "revoked", pair3),
  ];
  await saveDevicePin(currentDb(), state.bundle.id, devicePin(pair2));

  const pageA = { ...createItem(), title: "Shared Secret v1" };
  await save(pageA);
  const att1Ref = await uploadAttachment(new File(["v1-uploaded"], "a1.bin"), pageA);
  await syncNow();
  const att1Id = att1Ref.slice("veylo-file:".length);
  const v1Bundle = state.bundle;
  const v1BaseItem = requireValue(await currentDb().items.get(pageA.id));

  await renameWorkspace("Personal Renamed");
  await createWorkspace("Team Shared");
  const sharedWsId = requireValue(state.workspaces.find((w) => w.access)).id;
  const personalVaultId = state.bundle.vaults[0].id;
  await switchWorkspace(personalVaultId);
  await syncNow();
  const att2Ref = await uploadAttachment(new File(["v1-pending"], "a2.bin"), pageA);

  await rotate(personalVaultId, recovery, await rotationRecipients());
  expect(state.grants.get(dev1)?.accessKeyVersion).toBe(2);
  expect(state.grants.get(dev2)?.accessKeyVersion).toBe(2);
  expect(state.grants.has(dev3Revoked)).toBe(false);

  await save({ ...pageA, blocks: [{ type: "paragraph", content: "Dev1 after rotate" }] });
  await syncNow();

  const att2Id = att2Ref.slice("veylo-file:".length);
  expect((await currentDb().attachments.get(att2Id))?.asset.keyVersion).toBe(2);
  expect(await (await fetch(await attachmentUrl(att1Ref))).text()).toBe("v1-uploaded");
  expect(await (await fetch(await attachmentUrl(att2Ref))).text()).toBe("v1-pending");
  expect(
    requireValue(useVault.getState().workspaces.find((w) => w.id === personalVaultId)).name,
  ).toBe("Personal Renamed");
  expect((await history(pageA.id)).items.length).toBeGreaterThanOrEqual(2);
  await verifyBackup(JSON.parse((await backup(recovery)).text), recovery);

  await syncStrandedAttachmentFromWorkspace(state, recovery, sharedWsId, personalVaultId);

  await currentDb().items.put(v1BaseItem);
  const { offlineAttId } = await createOfflineDevice2Snapshot({
    v1Bundle,
    recovery,
    pageA,
    v1Att1Id: att1Id,
    pair2,
    pair1,
    workspaces: state.workspaces,
  });
  await verifyDevice2CatchUp({
    state,
    dev2,
    v1Bundle,
    recovery,
    pageA,
    att1Ref,
    att2Ref,
    offlineAttId,
  });
});

it("recovers from interrupted rotations, 409 conflicts, in-flight sync, and catches up across double rotation", async () => {
  const dev1 = crypto.randomUUID();
  const dev2 = crypto.randomUUID();
  const pair2 = await generateDeviceKeyPair(dev2);
  const recovery = generateRecoveryKey();
  const state = emptyCloudState(dev1);
  vi.stubGlobal("fetch", createCloudStub(state));

  const prf1 = await prfPasskey("registration-response");
  passkey.authentication.mockResolvedValue(prf1.assertion);
  await createSyncedVault(recovery);
  const pair1 = requireValue(await loadDeviceIdentity(currentDb()));
  state.devices = [
    deviceRow(dev1, "Dev1", "approved", pair1),
    deviceRow(dev2, "Dev2", "approved", pair2),
  ];
  await saveDevicePin(currentDb(), state.bundle.id, devicePin(pair2));

  const vaultId = state.bundle.vaults[0].id;
  const note = { ...createItem(), title: "Resilience Note" };
  await save(note);
  await syncNow();
  const dev2V1Bundle = state.bundle;

  // 1. Offline rotation must be refused on a restored passkeyAccess bundle even without userId/keyVersion meta
  await currentDb().meta.delete("userId");
  await currentDb().meta.delete("keyVersion");
  useVault.setState({ session: null });
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  await expect(rotate(vaultId, recovery)).rejects.toThrow("オンライン");
  expect((await currentDb().bundle())?.vaults[0].keyVersion).toBe(1);
  vi.restoreAllMocks();
  vi.stubGlobal("fetch", createCloudStub(state));
  await currentDb().meta.put({ key: "userId", value: state.bundle.id });
  await currentDb().meta.put({ key: "keyVersion", value: 1 });
  useVault.setState({ session: { userId: state.bundle.id, deviceId: dev1, approved: true } });

  // 2. 409 KEY_CONFLICT during rotate leaves local bundle at v1 and unlocks retry
  const versionBeforeConflict = state.version;
  state.nextKeysPostError = Response.json({ error: "KEY_CONFLICT" }, { status: 409 });
  await expect(rotate(vaultId, recovery, await rotationRecipients())).rejects.toMatchObject({
    status: 409,
  });
  expect((await currentDb().bundle())?.vaults[0].keyVersion).toBe(1);
  await openVault(recovery);
  expect(state.version).toBe(versionBeforeConflict + 1);
  expect(state.bundle).toStrictEqual(dev2V1Bundle);
  expect((await currentDb().meta.get("keyVersion"))?.value).toBe(state.version);

  // 3. Local saveKeyBundle failure after server commits v2 leaves local at v1, then connect("login") recovers
  const meta = currentDb().meta;
  meta.hook("updating", failBundleSave);
  try {
    await expect(rotate(vaultId, recovery, await rotationRecipients())).rejects.toThrow(
      "disk full",
    );
  } finally {
    meta.hook("updating").unsubscribe(failBundleSave);
  }
  expect((await currentDb().bundle())?.vaults[0].keyVersion).toBe(1);
  expect(state.bundle.vaults[0].keyVersion).toBe(2);
  await connect("login");
  expect((await currentDb().bundle())?.vaults[0].keyVersion).toBe(2);

  // 4. A later sync failure keeps the committed rotation and v3 outbox for retry.
  const revocationRotation = { userId: state.bundle.id, deviceId: dev1 };
  useVault.setState({ revocationRotation });
  state.nextSyncError = new TypeError("sync interrupted");
  await expect(rotate(vaultId, recovery, await rotationRecipients())).rejects.toThrow(
    "sync interrupted",
  );
  expect((await currentDb().bundle())?.vaults[0].keyVersion).toBe(3);
  expect((await currentDb().queue.toArray())[0]?.item.keyVersion).toBe(3);
  expect(useVault.getState().revocationRotation).toStrictEqual({
    ...revocationRotation,
    notesKeyVersion: 3,
  });
  await openVault(recovery);
  await syncNow();
  expect(await currentDb().queue.count()).toBe(0);

  // 5. Device 2 catching up directly from v1 to v3 across double rotation
  await resetToSetup();
  const dev2Store = await openAccountStore(dev2V1Bundle.id);
  registerAccount(dev2V1Bundle.id, "cloud", true);
  await dev2Store.meta.put({ key: "bundle", value: dev2V1Bundle });
  await dev2Store.meta.put({ key: "userId", value: dev2V1Bundle.id });
  await dev2Store.meta.put({ key: "keyVersion", value: 1 });
  await dev2Store.meta.put({ key: "deviceIdentity", value: pair2 });
  await saveDevicePin(dev2Store, state.bundle.id, devicePin(pair1));
  state.activeDeviceId = dev2;
  passkey.authentication.mockResolvedValueOnce((await prfPasskey("cred-dev2")).assertion);
  await connect("login");
  expect(useVault.getState().phase).toBe("open");
  expect((await currentDb().bundle())?.vaults[0].keyVersion).toBe(3);
  await syncNow();
  expect(useVault.getState().items.some((i) => i.id === note.id)).toBe(true);

  // 6. In-flight syncDone waits cleanly before rotate() proceeds
  let releaseSync!: () => void;
  const blockedSync = new Promise<void>((resolve) => {
    releaseSync = resolve;
  });
  const baseFetch = createCloudStub(state);
  const syncGate = stubBlockedSyncBeforeRotateFetch(baseFetch, blockedSync);
  const inFlight = syncNow();
  await expect.poll(() => syncGate.hasPullStarted()).toBe(true);
  const pendingRotate = rotate(vaultId, recovery, await rotationRecipients());
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(syncGate.getRotateCallsBeforeSyncEnds()).toBe(0);
  releaseSync();
  await Promise.all([inFlight, pendingRotate]);
  expect(syncGate.getRotateCallsBeforeSyncEnds()).toBe(0);
  expect((await currentDb().bundle())?.vaults[0].keyVersion).toBe(4);
});

it("rejects accessKeyVersion rollback and stale-generation DeviceKeyGrant replay", async () => {
  const recovery = generateRecoveryKey();
  const dev1 = crypto.randomUUID();
  const pair1 = await generateDeviceKeyPair(dev1);
  const synced = await setupSyncedVault(recovery);
  const v1Grant = await wrapVaultAccessKeyForDevice({
    vakBytes: synced.vakBytes,
    userId: synced.bundle.id,
    approverDeviceId: dev1,
    approverSignKey: pair1.signPrivateKey,
    approverSignPublicKey: pair1.signPublicKey,
    targetDeviceId: dev1,
    targetSignPublicKey: pair1.signPublicKey,
    targetEncryptPublicKey: pair1.encryptPublicKey,
    accessKeyVersion: 1,
  });
  synced.vakBytes.fill(0);
  synced.keys.clear();

  const v2 = await (
    await import("@veylo/crypto")
  ).rotateVaultWithNewAccessKey(synced.bundle, synced.bundle.vaults[0].id, recovery);
  v2.vakBytes.fill(0);
  const rolledBackAkv = v.parse(keyBundleSchema, {
    ...v2.bundle,
    passkeyAccess: { ...requireValue(v2.bundle.passkeyAccess), keyVersion: 1 },
  });

  const v2Store = await openAccountStore(v2.bundle.id);
  registerAccount(v2.bundle.id, "cloud", true);
  await v2Store.meta.put({ key: "bundle", value: v2.bundle });
  await v2Store.meta.put({ key: "userId", value: v2.bundle.id });
  await v2Store.meta.put({ key: "keyVersion", value: 2 });
  await v2Store.meta.put({ key: "deviceIdentity", value: pair1 });
  useVault.setState({
    bundle: v2.bundle,
    phase: "open",
    session: { userId: v2.bundle.id, deviceId: dev1, approved: true },
  });

  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ bundle: rolledBackAkv, version: 3 })),
  );
  await expect(connectKeys()).rejects.toThrow("巻き戻し");
  expect((await currentDb().bundle())?.passkeyAccess?.keyVersion).toBe(2);

  // Stale v1 grant offered for v2 bundle must be rejected during connect("login")
  await lockVault();
  await currentDb().meta.put({ key: "bundle", value: synced.bundle });
  await currentDb().meta.put({ key: "keyVersion", value: 1 });
  stubStaleGrantLoginFetch({ dev1, userId: synced.bundle.id, v2Bundle: v2.bundle, v1Grant, pair1 });
  passkey.authentication.mockResolvedValueOnce((await prfPasskey("other-prf")).assertion);
  await expect(connect("login")).rejects.toThrow("世代");
  expect(useVault.getState().phase).toBe("locked");
  expect((await currentDb().bundle())?.passkeyAccess?.keyVersion).toBe(1);
});

async function makeEncryptedSyncedNote(bundle: KeyBundle, vakBytes: Uint8Array, title: string) {
  const keys = await unlockWithAccessKey(bundle, vakBytes);
  const vault = bundle.vaults[0];
  const item = { ...createItem(), title };
  const doc = loadPage(item, item.id);
  const encrypted = await encryptPage(
    requireValue(keys.get(vault.id)),
    { vaultId: vault.id, keyVersion: vault.keyVersion, id: item.id, deleted: false },
    snapshotPage(doc),
  );
  doc.doc.destroy();
  keys.clear();
  return { item, encrypted };
}

it("retries REAUTH_REQUIRED on recoverDevice, commits deviceIdentity, pulls notes, and persists self-grant after interrupted recovery", async () => {
  const recovery = generateRecoveryKey();
  const synced = await setupSyncedVault(recovery);
  const { item: remoteNote, encrypted } = await makeEncryptedSyncedNote(
    synced.bundle,
    synced.vakBytes,
    "Recovery Synced Note",
  );
  synced.vakBytes.fill(0);
  synced.keys.clear();

  const initialDevId = crypto.randomUUID();
  const replacementDevId = crypto.randomUUID();
  let activeDevId = initialDevId;
  let approved = false;
  let storedGrant: DeviceKeyGrant | undefined;
  let lastVerifyPayload: Record<string, unknown> | undefined;
  const events: SyncEvent[] = [
    { item: encrypted, mutationId: encrypted.revisionId, version: 1, cursor: 1 },
  ];

  const meResponse = () =>
    Response.json({
      userId: synced.bundle.id,
      deviceId: activeDevId,
      approved,
      deviceKeyEnrolled: true,
      hasGrant: Boolean(storedGrant),
      hasRecoveryKey: true,
    });

  const handlers = new Map<string, (init?: RequestInit) => Response>([
    ["/api/auth/login/verify", () => meResponse()],
    [
      "/api/auth/reauth/options",
      () => Response.json({ challenge: "reauth-ch", deviceId: activeDevId }),
    ],
    ["/api/auth/reauth/verify", () => Response.json({ ok: true })],
    ["/api/me", () => meResponse()],
    [
      "/api/devices/recover/options",
      createOnce403RecoverOptionsHandler(
        () => activeDevId,
        () => {
          activeDevId = replacementDevId;
        },
      ),
    ],
    [
      "/api/devices/recover/verify",
      (init) => {
        lastVerifyPayload = jsonBody(init);
        approved = true;
        return Response.json({
          approved: true,
          revokedOtherDevices: Boolean(lastVerifyPayload.revokeOtherDevices),
        });
      },
    ],
    [
      "/api/devices/grant/self",
      createOnce503SelfGrantHandler((grant) => {
        storedGrant = grant;
      }),
    ],
    [
      "/api/devices/grant/options",
      () => Response.json({ challenge: "g-ch", deviceId: activeDevId }),
    ],
    [
      "/api/devices/grant/claim",
      () => {
        const grant = requireValue(storedGrant);
        const identity = v.parse(recordSchema, lastVerifyPayload?.deviceProof);
        return Response.json({
          grant,
          approverSignPublicKey: String(identity.signPublicKey),
          recoveryPublicKey: null,
          targetSignPublicKey: String(identity.signPublicKey),
          targetEncryptPublicKey: String(identity.encryptPublicKey),
        });
      },
    ],
    ["/api/keys", () => Response.json({ bundle: synced.bundle, version: 1 })],
    ["/api/workspaces", () => Response.json([])],
  ]);

  stubLoginOptionsAndHandlersFetch(handlers, () => activeDevId, events);

  // 1. Wrong recovery key formats and wrong 43-char recovery key fail before approving
  await connect("login");
  expect(useVault.getState().session?.approved).toBe(false);
  await expect(recoverDevice("not-a-valid-key")).rejects.toThrow("復旧キーの形式");
  expect(useVault.getState().session?.approved).toBe(false);

  // 2. Stale reauth triggers loginWithPasskey retry, updates deviceId, commits identity, opens, and syncs note even when grant/self fails
  await recoverDevice(recovery, false);
  expect(lastVerifyPayload?.revokeOtherDevices).toBe(false);
  expect(useVault.getState()).toMatchObject({
    phase: "open",
    session: { deviceId: replacementDevId, approved: true, hasGrant: false },
  });
  const committed = v.parse(recordSchema, (await currentDb().meta.get("deviceIdentity"))?.value);
  expect(committed.deviceId).toBe(replacementDevId);
  await expect
    .poll(() => useVault.getState().items.some((entry) => entry.id === remoteNote.id))
    .toBe(true);

  const recoveryAuth = await deriveRecoveryAuthKeyPair(recovery, synced.bundle.id);
  const proof = v.parse(deviceProofSchema, lastVerifyPayload?.deviceProof);
  expect(
    await verifyRecoverySignature(
      recoveryAuth.publicKey,
      String(lastVerifyPayload?.recoverySignature),
      deviceRecoveryTranscript({
        challenge: "rec-ch-2",
        userId: synced.bundle.id,
        deviceId: replacementDevId,
        signPublicKey: proof.signPublicKey,
        encryptPublicKey: proof.encryptPublicKey,
        revokeOtherDevices: false,
      }),
    ),
  ).toBe(true);

  // 3. Offline recovery unlock does not call grant/self; online recovery unlock re-issues self-grant so non-PRF unlock works afterwards
  await lockVault();
  const offlineSpy = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  await openVault(recovery);
  expect(useVault.getState().phase).toBe("open");
  expect(storedGrant).toBeUndefined();
  offlineSpy.mockRestore();

  await lockVault();
  await openVault(recovery);
  expect(storedGrant?.targetDeviceId).toBe(replacementDevId);
  expect(useVault.getState().session?.hasGrant).toBe(true);

  await lockVault();
  await unlockWithPasskey();
  expect(useVault.getState().phase).toBe("open");
  expect(useVault.getState().items.some((entry) => entry.title === remoteNote.title)).toBe(true);
});

it("keeps server-approved vault locked without user-provided confirmation", async () => {
  const recovery = generateRecoveryKey();
  const synced = await setupSyncedVault(recovery);
  synced.vakBytes.fill(0);
  synced.keys.clear();

  const devId = crypto.randomUUID();
  let approved = false;
  stubUnconfirmedApprovedLoginFetch(devId, synced.bundle, () => approved);

  passkey.authentication.mockResolvedValueOnce({ id: "cred-1", clientExtensionResults: {} });
  await connect("login");
  expect(useVault.getState()).toMatchObject({ phase: "setup", session: { approved: false } });

  approved = true;
  await expect(checkApproval()).resolves.toBe(true);
  expect(useVault.getState()).toMatchObject({
    phase: "locked",
    error: "",
    approvalNotice: "承認済み端末から受け取った承認確認情報を入力してください",
  });
  await expect(unlockWithPasskey()).rejects.toThrow("承認確認情報");
  await expect(confirmDeviceApproval("")).rejects.toThrow("承認確認情報");
  expect(await currentDb().bundle()).toBeUndefined();
});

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

function stubZeroPrfGrantServer(deviceId: string) {
  let storedGrant: DeviceKeyGrant | undefined;
  let storedBundle!: KeyBundle;
  let approverSignPub = "";
  let targetEncryptPub = "";
  const version = 1;
  const events: SyncEvent[] = [];

  const routes = new Map<string, (init?: RequestInit) => Response>([
    ["/api/keys", () => Response.json({ bundle: storedBundle, version })],
    ["/api/workspaces", () => Response.json([])],
    [
      "/api/devices/grant/claim",
      () =>
        Response.json({
          grant: storedGrant,
          approverSignPublicKey: approverSignPub,
          recoveryPublicKey: null,
          targetSignPublicKey: approverSignPub,
          targetEncryptPublicKey: targetEncryptPub,
        }),
    ],
  ]);

  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      if (path.endsWith("/options")) return Response.json(regOptions(deviceId));
      if (path === "/api/auth/register/verify") {
        const body = jsonBody(init);
        storedBundle = v.parse(keyBundleSchema, body.bundle);
        storedGrant = v.parse(deviceKeyGrantSchema, body.deviceGrant);
        const proof = v.parse(deviceProofSchema, body.deviceProof);
        approverSignPub = proof.signPublicKey;
        targetEncryptPub = proof.encryptPublicKey;
      }
      if (path.startsWith("/api/auth/") && path.endsWith("/verify")) {
        return Response.json({
          userId: storedBundle.id,
          deviceId,
          approved: true,
          deviceKeyEnrolled: true,
          hasGrant: true,
          hasRecoveryKey: true,
        });
      }
      if (path === "/api/sync" && init?.method === "POST") {
        const mutation = v.parse(mutationSchema, jsonBody(init));
        const event = {
          item: mutation.item,
          mutationId: mutation.id,
          version: mutation.baseVersion + 1,
          cursor: events.length + 1,
        };
        events.push(event);
        return Response.json(event);
      }
      return routes.get(path)?.(init) ?? syncPullResponse(path, events);
    }),
  );

  return {
    getBundle: () => storedBundle,
    getGrant: () => storedGrant,
  };
}

function stubDeviceApprovalServer(
  approverId: string,
  newDeviceId: string,
  shouldLoseResponse: () => boolean,
) {
  let approvedBody: Record<string, unknown> | undefined;
  let targetStatus: "pending" | "approved" = "pending";
  let approveCalls = 0;
  let lastPendingPins: unknown;
  let lastRenewFlag: boolean | undefined;

  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      if (path.endsWith("/options")) return Response.json(regOptions(approverId));
      if (path === "/api/auth/register/verify") {
        const regBundle = v.parse(keyBundleSchema, jsonBody(init).bundle);
        return Response.json({ userId: regBundle.id, deviceId: approverId, approved: true });
      }
      if (path === "/api/auth/reauth/verify") return Response.json({ ok: true });
      if (path === `/api/devices/${newDeviceId}/approve`) {
        approveCalls++;
        const userId = requireValue(useVault.getState().bundle).id;
        lastPendingPins = (await loadDeviceTrust(currentDb(), userId)).pendingPins;
        const body = jsonBody(init);
        lastRenewFlag = Boolean(body.renewApproval);
        targetStatus = "approved";
        approvedBody = body;
        if (shouldLoseResponse()) throw new Error("approval response lost");
        return Response.json({ ok: true });
      }
      if (path === "/api/workspaces") return Response.json([]);
      return Response.json({ events: [], cursor: 0, more: false });
    }),
  );

  return {
    getApprovedBody: () => approvedBody,
    getTargetStatus: () => targetStatus,
    getApproveCalls: () => approveCalls,
    getLastPendingPins: () => lastPendingPins,
    getLastRenewFlag: () => lastRenewFlag,
  };
}

function failCreatingMetaKey(targetKey: string, message: string) {
  return (key: string) => {
    if (key === targetKey) throw new Error(message);
  };
}

function stubOptionsAndHandlersFetch(
  handlers: Map<string, (init?: RequestInit) => Response>,
  getOptions: () => Record<string, unknown>,
) {
  const options = () => Response.json(getOptions());
  vi.stubGlobal(
    "fetch",
    routeFetch(
      {
        "/api/auth/register/options": options,
        "/api/auth/login/options": options,
        "/api/auth/reauth/options": options,
        "/api/devices/grant/options": options,
        "/api/devices/recover/options": options,
      },
      (path, init) =>
        handlers.get(path)?.(init) ?? Response.json({ events: [], cursor: 0, more: false }),
    ),
  );
}

function currentBundleIdOr(fallback: string) {
  return useVault.getState().bundle?.id ?? fallback;
}

function stubRotateVakFetch(config: {
  dev1: string;
  routes: Map<string, (init?: RequestInit) => Promise<Response> | Response>;
  events: SyncEvent[];
  getBundle: () => KeyBundle;
  setBundle: (next: KeyBundle) => void;
  getVersion: () => number;
  bumpVersion: () => number;
  onRotatePayload: (payload: Record<string, unknown>) => void;
}) {
  const options = () => Response.json(regOptions(config.dev1));
  vi.stubGlobal(
    "fetch",
    routeFetch(
      {
        "/api/auth/register/options": options,
        "/api/auth/login/options": options,
        "/api/auth/reauth/options": options,
        "/api/account/recovery-key/options": options,
        "/api/auth/passkeys/options": options,
        "POST /api/keys": (_path, init) => {
          const payload = jsonBody(init);
          config.onRotatePayload(payload);
          config.setBundle(v.parse(keyBundleSchema, payload.bundle));
          return Response.json({ version: config.bumpVersion() });
        },
        "GET /api/keys": () =>
          Response.json({ bundle: config.getBundle(), version: config.getVersion() }),
        "POST /api/sync": (_path, init) => {
          const mutation = v.parse(mutationSchema, jsonBody(init));
          const event = {
            item: mutation.item,
            mutationId: mutation.id,
            version: mutation.baseVersion + 1,
            cursor: config.events.length + 1,
          };
          config.events.push(event);
          return Response.json(event);
        },
      },
      (path, init) => config.routes.get(path)?.(init) ?? syncPullResponse(path, config.events),
    ),
  );
}

function stubRegisterAndRecordApproveFetch(approverId: string, approveCalls: string[]) {
  const options = () => Response.json(regOptions(approverId));
  vi.stubGlobal(
    "fetch",
    routeFetch(
      {
        "/api/auth/register/options": options,
        "/api/auth/reauth/options": options,
        "/api/auth/register/verify": (_path, init) => {
          const regBundle = v.parse(keyBundleSchema, jsonBody(init).bundle);
          return Response.json({ userId: regBundle.id, deviceId: approverId, approved: true });
        },
        "/api/auth/reauth/verify": () => Response.json({ ok: true }),
      },
      (path) => {
        if (path.endsWith("/approve")) approveCalls.push(path);
        return Response.json({ events: [], cursor: 0, more: false });
      },
    ),
  );
}

function stubRecordApproveOnlyFetch(approveCalls: string[]) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string) => {
      if (path.endsWith("/approve")) approveCalls.push(path);
      return Response.json({ ok: true });
    }),
  );
}

function stubGrantClaimFetch(
  getDeviceId: () => string,
  getClaimResponse: () => Record<string, unknown>,
) {
  vi.stubGlobal(
    "fetch",
    routeFetch(
      {
        "/api/devices/grant/options": () =>
          Response.json({ challenge: "ch-claim", deviceId: getDeviceId() }),
        "/api/devices/grant/claim": () => Response.json(getClaimResponse()),
      },
      (path) => {
        throw new Error(`Unexpected path: ${path}`);
      },
    ),
  );
}

async function resolveRecipients(confirmation?: RotationRecipients) {
  return confirmation ?? (await rotationRecipients());
}

function calledEcdhDeriveBits(deriveBits: { mock: { calls: unknown[][] } }) {
  return deriveBits.mock.calls.some(([algorithm]) => {
    if (typeof algorithm === "string") return algorithm === "ECDH";
    return (
      typeof algorithm === "object" &&
      algorithm !== null &&
      Reflect.get(algorithm, "name") === "ECDH"
    );
  });
}

function calledKeysPost(fetchStub: { mock: { calls: [string, RequestInit?][] } }) {
  return fetchStub.mock.calls.some(
    ([path, init]) => path === "/api/keys" && init?.method === "POST",
  );
}

function stubApproveConflictRejectFetch(
  state: CloudStubState,
  cloud: ReturnType<typeof createCloudStub>,
  dev2: string,
  onReject: () => void,
) {
  vi.stubGlobal(
    "fetch",
    routeFetch(
      {
        [`/api/devices/${dev2}/approve`]: () =>
          Response.json({ error: "DEVICE_APPROVAL_CONFLICT" }, { status: 409 }),
        [`/api/devices/${dev2}/reject`]: () => {
          onReject();
          state.devices = state.devices.map((device) =>
            device.id === dev2 ? { ...device, status: "rejected" } : device,
          );
          return Response.json({ ok: true });
        },
      },
      (path, init) => cloud(path, init),
    ),
  );
}

function stubBlockedSyncBeforeRotateFetch(
  baseFetch: ReturnType<typeof createCloudStub>,
  blockedSync: Promise<void>,
) {
  let pullStarted = false;
  let rotateCallsBeforeSyncEnds = 0;
  let onRotateBeforeSync = () => {
    rotateCallsBeforeSyncEnds++;
  };
  const syncPull = vi
    .fn<FetchRouteHandler>((path, init) => baseFetch(path, init))
    .mockImplementationOnce(async (path, init) => {
      pullStarted = true;
      await blockedSync;
      onRotateBeforeSync = () => {};
      return baseFetch(path, init);
    });
  vi.stubGlobal(
    "fetch",
    routeFetch(
      {
        "GET /api/sync": (path, init) => syncPull(path, init),
        "POST /api/keys": (path, init) => {
          onRotateBeforeSync();
          return baseFetch(path, init);
        },
      },
      (path, init) => baseFetch(path, init),
    ),
  );
  return {
    hasPullStarted: () => pullStarted,
    getRotateCallsBeforeSyncEnds: () => rotateCallsBeforeSyncEnds,
  };
}

function stubStaleGrantLoginFetch({
  dev1,
  userId,
  v2Bundle,
  v1Grant,
  pair1,
}: {
  dev1: string;
  userId: string;
  v2Bundle: KeyBundle;
  v1Grant: DeviceKeyGrant;
  pair1: Awaited<ReturnType<typeof generateDeviceKeyPair>>;
}) {
  const options = () => Response.json(regOptions(dev1));
  const session = () => Response.json({ userId, deviceId: dev1, approved: true });
  vi.stubGlobal(
    "fetch",
    routeFetch(
      {
        "/api/auth/login/options": options,
        "/api/devices/grant/options": options,
        "/api/auth/login/verify": session,
        "/api/me": session,
        "/api/keys": () => Response.json({ bundle: v2Bundle, version: 2 }),
        "/api/workspaces": () => Response.json([]),
        "/api/devices/grant/claim": () =>
          Response.json({
            grant: v1Grant,
            approverSignPublicKey: pair1.signPublicKey,
            recoveryPublicKey: null,
            targetSignPublicKey: pair1.signPublicKey,
            targetEncryptPublicKey: pair1.encryptPublicKey,
          }),
      },
      (path) => syncPullResponse(path, []),
    ),
  );
}

function createOnce403RecoverOptionsHandler(
  getActiveDevId: () => string,
  onFirstRequireReauth: () => void,
) {
  return vi
    .fn<() => Response>(() => Response.json({ challenge: "rec-ch-2", deviceId: getActiveDevId() }))
    .mockImplementationOnce(() => {
      onFirstRequireReauth();
      return Response.json({ error: "REAUTH_REQUIRED" }, { status: 403 });
    });
}

function createOnce503SelfGrantHandler(onGrant: (grant: DeviceKeyGrant) => void) {
  return vi
    .fn<(init?: RequestInit) => Response>((init) => {
      onGrant(v.parse(deviceKeyGrantSchema, jsonBody(init).grant));
      return Response.json({ ok: true });
    })
    .mockReturnValueOnce(Response.json({ error: "SERVER_BUSY" }, { status: 503 }));
}

function stubLoginOptionsAndHandlersFetch(
  handlers: Map<string, (init?: RequestInit) => Response>,
  getActiveDevId: () => string,
  events: SyncEvent[],
) {
  vi.stubGlobal(
    "fetch",
    routeFetch(
      {
        "/api/auth/login/options": () =>
          Response.json({ challenge: "login-ch", deviceId: getActiveDevId() }),
      },
      (path, init) => handlers.get(path)?.(init) ?? syncPullResponse(path, events),
    ),
  );
}

function stubUnconfirmedApprovedLoginFetch(
  devId: string,
  bundle: KeyBundle,
  isApproved: () => boolean,
) {
  const session = () =>
    Response.json({
      userId: bundle.id,
      deviceId: devId,
      approved: isApproved(),
      hasGrant: true,
    });
  vi.stubGlobal(
    "fetch",
    routeFetch(
      {
        "/api/auth/login/options": () => Response.json({ challenge: "login-ch", deviceId: devId }),
        "/api/auth/login/verify": session,
        "/api/me": session,
        "/api/keys": () => Response.json({ bundle, version: 1 }),
        "/api/workspaces": () => Response.json([]),
        "/api/devices/grant/options": () =>
          Response.json({ error: "REAUTH_REQUIRED" }, { status: 403 }),
      },
      (path) => syncPullResponse(path, []),
    ),
  );
}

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
