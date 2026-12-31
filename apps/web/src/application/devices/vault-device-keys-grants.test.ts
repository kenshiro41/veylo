import * as v from "valibot";
import { expect, it, vi } from "vite-plus/test";
import { currentDb, registerFixtureHooks, passkey } from "@/application/account/vault-auth.fixture";
import { unwrapWithPrfOrGrant } from "@/application/account/vault-passkey-grants.client";
import { claimDeviceAccessKey } from "@/application/devices/device-identity.client";
import {
  devicePin,
  rememberRevokedDevices,
  saveDevicePin,
} from "@/application/devices/device-trust.client";
import {
  connect,
  connectKeys,
  createSyncedVault,
  lockVault,
  openAccountStore,
  save,
  syncNow,
  useVault,
} from "@/application/vault.client";
import { createItem } from "@veylo/core";
import {
  generateDeviceKeyPair,
  generateRecoveryKey,
  rotateVaultWithNewAccessKey,
  setupSyncedVault,
  wrapVaultAccessKeyForDevice,
} from "@veylo/crypto";
import {
  type DeviceKeyGrant,
  deviceKeyGrantSchema,
  deviceProofSchema,
  type KeyBundle,
  type SyncEvent,
  mutationSchema,
  keyBundleSchema,
  requireValue,
} from "@veylo/shared";
import { registerAccount } from "@veylo/storage";
import { syncPullResponse } from "../../../../../tests/fixtures/encrypted";
import { jsonBody, routeFetch } from "../../../../../tests/fixtures/http";
import { regOptions, prfPasskey } from "./vault-device-keys.fixture";

vi.mock(
  "@simplewebauthn/browser",
  async () => (await import("@/application/account/passkey-mock")).webauthn,
);

registerFixtureHooks({ seedVault: false });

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
