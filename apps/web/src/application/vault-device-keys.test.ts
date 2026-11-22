import { expect, it, vi } from "vite-plus/test";
vi.mock("@simplewebauthn/browser", async () => {
  const { passkey } = await import("./passkey-mock");
  return { startRegistration: passkey.registration, startAuthentication: passkey.authentication };
});
import {
  deriveRecoveryAuthKeyPair,
  generateDeviceKeyPair,
  generateRecoveryKey,
  setupSyncedVault,
  verifyDeviceGrantSignature,
  wrapVaultAccessKeyForDevice,
} from "@veylo/crypto";
import {
  type DeviceKeyGrant,
  deviceKeyGrantSchema,
  deviceProofSchema,
  type KeyBundle,
  type SyncEvent,
  formatVerificationCode,
  mutationSchema,
  keyBundleSchema,
  recordSchema,
  requireValue,
} from "@veylo/shared";
import { createItem } from "@veylo/core";
import { syncPullResponse } from "../../../../tests/fixtures/encrypted";
import { jsonBody } from "../../../../tests/fixtures/http";
import { registerFixtureHooks, passkey } from "./vault-auth.fixture";
import { claimDeviceAccessKey, createGrantsForDevices } from "./device-identity.client";
import {
  addPasskey,
  approveDevice,
  connect,
  createSyncedVault,
  db,
  joinWorkspace,
  lockVault,
  recoverDevice,
  registerRecoveryKey,
  revokePasskey,
  rotate,
  save,
  syncNow,
  useVault,
} from "./vault.client";

registerFixtureHooks();

const regOptions = (deviceId: string) => ({
  challenge: "ch-1",
  rp: { name: "Veylo" },
  user: { id: "u", name: "u", displayName: "u" },
  pubKeyCredParams: [{ type: "public-key" as const, alg: -7 }],
  deviceId,
});

async function resetToSetup() {
  await lockVault();
  await db.meta.clear();
  await db.items.clear();
  await db.queue.clear();
  await db.revisions.clear();
  useVault.setState({
    ...useVault.getInitialState(),
    phase: "setup",
    bundle: undefined,
    accountId: undefined,
    deviceFingerprint: undefined,
  });
}

it("creates and reopens a synced vault completely without PRF using device grants", async () => {
  await resetToSetup();
  const deviceId = crypto.randomUUID();
  let storedGrant: DeviceKeyGrant | undefined;
  let storedBundle!: KeyBundle;
  let approverSignPub = "";
  let targetEncryptPub = "";
  let version = 1;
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
        storedBundle = keyBundleSchema.parse(body.bundle);
        storedGrant = deviceKeyGrantSchema.parse(body.deviceGrant);
        const proof = deviceProofSchema.parse(body.deviceProof);
        approverSignPub = proof.signPublicKey;
        targetEncryptPub = proof.encryptPublicKey;
      }
      if (path.startsWith("/api/auth/") && path.endsWith("/verify"))
        return Response.json({
          userId: storedBundle.id,
          deviceId,
          approved: true,
          deviceKeyEnrolled: true,
          hasGrant: true,
          hasRecoveryKey: true,
        });
      if (path === "/api/sync" && init?.method === "POST") {
        const mutation = mutationSchema.parse(jsonBody(init));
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

  const recovery = generateRecoveryKey();
  await createSyncedVault(recovery, "Passkey Without PRF");
  expect(storedBundle.kdf).toBeNull();
  expect(storedBundle.passkeyAccess?.credentials).toEqual([]);
  expect(storedGrant).toBeDefined();
  const note = { ...createItem(), title: "Zero-PRF synced note" };
  await save(note);
  await syncNow();

  await lockVault();
  expect(useVault.getState().phase).toBe("locked");
  await connect("login");
  expect(useVault.getState().phase).toBe("open");
  expect(useVault.getState().items.some((item) => item.title === note.title)).toBe(true);
});

it("approves a new pending device with verification code + ECDH grant and rejects invalid codes", async () => {
  await resetToSetup();
  const recovery = generateRecoveryKey();
  const approverId = crypto.randomUUID();
  const newDeviceId = crypto.randomUUID();
  const newPair = await generateDeviceKeyPair(newDeviceId);
  let approvedBody: Record<string, unknown> | undefined;

  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      if (path.endsWith("/options")) return Response.json(regOptions(approverId));
      if (path === "/api/auth/register/verify") {
        const regBundle = keyBundleSchema.parse(jsonBody(init).bundle);
        return Response.json({ userId: regBundle.id, deviceId: approverId, approved: true });
      }
      if (path === "/api/auth/reauth/verify") return Response.json({ ok: true });
      if (path === `/api/devices/${newDeviceId}/approve`) {
        approvedBody = jsonBody(init);
        return Response.json({ ok: true });
      }
      if (path === "/api/workspaces") return Response.json([]);
      return Response.json({ events: [], cursor: 0, more: false });
    }),
  );

  await createSyncedVault(recovery);
  const pendingTarget = {
    id: newDeviceId,
    signPublicKey: newPair.signPublicKey,
    encryptPublicKey: newPair.encryptPublicKey,
    keyFingerprint: newPair.fingerprint,
  };
  await expect(approveDevice(pendingTarget, "AAAA-BBBB-CCCC-DDDD")).rejects.toThrow(
    "確認コードが一致しません",
  );
  await approveDevice(pendingTarget, formatVerificationCode(newPair.fingerprint));
  expect(approvedBody).toMatchObject({
    targetKeyFingerprint: newPair.fingerprint,
    expectedAccessKeyVersion: 1,
    grant: expect.objectContaining({ targetDeviceId: newDeviceId }) as unknown,
  });
  const storedId = recordSchema.parse((await db.meta.get("deviceIdentity"))?.value);
  const createdBundleId = useVault.getState().bundle?.id ?? "";
  expect(
    await verifyDeviceGrantSignature({
      grant: deviceKeyGrantSchema.parse(approvedBody?.grant),
      userId: createdBundleId,
      approverPublicKey: String(storedId.signPublicKey),
      targetSignPublicKey: newPair.signPublicKey,
      targetEncryptPublicKey: newPair.encryptPublicKey,
    }),
  ).toBe(true);
});

it("recovers a pending device after losing all devices and keeps independent passkey sessions on revoke", async () => {
  await resetToSetup();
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
        storedGrant = deviceKeyGrantSchema.parse(jsonBody(init).grant);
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

  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      if (path.endsWith("/options"))
        return Response.json({ challenge: "ch-rec", deviceId: pendingDeviceId });
      return handlers.get(path)?.(init) ?? Response.json({ events: [], cursor: 0, more: false });
    }),
  );

  await connect("login");
  expect(useVault.getState().session?.approved).toBe(false);
  await recoverDevice(recovery, true);
  expect(useVault.getState()).toMatchObject({ phase: "open", session: { approved: true } });
  expect(storedGrant?.targetDeviceId).toBe(pendingDeviceId);

  await revokePasskey("other");
  expect(useVault.getState().phase).toBe("open");
});

it("rotates synced VAK with grants across remaining devices, registers legacy recovery pubkey, and rejects own workspace invite", async () => {
  await resetToSetup();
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
    const stored1 = recordSchema.parse((await db.meta.get("deviceIdentity"))?.value);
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
        remoteBundle = keyBundleSchema.parse(jsonBody(init).bundle);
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
          userId: useVault.getState().bundle?.id ?? remoteBundle.id,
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
          encryptedKey: { v: 1, iv: "A".repeat(16), data: "A".repeat(64) },
        }),
    ],
    ["/api/workspaces", () => Response.json([])],
  ]);

  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      if (path.endsWith("/options")) return Response.json(regOptions(dev1));
      if (path === "/api/keys" && init?.method === "POST") {
        rotatePayload = jsonBody(init);
        remoteBundle = keyBundleSchema.parse(rotatePayload.bundle);
        return Response.json({ version: ++remoteVersion });
      }
      if (path === "/api/keys")
        return Response.json({ bundle: remoteBundle, version: remoteVersion });
      if (path === "/api/sync" && init?.method === "POST") {
        const mutation = mutationSchema.parse(jsonBody(init));
        const event = {
          item: mutation.item,
          mutationId: mutation.id,
          version: mutation.baseVersion + 1,
          cursor: events.length + 1,
        };
        events.push(event);
        return Response.json(event);
      }
      const handler = routes.get(path);
      return handler ? handler(init) : syncPullResponse(path, events);
    }),
  );

  await createSyncedVault(recovery);
  const currentBundle = useVault.getState().bundle ?? synced.bundle;
  await registerRecoveryKey(recovery);
  expect(recoveryRegPayload?.recoveryPublicKey).toBe(
    (await deriveRecoveryAuthKeyPair(recovery, currentBundle.id)).publicKey,
  );
  await rotate(currentBundle.vaults[0].id, "", recovery);
  expect(rotatePayload?.nextAccessKeyVersion).toBe(2);
  const grants = deviceKeyGrantSchema.array().parse(rotatePayload?.grants);
  expect(grants.map((g) => g.targetDeviceId)).toEqual([dev1, dev2]);
  await expect(
    joinWorkspace(`${crypto.randomUUID()}.${"A".repeat(43)}.${"B".repeat(43)}`),
  ).rejects.toThrow("あなたが所有するワークスペース");
  passkey.registration.mockResolvedValueOnce({ id: "spare-no-prf", clientExtensionResults: {} });
  expect(requireValue(grants.at(0)).accessKeyVersion).toBe(2);
  await addPasskey(undefined, "Hardware key");
});

it("rejects server-substituted target keys/fingerprints during device approval before calling /approve", async () => {
  await resetToSetup();
  const recovery = generateRecoveryKey();
  const approverId = crypto.randomUUID();
  const pendingId = crypto.randomUUID();
  const pendingPair = await generateDeviceKeyPair(pendingId);
  const attackerPair = await generateDeviceKeyPair(pendingId);
  const approveCalls: string[] = [];

  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      if (path.endsWith("/options")) return Response.json(regOptions(approverId));
      if (path === "/api/auth/register/verify") {
        const regBundle = keyBundleSchema.parse(jsonBody(init).bundle);
        return Response.json({ userId: regBundle.id, deviceId: approverId, approved: true });
      }
      if (path === "/api/auth/reauth/verify") return Response.json({ ok: true });
      if (path.endsWith("/approve")) approveCalls.push(path);
      return Response.json({ events: [], cursor: 0, more: false });
    }),
  );

  await createSyncedVault(recovery);
  const realCode = formatVerificationCode(pendingPair.fingerprint);
  await expect(
    approveDevice(
      {
        id: pendingId,
        signPublicKey: pendingPair.signPublicKey,
        encryptPublicKey: attackerPair.encryptPublicKey,
        keyFingerprint: pendingPair.fingerprint,
      },
      realCode,
    ),
  ).rejects.toThrow("公開鍵とフィンガープリントが一致しません");
  await expect(
    approveDevice(
      {
        id: pendingId,
        signPublicKey: attackerPair.signPublicKey,
        encryptPublicKey: pendingPair.encryptPublicKey,
        keyFingerprint: pendingPair.fingerprint,
      },
      realCode,
    ),
  ).rejects.toThrow("公開鍵とフィンガープリントが一致しません");
  await expect(
    approveDevice(
      {
        id: pendingId,
        signPublicKey: attackerPair.signPublicKey,
        encryptPublicKey: attackerPair.encryptPublicKey,
        keyFingerprint: attackerPair.fingerprint,
      },
      formatVerificationCode(attackerPair.fingerprint),
      pendingPair.fingerprint,
    ),
  ).rejects.toThrow("確認コードが一致しません");
  expect(approveCalls).toEqual([]);
});

it("pins self-grant approver keys, rejects version/target/recovery spoofing on claim, and verifies rotation targets", async () => {
  const userId = crypto.randomUUID();
  const deviceId = crypto.randomUUID();
  const peerId = crypto.randomUUID();
  const pair = await generateDeviceKeyPair(deviceId);
  const attacker = await generateDeviceKeyPair(deviceId);
  const peer = await generateDeviceKeyPair(peerId);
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
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string) => {
      if (path === "/api/devices/grant/options")
        return Response.json({ challenge: "ch-claim", deviceId: optsDeviceId });
      if (path === "/api/devices/grant/claim") return Response.json(claimResponse);
      throw new Error(`Unexpected path: ${path}`);
    }),
  );

  // 1. Self-grant approver key substitution is rejected by local pinning.
  claimResponse = {
    grant: forgedSelfGrant,
    approverSignPublicKey: attacker.signPublicKey,
    recoveryPublicKey: null,
    targetSignPublicKey: pair.signPublicKey,
    targetEncryptPublicKey: pair.encryptPublicKey,
  };
  await expect(claimDeviceAccessKey(pair, userId, 1)).rejects.toThrow("公開鍵が一致しません");

  // 2. Stale version replay rejected.
  claimResponse = {
    grant: validSelfGrant,
    approverSignPublicKey: pair.signPublicKey,
    recoveryPublicKey: null,
    targetSignPublicKey: pair.signPublicKey,
    targetEncryptPublicKey: pair.encryptPublicKey,
  };
  await expect(claimDeviceAccessKey(pair, userId, 2)).rejects.toThrow("世代");

  // 3. Mismatched target keys or spoofed recovery approverDeviceId rejected.
  claimResponse = { ...claimResponse, targetEncryptPublicKey: attacker.encryptPublicKey };
  await expect(claimDeviceAccessKey(pair, userId, 1)).rejects.toThrow("鍵共有先が一致しません");
  claimResponse = {
    grant: { ...validSelfGrant, approverKind: "recovery", approverDeviceId: peerId },
    approverSignPublicKey: null,
    recoveryPublicKey: "R".repeat(43),
    targetSignPublicKey: pair.signPublicKey,
    targetEncryptPublicKey: pair.encryptPublicKey,
  };
  await expect(claimDeviceAccessKey(pair, userId, 1)).rejects.toThrow("承認元端末の情報");

  // 4. Mismatched opts.deviceId rejected.
  optsDeviceId = peerId;
  await expect(claimDeviceAccessKey(pair, userId, 1)).rejects.toThrow("この端末向け");

  // 5. createGrantsForDevices rejects self-key substitution and peer fingerprint mismatch.
  await expect(
    createGrantsForDevices({
      vakBytes,
      userId,
      approver: pair,
      targets: [
        {
          id: deviceId,
          status: "approved",
          signPublicKey: pair.signPublicKey,
          encryptPublicKey: attacker.encryptPublicKey,
          keyFingerprint: pair.fingerprint,
        },
      ],
      accessKeyVersion: 2,
    }),
  ).rejects.toThrow("この端末の公開鍵情報が一致しません");
  await expect(
    createGrantsForDevices({
      vakBytes,
      userId,
      approver: pair,
      targets: [
        {
          id: peerId,
          status: "approved",
          signPublicKey: peer.signPublicKey,
          encryptPublicKey: attacker.encryptPublicKey,
          keyFingerprint: peer.fingerprint,
        },
      ],
      accessKeyVersion: 2,
    }),
  ).rejects.toThrow("公開鍵とフィンガープリントが一致しません");
  vakBytes.fill(0);
});
